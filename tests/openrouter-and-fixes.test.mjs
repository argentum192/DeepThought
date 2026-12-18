import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK, DEFAULTS } from '../src/app/task.js';
import { defineTask } from '../src/domain/task-spec.js';
import { evaluatePointMarks } from '../src/domain/point-comparison.js';
import { MAX_PRECEDENTS } from '../src/domain/precedents.js';
import { createRoutingPolicy } from '../src/policy/routing.js';
import {
  OPENROUTER_BASE,
  OPENROUTER_PRESET,
  createChatProviders,
  listModels,
  checkChatModels,
} from '../src/adapters/models/chat-compatible.js';
import { interpretResponse } from '../src/adapters/models/gemini/decisions.js';
import { interpretReview } from '../src/adapters/models/gemini/review.js';
import { createGeminiProviders } from '../src/adapters/models/gemini/providers.js';
import { checkConnections } from '../src/adapters/models/gemini/diagnostics.js';
import { validateGoogleModels } from '../src/adapters/models/gemini/config.js';
import { generateQuestionRubric } from '../src/adapters/models/rubric-generator.js';
import { createJournal } from '../src/persistence/journal.js';
import { createProfileStore } from '../src/persistence/model-profiles.js';
import { WorkflowEngine } from '../src/workflow/engine.js';
import { createFloatingWindowManager } from '../src/extension/floating-window.js';
import { createRecordsView } from '../src/ui/records.js';
import { initializePanel } from '../src/ui/panel.js';
import { createPanelHarness } from './helpers/panel-harness.mjs';

const image = 'data:image/png;base64,YQ==';
const panelHarness = (data = {}) => createPanelHarness(data);

test('OpenRouter filters vision models, sends headers/max_tokens, extracts fenced/array JSON and redacts errors', async () => {
  const models = await listModels(
    OPENROUTER_BASE,
    '  sk-or-v1-secret1234567890  ',
    async (url, opts) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/models');
      assert.equal(opts.headers.Authorization, 'Bearer sk-or-v1-secret1234567890');
      assert.equal(opts.headers['X-Title'], 'DeepThought');
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: 'text/only', architecture: { input_modalities: ['text'] } },
            {
              id: 'google/gemini-2.5-flash',
              architecture: { input_modalities: ['text', 'image'] },
            },
            { id: 'openai/gpt-4o', architecture: { input_modalities: ['text', 'image'] } },
          ],
        }),
      };
    },
  );
  assert.deepEqual(models, ['google/gemini-2.5-flash', 'openai/gpt-4o']);

  const payload = {
    grade: 'score_3',
    legible: true,
    answerAreaComplete: true,
    cropAffectsScore: false,
    cropReason: '',
    zeroBasis: 'none',
    confidence: 0.96,
    transcription: 'Cl2 + 2NaOH = NaCl + NaClO + H2O',
    reason: 'Carbon 题目测试：方程式与双线桥正确',
    problemType: 'none',
    problemConfidence: 0,
    problemEvidence: '',
    pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' },
    pointNotes: { equation: '化学式正确', balance: '配平正确', bridge: '双线桥正确' },
  };
  const carbonTask = defineTask({
    ...TASK,
    prompts: {
      ...TASK.prompts,
      problemReview: TASK.prompts.problemReview + ' 保留 Carbon-12 同位素示例。',
    },
  });
  let seenBody;
  const providers = createChatProviders({
    task: carbonTask,
    profile: OPENROUTER_PRESET,
    fetcher: async (_url, opts) => {
      seenBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: [
                  { type: 'text', text: '```json\n' },
                  { type: 'text', text: JSON.stringify(payload) },
                  { type: 'text', text: '\n```' },
                ],
              },
            },
          ],
        }),
      };
    },
  });
  const res = await providers.carbon.grade(
    image,
    { ...DEFAULTS, rubric: '测试 Carbon-12 与标准细则' },
    'sk-or-v1-secret1234567890',
  );
  assert.equal(res.score, 3);
  assert.equal(seenBody.max_tokens, 4096);
  assert(seenBody.messages[0].content.includes('Carbon-12'));
  assert(!seenBody.messages[0].content.includes('你是Carbon最终终审员'));

  const truncated = createChatProviders({
    task: TASK,
    profile: OPENROUTER_PRESET,
    fetcher: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'length', message: { content: '{"grade":' } }],
      }),
    }),
  });
  await assert.rejects(
    truncated.review.grade(image, DEFAULTS, 'sk-or-v1-secret1234567890'),
    /长度截断/,
  );

  const errChecks = await checkChatModels(
    OPENROUTER_PRESET,
    'sk-or-v1-secret1234567890',
    async () => ({
      ok: false,
      status: 402,
      json: async () => ({
        error: {
          message:
            'Insufficient credits for sk-or-v1-secret1234567890 at https://openrouter.ai/pay',
          metadata: { provider_name: 'Google' },
        },
      }),
    }),
  );
  assert.match(errChecks[0], /402/);
  assert.match(errChecks[0], /Google/);
  assert(!errChecks[0].includes('sk-or-v1-secret1234567890'));
  assert(!errChecks[0].includes('openrouter.ai'));

  const htmlErr = await checkChatModels(OPENROUTER_PRESET, 'sk-or-v1-key', async () => ({
    ok: true,
    json: async () => {
      throw new SyntaxError('Unexpected token <');
    },
  }));
  assert.match(htmlErr[0], /非 JSON/);
});

