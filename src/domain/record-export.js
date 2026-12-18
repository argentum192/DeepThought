// Pure Web-standard grading statistics and CSV / native Excel (.xlsx) export.
// Uses native CompressionStream('deflate-raw') with zero third-party runtime dependencies.

const STATUS_LABELS = {
  graded: '已判分',
  preview: '试判',
  review: '等待人工',
  unresolved: '未解决',
  submit_intent: '提交待核查',
  clicked: '提交待核查',
  submitted: '已提交',
  report_preparing: '准备上报',
  report_intent: '上报待核查',
  report_clicked: '上报待核查',
  reported: '已上报',
};

const ROUTE_LABELS = {
  decision: '快判直通',
  agreement: '双模一致',
  review_zero: '零分例外',
  review_override: '复核直通',
  carbon: '终审裁决',
  human: '人工定分',
  problem: '问题卷上报',
  unresolved: '未自动解决',
};

const round2 = (n) => Math.round(n * 100) / 100;

function formatScoreNum(val) {
  if (!Number.isFinite(val)) return '—';
  return Number.isInteger(val) ? String(val) : String(Math.round(val * 10) / 10);
}

function formatDecisionConfidence(decision) {
  if (!Number.isFinite(decision?.confidence)) return '';
  const pct = `${(decision.confidence * 100).toFixed(1)}%`;
  return decision.confidenceKind === 'self' ? `${pct}（自评）` : pct;
}

