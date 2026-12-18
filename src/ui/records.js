import { score } from './view.js';
import { comparePoints } from '../domain/point-comparison.js';
import { precedentExplanation } from '../domain/precedents.js';
import {
  buildRecordStats,
  exportRecordsToCsv,
  exportRecordsToXlsx,
} from '../domain/record-export.js';

const labels = {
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

function localDateStamp() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function createRecordsView({ document, storage, task, getTask }) {
  let revision = 0;
  const readTask = () => (typeof getTask === 'function' ? getTask() : task);

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  function renderSummary(visible, currentTask) {
    const summaryEl = document.getElementById('recordsSummary');
    if (!summaryEl) return;
    const stats = buildRecordStats(visible, currentTask);
    summaryEl.replaceChildren();
    if (!stats.totalCount) {
      summaryEl.hidden = true;
      return;
    }
    summaryEl.hidden = false;
    const kpiRow = document.createElement('div');
    kpiRow.className = 'summary-kpis';
    const items = [
      ['平均分', stats.avgScore !== null ? `${stats.avgScore} 分` : '—'],
      ['得分率', stats.avgRate !== null ? `${stats.avgRate}%` : '—'],
      ['自动率', stats.autoRate !== null ? `${stats.autoRate}%` : '—'],
      ['人工 / 问题', `${stats.humanCount} / ${stats.reportedCount}`],
    ];
    for (const [label, val] of items) {
      const tile = document.createElement('div');
      tile.className = 'summary-tile';
      const strong = document.createElement('strong');
      strong.textContent = val;
      const span = document.createElement('span');
      span.textContent = label;
      tile.append(strong, span);
      kpiRow.append(tile);
    }
    summaryEl.append(kpiRow);

    if (stats.scoredCount > 0 && stats.distribution.length) {
      const distRow = document.createElement('div');
      distRow.className = 'summary-chips';
      for (const d of stats.distribution) {
        if (!d.count && stats.distribution.length > 8) continue;
        const chip = document.createElement('span');
        chip.className = 'summary-chip';
        chip.textContent = `${d.label}: ${d.count}份 (${d.ratio}%)`;
        distRow.append(chip);
      }
      summaryEl.append(distRow);
    }

    const ptItems = stats.pointStats.filter((p) => p.total > 0);
    if (ptItems.length) {
      const ptRow = document.createElement('div');
      ptRow.className = 'summary-chips';
      for (const pt of ptItems) {
        const chip = document.createElement('span');
        chip.className = 'summary-chip is-point';
        chip.textContent = `${pt.label}得分率 ${pt.rate}% (${pt.earned}/${pt.total})`;
        ptRow.append(chip);
      }
      summaryEl.append(ptRow);
    }
  }

  return {
    async render() {
      const current = ++revision;
      const currentTask = readTask();
      const { records = [] } = await storage.get('records');
      if (current !== revision) return;
      const visible = records.filter(
        (record) => record.schemaVersion === 1 && record.taskId === currentTask.id,
      );
      renderSummary(visible, currentTask);
      const list = document.getElementById('recentRecords');
      list.replaceChildren();
      document.getElementById('recordCount').textContent = `${visible.length} 条当前题目记录`;
      if (!visible.length) {
        const empty = document.createElement('p');
        empty.className = 'card record-empty';
        empty.textContent = '还没有运行记录。完成一次试判后，结果会显示在这里。';
        list.append(empty);
      }
      const precedentSources = new Map(
        visible.filter((entry) => entry.precedent).map((entry) => [entry.id, entry]),
      );
      for (const record of visible.slice(-10).reverse()) {
        const row = document.createElement('article');
        row.className = 'record';
        row.setAttribute('data-status', record.status || '');
        row.setAttribute('data-route', record.route || '');
        const header = document.createElement('div');
        header.className = 'record-header';
        const title = document.createElement('strong');
        title.textContent = `${labels[record.status] || record.status} · ${record.route === 'problem' ? '图像不完整' : score(record.score)}`;
        const time = document.createElement('time');
        time.dateTime = record.time;
        time.textContent = new Date(record.time).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        header.append(title, time);
        const detail = document.createElement('p');
        detail.className = 'record-detail';
        detail.textContent = [record.reviewTriggerDetail, record.resolution]
          .filter(Boolean)
          .join('；');
        row.append(header, detail);
        const source = precedentSources.get(record.carbon?.precedent?.recordId);
        for (const entry of [
          record.precedent &&
            `本题判例 ${record.precedent.id} · 教师定 ${record.score} 分。 ${record.precedent.note}`,
          record.carbon?.precedent && precedentExplanation(record.carbon.precedent),
          source && `原判例教师定 ${source.score} 分 · ${source.precedent.note}`,
        ].filter(Boolean)) {
          const note = document.createElement('p');
          note.className = 'record-note';
          note.textContent = entry;
          row.append(note);
        }
        if (record.review && (record.decision?.pointMarks || record.review.pointMarks)) {
          const summary = document.createElement('p');
          summary.className = 'record-points';
          summary.textContent = comparePoints(
            currentTask.scoringPoints,
            record.decision,
            record.review,
          ).summary;
          row.append(summary);
        }
        list.append(row);
      }
    },
    async export() {
      const { records = [] } = await storage.get('records');
      downloadBlob(
        new Blob([JSON.stringify({ schemaVersion: 1, records }, null, 2)], {
          type: 'application/json',
        }),
        `grading-${localDateStamp()}.json`,
      );
    },
    async exportCsv() {
      const currentTask = readTask();
      const { records = [] } = await storage.get('records');
      const visible = records.filter(
        (record) => record.schemaVersion === 1 && record.taskId === currentTask.id,
      );
      const csv = exportRecordsToCsv(visible, currentTask);
      downloadBlob(
        new Blob([csv], { type: 'text/csv;charset=utf-8' }),
        `grading-${localDateStamp()}.csv`,
      );
    },
    async exportXlsx() {
      const currentTask = readTask();
      const { records = [] } = await storage.get('records');
      const visible = records.filter(
        (record) => record.schemaVersion === 1 && record.taskId === currentTask.id,
      );
      const bytes = await exportRecordsToXlsx(visible, currentTask);
      downloadBlob(
        new Blob([bytes], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
        `grading-${localDateStamp()}.xlsx`,
      );
    },
    async clear() {
      const { records = [] } = await storage.get('records');
      const pending = new Set(['submit_intent', 'clicked', 'report_intent', 'report_clicked']);
      const kept = records.filter((record) => pending.has(record.status));
      await storage.set({ records: kept });
      await this.render();
      return { removed: records.length - kept.length, kept: kept.length };
    },
  };
}
