import test from 'node:test';
import assert from 'node:assert/strict';
import { initializePanel } from '../src/ui/panel.js';
import { DEFAULTS } from '../src/app/task.js';
import { SETTINGS_KEY } from '../src/persistence/settings.js';
import { createPanelHarness } from './helpers/panel-harness.mjs';

const harness = (data = {}) =>
  createPanelHarness(data, { geminiCredential: 'test-only', version: '0.5.1' });

test('panel initializes current settings, navigates and shows every score choice', async () => {
  const h = harness({
    [SETTINGS_KEY]: { ...DEFAULTS, rubric: '教师细则', threshold: 0.9, limit: 12 },
    records: [],
  });
  await initializePanel(h);
  const get = (id) => h.elements.get(id);
  assert.match(get('status').textContent, /绑定的阅卷页已关闭/);
  assert.equal(get('start').disabled, false);
  assert.equal(get('stop').disabled, true);
  assert.equal(get('rubric').value, '教师细则');
  assert.equal(get('threshold').value, 0.9);
  assert.deepEqual(
    get('humanScores').children.map((button) => button.textContent),
    ['0 分', '1 分', '2 分', '3 分'],
  );
  get('tabSettings').onclick();
  assert.equal(get('workspace').hidden, true);
  assert.equal(get('settingsPage').hidden, false);
  await get('saveSettings').onclick();
  assert.equal(h.writes.length, 1);
  assert.deepEqual(Object.keys(h.writes[0]), [SETTINGS_KEY]);
  assert.equal(h.data[SETTINGS_KEY].rubric, '教师细则');
});

test('rapid start clicks are serialized and API controls stay locked until completion', async (t) => {
  const h = harness();
  const { runner } = await initializePanel(h);
  let release,
    calls = 0;
  t.mock.method(runner, 'start', async () => {
    calls++;
    await new Promise((resolve) => {
      release = resolve;
    });
  });
  const first = h.elements.get('start').onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.elements.get('testApi').disabled, true);
  await h.elements.get('previewBoth').onclick();
  assert.equal(calls, 1);
  release();
  await first;
  assert.equal(h.elements.get('start').disabled, false);
});

test('review settings persist, control the original image zoom and expose only applicable precedent options', async () => {
  const h = harness({ [SETTINGS_KEY]: { rubric: '教师原文' } });
  await initializePanel(h);
  const get = (id) => h.elements.get(id);
  assert.equal(get('pointComparisonEnabled').checked, true);
  assert.equal(get('compareOnPreview').checked, false);
  get('pointComparisonEnabled').checked = false;
  get('compareOnPreview').checked = true;
  get('defaultImageZoom').value = '4';
  get('precedentImageLimit').value = '0';
  get('precedentMode').value = 'record';
  get('precedentMode').onchange();
  assert.equal(get('precedentImageOptions').hidden, true);
  await get('saveSettings').onclick();
  const { view } = await initializePanel(h);
  assert.deepEqual(h.data[SETTINGS_KEY], {
    ...DEFAULTS,
    rubric: '教师原文',
    pointComparisonEnabled: false,
    compareOnPreview: true,
    defaultImageZoom: 4,
    precedentImageLimit: 0,
    precedentMode: 'record',
  });
  get('openImage').onclick();
  assert.equal(get('zoomLevel').value, '4');
  assert.equal(get('largeImage').style.width, '400%');
  view.render({
    state: 'result',
    decision: { pointMarks: { equation: 'earned' } },
    review: { pointMarks: { equation: 'missed' } },
  });
  assert.equal(get('pointComparison').hidden, true);
});

