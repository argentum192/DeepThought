import { comparePoints } from './point-comparison.js';

export const MAX_PRECEDENT_NOTE = 240;
export const MAX_PRECEDENTS = 30;

export function disputedPoints(task, decision, review) {
  return comparePoints(task.scoringPoints, decision, review)
    .rows.filter((row) => row.status === 'disputed')
    .map((row) => row.id);
}

// Send every teacher note. Give the limited image slots to cases about the same
// scoring points, preferring recent examples when the overlap is the same.
export function selectPrecedents(cases, points, imageLimit = 3) {
  const ranked = cases
    .toReversed()
    .map((entry) => ({ entry, overlap: entry.points.filter((id) => points.includes(id)).length }))
    .sort((a, b) => b.overlap - a.overlap);
  return ranked.map(({ entry }, index) => ({
    id: entry.id,
    recordId: entry.recordId,
    score: entry.score,
    note: entry.note,
    image: index < imageLimit ? entry.image : undefined,
  }));
}

export function precedentExplanation(decision) {
  return (decision.id ? '沿用判例 ' + decision.id : '未沿用判例') + ' · ' + decision.reason;
}