test('provider editor pre-fills OpenRouter, supports delete/reset and persists cleanly', async (t) => {
  const h = panelHarness();
  const get = (id) => h.elements.get(id);
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({
      data: [
        { id: 'google/gemini-2.5-flash', architecture: { input_modalities: ['text', 'image'] } },
      ],
    }),
  }));
  await initializePanel(h);
  const options = get('providerChoice').children.map((opt) => opt.value);
  assert.equal(options[0], 'google');
  assert.equal(options[1], OPENROUTER_BASE);

  get('providerChoice').value = OPENROUTER_BASE;
  get('providerChoice').onchange();
  assert.equal(get('providerBase').value, OPENROUTER_BASE);
  assert.equal(get('model_decision').value, OPENROUTER_PRESET.models.decision);
  assert.equal(get('deleteProvider').hidden, true);

  get('providerSecret').value = 'sk-or-v1-demo-token';
  await get('fetchModels').onclick();
  assert.match(get('providerStatus').textContent, /支持图片的视觉模型/);
  await get('applyProvider').onclick();
  assert.equal(h.data.activeModelService, OPENROUTER_BASE);
  assert.equal(get('deleteProvider').hidden, false);

  await get('deleteProvider').onclick();
  assert.equal(h.data.activeModelService, 'google');
  assert.equal(h.sessionData['modelCredential:' + OPENROUTER_BASE], undefined);
});