test('manual disputes become round-scoped precedents only after confirmed submission', async (t) => {
  const h = harness({ googleModelIds: { decision: 'first', review: 'second', carbon: 'final' } });
  const get = (id) => h.elements.get(id);
  const note = '双线桥上下互换，但两端和电子标注正确。';
  const humanPapers = [],
    commits = [],
    finals = [];
  let paper = 1;
  const pixels = (n) => btoa('synthetic-' + n);
  h.chrome.tabs.get = async () => ({
    id: 7,
    windowId: 10,
    active: true,
    url: 'https://www.zhixue.com/webmarking/',
  });
  h.chrome.scripting = {
    executeScript: async ({ args: [action, payload] }) => {
      if (action === 'commit') commits.push(payload.score);
      if (action === 'waitNext') {
        if (paper === 6) throw new Error('未确认换卷');
        paper++;
      }
      return [
        {
          result: {
            ready: true,
            question: '18(4)',
            identity: 'synthetic-' + paper,
            autoKnown: true,
            autoSubmit: false,
            image: 'data:image/png;base64,' + pixels(paper),
            value: '',
            fieldId: 'f',
          },
        },
      ];
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    const final = url.endsWith('final:generateContent');
    const primary = url.endsWith('first:generateContent');
    const parts = body.contents[0].parts;
    assert.equal(parts[1].inlineData.data, pixels(paper));
    if (final) {
      finals.push(paper);
      assert(parts[2].text.includes(note));
      assert.equal(parts[3].inlineData.data, pixels(1));
    } else {
      assert.equal(parts.length, 2);
      assert(!JSON.stringify(body).includes(note));
    }
    const value = {
      grade: primary ? 'score_1' : final ? 'score_2' : 'score_3',
      confidence: primary || (paper === 4 && final) ? 0.6 : 0.98,
      legible: true,
      answerAreaComplete: true,
      cropReason: '',
      cropAffectsScore: false,
      zeroBasis: 'none',
      transcription: '示例',
      reason: '按本份笔迹评分',
      problemType: 'none',
      problemConfidence: 0,
      problemEvidence: '',
      precedentId: paper === 3 ? 'none' : paper === 5 ? 'P99' : 'P1',
      precedentReason: '逐项核对了本卷的箭头。',
    };
    return {
      ok: true,
      json: async () => ({
        candidates: [
          { finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } },
        ],
      }),
    };
  });
  const { runner } = await initializePanel(h);
  get('humanPanel').scrollIntoView = () => {
    humanPapers.push(paper);
    assert.equal(get('precedentNote').value, '');
    assert.equal(get('markPrecedent').checked, false);
    assert.equal(get('humanActions').hidden, true);
    const save = paper === 1 || paper === 6;
    get('humanScores').children[save ? 3 : 0].onclick();
    if (save) {
      get('markPrecedent').checked = true;
      get('markPrecedent').onchange();
      assert.equal(get('confirmHuman').disabled, true);
      get('precedentNote').value = note;
      get('precedentNote').oninput();
    }
    assert.equal(runner.resolveHuman(0, null, 'wrong-record'), false);
    assert.equal(get('confirmHuman').disabled, false);
    get('confirmHuman').onclick();
    get('confirmHuman').onclick();
  };
  get('mode').value = 'MANUAL';
  get('limit').value = 5;
  await get('start').onclick();
  assert.deepEqual(humanPapers, [1, 3, 4, 5]);
  assert.deepEqual(commits, [3, 2, 0, 0, 0]);
  assert.deepEqual(finals, [2, 3, 4, 5]);
  const [first, applied, declined, uncertain, invalid] = h.data.records;
  assert.equal(first.precedent.note, note);
  assert.equal(applied.carbon.precedent.recordId, first.id);
  assert.equal(applied.route, 'carbon');
  assert.equal(declined.carbon.precedent.id, null);
  assert.equal(uncertain.route, 'human');
  assert.match(invalid.carbonError, /判例编号/);
  assert(!JSON.stringify(h.data.records).includes('base64'));
  get('limit').value = 1;
  await get('start').onclick();
  assert.equal(humanPapers.at(-1), 6);
  assert.equal(finals.length, 4);
  assert.equal(h.data.records.at(-1).status, 'clicked');
  assert.equal(h.data.records.at(-1).precedent, undefined);
});

test('record cards show the final score rather than the Decisions score', async () => {
  const h = harness({
    records: [
      {
        schemaVersion: 1,
        taskId: 'chemistry-18-4',
        time: '2026-11-19T01:00:00Z',
        status: 'submitted',
        score: 3,
        decision: { score: 1 },
        resolution: '人工确认',
        route: 'human',
      },
    ],
  });
  await initializePanel(h);
  const row = h.elements.get('recentRecords').children[0];
  assert.equal(row.children[0].children[0].textContent, '已提交 · 3 分');
});

test('invalid settings fail before persistence or running', async (t) => {
  const h = harness();
  const { runner } = await initializePanel(h);
  let calls = 0;
  t.mock.method(runner, 'start', () => {
    calls++;
  });
  h.elements.get('limit').value = '';
  await h.elements.get('start').onclick();
  assert.equal(calls, 0);
  assert.equal(h.writes.length, 0);
  assert.match(h.elements.get('status').textContent, /份数/);
});

test('popup focus is harmless while source tab changes, navigation, removal and moves stop a run', async (t) => {
  const h = harness();
  const listeners = {};
  for (const name of ['onActivated', 'onUpdated', 'onRemoved', 'onDetached']) {
    h.chrome.tabs[name].addListener = (callback) => {
      listeners[name] = callback;
    };
  }
  h.chrome.tabs.get = async () => ({
    id: 7,
    windowId: 10,
    active: true,
    url: 'https://www.zhixue.com/webmarking/',
  });
  h.chrome.scripting = {
    executeScript: async () => {
      throw new Error('fixture: no page image');
    },
  };
  const { runner } = await initializePanel(h);
  const stops = [];
  t.mock.method(runner, 'stop', (reason) => stops.push(reason));
  runner.running = true;
  runner.tab = { id: 7, windowId: 10 };
  listeners.onActivated({ windowId: 99, tabId: 70 });
  listeners.onActivated({ windowId: 10, tabId: 7 });
  assert.deepEqual(stops, []);
  listeners.onActivated({ windowId: 10, tabId: 8 });
  listeners.onUpdated(7, { status: 'loading' });
  listeners.onRemoved(7);
  listeners.onDetached(7);
  assert.deepEqual(stops, ['tab-change', 'navigation', 'connection', 'tab-change']);
});

