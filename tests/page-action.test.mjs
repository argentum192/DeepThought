import test from 'node:test';
import assert from 'node:assert/strict';
import { pageAction } from '../src/adapters/sites/zhixue/page-action.js';
import { acquire } from '../src/adapters/sites/zhixue/evidence.js';

function withDom(overrides, fn) {
  const saved = new Map();
  const keys = [
    'location',
    'document',
    'getComputedStyle',
    'innerWidth',
    'innerHeight',
    'HTMLInputElement',
    'Event',
    'Image',
    '__chemGraderAutomation',
  ];
  for (const key of keys) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, overrides);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete globalThis[key];
      }
    });
}

test('pageAction falls back to capture on rotated transform, uses clientWidth/clientHeight, detects rgb(/0), and handles expired waitNext', async () => {
  let transformValue = 'rotate(180deg)';
  let overlayBg = 'rgb(0 0 0 / 0)';
  const field = {
    id: 'txt_marking_1',
    value: '',
    disabled: false,
    readOnly: false,
    closest: () => ({ innerText: '18（4）化学反应' }),
    getBoundingClientRect: () => ({ x: 10, y: 10, right: 90, bottom: 30, width: 80, height: 20 }),
  };
  const img = {
    tagName: 'IMG',
    id: 'topicImg0',
    complete: true,
    naturalWidth: 400,
    naturalHeight: 200,
    width: 400,
    height: 200,
    currentSrc: 'https://img.zhixue.com/a.png',
    parentElement: null,
    children: [],
    matches: (sel) => sel === 'img,canvas',
    contains: (other) => other === img,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({
      x: 10,
      y: 40,
      right: 410,
      bottom: 240,
      width: 400,
      height: 200,
    }),
  };
  const overlay = { id: 'divBlock', contains: () => false };
  const autoLink = { classList: { contains: (c) => c === 'choice_select' } };
  const submitBtn = {
    disabled: false,
    getBoundingClientRect: () => ({ width: 50, height: 24 }),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toDataURL: () => 'data:image/png;base64,YQ==',
  };
  const doc = {
    documentElement: { clientWidth: 1000, clientHeight: 700 },
    body: {},
    querySelector(sel) {
      if (sel === '#topicImg0') return img;
      if (sel === '#bnt_save') return submitBtn;
      if (sel === '#CalcPlattitle .auto-submit')
        return { parentElement: { querySelector: () => autoLink } };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'input[id^="txt_marking_"]') return [field];
      return [];
    },
    elementFromPoint: () => overlay,
    createElement: (tag) => (tag === 'canvas' ? canvas : {}),
  };

  await withDom(
    {
      location: { protocol: 'https:', hostname: 'www.zhixue.com', pathname: '/webmarking/index' },
      document: doc,
      innerWidth: 1020,
      innerHeight: 700,
      getComputedStyle: (el) => ({
        visibility: 'visible',
        display: 'block',
        opacity: el === overlay ? '1' : '1',
        backgroundColor: el === overlay ? overlayBg : 'transparent',
        backgroundImage: 'none',
        objectFit: 'contain',
        clipPath: 'none',
        transform: el === img ? transformValue : 'none',
      }),
    },
    async () => {
      const rotated = await pageAction('image');
      assert.equal(rotated.image, null);
      assert.equal(rotated.source, '截图');
      assert.equal(rotated.unobscured, true);
      assert.deepEqual(rotated.viewport, { width: 1000, height: 700 });

      transformValue = 'matrix(1, 0, 0, 1, 12, 0)';
      const translated = await pageAction('image');
      assert.equal(translated.source, '原图');
      assert.equal(translated.image, 'data:image/png;base64,YQ==');

      globalThis.__chemGraderAutomation.owner = 'me';
      globalThis.__chemGraderAutomation.until = Date.now() - 100;
      const expired = await pageAction('waitNext', { owner: 'me', identity: 'x' });
      assert.equal(expired.error, '已暂停');
    },
  );
});

