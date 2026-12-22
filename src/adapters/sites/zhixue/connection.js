import { pageAction } from './page-action.js';

export function safeError(error) {
  return String(error?.message || error || '未知错误')
    .replace(/https?:\/\/[^\s"']+/g, (value) => {
      try {
        const u = new URL(value);
        return u.origin + u.pathname;
      } catch {
        return '[网址]';
      }
    })
    .replace(
      /(?:AIza[\w-]+|AQ\.[\w.-]+|sk-or-v1-[\w-]+|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[^\s]+)|(?<=x-goog-api-key[=:]\s*)[^\s]+/gi,
      '[已隐藏密钥]',
    );
}

export function isSupportedZhixueUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'zhixue.com' || url.hostname.endsWith('.zhixue.com')) &&
      (url.pathname.startsWith('/webmarking/') ||
        url.pathname === '/htm-container-web' ||
        url.pathname.startsWith('/htm-container-web/'))
    );
  } catch {
    return false;
  }
}

export function createConnection(api, report = () => {}, { sourceTabId } = {}) {
  let windowId;
  let lastCapture = 0;
  async function sourceTab() {
    if (!Number.isSafeInteger(sourceTabId) || sourceTabId < 0)
      throw new Error('请从智学网阅卷页点击扩展图标打开浮窗。');
    try {
      return await api.tabs.get(sourceTabId);
    } catch {
      throw new Error('绑定的阅卷页已关闭，请在阅卷页重新打开浮窗。');
    }
  }
  async function currentTab(expected) {
    const tab = await sourceTab();
    if (!tab.active || (expected != null && expected !== tab.id))
      throw new Error('阅卷标签已切换，请点击“返回阅卷页”后重试。');
    if (expected != null && windowId != null && tab.windowId !== windowId)
      throw new Error('阅卷标签已移到其他窗口，请重新检查连接。');
    windowId = tab.windowId;
    if (tab.url && !isSupportedZhixueUrl(tab.url))
      throw new Error('当前标签页不是智学网阅卷页，请切回“个人阅卷”。');
    // 成功查询 URL 不能证明脚本有权执行；始终实际验证页面。
    if (expected == null) await inspect(tab, 'context');
    return tab;
  }
  async function inspect(tab, action = 'inspect', payload = {}) {
    let data;
    try {
      data = await api.scripting.executeScript({
        target: { tabId: tab.id },
        func: pageAction,
        args: [action, payload],
      });
    } catch (error) {
      const detail = safeError(error);
      report('读取网页', detail);
      if (
        /cannot access|missing host permission|permission to access|not allowed to access/i.test(
          detail,
        )
      )
        throw new Error(
          'Chrome 拒绝了网页读取请求。请检查扩展详情中的智学网访问权限；原始错误见下方“连接诊断”。',
        );
      throw new Error(`读取网页失败：${detail}`);
    }
    const value = data?.[0]?.result;
    if (!value || value.error) {
      const detail = value?.error || '脚本没有返回页面信息';
      report('识别阅卷页', detail);
      throw new Error(detail);
    }
    return value;
  }
  async function capture(tab) {
    const wait = Math.max(0, 550 - (Date.now() - lastCapture));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastCapture = Date.now();
    try {
      return await api.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    } catch (error) {
      const detail = safeError(error);
      report('截取图像', detail);
      if (/activeTab|all_urls|permission/i.test(detail))
        throw new Error(
          '网页已连接，但 Chrome 尚未授予本标签页的截图权限。请返回阅卷页点击扩展图标，再检查连接。',
        );
      throw new Error(`截图失败：${detail}`);
    }
  }
  async function focusSource() {
    const tab = await sourceTab();
    await api.tabs.update(tab.id, { active: true });
    await api.windows.update(tab.windowId, { focused: true });
  }
  return {
    currentTab,
    inspect,
    capture,
    focusSource,
    getWindowId: () => windowId,
    getTabId: () => sourceTabId,
  };
}
