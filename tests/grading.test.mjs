import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from '../src/persistence/env.js';
import {
  MODELS_BASE as AI_STUDIO_MODELS_BASE,
  MODELS,
} from '../src/adapters/models/gemini/config.js';
import { TASK, DEFAULTS } from '../src/app/task.js';
import { makeReviewRequest, interpretReview } from '../src/adapters/models/gemini/review.js';
import { interpretResponse } from '../src/adapters/models/gemini/decisions.js';
import { createGeminiProviders } from '../src/adapters/models/gemini/providers.js';
import { createRoutingPolicy } from '../src/policy/routing.js';
import { createZhixueAdapter } from '../src/adapters/sites/zhixue/adapter.js';
const { problemOutcome } = createRoutingPolicy(TASK);
import { createGradingRunner } from '../src/app/create-runner.js';
const image = 'data:image/png;base64,YQ==';
const keys = { DECISIONS_API_KEY: 'decisions-test' };
const valid = {
  problemType: 'none',
  problemConfidence: 0,
  problemEvidence: '',
  grade: 'score_3',
  legible: true,
  answerAreaComplete: true,
  cropAffectsScore: false,
  cropReason: '',
  zeroBasis: 'none',
  confidence: 0.95,
  transcription: 'Cl2…',
  reason: '方程式2分，双线桥1分',
};
const response = (r = valid) => ({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(r) }] } }],
});
const decisionData = {
  answers: {
    grade: {
      type: 'choice',
      choice: 'score_3',
      confidence: 0.9,
      probabilities: { score_0: 0.02, score_1: 0.02, score_2: 0.03, score_3: 0.9, review: 0.03 },
    },
  },
};
test('env handles BOM, CRLF, quotes, export, comments and never evaluates values', () => {
  assert.deepEqual(parseEnv('\uFEFFexport DECISIONS_API_KEY="decisions-test" # hi'), {
    DECISIONS_API_KEY: keys.DECISIONS_API_KEY,
  });
  assert.deepEqual(parseEnv('DECISIONS_API_KEY=studio-only'), { DECISIONS_API_KEY: 'studio-only' });
  for (const body of [
    'DECISIONS_API_KEY=x\nHYDROGEN_API_KEY=y',
    'HYDROGEN_API_KEY=x',
    'DECISIONS_API_KEY=$(echo secret)',
    'bad line',
    Object.entries(keys)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\nDECISIONS_API_KEY=duplicate',
  ])
    assert.throws(() => parseEnv(body));
});
test('five score choices and malformed model responses', () => {
  assert.equal(interpretResponse(TASK, decisionData, 0.8).score, 3);
  assert.throws(() =>
    interpretResponse(
      TASK,
      {
        answers: {
          grade: {
            ...decisionData.answers.grade,
            probabilities: { score_0: 0, score_1: 0, score_2: 0, review: 1 },
          },
        },
      },
      0.8,
    ),
  );
  assert.equal(interpretReview(TASK, response()).score, 3);
  assert.throws(() => interpretReview(TASK, response({ ...valid, grade: 'score_4' })));
  assert.throws(() =>
    interpretReview(TASK, { candidates: [{ finishReason: 'MAX_TOKENS' }] }, 'Carbon'),
  );
});
test('models send one credential only to their configured endpoints', async () => {
  for (const [name, profile, body] of [
    ['decision', MODELS.decision, decisionData],
    ['review', MODELS.review, response()],
    ['carbon', MODELS.carbon, response()],
  ]) {
    const expected =
      name === 'decision'
        ? 'https://generativelanguage.googleapis.com/v1beta/decisions'
        : AI_STUDIO_MODELS_BASE + profile.id + ':generateContent';
    const providers = createGeminiProviders({
      task: TASK,
      fetcher: async (url, options) => {
        assert.equal(url, expected);
        assert.equal(options.headers['x-goog-api-key'], keys.DECISIONS_API_KEY);
        assert.equal(options.redirect, 'error');
        return { ok: true, json: async () => body };
      },
    });
    await providers[name].grade(image, DEFAULTS, keys.DECISIONS_API_KEY);
  }
});
function harness({
  d = { score: 2, confidence: 0.6 },
  r = { score: 1 },
  c = {},
  failCarbon = false,
  change = false,
  manual = false,
  abort = false,
  captureComplete = true,
  failAction = null,
  stopAction = null,
} = {}) {
  const events = [],
    commits = [],
    actions = [],
    calls = [],
    data = { records: [] };
  let captures = 0,
    runner;
  const snap = {
    question: '18(4)',
    ready: true,
    identity: 'paper',
    autoKnown: true,
    autoSubmit: false,
    value: '',
    fieldId: 'field',
  };
  const reliable = {
    score: 3,
    confidence: 0.95,
    legible: true,
    answerAreaComplete: true,
    zeroBasis: 'none',
    transcription: 'answer',
    elapsedMs: 1,
  };
  runner = createGradingRunner({
    storage: {
      get: async () => structuredClone(data),
      set: async (v) => Object.assign(data, structuredClone(v)),
    },
    loadCredential: async () => keys.DECISIONS_API_KEY,
    site: createZhixueAdapter({
      connection: {
        currentTab: async () => ({ id: 1 }),
        inspect: async (t, a, p) => {
          actions.push(a);
          if (a === failAction) throw new Error('simulated page failure');
          if (a === stopAction) await runner.stop();
          if (a === 'commit') commits.push(p);
          return snap;
        },
      },
      evidence: async () => ({
        captureComplete,
        snapshot: snap,
        image,
        hash: change && captures++ ? 'changed' : 'same',
        acquireMs: 1,
      }),
    }),
    providers: {
      decision: {
        grade: async (i, s, k) => {
          calls.push(k);
          return { ...d, elapsedMs: 1 };
        },
      },
      review: {
        grade: async (i, s, k) => {
          calls.push(k);
          return { ...reliable, ...r };
        },
      },
      carbon: {
        grade: async (i, s, k, signal) => {
          calls.push(k);
          if (abort) {
            await runner.stop(typeof abort === 'string' ? abort : 'manual');
            signal.throwIfAborted();
          }
          if (failCarbon) throw new Error('Carbon HTTP 429');
          return { ...reliable, ...c };
        },
      },
    },
    emit: (e) => {
      events.push(e);
      if (e.state === 'human' && manual) runner.resolveHuman(3);
    },
  });
  return { runner, events, commits, actions, calls, data };
}
test('AUTO replaces human disagreement with Carbon and submits 3 once', async () => {
  const h = harness();
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(h.commits.length, 1);
  assert.equal(h.commits[0].score, 3);
  assert.equal(h.data.records[0].route, 'carbon');
  assert.deepEqual(h.calls, Array(3).fill(keys.DECISIONS_API_KEY));
  assert(!h.events.some((e) => e.state === 'human'));
  assert.equal(h.data.records[0].taskId, 'chemistry-18-4');
  assert.equal(h.data.records[0].taskVersion, '1.0.0');
  assert(Object.isFrozen(h.runner.settings));
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(h.commits.length, 1);
});

