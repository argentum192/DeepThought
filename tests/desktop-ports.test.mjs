import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK, DEFAULTS } from '../src/app/task.js';
import {
  buildScoreLevels,
  parseScoringPointsText,
  formatScoringPointsText,
  buildCustomTask,
} from '../src/domain/task-factory.js';
import {
  extractWordXmlText,
  parseReferenceFile,
  normalizeReferenceFiles,
} from '../src/domain/reference-files.js';
import {
  parseProbabilities,
  buildPointBreakdown,
  collectQualityFlags,
  summarizeDeduction,
} from '../src/domain/grading-summary.js';
import {
  buildRecordStats,
  exportRecordsToCsv,
  exportRecordsToXlsx,
} from '../src/domain/record-export.js';
import { createTaskProfileStore } from '../src/persistence/task-profiles.js';
import { createSettingsStore } from '../src/persistence/settings.js';
import { parseEnvFlexible } from '../src/persistence/env.js';
import { createCredentialStore } from '../src/persistence/credentials.js';
import {
  parseGeneratedRubric,
  generateQuestionRubric,
} from '../src/adapters/models/rubric-generator.js';
import { createZhixueAdapter } from '../src/adapters/sites/zhixue/adapter.js';
import { OPENROUTER_PRESET } from '../src/adapters/models/chat-compatible.js';
import { initializePanel } from '../src/ui/panel.js';
import { createPanelHarness } from './helpers/panel-harness.mjs';

const image = 'data:image/png;base64,YQ==';
const panelHarness = (data = {}) => createPanelHarness(data);

function buildStoredZip(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = enc.encode(name);
    const raw = data instanceof Uint8Array ? data : enc.encode(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(18, raw.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, raw);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, raw.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length + raw.length;
  }
  const centralLen = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralLen, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralLen + eocd.length);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

async function readZipEntriesFromBuffer(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert(eocd >= 0, 'EOCD missing');
  const count = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = new Map();
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    const compression = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    if (compression === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const w = ds.writable.getWriter();
      const wp = w.write(raw).then(() => w.close());
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      await wp;
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      out.set(name, dec.decode(merged));
    } else {
      out.set(name, dec.decode(raw));
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test('task factory builds half-step levels, parses scoring points, isolates settings and validates dynamic zhixue points', async () => {
  const levels = buildScoreLevels(2, 0.5);
  assert.deepEqual(
    levels.map((g) => g.points),
    [0, 0.5, 1, 1.5, 2],
  );
  assert.throws(() => buildScoreLevels(5, 2), /整除/);
  assert.throws(() => buildScoreLevels(20, 0.5), /超过 30 档/);

  const pts = parseScoringPointsText('列式（2分）：写出表达式\n结果：数值和单位正确');
  assert.equal(pts.length, 2);
  assert.equal(pts[0].points, 2);
  assert.match(formatScoringPointsText(pts), /列式（2分）：写出表达式/);

  const localData = {};
  const store = createTaskProfileStore(
    {
      get: async () => structuredClone(localData),
      set: async (v) => Object.assign(localData, structuredClone(v)),
      remove: async (k) => delete localData[k],
    },
    TASK,
  );
  const { profile, task } = await store.saveAndActivate({
    question: '19（2）',
    title: '化学平衡',
    maxScore: 4,
    scoreStep: 0.5,
    rubric: '标准答案：K=2.5。',
    scoringPoints: '列式（2分）：表达式正确\n计算（2分）：得2.5',
  });
  assert.equal(task.question, '19(2)');
  assert.equal(task.grades.length, 9);

  const settingsStore = createSettingsStore(
    {
      get: async () => structuredClone(localData),
      set: async (v) => Object.assign(localData, structuredClone(v)),
    },
    () => task,
  );
  const customSettings = await settingsStore.load();
  assert.equal(customSettings.question, '19(2)');
  assert.equal(customSettings.rubric, '标准答案：K=2.5。');

  const inspected = [];
  const site = createZhixueAdapter({
    dynamicPoints: true,
    connection: {
      inspect: async (_tab, action, payload) => {
        inspected.push({ action, payload });
        return { ok: true };
      },
    },
  });
  site.assertTask(task);
  await site.commit({ id: 1 }, { score: 3.5 });
  assert.deepEqual(inspected[0].payload.allowedPoints, [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
  assert.throws(() => site.commit({ id: 1 }, { score: 5 }), /分数不合法/);

  await store.remove(profile.id);
  const reloaded = await store.load();
  assert.equal(reloaded.activeId, TASK.id);
});

test('reference files parse Web .docx/PDF/text and rubric generator supports Google & OpenRouter backends', async () => {
  const xml = `<w:document><w:body><w:p><w:r><w:t>SO</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2-</w:t></w:r></w:p></w:body></w:document>`;
  assert.equal(extractWordXmlText(xml), 'SO_{4}^{2-}');

  const fakePng = new Uint8Array(600).fill(65);
  fakePng.set([0x89, 0x50, 0x4e, 0x47], 0);
  const docxBytes = buildStoredZip([
    { name: 'word/document.xml', data: xml },
    { name: 'word/media/image1.png', data: fakePng },
  ]);
  const parsedDocx = await parseReferenceFile({ name: 'ans.docx', bytes: docxBytes });
  assert.equal(parsedDocx.kind, 'docx');
  assert.equal(parsedDocx.text, 'SO_{4}^{2-}');
  assert.equal(parsedDocx.images.length, 1);

  await assert.rejects(
    parseReferenceFile({ name: 'old.doc', dataUrl: 'data:application/msword;base64,YQ==' }),
    /\.docx/,
  );
  await assert.rejects(
    parseReferenceFile({ name: 'bad.pdf', bytes: new Uint8Array([1, 2, 3, 4, 5]) }),
    /文件头无效/,
  );

  const refs = await normalizeReferenceFiles([parsedDocx]);
  assert.equal(refs.length, 1);

  const jsonResp = {
    title: '沉淀平衡',
    inferredMaxScore: 4,
    standardAnswer: 'Ksp = 1.8e-10',
    rubric: '标准答案：Ksp=1.8e-10。列式2分，计算2分。',
    scoringPoints: [
      { label: '列式', instruction: '写出沉淀溶解平衡表达式' },
      { label: '结果', instruction: '计算数值正确' },
    ],
  };

  assert.equal(
    parseGeneratedRubric('```json\n' + JSON.stringify(jsonResp) + '\n```', 3).inferredMaxScore,
    4,
  );

  const googleOut = await generateQuestionRubric({
    question: '19(1)',
    maxScore: 4,
    cropImage: image,
    requirements: '按标准答案整理',
    referenceFiles: refs,
    backend: { kind: 'google', modelId: 'gemini-4-hydrogen', apiKey: 'test-key' },
    fetcher: async (url, opts) => {
      assert(url.includes('gemini-4-hydrogen:generateContent'));
      const body = JSON.parse(opts.body);
      assert(body.contents[0].parts.some((p) => p.inlineData?.data === 'YQ=='));
      assert(body.contents[0].parts.some((p) => p.text?.includes('SO_{4}^{2-}')));
      return {
        ok: true,
        json: async () => ({
          candidates: [
            { finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(jsonResp) }] } },
          ],
        }),
      };
    },
  });
  assert.equal(googleOut.scoringPoints.length, 2);

  const chatOut = await generateQuestionRubric({
    question: '19(1)',
    maxScore: 4,
    requirements: '生成细则',
    backend: {
      kind: 'chat',
      base: OPENROUTER_PRESET.base,
      name: OPENROUTER_PRESET.name,
      modelId: OPENROUTER_PRESET.models.review,
      apiKey: 'sk-or-v1-test',
    },
    fetcher: async (url, opts) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(opts.headers['X-Title'], 'DeepThought');
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(jsonResp) } }],
        }),
      };
    },
  });
  assert.equal(chatOut.title, '沉淀平衡');
});

