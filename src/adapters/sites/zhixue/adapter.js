import { acquire } from './evidence.js';

const ACCEPTED_POINTS = Object.freeze([0, 1, 2, 3]);

// Translate workflow operations to Zhixue page actions. Neither credentials nor
// model conclusions belong in this adapter. pageAction remains serializable.
export function createZhixueAdapter({ connection, evidence = acquire, dynamicPoints = false }) {
  let allowedPoints = null;
  return Object.freeze({
    id: 'zhixue',
    capabilities: Object.freeze({
      acceptedPoints: ACCEPTED_POINTS,
      dynamicPoints: Boolean(dynamicPoints),
      stablePaperId: false,
      saveAcknowledgement: false,
      batchCompletionDetection: false,
      problemReporting: true,
    }),
    assertTask(task) {
      if (!dynamicPoints) {
        if (task.grades.some((grade) => !ACCEPTED_POINTS.includes(grade.points)))
          throw new Error('当前智学网页面仅支持0、1、2、3分，与任务分档不兼容');
        return;
      }
      if (
        !task.grades?.length ||
        task.grades.some(
          (grade) =>
            !Number.isFinite(grade.points) ||
            grade.points < 0 ||
            grade.points > 100 ||
            Math.abs(grade.points * 2 - Math.round(grade.points * 2)) > 1e-6,
        )
      )
        throw new Error('当前智学网仅支持 0 至 100 分（最小 0.5 分）的任务分档');
      allowedPoints = task.grades.map((grade) => grade.points);
    },
    currentTab: (expected) => connection.currentTab(expected),
    snapshot: (tab) => connection.inspect(tab),
    captureEvidence: (tab, settings, signal) => evidence(connection, tab, settings, signal),
    claim: (tab, owner) => connection.inspect(tab, 'claim', { owner }),
    release: (tab, owner) => connection.inspect(tab, 'release', { owner }),
    cancelProblem: (tab, owner) => connection.inspect(tab, 'cancelProblem', { owner }),
    prepareProblem: (tab, intent) => connection.inspect(tab, 'prepareProblem', intent),
    confirmProblem: (tab, intent) => connection.inspect(tab, 'confirmProblem', intent),
    waitNext: (tab, expected) => connection.inspect(tab, 'waitNext', expected),
    commit(tab, intent) {
      const validPoints = allowedPoints || ACCEPTED_POINTS;
      if (typeof intent.score !== 'number' || !validPoints.includes(intent.score))
        throw new Error('分数不合法');
      return connection.inspect(
        tab,
        'commit',
        allowedPoints ? { ...intent, allowedPoints } : intent,
      );
    },
  });
}
