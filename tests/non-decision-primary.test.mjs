import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { TASK, DEFAULTS } from '../src/app/task.js';
import {
  MODELS,
  supportsThinkingBudget,
  supportsThinkingLevel,
} from '../src/adapters/models/gemini/config.js';
import { makeReviewRequest } from '../src/adapters/models/gemini/review.js';
import {
  createGeminiProviders,
  primaryAssessment,
} from '../src/adapters/models/gemini/providers.js';
import {
  DEEPSEEK_BASE,
  DEEPSEEK_PRESET,
  OPENROUTER_BASE,
  checkSingleChatModel,
  createChatStageProvider,
  isDeepSeekTextOnlyModel,
  isDeepSeekVisionModel,
} from '../src/adapters/models/chat-compatible.js';
import { generateQuestionRubric } from '../src/adapters/models/rubric-generator.js';
import { createRoutingPolicy } from '../src/policy/routing.js';
import { WorkflowEngine } from '../src/workflow/engine.js';
import { createJournal } from '../src/persistence/journal.js';
import { createGradingRecord } from '../src/persistence/grading-record.js';
import { buildFastPassSummary, collectQualityFlags } from '../src/domain/grading-summary.js';
import { exportRecordsToCsv, exportRecordsToXlsx } from '../src/domain/record-export.js';
import { createEvidenceView } from '../src/ui/evidence-view.js';
import { initializePanel } from '../src/ui/panel.js';
import { createPanelHarness } from './helpers/panel-harness.mjs';

const image = 'data:image/png;base64,YQ==';
const baseReviewPayload = {
  grade: 'score_2',
  legible: true,
  answerAreaComplete: true,
  cropAffectsScore: false,
  cropReason: '',
  zeroBasis: 'none',
  confidence: 0.96,
  transcription: 'Cl2 + 2NaOH = NaCl + NaClO + H2O',
  reason: '方程式配平正确得2分，双线桥漏画扣1分',
  pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
  pointNotes: { equation: '化学式正确', balance: '配平正确', bridge: '未见双线桥' },
};

const geminiWrap = (payload, usageMetadata = { totalTokenCount: 120 }) => ({
  ok: true,
  json: async () => ({
    candidates: [
      {
        finishReason: 'STOP',
        content: { parts: [{ text: JSON.stringify(payload) }] },
      },
    ],
    usageMetadata,
  }),
});

async function readZipEntryText(zipBytes, entryName) {
  const buf = Buffer.from(zipBytes);
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const compLen = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const comp = buf.subarray(dataStart, dataStart + compLen);
    if (name === entryName) return inflateRawSync(comp).toString('utf8');
    pos = dataStart + compLen;
  }
  return '';
}

