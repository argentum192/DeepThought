// Active production task and initial user preferences.
import { TASK } from '../task-packs/chemistry-18-4/index.js';
export { TASK };

export const DEFAULTS = Object.freeze({
  question: TASK.question,
  mode: 'AUTO',
  reportCropped: true,
  autoTrustHighReview: false,
  rubric: TASK.rubric,
  threshold: 0.8,
  reviewThreshold: 0.8,
  soundEnabled: true,
  autoStopAlarm: false,
  limit: 0,
  pointComparisonEnabled: true,
  compareOnPreview: false,
  requireReviewForNonDecision: true,
  defaultImageZoom: 1,
  precedentMode: 'review',
  precedentImageLimit: 3,
});