test('point marks conflict blocks automatic decision and review approval, and task validates scoringPoints', () => {
  assert.throws(() =>
    defineTask({
      ...TASK,
      scoringPoints: [{ id: 'a', label: 'A', instruction: 'x', requires: 'missing' }],
    }),
  );
  assert.throws(() =>
    defineTask({
      ...TASK,
      scoringPoints: [{ id: 'a', label: 'A', instruction: 'x', requires: 'a' }],
    }),
  );

  const weighted = [
    { id: 'eq', label: '方程', instruction: 'eq', points: 2 },
    { id: 'br', label: '双线桥', instruction: 'br', points: 1, requires: 'eq' },
  ];
  assert.equal(evaluatePointMarks(weighted, { eq: 'earned', br: 'missed' }, 2).conflict, false);
  assert.equal(evaluatePointMarks(weighted, { eq: 'earned', br: 'earned' }, 2).conflict, true);

  const decision = interpretResponse(
    TASK,
    {
      answers: {
        grade: {
          type: 'choice',
          choice: 'score_3',
          confidence: 0.96,
          probabilities: {
            score_0: 0.01,
            score_1: 0.01,
            score_2: 0.01,
            score_3: 0.96,
            review: 0.01,
          },
        },
        equation: { type: 'choice', choice: 'earned' },
        balance: { type: 'choice', choice: 'missed' },
        bridge: { type: 'choice', choice: 'earned' },
      },
    },
    0.8,
  );
  assert.equal(decision.pointMarksConflict, true);
  assert.equal(decision.eligible, false);

  const policy = createRoutingPolicy(TASK);
  const route = policy.reviewRoute(decision, DEFAULTS);
  assert.equal(route.required, true);
  assert.equal(route.code, 'point_conflict');

  const review = interpretReview(TASK, {
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          parts: [
            {
              text: JSON.stringify({
                grade: 'score_3',
                legible: true,
                answerAreaComplete: true,
                cropAffectsScore: false,
                cropReason: '',
                zeroBasis: 'none',
                confidence: 0.95,
                transcription: 'x',
                reason: 'y',
                pointMarks: { equation: 'missed', balance: 'earned', bridge: 'earned' },
              }),
            },
          ],
        },
      },
    ],
  });
  assert.equal(review.pointMarksConflict, true);
  assert.equal(policy.carbonOutcome(review, DEFAULTS).automatic, false);

  const final = policy.resolveFinal(
    {
      score: null,
      legible: false,
      answerAreaComplete: false,
      cropAffectsScore: true,
      cropReason: '裁缺',
      problemType: 'card_crop',
      problemConfidence: NaN,
      problemEvidence: '',
      confidence: 0.1,
    },
    DEFAULTS,
    { captureComplete: true },
  );
  assert(!final.reason.includes('NaN'));
  assert.match(final.reason, /未知/);

  const prec = policy.resolvePrecedent(
    {
      score: 2,
      legible: true,
      answerAreaComplete: true,
      cropAffectsScore: false,
      confidence: 0.95,
      precedent: { id: null, reason: '写法不同' },
    },
    DEFAULTS,
    [{ id: 'P1' }],
  );
  assert.equal(prec.automatic, false);
  assert.match(prec.reason, /没有可沿用的判例/);
});

test('custom Google decision model uses 60s timeout and review never receives precedents', async () => {
  const providers = createGeminiProviders({
    task: TASK,
    models: {
      decision: 'gemini-2.5-flash',
      review: 'gemini-4-hydrogen',
      carbon: 'gemini-4-carbon',
    },
    fetcher: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.includes('hydrogen')) assert(!JSON.stringify(body).includes('判例'));
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      grade: 'score_2',
                      legible: true,
                      answerAreaComplete: true,
                      cropAffectsScore: false,
                      cropReason: '',
                      zeroBasis: 'none',
                      confidence: 0.95,
                      transcription: 'x',
                      reason: 'y',
                      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });
  const refs = [{ id: 'P1', recordId: 'r1', score: 3, note: '判例理由' }];
  await providers.review.grade(image, DEFAULTS, 'demo', undefined, refs);
});

test('journal trims non-blocking records under quota errors while preserving in-flight items', async () => {
  const records = [
    { id: 'old-preview-1', paper: 'p1', status: 'preview' },
    { id: 'inflight', paper: 'p2', status: 'submit_intent' },
    { id: 'old-preview-2', paper: 'p3', status: 'preview' },
  ];
  let data = { records: structuredClone(records) };
  const journal = createJournal({
    get: async () => structuredClone(data),
    set: async (value) => {
      if (value.records.length > 3) {
        const err = new Error('QUOTA_BYTES quota exceeded');
        throw err;
      }
      data = structuredClone(value);
    },
  });
  await journal.upsert({ id: 'new-1', paper: 'p4', status: 'graded' });
  assert(data.records.some((r) => r.id === 'inflight'));
  assert(data.records.some((r) => r.id === 'new-1'));
  assert(!data.records.some((r) => r.id === 'old-preview-1'));
});

