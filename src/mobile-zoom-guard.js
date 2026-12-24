// Mobile zoom guards (iOS Safari ignores user-scalable=no, so these back it up).
// Double-tap zoom and pinch-zoom of the *page* are suppressed; taps, clicks,
// scrolling of modals and the in-game pinch-to-zoom camera are left alone.
(function () {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  var coarse = false;
  try { coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches; } catch (_) {}
  if (!coarse && !("ontouchstart" in window)) return;

  var stop = function (e) { if (e.cancelable) e.preventDefault(); };
  // iOS Safari pinch gesture events (non-standard, Safari only).
  ["gesturestart", "gesturechange", "gestureend"].forEach(function (t) {
    document.addEventListener(t, stop, { passive: false });
  });
  // Multi-touch pinch anywhere on the page must not zoom the viewport.
  // Cancelling touchmove does not cancel pointer events, so the game's own
  // two-finger pinch-to-zoom camera still receives them.
  document.addEventListener("touchmove", function (e) {
    if (e.touches && e.touches.length > 1) stop(e);
  }, { passive: false });

  // Double-tap guard: a second tap within 320 ms on a non-interactive surface
  // is cancelled so Safari does not treat it as "zoom in". Buttons, links,
  // weapon slots, DASH and the game canvas are left alone: they keep their
  // native click, and touch-action (manipulation / none) already stops
  // double-tap zoom on them.
  var lastEnd = 0;
  var lastX = 0, lastY = 0;
  var INTERACTIVE = "button, a, label, input, textarea, select, [role=button], [contenteditable], .slot, .dash-pill, .rc-btn, .nav-menu-item, canvas";
  document.addEventListener("touchend", function (e) {
    var now = Date.now();
    var t = e.changedTouches && e.changedTouches[0];
    var x = t ? t.clientX : 0, y = t ? t.clientY : 0;
    var dt = now - lastEnd;
    var near = Math.abs(x - lastX) < 40 && Math.abs(y - lastY) < 40;
    lastEnd = now; lastX = x; lastY = y;
    if (dt > 320 || !near) return;
    var el = e.target;
    if (!el || (el.closest && el.closest(INTERACTIVE))) return;
    if (!e.cancelable) return;
    e.preventDefault();
    lastEnd = 0; // a third tap starts a new pair
  }, { passive: false });
})();
