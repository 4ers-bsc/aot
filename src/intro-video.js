// Full-screen earth-zoom intro that plays once after the boot splash and
// before the homepage is revealed. The clip is a static asset in /assets
// (Vite publicDir), served at /gulag_earth_zoom_v5.mp4 in both dev and
// production — the same convention as loading-bg.mp4.
//
// Playback is best-effort. Mobile browsers (iOS Safari, Android Chrome) only
// autoplay inline when the clip starts muted with playsinline, and iOS ignores
// preload until play()/load() is actually invoked — so we never wait for
// loadeddata/canplay before calling play(). Any load/stall/play failure,
// including Low Power Mode NotAllowedError, skips straight to the homepage
// so a missing clip can never block entry. Skip (button or Escape) does the
// same. SOUND unmutes after a tap. The <video> is paused and torn down as
// soon as the overlay leaves.

export const INTRO_SRC = "/gulag_earth_zoom_v5.mp4";
export const INTRO_OVERLAY_ID = "homeIntro";
export const INTRO_VIDEO_ID = "homeIntroVideo";

const PLAY_START_WAIT_MS = 6000;
const STALL_WAIT_MS = 6000;
const END_FADE_MS = 800;
const SKIP_FADE_MS = 180;
const END_FADE_LEAD_S = 0.85;

let introStarted = false;
let introFinished = false;
let finishWaiters = [];

function overlayEl() {
  return document.getElementById(INTRO_OVERLAY_ID);
}

function videoEl() {
  return document.getElementById(INTRO_VIDEO_ID);
}

function isAdminDeepRoute() {
  const hash = String(location.hash || "").toLowerCase();
  return hash === "#admin" || hash.startsWith("#admin/");
}

export function shouldPlayHomeIntro() {
  if (introStarted || introFinished) return false;
  if (isAdminDeepRoute()) return false;
  if (document.body.classList.contains("in-game")) return false;
  if (document.body.classList.contains("maintenance-on")) return false;
  return true;
}

export function isHomeIntroBlocking() {
  const overlay = overlayEl();
  if (!overlay || !overlay.isConnected) return false;
  if (overlay.classList.contains("is-fading")) return false;
  return overlay.classList.contains("is-active");
}

function notifyIntroFinished() {
  introFinished = true;
  const waiters = finishWaiters;
  finishWaiters = [];
  waiters.forEach((cb) => {
    try { cb(); } catch (_) { /* listener errors must not block entry */ }
  });
}

function splashDone(splash) {
  return !splash || !splash.isConnected || splash.classList.contains("fade-out");
}

// Run `cb` once the boot splash has lifted and the intro overlay is no longer
// covering the homepage (or was never shown). Used by home entrance animations
// and the first-visit tutorial so they don't play behind the intro clip.
export function whenLandingReady(cb) {
  const splash = document.getElementById("appLoading");
  const ready = () => splashDone(splash) && !isHomeIntroBlocking();
  if (ready()) {
    cb();
    return;
  }
  const watch = new MutationObserver(() => {
    if (!ready()) return;
    watch.disconnect();
    cb();
  });
  if (splash) watch.observe(splash, { attributes: true, attributeFilter: ["class"] });
  const overlay = overlayEl();
  if (overlay) watch.observe(overlay, { attributes: true, attributeFilter: ["class"] });
  watch.observe(document.body, { childList: true, subtree: true });
}

function releaseVideo(video) {
  if (!video) return;
  try { video.pause(); } catch (_) {}
  try {
    video.removeAttribute("src");
    video.querySelectorAll("source").forEach((source) => source.removeAttribute("src"));
    video.load();
  } catch (_) {}
  video.remove();
}

function unlockPage() {
  document.documentElement.classList.remove("home-intro-active");
  document.body.classList.remove("home-intro-active");
}

function lockPage() {
  document.documentElement.classList.add("home-intro-active");
  document.body.classList.add("home-intro-active");
}