test('profile store skips corrupted inactive profiles, ignores blank keys, and removes custom providers', async () => {
  const localData = {
    activeModelService: OPENROUTER_BASE,
    ['modelService:' + OPENROUTER_BASE]: OPENROUTER_PRESET,
    'modelService:https://broken.test': { name: '' },
  };
  const sessionData = { ['modelCredential:' + OPENROUTER_BASE]: 'keep-secret' };
  const store = createProfileStore({
    local: {
      get: async () => structuredClone(localData),
      set: async (v) => Object.assign(localData, structuredClone(v)),
      remove: async (k) => delete localData[k],
    },
    session: {
      get: async () => ({ ...sessionData }),
      set: async (v) => Object.assign(sessionData, v),
      remove: async (k) => delete sessionData[k],
    },
  });
  const loaded = await store.load();
  assert.equal(loaded.profiles.length, 1);
  await store.activate(OPENROUTER_PRESET, '   ');
  assert.equal(await store.key(OPENROUTER_BASE), 'keep-secret');
  await store.remove(OPENROUTER_BASE);
  assert.equal(localData.activeModelService, 'google');
  assert.equal(await store.key(OPENROUTER_BASE), '');
});

test('workflow clears heartbeat on stop, does not overwrite aborted waitNext, and bounds precedents', async () => {
  let step = 0;
  let clearedAfterRelease = 0;
  let locks = [];
  const data = { records: [] };
  const snap = {
    question: '18(4)',
    ready: true,
    identity: 'paper-1',
    autoKnown: true,
    autoSubmit: false,
    value: '',
    fieldId: 'f',
  };
  const engine = new WorkflowEngine({
    task: TASK,
    policy: createRoutingPolicy(TASK),
    journal: createJournal({
      get: async () => structuredClone(data),
      set: async (v) => Object.assign(data, structuredClone(v)),
    }),
    loadCredential: async () => 'k',
    onLockChange: (tabId, owner) => locks.push([tabId, Boolean(owner)]),
    providers: {
      decision: {
        id: 'd',
        grade: async () => ({ score: 3, confidence: 0.99, elapsedMs: 1 }),
      },
      review: { id: 'r', grade: async () => ({}) },
      carbon: { id: 'c', grade: async () => ({}) },
    },
    site: {
      assertTask() {},
      currentTab: async () => ({ id: 9 }),
      snapshot: async () => snap,
      captureEvidence: async () => ({
        snapshot: snap,
        image,
        hash: 'h',
        captureComplete: true,
        acquireMs: 1,
      }),
      claim: async () => {
        step++;
      },
      release: async () => {
        clearedAfterRelease = step;
      },
      cancelProblem: async () => {},
      commit: async () => {},
      waitNext: async () => {
        await engine.stop('manual');
      },
    },
  });
  const events = [];
  engine.emit = (e) => events.push(e);
  await engine.start({ ...DEFAULTS, limit: 1 });
  assert.equal(engine.heartbeat, null);
  assert.equal(step, clearedAfterRelease);
  assert(!events.some((e) => e.state === 'submitted'));
  assert(events.some((e) => e.state === 'paused'));
  assert.deepEqual(locks, [
    [9, true],
    [9, false],
  ]);
  assert.equal(MAX_PRECEDENTS, 30);
});

test('floating window rejects opening itself, clamps size, and triggers lock cleanup on close', async () => {
  const data = {};
  const windows = new Map([[10, { id: 10, width: 200, height: 300, left: 0, top: 0 }]]);
  const api = {
    storage: {
      session: {
        get: async () => structuredClone(data),
        set: async (v) => Object.assign(data, structuredClone(v)),
      },
    },
    runtime: { getURL: (p) => 'chrome-extension://ext/' + p },
    windows: {
      get: async (id) => structuredClone(windows.get(id)),
      create: async (opts) => {
        const win = { id: 55, type: 'popup', state: 'normal', tabs: [{ id: 555 }], ...opts };
        windows.set(55, win);
        return win;
      },
    },
  };
  const manager = createFloatingWindowManager(api);
  assert.equal(
    await manager.open({ id: 9, windowId: 10, url: 'chrome-extension://ext/src/ui/panel.html' }),
    undefined,
  );
  const created = await manager.open({
    id: 7,
    windowId: 10,
    url: 'https://www.zhixue.com/webmarking/',
  });
  assert.equal(created.width, 360);
  assert.equal(created.height, 520);
  const cleaned = [];
  await manager.forget(55, { onRemoved: (tabId) => cleaned.push(tabId) });
  assert.deepEqual(cleaned, [7]);
  await manager.open({ id: 8, windowId: 10 });
  await manager.forgetTab(8);
  assert.deepEqual(data.gradingFloatingWindows, {});
});

