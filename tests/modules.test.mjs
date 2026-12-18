import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TASK, DEFAULTS } from '../src/app/task.js';
import { defineTask } from '../src/domain/task-spec.js';
import { createGeminiProviders } from '../src/adapters/models/gemini/providers.js';
import { createRoutingPolicy } from '../src/policy/routing.js';
import { createZhixueAdapter } from '../src/adapters/sites/zhixue/adapter.js';
import { createJournal } from '../src/persistence/journal.js';
import { WorkflowEngine } from '../src/workflow/engine.js';

const alternate = defineTask({
  ...TASK,
  id: 'text-evidence-test',
  question: 'Q7',
  scoringPoints: [],
  rubric: '按可见证据评分',
  grades: [
    { id: 'empty', points: 0, description: '零分' },
    { id: 'partial', points: 0.5, description: '半分' },
    { id: 'full', points: 10, description: '满分' },
  ],
  prompts: { decision: '选择评分档', review: '独立按细则复核', problemReview: '检查图像是否完整' },
  zeroException: () => null,
});
const settings = { ...DEFAULTS, question: alternate.question, rubric: alternate.rubric, limit: 1 };
const image = 'data:image/png;base64,YQ==';
const reviewJSON = {
  grade: 'full',
  legible: true,
  answerAreaComplete: true,
  cropAffectsScore: false,
  cropReason: '',
  zeroBasis: 'none',
  confidence: 0.95,
  transcription: '答案',
  reason: '符合细则',
};
const response = (body) => ({ ok: true, json: async () => body });
const reviewResponse = (value) => ({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }],
});

test('providers use injected task categories and independently generate review schemas', async () => {
  const calls = [];
  const providers = createGeminiProviders({
    task: alternate,
    fetcher: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      assert.equal(options.headers['x-goog-api-key'], 'test-key');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      if (url.endsWith('/decisions'))
        return response({
          answers: {
            grade: {
              type: 'choice',
              choice: 'partial',
              confidence: 0.9,
              probabilities: { empty: 0.02, partial: 0.9, full: 0.03, review: 0.05 },
            },
          },
        });
      return response(
        reviewResponse({
          ...reviewJSON,
          ...(url.includes('carbon')
            ? { problemType: 'none', problemConfidence: 0, problemEvidence: '' }
            : {}),
        }),
      );
    },
  });
  assert.equal((await providers.decision.grade(image, settings, 'test-key')).score, 0.5);
  assert.equal((await providers.review.grade(image, settings, 'test-key')).score, 10);
  assert.equal((await providers.carbon.grade(image, settings, 'test-key')).score, 10);
  assert.deepEqual(Object.keys(calls[0].body.questions.grade.criteria), [
    'empty',
    'partial',
    'full',
    'review',
  ]);
  for (const { body } of calls.slice(1)) {
    assert.equal(body.generationConfig.maxOutputTokens, 8192);
    assert.deepEqual(body.generationConfig.responseSchema.properties.grade.enum, [
      'empty',
      'partial',
      'full',
      'review',
    ]);
    assert(!JSON.stringify(body).includes('score_3'));
    assert(!JSON.stringify(body).includes('双线桥'));
    assert(!JSON.stringify(body).includes('probabilities'));
    assert(!JSON.stringify(body).includes('0.9'));
  }
  assert(!calls[1].body.generationConfig.responseSchema.required.includes('problemConfidence'));
  assert(calls[2].body.generationConfig.responseSchema.required.includes('problemConfidence'));
});

test('providers preserve cancellation and reject invalid responses before any site operation', async () => {
  const controller = new AbortController();
  const providers = createGeminiProviders({
    task: alternate,
    fetcher: async (url, { signal }) => {
      controller.abort();
      signal.throwIfAborted();
    },
  });
  await assert.rejects(providers.review.grade(image, settings, 'test-key', controller.signal), {
    name: 'AbortError',
  });
  const malformed = createGeminiProviders({
    task: alternate,
    fetcher: async () => response(reviewResponse({ ...reviewJSON, grade: 'score_3' })),
  });
  await assert.rejects(malformed.review.grade(image, settings, 'test-key'), /判分结构异常/);
  const invalid = createGeminiProviders({
    task: alternate,
    fetcher: () => {
      throw new Error('unexpected network request');
    },
  });
  await assert.rejects(invalid.decision.grade('invalid', settings, 'test-key'), /图片格式/);
  await assert.rejects(invalid.review.grade(image, settings, ''), /上传/);
});

function engineHarness({
  primary = { score: 0.5, confidence: 0.95 },
  review = { score: 0.5 },
  carbon = { score: 10 },
  failIntent = false,
} = {}) {
  const operations = [],
    calls = [],
    events = [],
    data = { records: [] };
  const snapshot = {
    question: 'Q7',
    identity: 'paper',
    fieldId: 'score',
    ready: true,
    autoKnown: true,
    autoSubmit: false,
    value: '',
  };
  const storage = {
    get: async () => structuredClone(data),
    set: async (value) => {
      if (failIntent && value.records.some((record) => record.status === 'submit_intent'))
        throw new Error('journal unavailable');
      Object.assign(data, structuredClone(value));
    },
  };
  const site = {
    assertTask() {},
    currentTab: async () => ({ id: 4 }),
    snapshot: async () => snapshot,
    captureEvidence: async () => ({
      snapshot,
      image,
      hash: 'unchanged',
      captureComplete: true,
      acquireMs: 1,
    }),
    ...Object.fromEntries(
      [
        'claim',
        'release',
        'cancelProblem',
        'commit',
        'waitNext',
        'prepareProblem',
        'confirmProblem',
      ].map((name) => [
        name,
        async (...args) => {
          operations.push({ name, args });
        },
      ]),
    ),
  };
  const reliable = {
    confidence: 0.95,
    legible: true,
    answerAreaComplete: true,
    cropAffectsScore: false,
    cropReason: '',
    zeroBasis: 'none',
    transcription: '答案',
    reason: '符合细则',
  };
  const providers = Object.fromEntries(
    Object.entries({
      decision: primary,
      review: { ...reliable, ...review },
      carbon: { ...reliable, ...carbon },
    }).map(([name, result]) => [
      name,
      {
        grade: async (i, s, key) => {
          assert.equal(key, 'injected-secret');
          calls.push(name);
          return result;
        },
      },
    ]),
  );
  const engine = new WorkflowEngine({
    task: alternate,
    site,
    journal: createJournal(storage),
    providers,
    policy: createRoutingPolicy(alternate),
    providerId: 'fixture',
    loadCredential: async () => 'injected-secret',
    emit: (event) => events.push(event),
  });
  return { engine, operations, calls, events, data };
}

