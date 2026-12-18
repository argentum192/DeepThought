import { TASK } from '../app/task.js';
import {
  buildCustomTask,
  normalizeQuestionId,
  parseScoringPointsText,
} from '../domain/task-factory.js';

export const ACTIVE_TASK_KEY = 'activeTaskId';
export const TASK_PREFIX = 'customTask:';

export function validateTaskProfile(raw, builtinId = TASK.id) {
  if (!raw || typeof raw !== 'object') throw new Error('题目配置无效');
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id =
    rawId && rawId !== builtinId && /^[a-zA-Z0-9_-]{3,80}$/.test(rawId)
      ? rawId
      : `custom-${crypto.randomUUID().slice(0, 8)}`;
  const scoringPoints =
    typeof raw.scoringPoints === 'string'
      ? parseScoringPointsText(raw.scoringPoints)
      : Array.isArray(raw.scoringPoints)
        ? raw.scoringPoints
        : [];
  const candidate = {
    id,
    question: normalizeQuestionId(raw.question),
    title: typeof raw.title === 'string' ? raw.title.trim().slice(0, 60) : '',
    maxScore: Number(raw.maxScore),
    scoreStep: Number(raw.scoreStep || 1),
    rubric: String(raw.rubric || '').trim(),
    scoringPoints,
  };
  const task = buildCustomTask(candidate);
  return {
    profile: {
      id: task.id,
      question: task.question,
      title: task.title || '',
      maxScore: task.maxScore,
      scoreStep: task.scoreStep,
      rubric: task.rubric,
      scoringPoints: task.scoringPoints.map(
        ({ id: ptId, label, instruction, points, requires }) => ({
          id: ptId,
          label,
          instruction,
          ...(points !== undefined ? { points } : {}),
          ...(requires !== undefined ? { requires } : {}),
        }),
      ),
    },
    task,
  };
}

export function createTaskProfileStore(local, builtinTask = TASK) {
  return {
    async load() {
      const keys =
        typeof local.getKeys === 'function'
          ? await local.getKeys()
          : Object.keys(await local.get(null));
      const data = await local.get([
        ACTIVE_TASK_KEY,
        ...keys.filter((key) => key.startsWith(TASK_PREFIX)),
      ]);
      const profiles = [];
      const tasksById = new Map([[builtinTask.id, builtinTask]]);
      for (const [key, value] of Object.entries(data)) {
        if (!key.startsWith(TASK_PREFIX)) continue;
        try {
          const { profile, task } = validateTaskProfile(value, builtinTask.id);
          profiles.push(profile);
          tasksById.set(profile.id, task);
        } catch {
          /* Skip corrupted custom task entries instead of blocking panel startup. */
        }
      }
      const requestedId = data[ACTIVE_TASK_KEY] || builtinTask.id;
      const activeTask = tasksById.get(requestedId) || builtinTask;
      return {
        activeId: activeTask.id,
        profiles,
        activeTask,
      };
    },
    async activateBuiltin() {
      await local.set({ [ACTIVE_TASK_KEY]: builtinTask.id });
      return builtinTask;
    },
    async saveAndActivate(rawProfile) {
      const { profile, task } = validateTaskProfile(rawProfile, builtinTask.id);
      await local.set({
        [TASK_PREFIX + profile.id]: profile,
        [ACTIVE_TASK_KEY]: profile.id,
      });
      return { profile, task };
    },
    async remove(id) {
      const targetId = String(id || '').trim();
      if (!targetId || targetId === builtinTask.id) return;
      await local.remove?.(TASK_PREFIX + targetId);
      await local.remove?.(`settings:${targetId}`);
      const current = (await local.get([ACTIVE_TASK_KEY]))[ACTIVE_TASK_KEY];
      if (current === targetId) {
        await local.set({ [ACTIVE_TASK_KEY]: builtinTask.id });
      }
    },
  };
}
