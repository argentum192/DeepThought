import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK, DEFAULTS } from '../src/app/task.js';
import { DEEPSEEK_BASE } from '../src/adapters/models/chat-compatible.js';
import { createRoutingPolicy, AUTO_TRUST_REVIEW_THRESHOLD } from '../src/policy/routing.js';
import { createGradingRunner } from '../src/app/create-runner.js';
import { createZhixueAdapter } from '../src/adapters/sites/zhixue/adapter.js';
import { SETTINGS_KEY } from '../src/persistence/settings.js';
import { buildRecordStats, exportRecordsToCsv } from '../src/domain/record-export.js';
import { buildPointBreakdown } from '../src/domain/grading-summary.js';
import { initializePanel } from '../src/ui/panel.js';
import { createPanelHarness } from './helpers/panel-harness.mjs';

const image = 'data:image/png;base64,YQ==';

function setupConnectedZhixue(h, paperId = 'fast-paper-1') {
  h.chrome.tabs.get = async () => ({
    id: 7,
    windowId: 10,
    active: true,
    url: 'https://www.zhixue.com/webmarking/',
  });
  h.chrome.scripting = {
    executeScript: async () => [
      {
        result: {
          ready: true,
          question: '18(4)',
          identity: paperId,
          autoKnown: true,
          autoSubmit: false,
          image,
          value: '',
          fieldId: 'f',
        },
      },
    ],
  };
}

function workflowHarness({
  decisions = [{ score: 3, confidence: 0.92 }],
  reviews = [{ score: 1, confidence: 0.95 }],
  carbons = [{ score: 2, confidence: 0.95 }],
  humanResolution = { score: 2, note: '允许等价写法' },
  resolveBackendHook = null,
} = {}) {
  const events = [];
  const commits = [];
  const calls = [];
  const requestedStages = [];
  const data = { records: [] };
  let paperIndex = 1;
  let dIdx = 0;
  let rIdx = 0;
  let cIdx = 0;

  const currentSnap = () => ({
    question: '18(4)',
    ready: true,
    identity: `paper-${paperIndex}`,
    autoKnown: true,
    autoSubmit: false,
    value: '',
    fieldId: 'field',
  });

  const reliableBase = {
    confidence: 0.95,
    legible: true,
    answerAreaComplete: true,
    cropAffectsScore: false,
    cropReason: '',
    zeroBasis: 'none',
    transcription: 'answer',
    reason: '符合细则',
    elapsedMs: 1,
  };

  let runner;
  const providers = {
    decision: {
      id: 'gemini-decision-2',
      grade: async (img, settings, key) => {
        calls.push({ stage: 'decision', key });
        const next = decisions[Math.min(dIdx++, decisions.length - 1)];
        return { elapsedMs: 1, ...next };
      },
    },
    review: {
      id: 'deepseek-chat',
      grade: async (img, settings, key) => {
        calls.push({ stage: 'review', key });
        const next = reviews[Math.min(rIdx++, reviews.length - 1)];
        return { ...reliableBase, ...next };
      },
    },
    carbon: {
      id: 'gemini-4-carbon',
      grade: async (img, settings, key) => {
        calls.push({ stage: 'carbon', key });
        const next = carbons[Math.min(cIdx++, carbons.length - 1)];
        return { ...reliableBase, ...next };
      },
    },
  };

  runner = createGradingRunner({
    storage: {
      get: async () => structuredClone(data),
      set: async (v) => Object.assign(data, structuredClone(v)),
    },
    resolveBackend(task, options) {
      const stages = options?.stages || ['decision', 'review', 'carbon'];
      requestedStages.push(stages);
      if (resolveBackendHook) resolveBackendHook(stages);
      return {
        providers,
        providerId: 'ai_studio',
        policy: createRoutingPolicy(task),
        loadCredential: async (reqStages = stages) => {
          requestedStages.push(reqStages);
          return Object.fromEntries(reqStages.map((s) => [s, `key-${s}`]));
        },
      };
    },
    site: createZhixueAdapter({
      connection: {
        currentTab: async () => ({ id: 1 }),
        inspect: async (tab, action, payload) => {
          const snap = currentSnap();
          if (action === 'commit') commits.push(payload);
          if (action === 'waitNext') paperIndex++;
          return snap;
        },
      },
      evidence: async () => ({
        captureComplete: true,
        snapshot: currentSnap(),
        image,
        hash: `hash-${paperIndex}`,
        acquireMs: 1,
      }),
    }),
    emit: (e) => {
      events.push(e);
      if (e.state === 'human' && e.humanRecordId && humanResolution) {
        runner.resolveHuman(humanResolution.score, humanResolution.note ?? null, e.humanRecordId);
      }
    },
  });

  return { runner, events, commits, calls, requestedStages, data };
}

