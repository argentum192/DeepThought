// Audit serialization belongs with persistence, not workflow control flow.
// Deliberately select fields: images and credentials must never enter records.
export function createGradingRecord({
  task,
  settings,
  rubricHash,
  snapshot,
  item,
  decision,
  review,
  carbon,
  outcome,
  routing,
  decisionError = '',
  reviewError,
  carbonError,
  providerId,
  stageProviders = null,
  modelIds,
}) {
  const isSelfDecision = decision?.confidenceKind === 'self';
  const hasDecisionPointNotes =
    decision?.pointNotes &&
    typeof decision.pointNotes === 'object' &&
    Object.keys(decision.pointNotes).length > 0;
  return {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    time: new Date().toISOString(),
    taskId: task.id,
    taskVersion: task.version,
    question: settings.question,
    maxScore: task.grades?.length ? Math.max(...task.grades.map((grade) => grade.points)) : 3,
    rubricHash,
    paper: snapshot.identity,
    imageHash: item.hash,
    provider: providerId,
    ...(stageProviders && { stageProviders }),
    modelIds,
    mode: settings.mode,
    threshold: settings.threshold,
    reviewThreshold: settings.reviewThreshold,
    decision: {
      score: decision.score,
      confidence: decision.confidence,
      confidenceKind: isSelfDecision ? 'self' : 'prob',
      pointMarks: decision.pointMarks,
      ...(decision.probabilities && { probabilities: decision.probabilities }),
      ...(decision.pointMarksConflict && { pointMarksConflict: true }),
      ...(decision.pointMarksConflictReason && {
        pointMarksConflictReason: decision.pointMarksConflictReason,
      }),
      ...(isSelfDecision && {
        legible: decision.legible,
        zeroBasis: decision.zeroBasis,
        answerAreaComplete: decision.answerAreaComplete,
        cropAffectsScore: decision.cropAffectsScore,
        cropReason: decision.cropReason,
        transcription: decision.transcription,
        reason: decision.reason,
        ...(hasDecisionPointNotes && { pointNotes: decision.pointNotes }),
        ...(decision.evidenceRejected && {
          evidenceRejected: true,
          evidenceRejectionReason: decision.evidenceRejectionReason,
          rawScore: decision.rawScore,
        }),
      }),
    },
    review: review
      ? {
          score: review.score,
          pointMarks: review.pointMarks,
          confidence: review.confidence,
          legible: review.legible,
          zeroBasis: review.zeroBasis,
          answerAreaComplete: review.answerAreaComplete,
          cropAffectsScore: review.cropAffectsScore,
          cropReason: review.cropReason,
        }
      : null,
    carbon: carbon
      ? {
          score: carbon.score,
          pointMarks: carbon.pointMarks,
          confidence: carbon.confidence,
          legible: carbon.legible,
          answerAreaComplete: carbon.answerAreaComplete,
          cropAffectsScore: carbon.cropAffectsScore,
          cropReason: carbon.cropReason,
          reason: carbon.reason,
          problemType: carbon.problemType,
          problemConfidence: carbon.problemConfidence,
          problemEvidence: carbon.problemEvidence,
          ...(carbon.precedent && { precedent: carbon.precedent }),
        }
      : null,
    ...(decisionError && { decisionError }),
    reviewError,
    carbonError,
    route: outcome.route,
    status: 'graded',
    score: outcome.score,
    reviewTrigger: routing.code,
    reviewTriggerDetail: routing.reason,
    resolution: outcome.reason,
    metrics: {
      acquireMs: item.acquireMs,
      decisionMs: decision.elapsedMs,
      reviewMs: review?.elapsedMs || 0,
      carbonMs: carbon?.elapsedMs || 0,
      source: item.source,
    },
  };
}