export function teardownHomeIntro() {
  const overlay = overlayEl();
  const video = videoEl();
  releaseVideo(video);
  overlay?.remove();
  unlockPage();
  if (!introFinished) notifyIntroFinished();
}

function waitForEvent(target, events, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      events.forEach((name) => target.removeEventListener(name, onOk));
      target.removeEventListener("error", onFail);
      resolve(ok);
    };
    const onOk = () => finish(true);
    const onFail = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    events.forEach((name) => target.addEventListener(name, onOk, { once: true }));
    target.addEventListener("error", onFail, { once: true });
  });
}

function applyMutedInline(video) {
  video.muted = true;
  video.defaultMuted = true;
  video.setAttribute("muted", "");
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
}

function sourceUrl(video) {
  const source = video.querySelector("source");
  return video.getAttribute("src") || source?.getAttribute("src") || video.currentSrc || "";
}

// iOS Safari ignores preload="auto" and keeps readyState at 0 until play() or
// load() runs. Call load() only when the element has not started fetching.
function primeVideo(video) {
  applyMutedInline(video);
  if (!sourceUrl(video)) {
    const source = video.querySelector("source");
    if (source) source.setAttribute("src", INTRO_SRC);
    else video.src = INTRO_SRC;
  }
  const idle = video.readyState === 0
    && (video.networkState === HTMLMediaElement.NETWORK_EMPTY
      || video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE
      || !video.currentSrc);
  if (idle) {
    try { video.load(); } catch (_) {}
    applyMutedInline(video);
  }
}

function playErrorName(err) {
  return err && typeof err.name === "string" ? err.name : "";
}

