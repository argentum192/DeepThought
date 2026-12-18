import { digest, assertQuestion } from '../../../domain/evidence.js';
export async function acquire(connection, tab, settings, signal) {
  const started = performance.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const item = await captureOnce(connection, tab, settings, signal);
      item.acquireMs = Math.round(performance.now() - started);
      return item;
    } catch (e) {
      if (e.code !== 'LAYOUT_CHANGED' || attempt === 2) throw e;
      signal.throwIfAborted();
    }
  }
}
async function captureOnce(connection, tab, settings, signal) {
  signal.throwIfAborted();
  const start = performance.now(),
    s = await connection.inspect(tab, 'image');
  assertQuestion(s, settings);
  let image = s.image;
  if (!image) {
    const r = s.rect,
      v = s.viewport;
    if (!s.unobscured) throw new Error('答案区被其他控件遮挡或超出屏幕，请调整页面布局');
    if (
      r.x < 0 ||
      r.y < 0 ||
      r.x + r.width > v.width + 1 ||
      r.y + r.height > v.height + 1 ||
      r.width < 20 ||
      r.height < 12
    )
      throw new Error('完整答案区不在可见范围内，请缩小网页或调整布局后重试');
    await connection.currentTab(tab.id);
    signal.throwIfAborted();
    const full = await connection.capture(tab),
      img = new Image();
    img.src = full;
    await img.decode();
    signal.throwIfAborted();
    const after = await connection.inspect(tab);
    await connection.currentTab(tab.id);
    if (
      after.identity !== s.identity ||
      JSON.stringify(after.rect) !== JSON.stringify(s.rect) ||
      JSON.stringify(after.viewport) !== JSON.stringify(s.viewport)
    ) {
      const e = new Error('截图时答卷或布局持续变化，请等待页面稳定后重试');
      e.code = 'LAYOUT_CHANGED';
      throw e;
    }
    const canvas = document.createElement('canvas'),
      sx = img.naturalWidth / v.width,
      sy = img.naturalHeight / v.height;
    const srcX = Math.max(0, Math.min(img.naturalWidth - 1, Math.round(r.x * sx)));
    const srcY = Math.max(0, Math.min(img.naturalHeight - 1, Math.round(r.y * sy)));
    const cropW = Math.max(1, Math.min(img.naturalWidth - srcX, Math.round(r.width * sx)));
    const cropH = Math.max(1, Math.min(img.naturalHeight - srcY, Math.round(r.height * sy)));
    canvas.width = cropW;
    canvas.height = cropH;
    canvas.getContext('2d').drawImage(img, srcX, srcY, cropW, cropH, 0, 0, cropW, cropH);
    image = canvas.toDataURL('image/png');
  }
  signal.throwIfAborted();
  return {
    captureComplete: true,
    snapshot: s,
    image,
    hash: await digest(image),
    source: s.source,
    acquireMs: Math.round(performance.now() - start),
  };
}
