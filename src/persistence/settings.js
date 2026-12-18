import { TASK, DEFAULTS } from '../app/task.js';

export const SETTINGS_KEY = `settings:${TASK.id}`;
const toggles = [
  'soundEnabled',
  'autoStopAlarm',
  'reportCropped',
  'autoTrustHighReview',
  'pointComparisonEnabled',
  'compareOnPreview',
  'requireReviewForNonDecision',
];
export const SETTINGS_FIELDS = [
  'threshold',
  'reviewThreshold',
  'limit',
  ...toggles,
  'mode',
  'rubric',
  'defaultImageZoom',
  'precedentMode',
  'precedentImageLimit',
];

export function validateSettings(value, task = TASK) {
  const settings = { question: task.question };
  for (const key of SETTINGS_FIELDS) settings[key] = value[key];
  if (!['AUTO', 'MANUAL', 'FAST'].includes(settings.mode)) throw new Error('请选择运行模式');
  if (typeof settings.rubric !== 'string' || !settings.rubric.trim())
    throw new Error('评分细则不能为空');
  settings.rubric = settings.rubric.trim();
  for (const key of ['threshold', 'reviewThreshold']) {
    if (!Number.isFinite(settings[key]) || settings[key] < 0.5 || settings[key] > 0.99)
      throw new Error('判分阈值须在 50% 至 99% 之间');
  }
  if (!Number.isInteger(settings.limit) || settings.limit < 0 || settings.limit > 10000)
    throw new Error('每轮份数须为 0 至 10000 的整数');
  if (toggles.some((key) => typeof settings[key] !== 'boolean'))
    throw new Error('功能开关设置无效');
  if (![1, 2, 4].includes(settings.defaultImageZoom)) throw new Error('请选择有效的原图倍率');
  if (!['off', 'record', 'review'].includes(settings.precedentMode))
    throw new Error('请选择有效的判例用法');
  if (![0, 1, 2, 3].includes(settings.precedentImageLimit))
    throw new Error('判例原图上限须为 0 至 3 张');
  return settings;
}

export function createSettingsStore(storage, getTask = () => TASK) {
  const resolveTask = (override) =>
    override || (typeof getTask === 'function' ? getTask() : getTask) || TASK;
  return {
    async load(taskOverride) {
      const task = resolveTask(taskOverride);
      const key = `settings:${task.id}`;
      const saved = (await storage.get(key))[key];
      return validateSettings(
        { ...DEFAULTS, question: task.question, rubric: task.rubric, ...saved },
        task,
      );
    },
    async save(value, taskOverride) {
      const task = resolveTask(taskOverride);
      const key = `settings:${task.id}`;
      const settings = validateSettings(value, task);
      await storage.set({ [key]: settings });
      return settings;
    },
  };
}
