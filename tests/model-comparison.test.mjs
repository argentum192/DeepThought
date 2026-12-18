import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK, DEFAULTS } from '../src/app/task.js';
import { makeRequest, interpretResponse } from '../src/adapters/models/gemini/decisions.js';
import { interpretReview, makeReviewRequest } from '../src/adapters/models/gemini/review.js';
import { comparePoints } from '../src/domain/point-comparison.js';
import { createChatProviders, normalizeBase } from '../src/adapters/models/chat-compatible.js';
import { createGeminiProviders } from '../src/adapters/models/gemini/providers.js';
import { createProfileStore } from '../src/persistence/model-profiles.js';
import { selectPrecedents } from '../src/domain/precedents.js';

const image = 'data:image/png;base64,eA==';
const full = { equation: 'earned', balance: 'earned', bridge: 'earned' };
const response = {
  grade: 'score_3',
  legible: true,
  answerAreaComplete: true,
  cropAffectsScore: false,
  cropReason: '',
  zeroBasis: 'none',
  confidence: 0.93,
  transcription: '示例',
  reason: '按细则评分',
  pointMarks: full,
};
const gemini = (value) => ({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }],
});
const decision = (marks) =>
  interpretResponse(
    TASK,
    {
      answers: {
        grade: {
          type: 'choice',
          choice: 'score_2',
          confidence: 0.9,
          probabilities: {
            score_0: 0.01,
            score_1: 0.01,
            score_2: 0.9,
            score_3: 0.04,
            review: 0.04,
          },
        },
        ...Object.fromEntries(
          Object.entries(marks).map(([id, choice]) => [id, { type: 'choice', choice }]),
        ),
      },
    },
    0.8,
  );
const profile = {
  name: '自定义',
  base: 'https://example.test/tenant/v1',
  models: { decision: 'a', review: 'b', carbon: 'c' },
};

test('final review sees teacher notes and the closest reference images in both provider formats', async () => {
  const cases = ['bridge', 'balance', 'equation', 'balance', 'bridge'].map((point, i) => ({
    id: 'P' + (i + 1),
    recordId: 'local-' + i,
    score: 3,
    note: '教师说明 ' + i,
    image: 'data:image/png;base64,' + btoa('case' + i),
    points: [point],
  }));
  const refs = selectPrecedents(cases, ['bridge']);
  const notesOnly = selectPrecedents(cases, ['bridge'], 0);
  assert.equal(notesOnly.length, cases.length);
  assert(notesOnly.every((p) => p.note && !p.image));
  assert.deepEqual(
    refs.filter((p) => p.image).map((p) => p.id),
    ['P5', 'P1', 'P4'],
  );
  const value = {
    ...response,
    problemType: 'none',
    problemConfidence: 0,
    problemEvidence: '',
    precedentId: 'P1',
    precedentReason: '本卷电子标注与 P1 相同',
  };
  const requests = [];
  for (const custom of [false, true]) {
    const fetcher = async (url, opts) => {
      const body = JSON.parse(opts.body);
      requests.push(body);
      return {
        ok: true,
        json: async () =>
          custom
            ? { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] }
            : gemini(value),
      };
    };
    const models = custom
      ? createChatProviders({ task: TASK, profile, fetcher })
      : createGeminiProviders({ task: TASK, fetcher });
    const result = await models.carbon.grade(image, DEFAULTS, 'demo', undefined, refs);
    assert.deepEqual(result.precedent, {
      id: 'P1',
      recordId: 'local-0',
      reason: value.precedentReason,
    });
    const body = requests.at(-1);
    const sent = custom ? body.messages[1].content : body.contents[0].parts;
    assert.equal(sent.filter((p) => p.inlineData || p.image_url).length, 4);
    for (const entry of refs) assert(JSON.stringify(sent).includes(entry.note));
    assert(!JSON.stringify(sent).includes('local-0'));
    await models.review.grade(image, DEFAULTS, 'demo', undefined, refs);
    assert(!JSON.stringify(requests.at(-1)).includes(refs[0].note));
  }
});

test('both native requests elicit actual marks; two identical totals can have different deductions', () => {
  const totalsOnly = { ...DEFAULTS, pointComparisonEnabled: false };
  assert.deepEqual(Object.keys(makeRequest(TASK, image, totalsOnly).questions), ['grade']);
  const totalsSchema = makeReviewRequest(TASK, image, totalsOnly).generationConfig.responseSchema;
  assert(!totalsSchema.properties.pointMarks && !totalsSchema.properties.pointNotes);
  assert.deepEqual(Object.keys(makeRequest(TASK, image, DEFAULTS).questions), [
    'grade',
    'equation',
    'balance',
    'bridge',
  ]);
  const schema = makeReviewRequest(TASK, image, DEFAULTS).generationConfig.responseSchema;
  assert(schema.required.includes('pointMarks'));
  assert.deepEqual(schema.properties.pointMarks.required, Object.keys(full));
  const primary = decision({ ...full, bridge: 'missed' });
  const review = interpretReview(TASK, gemini(response));
  assert.equal(
    comparePoints(TASK.scoringPoints, primary, review).summary,
    '双方认可方程式、配平。分歧在双线桥',
  );
  const differentTwo = interpretReview(
    TASK,
    gemini({ ...response, grade: 'score_2', pointMarks: { ...full, balance: 'missed' } }),
  );
  assert.equal(
    comparePoints(TASK.scoringPoints, primary, differentTwo).summary,
    '双方认可方程式。分歧在配平、双线桥',
  );
});