test('FAST mode uses only decision on high confidence, routes uncertain papers directly to human even with precedents, and respects explicit compare preview', async () => {
  const policy = createRoutingPolicy(TASK);

  const highRoute = policy.reviewRoute(
    { score: 3, confidence: 0.85 },
    { ...DEFAULTS, mode: 'FAST', threshold: 0.8 },
  );
  assert.equal(highRoute.required, false);
  assert.equal(highRoute.fastHuman, undefined);
  assert.equal(highRoute.code, 'high_confidence');
  assert.match(highRoute.reason, /FAST 模式直接采用快判/);

  for (const decision of [
    { score: 2, confidence: 0.79 },
    { score: null, confidence: 0.95 },
    { score: 2, confidence: 0.95, pointMarksConflict: true, pointMarksConflictReason: '矛盾' },
  ]) {
    const route = policy.reviewRoute(decision, { ...DEFAULTS, mode: 'FAST', threshold: 0.8 });
    assert.equal(route.required, false);
    assert.equal(route.fastHuman, true);
    const outcome = policy.reconcile(decision, null, { ...DEFAULTS, mode: 'FAST', threshold: 0.8 });
    assert.equal(outcome.automatic, false);
    assert.equal(outcome.route, 'human');
    assert.match(outcome.reason, /FAST 模式仅使用快判/);
  }

  // High confidence direct commit in FAST mode requests only decision credentials.
  const direct = workflowHarness({ decisions: [{ score: 3, confidence: 0.91 }] });
  await direct.runner.start({ ...DEFAULTS, mode: 'FAST', limit: 1 });
  assert.deepEqual(direct.calls, [{ stage: 'decision', key: 'key-decision' }]);
  assert.deepEqual(direct.requestedStages, [['decision'], ['decision']]);
  assert.equal(direct.commits.length, 1);
  assert.equal(direct.commits[0].score, 3);
  assert.equal(direct.data.records[0].route, 'decision');

  // Uncertain papers in FAST mode go straight to human and never invoke review or carbon even after teacher precedents accumulate.
  const humanFlow = workflowHarness({
    decisions: [
      { score: 2, confidence: 0.72 },
      { score: null, confidence: 0.9 },
      {
        score: 2,
        confidence: 0.93,
        pointMarksConflict: true,
        pointMarksConflictReason: '得分点与总分矛盾',
      },
    ],
    humanResolution: { score: 2, note: '沿用细则第2条' },
  });
  await humanFlow.runner.start({
    ...DEFAULTS,
    mode: 'FAST',
    precedentMode: 'review',
    limit: 3,
  });
  assert.equal(humanFlow.calls.length, 3);
  assert(humanFlow.calls.every((c) => c.stage === 'decision'));
  assert.equal(humanFlow.commits.length, 3);
  assert.equal(humanFlow.events.filter((e) => e.state === 'human').length, 3);
  assert.equal(humanFlow.data.records[0].stats?.reviewed ?? 0, 0);
  assert.equal(humanFlow.events.at(-1).stats.reviewed, 0);
  assert.equal(humanFlow.events.at(-1).stats.carbon, 0);

  // compareOnPreview does not force review calls in FAST normal preview, while explicit compare=true does (without carbon or commit).
  const normalPreview = workflowHarness({ decisions: [{ score: 2, confidence: 0.65 }] });
  await normalPreview.runner.start(
    { ...DEFAULTS, mode: 'FAST', compareOnPreview: true },
    { preview: true },
  );
  assert.deepEqual(
    normalPreview.calls.map((c) => c.stage),
    ['decision'],
  );
  assert.equal(normalPreview.commits.length, 0);
  assert.equal(normalPreview.data.records[0].route, 'human');

  const comparePreview = workflowHarness({
    decisions: [{ score: 2, confidence: 0.92 }],
    reviews: [{ score: 1, confidence: 0.95 }],
  });
  await comparePreview.runner.start(
    { ...DEFAULTS, mode: 'FAST' },
    { preview: true, compare: true },
  );
  assert.deepEqual(
    comparePreview.calls.map((c) => c.stage),
    ['decision', 'review'],
  );
  assert.equal(comparePreview.commits.length, 0);
  assert.equal(comparePreview.data.records[0].route, 'human');
});