test('records clear preserves in-flight records and view/panel preserve diagnostics and rule updates', async () => {
  const h = panelHarness({
    records: [
      {
        schemaVersion: 1,
        taskId: 'chemistry-18-4',
        id: 'a',
        time: '2026-12-18T01:00:00Z',
        status: 'submitted',
        score: 3,
      },
      {
        schemaVersion: 1,
        taskId: 'chemistry-18-4',
        id: 'b',
        time: '2026-12-18T01:01:00Z',
        status: 'submit_intent',
        score: 2,
      },
    ],
  });
  const get = (id) => h.elements.get(id);
  const { view } = await initializePanel(h);
  get('diagnostics').textContent = '保留诊断';
  get('limit').value = '';
  await get('saveSettings').onclick();
  assert.equal(get('diagnostics').textContent, '保留诊断');
  assert.match(get('settingsStatus').textContent, /份数/);

  get('mode').value = 'MANUAL';
  get('precedentMode').value = 'off';
  get('precedentMode').onchange();
  assert.match(get('routingRule').textContent, /分歧交由人工确认/);

  view.render({ state: 'error', message: '发生错误' });
  assert.equal(get('stateBadge').textContent, '已停止');

  get('clearRecords').onclick();
  assert.match(get('recordsStatus').textContent, /建议先导出备份/);
  await get('clearRecords').onclick();
  assert.deepEqual(
    h.data.records.map((r) => r.id),
    ['b'],
  );

  const links = [];
  const viewOnly = createRecordsView({
    document: {
      getElementById: (id) => get(id),
      createElement: () => ({
        click() {
          links.push(this.download);
        },
        append() {},
        setAttribute() {},
        replaceChildren() {},
      }),
    },
    storage: h.chrome.storage.local,
    task: TASK,
  });
  const origBlob = globalThis.Blob;
  const origCreate = URL.createObjectURL;
  globalThis.Blob = class {
    constructor(parts) {
      this.parts = parts;
    }
  };
  URL.createObjectURL = () => 'blob:test';
  try {
    await viewOnly.export();
    assert.match(links[0], /^grading-\d{4}-\d{2}-\d{2}\.json$/);
  } finally {
    globalThis.Blob = origBlob;
    URL.createObjectURL = origCreate;
  }
});

