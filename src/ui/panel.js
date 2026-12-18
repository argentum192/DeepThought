import { TASK } from '../app/task.js';
import { createGradingRunner } from '../app/create-runner.js';
import { createZhixueAdapter } from '../adapters/sites/zhixue/adapter.js';
import { createConnection, safeError } from '../adapters/sites/zhixue/connection.js';
import { acquire } from '../adapters/sites/zhixue/evidence.js';
import { createProviderEditor } from './provider-editor.js';
import { createTaskEditor } from './task-editor.js';
import { createCredentialStore } from '../persistence/credentials.js';
import { createSettingsStore, SETTINGS_FIELDS } from '../persistence/settings.js';
import { ReviewNotifier, AutoStopNotifier } from './audio.js';
import { createView } from './view.js';
import { createHumanScoring } from './human-scoring.js';
import { createRecordsView } from './records.js';
import { createSeasonalEffects, createBrandEasterEgg } from './seasonal.js';

const LOCK_PREFIX = 'gradingLock:';
const AUDIO_FIELDS = new Set(['soundEnabled', 'autoStopAlarm']);

export async function initializePanel({ document, chrome, window }) {
  let activeTask = TASK;
  const view = createView(document, activeTask);
  const { $, text } = view;
  const settings = createSettingsStore(chrome.storage.local, () => activeTask);
  const credentials = createCredentialStore(chrome.storage.local, chrome.storage.session);
  const records = createRecordsView({
    document,
    storage: chrome.storage.local,
    getTask: () => activeTask,
  });
  const notifier = new ReviewNotifier(),
    alarm = new AutoStopNotifier();
  const seasonal = createSeasonalEffects({
    document,
    window,
    storage: chrome.storage.local,
  });
  const brandEgg = createBrandEasterEgg({ document });
  const rawTabId = new URLSearchParams(window.location.search).get('sourceTabId');
  const sourceTabId = rawTabId !== null && /^\d+$/.test(rawTabId) ? Number(rawTabId) : null;
  const connection = createConnection(
    chrome,
    (stage, detail) => text('diagnostics', `${stage}：${detail}`),
    { sourceTabId },
  );
  let busy = false;
  let clearArmed = false;
  let clearTimer = null;
  function resetClearConfirm() {
    clearArmed = false;
    if (clearTimer) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
    $('clearRecords').textContent = '清理历史记录';
  }
  const editor = createProviderEditor({
    document,
    chrome,
    credentials,
    getTask: () => activeTask,
    guarded,
    resetEvidence: view.resetEvidence,
    onRoutingChange: ({ decisionIsDecisions }) => view.setDecisionKind(decisionIsDecisions),
  });
  const beginHumanScoring = createHumanScoring(document, activeTask, (...args) =>
    runner.resolveHuman(...args),
  );
  const taskEditor = createTaskEditor({
    document,
    storage: chrome.storage.local,
    builtinTask: TASK,
    guarded,
    resolveReviewModel: editor.resolveReviewModel,
    getCurrentImage: view.getCurrentImage,
    onDraftDirty() {
      view.setDirty(true);
    },
    async onTaskChange(nextTask) {
      activeTask = nextTask;
      view.setTask(nextTask);
      beginHumanScoring.setTask(nextTask);
      view.writeSettings(await settings.load(nextTask));
      view.setDirty(false);
      text('taskRulesStatus', '');
      text('settingsStatus', '');
      view.resetEvidence();
      await records.render();
    },
  });
  const site = createZhixueAdapter({ connection, dynamicPoints: true });
  const runner = createGradingRunner({
    task: activeTask,
    site,
    storage: chrome.storage.local,
    resolveBackend: editor.resolveBackend,
    resolveTask: () => activeTask,
    async onLockChange(tabId, owner) {
      if (!Number.isInteger(tabId)) return;
      const key = LOCK_PREFIX + tabId;
      if (owner) await chrome.storage.session?.set?.({ [key]: owner }).catch(() => {});
      else await chrome.storage.session?.remove?.(key).catch(() => {});
    },
    emit(event) {
      if (event.humanRecordId) beginHumanScoring(event.humanRecordId, runner.settings);
      view.render(event);
      view.lock(busy || runner.running, runner.running);
      const sounded = notifier.transition(event.state, $('soundEnabled').checked);
      if (event.state === 'human') $('soundNotice').hidden = sounded !== false;
      const played = alarm.transition(event, $('autoStopAlarm').checked);
      if (played !== null) {
        $('alarmNotice').hidden = false;
        text(
          'alarmNotice',
          played
            ? 'AUTO 已停止，已发出警报，请查看停止原因。'
            : 'AUTO 已停止，声音未能播放，请检查设备音量并在设置中试听。',
        );
      }
      if (event.record || event.state === 'preview') records.render().catch(reportError);
    },
  });
  function reportError(error, errorField) {
    const message = safeError(error);
    if (errorField) {
      text(errorField, message);
      return;
    }
    view.status(message, true);
  }
  async function guarded(action, exclusive = false, errorField) {
    if (exclusive && (busy || runner.running)) return;
    if (exclusive) {
      busy = true;
      view.lock(true);
    }
    try {
      return await action();
    } catch (error) {
      reportError(error, errorField);
    } finally {
      if (exclusive) {
        busy = false;
        view.lock(runner.running, runner.running);
      }
    }
  }
  function armSound() {
    if ($('soundEnabled').checked) notifier.unlock().catch(() => {});
    if ($('autoStopAlarm').checked) alarm.unlock().catch(() => {});
  }
  async function connect() {
    const tab = await connection.currentTab();
    const snapshot = await connection.inspect(tab);
    text(
      'diagnostics',
      JSON.stringify(
        {
          question: snapshot.question,
          autoKnown: snapshot.autoKnown,
          autoSubmit: snapshot.autoSubmit,
          ready: snapshot.ready,
          ...snapshot.diagnostics,
        },
        null,
        2,
      ),
    );
    const item = await acquire(connection, tab, view.readSettings(), new AbortController().signal);
    view.resetEvidence();
    view.evidence(item);
    view.badge('已连接', 'success');
    view.status(
      `已连接第 ${snapshot.question} 题。${snapshot.autoKnown ? (snapshot.autoSubmit ? '请关闭网页“自动提交”。' : '可试判或开始连续阅卷。') : '无法识别自动提交开关，请检查诊断。'}`,
    );
  }
  function start(options) {
    resetClearConfirm();
    armSound();
    view.navigate('tabWorkspace');
    return guarded(async () => {
      const value = await settings.save(view.readSettings(), activeTask);
      view.writeSettings(value);
      view.setDirty(false);
      await runner.start(value, options);
    }, true);
  }
  function saveSettings(feedbackId) {
    return guarded(
      async () => {
        const value = await settings.save(view.readSettings(), activeTask);
        view.writeSettings(value);
        view.setDirty(false);
        text('taskRulesStatus', '');
        text('settingsStatus', '');
        text(feedbackId, '设置已保存，下次运行生效。');
      },
      true,
      feedbackId,
    );
  }
  function markDirty() {
    view.setDirty(true);
    text('taskRulesStatus', '');
    text('settingsStatus', '');
  }
  function wrapDirty(el, eventName) {
    const prev = el[eventName];
    el[eventName] = (...args) => {
      markDirty();
      return prev?.(...args);
    };
  }
  $('start').onclick = () => start();
  $('previewBoth').onclick = () => start({ preview: true });
  $('compare').onclick = () => start({ preview: true, compare: true });
  $('stop').onclick = () => {
    notifier.stop();
    alarm.stop();
    return guarded(() => runner.stop());
  };
  $('reloadPanel').onclick = () => window.location.reload();
  $('returnToPage').onclick = () => guarded(() => connection.focusSource());
  $('saveSettings').onclick = () => saveSettings('settingsStatus');
  $('saveTaskRules').onclick = () => saveSettings('taskRulesStatus');
  $('saveRawKey').onclick = () =>
    guarded(
      async () => {
        await credentials.saveRaw($('googleApiKeyInput').value);
        $('googleApiKeyInput').value = '';
        view.credential(true);
        await editor.refreshKeyBadge();
        text('keyStatus', '密钥已持久化保存到本机，重启浏览器后依然有效，可返回阅卷台试判。');
      },
      true,
      'keyStatus',
    );
  $('saveKey').onclick = () =>
    guarded(
      async () => {
        const { ignoredKeys } = await credentials.importFile($('envFile').files[0], {
          allowExtra: true,
        });
        $('envFile').value = '';
        view.credential(true);
        await editor.refreshKeyBadge();
        text(
          'keyStatus',
          ignoredKeys.length
            ? `已持久化导入 DECISIONS_API_KEY（已忽略旧字段：${ignoredKeys.join(', ')}）。`
            : '配置已持久化导入，可返回阅卷台试判。',
        );
      },
      true,
      'keyStatus',
    );
  $('clearKey').onclick = () =>
    guarded(
      async () => {
        await credentials.clear();
        $('envFile').value = '';
        $('googleApiKeyInput').value = '';
        view.credential(false);
        await editor.refreshKeyBadge();
        text('apiDiagnostics', '');
      },
      true,
      'keyStatus',
    );
  for (const id of ['reconnect', 'checkConnection']) $(id).onclick = () => guarded(connect, true);
  $('export').onclick = () =>
    guarded(
      async () => {
        await records.export();
        text('recordsStatus', '已导出全部记录 JSON 文件。');
      },
      false,
      'recordsStatus',
    );
  $('exportCsv').onclick = () =>
    guarded(
      async () => {
        await records.exportCsv();
        text('recordsStatus', '已导出当前题目的 CSV 成绩表。');
      },
      false,
      'recordsStatus',
    );
  $('exportXlsx').onclick = () =>
    guarded(
      async () => {
        await records.exportXlsx();
        text('recordsStatus', '已导出当前题目的 Excel (.xlsx) 成绩表。');
      },
      false,
      'recordsStatus',
    );
  $('clearRecords').onclick = () => {
    if (!clearArmed) {
      clearArmed = true;
      $('clearRecords').textContent = '确认清理历史';
      text(
        'recordsStatus',
        '建议先导出备份。5 秒内再次点击将清理已完结和试判记录（保留待核查记录）。',
      );
      clearTimer = setTimeout(resetClearConfirm, 5000);
      return;
    }
    resetClearConfirm();
    return guarded(
      async () => {
        const { removed, kept } = await records.clear();
        text(
          'recordsStatus',
          kept
            ? `已清理 ${removed} 条记录，保留 ${kept} 条待核查记录。`
            : `已清理 ${removed} 条历史记录。`,
        );
      },
      true,
      'recordsStatus',
    );
  };
  for (const [id, audio, message, alarmMode] of [
    ['testSound', notifier, 'soundStatus', false],
    ['testAlarm', alarm, 'alarmStatus', true],
  ]) {
    $(id).onclick = () =>
      guarded(async () =>
        text(
          message,
          (await audio.unlock()) && audio.play(alarmMode)
            ? '已播放，请确认设备音量。'
            : '声音未能启动，请再点击试听。',
        ),
      );
  }
  for (const [id, audio] of [
    ['soundEnabled', notifier],
    ['autoStopAlarm', alarm],
  ])
    $(id).onchange = () => {
      if ($(id).checked) armSound();
      else audio.stop();
      // Audio preferences may change during a run without persisting unsaved grading rules.
      return guarded(async () => {
        const saved = await settings.load(activeTask);
        await settings.save({ ...saved, [id]: $(id).checked }, activeTask);
      });
    };
  $('threshold').oninput = view.rule;
  $('reviewThreshold').oninput = view.rule;
  $('autoTrustHighReview').onchange = view.rule;
  $('requireReviewForNonDecision').onchange = view.rule;
  $('mode').onchange = view.rule;
  for (const id of SETTINGS_FIELDS) {
    if (AUDIO_FIELDS.has(id)) continue;
    const el = $(id);
    const eventName =
      el.type === 'checkbox' ||
      el.type === 'select' ||
      id === 'mode' ||
      id === 'precedentMode' ||
      id === 'defaultImageZoom' ||
      id === 'precedentImageLimit'
        ? 'onchange'
        : 'oninput';
    wrapDirty(el, eventName);
  }
  chrome.tabs.onActivated.addListener((info) => {
    if (
      runner.running &&
      info.windowId === connection.getWindowId() &&
      info.tabId !== runner.tab?.id
    )
      runner.stop('tab-change');
  });
  chrome.tabs.onUpdated.addListener((id, change) => {
    if (runner.running && id === runner.tab?.id && (change.status === 'loading' || change.url))
      runner.stop('navigation');
  });
  chrome.tabs.onRemoved.addListener((id) => {
    if (id !== connection.getTabId()) return;
    if (runner.running) runner.stop('connection');
    else view.status('绑定的阅卷页已关闭，请在阅卷页重新打开浮窗。', true);
  });
  chrome.tabs.onDetached.addListener((id) => {
    if (runner.running && id === connection.getTabId()) runner.stop('tab-change');
  });
  window.addEventListener('pagehide', () => {
    resetClearConfirm();
    seasonal.destroy();
    brandEgg.destroy();
    notifier.stop();
    alarm.stop();
    runner.stop();
  });
  view.lock(true);
  await guarded(async () => {
    const manifest = chrome.runtime.getManifest();
    const versionText = manifest.version_name || `V${manifest.version}`;
    text('version', versionText);
    text('footerVersion', versionText);
    await seasonal.init();
    try {
      activeTask = await taskEditor.load();
    } catch (error) {
      reportError(error, 'taskStatus');
    }
    view.setTask(activeTask);
    beginHumanScoring.setTask(activeTask);
    view.writeSettings(await settings.load(activeTask));
    view.setDirty(false);
    view.credential(Boolean(await credentials.read()));
    let ready = false;
    try {
      ready = await editor.load();
    } catch (error) {
      reportError(error, 'providerStatus');
    }
    if (!ready) view.navigate('tabSettings');
    try {
      await records.render();
    } catch (error) {
      reportError(error, 'recordsStatus');
    }
    await connect();
  }, true);
  return { runner, view, seasonal, brandEgg };
}

if (globalThis.chrome?.storage) await initializePanel({ document, chrome, window });
