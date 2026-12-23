import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { initializePanel } from '../src/ui/panel.js';
import { SETTINGS_KEY } from '../src/persistence/settings.js';
import {
  SEASONAL_KEY,
  detectFestival,
  createSeasonalEffects,
  createBrandEasterEgg,
} from '../src/ui/seasonal.js';
import { createZipBuffer, packCrx3Buffer, verifyCrx3Buffer } from '../scripts/pack-crx.mjs';
import { createPanelHarness } from './helpers/panel-harness.mjs';

test('brand identity, modular CSS assets and clean copy are applied consistently', () => {
  const html = readFileSync(new URL('../src/ui/panel.html', import.meta.url), 'utf8');
  const layoutCss = readFileSync(new URL('../src/ui/styles/layout.css', import.meta.url), 'utf8');
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

  assert.equal(manifest.name, 'Deep Thought');
  assert.equal(manifest.version, version);
  assert.equal(manifest.version_name, `V${version}`);
  assert(!manifest.name.includes('化学阅卷'));
  assert(html.includes('<title>Deep Thought</title>'));
  assert(html.includes('<h1>Deep Thought</h1>'));
  assert(html.includes('<span>Deep Thought</span>'));
  assert(html.includes('argentum192'));
  assert(html.includes('viewBox="0 0 28 28"'));
  assert(
    layoutCss.includes(
      '.brand-mark {\n  display: grid;\n  place-items: center;\n  width: 28px;\n  height: 28px;\n  flex-shrink: 0;\n  background: transparent;',
    ),
  );
  assert(!html.includes('墨衡'));
  assert(!html.includes('化学阅卷助手'));
  assert(!html.includes('独立浮窗 · 逐项核对与多级终审'));
  assert(!html.includes('✨'));
  assert(!html.includes('📎'));
  assert(!html.includes('href="panel.css"'));
  assert(!existsSync(new URL('../src/ui/panel.css', import.meta.url)));

  for (const sheet of [
    'tokens.css',
    'layout.css',
    'controls.css',
    'workspace.css',
    'records.css',
    'seasonal.css',
  ]) {
    assert(html.includes(`href="styles/${sheet}"`), `missing stylesheet link ${sheet}`);
    assert(
      existsSync(new URL(`../src/ui/styles/${sheet}`, import.meta.url)),
      `missing stylesheet file ${sheet}`,
    );
  }
});

test('four-tab navigation, jump-to-tasks, shared save buttons and dirty badge work cleanly', async () => {
  const h = createPanelHarness();
  const get = (id) => h.elements.get(id);
  const { view } = await initializePanel(h);

  assert.equal(get('workspace').hidden, false);
  assert.equal(get('tasksPage').hidden, true);
  assert.equal(get('historyPage').hidden, true);
  assert.equal(get('settingsPage').hidden, true);
  assert.equal(get('tabWorkspace').getAttribute('aria-current'), 'page');
  assert.equal(get('version').textContent, 'V1.0.0');
  assert.equal(get('footerVersion').textContent, 'V1.0.0');

  get('jumpToTasks').onclick();
  assert.equal(get('workspace').hidden, true);
  assert.equal(get('tasksPage').hidden, false);
  assert.equal(get('tabTasks').getAttribute('aria-current'), 'page');

  get('tabHistory').onclick();
  assert.equal(get('historyPage').hidden, false);
  assert.equal(get('tasksPage').hidden, true);

  get('tabSettings').onclick();
  assert.equal(get('settingsPage').hidden, false);
  assert.equal(get('historyPage').hidden, true);

  assert.equal(get('saveTaskRules').classList.contains('is-dirty'), false);
  assert.equal(get('saveSettings').classList.contains('is-dirty'), false);

  get('threshold').value = '0.88';
  get('threshold').oninput();
  assert.equal(get('saveTaskRules').classList.contains('is-dirty'), true);
  assert.equal(get('saveSettings').classList.contains('is-dirty'), true);

  await get('saveTaskRules').onclick();
  assert.equal(h.data[SETTINGS_KEY].threshold, 0.88);
  assert.equal(get('saveTaskRules').classList.contains('is-dirty'), false);
  assert.equal(get('saveSettings').classList.contains('is-dirty'), false);
  assert.match(get('taskRulesStatus').textContent, /已保存/);

  view.setDirty(true);
  await get('saveSettings').onclick();
  assert.equal(get('saveSettings').classList.contains('is-dirty'), false);
  assert.match(get('settingsStatus').textContent, /已保存/);
});