test('gemini-decision-2 and generation models route cleanly without hardcoded ID locks', async (t) => {
  const normalized = validateGoogleModels({
    decision: 'models/gemini-decision-2',
    review: 'gemini-4-neon',
    carbon: 'gemini-2.5-pro',
  });
  assert.deepEqual(normalized, {
    decision: 'gemini-decision-2',
    review: 'gemini-4-neon',
    carbon: 'gemini-2.5-pro',
  });

  const diagCalls = [];
  const diagResults = await checkConnections(
    { DECISIONS_API_KEY: 'test-key' },
    async (url, opts) => {
      diagCalls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200 };
    },
    { decision: 'models/gemini-decision-2', review: 'gemini-4-neon', carbon: 'gemini-2.5-pro' },
  );
  assert.equal(diagCalls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(diagCalls[0].body.model, 'gemini-decision-2');
  assert(diagCalls[1].url.endsWith('/models/gemini-4-neon:generateContent'));
  assert(diagCalls[2].url.endsWith('/models/gemini-2.5-pro:generateContent'));
  assert(diagResults.every((line) => line.includes('200')));

  let unexpectedFetch = 0;
  const misconfigured = await checkConnections(
    { DECISIONS_API_KEY: 'test-key' },
    async (url) => {
      if (url.includes('gemini-decision-2')) unexpectedFetch++;
      return { ok: true, status: 200 };
    },
    { decision: 'gemini-decision-2', review: 'gemini-decision-2', carbon: 'gemini-4-carbon' },
  );
  assert.equal(unexpectedFetch, 0);
  assert.match(misconfigured[1], /不能用于独立复核或终审/);

  const providerCalls = [];
  const providers = createGeminiProviders({
    task: TASK,
    models: {
      decision: 'models/gemini-decision-2',
      review: 'gemini-4-neon',
      carbon: 'gemini-2.5-flash',
    },
    fetcher: async (url, opts) => {
      const body = JSON.parse(opts.body);
      providerCalls.push({ url, body });
      if (url.endsWith('/decisions')) {
        return {
          ok: true,
          json: async () => ({
            answers: {
              grade: {
                type: 'choice',
                choice: 'score_2',
                confidence: 0.9,
                probabilities: {
                  score_0: 0.02,
                  score_1: 0.02,
                  score_2: 0.9,
                  score_3: 0.03,
                  review: 0.03,
                },
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      grade: 'score_2',
                      legible: true,
                      answerAreaComplete: true,
                      cropAffectsScore: false,
                      cropReason: '',
                      zeroBasis: 'none',
                      confidence: 0.94,
                      transcription: 'x',
                      reason: 'y',
                      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
                      pointNotes: { equation: 'a', balance: 'b', bridge: 'c' },
                      problemType: 'none',
                      problemConfidence: 0,
                      problemEvidence: '',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });

  assert.equal((await providers.decision.grade(image, DEFAULTS, 'test-key')).score, 2);
  await providers.review.grade(image, DEFAULTS, 'test-key');
  await providers.carbon.grade(image, DEFAULTS, 'test-key');
  assert.equal(providerCalls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(providerCalls[0].body.model, 'gemini-decision-2');
  assert.deepEqual(providerCalls[1].body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.equal(providerCalls[2].body.generationConfig.thinkingConfig, undefined);

  const badProviders = createGeminiProviders({
    task: TASK,
    models: {
      decision: 'gemini-decision-2',
      review: 'gemini-decision-2',
      carbon: 'gemini-4-carbon',
    },
    fetcher: () => {
      throw new Error('should not call fetch');
    },
  });
  await assert.rejects(
    badProviders.review.grade(image, DEFAULTS, 'test-key'),
    /不能用于独立复核或终审/,
  );
  await assert.rejects(
    generateQuestionRubric({
      question: '18(4)',
      requirements: '生成细则',
      backend: { kind: 'google', modelId: 'gemini-decision-2', apiKey: 'test-key' },
      fetcher: () => {
        throw new Error('should not call fetch');
      },
    }),
    /不支持生成评分细则/,
  );

  // OpenRouter modality fallback detects image-capable models without input_modalities.
  const modalityModels = await listModels(OPENROUTER_BASE, 'sk-or-v1-key', async () => ({
    ok: true,
    json: async () => ({
      data: [
        { id: 'text/only', architecture: { modality: 'text->text' } },
        { id: 'vision/modality', architecture: { modality: 'text+image->text' } },
      ],
    }),
  }));
  assert.deepEqual(modalityModels, ['vision/modality']);

  // Provider editor keeps confidence label for gemini-decision-2 and switches for generative models.
  const h = panelHarness();
  const get = (id) => h.elements.get(id);
  await initializePanel(h);
  assert(
    get('modelOptions').children.some((opt) => opt.value === 'gemini-decision-2'),
    'Google suggestions include gemini-decision-2',
  );
  get('model_decision').value = 'gemini-decision-2';
  await get('applyProvider').onclick();
  assert.equal(get('decisionConfidence').textContent, '快判置信度阈值');
  get('model_decision').value = 'gemini-2.5-flash';
  await get('applyProvider').onclick();
  assert.equal(get('decisionConfidence').textContent, '快判自评门槛');
});