test('AUTO autoTrustHighReview skips carbon on >= 90% reliable disagreement and preserves strict boundary guards', async () => {
  assert.equal(AUTO_TRUST_REVIEW_THRESHOLD, 0.9);
  const policy = createRoutingPolicy(TASK);
  const baseReview = {
    score: 1,
    confidence: 0.95,
    legible: true,
    answerAreaComplete: true,
    cropAffectsScore: false,
    cropReason: '',
    zeroBasis: 'none',
    transcription: '答案',
  };

  // Switch off => still requires human/carbon on disagreement.
  const whenOff = policy.reconcile({ score: 2, confidence: 0.6 }, baseReview, {
    ...DEFAULTS,
    mode: 'AUTO',
    autoTrustHighReview: false,
  });
  assert.equal(whenOff.automatic, false);

  // Switch on + boundary >= 90% (including safe crop) => review_override.
  for (const variant of [
    { confidence: 0.9 },
    { confidence: 0.95, answerAreaComplete: false, cropAffectsScore: false, cropReason: '空白边' },
  ]) {
    const out = policy.reconcile(
      { score: 2, confidence: 0.6 },
      { ...baseReview, ...variant },
      { ...DEFAULTS, mode: 'AUTO', autoTrustHighReview: true },
    );
    assert.equal(out.automatic, true);
    assert.equal(out.route, 'review_override');
    assert.equal(out.score, 1);
    assert.match(out.reason, /跳过 Carbon 直接采用复核分/);
  }

  // Cases that MUST NOT trigger review_override.
  for (const [decision, reviewVariant, settingsPatch] of [
    [{ score: 2, confidence: 0.6 }, { confidence: 0.899 }, {}],
    [{ score: 2, confidence: 0.6 }, { confidence: 0.92 }, { reviewThreshold: 0.95 }],
    [{ score: 2, confidence: 0.6 }, { legible: false }, {}],
    [{ score: 2, confidence: 0.6 }, { answerAreaComplete: false, cropAffectsScore: true }, {}],
    [
      { score: 2, confidence: 0.6 },
      { pointMarksConflict: true, pointMarksConflictReason: '矛盾' },
      {},
    ],
    [{ score: 2, confidence: 0.6 }, { score: null }, {}],
    [{ score: null, confidence: 0.9 }, { score: 1 }, {}],
    [{ score: 2, confidence: 0.6 }, { confidence: 0.96 }, { mode: 'MANUAL' }],
  ]) {
    const out = policy.reconcile(
      decision,
      { ...baseReview, ...reviewVariant },
      { ...DEFAULTS, mode: 'AUTO', autoTrustHighReview: true, ...settingsPatch },
    );
    assert.equal(out.automatic, false, JSON.stringify({ decision, reviewVariant, settingsPatch }));
    assert.notEqual(out.route, 'review_override');
  }

  // Engine execution with autoTrustHighReview enabled skips carbon and commits review score.
  const overridden = workflowHarness({
    decisions: [{ score: 2, confidence: 0.65 }],
    reviews: [{ score: 1, confidence: 0.9 }],
  });
  await overridden.runner.start({
    ...DEFAULTS,
    mode: 'AUTO',
    autoTrustHighReview: true,
    limit: 1,
  });
  assert.deepEqual(
    overridden.calls.map((c) => c.stage),
    ['decision', 'review'],
  );
  assert.equal(overridden.events.at(-1).stats.carbon, 0);
  assert.equal(overridden.commits.length, 1);
  assert.equal(overridden.commits[0].score, 1);
  assert.equal(overridden.data.records[0].route, 'review_override');

  // Engine falls back to carbon when review confidence is 0.899 (< 0.90).
  const fallbackCarbon = workflowHarness({
    decisions: [{ score: 2, confidence: 0.65 }],
    reviews: [{ score: 1, confidence: 0.899 }],
    carbons: [{ score: 2, confidence: 0.95 }],
  });
  await fallbackCarbon.runner.start({
    ...DEFAULTS,
    mode: 'AUTO',
    autoTrustHighReview: true,
    limit: 1,
  });
  assert.deepEqual(
    fallbackCarbon.calls.map((c) => c.stage),
    ['decision', 'review', 'carbon'],
  );
  assert.equal(fallbackCarbon.events.at(-1).stats.carbon, 1);
  assert.equal(fallbackCarbon.commits[0].score, 2);
  assert.equal(fallbackCarbon.data.records[0].route, 'carbon');
});

