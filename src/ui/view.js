import { SETTINGS_FIELDS, validateSettings } from '../persistence/settings.js';
import { createEvidenceView, stageIds } from './evidence-view.js';

export const percent = (value) => (Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—');
export const score = (value) => (Number.isFinite(value) ? `${value} 分` : '无法确定');

const states = {
  connecting: '连接中',
  capturing: '读取中',
  decision: '快判中',
  reviewing: '复核中',
  carbon: '终审中',
  result: '已判分',
  human: '待复核',
  verifying: '核验中',
  waiting: '换卷中',
  submitted: '已提交',
  reported: '已上报',
  preview: '试判完成',
  paused: '已暂停',
  stopping: '暂停中',
  error: '已停止',
  complete: '已完成',
};

const stateTones = {
  connecting: 'live',
  capturing: 'live',
  decision: 'live',
  reviewing: 'live',
  carbon: 'live',
  verifying: 'live',
  waiting: 'live',
  result: 'success',
  submitted: 'success',
  preview: 'success',
  complete: 'success',
  human: 'warn',
  paused: 'warn',
  stopping: 'warn',
  reported: 'warn',
  error: 'error',
};

const pages = {
  tabWorkspace: 'workspace',
  tabTasks: 'tasksPage',
  tabHistory: 'historyPage',
  tabSettings: 'settingsPage',
};

export function createView(document, task) {
  let activeTask = task;
  let decisionIsDecisions = true;
  const $ = (id) => document.getElementById(id);
  const text = (id, value) => {
    $(id).textContent = value;
  };
  const evidenceView = createEvidenceView({
    document,
    $,
    text,
    getTask: () => activeTask,
    formatScore: score,
    formatPercent: percent,
  });

  function badge(label, tone = 'idle') {
    text('stateBadge', label);
    $('stateBadge').setAttribute('data-tone', tone);
  }

  function setTask(nextTask) {
    activeTask = nextTask;
    if (nextTask.id === 'chemistry-18-4') {
      const sub = document.createElement('span');
      sub.textContent = '（4）';
      $('taskNumber').replaceChildren('18', sub);
      text('taskTitle', '氯气与氢氧化钠反应');
      text('taskMetaTag', '化学 · 3 分制');
      text('taskPointsDesc', '化学方程式 · 配平 · 双线桥');
      text('emptyDesc', '打开智学网 18（4）阅卷页\n关闭网页“自动提交”后，点击检查连接');
      return;
    }
    const maxPts = Math.max(...nextTask.grades.map((grade) => grade.points));
    text('taskNumber', nextTask.question);
    text('taskTitle', nextTask.title || '自定义阅卷任务');
    text('taskMetaTag', `满分 ${maxPts} 分 · 步长 ${nextTask.scoreStep || 1}`);
    text(
      'taskPointsDesc',
      nextTask.scoringPoints?.length
        ? nextTask.scoringPoints.map((point) => point.label).join(' · ')
        : '按总分档判分',
    );
    text('emptyDesc', `打开智学网 ${nextTask.question} 阅卷页\n关闭网页“自动提交”后，点击检查连接`);
  }
  setTask(task);

  function navigate(tab) {
    for (const [button, page] of Object.entries(pages)) {
      $(page).hidden = button !== tab;
      if (button === tab) $(button).setAttribute('aria-current', 'page');
      else $(button).removeAttribute('aria-current');
    }
  }
  for (const tab of Object.keys(pages)) $(tab).onclick = () => navigate(tab);
  $('jumpToTasks').onclick = () => navigate('tabTasks');

  function readSettings() {
    const values = Object.fromEntries(
      SETTINGS_FIELDS.map((id) => [id, $(id).type === 'checkbox' ? $(id).checked : $(id).value]),
    );
    for (const key of [
      'threshold',
      'reviewThreshold',
      'limit',
      'defaultImageZoom',
      'precedentImageLimit',
    ])
      values[key] = values[key] === '' ? NaN : Number(values[key]);
    return validateSettings(values, activeTask);
  }

  function updatePrecedentOptions() {
    $('precedentImageOptions').hidden = $('precedentMode').value !== 'review';
  }

  function setDecisionKind(isDecisions) {
    decisionIsDecisions = Boolean(isDecisions);
    rule();
  }

  function rule() {
    const currentMode = $('mode').value;
    $('autoTrustRow').hidden = currentMode !== 'AUTO';
    let reviewRoute = '分歧交由人工确认。';
    if (currentMode === 'FAST') {
      reviewRoute = '无法判断直接交由人工（不调用复核与终审）。';
    } else if (currentMode === 'AUTO') {
      if ($('autoTrustHighReview').checked) {
        const minBar = Math.round(Math.max(Number($('reviewThreshold').value) || 0, 0.9) * 100);
        reviewRoute = `分歧且复审把握 ≥ ${minBar}% 时跳过终审直提，否则交由终审模型确认。`;
      } else {
        reviewRoute = '分歧交由终审模型确认。';
      }
    } else if ($('precedentMode').value === 'review') {
      reviewRoute = '分歧先核对本轮判例，仍不确定交由人工。';
    }
    $('controlsCard').setAttribute('data-mode', currentMode);
    const fastPassDesc =
      !decisionIsDecisions && currentMode !== 'FAST' && $('requireReviewForNonDecision').checked
        ? '非决策快判（强制独立复核）'
        : `${decisionIsDecisions ? '快判' : '快判自评'} ≥ ${percent(Number($('threshold').value))} 直通`;
    text('routingRule', `${fastPassDesc}，${reviewRoute}`);
  }

  function writeSettings(settings) {
    for (const id of [...SETTINGS_FIELDS, 'question']) {
      if ($(id).type === 'checkbox') $(id).checked = settings[id];
      else $(id).value = settings[id];
    }
    evidenceView.syncSettings(settings);
    updatePrecedentOptions();
    rule();
  }

  $('precedentMode').onchange = () => {
    updatePrecedentOptions();
    rule();
  };

  function status(message, error = false, errorBadge = '需处理') {
    text('status', message);
    $('status').classList.toggle('error', error);
    if (error) badge(errorBadge, 'error');
  }

  function lock(busy, running = false) {
    const groups = document.querySelectorAll?.('fieldset[data-lock-group="run"]') || [];
    for (const group of groups) {
      group.disabled = busy;
      const controls = group.querySelectorAll?.('button, input, select, textarea') || [];
      for (const control of controls) {
        if (control.getAttribute?.('data-keep-enabled') === 'true') continue;
        control.disabled = busy;
      }
    }
    const singles = document.querySelectorAll?.('[data-lock="run"]') || [];
    for (const control of singles) control.disabled = busy;
    $('stop').disabled = !running;
    $('controlsCard').setAttribute('data-running', String(running));
  }

  function setDirty(dirty) {
    $('saveTaskRules').classList.toggle('is-dirty', dirty);
    $('saveSettings').classList.toggle('is-dirty', dirty);
  }

  function render(event) {
    const { state, message, stats, idle } = event;
    if (states[state]) badge(states[state], stateTones[state] || 'idle');
    if (message) status(message, state === 'error', states[state] || '需处理');
    if (state === 'connecting') {
      $('alarmNotice').hidden = true;
      $('precedentCount').hidden = true;
      navigate('tabWorkspace');
    }
    if (state === 'capturing') {
      $('humanPanel').hidden = true;
    }
    if (event.precedentCount) {
      $('precedentCount').hidden = false;
      text('precedentCount', `本轮已记 ${event.precedentCount} 条判例`);
    }
    evidenceView.renderEvent(event);
    if (state === 'human') {
      navigate('tabWorkspace');
      $('humanPanel').hidden = false;
      $('humanPanel').scrollIntoView({ block: 'nearest' });
    }
    if (state === 'verifying' || state === 'stopping' || idle) $('humanPanel').hidden = true;
    if (stats) {
      for (const [id, key] of Object.entries({
        submitted: 'submitted',
        reviewed: 'reviewed',
        humanCount: 'human',
        carbonCount: 'carbon',
        reportedCount: 'reported',
      }))
        text(id, stats[key]);
      text(
        'speed',
        stats.submitted
          ? `平均 ${(stats.totalMs / stats.submitted / 1000).toFixed(2)} 秒 / 份（含人工等待）`
          : '开始后显示本轮处理耗时',
      );
    }
  }

  function credential(ready) {
    text(
      'keyStatus',
      ready
        ? 'Google 密钥已持久化保存，可在各阶段选用。'
        : '请粘贴密钥或导入 .env 后启用 Google 模型。',
    );
  }

  return {
    $,
    text,
    badge,
    setTask,
    getCurrentImage: evidenceView.getCurrentImage,
    navigate,
    readSettings,
    writeSettings,
    setDecisionKind,
    rule,
    status,
    lock,
    setDirty,
    evidence: evidenceView.evidence,
    resetEvidence: evidenceView.resetEvidence,
    setStage: evidenceView.setStage,
    stageIds,
    render,
    credential,
  };
}
