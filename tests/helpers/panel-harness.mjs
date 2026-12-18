import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const DEFAULT_HTML_URL = new URL('../../src/ui/panel.html', import.meta.url);

function parseAttributes(rawAttrs) {
  const attrs = {};
  const attrRegex = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
  for (const match of rawAttrs.matchAll(attrRegex)) {
    attrs[match[1]] = match[2] ?? '';
  }
  return attrs;
}

export function createPanelElement(tagName = 'DIV') {
  const classes = new Set();
  const node = {
    tagName: tagName.toUpperCase(),
    value: '',
    type: '',
    checked: false,
    disabled: false,
    textContent: '',
    hidden: false,
    attributes: {},
    children: [],
    _descendants: [],
    style: {},
    files: [],
    parentElement: { scrollTo() {} },
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    },
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
    },
    removeAttribute(k) {
      delete this.attributes[k];
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    querySelectorAll(selector) {
      if (selector === 'button, input, select, textarea') {
        return this._descendants.filter((el) =>
          ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName),
        );
      }
      if (selector === '[data-lock="run"]') {
        return this._descendants.filter((el) => el.attributes['data-lock'] === 'run');
      }
      return [];
    },
    getContext() {
      if (this.tagName !== 'CANVAS') return null;
      return {
        setTransform() {},
        clearRect() {},
        beginPath() {},
        arc() {},
        fill() {},
      };
    },
    scrollIntoView() {},
    focus() {},
  };
  return node;
}

function parsePanelHtml(html) {
  const elements = new Map();
  const allNodes = [];
  const fieldsetStack = [];
  const tagRegex = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>/gs;

  for (const match of html.matchAll(tagRegex)) {
    const [, closing, rawTag, rawAttrs] = match;
    const tag = rawTag.toLowerCase();
    if (closing) {
      if (tag === 'fieldset' && fieldsetStack.length) fieldsetStack.pop();
      continue;
    }
    const selfClosing = rawAttrs.trimEnd().endsWith('/') || VOID_TAGS.has(tag);
    const attrs = parseAttributes(rawAttrs);
    const node = createPanelElement(tag);
    node.attributes = attrs;
    node.type = attrs.type || '';
    if (attrs.hidden !== undefined) node.hidden = true;
    if (attrs.disabled !== undefined) node.disabled = true;
    if (attrs.checked !== undefined) node.checked = true;
    if (attrs.id) elements.set(attrs.id, node);
    for (const fs of fieldsetStack) fs._descendants.push(node);
    allNodes.push(node);
    if (tag === 'fieldset' && !selfClosing) fieldsetStack.push(node);
  }
  return { elements, allNodes };
}

export function createPanelHarness(data = {}, options = {}) {
  const html = readFileSync(options.htmlUrl || DEFAULT_HTML_URL, 'utf8');
  const { elements, allNodes } = parsePanelHtml(html);
  const writes = [];
  const local = {
    get: async () => structuredClone(data),
    set: async (value) => {
      writes.push(structuredClone(value));
      Object.assign(data, structuredClone(value));
    },
    remove: async (key) => {
      delete data[key];
    },
  };
  const sessionData = {
    geminiCredential: options.geminiCredential ?? 'google-key',
  };
  const session = {
    get: async () => ({ ...sessionData }),
    set: async (value) => Object.assign(sessionData, value),
    remove: async (key) => delete sessionData[key],
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const documentElement = createPanelElement('html');

  const document = {
    hidden: Boolean(options.docHidden),
    documentElement,
    getElementById(id) {
      assert(elements.has(id), `missing ${id}`);
      return elements.get(id);
    },
    createElement(tag) {
      return createPanelElement(tag);
    },
    querySelectorAll(selector) {
      if (selector === 'fieldset[data-lock-group="run"]') {
        return allNodes.filter(
          (n) => n.tagName === 'FIELDSET' && n.attributes['data-lock-group'] === 'run',
        );
      }
      if (selector === '[data-lock="run"]') {
        return allNodes.filter((n) => n.attributes['data-lock'] === 'run');
      }
      if (selector === 'button, input, select, textarea') {
        return allNodes.filter((n) =>
          ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(n.tagName),
        );
      }
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of docListeners.get(type) || []) fn({ type });
    },
  };

  const defaultVersion = options.version || '1.0.0';
  const chrome = {
    storage: { local, session },
    runtime: {
      getManifest: () => ({
        version: defaultVersion,
        version_name: options.versionName || `V${defaultVersion}`,
      }),
    },
    windows: { update: async () => {} },
    permissions: { request: async () => true, contains: async () => true },
    tabs: {
      get: async () => {
        throw new Error('No tab');
      },
      update: async () => {},
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      onDetached: { addListener() {} },
    },
  };

  let nextFrameId = 1;
  const activeFrames = new Map();
  const window = {
    innerWidth: 480,
    innerHeight: 820,
    devicePixelRatio: 1,
    location: { search: '?sourceTabId=7' },
    matchMedia: (query) => ({
      media: query,
      matches: Boolean(options.reducedMotion && query.includes('prefers-reduced-motion')),
    }),
    requestAnimationFrame: (fn) => {
      const id = nextFrameId++;
      activeFrames.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => {
      activeFrames.delete(id);
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of winListeners.get(type) || []) fn({ type });
    },
  };

  return {
    html,
    document,
    chrome,
    window,
    data,
    writes,
    sessionData,
    elements,
    allNodes,
    activeFrames,
    docListeners,
    winListeners,
  };
}