test('preview comparison preference does not force a second call during continuous grading', async () => {
  const settings = { ...DEFAULTS, compareOnPreview: true, mode: 'MANUAL', limit: 1 };
  const h = harness({ d: { score: 1, confidence: 0.97 } });
  await h.runner.start(settings, { preview: true });
  assert.equal(h.calls.length, 2);
  assert.equal(h.commits.length, 0);
  await h.runner.start(settings);
  assert.equal(h.calls.length, 3);
  assert.equal(h.commits.length, 1);
});

test('disabled and record-only precedent modes keep teacher notes out of later final review', async () => {
  for (const mode of ['record', 'off']) {
    const h = harness();
    const originalEmit = h.runner.emit;
    h.runner.emit = (event) => {
      originalEmit(event);
      if (event.state === 'human' && !event.idle) {
        if (mode === 'off') assert.equal(h.runner.resolveHuman(2, '示例'), false);
        assert(h.runner.resolveHuman(2, mode === 'record' ? '示例' : null));
      }
    };
    const site = h.runner.site;
    let paper = 1;
    h.runner.site = {
      ...site,
      snapshot: async (...args) => ({ ...(await site.snapshot(...args)), identity: String(paper) }),
      captureEvidence: async (...args) => {
        const item = await site.captureEvidence(...args);
        return { ...item, snapshot: { ...item.snapshot, identity: String(paper) } };
      },
      waitNext: async () => {
        paper++;
      },
    };
    await h.runner.start({ ...DEFAULTS, mode: 'MANUAL', precedentMode: mode, limit: 2 });
    assert.equal(h.commits.length, 2);
    assert.equal(h.calls.length, 4);
    assert.deepEqual(
      h.data.records.map((r) => r.precedent?.id),
      mode === 'record' ? ['P1', 'P2'] : [undefined, undefined],
    );
  }
});

