// Verified routing matrix: boundary confidence, abstention and evidence cases.
export function routingCases(policy) {
  const results = [];
  for (const score of [null, 0, 1, 2, 3])
    for (const confidence of [0.7, 0.8, 0.95]) {
      const decision = { score, confidence };
      for (const compare of [false, true]) {
        results.push(policy.reviewRoute(decision, policy.DEFAULTS, { compare }));
        results.push(policy.reconcile(decision, null, policy.DEFAULTS, { compare }));
        for (const reviewScore of [null, 0, 1, 2, 3])
          for (const variant of [
            {},
            { confidence: 0.79 },
            { legible: false },
            { answerAreaComplete: false },
            { answerAreaComplete: false, cropAffectsScore: false, cropReason: '裁切不影响得分' },
            { cropAffectsScore: true },
            { zeroBasis: 'blank', transcription: '' },
            { zeroBasis: 'blank', transcription: '不是白卷' },
            { zeroBasis: 'missing_species', transcription: 'Cl2' },
            { zeroBasis: 'missing_species', transcription: 'Cl?' },
            { zeroBasis: 'missing_species', transcription: '' },
          ]) {
            const review = {
              score: reviewScore,
              confidence: 0.95,
              legible: true,
              answerAreaComplete: true,
              cropAffectsScore: false,
              cropReason: '',
              zeroBasis: 'none',
              transcription: '答案',
              ...variant,
            };
            results.push(policy.reconcile(decision, review, policy.DEFAULTS, { compare }));
            results.push(policy.carbonOutcome(review, policy.DEFAULTS));
          }
      }
    }
  return results;
}