test('Google generative primary sets thinkingBudget on 2.5 models, injects grade criteria and leaves review/carbon untouched', async () => {
  assert.equal(supportsThinkingBudget('gemini-2.5-flash'), true);
  assert.equal(supportsThinkingBudget('models/gemini-2.5-pro-preview-05-06'), true);
  assert.equal(supportsThinkingBudget('gemini-2.5-flash-image'), false);
  assert.equal(supportsThinkingBudget('gemini-4-neon'), false);
  assert.equal(supportsThinkingLevel('gemini-4-neon'), true);

  const primaryReq = makeReviewRequest(TASK, image, DEFAULTS, { primary: true });
  const reviewReq = makeReviewRequest(TASK, image, DEFAULTS);
  assert(primaryReq.systemInstruction.parts[0].text.includes('各分数档定义：'));
  assert(primaryReq.systemInstruction.parts[0].text.includes('score_3：'));
  assert(primaryReq.systemInstruction.parts[0].text.includes('保守评估 confidence'));
  assert(!reviewReq.systemInstruction.parts[0].text.includes('各分数档定义：'));

  const seenBodies = [];
  const providers = createGeminiProviders({
    task: TASK,
    models: {
      decision: 'gemini-2.5-flash',
      review: 'gemini-2.5-pro',
      carbon: 'gemini-4-neon',
    },
    fetcher: async (url, opts) => {
      seenBodies.push({ url, body: JSON.parse(opts.body) });
      return geminiWrap({
        ...baseReviewPayload,
        problemType: 'none',
        problemConfidence: 0,
        problemEvidence: '',
      });
    },
  });

  const decRes = await providers.decision.grade(image, DEFAULTS, 'key');
  assert.equal(decRes.confidenceKind, 'self');
  await providers.review.grade(image, DEFAULTS, 'key');
  await providers.carbon.grade(image, DEFAULTS, 'key');

  assert.deepEqual(seenBodies[0].body.generationConfig.thinkingConfig, { thinkingBudget: 512 });
  assert.equal(seenBodies[1].body.generationConfig.thinkingConfig, undefined);
  assert.deepEqual(seenBodies[2].body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
});

test('primaryAssessment records rejection metadata and routing blocks false review_zero on self-assessed primaries', () => {
  const started = performance.now();
  const illegible = primaryAssessment({ ...baseReviewPayload, score: 2, legible: false }, started);
  assert.equal(illegible.score, null);
  assert.equal(illegible.evidenceRejected, true);
  assert.equal(illegible.rawScore, 2);
  assert.match(illegible.evidenceRejectionReason, /可见证据不足以可靠判读/);

  const cropped = primaryAssessment(
    { ...baseReviewPayload, score: 2, cropAffectsScore: true },
    started,
  );
  assert.equal(cropped.score, null);
  assert.equal(cropped.evidenceRejected, true);
  assert.match(cropped.evidenceRejectionReason, /裁切仍可能改变得分/);

  const missingCropReason = primaryAssessment(
    { ...baseReviewPayload, score: 1, answerAreaComplete: false, cropReason: ' ' },
    started,
  );
  assert.equal(missingCropReason.score, null);
  assert.equal(missingCropReason.evidenceRejected, true);
  assert.match(missingCropReason.evidenceRejectionReason, /未确认裁切不影响得分或缺少依据/);

  const policy = createRoutingPolicy(TASK);
  const autoRoute = policy.reviewRoute(illegible, DEFAULTS);
  assert.equal(autoRoute.required, true);
  assert.equal(autoRoute.code, 'evidence_insufficient');
  assert.match(autoRoute.reason, /证据未通过核验/);

  const fastRoute = policy.reviewRoute(illegible, { ...DEFAULTS, mode: 'FAST' });
  assert.equal(fastRoute.required, false);
  assert.equal(fastRoute.fastHuman, true);
  assert.equal(fastRoute.code, 'evidence_insufficient');

  const blankReview = {
    score: 0,
    confidence: 0.96,
    legible: true,
    answerAreaComplete: true,
    cropAffectsScore: false,
    cropReason: '',
    zeroBasis: 'blank',
    transcription: '',
  };

  // Self-assessed primary with rawScore > 0 or cropAffectsScore=true must NOT trigger review_zero.
  const blockedByRaw = policy.reconcile(illegible, blankReview, DEFAULTS);
  assert.equal(blockedByRaw.automatic, false);
  assert.notEqual(blockedByRaw.route, 'review_zero');
  assert.match(blockedByRaw.reason, /证据未通过核验/);

  const blockedByCrop = policy.reconcile(
    { ...cropped, rawScore: null, score: null },
    blankReview,
    DEFAULTS,
  );
  assert.equal(blockedByCrop.automatic, false);
  assert.notEqual(blockedByCrop.route, 'review_zero');

  // Native Decisions abstention (no confidenceKind: 'self') still permits review_zero.
  const decisionsZero = policy.reconcile({ score: null, confidence: 0.7 }, blankReview, DEFAULTS);
  assert.equal(decisionsZero.automatic, true);
  assert.equal(decisionsZero.route, 'review_zero');
});

test('requireReviewForNonDecision forces independent review on self-confidence primaries in AUTO/MANUAL without affecting FAST or Decisions', () => {
  const policy = createRoutingPolicy(TASK);
  const selfMax = { score: 3, confidence: 1.0, confidenceKind: 'self' };

  const forcedAuto = policy.reviewRoute(selfMax, {
    ...DEFAULTS,
    mode: 'AUTO',
    threshold: 0.99,
    requireReviewForNonDecision: true,
  });
  assert.equal(forcedAuto.required, true);
  assert.equal(forcedAuto.code, 'self_confidence_review');

  const forcedManual = policy.reviewRoute(selfMax, {
    ...DEFAULTS,
    mode: 'MANUAL',
    requireReviewForNonDecision: true,
  });
  assert.equal(forcedManual.required, true);
  assert.equal(forcedManual.code, 'self_confidence_review');

  const allowedWhenOff = policy.reviewRoute(selfMax, {
    ...DEFAULTS,
    mode: 'AUTO',
    requireReviewForNonDecision: false,
  });
  assert.equal(allowedWhenOff.required, false);
  assert.equal(allowedWhenOff.code, 'high_confidence');

  const fastMode = policy.reviewRoute(selfMax, {
    ...DEFAULTS,
    mode: 'FAST',
    requireReviewForNonDecision: true,
  });
  assert.equal(fastMode.required, false);
  assert.equal(fastMode.code, 'high_confidence');

  const decisionsHigh = policy.reviewRoute(
    { score: 3, confidence: 0.9 },
    { ...DEFAULTS, mode: 'AUTO', requireReviewForNonDecision: true },
  );
  assert.equal(decisionsHigh.required, false);
  assert.equal(decisionsHigh.code, 'high_confidence');
});

test('chat-compatible decision strips <think>, extracts wrapped JSON, retries once without response_format on 400 and preserves usage', async () => {
  const bodies = [];
  let attempt = 0;
  const provider = createChatStageProvider({
    task: TASK,
    stage: 'decision',
    base: OPENROUTER_BASE,
    model: 'anthropic/claude-sonnet-4',
    fetcher: async (_url, opts) => {
      bodies.push(JSON.parse(opts.body));
      attempt++;
      if (attempt === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({
            error: { message: 'Provider does not support response_format json_object' },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          usage: { prompt_tokens: 100, completion_tokens: 50 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  '<think>先分析方程式与双线桥 {fake}</think>\n以下是结果：\n```json\n' +
                  JSON.stringify(baseReviewPayload) +
                  '\n```\n请查收。',
              },
            },
          ],
        }),
      };
    },
  });

  const res = await provider.grade(image, DEFAULTS, 'sk-or-v1-demo');
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
  assert.equal(bodies[1].response_format, undefined);
  assert.equal(res.score, 2);
  assert.equal(res.confidenceKind, 'self');
  assert.deepEqual(res.usage, { prompt_tokens: 100, completion_tokens: 50 });

  // Non-response_format 400 must fail immediately without retry and expose status.
  let noRetryCalls = 0;
  const failingProvider = createChatStageProvider({
    task: TASK,
    stage: 'decision',
    base: OPENROUTER_BASE,
    model: 'deepseek-chat',
    fetcher: async () => {
      noRetryCalls++;
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: { message: 'Invalid image_url input' } }),
      };
    },
  });
  await assert.rejects(failingProvider.grade(image, DEFAULTS, 'sk-or-v1-demo'), (err) => {
    assert.equal(err.status, 400);
    assert.match(err.message, /HTTP 400/);
    return true;
  });
  assert.equal(noRetryCalls, 1);
});

