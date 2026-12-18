import { createFloatingWindowManager } from './floating-window.js';
import { pageAction } from '../adapters/sites/zhixue/page-action.js';

const LOCK_PREFIX = 'gradingLock:';
const floatingWindows = createFloatingWindowManager(chrome);

async function releaseStaleLock(tabId) {
  if (!Number.isInteger(tabId)) return;
  const key = LOCK_PREFIX + tabId;
  const owner = (await chrome.storage.session.get(key))[key];
  if (!owner) return;
  await chrome.storage.session.remove(key).catch(() => {});
  for (const action of ['cancelProblem', 'release']) {
    await chrome.scripting
      .executeScript({
        target: { tabId },
        func: pageAction,
        args: [action, { owner }],
      })
      .catch(() => {});
  }
}

// The toolbar click grants activeTab to the source page before the popup takes focus.
chrome.action.onClicked.addListener((tab) => {
  floatingWindows.open(tab).catch(console.error);
});
chrome.windows.onRemoved.addListener((id) => {
  floatingWindows.forget(id, { onRemoved: releaseStaleLock }).catch(console.error);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  floatingWindows.forgetTab(tabId).catch(console.error);
  chrome.storage.session.remove(LOCK_PREFIX + tabId).catch(() => {});
});
// 密钥只允许受信任的扩展页面访问；不持久化到磁盘，不传给网页脚本。
chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
