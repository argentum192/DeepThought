const WINDOWS_KEY = 'gradingFloatingWindows';

// Session storage survives worker suspension. Serialize clicks and close events
// so fast toolbar clicks cannot create duplicate grading windows for one tab.
export function createFloatingWindowManager(api) {
  let pending = Promise.resolve();
  function enqueue(action) {
    const next = pending.then(action);
    pending = next.catch(() => {});
    return next;
  }
  async function read() {
    return (await api.storage.session.get(WINDOWS_KEY))[WINDOWS_KEY] || {};
  }
  return {
    open(tab) {
      return enqueue(async () => {
        if (!Number.isInteger(tab?.id) || !Number.isInteger(tab.windowId)) return;
        const extensionOrigin = api.runtime.getURL('');
        if (typeof tab.url === 'string' && tab.url.startsWith(extensionOrigin)) return;
        const entries = await read();
        const existing = entries[tab.id];
        if (existing) {
          let popup;
          try {
            popup = await api.windows.get(existing.windowId, { populate: true });
          } catch {
            /* A closed window can outlive its session entry. */
          }
          if (popup?.type === 'popup' && popup.tabs?.some((item) => item.id === existing.tabId)) {
            return api.windows.update(popup.id, {
              ...(popup.state === 'minimized' ? { state: 'normal' } : {}),
              focused: true,
            });
          }
        }
        const source = await api.windows.get(tab.windowId);
        const width = Math.max(360, Math.min(480, source.width || 480));
        const height = Math.max(520, Math.min(820, source.height || 820));
        const url = new URL(api.runtime.getURL('src/ui/panel.html'));
        url.searchParams.set('sourceTabId', String(tab.id));
        const popup = await api.windows.create({
          url: url.href,
          type: 'popup',
          focused: true,
          width,
          height,
          left: (source.left || 0) + Math.max(0, (source.width || width) - width - 20),
          top: (source.top || 0) + Math.min(40, Math.max(0, (source.height || height) - height)),
        });
        entries[tab.id] = { windowId: popup.id, tabId: popup.tabs?.[0]?.id ?? null };
        await api.storage.session.set({ [WINDOWS_KEY]: entries });
        return popup;
      });
    },
    forget(windowId, { onRemoved } = {}) {
      return enqueue(async () => {
        const entries = await read();
        const removed = [];
        const remaining = {};
        for (const [sourceTabId, value] of Object.entries(entries)) {
          if (value.windowId === windowId) removed.push([Number(sourceTabId), value]);
          else remaining[sourceTabId] = value;
        }
        if (removed.length) {
          await api.storage.session.set({ [WINDOWS_KEY]: remaining });
          for (const [sourceTabId, entry] of removed) await onRemoved?.(sourceTabId, entry);
        }
      });
    },
    forgetTab(tabId) {
      return enqueue(async () => {
        const entries = await read();
        if (!Object.hasOwn(entries, String(tabId))) return;
        delete entries[tabId];
        await api.storage.session.set({ [WINDOWS_KEY]: entries });
      });
    },
  };
}