test('pageAction prepareProblem cleans up dialog and store.problem when option is missing', async () => {
  let cancelled = false;
  const dialogRoot = {
    textContent: '该试题交由管理员或科组长处理',
    querySelectorAll: () => [
      {
        textContent: '确定',
        disabled: false,
        getBoundingClientRect: () => ({ width: 40, height: 20 }),
      },
      {
        textContent: '取消',
        disabled: false,
        getBoundingClientRect: () => ({ width: 40, height: 20 }),
        click: () => {
          cancelled = true;
        },
      },
    ],
  };
  const select = {
    disabled: false,
    parentElement: dialogRoot,
    options: [{ textContent: '其他原因', value: '1', disabled: false }],
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
  };
  dialogRoot.parentElement = null;
  let dialogOpen = false;
  const field = {
    id: 'txt_marking_1',
    value: '',
    disabled: false,
    readOnly: false,
    closest: () => ({ innerText: '18（4）' }),
    getBoundingClientRect: () => ({ x: 0, y: 0, right: 80, bottom: 20, width: 80, height: 20 }),
  };
  const img = {
    tagName: 'IMG',
    complete: true,
    naturalWidth: 100,
    naturalHeight: 100,
    currentSrc: 'https://img.zhixue.com/a.png',
    children: [],
    contains: () => true,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ x: 0, y: 0, right: 100, bottom: 100, width: 100, height: 100 }),
  };
  const doc = {
    documentElement: { clientWidth: 1000, clientHeight: 700 },
    body: {},
    querySelector(sel) {
      if (sel === '#topicImg0') return img;
      if (sel === '#bnt_save')
        return { disabled: false, getBoundingClientRect: () => ({ width: 40, height: 20 }) };
      if (sel === '#CalcPlattitle .auto-submit')
        return {
          parentElement: {
            querySelector: () => ({ classList: { contains: (c) => c === 'choice_select' } }),
          },
        };
      if (sel === '#exceptionType') return dialogOpen ? select : null;
      if (sel === '#calcExceptionBtn')
        return {
          disabled: false,
          getBoundingClientRect: () => ({ width: 60, height: 24 }),
          click: () => {
            dialogOpen = true;
          },
        };
      return null;
    },
    querySelectorAll: (sel) => (sel === 'input[id^="txt_marking_"]' ? [field] : []),
    elementFromPoint: () => img,
  };

  await withDom(
    {
      location: { protocol: 'https:', hostname: 'www.zhixue.com', pathname: '/webmarking/index' },
      document: doc,
      innerWidth: 1000,
      innerHeight: 700,
      getComputedStyle: () => ({
        visibility: 'visible',
        display: 'block',
        opacity: '1',
        backgroundColor: 'transparent',
        backgroundImage: 'none',
      }),
    },
    async () => {
      await pageAction('claim', { owner: 'owner-1' });
      const snap = await pageAction('inspect');
      const res = await pageAction('prepareProblem', {
        owner: 'owner-1',
        identity: snap.identity,
        fieldId: snap.fieldId,
        question: snap.question,
        reason: '图像不完整',
        confidence: 0.99,
      });
      assert.match(res.error, /无法唯一识别/);
      assert.equal(cancelled, true);
      assert.equal(globalThis.__chemGraderAutomation.problem, null);
    },
  );
});

test('evidence acquire checks abort signal after image decode', async () => {
  const controller = new AbortController();
  const snap = {
    question: '18(4)',
    ready: true,
    identity: 'id-1',
    unobscured: true,
    image: null,
    rect: { x: 0, y: 0, width: 100, height: 100 },
    viewport: { width: 1000, height: 700 },
    source: '截图',
  };
  await withDom(
    {
      Image: class {
        decode() {
          controller.abort();
          return Promise.resolve();
        }
      },
    },
    async () => {
      await assert.rejects(
        acquire(
          {
            currentTab: async () => ({ id: 1 }),
            inspect: async () => snap,
            capture: async () => 'data:image/png;base64,YQ==',
          },
          { id: 1 },
          { question: '18(4)' },
          controller.signal,
        ),
        { name: 'AbortError' },
      );
    },
  );
});
