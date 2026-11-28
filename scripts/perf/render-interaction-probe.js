/* dsh-chamber 交互卡顿现场探针（只读；Safari Web Inspector 控制台粘贴）。
 * 用法：1) 整段粘贴回车，得到 window.__perfProbe；2) 做动作前调用 __perfProbe.arm('switch', 8000)
 *       （8 秒后自动打印 report，不需要再手动 report；也可以先 arm 再 await __perfProbe.report()）；
 *       3) 把控制台表格发我。arm 的第二个参数 = 自动 report 毫秒数，0 = 不自动。
 * 计数包装只读、可随时刷新页面还原；不写业务状态。 */
(() => {
  if (window.__perfProbe) return window.__perfProbe;
  const qsa = Document.prototype.querySelectorAll;
  let qsaCount = 0; let qsaMs = 0;
  Document.prototype.querySelectorAll = function (sel, ...rest) {
    const t0 = performance.now();
    const out = qsa.call(this, sel, ...rest);
    qsaCount += 1; qsaMs += performance.now() - t0;
    return out;
  };
  const setItem = Storage.prototype.setItem;
  let writeCount = 0; let writeMs = 0; let writeBytes = 0;
  Storage.prototype.setItem = function (k, v) {
    const t0 = performance.now();
    const out = setItem.call(this, k, v);
    writeCount += 1; writeMs += performance.now() - t0; writeBytes += String(v).length;
    return out;
  };
  let armAt = 0; let frames = []; let raf = 0; let ghostSeenAt = null; let ghostGoneAt = null;
  const ghostObserver = new MutationObserver(() => {
    const present = document.querySelector('[data-chamber-ghost]') !== null;
    if (present && ghostSeenAt === null) ghostSeenAt = performance.now();
    if (!present && ghostSeenAt !== null && ghostGoneAt === null) ghostGoneAt = performance.now();
  });
  ghostObserver.observe(document.body, { subtree: true, childList: true, attributes: true });
  const loop = (t) => {
    if (armAt !== 0) frames.push(t);
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  const arm = (label, autoReportMs = 0) => {
    armAt = performance.now(); frames = []; qsaCount = 0; qsaMs = 0; writeCount = 0; writeMs = 0;
    writeBytes = 0; ghostSeenAt = null; ghostGoneAt = null; lastLabel = label;
    // 自动 report 只对这一次 arm 生效：新 arm 会换 armAt，旧的定时器自动作废。
    if (autoReportMs > 0) {
      const token = armAt;
      setTimeout(() => { if (armAt === token) void report() }, autoReportMs);
    }
    console.log('[perfProbe] armed "' + label + '"' + (autoReportMs > 0 ? '（' + autoReportMs + 'ms 后自动 report）' : ''));
  };
  let lastLabel = '';
  const report = async () => {
    const stopAt = performance.now();
    const gaps = [];
    for (let i = 1; i < frames.length; i += 1) gaps.push(frames[i] - frames[i - 1]);
    gaps.sort((a, b) => a - b);
    const pick = (p) => gaps.length === 0 ? 0 : Math.round(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] * 10) / 10;
    const rowCount = document.querySelectorAll('[data-chamber-row]').length;
    const instCount = document.querySelectorAll('[data-instance]').length;
    const counters = globalThis.__dshChamberRenderCounters ? globalThis.__dshChamberRenderCounters() : null;
    const out = {
      label: lastLabel, windowMs: Math.round(stopAt - armAt), frames: frames.length,
      frameP50: pick(0.5), frameP95: pick(0.95), frameMax: pick(0.999), framesOver32: gaps.filter(g => g > 32).length,
      qsaCalls: qsaCount, qsaTotalMs: Math.round(qsaMs * 100) / 100,
      storageWrites: writeCount, storageTotalMs: Math.round(writeMs * 100) / 100, storageBytes: writeBytes,
      ghostSeenAtMs: ghostSeenAt === null ? null : Math.round(ghostSeenAt - armAt),
      ghostGoneAtMs: ghostGoneAt === null ? null : Math.round(ghostGoneAt - armAt),
      chamberRowsInDocument: rowCount, instanceShells: instCount, renderCounters: counters,
    };
    armAt = 0;
    if (console.table) console.table(out); else console.log(out);
    return out;
  };
  window.__perfProbe = { arm, report };
  console.log('[perfProbe] ready: __perfProbe.arm("switch", 8000) / __perfProbe.arm("typing", 15000) 后直接做动作，report 会自动打印；也可手动 await __perfProbe.report()');
  return window.__perfProbe;
})();