test('return-to-page focuses the bound source without using the popup window', async () => {
  const h = harness(),
    focused = [];
  h.chrome.tabs.get = async () => ({ id: 7, windowId: 10, active: false });
  h.chrome.tabs.update = async (id, value) => focused.push({ tabId: id, ...value });
  h.chrome.windows.update = async (id, value) => focused.push({ windowId: id, ...value });
  await initializePanel(h);
  await h.elements.get('returnToPage').onclick();
  assert.deepEqual(focused, [
    { tabId: 7, active: true },
    { windowId: 10, focused: true },
  ]);
});

test('teacher enables a custom provider, previews a split verdict, zooms the same evidence and reloads the selection', async (t) => {
  const h = harness();
  const get = (id) => h.elements.get(id);
  const session = { geminiCredential: 'google-only' };
  h.chrome.storage.session = {
    get: async () => ({ ...session }),
    set: async (data) => Object.assign(session, data),
  };
  let granted = false;
  h.chrome.permissions = {
    request: async ({ origins }) => {
      assert.deepEqual(origins, ['https://vision.test/*']);
      return granted;
    },
    contains: async () => granted,
  };
  const image = 'data:image/png;base64,YQ==';
  h.chrome.tabs.get = async () => ({
    id: 7,
    windowId: 10,
    active: true,
    url: 'https://www.zhixue.com/webmarking/',
  });
  h.chrome.scripting = {
    executeScript: async ({ args: [action] }) => {
      assert(!['commit', 'prepareProblem', 'confirmProblem'].includes(action));
      return [
        {
          result: {
            ready: true,
            question: '18(4)',
            identity: 'sample',
            autoKnown: true,
            autoSubmit: false,
            image,
            value: '',
            fieldId: 'f',
          },
        },
      ];
    },
  };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer vendor-only');
    if (url.endsWith('/models'))
      return { ok: true, json: async () => ({ data: [{ id: 'first' }, { id: 'second' }] }) };
    assert.equal(url, 'https://vision.test/v1/chat/completions');
    const { model } = JSON.parse(options.body);
    calls.push(model);
    const first = model === 'first';
    const value = {
      grade: first ? 'score_2' : 'score_3',
      legible: true,
      cropAffectsScore: false,
      cropReason: '',
      answerAreaComplete: true,
      zeroBasis: 'none',
      confidence: 0.95,
      transcription: '原图',
      reason: '核对箭头',
      pointMarks: { equation: 'earned', balance: 'earned', bridge: first ? 'missed' : 'earned' },
      pointNotes: { bridge: first ? '上桥末端未见箭头。' : '上桥右端有箭头。' },
    };
    return {
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
      }),
    };
  });
  const { view } = await initializePanel(h);
  get('providerChoice').value = 'new';
  get('providerChoice').onchange();
  get('providerBase').value = 'https://vision.test/v1';
  get('providerName').value = '视觉';
  get('providerSecret').value = 'vendor-only';
  for (const [stage, model] of Object.entries({
    decision: 'first',
    review: 'second',
    carbon: 'final',
  }))
    get('model_' + stage).value = model;
  await get('applyProvider').onclick();
  assert.equal(h.data.activeModelService, undefined);
  assert.match(get('providerStatus').textContent, /权限/);
  granted = true;
  await get('fetchModels').onclick();
  assert.equal(get('modelOptions').children.length, 2);
  await get('applyProvider').onclick();
  assert.equal(h.data.activeModelService, 'https://vision.test/v1');
  get('mode').value = 'MANUAL';
  await get('compare').onclick();
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(h.data.records[0].status, 'preview');
  assert.equal(h.data.records[0].modelIds.decision, 'first');
  assert.equal(h.data.records[0].provider, h.data.activeModelService);
  assert.equal(get('pointSummary').textContent, '双方认可方程式、配平。分歧在双线桥');
  assert.match(get('pointNotes').textContent, /快判：上桥末端未见箭头/);
  assert.match(get('pointNotes').textContent, /复核：上桥右端有箭头/);
  get('openImage').onclick();
  assert.match(get('zoomCaption').textContent, /上桥右端有箭头/);
  get('zoomLevel').value = '4';
  get('zoomLevel').onchange();
  assert.equal(get('largeImage').src, image);
  assert.equal(get('largeImage').style.width, '400%');
  view.render({ state: 'capturing' });
  assert.equal(get('pointComparison').hidden, true);
  assert.equal(get('imageDialog').open, false);
  await initializePanel(h);
  assert.equal(get('model_review').value, 'second');
  assert.equal(get('providerSecret').value, '');
});