test('WorkflowEngine handles decision format errors gracefully in MANUAL/FAST while stopping strictly in AUTO or on HTTP errors', async () => {
  const snap = {
    question: '18(4)',
    ready: true,
    identity: 'paper-1',
    autoKnown: true,
    autoSubmit: false,
    value: '',
    fieldId: 'f',
  };

  function makeEngine({ mode, decisionImpl }) {
    let paper = 1;
    const data = { records: [] };
    const events = [];
    const commits = [];
    let reviewCalls = 0;
    let carbonCalls = 0;
    const engine = new WorkflowEngine({
      task: TASK,
      policy: createRoutingPolicy(TASK),
      journal: createJournal({
        get: async () => structuredClone(data),
        set: async (v) => Object.assign(data, structuredClone(v)),
      }),
      loadCredential: async () => 'k',
      providers: {
        decision: { id: 'qwen-vl', grade: decisionImpl },
        review: {
          id: 'r',
          grade: async () => {
            reviewCalls++;
            return {};
          },
        },
        carbon: {
          id: 'c',
          grade: async () => {
            carbonCalls++;
            return {};
          },
        },
      },
      site: {
        assertTask() {},
        currentTab: async () => ({ id: 1 }),
        snapshot: async () => ({ ...snap, identity: `paper-${paper}` }),
        captureEvidence: async () => ({
          captureComplete: true,
          snapshot: { ...snap, identity: `paper-${paper}` },
          image,
          hash: `hash-${paper}`,
          acquireMs: 1,
        }),
        claim: async () => {},
        release: async () => {},
        cancelProblem: async () => {},
        commit: async (_tab, payload) => commits.push(payload),
        waitNext: async () => {
          paper++;
        },
      },
      emit: (e) => {
        events.push(e);
        if (e.state === 'human' && e.humanRecordId) {
          engine.resolveHuman(2, `判例-${paper}`, e.humanRecordId);
        }
      },
    });
    return {
      engine,
      data,
      events,
      commits,
      counts: () => ({ reviewCalls, carbonCalls }),
      run: (limit = 1) => engine.start({ ...DEFAULTS, mode, limit }),
    };
  }

  // MANUAL mode: first paper succeeds via human precedent, second paper fails JSON parse and falls back to human without stopping or calling review/carbon.
  let manualIdx = 0;
  const manualRun = makeEngine({
    mode: 'MANUAL',
    decisionImpl: async () => {
      manualIdx++;
      if (manualIdx === 1) return { score: 2, confidence: 0.9, elapsedMs: 5 };
      throw new Error('qwen-vl 返回的 JSON 无效');
    },
  });
  await manualRun.run(2);
  assert.deepEqual(
    manualRun.commits.map((c) => c.score),
    [2, 2],
  );
  assert.deepEqual(manualRun.counts(), { reviewCalls: 0, carbonCalls: 0 });
  assert.equal(manualRun.data.records[1].decisionError, 'qwen-vl 返回的 JSON 无效');
  assert.equal(manualRun.data.records[1].reviewTrigger, 'decision_error');
  assert.equal(
    manualRun.events.find((e) => e.decisionError)?.decisionError,
    'qwen-vl 返回的 JSON 无效',
  );

  // FAST mode: length truncation also falls back to human.
  const fastRun = makeEngine({
    mode: 'FAST',
    decisionImpl: async () => {
      throw new Error('快判未完整返回评分结果（输出被长度截断）');
    },
  });
  await fastRun.run(1);
  assert.equal(fastRun.commits.length, 1);
  assert.match(fastRun.data.records[0].decisionError, /长度截断/);

  // AUTO mode: format error still stops strictly with autoStopped=true.
  const autoRun = makeEngine({
    mode: 'AUTO',
    decisionImpl: async () => {
      throw new Error('qwen-vl 返回的 JSON 无效');
    },
  });
  await autoRun.run(1);
  assert.equal(autoRun.commits.length, 0);
  assert.equal(autoRun.events.at(-1).autoStopped, true);

  // MANUAL mode + HTTP 429 error must still stop instead of routing to human.
  const httpRun = makeEngine({
    mode: 'MANUAL',
    decisionImpl: async () => {
      throw new Error('快判请求失败（HTTP 429）：限流');
    },
  });
  await httpRun.run(1);
  assert.equal(httpRun.commits.length, 0);
  assert.equal(
    httpRun.events.some((e) => e.state === 'error'),
    true,
  );
});

