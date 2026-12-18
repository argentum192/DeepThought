import { formatScoringPointsText } from '../domain/task-factory.js';
import { MAX_REFERENCE_FILES, parseReferenceBlob } from '../domain/reference-files.js';
import { generateQuestionRubric } from '../adapters/models/rubric-generator.js';
import { createTaskProfileStore } from '../persistence/task-profiles.js';

export function createTaskEditor({
  document,
  storage,
  builtinTask,
  guarded,
  resolveReviewModel,
  getCurrentImage,
  onDraftDirty,
  onTaskChange,
}) {
  const $ = (id) => document.getElementById(id);
  const store = createTaskProfileStore(storage, builtinTask);
  const selector = $('taskChoice');
  let profiles = [];
  let activeId = builtinTask.id;
  let referenceFiles = [];

  function option(value, label) {
    const item = document.createElement('option');
    item.value = value;
    item.textContent = label;
    return item;
  }

  function announceTask(message) {
    $('taskStatus').textContent = message;
  }

  function announceRubric(message) {
    $('rubricGenStatus').textContent = message;
  }

  function renderRefs() {
    const list = $('rubricRefList');
    list.replaceChildren();
    $('clearRubricRefs').hidden = !referenceFiles.length;
    for (let i = 0; i < referenceFiles.length; i++) {
      const ref = referenceFiles[i];
      const row = document.createElement('li');
      row.className = 'ref-file-item';
      const label = document.createElement('span');
      const sizeKb = Math.max(1, Math.round((ref.bytes || 0) / 1024));
      const suffix = ref.images?.length ? ` · ${ref.images.length}附图` : '';
      label.textContent = `${ref.name} (${sizeKb} KB${suffix})`;
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'mini-pill-btn';
      removeBtn.textContent = '移除';
      removeBtn.onclick = () => {
        referenceFiles.splice(i, 1);
        renderRefs();
      };
      row.append(label, removeBtn);
      list.append(row);
    }
  }

  function renderDraft() {
    const choice = selector.value;
    const isBuiltin = choice === builtinTask.id;
    const saved = profiles.find((p) => p.id === choice);
    $('customTaskFields').hidden = isBuiltin;
    $('deleteTask').hidden = !saved;
    if (isBuiltin) return;
    if (saved) {
      $('customQuestion').value = saved.question;
      $('customTitle').value = saved.title || '';
      $('customMaxScore').value = String(saved.maxScore);
      $('customScoreStep').value = String(saved.scoreStep || 1);
      $('customScoringPoints').value = formatScoringPointsText(saved.scoringPoints);
      $('rubric').value = saved.rubric;
    } else {
      $('customQuestion').value = '';
      $('customTitle').value = '';
      $('customMaxScore').value = '4';
      $('customScoreStep').value = '1';
      $('customScoringPoints').value = '';
      $('rubric').value = '';
    }
  }

  async function load() {
    const loaded = await store.load();
    profiles = loaded.profiles;
    activeId = loaded.activeId;
    selector.replaceChildren(
      option(builtinTask.id, `${builtinTask.label}专用规则包（0–3 分 · 内置）`),
      ...profiles.map((p) =>
        option(p.id, `${p.question}${p.title ? ' · ' + p.title : ''}（0–${p.maxScore} 分）`),
      ),
      option('new', '＋ 新建自定义题目'),
    );
    selector.value = activeId;
    renderDraft();
    renderRefs();
    return loaded.activeTask;
  }

  selector.onchange = () => {
    announceTask('');
    if (selector.value === builtinTask.id) {
      guarded(
        async () => {
          const nextTask = await store.activateBuiltin();
          activeId = nextTask.id;
          renderDraft();
          await onTaskChange(nextTask);
          announceTask('已切回内置 18（4）化学规则包。');
        },
        true,
        'taskStatus',
      );
      return;
    }
    renderDraft();
    announceTask('填写题号、满分与评分细则后，点击“启用此题目配置”生效。');
  };

  $('applyTask').onclick = () =>
    guarded(
      async () => {
        const choice = selector.value;
        if (choice === builtinTask.id) {
          const nextTask = await store.activateBuiltin();
          activeId = nextTask.id;
          await onTaskChange(nextTask);
          announceTask('已启用内置 18（4）题目配置。');
          return;
        }
        const saved = profiles.find((p) => p.id === choice);
        const { task: nextTask } = await store.saveAndActivate({
          ...(saved ? { id: saved.id } : {}),
          question: $('customQuestion').value,
          title: $('customTitle').value,
          maxScore: $('customMaxScore').value === '' ? NaN : Number($('customMaxScore').value),
          scoreStep: Number($('customScoreStep').value || 1),
          scoringPoints: $('customScoringPoints').value,
          rubric: $('rubric').value,
        });
        await load();
        await onTaskChange(nextTask);
        announceTask(`已保存并启用第 ${nextTask.question} 题配置。`);
      },
      true,
      'taskStatus',
    );

  $('deleteTask').onclick = () =>
    guarded(
      async () => {
        const target = profiles.find((p) => p.id === selector.value);
        if (!target) return;
        await store.remove(target.id);
        const nextTask = await load();
        await onTaskChange(nextTask);
        announceTask('已删除自定义题目配置，切回内置规则包。');
      },
      true,
      'taskStatus',
    );

  $('rubricRefFile').onchange = () =>
    guarded(
      async () => {
        const files = Array.from($('rubricRefFile').files || []);
        $('rubricRefFile').value = '';
        if (!files.length) return;
        for (const file of files) {
          if (referenceFiles.length >= MAX_REFERENCE_FILES) {
            throw new Error(`最多上传 ${MAX_REFERENCE_FILES} 份参考文件`);
          }
          const parsed = await parseReferenceBlob(file);
          referenceFiles.push(parsed);
        }
        renderRefs();
        announceRubric(`已载入 ${referenceFiles.length} 份参考材料。`);
      },
      false,
      'rubricGenStatus',
    );

  $('clearRubricRefs').onclick = () => {
    referenceFiles = [];
    renderRefs();
    announceRubric('已清空参考文件。');
  };

  $('generateRubric').onclick = () =>
    guarded(
      async () => {
        const isBuiltin = selector.value === builtinTask.id;
        const question = isBuiltin
          ? builtinTask.question
          : $('customQuestion').value.trim() || '当前题';
        const title = isBuiltin ? '' : $('customTitle').value.trim();
        const maxScore = isBuiltin ? 3 : Number($('customMaxScore').value) || 3;
        const scoreStep = isBuiltin ? 1 : Number($('customScoreStep').value) || 1;
        const includeImage = $('rubricIncludePageImage').checked;
        const cropImage = includeImage ? getCurrentImage() : '';
        const backend = await resolveReviewModel();
        announceRubric('正在调用复核模型生成标准答案与评分细则…');
        const result = await generateQuestionRubric({
          question,
          title,
          maxScore,
          scoreStep,
          cropImage,
          requirements: $('rubricGenReq').value,
          referenceFiles,
          backend,
        });
        const fullRubric =
          result.standardAnswer && !result.rubric.includes(result.standardAnswer.slice(0, 12))
            ? `标准答案：${result.standardAnswer}\n\n${result.rubric}`
            : result.rubric;
        $('rubric').value = fullRubric;
        if (!isBuiltin) {
          if (!$('customTitle').value.trim() && result.title) {
            $('customTitle').value = result.title;
          }
          if (!$('customMaxScore').value.trim() || $('customMaxScore').value === '4') {
            $('customMaxScore').value = String(result.inferredMaxScore);
          }
          if (result.scoringPoints.length) {
            $('customScoringPoints').value = formatScoringPointsText(result.scoringPoints);
          }
        }
        onDraftDirty?.();
        announceRubric(
          `已由 ${result.modelId} 生成（${result.scoringPoints.length} 个得分点，耗时 ${(result.elapsedMs / 1000).toFixed(1)}s），请核对并保存/启用。`,
        );
      },
      true,
      'rubricGenStatus',
    );

  return { load };
}