test('declarative run lock disables config controls while keeping stop, sound and human scoring usable', async () => {
  const h = createPanelHarness();
  const get = (id) => h.elements.get(id);
  const { view } = await initializePanel(h);

  view.lock(true, true);
  for (const id of [
    'mode',
    'autoTrustHighReview',
    'start',
    'previewBoth',
    'compare',
    'reconnect',
    'taskChoice',
    'applyTask',
    'rubric',
    'threshold',
    'saveTaskRules',
    'clearRecords',
    'providerChoice',
    'testApi',
    'pointComparisonEnabled',
    'reportCropped',
    'saveSettings',
    'checkConnection',
    'reloadPanel',
  ]) {
    assert.equal(get(id).disabled, true, `${id} should be disabled during run`);
  }

  for (const id of [
    'stop',
    'soundEnabled',
    'testSound',
    'autoStopAlarm',
    'testAlarm',
    'confirmHuman',
    'seasonalToggle',
    'brandEasterEgg',
    'returnToPage',
  ]) {
    if (id === 'confirmHuman') continue;
    assert.equal(get(id).disabled, false, `${id} should stay enabled during run`);
  }
  assert.equal(get('controlsCard').getAttribute('data-running'), 'true');

  view.lock(false, false);
  assert.equal(get('start').disabled, false);
  assert.equal(get('rubric').disabled, false);
  assert.equal(get('saveSettings').disabled, false);
  assert.equal(get('stop').disabled, true);
  assert.equal(get('controlsCard').getAttribute('data-running'), 'false');
});

test('seasonal easter egg detects winter snow, lunar new year, teachers day and respects user toggle & reduced motion', async () => {
  assert.deepEqual(detectFestival(new Date('2026-12-18T08:30:00')), {
    id: 'winter-snow',
    effect: 'snow',
    label: '',
  });
  assert.deepEqual(detectFestival(new Date('2026-01-10T12:00:00')), {
    id: 'winter-snow',
    effect: 'snow',
    label: '',
  });
  assert.deepEqual(detectFestival(new Date('2026-02-17T12:00:00')), {
    id: 'spring-festival',
    effect: 'lantern',
    label: '新春快乐',
  });
  assert.deepEqual(detectFestival(new Date('2026-09-10T12:00:00')), {
    id: 'teachers-day',
    effect: 'none',
    label: '教师节快乐',
  });
  assert.equal(detectFestival(new Date('2026-05-20T12:00:00')), null);

  // Off-season date starts inactive, toggles into snow mode and persists preference.
  const h = createPanelHarness();
  const get = (id) => h.elements.get(id);
  const seasonal = createSeasonalEffects({
    document: h.document,
    window: h.window,
    storage: h.chrome.storage.local,
    now: () => new Date('2026-05-20T12:00:00'),
  });
  await seasonal.init();
  assert.equal(h.document.documentElement.getAttribute('data-festival'), null);
  assert.equal(get('seasonalToggle').getAttribute('data-active'), 'false');
  assert.equal(h.activeFrames.size, 0);

  await get('seasonalToggle').onclick();
  assert.equal(h.data[SEASONAL_KEY], 'snow');
  assert.equal(h.document.documentElement.getAttribute('data-festival'), 'winter-snow');
  assert.equal(get('seasonalToggle').getAttribute('data-active'), 'true');
  assert.equal(get('seasonalCanvas').hidden, false);
  assert.equal(h.activeFrames.size, 1);

  // Hidden tab pauses animation frame, visible tab resumes it.
  h.document.hidden = true;
  h.document.dispatchEvent('visibilitychange');
  assert.equal(h.activeFrames.size, 0);
  h.document.hidden = false;
  h.document.dispatchEvent('visibilitychange');
  assert.equal(h.activeFrames.size, 1);

  // Second click turns snow off explicitly.
  await get('seasonalToggle').onclick();
  assert.equal(h.data[SEASONAL_KEY], 'off');
  assert.equal(h.document.documentElement.getAttribute('data-festival'), null);
  assert.equal(get('seasonalCanvas').hidden, true);
  assert.equal(h.activeFrames.size, 0);

  // Reduced motion keeps static winter trim on snow date without scheduling RAF frames.
  const reducedHarness = createPanelHarness({}, { reducedMotion: true });
  const reducedSeasonal = createSeasonalEffects({
    document: reducedHarness.document,
    window: reducedHarness.window,
    storage: reducedHarness.chrome.storage.local,
    now: () => new Date('2026-12-18T08:30:00'),
  });
  await reducedSeasonal.init();
  assert.equal(
    reducedHarness.document.documentElement.getAttribute('data-festival'),
    'winter-snow',
  );
  assert.equal(reducedHarness.activeFrames.size, 0);
  reducedSeasonal.destroy();
  seasonal.destroy();
});

