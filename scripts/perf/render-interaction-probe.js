/* Read-only WKWebView probe. Paste into Web Inspector and call
 * __perfProbe.arm('switch', 8000, { refreshHz: 120, sessionClicks: true }).
 * Session clicks capture timing only. Report and dispose can also be called manually.
 * Sampling blank-row exit copies is opt-in ({ blankExit: true }). */
(() => {
  if (window.__perfProbe) return window.__perfProbe;
  const qsa = Document.prototype.querySelectorAll;
  const setItem = Storage.prototype.setItem;
  let armAt = null;
  let frames = [];
  let clicks = [];
  let pending = null;
  let label = '';
  let options = {};
  let raf = 0;
  let reportTimer = 0;
  let qsaCount = 0;
  let qsaMs = 0;
  let writeCount = 0;
  let writeMs = 0;
  let writeBytes = 0;
  let blankExitSeenAt = null;
  let blankExitGoneAt = null;
  const paintedView = '.instance-view:not(.instance-hidden,.instance-pending)';

  Document.prototype.querySelectorAll = function (selector, ...rest) {
    if (armAt === null) return qsa.call(this, selector, ...rest);
    const start = performance.now();
    const result = qsa.call(this, selector, ...rest);
    qsaCount += 1;
    qsaMs += performance.now() - start;
    return result;
  };
  Storage.prototype.setItem = function (key, value) {
    if (armAt === null) return setItem.call(this, key, value);
    const start = performance.now();
    const result = setItem.call(this, key, value);
    writeCount += 1;
    writeMs += performance.now() - start;
    writeBytes += String(value).length;
    return result;
  };

  const capture = (event) => {
    if (armAt === null || options.sessionClicks !== true || !event.isTrusted) return;
    const row = event.target instanceof Element
      ? event.target.closest('[data-chamber-row][data-session-id]')
      : null;
    const id = row?.dataset.sessionId;
    const key = row?.dataset.chamberRow;
    const suffix = '/session/' + id;
    if (!id || !key?.endsWith(suffix)) return;
    const at = performance.now();
    if (pending !== null) pending.rowTiming.superseded = true;
    const rowTiming = {
      clickMs: at - armAt, queueMs: Math.max(0, at - event.timeStamp),
      sidebarSelectedMs: null, targetViewMs: null, transcriptMs: null, composerReadyMs: null,
    };
    clicks.push(rowTiming);
    const source = key.slice(0, -suffix.length);
    pending = {
      at, rowTiming,
      source,
      row: '[data-chamber-row="' + CSS.escape(key) + '"][aria-selected="true"]',
      transcript: '[data-conversation-session="' + CSS.escape(id) + '"]',
    };
  };
  document.addEventListener('click', capture, true);

  const loop = (time) => {
    if (armAt === null) return;
    frames.push(time);
    if (options.blankExit === true) {
      const present = document.querySelector(paintedView)?.querySelector('[data-chamber-blank][inert]') != null;
      if (present && blankExitSeenAt === null) blankExitSeenAt = time;
      if (!present && blankExitSeenAt !== null && blankExitGoneAt === null) blankExitGoneAt = time;
    }
    if (pending !== null) {
      const view = document.querySelector(paintedView);
      const elapsed = performance.now() - pending.at;
      const timing = pending.rowTiming;
      if (timing.sidebarSelectedMs === null && view?.querySelector(pending.row)) timing.sidebarSelectedMs = elapsed;
      if (view?.dataset.instance === pending.source) {
        timing.targetViewMs ??= elapsed;
        const surface = view.querySelector(pending.transcript);
        if (surface && view.querySelector('.instance-loading') === null) {
          if (timing.transcriptMs === null && surface.querySelector('[data-chat-flow-key]:not([hidden]):not([hidden] *)')) {
            timing.transcriptMs = elapsed;
          }
          const editor = surface.querySelector('[data-composer-input][contenteditable="true"]:not([hidden]):not([hidden] *)');
          if (timing.composerReadyMs === null && editor && !editor.closest('[inert]')) timing.composerReadyMs = elapsed;
          if (timing.sidebarSelectedMs !== null && timing.composerReadyMs !== null
            && (timing.transcriptMs !== null || surface.dataset.contentPhase === 'hero')) pending = null;
        }
      }
    }
    raf = requestAnimationFrame(loop);
  };

  const arm = (nextLabel, autoReportMs = 0, nextOptions = {}) => {
    clearTimeout(reportTimer);
    cancelAnimationFrame(raf);
    armAt = performance.now();
    label = nextLabel;
    options = nextOptions;
    frames = [];
    clicks = [];
    pending = null;
    qsaCount = qsaMs = writeCount = writeMs = writeBytes = 0;
    blankExitSeenAt = blankExitGoneAt = null;
    raf = requestAnimationFrame(loop);
    if (autoReportMs > 0) reportTimer = setTimeout(report, autoReportMs);
  };

  const report = () => {
    if (armAt === null) return null;
    const elapsed = performance.now() - armAt;
    clearTimeout(reportTimer);
    cancelAnimationFrame(raf);
    const gaps = frames.slice(1).map((time, index) => time - frames[index]).sort((a, b) => a - b);
    const pick = (p) => gaps[Math.max(0, Math.ceil(gaps.length * p) - 1)] ?? 0;
    const refreshMs = options.refreshHz > 0 ? 1_000 / options.refreshHz : pick(0.1);
    const missedRefreshSlots = refreshMs > 0
      ? gaps.reduce((count, gap) => count + Math.max(0, Math.round(gap / refreshMs) - 1), 0)
      : 0;
    const out = {
      label, windowMs: Math.round(elapsed), frames: frames.length, refreshMs, missedRefreshSlots,
      frameP50: pick(0.5), frameP95: pick(0.95), frameMax: gaps.at(-1) ?? 0,
      framesOver32: gaps.filter(gap => gap > 32).length,
      framesOver50: gaps.filter(gap => gap >= 50).length,
      qsaCalls: qsaCount, qsaTotalMs: qsaMs,
      storageWrites: writeCount, storageTotalMs: writeMs, storageBytes: writeBytes,
      blankExitSeenAtMs: blankExitSeenAt === null ? null : blankExitSeenAt - armAt,
      blankExitGoneAtMs: blankExitGoneAt === null ? null : blankExitGoneAt - armAt,
      chamberRowsInDocument: qsa.call(document, '[data-chamber-row]').length,
      instanceShells: qsa.call(document, '.instance-view[data-instance]').length,
      renderCounters: window.__dshChamberRenderCounters?.() ?? null,
      clicks,
    };
    armAt = null;
    pending = null;
    console.log('[perfProbe]', out);
    return out;
  };

  const dispose = () => {
    clearTimeout(reportTimer);
    cancelAnimationFrame(raf);
    armAt = null;
    document.removeEventListener('click', capture, true);
    Document.prototype.querySelectorAll = qsa;
    Storage.prototype.setItem = setItem;
    delete window.__perfProbe;
  };
  window.__perfProbe = { arm, report, dispose };
  return window.__perfProbe;
})();