test('workflow runs a different task through direct, agreement, final review and preview with injected services', async () => {
  for (const [options, startOptions, expectedCalls, expectedScore] of [
    [{}, {}, ['decision'], 0.5],
    [{ primary: { score: 0.5, confidence: 0.6 } }, {}, ['decision', 'review'], 0.5],
    [
      { primary: { score: 0.5, confidence: 0.6 }, review: { score: 0 } },
      {},
      ['decision', 'review', 'carbon'],
      10,
    ],
    [
      { primary: { score: 0.5, confidence: 0.6 }, review: { score: 0 } },
      { preview: true, compare: true },
      ['decision', 'review', 'carbon'],
      null,
    ],
  ]) {
    const h = engineHarness(options);
    await h.engine.start(settings, startOptions);
    assert.deepEqual(h.calls, expectedCalls);
    const commits = h.operations.filter((operation) => operation.name === 'commit');
    assert.equal(commits.length, expectedScore === null ? 0 : 1);
    if (commits.length) assert.equal(commits[0].args[1].score, expectedScore);
    assert.equal(h.data.records[0].taskId, alternate.id);
    assert.equal(h.data.records[0].provider, 'fixture');
    assert(!JSON.stringify(h.data).includes('injected-secret'));
    assert(!JSON.stringify(h.operations).includes('injected-secret'));
    assert(h.operations.some((operation) => operation.name === 'release'));
  }
  const policy = createRoutingPolicy(alternate);
  const result = policy.reconcile(
    { score: null, confidence: 0.9 },
    {
      score: 0,
      confidence: 0.95,
      legible: true,
      answerAreaComplete: true,
      cropAffectsScore: false,
      zeroBasis: 'blank',
      transcription: '',
    },
    settings,
  );
  assert.equal(
    result.automatic,
    false,
    'a different task must not inherit the chemistry zero exception',
  );
});

test('failed intent persistence prevents clicking and leaves the workflow stopped', async () => {
  const h = engineHarness({ failIntent: true });
  await h.engine.start(settings);
  assert(!h.operations.some((operation) => operation.name === 'commit'));
  assert.equal(h.engine.running, false);
  assert.equal(h.engine.state, 'error');
  assert(h.events.some((event) => event.message?.includes('journal unavailable')));
});

test('Zhixue adapter rejects incompatible task points and invalid commits before calling the page', () => {
  let calls = 0;
  const site = createZhixueAdapter({
    connection: {
      inspect() {
        calls++;
      },
    },
  });
  assert.throws(() => site.assertTask(alternate), /不兼容/);
  assert.throws(() => site.commit({ id: 1 }, { score: 0.5 }), /分数不合法/);
  assert.throws(() => site.commit({ id: 1 }, { score: '3' }), /分数不合法/);
  assert.equal(calls, 0);
  assert.equal(site.capabilities.saveAcknowledgement, false);
  site.assertTask(TASK);
});

test('journal preserves all ambiguous action states and propagates storage failure', async () => {
  for (const status of [
    'submit_intent',
    'clicked',
    'submitted',
    'report_intent',
    'report_clicked',
    'reported',
  ]) {
    const journal = createJournal({ get: async () => ({ records: [{ paper: 'paper', status }] }) });
    await assert.rejects(journal.assertUnprocessed('paper'), /状态不确定/);
    await journal.assertUnprocessed('different');
  }
  const data = { records: [{ id: 'old', paper: 'paper', status: 'clicked', taskId: 'unknown' }] };
  const journal = createJournal({
    get: async () => structuredClone(data),
    set: async (value) => Object.assign(data, value),
  });
  await journal.upsert({ id: 'old', status: 'submitted' });
  assert.equal(data.records.length, 1);
  assert.equal(data.records[0].taskId, 'unknown');
  const failed = createJournal({
    get: async () => {
      throw new Error('storage failed');
    },
  });
  await assert.rejects(failed.assertUnprocessed('paper'), /storage failed/);
});

test('workflow, pure policy and model modules do not import concrete tasks or compatibility facades', () => {
  for (const path of [
    'workflow/engine.js',
    'policy/routing.js',
    'adapters/models/gemini/decisions.js',
    'adapters/models/gemini/review.js',
    'adapters/models/gemini/providers.js',
  ]) {
    const source = readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    assert(!imports.some((path) => /active-task|task-packs|core\.js/.test(path)), path);
    if (path === 'workflow/engine.js' || path === 'policy/routing.js')
      assert(
        imports.every((path) => path.startsWith('../domain/')),
        path,
      );
  }
});