test('records, quality flags, fast-pass summary and CSV/XLSX exports retain self-assessment metadata safely', async () => {
  const selfDecision = primaryAssessment(
    { ...baseReviewPayload, score: 2, legible: false, cropReason: '下边缘略裁切' },
    performance.now(),
  );
  const record = createGradingRecord({
    task: TASK,
    settings: DEFAULTS,
    rubricHash: 'abc',
    snapshot: { identity: 'p1' },
    item: { hash: 'img1', acquireMs: 10, source: 'dom' },
    decision: selfDecision,
    review: null,
    carbon: null,
    outcome: { route: 'human', score: null, reason: '证据未通过核验' },
    routing: { code: 'evidence_insufficient', reason: '证据未通过核验' },
    decisionError: '',
    reviewError: '',
    carbonError: '',
    providerId: 'openrouter',
    modelIds: { decision: 'google/gemini-2.5-flash', review: 'r', carbon: 'c' },
  });

  assert.equal(record.decision.confidenceKind, 'self');
  assert.equal(record.decision.transcription, baseReviewPayload.transcription);
  assert.equal(record.decision.reason, baseReviewPayload.reason);
  assert.deepEqual(record.decision.pointNotes, baseReviewPayload.pointNotes);
  assert.equal(record.decision.evidenceRejected, true);
  assert.equal(record.decision.rawScore, 2);
  assert(!JSON.stringify(record).includes('base64'));

  const probRecord = createGradingRecord({
    task: TASK,
    settings: DEFAULTS,
    rubricHash: 'abc',
    snapshot: { identity: 'p2' },
    item: { hash: 'img2', acquireMs: 10, source: 'dom' },
    decision: { score: 3, confidence: 0.94, pointMarks: null, elapsedMs: 15 },
    review: null,
    carbon: null,
    outcome: { route: 'decision', score: 3, reason: '直通' },
    routing: { code: 'high_confidence', reason: '直通' },
    reviewError: '',
    carbonError: '',
    providerId: 'ai_studio',
    modelIds: MODELS,
  });
  assert.equal(probRecord.decision.confidenceKind, 'prob');

  const flags = collectQualityFlags({ decisionError: 'JSON 无效' });
  assert.equal(flags[0].tone, 'danger');
  assert.match(flags[0].text, /快判解析异常：JSON 无效/);

  const selfSummary = buildFastPassSummary({
    task: TASK,
    decision: { score: 3, confidence: 0.95, confidenceKind: 'self' },
    outcome: { score: 3 },
  });
  assert.match(selfSummary, /快判以自评 95\.0%/);

  const probSummary = buildFastPassSummary({
    task: TASK,
    decision: { score: 3, confidence: 0.95 },
    outcome: { score: 3 },
  });
  assert.match(probSummary, /快判以置信度 95\.0%/);

  const exportRecords = [
    {
      ...record,
      status: 'submitted',
      score: 2,
      decision: { ...record.decision, confidence: 0.96 },
    },
    { ...probRecord, status: 'submitted' },
  ];
  const csv = exportRecordsToCsv(exportRecords, TASK);
  assert.match(csv, /96\.0%（自评）/);
  assert.match(csv, /94\.0%/);
  assert(!csv.includes('94.0%（自评）'));

  const xlsxBytes = await exportRecordsToXlsx(exportRecords, TASK);
  const sheet2 = await readZipEntryText(xlsxBytes, 'xl/worksheets/sheet2.xml');
  assert.match(sheet2, /96\.0%（自评）/);
  assert.match(sheet2, /94\.0%/);
  assert(!sheet2.includes('94.0%（自评）'));
});