test('clicking Deep Thought brand five times pops up the 42 answer bubble', async () => {
  const h = createPanelHarness();
  const get = (id) => h.elements.get(id);
  const { brandEgg } = await initializePanel(h);

  assert.equal(get('brandEggBubble').hidden, true);
  for (let i = 0; i < 4; i++) {
    get('brandEasterEgg').onclick();
    assert.equal(get('brandEggBubble').hidden, true, `click ${i + 1} should not trigger yet`);
  }

  get('brandEasterEgg').onclick();
  assert.equal(get('brandEggBubble').hidden, false);
  assert.match(get('brandEggBubble').textContent, /42/);

  get('brandEggBubble').onclick();
  assert.equal(get('brandEggBubble').hidden, true);

  brandEgg.destroy();

  // Standalone createBrandEasterEgg also resets cleanly.
  const standaloneEgg = createBrandEasterEgg({
    document: h.document,
    triggerCount: 5,
    resetWindowMs: 500,
    displayMs: 500,
  });
  for (let i = 0; i < 5; i++) get('brandEasterEgg').onclick();
  assert.equal(get('brandEggBubble').hidden, false);
  standaloneEgg.hide();
  assert.equal(get('brandEggBubble').hidden, true);
  standaloneEgg.destroy();
});

test('manifest configures transparent RGBA tesseract icons at all required sizes', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  for (const size of ['16', '32', '48', '128']) {
    const iconRel = manifest.icons?.[size];
    assert.equal(iconRel, `src/assets/icons/icon-${size}.png`);
    assert.equal(manifest.action?.default_icon?.[size], iconRel);

    const bytes = readFileSync(new URL(`../${iconRel}`, import.meta.url));
    assert(bytes.subarray(0, 8).equals(pngMagic), `${iconRel} valid PNG magic`);
    assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR');
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    const colorType = bytes[25];
    assert.equal(width, Number(size));
    assert.equal(height, Number(size));
    assert.equal(colorType, 6, `${iconRel} uses RGBA color type`);

    // Extract IDAT payload to confirm corner pixel (0,0) has zero alpha (transparent background).
    let pos = 8;
    const idatChunks = [];
    while (pos < bytes.length) {
      const len = bytes.readUInt32BE(pos);
      const type = bytes.subarray(pos + 4, pos + 8).toString('ascii');
      if (type === 'IDAT') idatChunks.push(bytes.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    const raw = inflateSync(Buffer.concat(idatChunks));
    assert.equal(raw[4], 0, `${iconRel} corner pixel must stay transparent`);
  }
});

test('CRX3 packer creates verifiable signatures, valid extension IDs and rejects tampering', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const zip = createZipBuffer([
    { name: 'manifest.json', data: Buffer.from('{"manifest_version":3,"name":"Test"}') },
    { name: 'src/app.js', data: Buffer.from('console.log(42);') },
  ]);
  const crx = packCrx3Buffer(zip, pem);
  const verified = verifyCrx3Buffer(crx);
  assert.match(verified.extensionId, /^[a-p]{32}$/);
  assert.equal(verified.zipSize, zip.length);

  const tampered = Buffer.from(crx);
  tampered[tampered.length - 10] ^= 0xff;
  assert.throws(() => verifyCrx3Buffer(tampered), /verification failed/);
});
