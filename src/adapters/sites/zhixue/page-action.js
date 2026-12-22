// Runs in Chrome's isolated world. No site APIs, cookies, or application internals.
export async function pageAction(action, payload = {}) {
  const fail = (error) => ({ error });
  const isZhixueOrigin = (loc) =>
    Boolean(
      loc &&
        loc.protocol === 'https:' &&
        (loc.hostname === 'zhixue.com' || String(loc.hostname).endsWith('.zhixue.com')),
    );
  const isMarkingLocation = (loc) =>
    isZhixueOrigin(loc) &&
    typeof loc.pathname === 'string' &&
    loc.pathname.startsWith('/webmarking/');
  const styleOf = (el, fallbackWin = globalThis) => {
    const view = el?.ownerDocument?.defaultView || fallbackWin;
    if (view && typeof view.getComputedStyle === 'function') return view.getComputedStyle(el);
    return getComputedStyle(el);
  };
  const visibleIn = (el, fallbackWin = globalThis) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    const s = styleOf(el, fallbackWin);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const isFrameHiddenByOpacity = (style) =>
    style && style.opacity !== '' && style.opacity != null && Number(style.opacity) <= 0;
  const isIdentityOrTranslation = (tf) =>
    !tf ||
    tf === 'none' ||
    /^matrix\(\s*1(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*1(?:\.0+)?\s*,/.test(tf);
  const isTransparent = (style) =>
    Number(style.opacity) <= 0.05 ||
    style.backgroundColor === 'transparent' ||
    /rgba\(\s*\d+[\s,]+\d+[\s,]+\d+[\s,]+0(?:\.0+)?\s*\)|rgb\(\s*\d+\s+\d+\s+\d+\s*\/\s*0(?:\.0+)?%?\s*\)/i.test(
      style.backgroundColor,
    );
  const findVisibleControl = (doc, win, selectors) => {
    let fallback = null;
    for (const sel of selectors) {
      const first = doc?.querySelector?.(sel) || null;
      if (first) {
        if (visibleIn(first, win)) return first;
        if (!fallback) fallback = first;
      }
      const list = doc?.querySelectorAll?.(sel);
      if (list) {
        for (const el of list) {
          if (!fallback) fallback = el;
          if (visibleIn(el, win)) return el;
        }
      }
    }
    return fallback;
  };
  const resolveTarget = () => {
    if (!isZhixueOrigin(location)) return null;
    if (isMarkingLocation(location))
      return { win: globalThis, doc: document, loc: location, frames: [] };
    const candidates = [];
    const scan = (hostDoc, hostWin, chain, depth) => {
      if (!hostDoc || depth > 4) return;
      const frameEls = hostDoc.querySelectorAll ? [...hostDoc.querySelectorAll('iframe')] : [];
      for (const frame of frameEls) {
        if (!visibleIn(frame, hostWin) || isFrameHiddenByOpacity(styleOf(frame, hostWin))) continue;
        let frameWin, frameDoc, frameLoc;
        try {
          frameWin = frame.contentWindow;
          frameDoc = frame.contentDocument || frameWin?.document;
          frameLoc = frameWin?.location;
          if (!frameWin || !frameDoc || !frameLoc) continue;
          void frameLoc.href;
        } catch {
          continue;
        }
        const nextChain = [...chain, { el: frame, hostDoc, hostWin }];
        if (isMarkingLocation(frameLoc)) {
          candidates.push({ win: frameWin, doc: frameDoc, loc: frameLoc, frames: nextChain });
        } else if (isZhixueOrigin(frameLoc)) {
          scan(frameDoc, frameWin, nextChain, depth + 1);
        }
      }
    };
    scan(document, globalThis, [], 1);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const active = candidates.filter(({ doc, win }) => {
      const topic = doc.querySelector?.('#topicImg0');
      if (!visibleIn(topic, win)) return false;
      const fields = doc.querySelectorAll
        ? [...doc.querySelectorAll('input[id^="txt_marking_"]')].filter((el) => visibleIn(el, win))
        : [];
      return fields.length === 1;
    });
    if (active.length === 1) return active[0];
    if (active.length > 1) return { ambiguous: true };
    const fullscreen = candidates.filter(({ frames }) =>
      frames.some((f) => f.el?.classList?.contains('zx-subapp-fullscreen-frame')),
    );
    if (fullscreen.length === 1) return fullscreen[0];
    return { ambiguous: true };
  };
  if (!isZhixueOrigin(location)) return fail('请切回智学网个人阅卷页');
  const store = (globalThis.__chemGraderAutomation ||= {
    owner: null,
    until: 0,
    committed: new Set(),
  });
  function problemDialog(target) {
    if (!target || target.ambiguous) return null;
    const { doc, win } = target;
    const select = findVisibleControl(doc, win, ['#exceptionType']);
    if (!select || !visibleIn(select, win)) return null;
    for (let root = select.parentElement; root && root !== doc.body; root = root.parentElement) {
      if (!root.textContent.includes('该试题交由管理员或科组长处理')) continue;
      const buttons = [...root.querySelectorAll('button,a,input[type=button]')].filter((el) =>
        visibleIn(el, win),
      );
      const matches = (text) =>
        buttons.filter((b) => (b.textContent || b.value || '').trim() === text);
      const confirms = matches('确定'),
        cancels = matches('取消');
      if (confirms.length === 1 && cancels.length === 1)
        return { root, select, confirm: confirms[0], cancel: cancels[0] };
    }
    return null;
  }
  if (action === 'release') {
    if (store.owner === payload.owner) {
      store.owner = null;
      store.until = 0;
    }
    return { ok: true };
  }
  if (action === 'cancelProblem') {
    if (store.problem?.owner === payload.owner) {
      const cur = resolveTarget();
      if (cur && !cur.ambiguous) problemDialog(cur)?.cancel.click();
      store.problem = null;
    }
    return { ok: true };
  }
  const entryTarget = resolveTarget();
  if (entryTarget?.ambiguous) return fail('检测到多个可见智学网阅卷页面，无法唯一确定操作目标');
  if (!entryTarget) return fail('请切回智学网个人阅卷页');
  if (action === 'context') return { isMarking: true, embedded: entryTarget.frames.length > 0 };
  if (action === 'claim') {
    if (store.owner && store.owner !== payload.owner && store.until > Date.now())
      return fail('另一阅卷窗口正在处理此标签页，请先暂停它');
    store.owner = payload.owner;
    store.until = Date.now() + 90000;
    return { ok: true };
  }
  const hash = async (text) =>
    Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
      (x) => x.toString(16).padStart(2, '0'),
    ).join('');
  function autoState({ doc, win }) {
    // Zhixue uses an anchor with mutually exclusive classes, not a checkbox.
    const calcTitle = doc.querySelector('#CalcPlattitle');
    const custom = doc
      .querySelector('#CalcPlattitle .auto-submit')
      ?.parentElement?.querySelector('a');
    let customResult = null;
    if (custom?.classList?.contains('choice_selected')) customResult = { known: true, on: true };
    else if (custom?.classList?.contains('choice_select'))
      customResult = { known: true, on: false };
    const calcTitleVisible =
      !calcTitle || typeof calcTitle.getBoundingClientRect !== 'function'
        ? true
        : visibleIn(calcTitle, win);
    if (customResult && calcTitleVisible) return customResult;

    const switches = [
      ...(doc.querySelectorAll('input[type=checkbox],[role=checkbox],[role=switch]') || []),
    ];
    const orderedSwitches = [
      ...switches.filter((e) => visibleIn(e, win)),
      ...switches.filter((e) => !visibleIn(e, win)),
    ];
    for (const e of orderedSwitches) {
      const text = `${e.getAttribute?.('aria-label') || ''} ${e.labels ? [...e.labels].map((l) => l.textContent).join(' ') : ''} ${e.parentElement?.textContent || ''}`;
      if (/自动提交/.test(text) && text.length < 150) {
        const ariaChecked = e.getAttribute?.('aria-checked');
        return { known: true, on: e.checked === true || ariaChecked === 'true' };
      }
    }
    const labels = [...(doc.querySelectorAll('label,span,div,a') || [])].filter(
      (e) => e.children.length < 3 && e.textContent.trim() === '自动提交',
    );
    const orderedLabels = [
      ...labels.filter((e) => visibleIn(e, win)),
      ...labels.filter((e) => !visibleIn(e, win)),
    ];
    for (const label of orderedLabels) {
      const el = label.closest?.('.el-checkbox,.ant-checkbox-wrapper,.layui-form-checkbox');
      if (el)
        return {
          known: true,
          on:
            el.classList.contains('is-checked') ||
            !!el.querySelector('.ant-checkbox-checked') ||
            el.classList.contains('layui-form-checked'),
        };
    }
    if (customResult) return customResult;
    return {
      known: false,
      on: null,
      markup: labels
        .slice(0, 2)
        .map((e) => e.parentElement?.outerHTML?.slice(0, 2000) || '')
        .join('\n'),
    };
  }
  async function read() {
    const target = resolveTarget();
    if (!target) throw new Error('请切回智学网个人阅卷页');
    if (target.ambiguous) throw new Error('检测到多个可见智学网阅卷页面，无法唯一确定操作目标');
    const { win, doc, loc, frames } = target;
    const fields = [...doc.querySelectorAll('input[id^="txt_marking_"]')].filter((el) =>
      visibleIn(el, win),
    );
    if (fields.length !== 1) throw new Error('需要且仅支持一个可见分数框');
    const field = fields[0],
      el = doc.querySelector('#topicImg0');
    if (!el || !visibleIn(el, win)) throw new Error('未找到可见答案区 #topicImg0；任务可能已结束');
    const label =
      field.closest?.('li')?.innerText ||
      field.parentElement?.innerText ||
      field.getAttribute?.('disptitle') ||
      '';
    const rawQuestion =
      label.match(/\d+\s*[（(]\s*\d+\s*[)）]/)?.[0] ||
      label.match(/\d+\s*[-—]\s*\d+/)?.[0] ||
      label.match(/(?:^|[\s第])(\d{1,3})\s*题/)?.[1] ||
      label.match(/^\s*([A-Za-z]?\d{1,3})(?=[、.．:\s]|$)/)?.[1] ||
      '';
    const question = rawQuestion.replaceAll('（', '(').replaceAll('）', ')').replace(/\s/g, '');
    const media = [el, ...el.querySelectorAll('img,canvas')];
    const sig = [];
    let ready = true;
    for (const m of media) {
      const s = styleOf(m, win);
      let pixels = '';
      if (m.tagName === 'CANVAS') {
        try {
          pixels = m.toDataURL('image/png');
        } catch {
          pixels = 'tainted';
        }
      }
      if (m.tagName === 'IMG' && (!m.complete || !m.naturalWidth)) ready = false;
      sig.push({
        tag: m.tagName,
        src: m.currentSrc || '',
        bg: s.backgroundImage,
        w: m.naturalWidth || m.width,
        h: m.naturalHeight || m.height,
        pixels,
      });
    }
    const identity = await hash(
      JSON.stringify({
        url: loc.href,
        field: field.id,
        question,
        sig,
        text: media.length === 1 ? el.textContent : '',
      }),
    );
    const r = el.getBoundingClientRect();
    const lx = r.x ?? r.left ?? 0;
    const ly = r.y ?? r.top ?? 0;
    const lw = r.width;
    const lh = r.height;
    const lRight = r.right ?? lx + lw;
    const lBottom = r.bottom ?? ly + lh;
    const auto = autoState(target);
    const submit = findVisibleControl(doc, win, ['#bnt_save']);
    const localPoints = [
      [lx + 2, ly + 2],
      [lRight - 2, ly + 2],
      [lx + 2, lBottom - 2],
      [lRight - 2, lBottom - 2],
      [lx + lw / 2, ly + lh / 2],
    ];
    const innerUnobscured = localPoints.every(([x, y]) => {
      const top = doc.elementFromPoint(x, y);
      if (!top) return false;
      const style = styleOf(top, win);
      return (
        top === el ||
        el.contains(top) ||
        top.contains(el) ||
        (top.id === 'divBlock' && isTransparent(style))
      );
    });
    let accX = 0;
    let accY = 0;
    let outerUnobscured = true;
    let inFrameBounds = true;
    let frameTransformed = false;
    let topOccluders = null;
    if (frames.length > 0) {
      const innerW = doc.documentElement?.clientWidth || win.innerWidth;
      const innerH = doc.documentElement?.clientHeight || win.innerHeight;
      if (lx < 0 || ly < 0 || lx + lw > innerW + 1 || ly + lh > innerH + 1) inFrameBounds = false;
      let curRect = { x: lx, y: ly, width: lw, height: lh };
      for (let i = frames.length - 1; i >= 0; i--) {
        const { el: frameEl, hostDoc, hostWin } = frames[i];
        const fr = frameEl.getBoundingClientRect();
        const fs = styleOf(frameEl, hostWin);
        if (!isIdentityOrTranslation(fs.transform)) frameTransformed = true;
        const fx = fr.x ?? fr.left ?? 0;
        const fy = fr.y ?? fr.top ?? 0;
        const fRight = fr.right ?? fx + fr.width;
        const fBottom = fr.bottom ?? fy + fr.height;
        const padL = (parseFloat(fs.borderLeftWidth) || 0) + (parseFloat(fs.paddingLeft) || 0);
        const padT = (parseFloat(fs.borderTopWidth) || 0) + (parseFloat(fs.paddingTop) || 0);
        const padR = (parseFloat(fs.borderRightWidth) || 0) + (parseFloat(fs.paddingRight) || 0);
        const padB = (parseFloat(fs.borderBottomWidth) || 0) + (parseFloat(fs.paddingBottom) || 0);
        const offX = fx + padL;
        const offY = fy + padT;
        curRect = {
          x: curRect.x + offX,
          y: curRect.y + offY,
          width: curRect.width,
          height: curRect.height,
        };
        accX += offX;
        accY += offY;
        if (
          curRect.x < fx + padL - 0.5 ||
          curRect.y < fy + padT - 0.5 ||
          curRect.x + curRect.width > fRight - padR + 1 ||
          curRect.y + curRect.height > fBottom - padB + 1
        )
          inFrameBounds = false;
        const hits = localPoints.map(([px, py]) => hostDoc.elementFromPoint(px + accX, py + accY));
        if (!hits.every((t) => t === frameEl)) outerUnobscured = false;
        if (i === 0) {
          topOccluders = hits.map((t) =>
            t
              ? { tag: t.tagName, id: t.id, classes: String(t.className || '').slice(0, 100) }
              : null,
          );
        }
      }
    }
    const topRect = { x: lx + accX, y: ly + accY, width: lw, height: lh };
    const unobscured =
      innerUnobscured &&
      (frames.length === 0 || (outerUnobscured && inFrameBounds && !frameTransformed));
    return {
      identity,
      fieldId: field.id,
      question,
      value: field.value,
      ready,
      autoSubmit: auto.on,
      autoKnown: auto.known,
      editable: !field.disabled && !field.readOnly,
      canSubmit: !!submit && visibleIn(submit, win) && !submit.disabled,
      unobscured,
      rect: topRect,
      viewport: {
        width: document.documentElement?.clientWidth || innerWidth,
        height: document.documentElement?.clientHeight || innerHeight,
      },
      diagnostics: {
        ...(frames.length > 0 && {
          embedded: true,
          frameUrl: `${loc.origin}${loc.pathname}`,
          inFrameBounds,
          frameTransformed,
          topOccluders,
        }),
        autoMarkup: auto.markup || '',
        rect: topRect,
        occluders: localPoints.map(([x, y]) => {
          const t = doc.elementFromPoint(x, y);
          return t
            ? { tag: t.tagName, id: t.id, classes: String(t.className).slice(0, 100) }
            : null;
        }),
        media: media.map((m) => ({
          tag: m.tagName,
          id: m.id,
          width: m.width,
          height: m.height,
          naturalWidth: m.naturalWidth,
          naturalHeight: m.naturalHeight,
          bg: styleOf(m, win).backgroundImage !== 'none',
          children: m.children.length,
        })),
      },
    };
  }
  async function raster(target) {
    const resolved = target && !target.ambiguous ? target : resolveTarget();
    if (!resolved || resolved.ambiguous) return null;
    const { win, doc } = resolved;
    const root = doc.querySelector('#topicImg0');
    if (!root) return null;
    const media = root.matches?.('img,canvas')
      ? [root]
      : [...root.querySelectorAll('img,canvas')].filter((el) => visibleIn(el, win));
    if (media.length !== 1) return null;
    const m = media[0];
    // Zhixue's single IMG is already the question crop; preserve its complete intrinsic raster
    // even when the browser has scaled it or its drag layer extends a few CSS pixels.
    // Fall back to viewport capture whenever CSS transform (e.g. teacher rotation) alters orientation.
    for (let node = m; node && node !== root.parentElement; node = node.parentElement) {
      if (!isIdentityOrTranslation(styleOf(node, win).transform)) return null;
    }
    const style = styleOf(m, win);
    if (style.objectFit === 'cover' || style.clipPath !== 'none') return null;
    const w = m.naturalWidth || m.width,
      h = m.naturalHeight || m.height;
    if (!w || !h || w * h > 16000000) return null;
    const c = doc.createElement('canvas');
    c.width = w;
    c.height = h;
    try {
      c.getContext('2d').drawImage(m, 0, 0);
      return c.toDataURL('image/png');
    } catch {}
    // A normally loaded cross-origin IMG taints canvas even if its CDN supports CORS.
    // Probe the already displayed asset with anonymous CORS, once per origin on failure.
    if (m.tagName !== 'IMG') return null;
    let url;
    try {
      url = new URL(m.currentSrc);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:') return null;
    const blocked = (store.corsBlocked ||= new Set());
    if (blocked.has(url.origin)) return null;
    const ImageCtor = win.Image || Image;
    const clean = new ImageCtor();
    clean.crossOrigin = 'anonymous';
    clean.src = m.currentSrc;
    let timer;
    try {
      await Promise.race([
        clean.decode(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('CORS image timeout')), 1200);
        }),
      ]);
      const out = doc.createElement('canvas');
      out.width = clean.naturalWidth;
      out.height = clean.naturalHeight;
      if (!out.width || !out.height || out.width * out.height > 16000000) return null;
      out.getContext('2d').drawImage(clean, 0, 0);
      return out.toDataURL('image/png');
    } catch {
      blocked.add(url.origin);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    if (action === 'waitNext') {
      const deadline = Date.now() + 12000;
      let key = '',
        stable = 0;
      while (Date.now() < deadline) {
        if (store.owner !== payload.owner || store.until < Date.now()) return fail('已暂停');
        let s;
        try {
          s = await read();
        } catch {}
        if (s && s.identity !== payload.identity && s.ready && s.value === '' && s.canSubmit) {
          if (key === s.identity && Date.now() - stable >= 250) return s;
          if (key !== s.identity) {
            key = s.identity;
            stable = Date.now();
          }
        } else {
          key = '';
          stable = 0;
        }
        await new Promise((resolve) => {
          let timer;
          const cur = resolveTarget();
          const curDoc = cur && !cur.ambiguous ? cur.doc : document;
          const curWin = cur && !cur.ambiguous ? cur.win : globalThis;
          const Observer = curWin?.MutationObserver || globalThis.MutationObserver;
          const observeTarget =
            curDoc?.querySelector?.('#divBlock') || curDoc?.body || document.body;
          let observer = null;
          if (Observer && observeTarget) {
            try {
              observer = new Observer(() => {
                observer?.disconnect();
                clearTimeout(timer);
                resolve();
              });
              observer.observe(observeTarget, {
                subtree: true,
                childList: true,
                attributes: true,
              });
            } catch {
              observer = null;
            }
          }
          timer = setTimeout(() => {
            observer?.disconnect();
            resolve();
          }, 180);
        });
      }
      return fail('提交后未能确认新答卷，已停止。请检查网页或阅卷记录，勿直接重复提交。');
    }
    const s = await read();
    if (action === 'inspect') return s;
    if (action === 'image') {
      const image = await raster(resolveTarget());
      const after = await read();
      if (s.identity !== after.identity) return fail('读取时答卷发生变化');
      return { ...s, image, source: image ? '原图' : '截图' };
    }
    if (!['commit', 'prepareProblem', 'confirmProblem'].includes(action)) return fail('未知操作');
    if (store.owner !== payload.owner || store.until < Date.now())
      return fail('当前运行已暂停或被其他阅卷窗口接管');
    if (
      s.identity !== payload.identity ||
      s.fieldId !== payload.fieldId ||
      s.question !== payload.question
    )
      return fail('题目或答卷已经变化，拒绝提交旧结果');
    if (!s.autoKnown) return fail('无法识别网页自动提交开关，请检查连接诊断');
    if (s.autoSubmit) return fail('请关闭智学网页面的“自动提交”；扩展会自行提交');
    if (!s.ready || !s.canSubmit || !s.editable) return fail('页面尚未准备好提交');
    if (s.value !== '') return fail('分数框已有内容，已停止以保留人工修改');
    if (store.committed.has(s.identity)) return fail('本答卷已经发起过提交，拒绝重复操作');
    if (action === 'prepareProblem' || action === 'confirmProblem') {
      if (
        payload.reason !== '图像不完整' ||
        !Number.isFinite(payload.confidence) ||
        payload.confidence < 0.98 ||
        payload.confidence > 1
      )
        return fail('问题卷上报必须由Carbon以至少98%把握确认裁缺');
      const cleanupProblem = () => {
        if (store.problem?.owner === payload.owner) {
          const cur = resolveTarget();
          if (cur && !cur.ambiguous) problemDialog(cur)?.cancel.click();
          store.problem = null;
        }
      };
      if (action === 'prepareProblem') {
        const target = resolveTarget();
        if (!target || target.ambiguous) return fail('请切回智学网个人阅卷页');
        if (problemDialog(target) || store.problem) return fail('已有问题卷弹窗，请先人工处理');
        const button = findVisibleControl(target.doc, target.win, [
          '#calcExceptionBtn',
          '#rateExceptionBtn',
        ]);
        if (!button || !visibleIn(button, target.win) || button.disabled)
          return fail('问题卷按钮不可用');
        store.problem = { owner: payload.owner, identity: s.identity };
        button.click();
        const deadline = Date.now() + 2500;
        while (
          !problemDialog(resolveTarget()) &&
          Date.now() < deadline &&
          store.owner === payload.owner
        )
          await new Promise((resolve) => setTimeout(resolve, 100));
        if (store.owner !== payload.owner) {
          cleanupProblem();
          return fail('已暂停，未上报');
        }
      } else if (store.problem?.owner !== payload.owner || store.problem.identity !== s.identity)
        return fail('问题卷确认上下文不匹配');
      const activeTarget = resolveTarget();
      const dialog = problemDialog(activeTarget);
      if (!dialog || dialog.select.disabled || dialog.confirm.disabled) {
        cleanupProblem();
        return fail('无法确认问题卷弹窗结构，未上报');
      }
      const options = [...dialog.select.options].filter(
        (o) => o.textContent.trim() === '图像不完整' && !o.disabled,
      );
      if (options.length !== 1) {
        cleanupProblem();
        return fail('无法唯一识别“图像不完整”原因，未上报');
      }
      if (action === 'prepareProblem') {
        const EventCtor = activeTarget.win.Event || Event;
        dialog.select.value = options[0].value;
        dialog.select.dispatchEvent(new EventCtor('change', { bubbles: true }));
        return { ok: true, prepared: true };
      }
      if (dialog.select.value !== options[0].value) return fail('问题卷原因已改变，未上报');
      const latest = await read();
      if (
        store.owner !== payload.owner ||
        store.until < Date.now() ||
        latest.identity !== s.identity ||
        latest.value !== '' ||
        latest.autoSubmit ||
        !latest.autoKnown
      )
        return fail('确认上报前答卷状态变化，未上报');
      if (!dialog.confirm.isConnected || !visibleIn(dialog.confirm, activeTarget.win))
        return fail('问题卷弹窗已改变，未上报');
      store.committed.add(s.identity);
      store.problem = null;
      dialog.confirm.click();
      return { ok: true, reported: true };
    }
    const allowed =
      Array.isArray(payload.allowedPoints) && payload.allowedPoints.length
        ? payload.allowedPoints
        : [0, 1, 2, 3];
    if (typeof payload.score !== 'number' || !allowed.includes(payload.score))
      return fail('分数不合法');
    const commitTarget = resolveTarget();
    if (!commitTarget || commitTarget.ambiguous) return fail('请切回智学网个人阅卷页');
    const { win, doc } = commitTarget;
    const visibleFields = [...doc.querySelectorAll('input[id^="txt_marking_"]')].filter((el) =>
      visibleIn(el, win),
    );
    const field =
      visibleFields.find((el) => el.id === s.fieldId) || doc.getElementById?.(s.fieldId);
    if (!field) return fail('未找到目标分数框');
    const InputCtor = win.HTMLInputElement || HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(InputCtor.prototype, 'value')?.set;
    if (setter) setter.call(field, String(payload.score));
    else field.value = String(payload.score);
    const EventCtor = win.Event || Event;
    field.dispatchEvent(new EventCtor('input', { bubbles: true }));
    field.dispatchEvent(new EventCtor('change', { bubbles: true }));
    const latest = await read();
    const submitBtn = findVisibleControl(doc, win, ['#bnt_save']);
    if (
      store.owner !== payload.owner ||
      latest.identity !== s.identity ||
      latest.value !== String(payload.score) ||
      latest.autoSubmit ||
      !latest.autoKnown ||
      !latest.canSubmit ||
      !submitBtn ||
      !visibleIn(submitBtn, win) ||
      submitBtn.disabled
    )
      return fail('填分后的状态改变，分数框可能已填入数值但未点击提交，请检查网页');
    store.committed.add(s.identity);
    submitBtn.click();
    return { ok: true, clicked: true };
  } catch (e) {
    return fail(e.message);
  }
}
