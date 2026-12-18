import test from 'node:test';
import assert from 'node:assert/strict';
import { DEEPSEEK_BASE, DEEPSEEK_PRESET } from '../src/adapters/models/chat-compatible.js';
import { initializePanel } from '../src/ui/panel.js';
import { createPanelHarness } from './helpers/panel-harness.mjs';

const image = 'data:image/png;base64,YQ==';

function setupConnectedZhixue(h) {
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
          identity: 'mixed-paper-1',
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

test('Google, DeepSeek and custom credentials persist in local storage, stay masked in UI and clean up cleanly', async () => {
  const h = createPanelHarness({}, { geminiCredential: '' });
  const get = (id) => h.elements.get(id);
  await initializePanel(h);

  get('googleApiKeyInput').value = 'AIzaPersistentGoogle';
  await get('saveRawKey').onclick();
  assert.equal(h.data.geminiCredential, 'AIzaPersistentGoogle');
  assert.equal(h.sessionData.geminiCredential, undefined);
  assert.equal(get('googleApiKeyInput').value, '');

  get('providerChoice').value = DEEPSEEK_BASE;
  get('providerChoice').onchange();
  get('providerSecret').value = 'sk-ds-persist-999';
  await get('saveProvider').onclick();

  assert.equal(h.data['modelCredential:' + DEEPSEEK_BASE], 'sk-ds-persist-999');
  assert.equal(h.sessionData['modelCredential:' + DEEPSEEK_BASE], undefined);
  assert(!JSON.stringify(h.data['modelService:' + DEEPSEEK_BASE]).includes('sk-ds'));
  assert.equal(get('providerSecret').value, '');
  assert.match(get('providerSecret').placeholder, /已持久化保存密钥/);

  // Simulate browser restart: new panel instance with empty session storage still loads persisted credentials.
  const restarted = createPanelHarness(structuredClone(h.data), { geminiCredential: '' });
  const get2 = (id) => restarted.elements.get(id);
  await initializePanel(restarted);
  assert.equal(get2('keyBadge').getAttribute('data-ready'), 'true');
  get2('providerChoice').value = DEEPSEEK_BASE;
  get2('providerChoice').onchange();
  await new Promise((r) => setImmediate(r));
  assert.equal(get2('providerSecret').value, '');
  assert.match(get2('providerSecret').placeholder, /已持久化保存密钥/);

  // Clearing removes both persisted and session credentials.
  await get2('clearProviderSecret').onclick();
  assert.equal(restarted.data['modelCredential:' + DEEPSEEK_BASE], undefined);
  await get2('clearKey').onclick();
  assert.equal(restarted.data.geminiCredential, undefined);
});

test('mixed-provider routing (Gemini decision + DeepSeek review + Gemini carbon) persists, diagnoses, grades with isolated keys and runs AI rubric generation', async (t) => {
  const h = createPanelHarness({}, { geminiCredential: '' });
  const get = (id) => h.elements.get(id);
  await initializePanel(h);

  // Persist both Google and DeepSeek keys.
  get('googleApiKeyInput').value = 'AIzaMixedGoogle';
  await get('saveRawKey').onclick();

  get('providerChoice').value = DEEPSEEK_BASE;
  get('providerChoice').onchange();
  get('providerSecret').value = 'sk-ds-mixed-123';
  await get('saveProvider').onclick();

  // Configure mixed routing: 01 Gemini, 02 DeepSeek, 03 Gemini.
  get('provider_decision').value = 'google';
  get('provider_decision').onchange();
  get('model_decision').value = 'gemini-decision-2';

  get('provider_review').value = DEEPSEEK_BASE;
  get('provider_review').onchange();
  assert.equal(get('model_review').value, DEEPSEEK_PRESET.models.review);
  get('model_review').value = 'deepseek-chat';

  get('provider_carbon').value = 'google';
  get('provider_carbon').onchange();
  get('model_carbon').value = 'gemini-4-carbon';

  await get('applyProvider').onclick();
  assert.equal(h.data.activeModelService, 'mixed');
  assert.deepEqual(h.data.stageModelRouting, {
    decision: { provider: 'google', model: 'gemini-decision-2' },
    review: { provider: DEEPSEEK_BASE, model: 'deepseek-chat' },
    carbon: { provider: 'google', model: 'gemini-4-carbon' },
  });
  assert.match(get('activeService').textContent, /^混合/);
  assert.equal(get('decisionConfidence').textContent, '快判置信度阈值');
  assert.equal(get('label_decision').textContent, 'gemini-decision-2');
  assert.equal(get('label_review').textContent, 'deepseek-chat');
  assert.equal(get('label_carbon').textContent, 'Carbon');

  // Simulate full browser restart with persisted local storage and empty session storage.
  const h2 = createPanelHarness(structuredClone(h.data), { geminiCredential: '' });
  setupConnectedZhixue(h2);
  const get2 = (id) => h2.elements.get(id);

  const seenCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const body = JSON.parse(opts.body);
    seenCalls.push({ url, headers: opts.headers, body });
    if (url === 'https://generativelanguage.googleapis.com/v1beta/decisions') {
      assert.equal(opts.headers['x-goog-api-key'], 'AIzaMixedGoogle');
      assert.equal(opts.headers.Authorization, undefined);
      if (body.input === 'The mug arrived broken.') return { ok: true, status: 200 };
      assert.equal(body.model, 'gemini-decision-2');
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_2',
              confidence: 0.62,
              probabilities: {
                score_0: 0.05,
                score_1: 0.1,
                score_2: 0.62,
                score_3: 0.13,
                review: 0.1,
              },
            },
            equation: { type: 'choice', choice: 'earned' },
            balance: { type: 'choice', choice: 'earned' },
            bridge: { type: 'choice', choice: 'missed' },
          },
        }),
      };
    }

    if (url === 'https://api.deepseek.com/v1/chat/completions') {
      assert.equal(opts.headers.Authorization, 'Bearer sk-ds-mixed-123');
      assert.equal(opts.headers['x-goog-api-key'], undefined);
      if (body.messages?.[0]?.content === 'Reply OK.') {
        return {
          ok: true,
          json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }),
        };
      }
      if (JSON.stringify(body.messages).includes('standardAnswer')) {
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    title: '氯气反应',
                    inferredMaxScore: 3,
                    standardAnswer: 'Cl2+2NaOH=NaCl+NaClO+H2O',
                    rubric: '标准答案：Cl2+2NaOH=NaCl+NaClO+H2O，按三项得分点赋分。',
                    scoringPoints: [{ label: '方程式', instruction: '化学式正确' }],
                  }),
                },
              },
            ],
          }),
        };
      }
      assert.equal(body.model, 'deepseek-chat');
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  grade: 'score_3',
                  legible: true,
                  answerAreaComplete: true,
                  cropAffectsScore: false,
                  cropReason: '',
                  zeroBasis: 'none',
                  confidence: 0.94,
                  transcription: 'Cl2+2NaOH=NaCl+NaClO+H2O',
                  reason: '双线桥箭头及得失电子完整',
                  pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' },
                  pointNotes: { equation: 'ok', balance: 'ok', bridge: 'ok' },
                }),
              },
            },
          ],
        }),
      };
    }

    if (url.endsWith('/models/gemini-4-carbon:generateContent')) {
      assert.equal(opts.headers['x-goog-api-key'], 'AIzaMixedGoogle');
      assert.equal(opts.headers.Authorization, undefined);
      if (body.contents?.[0]?.parts?.[0]?.text === 'Reply only OK.') {
        return { ok: true, status: 200 };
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
                      grade: 'score_3',
                      legible: true,
                      answerAreaComplete: true,
                      cropAffectsScore: false,
                      cropReason: '',
                      zeroBasis: 'none',
                      confidence: 0.97,
                      transcription: 'Cl2+2NaOH=NaCl+NaClO+H2O',
                      reason: '终审确认 3 分',
                      problemType: 'none',
                      problemConfidence: 0,
                      problemEvidence: '',
                      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' },
                      pointNotes: { equation: 'ok', balance: 'ok', bridge: 'ok' },
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    }

    throw new Error('Unexpected URL: ' + url);
  });

  await initializePanel(h2);
  assert.equal(get2('provider_decision').value, 'google');
  assert.equal(get2('model_decision').value, 'gemini-decision-2');
  assert.equal(get2('provider_review').value, DEEPSEEK_BASE);
  assert.equal(get2('model_review').value, 'deepseek-chat');
  assert.equal(get2('provider_carbon').value, 'google');
  assert.equal(get2('model_carbon').value, 'gemini-4-carbon');
  assert.equal(get2('keyBadge').getAttribute('data-ready'), 'true');

  // Test diagnostics checks all three mixed endpoints concurrently.
  await get2('testApi').onclick();
  const diagText = get2('apiDiagnostics').textContent;
  assert.match(diagText, /DECISIONS_API_KEY 指纹/);
  assert.match(diagText, /gemini-decision-2：HTTP 200/);
  assert.match(diagText, /独立复核 · DeepSeek · deepseek-chat：文本连接成功/);
  assert.match(diagText, /gemini-4-carbon：HTTP 200/);

  // Run preview grading in AUTO mode across all 3 mixed stages.
  seenCalls.length = 0;
  get2('mode').value = 'AUTO';
  await get2('previewBoth').onclick();
  assert.deepEqual(
    seenCalls.map((c) => c.url),
    [
      'https://generativelanguage.googleapis.com/v1beta/decisions',
      'https://api.deepseek.com/v1/chat/completions',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent',
    ],
  );
  const record = h2.data.records[0];
  assert.equal(record.score, 3);
  assert.equal(record.provider, 'mixed');
  assert.deepEqual(record.stageProviders, {
    decision: 'google',
    review: DEEPSEEK_BASE,
    carbon: 'google',
  });
  assert.deepEqual(record.modelIds, {
    decision: 'gemini-decision-2',
    review: 'deepseek-chat',
    carbon: 'gemini-4-carbon',
  });
  assert(!JSON.stringify(h2.data.records).includes('AIzaMixedGoogle'));
  assert(!JSON.stringify(h2.data.records).includes('sk-ds-mixed-123'));

  // AI rubric generation uses review stage (DeepSeek).
  seenCalls.length = 0;
  get2('rubricGenReq').value = '整理评分细则';
  await get2('generateRubric').onclick();
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].url, 'https://api.deepseek.com/v1/chat/completions');
  assert.match(get2('rubric').value, /Cl2\+2NaOH/);

  // Removing DeepSeek automatically falls back only the review stage to Google.
  get2('providerChoice').value = DEEPSEEK_BASE;
  get2('providerChoice').onchange();
  await get2('deleteProvider').onclick();
  assert.equal(h2.data['modelCredential:' + DEEPSEEK_BASE], undefined);
  assert.equal(h2.data.activeModelService, 'google');
  assert.equal(get2('provider_review').value, 'google');
  assert.equal(get2('model_decision').value, 'gemini-decision-2');
  assert.equal(get2('model_carbon').value, 'gemini-4-carbon');
});

test('mixed-provider run blocks cleanly before calling models when one stage key is missing', async () => {
  const h = createPanelHarness(
    {
      activeModelService: 'mixed',
      stageModelRouting: {
        decision: { provider: 'google', model: 'gemini-decision-2' },
        review: { provider: DEEPSEEK_BASE, model: 'deepseek-chat' },
        carbon: { provider: 'google', model: 'gemini-4-carbon' },
      },
      ['modelService:' + DEEPSEEK_BASE]: DEEPSEEK_PRESET,
      ['modelCredential:' + DEEPSEEK_BASE]: 'sk-ds-only',
    },
    { geminiCredential: '' },
  );
  setupConnectedZhixue(h);
  const get = (id) => h.elements.get(id);
  await initializePanel(h);

  assert.equal(get('keyBadge').getAttribute('data-ready'), 'false');
  await get('previewBoth').onclick();
  assert.match(get('status').textContent, /DECISIONS_API_KEY/);
});