test('AUTO stop alarm metadata distinguishes failures, automatic cancellation and intentional endings', async () => {
  for (const [options, settings, startOptions, expected] of [
    [{ c: { score: null } }, DEFAULTS, {}, true],
    [{ failCarbon: true }, DEFAULTS, {}, true],
    [{ change: true }, DEFAULTS, {}, true],
    [{ abort: 'tab-change' }, DEFAULTS, {}, true],
    [{ abort: 'navigation' }, DEFAULTS, {}, true],
    [{ abort: 'connection' }, DEFAULTS, {}, true],
    [{ abort: true }, DEFAULTS, {}, false],
    [{}, { ...DEFAULTS, limit: 1 }, {}, false],
    [{ failCarbon: true }, DEFAULTS, { preview: true }, false],
    [{ failAction: 'claim' }, { ...DEFAULTS, mode: 'MANUAL' }, {}, false],
  ]) {
    const h = harness(options);
    await h.runner.start(settings, startOptions);
    assert.equal(h.events.at(-1).idle, true);
    assert.equal(h.events.at(-1).autoStopped, expected, JSON.stringify(options));
  }
  const h = harness();
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  await h.runner.start({ ...DEFAULTS, limit: 1 }); // Duplicate-paper protection must alarm on the next run.
  assert.equal(h.events.at(-1).autoStopped, true);
});
test('AUTO stops for uncertainty, API failure, changed evidence and cancellation', async () => {
  for (const options of [
    { c: { score: null } },
    { c: { confidence: 0.6 } },
    { c: { answerAreaComplete: false } },
    { failCarbon: true },
    { change: true },
    { abort: true },
  ]) {
    const h = harness(options);
    await h.runner.start({ ...DEFAULTS, limit: 1 });
    assert.equal(h.commits.length, 0);
    assert(!h.events.some((e) => e.state === 'human'));
  }
});
test('preview submits nothing, high confidence bypasses reviews, manual accepts 3', async () => {
  const a = harness();
  await a.runner.start(DEFAULTS, { preview: true });
  assert.equal(a.commits.length, 0);
  assert.equal(a.data.records[0].status, 'preview');
  const b = harness({ d: { score: 3, confidence: 0.95 } });
  await b.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(b.calls.length, 1);
  assert.equal(b.commits[0].score, 3);
  const c = harness({ manual: true });
  await c.runner.start({ ...DEFAULTS, mode: 'MANUAL', limit: 1 });
  assert.equal(c.calls.length, 2);
  assert.equal(c.commits[0].score, 3);
});

const harmlessCrop = {
  score: 2,
  answerAreaComplete: false,
  cropAffectsScore: false,
  cropReason:
    '下桥文字被裁切；方程式完整正确得2分，上桥起点明确错误，双线桥必得0分，缺失文字不改变总分。',
};
test('Hydrogen agreement accepts harmless crop without requiring Carbon', async () => {
  const h = harness({ r: harmlessCrop });
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(h.commits[0]?.score, 2);
  assert.equal(h.calls.length, 2);
  assert.equal(h.data.records[0].review.answerAreaComplete, false);
  assert.equal(h.data.records[0].review.cropAffectsScore, false);
  assert.match(h.data.records[0].resolution, /裁切不影响/);
});
test('Carbon accepts decisive visible evidence despite unrelated cropped text', async () => {
  const h = harness({ r: { ...harmlessCrop, cropAffectsScore: true }, c: harmlessCrop });
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(h.commits[0]?.score, 2);
  assert.equal(h.calls.length, 3);
  assert.equal(h.data.records[0].route, 'carbon');
  assert.equal(h.data.records[0].carbon.cropReason, harmlessCrop.cropReason);
});
test('unanimous scores do not override consequential crop, missing rationale, low confidence or illegibility', async () => {
  for (const override of [
    { cropAffectsScore: true },
    { cropAffectsScore: undefined },
    { cropReason: '' },
    { cropReason: '   ' },
    { confidence: 0.6 },
    { legible: false },
  ]) {
    const h = harness({ r: { ...harmlessCrop, ...override }, c: { ...harmlessCrop, ...override } });
    await h.runner.start({ ...DEFAULTS, limit: 1 });
    assert.equal(h.commits.length, 0);
    assert.equal(h.data.records[0].status, 'unresolved');
  }
});
test('review parser requires explicit crop assessment and preserves its evidence', () => {
  const parsed = interpretReview(TASK, response({ ...valid, grade: 'score_2', ...harmlessCrop }));
  assert.equal(parsed.cropReason, harmlessCrop.cropReason);
  assert.equal(parsed.cropAffectsScore, false);
  assert.throws(() => interpretReview(TASK, response({ ...valid, cropAffectsScore: undefined })));
  assert.throws(() => interpretReview(TASK, response({ ...valid, cropAffectsScore: 'false' })));
});

