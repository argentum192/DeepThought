import { MAX_PRECEDENT_NOTE } from '../domain/precedents.js';

export function createHumanScoring(document, task, confirm) {
  const $ = (id) => document.getElementById(id);
  const mark = $('markPrecedent'),
    note = $('precedentNote'),
    submit = $('confirmHuman');
  let selected = null,
    recordId = null,
    choices = [];

  function update() {
    for (const { points, button } of choices)
      button.setAttribute('aria-pressed', String(points === selected));
    $('humanActions').hidden = selected === null;
    $('precedentFields').hidden = !mark.checked;
    submit.textContent = mark.checked
      ? `保存判例并提交 ${selected} 分`
      : `提交 ${selected} 分并继续`;
    submit.disabled = selected === null || (mark.checked && !note.value.trim());
  }

  function setTask(nextTask) {
    const container = $('humanScores');
    container.replaceChildren();
    selected = null;
    if (nextTask.grades.length <= 12) {
      choices = nextTask.grades.map(({ points }) => {
        const button = document.createElement('button');
        button.textContent = points + ' 分';
        button.onclick = () => {
          selected = points;
          update();
        };
        container.append(button);
        return { points, button };
      });
    } else {
      choices = [];
      const select = document.createElement('select');
      select.className = 'human-score-select';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '请选择分值…';
      select.append(placeholder);
      for (const { points } of nextTask.grades) {
        const opt = document.createElement('option');
        opt.value = String(points);
        opt.textContent = `${points} 分`;
        select.append(opt);
      }
      select.onchange = () => {
        selected = select.value === '' ? null : Number(select.value);
        update();
      };
      container.append(select);
    }
    update();
  }

  setTask(task);
  mark.onchange = () => {
    update();
    if (mark.checked) note.focus();
  };
  note.maxLength = MAX_PRECEDENT_NOTE;
  note.oninput = update;
  submit.onclick = () => {
    if (submit.disabled || recordId === null) return;
    if (confirm(selected, mark.checked ? note.value : null, recordId)) {
      recordId = null;
      submit.disabled = true;
    }
  };
  function begin(id, settings) {
    recordId = id;
    selected = null;
    mark.disabled = settings.precedentMode === 'off';
    $('markPrecedentLabel').hidden = mark.disabled;
    $('humanHint').textContent = mark.disabled
      ? '核对原图后选分。'
      : '核对原图后选分，典型写法可记为本题判例。';
    $('precedentShareHint').textContent =
      settings.precedentMode === 'record'
        ? '教师定分和说明会保存在运行记录中，仅供查阅。'
        : settings.precedentImageLimit > 0
          ? '本轮终审可参考教师定分、说明以及选中的判例原图。'
          : '本轮终审仅接收这条判例的教师定分和说明。';
    mark.checked = false;
    note.value = '';
    update();
  }
  begin.setTask = setTask;
  return begin;
}
