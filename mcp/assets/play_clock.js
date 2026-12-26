// The player's virtual clock (render/play.py), installed before any page script runs (an init script, every frame of
// the page). It replaces the page's timers, requestAnimationFrame, Date and performance.now with a clock the player
// advances itself, so a visit plays the same way however long a screenshot or a slow machine takes in real time
// (deterministic given url, viewport and scroll timeline; docs/continuous/player.md).
//
// Two modes:
// - "load" (from navigation until the visit starts): the clock stands at 0. Timers of at most LOAD_FLUSH_MS run in
//   real time (a page's "soon" scheduling: hydration, readiness polls), longer ones and intervals wait for the visit,
//   requestAnimationFrame callbacks are held. The page is served as if the network were instant: whatever it shows
//   after its own time starts, it shows at visit time 0 or later, never during the load's real seconds.
// - "visit": time moves only in tickTo(ms): timers fire in due order, rAF callbacks at every frame boundary (1/60 s).
// Clock reads inside one frame advance by READ_EPS_MS per read (a page's busy wait `while (Date.now() < t)` ends).
// `window.__hsClock` is the player's handle; `__hsReal` keeps the real functions for the player's own waits.
// `__EPOCH__` is replaced by render/play.py (the visit's wall-clock start, fixed: the same page shows the same date).
(() => {
  if (window.__hsClock) return;
  const EPOCH = __EPOCH__;
  const LOAD_FLUSH_MS = 20, FRAME_MS = 1000 / 60, READ_EPS_MS = 0.001, MAX_FIRES = 200000;
  const R = {
    setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
    setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window),
    raf: window.requestAnimationFrame.bind(window), caf: window.cancelAnimationFrame.bind(window),
    perfNow: performance.now.bind(performance), Date: window.Date,
    animPause: Animation.prototype.pause, animPlay: Animation.prototype.play,
    mediaPlay: HTMLMediaElement.prototype.play, mediaPause: HTMLMediaElement.prototype.pause,
  };
  Object.defineProperty(window, "__hsReal", {value: R, enumerable: false, configurable: false, writable: false});
  // Non-destructive WebGL/WebGPU context tracker (E-045 S-306): records genuinely created webgl/webgl2/webgpu
  // contexts without ever calling getContext() during DOM inspection.
  let canvasState = null;
  if (!window.__hsCanvasCtx) {
    const canvasCtx = new WeakMap();
    canvasState = {webglCount: 0, rafAfterWebgl: 0};
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    if (typeof origGetContext === "function") {
      HTMLCanvasElement.prototype.getContext = {getContext(type) {
        const ctx = origGetContext.apply(this, arguments);
        if (ctx && typeof type === "string") {
          const k = type.toLowerCase();
          const kind = k === "webgl2" ? "webgl2"
            : (k === "webgl" || k === "experimental-webgl") ? "webgl"
            : k === "webgpu" ? "webgpu" : null;
          if (kind) {
            if (!canvasCtx.has(this)) canvasState.webglCount++;
            canvasCtx.set(this, kind);
          }
        }
        return ctx;
      }}.getContext;
    }
    Object.defineProperty(window, "__hsCanvasCtx", {value: canvasCtx, enumerable: false, configurable: false, writable: false});
    Object.defineProperty(window, "__hsCanvasState", {value: canvasState, enumerable: false, configurable: false, writable: false});
  } else {
    try { canvasState = window.__hsCanvasState; } catch (e) { canvasState = null; }
  }
  // the page's own uncaught errors and rejected promises (first 20), so a page the clock breaks says how
  const pageErrors = [];
  const keep = (kind, msg) => { if (pageErrors.length < 20) pageErrors.push({kind, at: now, msg: String(msg).slice(0, 300)}); };
  window.addEventListener("error", e => keep("error", (e.error && e.error.stack) || e.message), true);
  window.addEventListener("unhandledrejection", e => keep("rejection", (e.reason && e.reason.stack) || e.reason));
  let mode = "load", now = 0, drift = 0, seq = 1000, fires = 0, errors = 0, frameNo = 1;
  const timers = new Map();      // id -> {due, fn, args, every}
  const realIds = new Map();     // our id -> the real timer id (short timers during load)
  let rafs = new Map();          // id -> callback
  const read = () => { drift += READ_EPS_MS; return now + drift; };

  const call = (fn, args) => {
    try {
      if (typeof fn === "function") fn.apply(window, args || []);
      else if (typeof fn === "string") (0, eval)(fn);
    } catch (e) { errors++; setTimeoutReal0(() => { throw e; }); }  // rethrown outside our loop: the page sees it
  };
  const setTimeoutReal0 = fn => R.setTimeout(fn, 0);

  function addTimer(fn, delay, args, every) {
    const id = ++seq;
    delay = Math.max(0, Number(delay) || 0);
    if (mode === "load" && every == null && delay <= LOAD_FLUSH_MS) {
      realIds.set(id, R.setTimeout(() => { realIds.delete(id); call(fn, args); }, delay));
      return id;
    }
    timers.set(id, {due: now + delay, fn, args, every: every == null ? null : Math.max(1, delay)});
    return id;
  }
  function clearTimer(id) {
    if (realIds.has(id)) { R.clearTimeout(realIds.get(id)); realIds.delete(id); }
    timers.delete(id);
  }
  window.setTimeout = function (fn, delay, ...args) { return addTimer(fn, delay, args, null); };
  window.setInterval = function (fn, delay, ...args) { return addTimer(fn, delay, args, delay); };
  window.clearTimeout = window.clearInterval = function (id) { clearTimer(id); };
  window.requestAnimationFrame = function (cb) {
    if (canvasState && canvasState.webglCount > 0 && canvasState.rafAfterWebgl < 1000) canvasState.rafAfterWebgl++;
    const id = ++seq; rafs.set(id, cb); return id;
  };
  window.cancelAnimationFrame = function (id) { rafs.delete(id); };
  if (window.requestIdleCallback) {
    window.requestIdleCallback = function (cb, opts) {
      return addTimer(() => cb({didTimeout: false, timeRemaining: () => 10}), Math.min(LOAD_FLUSH_MS, 1), [], null);
    };
    window.cancelIdleCallback = function (id) { clearTimer(id); };
  }
  performance.now = function () { return read(); };

  // Date.now() is a whole number of ms, as in every browser (a fractional one broke a UUIDv7 generator on a live page)
  const wall = () => Math.floor(EPOCH + read());
  function FakeDate(...a) {
    if (!new.target) return new R.Date(wall()).toString();
    return a.length ? new R.Date(...a) : new R.Date(wall());
  }
  FakeDate.prototype = R.Date.prototype;
  FakeDate.now = () => wall();
  FakeDate.parse = R.Date.parse;
  FakeDate.UTC = R.Date.UTC;
  Object.defineProperty(FakeDate.prototype, "constructor", {value: FakeDate, configurable: true, writable: true});
  window.Date = FakeDate;

  // The page's own pause() / play() calls on animations and media are recorded, so the player tells its own control
  // from the page's (a page that pauses an animation keeps it paused).
  Animation.prototype.pause = function () { this.__hsPagePaused = true; return R.animPause.call(this); };
  Animation.prototype.play = function () { this.__hsPagePaused = false; this.__hsPagePlayed = true; return R.animPlay.call(this); };
  // a video the player holds (render/play.js sets __hsHeld: it plays in visit time) does not start real playback when
  // the page calls play() again (some players restart on every pause: notion.com's), the call only says "playing"
  HTMLMediaElement.prototype.play = function () {
    this.__hsWants = true; this.__hsWantsAt = now;
    return this.__hsHeld ? Promise.resolve() : R.mediaPlay.call(this);
  };
  HTMLMediaElement.prototype.pause = function () { this.__hsWants = false; return R.mediaPause.call(this); };

  function fireFrame() {
    const due = rafs;
    rafs = new Map();
    for (const cb of due.values()) { fires++; call(cb, [now]); }
  }
  Object.defineProperty(window, "__hsClock", {value: {
    get now() { return now; },
    get mode() { return mode; },
    stats: () => ({now, timers: timers.size, rafs: rafs.size, fires, errors}),
    errors: () => pageErrors.slice(),
    // the visit starts: the clock stays at 0, the rAF callbacks held during load run once (the first frame)
    start() { mode = "visit"; drift = 0; frameNo = 1; fireFrame(); },
    // advance to visit time `target` (ms): timers in due order (id order on ties), rAF at each frame boundary
    // (frame k at k / 60 s, computed, never accumulated); returns how many callbacks ran
    tickTo(target) {
      const EPS = 1e-6;
      let n = 0;
      while (n < MAX_FIRES) {
        let best = null;
        for (const [id, t] of timers) if (t.due <= target + EPS && (!best || t.due < best[1].due || (t.due === best[1].due && id < best[0]))) best = [id, t];
        const nextFrame = frameNo * FRAME_MS;
        if (nextFrame <= target + EPS && (!best || nextFrame <= best[1].due)) {
          now = Math.max(now, nextFrame); drift = 0; frameNo++; fireFrame(); n++;
          continue;
        }
        if (!best) break;
        const [id, t] = best;
        now = Math.max(now, t.due); drift = 0;
        if (t.every != null) t.due = now + t.every; else timers.delete(id);
        fires++; n++;
        call(t.fn, t.args);
      }
      now = Math.max(now, target); drift = 0;
      return n;
    },
  }, enumerable: false, configurable: false, writable: false});
})();