test('missing, contradictory and gated marks do not produce an invented disagreement', () => {
  const review = interpretReview(TASK, gemini(response));
  for (const partial of [full, {}, { equation: 'missed', balance: 'earned', bridge: 'earned' }]) {
    assert(
      comparePoints(TASK.scoringPoints, decision(partial), review).rows.every(
        (row) => row.status === 'unknown',
      ),
    );
  }
  assert.equal(
    comparePoints(TASK.scoringPoints, decision({ equation: 'earned' }), review).summary,
    '双方认可方程式。明细不足，需核对配平、双线桥',
  );
});

test('custom stages use selected IDs, preserve abort and validate final-review fields', async () => {
  let result = response;
  const requests = [];
  const models = createChatProviders({
    task: TASK,
    profile,
    fetcher: async (url, options) => {
      requests.push(JSON.parse(options.body));
      assert.equal(url, profile.base + '/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer demo');
      assert.equal(options.redirect, 'error');
      options.signal.throwIfAborted();
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }],
        }),
      };
    },
  });
  assert.equal((await models.decision.grade(image, DEFAULTS, 'demo')).confidenceKind, 'self');
  assert.equal((await models.review.grade(image, DEFAULTS, 'demo')).pointMarks.bridge, 'earned');
  await assert.rejects(models.carbon.grade(image, DEFAULTS, 'demo'), /问题卷/);
  result = {
    ...response,
    grade: 'review',
    problemType: 'uncertain',
    problemConfidence: 0.43,
    problemEvidence: '仅为示例',
  };
  assert.equal((await models.carbon.grade(image, DEFAULTS, 'demo')).score, null);
  assert.deepEqual(
    requests.slice(0, 3).map((item) => item.model),
    ['a', 'b', 'c'],
  );
  assert.equal(requests[1].messages[1].content[1].image_url.url, image);
  assert(!requests[1].messages.some((message) => message.role === 'assistant'));
  result = { ...response, legible: false };
  assert.equal((await models.decision.grade(image, DEFAULTS, 'demo')).score, null);
  await assert.rejects(models.review.grade(image, DEFAULTS, 'demo', AbortSignal.abort()), {
    name: 'AbortError',
  });
});

test('Google model overrides use generateContent and keep final-review validation after renaming', async () => {
  const calls = [];
  const providers = createGeminiProviders({
    task: TASK,
    models: profile.models,
    fetcher: async (url, options) => {
      calls.push(url);
      const body = JSON.parse(options.body);
      assert(body.contents[0].parts[1].inlineData);
      assert.equal(body.generationConfig.thinkingConfig, undefined);
      return { ok: true, json: async () => gemini(response) };
    },
  });
  assert.equal((await providers.decision.grade(image, DEFAULTS, 'g')).confidenceKind, 'self');
  await providers.review.grade(image, DEFAULTS, 'g');
  await assert.rejects(providers.carbon.grade(image, DEFAULTS, 'g'), /问题卷/);
  assert.deepEqual(
    calls.map((url) => url.split('/').at(-1)),
    ['a:generateContent', 'b:generateContent', 'c:generateContent'],
  );
});

test('stored credentials are scoped to the exact configured base, never exported in profiles', async () => {
  const local = {},
    session = { geminiCredential: 'google' };
  const storage = (data) => ({
    get: async () => ({ ...data }),
    set: async (value) => Object.assign(data, value),
    remove: async (key) => delete data[key],
  });
  const store = createProfileStore({ local: storage(local), session: storage(session) });
  await store.activate(profile, 'secret-one');
  const other = { ...profile, base: 'https://example.test/other/v1' };
  assert.equal(await store.key(other.base), '');
  await store.activate(other, 'secret-two');
  assert.equal((await store.load()).profiles.length, 2);
  assert.equal(await store.key(profile.base), 'secret-one');
  await store.clearKey(other.base);
  assert.equal(await store.key(other.base), '');
  assert.equal(session.geminiCredential, 'google');
  assert(!JSON.stringify(local['modelService:' + profile.base]).includes('secret'));
  assert.equal(local['modelCredential:' + profile.base], 'secret-one');
  await store.remove(profile.base);
  assert.equal(local['modelCredential:' + profile.base], undefined);
  for (const base of [
    'http://example.test',
    'https://*.test',
    'https://me:key@example.test',
    'https://example.test/?key=x',
  ])
    assert.throws(() => normalizeBase(base));
});
