const IN_FLIGHT_STATUSES = new Set(['submit_intent', 'clicked', 'report_intent', 'report_clicked']);
const BLOCKING_STATUSES = new Set([...IN_FLIGHT_STATUSES, 'submitted', 'reported']);
import { createGradingRecord } from './grading-record.js';

const isQuotaError = (error) => /quota|QUOTA_BYTES/i.test(String(error?.message || error || ''));

function dropOldestMatching(records, count, predicate) {
  let remaining = count;
  const kept = [];
  for (const record of records) {
    if (remaining > 0 && predicate(record)) {
      remaining--;
      continue;
    }
    kept.push(record);
  }
  return kept;
}

// Storage is not transactional across windows. Ambiguous actions must never replay.
export function createJournal(storage, { retention = 5000 } = {}) {
  return Object.freeze({
    createRecord: createGradingRecord,
    async upsert(record) {
      const { records = [] } = await storage.get('records');
      const i = records.findIndex((r) => r.id === record.id);
      if (i < 0) records.push(record);
      else records[i] = { ...records[i], ...record };
      let next = records.slice(-retention);
      try {
        await storage.set({ records: next });
        return;
      } catch (error) {
        if (!isQuotaError(error)) throw error;
        let lastError = error;
        for (let attempt = 0; attempt < 8; attempt++) {
          const nonBlockingCount = next.filter(
            (r) => r.id !== record.id && !BLOCKING_STATUSES.has(r.status),
          ).length;
          if (nonBlockingCount > 0) {
            const drop = Math.max(1, Math.ceil(nonBlockingCount * 0.25));
            next = dropOldestMatching(
              next,
              drop,
              (r) => r.id !== record.id && !BLOCKING_STATUSES.has(r.status),
            );
          } else {
            const completedCount = next.filter(
              (r) => r.id !== record.id && !IN_FLIGHT_STATUSES.has(r.status),
            ).length;
            if (!completedCount) break;
            const drop = Math.max(1, Math.ceil(completedCount * 0.25));
            next = dropOldestMatching(
              next,
              drop,
              (r) => r.id !== record.id && !IN_FLIGHT_STATUSES.has(r.status),
            );
          }
          try {
            await storage.set({ records: next });
            return;
          } catch (retryError) {
            if (!isQuotaError(retryError)) throw retryError;
            lastError = retryError;
          }
        }
        throw lastError;
      }
    },
    async assertUnprocessed(paper) {
      const { records = [] } = await storage.get('records');
      if (records.some((record) => record.paper === paper && BLOCKING_STATUSES.has(record.status)))
        throw new Error('本答卷已有提交记录或状态不确定，请先在网页核查，扩展不会重复提交');
    },
  });
}