export function buildRecordStats(records = [], task = null) {
  const list = Array.isArray(records) ? records : [];
  const taskMaxScore = task?.grades?.length ? Math.max(...task.grades.map((g) => g.points)) : 3;

  const formal = list.filter((r) => r.status !== 'preview');
  const pool = formal.length ? formal : list;
  const includesPreview = !formal.length && list.length > 0;

  const submittedCount = list.filter((r) => r.status === 'submitted').length;
  const reportedCount = list.filter((r) => r.status === 'reported').length;
  const previewCount = list.filter((r) => r.status === 'preview').length;
  const humanCount = pool.filter((r) => r.route === 'human').length;
  const unresolvedCount = pool.filter(
    (r) => !Number.isFinite(r.score) && r.route !== 'problem',
  ).length;
  const autoCount = pool.filter(
    (r) =>
      Number.isFinite(r.score) &&
      ['decision', 'agreement', 'review_zero', 'review_override', 'carbon'].includes(r.route),
  ).length;

  const scored = pool.filter((r) => Number.isFinite(r.score));
  const scores = scored.map((r) => r.score);
  const avgScore = scores.length
    ? round2(scores.reduce((sum, s) => sum + s, 0) / scores.length)
    : null;
  const maxScore = scores.length ? Math.max(...scores) : null;
  const minScore = scores.length ? Math.min(...scores) : null;
  const avgRate =
    avgScore !== null && taskMaxScore > 0 ? round2((avgScore / taskMaxScore) * 100) : null;
  const autoRate = scored.length ? round2((autoCount / scored.length) * 100) : null;

  const distCounts = new Map();
  for (const grade of task?.grades || []) distCounts.set(grade.points, 0);
  for (const s of scores) distCounts.set(s, (distCounts.get(s) || 0) + 1);
  const distribution = [...distCounts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([score, count]) => ({
      score,
      label: `${formatScoreNum(score)}分`,
      count,
      ratio: scored.length ? round2((count / scored.length) * 100) : 0,
    }));

  const routeCounts = {};
  for (const r of pool) {
    const key = r.route || 'unknown';
    routeCounts[key] = (routeCounts[key] || 0) + 1;
  }

  const pointStats = (task?.scoringPoints || []).map((pt) => {
    let earned = 0;
    let total = 0;
    for (const r of pool) {
      const mark =
        (r.route === 'carbon' && r.carbon?.pointMarks?.[pt.id]) ||
        r.review?.pointMarks?.[pt.id] ||
        r.decision?.pointMarks?.[pt.id];
      if (mark === 'earned' || mark === 'missed') {
        total++;
        if (mark === 'earned') earned++;
      }
    }
    return {
      id: pt.id,
      label: pt.label,
      earned,
      total,
      rate: total > 0 ? round2((earned / total) * 100) : null,
    };
  });

  return {
    totalCount: list.length,
    poolCount: pool.length,
    scoredCount: scored.length,
    submittedCount,
    reportedCount,
    previewCount,
    humanCount,
    unresolvedCount,
    autoCount,
    autoRate,
    avgScore,
    maxScore,
    minScore,
    taskMaxScore,
    avgRate,
    includesPreview,
    distribution,
    routeCounts,
    pointStats,
  };
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  let s = String(val);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function extractPointSummary(record, points) {
  if (!points.length) return '';
  const marks =
    (record.route === 'carbon' && record.carbon?.pointMarks) ||
    record.review?.pointMarks ||
    record.decision?.pointMarks;
  if (!marks) return '';
  return points
    .map((pt) => {
      const m = marks[pt.id];
      const tag = m === 'earned' ? '✓' : m === 'missed' ? '✗' : '?';
      return `${pt.label}:${tag}`;
    })
    .join(' ');
}

export function exportRecordsToCsv(records = [], task = null) {
  const stats = buildRecordStats(records, task);
  const points = task?.scoringPoints || [];
  const headers = [
    '序号',
    '时间',
    '题号',
    '状态',
    '最终得分',
    '满分',
    '处理途径',
    '快判分',
    '快判把握',
    '复核分',
    '复核把握',
    '终审分',
    '终审把握',
    ...(points.length ? ['得分点明细'] : []),
    '判例编号',
    '教师判例理由',
    '终审沿用判例',
    '处理说明',
    '总耗时(ms)',
  ];

  const rows = [headers];
  records.forEach((r, idx) => {
    rows.push([
      idx + 1,
      r.time ? new Date(r.time).toLocaleString('zh-CN') : '',
      r.question || task?.question || '',
      STATUS_LABELS[r.status] || r.status || '',
      Number.isFinite(r.score) ? r.score : '',
      Number.isFinite(r.maxScore) ? r.maxScore : stats.taskMaxScore,
      ROUTE_LABELS[r.route] || r.route || '',
      Number.isFinite(r.decision?.score) ? r.decision.score : '',
      formatDecisionConfidence(r.decision),
      Number.isFinite(r.review?.score) ? r.review.score : '',
      Number.isFinite(r.review?.confidence) ? `${(r.review.confidence * 100).toFixed(1)}%` : '',
      Number.isFinite(r.carbon?.score) ? r.carbon.score : '',
      Number.isFinite(r.carbon?.confidence) ? `${(r.carbon.confidence * 100).toFixed(1)}%` : '',
      ...(points.length ? [extractPointSummary(r, points)] : []),
      r.precedent?.id || '',
      r.precedent?.note || '',
      r.carbon?.precedent?.id || '',
      r.resolution || '',
      Number.isFinite(r.metrics?.totalMs) ? r.metrics.totalMs : '',
    ]);
  });

  if (stats.scoredCount > 0) {
    rows.push([]);
    rows.push([
      '统计汇总',
      `统计样本 ${stats.scoredCount} 份${stats.includesPreview ? '（含试判）' : ''}`,
    ]);
    rows.push([
      '平均分',
      stats.avgScore ?? '',
      '平均得分率',
      stats.avgRate !== null ? `${stats.avgRate}%` : '',
    ]);
    rows.push(['最高分 / 最低分', stats.maxScore ?? '', stats.minScore ?? '']);
    rows.push([
      '自动通过率',
      stats.autoRate !== null ? `${stats.autoRate}%` : '',
      '人工介入次数',
      stats.humanCount,
    ]);
  }

  return '\uFEFF' + rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n') + '\r\n';
}

// =============================================================================
// ZERO-DEPENDENCY BROWSER OOXML (.XLSX) BUILDER
// =============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRawBytes(bytes) {
  if (typeof CompressionStream !== 'function') {
    throw new Error('当前环境不支持原生 Excel 压缩流');
  }
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  writePromise.catch(() => {});
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function buildZipUint8(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes = entry.data instanceof Uint8Array ? entry.data : encoder.encode(entry.data);
    const compressed = await deflateRawBytes(rawBytes);
    const crc = crc32(rawBytes);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 8, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localParts.push(local, compressed);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length + compressed.length;
  }

  const centralLen = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralLen, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralLen + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

function xmlEscape(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function colIndexToLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(rows, { colWidths = [], freezeTopRow = true } = {}) {
  const colsXml = colWidths.length
    ? `<cols>${colWidths
        .map(
          (w, i) =>
            `<col min="${i + 1}" max="${i + 1}" width="${Math.max(8, Math.min(48, w))}" customWidth="1"/>`,
        )
        .join('')}</cols>`
    : '';
  const rowXmls = rows.map((row, rIdx) => {
    const rNum = rIdx + 1;
    const cellsXml = row.cells
      .map((cell, cIdx) => {
        if (cell === null || cell === undefined || cell === '') return '';
        const ref = `${colIndexToLetters(cIdx)}${rNum}`;
        const styleAttr = Number.isInteger(row.style) ? ` s="${row.style}"` : '';
        if (typeof cell === 'number' && Number.isFinite(cell)) {
          return `<c r="${ref}"${styleAttr}><v>${cell}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t>${xmlEscape(cell)}</t></is></c>`;
      })
      .filter(Boolean)
      .join('');
    return `<row r="${rNum}">${cellsXml}</row>`;
  });
  const sheetViews = freezeTopRow
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    sheetViews +
    colsXml +
    `<sheetData>${rowXmls.join('')}</sheetData>` +
    `</worksheet>`
  );
}

export async function exportRecordsToXlsx(records = [], task = null) {
  const stats = buildRecordStats(records, task);
  const points = task?.scoringPoints || [];

  // Sheet 1: 统计汇总
  const s1Rows = [
    { style: 1, cells: ['统计指标', '数值', '说明'] },
    {
      style: 0,
      cells: [
        '当前题目',
        task?.question || records[0]?.question || '',
        `满分 ${stats.taskMaxScore} 分`,
      ],
    },
    {
      style: 0,
      cells: [
        '总记录数',
        stats.totalCount,
        `正式已提交 ${stats.submittedCount} · 问题上报 ${stats.reportedCount} · 试判 ${stats.previewCount}`,
      ],
    },
    {
      style: 0,
      cells: [
        '有效出分样本',
        stats.scoredCount,
        stats.includesPreview ? '当前仅含试判记录' : '按正式阅卷记录统计',
      ],
    },
    {
      style: 0,
      cells: [
        '平均分',
        stats.avgScore ?? '—',
        stats.avgRate !== null ? `平均得分率 ${stats.avgRate}%` : '',
      ],
    },
    {
      style: 0,
      cells: [
        '最高分 / 最低分',
        stats.maxScore !== null ? `${stats.maxScore} / ${stats.minScore}` : '—',
        '',
      ],
    },
    {
      style: 0,
      cells: [
        '自动通过数 / 自动率',
        stats.autoCount,
        stats.autoRate !== null ? `${stats.autoRate}%` : '—',
      ],
    },
    {
      style: 0,
      cells: ['人工定分 / 未决数', stats.humanCount, `未决 ${stats.unresolvedCount} 份`],
    },
    { style: 0, cells: [] },
    { style: 1, cells: ['分数档分布', '份数', '占比'] },
    ...stats.distribution.map((d) => ({ style: 0, cells: [d.label, d.count, `${d.ratio}%`] })),
  ];
  if (stats.pointStats.length) {
    s1Rows.push({ style: 0, cells: [] });
    s1Rows.push({ style: 1, cells: ['得分点', '得分人次 / 总样本', '得分率'] });
    for (const pt of stats.pointStats) {
      s1Rows.push({
        style: 0,
        cells: [pt.label, `${pt.earned} / ${pt.total}`, pt.rate !== null ? `${pt.rate}%` : '—'],
      });
    }
  }

  // Sheet 2: 阅卷明细
  const s2Headers = [
    '序号',
    '时间',
    '题号',
    '状态',
    '最终得分',
    '满分',
    '处理途径',
    '快判分',
    '快判把握',
    '复核分',
    '复核把握',
    '终审分',
    '终审把握',
    ...(points.length ? ['得分点明细'] : []),
    '判例编号',
    '教师判例理由',
    '终审沿用判例',
    '处理说明',
    '总耗时(ms)',
  ];
  const s2Rows = [{ style: 1, cells: s2Headers }];
  records.forEach((r, idx) => {
    s2Rows.push({
      style: 0,
      cells: [
        idx + 1,
        r.time ? new Date(r.time).toLocaleString('zh-CN') : '',
        r.question || task?.question || '',
        STATUS_LABELS[r.status] || r.status || '',
        Number.isFinite(r.score) ? r.score : '',
        Number.isFinite(r.maxScore) ? r.maxScore : stats.taskMaxScore,
        ROUTE_LABELS[r.route] || r.route || '',
        Number.isFinite(r.decision?.score) ? r.decision.score : '',
        formatDecisionConfidence(r.decision),
        Number.isFinite(r.review?.score) ? r.review.score : '',
        Number.isFinite(r.review?.confidence) ? `${(r.review.confidence * 100).toFixed(1)}%` : '',
        Number.isFinite(r.carbon?.score) ? r.carbon.score : '',
        Number.isFinite(r.carbon?.confidence) ? `${(r.carbon.confidence * 100).toFixed(1)}%` : '',
        ...(points.length ? [extractPointSummary(r, points)] : []),
        r.precedent?.id || '',
        r.precedent?.note || '',
        r.carbon?.precedent?.id || '',
        r.resolution || '',
        Number.isFinite(r.metrics?.totalMs) ? r.metrics.totalMs : '',
      ],
    });
  });

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2">` +
    `<font><sz val="11"/><name val="Microsoft YaHei"/></font>` +
    `<font><b/><sz val="11"/><name val="Microsoft YaHei"/></font>` +
    `</fonts>` +
    `<fills count="3">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFE9F2EC"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` +
    `</cellXfs>` +
    `</styleSheet>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    `<sheet name="统计汇总" sheetId="1" r:id="rId1"/>` +
    `<sheet name="阅卷明细" sheetId="2" r:id="rId2"/>` +
    `</sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  const s1Xml = buildWorksheetXml(s1Rows, { colWidths: [22, 18, 36], freezeTopRow: true });
  const s2Xml = buildWorksheetXml(s2Rows, {
    colWidths: [
      7,
      20,
      10,
      11,
      10,
      8,
      12,
      9,
      10,
      9,
      10,
      9,
      10,
      ...(points.length ? [26] : []),
      10,
      28,
      12,
      36,
      12,
    ],
    freezeTopRow: true,
  });

  return buildZipUint8([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: s1Xml },
    { name: 'xl/worksheets/sheet2.xml', data: s2Xml },
  ]);
}