const croppedProblem = {
  score: null,
  legible: false,
  answerAreaComplete: false,
  cropAffectsScore: true,
  cropReason: '下桥标注被图像底边截断，无法确定双线桥分。',
  problemType: 'card_crop',
  problemConfidence: 0.98,
  problemEvidence:
    '原图边缘切断已有下桥文字，关键电子标注缺失，无法确定总分；已排除漏答及截图问题。',
};
test('only Carbon receives the reporting schema and must return valid confidence', () => {
  const normal = makeReviewRequest(TASK, image, DEFAULTS),
    carbon = makeReviewRequest(TASK, image, DEFAULTS, { problemReview: true });
  assert(!normal.generationConfig.responseSchema.required.includes('problemConfidence'));
  assert(carbon.generationConfig.responseSchema.required.includes('problemConfidence'));
  for (const problemConfidence of [undefined, -1, 1.01, '0.99'])
    assert.throws(() => interpretReview(TASK, response({ ...valid, problemConfidence }), 'Carbon'));
});
test('problem reporting requires >=98% and every evidence condition, independent of scoring threshold', () => {
  assert(problemOutcome(croppedProblem, DEFAULTS, { captureComplete: true }));
  for (const override of [
    { problemConfidence: 0.97999 },
    { problemConfidence: NaN },
    { problemConfidence: 1.1 },
    { problemType: 'uncertain' },
    { problemEvidence: ' ' },
    { score: 2 },
    { answerAreaComplete: true },
    { cropAffectsScore: false },
    { cropReason: '' },
  ]) {
    assert.equal(
      problemOutcome(
        { ...croppedProblem, ...override },
        { ...DEFAULTS, reviewThreshold: 0.5 },
        { captureComplete: true },
      ),
      null,
    );
  }
  for (const settings of [
    { ...DEFAULTS, reportCropped: false },
    { ...DEFAULTS, mode: 'MANUAL' },
  ])
    assert.equal(problemOutcome(croppedProblem, settings, { captureComplete: true }), null);
  assert.equal(problemOutcome(croppedProblem, DEFAULTS, { captureComplete: false }), null);
});
test('98% Carbon crop verdict reports without entering a score, counts limit, and deduplicates', async () => {
  const h = harness({ c: croppedProblem });
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(h.commits.length, 0);
  assert.deepEqual(
    h.actions.filter((a) => ['prepareProblem', 'confirmProblem', 'waitNext'].includes(a)),
    ['prepareProblem', 'confirmProblem', 'waitNext'],
  );
  assert.equal(h.data.records[0].status, 'reported');
  assert.equal(h.data.records[0].score, null);
  assert.equal(h.runner.stats.reported, 1);
  await h.runner.start({ ...DEFAULTS, limit: 1 });
  assert.equal(h.actions.filter((a) => a === 'confirmProblem').length, 1);
});
test('preview reports recommendation only and <98% stops without opening report dialog', async () => {
  const h = harness({ c: croppedProblem });
  await h.runner.start(DEFAULTS, { preview: true });
  assert(!h.actions.includes('prepareProblem'));
  assert.equal(h.data.records[0].route, 'problem');
  const low = harness({ c: { ...croppedProblem, problemConfidence: 0.97 } });
  await low.runner.start({ ...DEFAULTS, limit: 1 });
  assert(!low.actions.includes('prepareProblem'));
  assert.equal(low.data.records[0].status, 'unresolved');
});
test('report stops on changed image, unverified capture, pause or UI error; ambiguous confirmation never retries', async () => {
  for (const options of [
    { change: true },
    { captureComplete: false },
    { stopAction: 'prepareProblem' },
    { failAction: 'prepareProblem' },
  ]) {
    const h = harness({ c: croppedProblem, ...options });
    await h.runner.start({ ...DEFAULTS, limit: 1 });
    assert(!h.actions.includes('confirmProblem'));
    assert.equal(h.commits.length, 0);
  }
  for (const failAction of ['confirmProblem', 'waitNext']) {
    const h = harness({ c: croppedProblem, failAction });
    await h.runner.start({ ...DEFAULTS, limit: 1 });
    assert.equal(h.runner.stats.reported, 0);
    assert(['report_intent', 'report_clicked'].includes(h.data.records[0].status));
    await h.runner.start({ ...DEFAULTS, limit: 1 });
    assert.equal(h.actions.filter((a) => a === 'confirmProblem').length, 1);
  }
});