test('panel UI shows routing risk notices, wires requireReviewForNonDecision toggle and renders decision errors', async () => {
  const h = createPanelHarness({}, { geminiCredential: 'AIzaTest' });
  const get = (id) => h.elements.get(id);
  const { view } = await initializePanel(h);

  // Default Google Decisions setup has no warning notice and requireReviewForNonDecision enabled.
  assert.equal(get('routingNotice').hidden, true);
  assert.equal(get('requireReviewForNonDecision').checked, true);

  // Switching decision slot to a generative model triggers warning; matching review model adds same-model warning.
  get('model_decision').value = 'gemini-2.5-flash';
  get('model_decision').oninput();
  assert.equal(get('routingNotice').hidden, false);
  assert.match(get('routingNotice').textContent, /生成式视觉模型/);
  assert.doesNotMatch(get('routingNotice').textContent, /相同模型/);

  get('model_review').value = 'gemini-2.5-flash';
  get('model_review').oninput();
  assert.match(get('routingNotice').textContent, /相同模型/);

  // DeepSeek default vision model (deepseek-flash) must NOT trigger text-only warning, while text-only models MUST warn.
  get('provider_review').value = DEEPSEEK_BASE;
  get('provider_review').onchange();
  assert.equal(get('model_review').value, 'deepseek-flash');
  assert.doesNotMatch(get('routingNotice').textContent, /不支持图片输入/);

  get('model_review').value = 'deepseek-v4-pro';
  get('model_review').oninput();
  assert.match(get('routingNotice').textContent, /不支持图片输入/);
  assert.match(get('routingNotice').textContent, /deepseek-flash/);

  get('model_review').value = 'deepseek-chat';
  get('model_review').oninput();
  assert.match(get('routingNotice').textContent, /不支持图片输入/);

  // Applying non-decision Google config updates routingRule and keeps requireReviewForNonDecision effective.
  get('provider_review').value = 'google';
  get('provider_review').onchange();
  get('model_review').value = 'gemini-4-hydrogen';
  get('model_review').oninput();
  await get('applyProvider').onclick();
  assert.equal(get('decisionConfidence').textContent, '快判自评门槛');
  assert.match(get('routingRule').textContent, /^非决策快判（强制独立复核）/);

  get('requireReviewForNonDecision').checked = false;
  get('requireReviewForNonDecision').onchange();
  assert.match(get('routingRule').textContent, /^快判自评 ≥ 80\.0% 直通/);

  await get('saveSettings').onclick();
  const hReloaded = createPanelHarness(structuredClone(h.data), { geminiCredential: 'AIzaTest' });
  await initializePanel(hReloaded);
  assert.equal(hReloaded.elements.get('requireReviewForNonDecision').checked, false);
  assert.match(hReloaded.elements.get('routingRule').textContent, /^快判自评 ≥ 80\.0% 直通/);

  // Lock state disables requireReviewForNonDecision during a run.
  view.lock(true, true);
  assert.equal(get('requireReviewForNonDecision').disabled, true);
  view.lock(false, false);

  // Evidence view marks decision stage error and displays quality flag when decisionError occurs.
  const ev = createEvidenceView({
    document: h.document,
    $: (id) => h.elements.get(id),
    text: (id, value) => {
      h.elements.get(id).textContent = value;
    },
    getTask: () => TASK,
    formatScore: (v) => String(v),
    formatPercent: (v) => `${(v * 100).toFixed(1)}%`,
  });
  ev.renderEvent({
    state: 'result',
    decision: { score: null, confidence: null, error: '返回无效 JSON' },
    decisionError: '返回无效 JSON',
    outcome: { route: 'human', reason: '快判结果异常' },
    routing: { code: 'decision_error', reason: '快判结果解析失败' },
  });
  assert.equal(get('stageDecision').getAttribute('data-stage-state'), 'error');
  assert.equal(get('decision').textContent, '快判结果无效');
  assert.equal(get('qualityFlags').children.length, 1);
  assert.match(get('qualityFlags').children[0].textContent, /快判解析异常：返回无效 JSON/);
});

