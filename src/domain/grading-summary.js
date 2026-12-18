import { comparePoints } from './point-comparison.js';

function formatShortScore(val) {
  if (!Number.isFinite(val)) return '?';
  return Number.isInteger(val) ? String(val) : String(Math.round(val * 10) / 10);
}

export function parseProbabilities(probabilities, task = null) {
  if (!probabilities || typeof probabilities !== 'object') return [];
  const gradeMap = new Map((task?.grades || []).map((g) => [g.id, g.points]));
  const abstainId = task?.abstainId || 'review';
  const entries = Object.entries(probabilities)
    .filter(([, p]) => typeof p === 'number' && Number.isFinite(p))
    .map(([key, prob]) => {
      if (key === abstainId || key === 'review') {
        return { key, label: '待核', sortKey: Infinity, prob, isReview: true };
      }
      if (gradeMap.has(key)) {
        const num = gradeMap.get(key);
        return { key, label: `${formatShortScore(num)}分`, sortKey: num, prob, isReview: false };
      }
      const m = /^score_(\d+(?:_\d+)?)$/.exec(key);
      if (m) {
        const num = Number(m[1].replace('_', '.'));
        return { key, label: `${formatShortScore(num)}分`, sortKey: num, prob, isReview: false };
      }
      return { key, label: key, sortKey: 9999, prob, isReview: false };
    })
    .sort((a, b) => a.sortKey - b.sortKey);

  const maxProb = entries.reduce((best, entry) => Math.max(best, entry.prob), -1);
  return entries.map((entry) => ({
    ...entry,
    isTop: entry.prob > 0 && Math.abs(entry.prob - maxProb) < 1e-6,
  }));
}

export function buildPointBreakdown({
  task,
  decision = null,
  review = null,
  carbon = null,
  pointComparison = null,
  route = '',
} = {}) {
  const scoringPoints = task?.scoringPoints || [];
  if (!scoringPoints.length) return [];
  const hasAnyMarks = Boolean(decision?.pointMarks || review?.pointMarks || carbon?.pointMarks);
  const hasAnyNotes = Boolean(
    (decision?.pointNotes && Object.keys(decision.pointNotes).length) ||
      (review?.pointNotes && Object.keys(review.pointNotes).length) ||
      (carbon?.pointNotes && Object.keys(carbon.pointNotes).length),
  );
  if (!hasAnyMarks && !hasAnyNotes) return [];

  const cmp =
    pointComparison || (decision && review ? comparePoints(scoringPoints, decision, review) : null);
  const cmpById = new Map((cmp?.rows || []).map((row) => [row.id, row]));

  return scoringPoints.map(({ id, label, instruction }) => {
    const decisionMark = decision?.pointMarks?.[id] || null;
    const reviewMark = review?.pointMarks?.[id] || null;
    const carbonMark = carbon?.pointMarks?.[id] || null;
    const decisionNote = decision?.pointNotes?.[id] || '';
    const reviewNote = review?.pointNotes?.[id] || '';
    const carbonNote = carbon?.pointNotes?.[id] || '';
    const note = carbonNote || reviewNote || decisionNote || '';

    let status = 'unknown';
    if (route === 'carbon' && carbonMark && carbonMark !== 'unknown') {
      status = carbonMark;
    } else if (route === 'review_override' && reviewMark && reviewMark !== 'unknown') {
      status = reviewMark;
    } else if (cmpById.has(id)) {
      status = cmpById.get(id).status;
    } else if (carbonMark) {
      status = carbonMark;
    } else if (reviewMark) {
      status = reviewMark;
    } else if (decisionMark) {
      status = decisionMark;
    }

    return {
      id,
      label,
      instruction: instruction || '',
      status,
      decisionMark,
      reviewMark,
      carbonMark,
      decisionNote,
      reviewNote,
      carbonNote,
      note,
    };
  });
}