test('grading summary and enhanced view render probabilities, fast-pass points, quality flags and deduction tag', async () => {
  const probs = parseProbabilities(
    { score_0: 0.02, score_1: 0.03, score_2: 0.85, score_3: 0.08, review: 0.02 },
    TASK,
  );
  assert.equal(probs[2].label, '2分');
  assert.equal(probs[2].isTop, true);
  assert.equal(probs.at(-1).label, '待核');

  const breakdown = buildPointBreakdown({
    task: TASK,
    decision: { pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' } },
    carbon: {
      pointMarks: { equation: 'earned', balance: 'missed', bridge: 'missed' },
      pointNotes: { balance: '系数未写2' },
    },
    route: 'carbon',
  });
  assert.equal(breakdown[1].status, 'missed');
  assert.equal(breakdown[1].note, '系数未写2');

  const flags = collectQualityFlags({
    decision: { pointMarksConflict: true, pointMarksConflictReason: '明细矛盾' },
    review: {
      legible: false,
      answerAreaComplete: false,
      cropAffectsScore: true,
      cropReason: '截断',
    },
  });
  assert(flags.some((f) => /字迹模糊/.test(f.text)));
  assert(flags.some((f) => /自相矛盾/.test(f.text)));

  assert.equal(
    summarizeDeduction({
      task: TASK,
      decision: { pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' } },
      outcome: { score: 2 },
    }),
    '扣：双线桥',
  );

  const h = panelHarness();
  const get = (id) => h.elements.get(id);
  const { view } = await initializePanel(h);
  view.render({
    state: 'result',
    decision: {
      score: 2,
      confidence: 0.92,
      probabilities: { score_0: 0.01, score_1: 0.02, score_2: 0.92, score_3: 0.03, review: 0.02 },
      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
    },
    outcome: { automatic: true, score: 2, route: 'decision', reason: '高置信度直通' },
  });
  assert.equal(get('probDistribution').hidden, false);
  assert.equal(get('probBars').children.length, 5);
  assert.equal(get('pointComparison').hidden, false);
  assert.equal(get('pointColCarbon').hidden, true);
  assert.equal(get('deductionTag').hidden, false);
  assert.equal(get('deductionTag').textContent, '扣：双线桥');
});

test('flexible env parser and credential store support pasting raw key and ignoring legacy keys', async () => {
  const parsed = parseEnvFlexible(
    'HYDROGEN_API_KEY=legacy\nDECISIONS_API_KEY=AIzaValid123\nCARBON_API_KEY=old',
  );
  assert.equal(parsed.DECISIONS_API_KEY, 'AIzaValid123');
  assert.deepEqual(parsed.ignoredKeys, ['HYDROGEN_API_KEY', 'CARBON_API_KEY']);
  assert.throws(() => parseEnvFlexible('DECISIONS_API_KEY=$(bad)'));

  const sessionData = {};
  const store = createCredentialStore({
    get: async () => ({ ...sessionData }),
    set: async (v) => Object.assign(sessionData, v),
    remove: async (k) => delete sessionData[k],
  });
  await store.saveRaw('  AIzaRawSecret99  ');
  assert.equal(await store.read(), 'AIzaRawSecret99');
  await assert.rejects(store.saveRaw('bad key with space'), /无效/);

  const res = await store.importFile(
    { size: 80, text: async () => 'DECISIONS_API_KEY=AIzaFileKey\nOLD_KEY=x' },
    { allowExtra: true },
  );
  assert.deepEqual(res.ignoredKeys, ['OLD_KEY']);
  assert.equal(await store.read(), 'AIzaFileKey');
});

test('record export computes stats, builds formula-safe CSV and native two-sheet XLSX', async () => {
  const records = [
    {
      schemaVersion: 1,
      taskId: 'chemistry-18-4',
      time: '2026-12-18T02:00:00Z',
      status: 'submitted',
      route: 'decision',
      score: 3,
      maxScore: 3,
      decision: {
        score: 3,
        confidence: 0.95,
        pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' },
      },
      resolution: '=SUM(A1)',
      metrics: { totalMs: 900 },
    },
    {
      schemaVersion: 1,
      taskId: 'chemistry-18-4',
      time: '2026-12-18T02:01:00Z',
      status: 'submitted',
      route: 'human',
      score: 1,
      maxScore: 3,
      decision: {
        score: 2,
        confidence: 0.65,
        pointMarks: { equation: 'earned', balance: 'missed', bridge: 'missed' },
      },
      precedent: { id: 'P1', note: '双线桥未画箭头' },
      resolution: '教师人工定分',
      metrics: { totalMs: 1200 },
    },
  ];
  const stats = buildRecordStats(records, TASK);
  assert.equal(stats.avgScore, 2);
  assert.equal(stats.avgRate, 66.67);
  assert.equal(stats.autoRate, 50);
  assert.equal(stats.pointStats[0].rate, 100);
  assert.equal(stats.pointStats[1].rate, 50);

  const csv = exportRecordsToCsv(records, TASK);
  assert(csv.startsWith('\uFEFF'));
  assert(csv.includes("'=SUM(A1)"));
  assert(csv.includes('平均分'));

  const xlsxBytes = await exportRecordsToXlsx(records, TASK);
  const zipEntries = await readZipEntriesFromBuffer(xlsxBytes);
  assert(zipEntries.has('xl/worksheets/sheet1.xml'));
  assert(zipEntries.has('xl/worksheets/sheet2.xml'));
  assert(zipEntries.get('xl/workbook.xml').includes('统计汇总'));
  assert(zipEntries.get('xl/worksheets/sheet1.xml').includes('66.67%'));
  assert(zipEntries.get('xl/worksheets/sheet2.xml').includes('双线桥未画箭头'));
});

test('panel wires custom task creation, AI rubric generation, raw key paste and CSV/XLSX export', async (t) => {
  const h = panelHarness();
  const get = (id) => h.elements.get(id);
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              {
                text: JSON.stringify({
                  title: '电极反应式',
                  inferredMaxScore: 4,
                  standardAnswer: 'Fe - 2e- = Fe2+',
                  rubric: '标准答案：Fe - 2e- = Fe2+。化学式2分，配平与电荷2分。',
                  scoringPoints: [{ label: '化学式', instruction: '产物与反应物正确' }],
                }),
              },
            ],
          },
        },
      ],
    }),
  }));

  await initializePanel(h);
  get('googleApiKeyInput').value = 'AIzaPastedSecret123';
  await get('saveRawKey').onclick();
  assert.equal(h.data.geminiCredential, 'AIzaPastedSecret123');
  assert.equal(h.sessionData.geminiCredential, undefined);

  get('taskChoice').value = 'new';
  get('taskChoice').onchange();
  get('customQuestion').value = '20(1)';
  get('customScoreStep').value = '0.5';
  get('rubricGenReq').value = '按原电池负极书写';
  await get('generateRubric').onclick();
  assert.match(get('rubric').value, /Fe - 2e- = Fe2\+/);
  assert.equal(get('customTitle').value, '电极反应式');

  await get('applyTask').onclick();
  assert.equal(get('taskNumber').textContent, '20(1)');
  assert.equal(get('humanScores').children.length, 9);
  assert(h.data.activeTaskId.startsWith('custom-'));

  await initializePanel(h);
  assert.equal(get('question').value, '20(1)');
});