test('panel UI toggles, persistence, FAST launch without review key, skipped evidence card and exports all work cleanly', async (t) => {
  const h = createPanelHarness(
    {
      geminiCredential: 'AIzaFastOnlyKey',
      activeModelService: 'mixed',
      stageModelRouting: {
        decision: { provider: 'google', model: 'gemini-decision-2' },
        review: { provider: DEEPSEEK_BASE, model: 'deepseek-chat' },
        carbon: { provider: DEEPSEEK_BASE, model: 'deepseek-reasoner' },
      },
      // Note: modelCredential for DeepSeek is intentionally missing!
    },
    { geminiCredential: '' },
  );
  setupConnectedZhixue(h);
  const get = (id) => h.elements.get(id);
  await initializePanel(h);

  // Default mode is AUTO => autoTrustRow visible.
  assert.equal(get('mode').value, 'AUTO');
  assert.equal(get('autoTrustRow').hidden, false);
  assert.equal(get('autoTrustHighReview').checked, false);

  get('autoTrustHighReview').checked = true;
  get('autoTrustHighReview').onchange();
  assert.match(get('routingRule').textContent, /复审把握 ≥ 90% 时跳过终审直提/);

  get('reviewThreshold').value = '0.95';
  get('reviewThreshold').oninput();
  assert.match(get('routingRule').textContent, /复审把握 ≥ 95% 时跳过终审直提/);

  get('mode').value = 'MANUAL';
  get('mode').onchange();
  assert.equal(get('autoTrustRow').hidden, true);
  assert.match(get('routingRule').textContent, /分歧先核对本轮判例/);

  get('mode').value = 'FAST';
  get('mode').onchange();
  assert.equal(get('autoTrustRow').hidden, true);
  assert.match(get('routingRule').textContent, /无法判断直接交由人工/);

  // Save and reload panel: persisted settings restore mode=FAST and autoTrustHighReview=true.
  await get('saveSettings').onclick();
  assert.equal(h.data[SETTINGS_KEY].mode, 'FAST');
  assert.equal(h.data[SETTINGS_KEY].autoTrustHighReview, true);

  const h2 = createPanelHarness(structuredClone(h.data), { geminiCredential: '' });
  setupConnectedZhixue(h2, 'fast-paper-ui');
  const get2 = (id) => h2.elements.get(id);
  await initializePanel(h2);
  assert.equal(get2('mode').value, 'FAST');
  assert.equal(get2('autoTrustRow').hidden, true);
  assert.equal(get2('autoTrustHighReview').checked, true);

  // Switching to AUTO shows the persisted checked autoTrustHighReview toggle.
  get2('mode').value = 'AUTO';
  get2('mode').onchange();
  assert.equal(get2('autoTrustRow').hidden, false);
  get2('mode').value = 'FAST';
  get2('mode').onchange();

  // Mock Google Decisions endpoint returning uncertain low-confidence score in FAST preview.
  // Because DeepSeek keys are missing for review/carbon, this proves FAST never asks for them.
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    return {
      ok: true,
      json: async () => ({
        answers: {
          grade: {
            type: 'choice',
            choice: 'score_2',
            confidence: 0.61,
            probabilities: {
              score_0: 0.05,
              score_1: 0.1,
              score_2: 0.61,
              score_3: 0.2,
              review: 0.04,
            },
          },
        },
      }),
    };
  });

  await get2('previewBoth').onclick();
  assert.equal(get2('stageReview').getAttribute('data-stage-state'), 'skipped');
  assert.equal(get2('review').textContent, '无需调用');
  assert.equal(get2('stageCarbon').getAttribute('data-stage-state'), 'skipped');
  assert.equal(get2('carbon').textContent, '无需调用');
  assert.match(get2('reason').textContent, /FAST 模式仅使用快判/);

  // Domain stats, summary breakdown and CSV export for review_override.
  const breakdown = buildPointBreakdown({
    task: TASK,
    decision: { pointMarks: { equation: 'missed', balance: 'missed', bridge: 'earned' } },
    review: { pointMarks: { equation: 'earned', balance: 'missed', bridge: 'earned' } },
    route: 'review_override',
  });
  assert.equal(breakdown[0].status, 'earned');

  const records = [
    {
      schemaVersion: 1,
      status: 'submitted',
      route: 'review_override',
      score: 1,
      maxScore: 3,
      question: '18(4)',
      decision: { score: 2, confidence: 0.65 },
      review: { score: 1, confidence: 0.94, pointMarks: { equation: 'earned' } },
      carbon: null,
      resolution: '跳过终审采用复核分',
    },
    {
      schemaVersion: 1,
      status: 'submitted',
      route: 'human',
      score: 2,
      maxScore: 3,
      question: '18(4)',
      decision: { score: 2, confidence: 0.7 },
      review: null,
      carbon: null,
      resolution: 'FAST 模式转人工',
    },
  ];
  const stats = buildRecordStats(records, TASK);
  assert.equal(stats.autoCount, 1);
  assert.equal(stats.autoRate, 50);
  const csv = exportRecordsToCsv(records, TASK);
  assert.match(csv, /复核直通/);
});