export function collectQualityFlags({
  decision = null,
  review = null,
  carbon = null,
  decisionError = '',
  reviewError = '',
  carbonError = '',
} = {}) {
  const flags = [];
  const model = carbon || review || (decision?.confidenceKind === 'self' ? decision : null);

  if (model?.zeroBasis === 'blank') {
    flags.push({ tone: 'muted', text: '识别为白卷 / 未作答' });
  }
  if (model?.legible === false) {
    flags.push({ tone: 'warn', text: '字迹模糊或难以辨认，建议人工核对原图' });
  }
  if (model?.cropAffectsScore === true) {
    const suffix = model.cropReason ? `：${model.cropReason}` : '';
    flags.push({ tone: 'danger', text: `答题区裁切可能影响得分${suffix}` });
  } else if (model?.answerAreaComplete === false) {
    const suffix = model.cropReason ? `：${model.cropReason}` : '';
    flags.push({ tone: 'info', text: `图像边缘有裁切（不影响得分）${suffix}` });
  }
  if (decision?.pointMarksConflict || review?.pointMarksConflict || carbon?.pointMarksConflict) {
    const detail =
      carbon?.pointMarksConflictReason ||
      review?.pointMarksConflictReason ||
      decision?.pointMarksConflictReason ||
      '明细与总分或依赖关系不一致';
    flags.push({ tone: 'warn', text: `得分点明细自相矛盾：${detail}` });
  }
  if (carbon?.problemType === 'card_crop') {
    const pct = Number.isFinite(carbon.problemConfidence)
      ? `（把握 ${(carbon.problemConfidence * 100).toFixed(1)}%）`
      : '';
    flags.push({ tone: 'warn', text: `终审提示答题卡疑似裁缺${pct}` });
  }
  if (decisionError) flags.push({ tone: 'danger', text: `快判解析异常：${decisionError}` });
  if (reviewError) flags.push({ tone: 'danger', text: `独立复核调用失败：${reviewError}` });
  if (carbonError) flags.push({ tone: 'danger', text: `终审调用失败：${carbonError}` });
  return flags;
}

export function summarizeDeduction({
  task,
  decision = null,
  review = null,
  carbon = null,
  outcome = null,
} = {}) {
  const maxScore = Math.max(...(task?.grades || [{ points: 0 }]).map((g) => g.points));
  const finalScore = outcome?.score;
  if (Number.isFinite(finalScore) && finalScore >= maxScore) {
    return `满分 ${formatShortScore(finalScore)}/${formatShortScore(maxScore)} 分`;
  }

  const detailModel = carbon || review || (decision?.confidenceKind === 'self' ? decision : null);

  if (!Number.isFinite(finalScore)) {
    if (decision?.pointMarksConflict || review?.pointMarksConflict || carbon?.pointMarksConflict) {
      return '得分点与总分矛盾';
    }
    if (
      Number.isFinite(decision?.score) &&
      Number.isFinite(review?.score) &&
      decision.score !== review.score
    ) {
      return `分歧 ${formatShortScore(decision.score)} vs ${formatShortScore(review.score)} 分`;
    }
    if (detailModel?.cropAffectsScore) return '边缘裁切，请核对';
    if (detailModel && detailModel.legible === false) return '字迹模糊，请核对';
    return '需人工核对';
  }

  if (finalScore === 0 && detailModel?.zeroBasis === 'blank') return '未作答 / 白卷';

  const marks = detailModel?.pointMarks || decision?.pointMarks;
  if (marks && task?.scoringPoints?.length) {
    const missedLabels = task.scoringPoints
      .filter((p) => marks[p.id] === 'missed')
      .map((p) => p.label);
    if (missedLabels.length) {
      const tag = `扣：${missedLabels.join('、')}`;
      return tag.length <= 28 ? tag : tag.slice(0, 27) + '…';
    }
  }

  const rawReason = String(detailModel?.reason || '').trim();
  if (rawReason) {
    const clauses = rawReason
      .replace(/^(?:根据评分细则[，,：:]?|本题|学生作答|该生作答|答卷|最终判[定分]?[为：:]?)/g, '')
      .split(/[。；;！!\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const clause = clauses.find((c) => /错|漏|缺|未|扣|不|误|零|0分|无/.test(c)) || clauses[0];
    if (clause) return clause.length <= 28 ? clause : clause.slice(0, 27) + '…';
  }

  return finalScore === 0 ? '按细则判 0 分' : `扣 ${formatShortScore(maxScore - finalScore)} 分`;
}

export function buildFastPassSummary({ task, decision, outcome, breakdown = [] } = {}) {
  const confKind = decision?.confidenceKind === 'self' ? '自评' : '置信度';
  const conf = Number.isFinite(decision?.confidence)
    ? `${(decision.confidence * 100).toFixed(1)}%`
    : '较高';
  const score = outcome?.score ?? decision?.score;
  const maxScore = Math.max(...(task?.grades || [{ points: 0 }]).map((g) => g.points));
  if (breakdown.length) {
    const earned = breakdown.filter((p) => p.status === 'earned').map((p) => p.label);
    const missed = breakdown.filter((p) => p.status === 'missed').map((p) => p.label);
    const parts = [];
    if (earned.length) parts.push(`已得「${earned.join('、')}」`);
    if (missed.length) parts.push(`未得「${missed.join('、')}」`);
    if (parts.length) return `快判以${confKind} ${conf} 通过：${parts.join('；')}。`;
  }
  if (Number.isFinite(score)) {
    return `快判以${confKind} ${conf} 判为 ${formatShortScore(score)}/${formatShortScore(maxScore)} 分（未触发独立复核）。`;
  }
  return outcome?.reason || '';
}