test('DeepSeek deepseek-flash works as primary decision model, health check, carbon, FAST standalone, AUTO mixed routing and rubric generation', async (t) => {
  assert.equal(DEEPSEEK_PRESET.models.decision, 'deepseek-flash');
  assert.equal(isDeepSeekVisionModel('deepseek-flash'), true);
  assert.equal(isDeepSeekVisionModel('deepseek-v4-flash-vision-exp'), true);
  assert.equal(isDeepSeekVisionModel('deepseek-v4-pro'), false);
  assert.equal(isDeepSeekTextOnlyModel('deepseek-v4-pro'), true);
  assert.equal(isDeepSeekTextOnlyModel('deepseek-chat'), true);
  assert.equal(isDeepSeekTextOnlyModel('deepseek-reasoner'), true);
  assert.equal(isDeepSeekTextOnlyModel('deepseek-flash'), false);

  // 1. Connection test disables thinking, uses max_tokens=64 and accepts reasoning_content fallback.
  const checkBodies = [];
  const okCheck = await checkSingleChatModel({
    base: DEEPSEEK_BASE,
    stage: 'decision',
    model: 'deepseek-flash',
    name: 'DeepSeek',
    key: 'sk-ds-test',
    fetcher: async (_url, opts) => {
      checkBodies.push(JSON.parse(opts.body));
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '', reasoning_content: 'OK' },
            },
          ],
        }),
      };
    },
  });
  assert.match(okCheck, /文本连接成功/);
  assert.equal(checkBodies[0].max_tokens, 64);
  assert.deepEqual(checkBodies[0].thinking, { type: 'disabled' });

  // 2. Decision stage uses low reasoning_effort, 8192 max_tokens, high detail image and strips unsupported reasoning_effort on 400.
  const stageBodies = [];
  let decAttempt = 0;
  const dsDecision = createChatStageProvider({
    task: TASK,
    stage: 'decision',
    base: DEEPSEEK_BASE,
    model: 'deepseek-flash',
    fetcher: async (_url, opts) => {
      stageBodies.push(JSON.parse(opts.body));
      decAttempt++;
      if (decAttempt === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: { message: 'Unknown parameter: reasoning_effort' } }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          usage: { prompt_tokens: 400, completion_tokens: 80 },
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(baseReviewPayload) },
            },
          ],
        }),
      };
    },
  });
  const decResult = await dsDecision.grade(image, DEFAULTS, 'sk-ds-test');
  assert.equal(decResult.score, 2);
  assert.equal(decResult.confidenceKind, 'self');
  assert.equal(stageBodies.length, 2);
  assert.equal(stageBodies[0].max_tokens, 8192);
  assert.equal(stageBodies[0].reasoning_effort, 'low');
  assert.equal(stageBodies[0].messages[1].content[1].image_url.detail, 'high');
  assert(stageBodies[0].messages[0].content.includes('各分数档定义：'));
  assert.equal(stageBodies[1].reasoning_effort, undefined);

  // Carbon stage with deepseek-flash sets reasoning_effort='high' and max_tokens=16384.
  let carbonBody;
  const dsCarbon = createChatStageProvider({
    task: TASK,
    stage: 'carbon',
    base: DEEPSEEK_BASE,
    model: 'deepseek-flash',
    fetcher: async (_url, opts) => {
      carbonBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  ...baseReviewPayload,
                  problemType: 'none',
                  problemConfidence: 0,
                  problemEvidence: '',
                }),
              },
            },
          ],
        }),
      };
    },
  });
  await dsCarbon.grade(image, DEFAULTS, 'sk-ds-test');
  assert.equal(carbonBody.max_tokens, 16384);
  assert.equal(carbonBody.reasoning_effort, 'high');

  // 3. Rubric generator with DeepSeek deepseek-flash strips <think>, uses detail='high' and reasoning_effort='low'.
  let rubricBody;
  const rubricRes = await generateQuestionRubric({
    question: '18(4)',
    cropImage: image,
    requirements: '严格按方程式与双线桥评分',
    backend: {
      kind: 'chat',
      base: DEEPSEEK_BASE,
      name: 'DeepSeek',
      modelId: 'deepseek-flash',
      apiKey: 'sk-ds-test',
    },
    fetcher: async (_url, opts) => {
      rubricBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  '<think>内部推理</think>' +
                  JSON.stringify({
                    title: '氯气与氢氧化钠',
                    inferredMaxScore: 3,
                    standardAnswer: 'Cl2 + 2NaOH = NaCl + NaClO + H2O',
                    rubric: '方程式2分，双线桥1分。',
                    scoringPoints: [{ label: '方程式', instruction: '化学式正确' }],
                  }),
              },
            },
          ],
        }),
      };
    },
  });
  assert.equal(rubricBody.max_tokens, 8192);
  assert.equal(rubricBody.reasoning_effort, 'low');
  assert.equal(rubricBody.messages[1].content[2].image_url.detail, 'high');
  assert.equal(rubricRes.title, '氯气与氢氧化钠');

  // 4. Panel FAST mode works with ONLY DeepSeek key configured (no Google key) + AUTO mixed mode isolates keys cleanly.
  const h = createPanelHarness({}, { geminiCredential: '' });
  const get = (id) => h.elements.get(id);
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
          identity: 'ds-paper-1',
          autoKnown: true,
          autoSubmit: false,
          image,
          value: '',
          fieldId: 'f',
        },
      },
    ],
  };

  await initializePanel(h);
  get('providerChoice').value = DEEPSEEK_BASE;
  get('providerChoice').onchange();
  get('providerSecret').value = 'sk-ds-fast-only';
  await get('applyProvider').onclick();

  assert.equal(h.data.activeModelService, DEEPSEEK_BASE);
  assert.equal(get('routingNotice').hidden, false);
  assert.doesNotMatch(get('routingNotice').textContent, /不支持图片输入/);
  assert.equal(get('keyBadge').getAttribute('data-ready'), 'true');

  const panelCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    panelCalls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    if (url === 'https://api.deepseek.com/v1/chat/completions') {
      assert.equal(opts.headers.Authorization, 'Bearer sk-ds-fast-only');
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  ...baseReviewPayload,
                  grade: 'score_3',
                  confidence: 0.95,
                  pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' },
                }),
              },
            },
          ],
        }),
      };
    }
    if (url.endsWith('/models/gemini-4-hydrogen:generateContent')) {
      assert.equal(opts.headers['x-goog-api-key'], 'AIzaGoogleMixed');
      return geminiWrap({
        ...baseReviewPayload,
        grade: 'score_3',
        confidence: 0.94,
        pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' },
      });
    }
    throw new Error('Unexpected fetch url: ' + url);
  });

  // FAST mode preview with only DeepSeek key succeeds without Google key.
  get('mode').value = 'FAST';
  get('mode').onchange();
  await get('previewBoth').onclick();
  assert.equal(panelCalls.length, 1);
  assert.equal(h.data.records[0].score, 3);
  assert.equal(h.data.records[0].route, 'decision');
  assert.equal(h.data.records[0].decision.confidenceKind, 'self');

  // Switch to mixed AUTO (01 DeepSeek deepseek-flash + 02 Google gemini-4-hydrogen + 03 Google gemini-4-carbon).
  get('googleApiKeyInput').value = 'AIzaGoogleMixed';
  await get('saveRawKey').onclick();
  get('provider_review').value = 'google';
  get('provider_review').onchange();
  get('provider_carbon').value = 'google';
  get('provider_carbon').onchange();
  await get('applyProvider').onclick();

  panelCalls.length = 0;
  get('mode').value = 'AUTO';
  get('mode').onchange();
  await get('previewBoth').onclick();
  assert.deepEqual(
    panelCalls.map((c) => c.url),
    [
      'https://api.deepseek.com/v1/chat/completions',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
    ],
  );
  assert.equal(h.data.records[1].route, 'agreement');
  assert.equal(h.data.records[1].reviewTrigger, 'self_confidence_review');
  assert.equal(h.data.records[1].score, 3);
  assert(!JSON.stringify(h.data.records).includes('sk-ds-fast-only'));
  assert(!JSON.stringify(h.data.records).includes('AIzaGoogleMixed'));
});
