import test from 'node:test';
import assert from 'node:assert/strict';
import { createFloatingWindowManager } from '../src/extension/floating-window.js';
import { createConnection } from '../src/adapters/sites/zhixue/connection.js';
import { readFileSync } from 'node:fs';

function windowHarness() {
  const data = {},
    created = [],
    updates = [];
  const windows = new Map([
    [10, { id: 10, type: 'normal', left: 100, top: 50, width: 1200, height: 900 }],
  ]);
  const api = {
    storage: {
      session: {
        get: async () => structuredClone(data),
        set: async (value) => Object.assign(data, structuredClone(value)),
      },
    },
    runtime: { getURL: (path) => `chrome-extension://test/${path}` },
    windows: {
      get: async (id) => {
        if (!windows.has(id)) throw new Error('No window');
        return structuredClone(windows.get(id));
      },
      create: async (options) => {
        created.push(options);
        const id = 100 + created.length;
        const win = { id, type: 'popup', state: 'normal', tabs: [{ id: id + 1000 }] };
        windows.set(id, win);
        return win;
      },
      update: async (id, options) => {
        updates.push({ id, ...options });
        Object.assign(windows.get(id), options);
        return windows.get(id);
      },
    },
  };
  return { api, data, created, updates, windows };
}

test('toolbar opens a source-bound popup and serializes repeat clicks', async () => {
  const h = windowHarness();
  const manager = createFloatingWindowManager(h.api);
  await Promise.all([manager.open({ id: 7, windowId: 10 }), manager.open({ id: 7, windowId: 10 })]);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].type, 'popup');
  assert.equal(h.created[0].width, 480);
  assert.equal(new URL(h.created[0].url).searchParams.get('sourceTabId'), '7');
  assert.deepEqual(h.updates, [{ id: 101, focused: true }]);
});

test('worker restart reuses its session popup and restores a minimized window', async () => {
  const h = windowHarness();
  await createFloatingWindowManager(h.api).open({ id: 7, windowId: 10 });
  h.windows.get(101).state = 'minimized';
  await createFloatingWindowManager(h.api).open({ id: 7, windowId: 10 });
  assert.equal(h.created.length, 1);
  assert.deepEqual(h.updates.at(-1), { id: 101, state: 'normal', focused: true });
});

test('stale windows reopen and closing one popup leaves other bindings intact', async () => {
  const h = windowHarness();
  const manager = createFloatingWindowManager(h.api);
  await manager.open({ id: 7, windowId: 10 });
  h.windows.delete(101);
  await manager.open({ id: 7, windowId: 10 });
  await manager.open({ id: 8, windowId: 10 });
  assert.equal(h.created.length, 3);
  await manager.forget(102);
  assert.deepEqual(Object.keys(h.data.gradingFloatingWindows), ['8']);
});

function connectionHarness() {
  const tab = { id: 7, windowId: 10, active: true, url: 'https://www.zhixue.com/webmarking/' };
  const inspected = [],
    captured = [],
    focused = [];
  const api = {
    tabs: {
      get: async (id) => {
        assert.equal(id, 7);
        return { ...tab };
      },
      captureVisibleTab: async (id) => {
        captured.push(id);
        return 'image';
      },
      update: async (id, value) => focused.push({ tabId: id, ...value }),
    },
    windows: {
      getCurrent: () => {
        throw new Error('must not inspect the popup window');
      },
      update: async (id, value) => focused.push({ windowId: id, ...value }),
    },
    scripting: {
      executeScript: async ({ target }) => {
        inspected.push(target.tabId);
        return [{ result: { question: '18(4)' } }];
      },
    },
  };
  return {
    tab,
    api,
    inspected,
    captured,
    focused,
    connection: createConnection(api, () => {}, { sourceTabId: 7 }),
  };
}

test('popup connection and capture always target the originating tab and browser window', async () => {
  const h = connectionHarness();
  const tab = await h.connection.currentTab();
  await h.connection.capture(tab);
  assert.deepEqual(h.inspected, [7]);
  assert.deepEqual(h.captured, [10]);
  assert.equal(h.connection.getWindowId(), 10);
  assert.equal(h.connection.getTabId(), 7);
  await h.connection.focusSource();
  assert.deepEqual(h.focused, [
    { tabId: 7, active: true },
    { windowId: 10, focused: true },
  ]);
});

test('inactive, moved, closed and unbound source pages cannot be graded', async () => {
  const h = connectionHarness();
  await h.connection.currentTab();
  h.tab.active = false;
  await assert.rejects(h.connection.currentTab(7), /标签已切换/);
  h.tab.active = true;
  h.tab.windowId = 20;
  await assert.rejects(h.connection.currentTab(7), /移到其他窗口/);
  await h.connection.currentTab();
  assert.equal(h.connection.getWindowId(), 20);
  h.api.tabs.get = async () => {
    throw new Error('closed');
  };
  await assert.rejects(h.connection.currentTab(), /已关闭/);
  await assert.rejects(createConnection(h.api).currentTab(), /点击扩展图标/);
});

test('manifest has no side panel entry or permission', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.side_panel, undefined);
  assert(!manifest.permissions.includes('sidePanel'));
  assert.equal(manifest.action.default_popup, undefined);
});