async function playWithTimeout(video, timeoutMs) {
  let timer = 0;
  try {
    const play = video.play();
    if (!play || typeof play.then !== "function") return;
    await Promise.race([
      play,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeout = new Error("intro play start timed out");
          timeout.name = "TimeoutError";
          reject(timeout);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function attemptPlay(video) {
  applyMutedInline(video);
  try {
    await playWithTimeout(video, PLAY_START_WAIT_MS);
    return true;
  } catch (err) {
    const name = playErrorName(err);
    // Low Power Mode and autoplay policy reject with NotAllowedError.
    // AbortError fires when skip/teardown interrupts play(). Neither should
    // trap the user on a black overlay.
    if (name === "NotAllowedError" || name === "AbortError" || name === "TimeoutError") {
      return false;
    }
    // One muted retry after an explicit load() if the first play() failed for
    // a transient media reason (empty source, decode kick needed on iOS).
    try {
      video.load();
      applyMutedInline(video);
      await playWithTimeout(video, PLAY_START_WAIT_MS);
      return true;
    } catch (_) {
      return false;
    }
  }
}

function syncSoundButton(btn, video) {
  if (!btn) return;
  const muted = !video || video.muted;
  btn.setAttribute("aria-pressed", muted ? "false" : "true");
  btn.setAttribute("aria-label", muted ? "Unmute intro" : "Mute intro");
  btn.textContent = muted ? "SOUND" : "MUTE";
}

async function toggleSound(video, btn) {
  if (!video) return;
  if (video.muted) {
    video.muted = false;
    video.defaultMuted = false;
    video.removeAttribute("muted");
    try {
      if (video.paused) {
        const play = video.play();
        if (play && typeof play.then === "function") await play;
      }
    } catch (_) {
      applyMutedInline(video);
      try {
        const play = video.play();
        if (play && typeof play.then === "function") await play;
      } catch (_) { /* stay muted; skip still works */ }
    }
  } else {
    applyMutedInline(video);
  }
  syncSoundButton(btn, video);
}

function fadeAndFinish(overlay, { skip = false } = {}) {
  return new Promise((resolve) => {
    if (!overlay || !overlay.isConnected) {
      teardownHomeIntro();
      resolve();
      return;
    }
    overlay.classList.add("is-fading");
    if (skip) overlay.classList.add("is-skipping");
    const ms = skip ? SKIP_FADE_MS : END_FADE_MS;
    setTimeout(() => {
      teardownHomeIntro();
      resolve();
    }, ms);
  });
}

// Activate the overlay (covers the homepage), then play. Resolves when the
// overlay has faded out and the video element has been released. `onCovered`
// runs once the overlay is opaque so the caller can fade the loading splash
// without flashing the homepage.
export async function playHomeIntro({ onCovered } = {}) {
  if (!shouldPlayHomeIntro()) {
    teardownHomeIntro();
    if (typeof onCovered === "function") onCovered();
    return;
  }

  introStarted = true;
  const overlay = overlayEl();
  const video = videoEl();
  if (!overlay || !video) {
    teardownHomeIntro();
    if (typeof onCovered === "function") onCovered();
    return;
  }

  lockPage();
  overlay.classList.add("is-active");
  overlay.removeAttribute("aria-hidden");
  if (typeof onCovered === "function") onCovered();

  primeVideo(video);
  if (video.error) {
    await fadeAndFinish(overlay, { skip: true });
    return;
  }

  let finished = false;
  const finish = async (skip) => {
    if (finished) return;
    finished = true;
    cleanupListeners();
    await fadeAndFinish(overlay, { skip });
  };

  let stallTimer = 0;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { finish(true); }, STALL_WAIT_MS);
  };
  const clearStall = () => clearTimeout(stallTimer);

  const onEnded = () => { finish(false); };
  const onError = () => { finish(true); };
  const onStalled = () => { armStall(); };
  const onWaiting = () => { armStall(); };
  const onPlaying = () => { clearStall(); };
  const onTimeUpdate = () => {
    if (!video.duration || !isFinite(video.duration)) return;
    if (video.duration - video.currentTime <= END_FADE_LEAD_S) finish(false);
  };
  const onSkipClick = (e) => {
    e.preventDefault();
    finish(true);
  };
  const onSoundClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleSound(video, soundBtn).catch(() => {});
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    finish(true);
  };

  const skipBtn = overlay.querySelector(".home-intro-skip");
  const soundBtn = overlay.querySelector(".home-intro-sound");
  syncSoundButton(soundBtn, video);

  function cleanupListeners() {
    clearStall();
    video.removeEventListener("ended", onEnded);
    video.removeEventListener("error", onError);
    video.removeEventListener("stalled", onStalled);
    video.removeEventListener("waiting", onWaiting);
    video.removeEventListener("playing", onPlaying);
    video.removeEventListener("timeupdate", onTimeUpdate);
    skipBtn?.removeEventListener("click", onSkipClick);
    soundBtn?.removeEventListener("click", onSoundClick);
    window.removeEventListener("keydown", onKey, true);
  }

  video.addEventListener("ended", onEnded);
  video.addEventListener("error", onError);
  video.addEventListener("stalled", onStalled);
  video.addEventListener("waiting", onWaiting);
  video.addEventListener("playing", onPlaying);
  video.addEventListener("timeupdate", onTimeUpdate);
  skipBtn?.addEventListener("click", onSkipClick);
  soundBtn?.addEventListener("click", onSoundClick);
  window.addEventListener("keydown", onKey, true);

  // Call play() immediately. Waiting for loadeddata/canplay first is what
  // made iOS Safari skip the intro: preload is ignored, so readyState stays 0
  // until play() itself starts the fetch.
  const started = await attemptPlay(video);
  if (finished) return;
  if (!started || video.error) {
    await finish(true);
    return;
  }

  // If playback never actually starts (frozen first frame), bail out.
  if (video.paused || video.currentTime === 0) {
    const playing = await waitForEvent(video, ["playing", "timeupdate"], PLAY_START_WAIT_MS);
    if (finished) return;
    if (!playing && (video.paused || video.currentTime === 0)) {
      await finish(true);
      return;
    }
  }

  await new Promise((resolve) => {
    finishWaiters.push(resolve);
    if (introFinished) resolve();
  });
}
