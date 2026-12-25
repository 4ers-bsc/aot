// 3D isometric voxel arena for THE GULAG.
// Two visual views share one scene:
//   - "lobby": monochrome, shown behind the app chrome before a match.
//   - "game":  the attached reference look (light battlefield, green/red
//              fighters) with its own HUD; all app chrome is hidden.
// The local player is simulated and emits state/attacks. Demo mode pits the
// player against one AI raider. PvP mode supports up to ten network-driven
// opponents in a free-for-all; the last fighter standing wins.

import * as THREE from "three";
import { escapeHtml } from "./utils.js";
import { APPEARANCE_PRESETS, skinKey } from "./appearance.js";
import { WALL_THEME } from "./wallThemes.js";
import { getSnowPack, warmSnowPacks } from "./snowStyles.js";
import { buildOuterTerrain } from "./outerTerrain.js";
import { buildColosseum, COLOSSEUM_OUTER_R } from "./colosseum.js";
import { initSfx, setSfxEnabled, playSfx, setWaterLoop } from "./sound.js";
import { generateArena } from "../shared/sim/arena.js";
import { createInputLog, predictFromSnapshot } from "./net/prediction.js";
import {
  skipLocalShotReplay, mergeAuthoritativeCooldown, mergeDashCooldown,
  LOCAL_SHOT_PENDING_MS,
} from "./net/combatSync.js";
import { pushRemoteSnapshot, interpolateRemote, TELEPORT_DIST } from "./net/interp.js";

const TILE = 2;
const MAP_TILES = 50;
const MAP_WORLD = MAP_TILES * TILE; // 100
const MAP_HALF = MAP_WORLD / 2; // 50
// State snapshot broadcast interval. 10 Hz is plenty for the netMove
// interpolator, and it matters for capacity: every peer emits on the same
// Realtime channel (at 20 Hz a 10-player match was ≈200 msg/s, past Supabase's
// default channel rate limits — drops are silent). HP changes still propagate
// instantly via the forced emitState() in applyDamage.
const EMIT_MS = 100;

const WEAPONS = {
  sword:  { id: "sword",   name: "Sword",   atk: 25, atkVar: 3, cd: 0.7,  range: 2.4, ranged: false },
  pistol: { id: "pistol",  name: "Pistol",  atk: 15, atkVar: 4, cd: 0.9,  range: 18,  ranged: true,  bulletSpeed: 46, bulletSize: 0.13, chargeTime: 0    },
  sniper: { id: "sniper",  name: "Sniper",  atk: 20, atkVar: 2, cd: 2.2,  range: 60,  ranged: true,  bulletSpeed: 90, bulletSize: 0.22, chargeTime: 0.45 },
  frag:   { id: "frag",    name: "Frag",    atk: 22, atkVar: 4, cd: 3.5,  range: 23,  ranged: false, isGrenade: true, fuseTime: 1.0, blastRadius: 5 },
};
Object.values(WEAPONS).forEach(Object.freeze);
Object.freeze(WEAPONS);
// The lead raider (aiEnemy) runs a sniper: it holds position and takes charged
// shots the moment the player wanders into the weapon's (long) range. Extra
// raiders spawned for the bigger demo lobbies cycle through a mixed roster so
// the free preview shows off every play style, not a wall of identical snipers.
const AI_WEAPON = WEAPONS.sniper;
// Weapon roster for the *additional* demo raiders (raider #1 onward). Sniper
// stays the lead (index 0) via AI_WEAPON; the rest alternate sword/pistol/sniper
// so a full demo lobby mixes chargers, mid-range gunners and campers.
const AI_WEAPON_ROSTER = [WEAPONS.sword, WEAPONS.pistol, WEAPONS.sniper];
const aiWeaponFor = (i) => (i <= 0 ? AI_WEAPON : AI_WEAPON_ROSTER[(i - 1) % AI_WEAPON_ROSTER.length]);
// Melee raiders run a touch faster so they can actually close the gap; ranged
// raiders keep the steadier advance-and-plant pace.
const aiSpeedFor = (w) => (w.ranged ? 4.6 : 5.6);
// AI raiders have no real profile — hand them a plausible level so their name
// tag matches the format shown for real players.
function randomAiLevel() { return 1 + Math.floor(Math.random() * 15); }

// -- Device quality tier ------------------------------------------------------
// Phones and low-power tablets can't sustain the full desktop scene — large
// shadow maps, a retina pixel ratio, MSAA and the animated arena dressing — at
// a smooth frame rate, and a dropped frame budget during a *paid* match is a
// real complaint vector. Detect a constrained device once at load and dial the
// GPU-heavy knobs back: smaller shadow map and MSAA off by default. Desktop
// uses a 1.5 pixel-ratio cap, PCF shadows, and a 1536 shadow map so ProMotion
// Macs stay cooler without changing the arena look. Everything gameplay-facing
// (map, speeds, ranges, damage, hitboxes) is untouched — this only changes how
// hard we push the GPU, and the player can still flip MSAA back on in Settings.
function detectLowQuality() {
  try {
    if (typeof window === "undefined") return false;
    const coarse = window.matchMedia?.("(pointer: coarse)")?.matches;
    const narrow = Math.min(window.innerWidth, window.innerHeight) <= 820;
    const uaMobile = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(navigator.userAgent || "");
    const fewCores = (navigator.hardwareConcurrency || 8) <= 4;
    // Touch-primary + small/underpowered, or an explicit mobile UA.
    return !!(uaMobile || (coarse && (narrow || fewCores)));
  } catch (_) {
    return false;
  }
}
const LOW_QUALITY = detectLowQuality();
// 1.5 keeps Retina crisp while cutting fragment count ~44% versus a 2.0 cap.
const MAX_PIXEL_RATIO = 1.5;
const SHADOW_MAP_SIZE = LOW_QUALITY ? 1024 : 1536;
const MATCH_RENDER_MS = 1000 / 60;
const LOBBY_RENDER_MS = 1000 / 30;
// Shadow maps are the expensive extra pass. Freeze them on the idle lobby
// after the map/camera settle, and refresh at ~30 Hz during a live match.
const MATCH_SHADOW_MS = 1000 / 30;
const LOBBY_SHADOW_SETTLE_MS = 1800;

// Touch-primary devices get tap/drag/pinch controls + wording; everything else
// keeps mouse wording (click/drag/scroll). A coarse primary pointer covers
// phones/tablets; the UA check catches devices that under-report pointer type.
const TOUCH_INPUT = (() => {
  try {
    return !!(window.matchMedia?.("(pointer: coarse)")?.matches
      || /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(navigator.userAgent || ""));
  } catch (_) {
    return false;
  }
})();

const THEMES = {
  game: {
    bg: 0x08090c,
    ground: ["#ffffff", "#ffffff", "#ffffff", "#f4f4f4", "#f4f4f4", "#e2e2e2", "#d9d9d9", "#d9d9d9", "#c4c4c4", "#a8a8a8", "#8f8f8f", "#6f6f6f"],
    grid: [0x8a7030, 0xb89040], gridOpacity: 0.38,
    border: 0xffc830,
    player: { skin: 0xd69a55, gi: 0x17181c, trim: 0xd9a821, pants: 0x101114, hair: 0x0b0b0d },
    enemy: { skin: 0xd0a884, gi: 0xa83a32, trim: 0x611c1c, pants: 0x2e1414, hair: 0x1a0e0e },
    bullet: 0xffe08a,
    markerMove: [0x2f8a2f, 0x1f6f1f], markerAttack: [0xd23b3b, 0xa02020],
    playerBar: "#33b14a", enemyBar: "#e0473c",
    cursor: "%23e0473c",
    mm: { grid: "rgba(110,120,128,0.16)", border: "rgba(58,106,58,0.8)", cam: "rgba(47,138,47,0.5)", enemy: "#d23b3b", player: "#2f8a2f" }
  },
};
// The landing/lobby arena shows the exact same white-ground look as a real
// match, so the home page previews precisely what a fight looks like.
THEMES.lobby = THEMES.game;
const RD_FOG = { Near: [18, 38], Medium: [30, 65], Far: [52, 100] };
const RD_ORDER = ["Near", "Medium", "Far"];

export function createArenaGame(options) {
  const mount = options.mount;
  mount.innerHTML = "";

  if (typeof THREE === "undefined") {
    const note = document.createElement("div");
    note.className = "arena-error";
    note.textContent = "3D engine failed to load.";
    mount.appendChild(note);
    return stubApi();
  }

  let theme = THEMES.lobby;
  // Player-chosen appearance ({ style, colors }) from the profile's APPEARANCE
  // tab. When set it overrides theme.player for the local fighter.
  let playerAppearance = null;

  // -- Renderer -------------------------------------------------------------
  // WebGLRenderer THROWS when a WebGL context can't be created (GPU-blacklisted
  // WebViews, iOS Lockdown Mode, remote desktops). Degrade to the stub API like
  // the missing-THREE case above instead of crashing the whole app at boot.
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: !LOW_QUALITY, powerPreference: "default" });
  } catch (err) {
    console.error("WebGL unavailable:", err);
    const note = document.createElement("div");
    note.className = "arena-error";
    note.textContent = "3D graphics are unavailable on this device/browser.";
    mount.appendChild(note);
    return stubApi();
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
  renderer.shadowMap.enabled = true;
  // PCF is cheaper than multi-tap PCFSoft and still reads as a contact shadow
  // on fighters, walls, towers, trees, and key props.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // Drive updates ourselves: one bake on lobby map/camera reset, ~30 Hz in combat.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  let shadowMapDirty = true;
  let lobbyShadowUntil = 0;
  let lastShadowAt = 0;
  function markShadowDirty(settleMs = 0) {
    shadowMapDirty = true;
    if (settleMs > 0) lobbyShadowUntil = performance.now() + settleMs;
  }
  // Full-screen chrome that hides the arena canvas. Simulation / net / UI keep
  // ticking; only renderer.render is skipped until the overlay closes.
  function arenaCoveredByOverlay() {
    const body = document.body;
    if (body.classList.contains("admin-open") || body.classList.contains("maintenance-on")) return true;
    if (body.classList.contains("home-intro-active")) return true;
    const splash = document.getElementById("appLoading");
    if (splash && splash.isConnected && !splash.classList.contains("fade-out")) return true;
    if (document.getElementById("maintenanceOverlay")) return true;
    const shown = (id) => {
      const el = document.getElementById(id);
      return !!(el && el.classList.contains("show"));
    };
    if (shown("whitepaperOverlay") || shown("profileOverlay") || shown("howToOverlay")) return true;
    if (shown("leaderboardOverlay") || shown("buyGulagOverlay") || shown("pvpSizeOverlay")) return true;
    if (shown("pauseOverlay") || shown("onboardOverlay")) return true;
    if (document.querySelector(".overlay.game-ui.show")) return true;
    const gameOver = document.getElementById("gameOver");
    if (gameOver && !gameOver.classList.contains("hidden")) return true;
    return false;
  }
  renderer.setClearColor(theme.bg, 1);
  renderer.domElement.classList.add("arena-canvas");
  mount.appendChild(renderer.domElement);

  function size() {
    return { w: mount.clientWidth || window.innerWidth, h: mount.clientHeight || window.innerHeight };
  }

  // -- Scene ----------------------------------------------------------------
  const scene = new THREE.Scene();
  // Baked night-sky backdrop: a profound black field scattered with golden
  // stars, so the arena reads as a fortress floating in the void. No skyline
  // silhouettes — just the starfield. A fixed 2D background texture, so it
  // never moves with the follow camera. Reused by applyTheme() instead of a
  // flat clear colour.
  const skyTex = (() => {
    const c = document.createElement("canvas");
    c.width = 1024; c.height = 512;
    const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, 0, 512);
    g.addColorStop(0.0, "#000000"); g.addColorStop(0.6, "#050403"); g.addColorStop(1.0, "#0a0805");
    x.fillStyle = g; x.fillRect(0, 0, 1024, 512);
    // Golden stars, spread across the whole field with a few brighter ones
    // wearing a soft gold halo.
    for (let i = 0; i < 320; i++) {
      const px = Math.random() * 1024, py = Math.random() * 512;
      const bright = Math.random() < 0.12;
      const s = bright ? 2.4 : 1.2;
      if (bright) {
        const halo = x.createRadialGradient(px, py, 0, px, py, 6);
        halo.addColorStop(0, "rgba(255,205,80,0.5)"); halo.addColorStop(1, "rgba(255,205,80,0)");
        x.fillStyle = halo; x.fillRect(px - 6, py - 6, 12, 12);
      }
      x.fillStyle = `rgba(255,${(190 + Math.random() * 50) | 0},${(70 + Math.random() * 60) | 0},${(0.35 + Math.random() * 0.6).toFixed(2)})`;
      x.fillRect(px, py, s, s);
    }
    return new THREE.CanvasTexture(c);
  })();
  scene.background = skyTex;
  scene.fog = new THREE.Fog(theme.bg, RD_FOG.Far[0], RD_FOG.Far[1]);

  const FRUSTUM = 16;
  // Zoom bounds (orthographic: lower zoom = more zoomed out). Declared here so the
  // camera can start at the fully zoomed-out limit on the home page and at match start.
  const ZOOM_MIN = 0.4, ZOOM_MAX = 3.2;

  // Uniform visual upscale of everything that lives on the battlefield.
  // CHAR_SCALE grows the fighters (player, AI raiders, PvP opponents) and the
  // heights that track them (health-bar anchor, bullet line). PROP_SCALE grows
  // the arena dressing — towers, trees, mountains, boulders, logs, pebbles,
  // grass, reeds, lily pads, fish, flame lamps, ground decals — and the
  // collision radii of the solid props so blocking still matches the visuals.
  // Both are cosmetic: map bounds, speeds, ranges and damage are untouched.
  const CHAR_SCALE = 1.25;
  const PROP_SCALE = 1.25;
  let dim = size();
  let aspect = dim.w / dim.h;
  // Near plane is pulled negative: the isometric CAM_OFFSET (28,34,28) sits
  // inside the 100×100 map, so the camera-side arena corner (and the fence /
  // rampart on it) lands just behind the camera plane. An orthographic camera
  // still hard-clips negative view-space depth, so a positive near would slice
  // through the near walls. A negative near keeps that whole corner in view;
  // ortho depth is linear so the wider range costs no meaningful precision.
  const camera = new THREE.OrthographicCamera(-FRUSTUM * aspect, FRUSTUM * aspect, FRUSTUM, -FRUSTUM, -300, 1000);
  camera.zoom = ZOOM_MIN;            // start fully zoomed out
  camera.updateProjectionMatrix();
  const CAM_OFFSET = new THREE.Vector3(28, 34, 28);
  const camCenter = new THREE.Vector3(0, 0, 0);
  let following = true;

  // Night-lit yard: keep global fill at or below main's cold winter levels so
  // the outer snowfield and Colosseum sit in deep shadow. Combat readability
  // comes from inward floods and watchtower spots, not from lifting the sky.
  const ambient = new THREE.AmbientLight(0x9aabbe, 0.16);
  const hemi = new THREE.HemisphereLight(0x7f93ab, 0x1a100c, 0.12);
  scene.add(ambient);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xd7e0ec, 0.22);
  sun.castShadow = true;
  sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 120;
  sun.shadow.camera.left = -18; sun.shadow.camera.right = 18;
  sun.shadow.camera.top = 18; sun.shadow.camera.bottom = -18;
  sun.shadow.bias = -0.0004;
  scene.add(sun, sun.target);

  // -- Ground ---------------------------------------------------------------
  function makeGroundTex(palette) {
    const px = 96;
    const c = document.createElement("canvas");
    c.width = c.height = px;
    const ctx = c.getContext("2d");
    for (let y = 0; y < px; y++) {
      for (let x = 0; x < px; x++) {
        ctx.fillStyle = palette[(Math.random() * palette.length) | 0];
        ctx.fillRect(x, y, 1, 1);
      }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(MAP_WORLD / 24, MAP_WORLD / 24);
    return tex;
  }
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(MAP_WORLD, MAP_WORLD),
    new THREE.MeshLambertMaterial({ map: makeGroundTex(theme.ground) })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // Greyish snowy ground + sparse low-poly mountains/terrain outside the arena.
  // Two static meshes = two extra draw calls; see outerTerrain.js.
  // Keep-out clears the ruined Colosseum rim so peaks never punch through the cavea.
  const outerTerrain = buildOuterTerrain({
    mapHalf: MAP_HALF, ledgeOut: MAP_HALF + 3.2, keepOut: COLOSSEUM_OUTER_R + 8,
  }); // 3.2 = LEDGE_W
  scene.add(outerTerrain);

  // Circular ruined mega-amphitheatre around the square fighting yard. Built
  // once (not in generateMap) so map RNG / collision stay identical.
  const colosseum = buildColosseum({ mapHalf: MAP_HALF, lowQuality: LOW_QUALITY });
  scene.add(colosseum);

  const snowAnisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  function applySnowStyle() {
    const pack = getSnowPack({ lowQuality: LOW_QUALITY, anisotropy: snowAnisotropy });
    const mat = ground.material;
    // r128 Lambert is vertex-lit: keep the snow albedo, skip PBR roughness
    // maps and unsupported bump/normal slots so the shader stays valid.
    mat.map = pack.albedo;
    mat.needsUpdate = true;
    applySnowBrightness();
    if (snowEdgeReady) paintSnowEdges();
    // Outer snowfield reuses the same already-loaded snow albedo (tinted blackish).
    outerTerrain.userData.applySnowPack(pack);
  }
  function applySnowBrightness() {
    ground.material.color.setRGB(1.16, 1.18, 1.2);
  }
  try { localStorage.removeItem("gulag_snow_brightness"); } catch (_) {}
  // Soft contact shade where the snow meets the wall bases and the crimson path.
  // The path mesh itself stays unchanged; this only feathers the snow beside it.
  let snowEdge = null;
  let snowEdgeReady = false;
  function paintSnowEdges() {
    if (snowEdge) {
      mapGroup.remove(snowEdge);
      disposeObject3D(snowEdge);
      snowEdge = null;
    }
    if (!riverSegments.length) return;
    const CS = 256;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = CS;
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(CS, CS);
    const px = img.data;
    const packed = false;
    for (let y = 0; y < CS; y++) {
      for (let x = 0; x < CS; x++) {
        const wx = ((x + 0.5) / CS) * MAP_WORLD - MAP_HALF;
        const wz = ((y + 0.5) / CS) * MAP_WORLD - MAP_HALF;
        const edge = Math.min(MAP_HALF - Math.abs(wx), MAP_HALF - Math.abs(wz));
        let minD = Infinity;
        for (let i = 0; i < riverSegments.length - 1; i++) {
          const sa = riverSegments[i], sb = riverSegments[i + 1];
          const abx = sb.x - sa.x, abz = sb.z - sa.z;
          const len2 = abx * abx + abz * abz || 1e-6;
          let t = ((wx - sa.x) * abx + (wz - sa.z) * abz) / len2;
          t = Math.max(0, Math.min(1, t));
          const d = Math.hypot(wx - (sa.x + abx * t), wz - (sa.z + abz * t));
          if (d < minD) minD = d;
        }
        let a = 0;
        let r = packed ? 92 : 78;
        let g = packed ? 78 : 92;
        let b = packed ? 64 : 108;
        if (edge < 5.5) {
          const fade = 1 - edge / 5.5;
          a = Math.round(fade * fade * (packed ? 78 : 52));
        }
        const lip0 = riverHalfW * 0.98;
        const lip1 = riverHalfW + 1.7;
        if (minD > lip0 && minD < lip1) {
          const t = 1 - (minD - lip0) / (lip1 - lip0);
          const lip = Math.round(t * t * 58);
          if (lip > a) {
            a = lip;
            r = packed ? 62 : 86;
            g = packed ? 58 : 90;
            b = packed ? 64 : 98;
          }
        }
        const i = (y * CS + x) * 4;
        px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    snowEdge = new THREE.Mesh(
      new THREE.PlaneGeometry(MAP_WORLD, MAP_WORLD),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false })
    );
    snowEdge.rotation.x = -Math.PI / 2;
    snowEdge.position.y = 0.028;
    snowEdge.userData.arenaKeep = true;
    mapGroup.add(snowEdge);
  }
  applySnowStyle();
  const warm = () => warmSnowPacks({ lowQuality: LOW_QUALITY, anisotropy: snowAnisotropy });
  if (typeof requestIdleCallback === "function") requestIdleCallback(warm, { timeout: 1200 });
  else setTimeout(warm, 400);

  // Arena floor stays seamless: no tile grid and no floor border overlay.

  // -- Arena walls (disposable, theme-aware) ------------------------------------
  // Ledge ring dimensions — shared by the edge ledge below and the cloth
  // banner, which drapes over the ledge's outer edge.
  const LEDGE_W = 3.2;   // ledge band width beyond the map rim
  const LEDGE_H = 0.56;  // ledge thickness; top sits just above the floor
  const LEDGE_TOP = 0.06;
  // Fortress-rampart dimensions — shared by buildArenaRampart() (which raises
  // the wall and its corner turrets) and the battlement torches mounted on the
  // wall top. The wall's inner face sits flush with the arena edge (±MAP_HALF),
  // so it rises right at the play boundary and the turrets cap its corners.
  const WALL_T = 2.6;                     // rampart thickness
  const WALL_H = 6.6;                     // rampart height above the floor
  const WALL_MID = MAP_HALF + WALL_T / 2; // wall centreline (inner face at the rim)
  const WALL_LOW = 4.0;                   // brick curtain-wall height at the rim (was 2.8: +43%)
  const WALL_RISE = WALL_LOW - 2.8;       // how much taller than the original wall; fence,
                                          // beacons, banners and tower trim ride up with it
  const FENCE_H = 9.4 + WALL_RISE;        // barbed-wire fence top strand height (tall)
  const wallObjects = []; // tracks all wall scene objects for disposal
  // GULAG cloth banner draped over the left map edge. Each entry is animated
  // per frame in animate(): an unfurl drop when built, then a continuous
  // fabric wave. { mesh, geo, h, phase, born }
  const clothBanners = [];
  // Per-frame updaters for animated arena-side effects. Kept for compatibility
  // with animate(); the current dark underside registers none.
  const wallFX = [];

  // -- Arena underside --------------------------------------------------------
  // A plain near-black slab below the play floor (backing walls + bottom cap +
  // a faint gold rim), so the arena reads as a solid platform floating in the
  // clouds beneath the fortress rampart.
  function buildArenaWalls(variant) {
    // Dispose existing wall objects via the shared traversal helper (it
    // handles shared materials, textures, and nested groups uniformly).
    wallObjects.forEach((obj) => {
      scene.remove(obj);
      disposeObject3D(obj);
    });
    wallObjects.length = 0;
    clothBanners.length = 0; // banner meshes live in wallObjects, disposed above
    wallFX.length = 0;       // animated updaters, rebuilt below per style

    const DEPTH = 10;
    const addObj = (obj) => { scene.add(obj); wallObjects.push(obj); return obj; };

    // Near-black underside slab behind each wall (matches the fortress rampart).
    const sideMat = new THREE.MeshLambertMaterial({ color: 0x0b0b0e });
    [
      { x: 0,         z: -MAP_HALF, ry: 0 },
      { x: 0,         z:  MAP_HALF, ry: Math.PI },
      { x: -MAP_HALF, z: 0,         ry:  Math.PI / 2 },
      { x:  MAP_HALF, z: 0,         ry: -Math.PI / 2 },
    ].forEach(({ x, z, ry }) => {
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(MAP_WORLD, DEPTH), sideMat);
      wall.position.set(x, -DEPTH / 2, z);
      wall.rotation.y = ry;
      addObj(wall);
    });

    // Bottom cap
    const btm = new THREE.Mesh(
      new THREE.PlaneGeometry(MAP_WORLD, MAP_WORLD),
      new THREE.MeshLambertMaterial({ color: 0x030302 })
    );
    btm.rotation.x = Math.PI / 2;
    btm.position.y = -DEPTH;
    addObj(btm);

    // A single faint gold trim line along the top rim, meeting the rampart base.
    addObj(new THREE.Line(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-MAP_HALF, -0.02, -MAP_HALF), new THREE.Vector3(MAP_HALF, -0.02, -MAP_HALF),
      new THREE.Vector3( MAP_HALF, -0.02,  MAP_HALF), new THREE.Vector3(-MAP_HALF, -0.02,  MAP_HALF),
      new THREE.Vector3(-MAP_HALF, -0.02, -MAP_HALF),
    ]), new THREE.LineBasicMaterial({ color: 0xffc21a, transparent: true, opacity: 0.3 })));

    // The near (camera-facing) underside edges keep the same plain near-black
    // slab as the far sides — the arena reads as a solid platform floating in
    // the void beneath the gold-capped brick rampart, with no frozen-aurora
    // curtain on the front walls.
  }

  buildArenaWalls("game");


  // -- Edge ledge ------------------------------------------------------------
  // A polished black ledge ring hugging the map rim — a foundation course that
  // the rampart wall rises from. Scene objects, so they stay anchored to the
  // map edges (home backdrop and in-game alike) instead of the viewport. The
  // flame lamps that used to sit here now ride the top of the rampart wall.
  const edgeLamps = []; // { sprite, glow, phase } — flickered in animate()
  {
    const ledgeMat = new THREE.MeshStandardMaterial({
      color: 0x0c0c0e, roughness: 0.16, metalness: 0.72, // black polished stone
    });
    const ledgeCY = LEDGE_TOP - LEDGE_H / 2;
    const L_OUT = MAP_HALF + LEDGE_W;
    // North/south bands span the full width plus both corners; east/west fill between.
    [
      { w: MAP_WORLD + LEDGE_W * 2, d: LEDGE_W, x: 0, z: -(MAP_HALF + LEDGE_W / 2) },
      { w: MAP_WORLD + LEDGE_W * 2, d: LEDGE_W, x: 0, z:  (MAP_HALF + LEDGE_W / 2) },
      { w: LEDGE_W, d: MAP_WORLD, x: -(MAP_HALF + LEDGE_W / 2), z: 0 },
      { w: LEDGE_W, d: MAP_WORLD, x:  (MAP_HALF + LEDGE_W / 2), z: 0 },
    ].forEach(({ w, d, x, z }) => {
      const band = new THREE.Mesh(new THREE.BoxGeometry(w, LEDGE_H, d), ledgeMat);
      band.position.set(x, ledgeCY, z);
      band.receiveShadow = true;
      scene.add(band);
    });
    // Gold trim line along the ledge's outer edge (matches the arena rim lines).
    scene.add(new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-L_OUT, LEDGE_TOP + 0.02, -L_OUT), new THREE.Vector3(L_OUT, LEDGE_TOP + 0.02, -L_OUT),
        new THREE.Vector3( L_OUT, LEDGE_TOP + 0.02,  L_OUT), new THREE.Vector3(-L_OUT, LEDGE_TOP + 0.02,  L_OUT),
        new THREE.Vector3(-L_OUT, LEDGE_TOP + 0.02, -L_OUT),
      ]),
      new THREE.LineBasicMaterial({ color: 0xffaa00, transparent: true, opacity: 0.45 })
    ));

    // The flickering flame lamps that used to line this ledge now ride the top
    // of the rampart; they are built with the wall in buildArenaRampart() so
    // they can be dropped into the merlon gaps at the correct wall height.
  }

  let rampartRoot = null;
  const fenceLightObjs = [];
  const wallLightObjs = [];

  // -- Arena rampart: the "GULAG" fortress -------------------------------
  // A tall barbed-wire security fence rings the arena edge (dark-steel posts
  // strung with crossed-barb strands, canted inward on top arms), anchored at
  // its corners by industrial guard towers (concrete footings, braced steel
  // legs, a railed deck and a weathered booth), giant billboard signs (GULAG /
  // ONLY ONE WALKS OUT / SOLANA) and gold crystal clusters.
  // Flame lamps ride the top of the fence. Built once and parented to the
  // scene, so it stays anchored to the map rim in both the lobby backdrop and a
  // live match, and is released with everything else by disposeObject3D(scene)
  // on destroy(). The fence sits on the play boundary (±MAP_HALF): it never
  // overlaps the floor, so fighters, projectiles and the solid-prop set are
  // untouched.
  {
    const rampart = new THREE.Group();
    rampartRoot = rampart;

    // ---- Black brick with gold accents (palette from WALL_THEME) ------------
    const darkMat  = new THREE.MeshStandardMaterial({ color: WALL_THEME.stone, emissive: WALL_THEME.stoneEmissive, emissiveIntensity: 0.5, roughness: 0.5, metalness: 0.4 });
    const darkMat2 = new THREE.MeshStandardMaterial({ color: WALL_THEME.stone2, roughness: 0.55, metalness: 0.35 });
    const goldMat  = new THREE.MeshStandardMaterial({ color: WALL_THEME.trim, emissive: WALL_THEME.trimEmissive, emissiveIntensity: 0.55, roughness: 0.32, metalness: 0.85 });
    const goldGlowMat = new THREE.MeshStandardMaterial({ color: WALL_THEME.glow, emissive: WALL_THEME.glowEmissive, emissiveIntensity: 1.6, roughness: 0.3, metalness: 0.5 });
    const signMat = (tex) => new THREE.MeshStandardMaterial({ map: tex, roughness: 0.55, metalness: 0.2, emissive: 0x141416, emissiveIntensity: 0.35 });

    // Dimensions. WMID is the wall centreline; its inner face sits flush with
    // the arena edge (±MAP_HALF). WALL_T/WALL_H/WALL_MID come from up top.
    const WMID = WALL_MID;
    const T_W = 5.4;       // corner beacon-tower footprint

    // Soft radial glow sprite (gold beacons, hologram).
    const glowSpriteTex = (rgb) => {
      const c = document.createElement("canvas"); c.width = c.height = 64;
      const g = c.getContext("2d");
      const rad = g.createRadialGradient(32, 32, 1, 32, 32, 32);
      rad.addColorStop(0, `rgba(${rgb},0.95)`); rad.addColorStop(0.4, `rgba(${rgb},0.4)`); rad.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = rad; g.fillRect(0, 0, 64, 64);
      return new THREE.CanvasTexture(c);
    };
    const goldGlowTex = glowSpriteTex("255,190,70");

    // Gold "GULAG" crest and the gold GULAG hologram face.
    const crestTex = (() => {
      const c = document.createElement("canvas"); c.width = c.height = 128;
      const g = c.getContext("2d");
      const grd = g.createLinearGradient(0, 0, 0, 128);
      grd.addColorStop(0, "#ffd657"); grd.addColorStop(1, "#c8940a");
      g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
      g.strokeStyle = "#3a2600"; g.lineWidth = 8; g.strokeRect(9, 9, 110, 110);
      g.fillStyle = "#0a0c16"; g.font = "bold 30px Arial"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText("GULAG", 64, 66);
      return new THREE.CanvasTexture(c);
    })();
    const plaqueMat = signMat(crestTex);

    const mesh = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.castShadow = true; m.receiveShadow = true; return m; };
    const slab = (w, h, d, mat, x, y, z) => { const m = mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); rampart.add(m); return m; };

    // -- Black-and-gold brick curtain wall the barbed wire is mounted on -------
    //    A solid masonry base rings all four sides at the arena rim; the steel
    //    posts and barbed strands rise from its top so the fence reads as
    //    barbed wire atop a proper wall. Painted with the shared WALL_THEME
    //    brick face (near-black courses laced with glowing white grout). Cosmetic
    //    only — it sits on the wire line (±WMID), outside the play boundary.
    const RUN = 2 * WMID;                        // corner-to-corner span
    const brickFaceTex = (() => {
      const c = document.createElement("canvas"); c.width = 256; c.height = 128;
      WALL_THEME.drawFace(c.getContext("2d"), 256, 128);
      const t = new THREE.CanvasTexture(c);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(Math.max(1, Math.round(RUN / 10)), WALL_LOW / 2.8); // ~2-unit bricks, not stretched by the taller wall
      return t;
    })();
    const brickWallMat = new THREE.MeshLambertMaterial({
      map: brickFaceTex,
      emissive: 0x0b0b0e, emissiveIntensity: 0.35,
    });
    // Brick texture only on the four upright faces; the top and bottom get the
    // plain dark stone so the wall's top edge doesn't show a grey textured strip.
    // BoxGeometry face order: +x, -x, +y(top), -y(bottom), +z, -z.
    const wallMats = [brickWallMat, brickWallMat, darkMat, darkMat, brickWallMat, brickWallMat];
    [
      { w: RUN,    d: WALL_T, x: 0,     z: -WMID }, // north
      { w: RUN,    d: WALL_T, x: 0,     z:  WMID }, // south
      { w: WALL_T, d: RUN,    x: -WMID, z: 0     }, // west
      { w: WALL_T, d: RUN,    x:  WMID, z: 0     }, // east
    ].forEach(({ w, d, x, z }) => {
      const wall = mesh(new THREE.BoxGeometry(w, WALL_LOW, d), wallMats); // brick wall
      wall.position.set(x, WALL_LOW / 2, z);
      rampart.add(wall);
    });

    // -- Barbed-wire perimeter fence (replaces the solid curtain walls). Tall
    //    dark-steel posts strung with horizontal barbed strands run between the
    //    corner towers; every strand is dotted with little crossed steel barbs,
    //    and two extra strands cant inward on angled top arms — a high security
    //    fence ringing the arena. Barbed strands are one merged LineSegments per
    //    side (one draw call); posts and arms are thin cylinders. The fence sits
    //    on the arena rim exactly where the curtain wall stood, so it never
    //    overlaps the play floor.
    const postMat = new THREE.MeshStandardMaterial({ color: 0x26292f, roughness: 0.5, metalness: 0.72 });
    const wireMat = new THREE.LineBasicMaterial({ color: 0xb9c0c8, transparent: true, opacity: 0.9 });
    // Horizontal strand heights: the lowest one is buried inside the wall; the
    // rest climb from just above the wall top to the fence top.
    const STRAND_YS = [1.5, WALL_LOW + 0.3, WALL_LOW + 1.9, WALL_LOW + 3.5, WALL_LOW + 5.1, FENCE_H];
    const ARM_YS = [FENCE_H + 0.7, FENCE_H + 1.4];        // inward-canted top strands
    const CANT = 1.3;                                     // inward lean of the top arm

    const barbedFence = (axis, fixed, a, b) => {
      const inward = fixed > 0 ? -1 : 1;                  // arms lean toward arena centre
      const XZ = (p, off = 0) => axis === "x" ? [p, fixed + off] : [fixed + off, p];
      const pos = [];
      const seg = (x1, y1, z1, x2, y2, z2) => pos.push(x1, y1, z1, x2, y2, z2);

      // Horizontal barbed strands, each dotted with crossed barbs.
      const BARB = 1.5;
      for (const y of STRAND_YS) {
        const [ax, az] = XZ(a), [bx, bz] = XZ(b);
        seg(ax, y, az, bx, y, bz);
        for (let p = a + BARB / 2; p < b; p += BARB) {
          const [x, z] = XZ(p);
          if (axis === "x") { seg(x - 0.16, y - 0.22, z, x + 0.16, y + 0.22, z); seg(x - 0.16, y + 0.22, z, x + 0.16, y - 0.22, z); }
          else { seg(x, y - 0.22, z - 0.16, x, y + 0.22, z + 0.16); seg(x, y + 0.22, z - 0.16, x, y - 0.22, z + 0.16); }
        }
      }
      // Inward-canted top strands carried on the angled arms.
      for (const y of ARM_YS) {
        const [ax, az] = XZ(a, inward * CANT), [bx, bz] = XZ(b, inward * CANT);
        seg(ax, y, az, bx, y, bz);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      rampart.add(new THREE.LineSegments(g, wireMat));

      // Steel posts with an inward-canted top arm, spaced along the run and
      // tucked short of the corner-tower footprints.
      const POST_STEP = 7.5;
      const n = Math.max(2, Math.round(Math.abs(b - a) / POST_STEP));
      const up = new THREE.Vector3(0, 1, 0);
      for (let i = 0; i <= n; i++) {
        const p = a + (b - a) * (i / n);
        if (Math.abs(p) > WMID - T_W / 2 + 0.2) continue;
        const [x, z] = XZ(p);
        // Posts stand on the wall top (their buried lower part is skipped).
        const postH = FENCE_H - WALL_LOW + 0.1;
        const post = mesh(new THREE.CylinderGeometry(0.22, 0.28, postH, 8), postMat);
        post.position.set(x, WALL_LOW - 0.1 + postH / 2, z); rampart.add(post);
        const [ex, ez] = XZ(p, inward * CANT);
        const arm = mesh(new THREE.CylinderGeometry(0.12, 0.12, 1.95, 6), postMat);
        arm.position.set((x + ex) / 2, FENCE_H + 0.9, (z + ez) / 2);
        arm.quaternion.setFromUnitVectors(up, new THREE.Vector3(ex - x, 1.4, ez - z).normalize());
        rampart.add(arm);
      }
    };
    barbedFence("x", -WMID, -WMID, WMID); // north
    barbedFence("z", -WMID, -WMID, WMID); // west
    barbedFence("z",  WMID, -WMID, WMID); // east
    barbedFence("x",  WMID, -WMID, WMID); // south (near camera)

    // Perimeter beacons, wall sconces, and the corner guard-tower searchlights.
    const beaconGeo = new THREE.SphereGeometry(0.18, 8, 6);
    const beaconMat = new THREE.MeshStandardMaterial({
      color: 0xff2a22, emissive: 0xff1a12, emissiveIntensity: 2.4, roughness: 0.32, metalness: 0.15,
    });
    const glowTex = (rgb) => {
      const c = document.createElement("canvas"); c.width = c.height = 64;
      const g = c.getContext("2d");
      const rad = g.createRadialGradient(32, 32, 1, 32, 32, 32);
      rad.addColorStop(0, `rgba(${rgb},0.95)`);
      rad.addColorStop(0.42, `rgba(${rgb},0.38)`);
      rad.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = rad; g.fillRect(0, 0, 64, 64);
      return new THREE.CanvasTexture(c);
    };
    const redGlowTex = glowTex("255,64,52");
    const beaconGlows = [];
    const addBeacon = (x, z, phase) => {
      const lamp = new THREE.Mesh(beaconGeo, beaconMat);
      lamp.position.set(x, FENCE_H + 0.28, z);
      rampart.add(lamp);
      fenceLightObjs.push(lamp);
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: redGlowTex, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, opacity: 0.88,
      }));
      glow.position.set(x, FENCE_H + 0.28, z);
      glow.scale.set(2.8, 2.8, 1);
      rampart.add(glow);
      fenceLightObjs.push(glow);
      beaconGlows.push({ sprite: glow, phase });
    };
    const POST_STEP = 7.5;
    [["x", -WMID], ["z", -WMID], ["z", WMID], ["x", WMID]].forEach(([axis, fixed], side) => {
      const n = Math.max(2, Math.round((2 * WMID) / POST_STEP));
      for (let i = 0; i <= n; i++) {
        const p = -WMID + (2 * WMID) * (i / n);
        if (Math.abs(p) > WMID - T_W / 2 + 0.2) continue;
        const x = axis === "x" ? p : fixed;
        const z = axis === "x" ? fixed : p;
        addBeacon(x, z, side * 1.7 + i * 0.55);
      }
    });
    wallFX.push((t) => {
      for (const B of beaconGlows) {
        B.sprite.material.opacity = 0.62 + 0.3 * (0.5 + 0.5 * Math.sin(t * 3.1 + B.phase));
      }
    });
    // Mid-wall crimson rim: additive sprites instead of live PointLights.
    // Fence beacons already carry the red pulse; these keep the wall-centre
    // glow without evaluating another four lights on every Standard fragment.
    [[-MAP_HALF, 0], [MAP_HALF, 0], [0, -MAP_HALF], [0, MAP_HALF]].forEach(([x, z]) => {
      const rimGlow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: redGlowTex, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, opacity: LOW_QUALITY ? 0.55 : 0.78,
      }));
      rimGlow.position.set(x, FENCE_H + 0.4, z);
      rimGlow.scale.set(7.2, 7.2, 1);
      rampart.add(rimGlow);
      fenceLightObjs.push(rimGlow);
    });

    const housingMat = new THREE.MeshStandardMaterial({ color: 0x1c1a18, roughness: 0.72, metalness: 0.38 });
    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xffc56a, emissive: 0xffb040, emissiveIntensity: 2.1, roughness: 0.28, metalness: 0.08,
    });
    const hoodGeo = new THREE.BoxGeometry(1.55, 0.1, 0.34);
    const cheekGeo = new THREE.BoxGeometry(0.08, 0.16, 0.34);
    const stripGeo = new THREE.BoxGeometry(1.38, 0.045, 0.16);
    const softGlowTex = (() => {
      const c = document.createElement("canvas");
      c.width = c.height = 256;
      const g = c.getContext("2d");
      const rad = g.createRadialGradient(128, 128, 4, 128, 128, 126);
      // Soft core with a controlled penumbra: wider than the old pinprick
      // hotspot, but kept short of flooding the whole yard.
      rad.addColorStop(0, "rgba(255,210,124,0.64)");
      rad.addColorStop(0.2, "rgba(255,184,84,0.4)");
      rad.addColorStop(0.46, "rgba(255,154,60,0.18)");
      rad.addColorStop(0.74, "rgba(255,134,46,0.055)");
      rad.addColorStop(1, "rgba(255,120,32,0)");
      g.fillStyle = rad;
      g.fillRect(0, 0, 256, 256);
      const tex = new THREE.CanvasTexture(c);
      tex.needsUpdate = true;
      return tex;
    })();
    const washMat = new THREE.MeshBasicMaterial({
      map: softGlowTex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, opacity: 0.52, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    });
    const poolMat = new THREE.MeshBasicMaterial({
      map: softGlowTex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, opacity: 0.4, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const towerPoolMat = poolMat.clone();
    towerPoolMat.opacity = 0.56;
    // Shared wash/pool geos: sconces reuse these instead of allocating a
    // CircleGeometry per fixture. The wall wash is a plane kept above the
    // snow so it never slices the floor into a hard diagonal seam.
    const washGeo = new THREE.PlaneGeometry(5.3, 3.05);
    const poolGeo = new THREE.CircleGeometry(6.1, 36);
    const placeSconce = (x, z, ix, iz) => {
      const yaw = Math.atan2(ix, iz);
      const mountX = x + ix * 0.08;
      const mountZ = z + iz * 0.08;
      const hood = new THREE.Mesh(hoodGeo, housingMat);
      hood.position.set(mountX, 1.62, mountZ);
      hood.rotation.y = yaw;
      rampart.add(hood);
      wallLightObjs.push(hood);
      [-0.74, 0.74].forEach((side) => {
        const cheek = new THREE.Mesh(cheekGeo, housingMat);
        const alongX = iz !== 0 ? side : 0;
        const alongZ = ix !== 0 ? side : 0;
        cheek.position.set(mountX + alongX, 1.52, mountZ + alongZ);
        cheek.rotation.y = yaw;
        rampart.add(cheek);
        wallLightObjs.push(cheek);
      });
      const strip = new THREE.Mesh(stripGeo, bulbMat);
      strip.position.set(mountX + ix * 0.04, 1.52, mountZ + iz * 0.04);
      strip.rotation.y = yaw;
      rampart.add(strip);
      wallLightObjs.push(strip);

      const wash = new THREE.Mesh(washGeo, washMat);
      wash.position.set(x + ix * 0.1, 1.62, z + iz * 0.1);
      wash.rotation.y = yaw;
      rampart.add(wash);
      wallLightObjs.push(wash);

      // Flat snow pool. Rotate only around X so the disc stays on the
      // ground; stretch it along the wall so a linear bar throws a wider,
      // elongated wash rather than a small round dot.
      const pool = new THREE.Mesh(poolGeo, poolMat);
      pool.rotation.x = -Math.PI / 2;
      if (iz !== 0) pool.scale.set(1.16, 0.97, 1);
      else pool.scale.set(0.97, 1.16, 1);
      pool.position.set(x + ix * 3.15, 0.038, z + iz * 3.15);
      rampart.add(pool);
      wallLightObjs.push(pool);
    };
    for (let t = -MAP_HALF + 10; t <= MAP_HALF - 10; t += 16) {
      placeSconce(t, -MAP_HALF, 0, 1);
      placeSconce(t, MAP_HALF, 0, -1);
      placeSconce(-MAP_HALF, t, 1, 0);
      placeSconce(MAP_HALF, t, -1, 0);
    }
    // Four mid-wall floods stay live PointLights, pulled inward so their
    // warm pool lands on the battle floor instead of the outer snowfield.
    [[0, -MAP_HALF + 14], [0, MAP_HALF - 14], [-MAP_HALF + 14, 0], [MAP_HALF - 14, 0]].forEach(([x, z]) => {
      const flood = new THREE.PointLight(0xffb15a, LOW_QUALITY ? 1.15 : 1.78, 34, 1.72);
      flood.position.set(x, 3.1, z);
      rampart.add(flood);
      wallLightObjs.push(flood);
    });
    // Yard fill: one inward warm lamp so the pit stays readable after the
    // sky is dimmed, without lighting the Colosseum ring.
    const yardFill = new THREE.PointLight(0xffc48a, LOW_QUALITY ? 0.72 : 1.05, 42, 1.5);
    yardFill.position.set(0, 16, 0);
    rampart.add(yardFill);
    wallLightObjs.push(yardFill);

    // -- Four corner guard towers: concrete footings, braced steel legs, a
    //    railed catwalk, a weathered booth with slit windows, a ladder, and a
    //    hooded searchlight aimed into the yard. Cosmetic only — they sit on
    //    the wall centreline outside the play boundary.
    const concreteMat = new THREE.MeshLambertMaterial({ color: 0x6d6a62 });
    const rustSteelMat = new THREE.MeshStandardMaterial({ color: 0x3c3934, roughness: 0.64, metalness: 0.7 });
    const darkSteelMat = new THREE.MeshStandardMaterial({ color: 0x23262b, roughness: 0.5, metalness: 0.78 });
    const cabMat = new THREE.MeshStandardMaterial({ color: 0x2a2824, roughness: 0.72, metalness: 0.4 });
    const roofMat = new THREE.MeshStandardMaterial({ color: 0x3a3731, roughness: 0.8, metalness: 0.52 });
    const slitMat = new THREE.MeshLambertMaterial({
      color: 0x1a1208, emissive: 0xffb24a, emissiveIntensity: 0.95,
    });
    const lensMat = new THREE.MeshStandardMaterial({
      color: 0xffe2a8, emissive: 0xffc56a, emissiveIntensity: 1.55, roughness: 0.24, metalness: 0.18,
    });
    const snowCapMat = new THREE.MeshLambertMaterial({ color: 0xdde6ef });
    const unitBoxGeo = new THREE.BoxGeometry(1, 1, 1);
    const footingGeo = new THREE.BoxGeometry(1.28, 0.52, 1.28);
    const plinthGeo = new THREE.BoxGeometry(T_W + 0.35, 0.38, T_W + 0.35);
    const deckGeo = new THREE.BoxGeometry(4.55, 0.16, 4.55);
    const cabGeo = new THREE.BoxGeometry(3.15, 2.45, 3.15);
    const roofGeo = new THREE.BoxGeometry(3.72, 0.12, 3.72);
    const ridgeGeo = new THREE.BoxGeometry(3.78, 0.07, 0.16);
    const slitGeo = new THREE.BoxGeometry(0.72, 0.22, 0.08);
    const frameGeo = new THREE.BoxGeometry(0.86, 0.34, 0.06);
    const postGeo = new THREE.BoxGeometry(0.08, 0.92, 0.08);
    const railGeoX = new THREE.BoxGeometry(4.55, 0.06, 0.06);
    const railGeoZ = new THREE.BoxGeometry(0.06, 0.06, 4.55);
    const rungGeo = new THREE.BoxGeometry(0.62, 0.05, 0.08);
    const housingGeo = new THREE.CylinderGeometry(0.28, 0.34, 0.62, 10);
    const lensGeo = new THREE.CircleGeometry(0.24, 12);
    const yokeGeo = new THREE.BoxGeometry(0.1, 0.42, 0.1);
    const BEAM_UP = new THREE.Vector3(0, 1, 0);
    const addBeam = (x1, y1, z1, x2, y2, z2, thick, mat) => {
      const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
      const len = Math.hypot(dx, dy, dz) || 0.001;
      const m = mesh(unitBoxGeo, mat);
      m.scale.set(thick, len, thick);
      m.position.set((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2);
      m.quaternion.setFromUnitVectors(BEAM_UP, new THREE.Vector3(dx / len, dy / len, dz / len));
      rampart.add(m);
      return m;
    };
    const addWatchTower = (x, z) => {
      const inwardX = x > 0 ? -1 : 1;
      const inwardZ = z > 0 ? -1 : 1;
      const leg = 1.72;
      const deckY = 12.15;
      const corners = [[-leg, -leg], [leg, -leg], [-leg, leg], [leg, leg]];

      const plinth = mesh(plinthGeo, concreteMat);
      plinth.position.set(x, 0.19, z);
      rampart.add(plinth);
      const plinthSnow = mesh(new THREE.BoxGeometry(T_W + 0.42, 0.08, T_W + 0.42), snowCapMat);
      plinthSnow.position.set(x, 0.42, z);
      plinthSnow.castShadow = false;
      rampart.add(plinthSnow);

      corners.forEach(([ox, oz]) => {
        const foot = mesh(footingGeo, concreteMat);
        foot.position.set(x + ox, 0.64, z + oz);
        rampart.add(foot);
        addBeam(x + ox, 0.88, z + oz, x + ox, deckY, z + oz, 0.26, rustSteelMat);
      });

      // Diagonal cross-bracing on every face, two bays high, plus mid girts.
      const faces = [
        [[-leg, -leg], [leg, -leg]],
        [[-leg, leg], [leg, leg]],
        [[-leg, -leg], [-leg, leg]],
        [[leg, -leg], [leg, leg]],
      ];
      [[1.15, 6.35], [6.35, deckY - 0.12]].forEach(([y0, y1]) => {
        faces.forEach(([[ax, az], [bx, bz]]) => {
          addBeam(x + ax, y0, z + az, x + bx, y1, z + bz, 0.09, darkSteelMat);
          addBeam(x + ax, y1, z + az, x + bx, y0, z + bz, 0.09, darkSteelMat);
          addBeam(x + ax, y0, z + az, x + bx, y0, z + bz, 0.08, rustSteelMat);
        });
      });

      const deck = mesh(deckGeo, darkSteelMat);
      deck.position.set(x, deckY, z);
      rampart.add(deck);
      const deckSnow = mesh(new THREE.BoxGeometry(4.62, 0.05, 4.62), snowCapMat);
      deckSnow.position.set(x, deckY + 0.1, z);
      deckSnow.castShadow = false;
      rampart.add(deckSnow);

      const railY = deckY + 0.54;
      [[0, -2.22, railGeoX], [0, 2.22, railGeoX], [-2.22, 0, railGeoZ], [2.22, 0, railGeoZ]].forEach(([ox, oz, geo]) => {
        const rail = mesh(geo, rustSteelMat);
        rail.position.set(x + ox, railY, z + oz);
        rampart.add(rail);
        const mid = mesh(geo, rustSteelMat);
        mid.position.set(x + ox, railY - 0.38, z + oz);
        rampart.add(mid);
      });
      [[-2.22, -2.22], [2.22, -2.22], [-2.22, 2.22], [2.22, 2.22], [0, -2.22], [0, 2.22], [-2.22, 0], [2.22, 0]].forEach(([ox, oz]) => {
        const post = mesh(postGeo, darkSteelMat);
        post.position.set(x + ox, deckY + 0.54, z + oz);
        rampart.add(post);
      });

      const cabY = deckY + 1.38;
      const cab = mesh(cabGeo, cabMat);
      cab.position.set(x, cabY, z);
      rampart.add(cab);
      const roof = mesh(roofGeo, roofMat);
      roof.position.set(x, cabY + 1.32, z);
      rampart.add(roof);
      [-1.2, -0.4, 0.4, 1.2].forEach((oz) => {
        const ridge = mesh(ridgeGeo, darkSteelMat);
        ridge.position.set(x, cabY + 1.42, z + oz);
        rampart.add(ridge);
      });
      const roofSnow = mesh(new THREE.BoxGeometry(3.8, 0.07, 3.8), snowCapMat);
      roofSnow.position.set(x, cabY + 1.5, z);
      roofSnow.castShadow = false;
      rampart.add(roofSnow);

      // Armored slit windows with a thin steel frame and a warm interior glow.
      const slitFaces = [
        [0, 1.6, 0], [0, -1.6, Math.PI], [1.6, 0, Math.PI / 2], [-1.6, 0, -Math.PI / 2],
      ];
      slitFaces.forEach(([ox, oz, ry]) => {
        const frame = mesh(frameGeo, darkSteelMat);
        frame.position.set(x + ox, cabY + 0.18, z + oz);
        frame.rotation.y = ry;
        rampart.add(frame);
        const slit = mesh(slitGeo, slitMat);
        slit.position.set(x + ox * 1.02, cabY + 0.18, z + oz * 1.02);
        slit.rotation.y = ry;
        rampart.add(slit);
      });
      const boothGlow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: goldGlowTex, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, opacity: 0.42,
      }));
      boothGlow.position.set(x, cabY + 0.1, z);
      boothGlow.scale.set(3.4, 2.2, 1);
      rampart.add(boothGlow);
      wallLightObjs.push(boothGlow);

      const fixture = mesh(new THREE.BoxGeometry(0.28, 0.12, 0.28), goldGlowMat);
      fixture.position.set(x, cabY + 0.95, z);
      fixture.castShadow = false;
      rampart.add(fixture);
      wallLightObjs.push(fixture);

      const plaque = new THREE.Mesh(new THREE.PlaneGeometry(1.35, 1.35), plaqueMat);
      plaque.position.set(x + inwardX * 1.62, cabY - 0.55, z);
      plaque.rotation.y = inwardX > 0 ? Math.PI / 2 : -Math.PI / 2;
      rampart.add(plaque);
      const goldBand = mesh(new THREE.BoxGeometry(3.22, 0.08, 3.22), goldMat);
      goldBand.position.set(x, cabY + 1.18, z);
      rampart.add(goldBand);

      // Ladder on the inward corner, from the snow up to the deck hatch.
      const ladX = x + inwardX * (leg + 0.22);
      const ladZ = z + inwardZ * (leg + 0.22);
      const perpX = -inwardZ, perpZ = inwardX;
      addBeam(ladX + perpX * 0.28, 0.7, ladZ + perpZ * 0.28, ladX + perpX * 0.28, deckY + 0.15, ladZ + perpZ * 0.28, 0.06, rustSteelMat);
      addBeam(ladX - perpX * 0.28, 0.7, ladZ - perpZ * 0.28, ladX - perpX * 0.28, deckY + 0.15, ladZ - perpZ * 0.28, 0.06, rustSteelMat);
      const ladYaw = Math.atan2(inwardX, inwardZ);
      for (let y = 1.15; y < deckY; y += 0.72) {
        const rung = mesh(rungGeo, darkSteelMat);
        rung.position.set(ladX, y, ladZ);
        rung.rotation.y = ladYaw + Math.PI / 2;
        rampart.add(rung);
      }

      // Hooded searchlight on a short yoke, aimed down into the yard.
      const lampX = x + inwardX * 1.85;
      const lampZ = z + inwardZ * 1.85;
      const lampY = cabY + 1.72;
      const aim = new THREE.Vector3(inwardX, -0.18, inwardZ).normalize();
      [-0.22, 0.22].forEach((side) => {
        const yoke = mesh(yokeGeo, darkSteelMat);
        yoke.position.set(lampX + perpX * side, lampY - 0.28, lampZ + perpZ * side);
        rampart.add(yoke);
      });
      const housing = mesh(housingGeo, housingMat);
      housing.position.set(lampX, lampY, lampZ);
      housing.quaternion.setFromUnitVectors(BEAM_UP, aim);
      rampart.add(housing);
      wallLightObjs.push(housing);
      const lens = new THREE.Mesh(lensGeo, lensMat);
      lens.position.set(lampX + inwardX * 0.34, lampY - 0.04, lampZ + inwardZ * 0.34);
      lens.lookAt(lampX + inwardX * 8, 0.4, lampZ + inwardZ * 8);
      rampart.add(lens);
      wallLightObjs.push(lens);
      const lampGlow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: goldGlowTex, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, opacity: 0.7,
      }));
      lampGlow.position.copy(lens.position);
      lampGlow.scale.set(2.6, 2.6, 1);
      rampart.add(lampGlow);
      wallLightObjs.push(lampGlow);

      const pool = new THREE.Mesh(poolGeo, towerPoolMat);
      pool.rotation.x = -Math.PI / 2;
      pool.scale.set(1.22, 1.22, 1);
      pool.position.set(x + inwardX * 8.4, 0.038, z + inwardZ * 8.4);
      rampart.add(pool);
      wallLightObjs.push(pool);

      const spot = new THREE.SpotLight(0xffc078, LOW_QUALITY ? 1.22 : 1.82, 42, Math.PI / 6.4, 0.42, 1.35);
      spot.position.set(lampX, lampY, lampZ);
      spot.castShadow = false;
      spot.target.position.set(x + inwardX * 18, 0.2, z + inwardZ * 18);
      rampart.add(spot);
      rampart.add(spot.target);
      wallLightObjs.push(spot);
    };
    [[-WMID, -WMID], [WMID, -WMID], [-WMID, WMID], [WMID, WMID]].forEach(([x, z]) => addWatchTower(x, z));

    // -- Hanging cloth banners above the two far walls (they replaced the old
    //    rigid billboards). `wall` is "north" (z=-WMID, facing +z) or "west"
    //    (x=-WMID, facing +x); `along` is the position down that wall. Each is a
    //    rippled, swallowtailed fabric mesh slung from a gold-capped pole, with a
    //    `content` painter drawing on top of the shared woven-cloth ground.

    // Shared cloth ground: dark woven fabric with a gold hem + accent bands.
    const bannerGround = (g, W, H) => {
      const grd = g.createLinearGradient(0, 0, 0, H);
      grd.addColorStop(0, "#15151b"); grd.addColorStop(0.55, "#0e0e13"); grd.addColorStop(1, "#08080b");
      g.fillStyle = grd; g.fillRect(0, 0, W, H);
      // Faint horizontal weave.
      g.globalAlpha = 0.05; g.strokeStyle = "#ffffff"; g.lineWidth = 1;
      for (let y = 0; y < H; y += 3) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
      g.globalAlpha = 1;
      // Gold hem around the edge + top/bottom accent bands.
      g.strokeStyle = "#e8b23a"; g.lineWidth = Math.max(6, H * 0.03);
      g.strokeRect(g.lineWidth, g.lineWidth, W - 2 * g.lineWidth, H - 2 * g.lineWidth);
      g.fillStyle = "rgba(232,178,58,0.9)";
      g.fillRect(W * 0.08, H * 0.13, W * 0.84, H * 0.016);
      g.fillRect(W * 0.08, H * 0.855, W * 0.84, H * 0.016);
    };
    // A gold fill gradient for banner lettering.
    const goldTextFill = (g, y0, y1) => {
      const tg = g.createLinearGradient(0, y0, 0, y1);
      tg.addColorStop(0, "#ffe89a"); tg.addColorStop(0.5, "#ffcf4a"); tg.addColorStop(1, "#c8940a");
      return tg;
    };
    // A rippled, swallowtailed cloth mesh (custom grid so the fabric can wave and
    // the bottom edge can carry the banner notch). Fold count scales with width so
    // wide, horizontal banners get more drapes.
    const makeClothBanner = (w, h) => {
      const NX = Math.max(20, Math.round(w * 2.4)), NY = 20;
      const tail = h * 0.16, amp = 0.5, waves = Math.max(2, Math.round(w / 4));
      const positions = [], uvs = [], indices = [];
      for (let j = 0; j <= NY; j++) {
        const v = j / NY;                              // 0 top → 1 bottom
        for (let i = 0; i <= NX; i++) {
          const u = i / NX;
          const notch = tail * (1 - Math.abs(2 * u - 1)); // swallowtail: centre cut up
          const topY = h / 2, botY = -h / 2 + notch;
          const y = topY + (botY - topY) * v;
          // Keep the middle flat and legible: the drape curl is weighted toward
          // the two ends (edge≈0 across the centre, rising to 1 at the edges) and
          // eases in toward the hanging bottom.
          const edge = Math.pow(Math.abs(2 * u - 1), 2.6); // flat centre → curled ends
          const z = Math.sin(u * Math.PI * waves) * amp * edge * (0.45 + 0.55 * v);
          positions.push((u - 0.5) * w, y, z);
          uvs.push(u, 1 - v);
        }
      }
      for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
        const a = j * (NX + 1) + i, b = a + 1, c2 = a + (NX + 1), d = c2 + 1;
        indices.push(a, c2, b, b, c2, d);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      return geo;
    };
    // Build + hang a cloth banner. `content(g, W, H, state)` paints on the cloth
    // ground; it is re-run (with a texture re-upload) whenever an async input
    // arrives — the display font loading, or `state.img` becoming available.
    const placeBanner = (wall, along, w, h, content) => {
      const CW = Math.round(w * 56), CH = Math.round(h * 56);
      const c = document.createElement("canvas"); c.width = CW; c.height = CH;
      const g = c.getContext("2d");
      const state = { fontReady: false, img: null };
      const paint = () => { bannerGround(g, CW, CH); content(g, CW, CH, state); };
      paint();
      const tex = new THREE.CanvasTexture(c);
      const repaint = () => { paint(); tex.needsUpdate = true; };
      try { document.fonts?.load('700 100px "Black Ops One"').then(() => { state.fontReady = true; repaint(); }).catch(() => {}); } catch (_) {}
      const clothMat = new THREE.MeshLambertMaterial({ map: tex, emissive: 0x1c140c, emissiveIntensity: 0.22, side: THREE.DoubleSide });

      const grp = new THREE.Group();
      const banner = new THREE.Mesh(makeClothBanner(w, h), clothMat);
      banner.castShadow = true; banner.receiveShadow = true; grp.add(banner);
      // Hanging pole across the top, with gold end caps.
      const poleY = h / 2 + 0.4;
      const pole = mesh(new THREE.CylinderGeometry(0.26, 0.26, w + 2.4, 10), darkMat);
      pole.rotation.z = Math.PI / 2; pole.position.set(0, poleY, 0); grp.add(pole);
      [-1, 1].forEach((s) => {
        const cap = mesh(new THREE.SphereGeometry(0.45, 12, 9), goldMat);
        cap.position.set(s * (w / 2 + 1.2), poleY, 0); grp.add(cap);
        // Bracket from each pole end.
        const postM = mesh(new THREE.BoxGeometry(0.4, 3.0, 0.4), darkMat);
        postM.position.set(s * (w / 2 + 0.7), poleY - 1.8, -0.1); grp.add(postM);
      });
      // Gold straps tying the cloth top to the pole, spaced across the width.
      const nStrap = Math.max(2, Math.round(w / 3.2));
      for (let k = 0; k <= nStrap; k++) {
        const strap = mesh(new THREE.BoxGeometry(0.22, 0.9, 0.16), goldMat);
        strap.position.set((k / nStrap - 0.5) * w * 0.82, h / 2 + 0.1, 0.12); grp.add(strap);
      }

      const cy = WALL_H + 3 + WALL_RISE + h / 2; // lifted with the taller wall / fence
      if (wall === "north") grp.position.set(along, cy, -WMID);
      else { grp.position.set(-WMID, cy, along); grp.rotation.y = Math.PI / 2; }
      rampart.add(grp);
      lightBanner(grp, wall, w, h);
      return { state, repaint, grp };
    };
    const lightBanner = (grp, wall, w, h) => {
      const inward = wall === "north" ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
      const origin = grp.position.clone();
      const lampPos = origin.clone().addScaledVector(inward, 0.22);
      lampPos.y = origin.y + h / 2 + 0.72;
      const yaw = wall === "north" ? 0 : Math.PI / 2;

      const hood = new THREE.Mesh(hoodGeo, housingMat);
      hood.position.copy(lampPos);
      hood.rotation.y = yaw;
      rampart.add(hood);
      wallLightObjs.push(hood);

      [-0.74, 0.74].forEach((side) => {
        const cheek = new THREE.Mesh(cheekGeo, housingMat);
        cheek.position.copy(lampPos);
        cheek.position.y -= 0.1;
        if (wall === "north") cheek.position.x += side;
        else cheek.position.z += side;
        cheek.rotation.y = yaw;
        rampart.add(cheek);
        wallLightObjs.push(cheek);
      });

      const strip = new THREE.Mesh(stripGeo, bulbMat);
      strip.position.copy(lampPos).addScaledVector(inward, 0.04);
      strip.position.y -= 0.1;
      strip.rotation.y = yaw;
      rampart.add(strip);
      wallLightObjs.push(strip);

      const wash = new THREE.Mesh(washGeo, washMat);
      wash.scale.set(Math.max(1.0, w * 0.07), 1.15, 1);
      wash.position.copy(origin).addScaledVector(inward, 0.2);
      wash.rotation.y = yaw;
      rampart.add(wash);
      wallLightObjs.push(wash);

      const pool = new THREE.Mesh(poolGeo, poolMat);
      pool.rotation.x = -Math.PI / 2;
      if (wall === "north") pool.scale.set(1.18, 0.97, 1);
      else pool.scale.set(0.97, 1.18, 1);
      pool.position.copy(origin).addScaledVector(inward, 3.5);
      pool.position.y = 0.038;
      rampart.add(pool);
      wallLightObjs.push(pool);

      // Banner wash + pool already paint the cloth and snow; skip the extra
      // PointLight that used to sit in front of each hanging banner.
      const bannerGlow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: goldGlowTex, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, opacity: 0.62,
      }));
      bannerGlow.position.copy(lampPos).addScaledVector(inward, 0.7);
      bannerGlow.scale.set(4.2, 3.2, 1);
      rampart.add(bannerGlow);
      wallLightObjs.push(bannerGlow);
    };

    // Content painters (drawn on top of the cloth ground) --------------------
    const bannerFont = (state, px) => `700 ${Math.round(px)}px ${state.fontReady ? '"Black Ops One", serif' : "Arial"}`;
    const drawGulag = (g, W, H, state) => {
      g.textAlign = "center"; g.textBaseline = "middle";
      g.fillStyle = goldTextFill(g, H * 0.28, H * 0.72);
      g.font = bannerFont(state, H * 0.34);
      g.fillText("GULAG", W / 2, H * 0.52);
    };
    const drawTrade = (g, W, H, state) => {
      g.textAlign = "center"; g.textBaseline = "middle";
      g.fillStyle = goldTextFill(g, H * 0.28, H * 0.48); g.font = bannerFont(state, H * 0.17);
      g.fillText("NO ONE ESCAPES", W / 2, H * 0.4);
      g.fillStyle = goldTextFill(g, H * 0.6, H * 0.74); g.font = bannerFont(state, H * 0.13);
      g.fillText("ONLY ONE WALKS OUT", W / 2, H * 0.66);
    };

    placeBanner("west",  0,  17, 8, drawGulag);        // GULAG cloth banner
    placeBanner("north", -14, 17, 7, drawTrade);       // NO ONE ESCAPES
    // -- Sponsor FLAGS: Solana + pump.fun on upright poles planted on the wall
    //    top (they replace the old flat Solana wall banner). Each flag is a
    //    static, gently folded cloth rectangle flying along its wall from a
    //    shared pole/cloth geometry; no per-frame animation, no shadows.
    //    Cost: 2 flags = 4 draw calls (merged pole+finial, cloth), 2 canvas textures.
    const FLAG_W = 7.2, FLAG_H = 4.6, FLAG_POLE_H = 13.6;
    // Pole + gold finial merged into ONE geometry with material groups, so each
    // flagpole is a single draw call.
    const flagPoleGeo = (() => {
      const pole = new THREE.CylinderGeometry(0.16, 0.2, FLAG_POLE_H, 8).toNonIndexed();
      pole.translate(0, FLAG_POLE_H / 2, 0);
      const fin = new THREE.SphereGeometry(0.34, 10, 8).toNonIndexed();
      fin.translate(0, FLAG_POLE_H + 0.2, 0);
      const merged = new THREE.BufferGeometry();
      for (const name of ["position", "normal", "uv"]) {
        const a = pole.getAttribute(name), b = fin.getAttribute(name);
        const arr = new Float32Array(a.array.length + b.array.length);
        arr.set(a.array, 0); arr.set(b.array, a.array.length);
        merged.setAttribute(name, new THREE.BufferAttribute(arr, a.itemSize));
      }
      merged.addGroup(0, pole.getAttribute("position").count, 0);
      merged.addGroup(pole.getAttribute("position").count, fin.getAttribute("position").count, 1);
      pole.dispose(); fin.dispose();
      return merged;
    })();
    const flagClothGeo = (() => {
      // Hoist edge at x = 0, fly edge at x = FLAG_W; two soft static folds that
      // grow toward the free edge, plus a slight droop at the fly end.
      const NX = 12, NY = 4, positions = [], uvs = [], indices = [];
      for (let j = 0; j <= NY; j++) {
        const v = j / NY;
        for (let i = 0; i <= NX; i++) {
          const u = i / NX;
          const fold = Math.sin(u * Math.PI * 2.2) * 0.32 * u;
          const droop = -0.35 * u * u;
          positions.push(u * FLAG_W, FLAG_H / 2 - v * FLAG_H + droop * (0.6 + 0.4 * v), fold);
          uvs.push(u, 1 - v);
        }
      }
      for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
        const a = j * (NX + 1) + i, b = a + 1, c2 = a + (NX + 1), d = c2 + 1;
        indices.push(a, c2, b, b, c2, d);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      return geo;
    })();
    // Cloth for flags flying toward -x: mirror X, flip U so the logo stays
    // un-mirrored from the camera-facing (+z) side, reverse triangle winding,
    // and recompute normals so the front face is properly lit toward the camera.
    const flagClothGeoNeg = (() => {
      const g = flagClothGeo.clone();
      const p = g.getAttribute("position");
      const uv = g.getAttribute("uv");
      for (let i = 0; i < p.count; i++) {
        p.setX(i, -p.getX(i));
        uv.setX(i, 1 - uv.getX(i));
      }
      p.needsUpdate = true;
      uv.needsUpdate = true;
      const idx = g.getIndex();
      for (let i = 0; i < idx.count; i += 3) {
        const b = idx.getX(i + 1);
        idx.setX(i + 1, idx.getX(i + 2));
        idx.setX(i + 2, b);
      }
      idx.needsUpdate = true;
      g.computeVertexNormals();
      return g;
    })();
    // Shared dark woven flag field with a gold hem (matches the GULAG banners).
    const flagGround = (g, W, H) => {
      const grd = g.createLinearGradient(0, 0, 0, H);
      grd.addColorStop(0, "#16161c"); grd.addColorStop(0.55, "#0e0e13"); grd.addColorStop(1, "#08080b");
      g.fillStyle = grd; g.fillRect(0, 0, W, H);
      g.globalAlpha = 0.05; g.strokeStyle = "#ffffff"; g.lineWidth = 1;
      for (let y = 0; y < H; y += 3) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
      g.globalAlpha = 1;
      g.strokeStyle = "#e8b23a"; g.lineWidth = Math.max(6, H * 0.035);
      g.strokeRect(g.lineWidth, g.lineWidth, W - 2 * g.lineWidth, H - 2 * g.lineWidth);
    };
    // Solana: the existing /solana.png wordmark, centred and contained.
    const drawSolanaFlag = (g, W, H, state) => {
      flagGround(g, W, H);
      if (!state.img) return;
      const padX = W * 0.12, padY = H * 0.2;
      const scale = Math.min((W - padX * 2) / state.img.width, (H - padY * 2) / state.img.height);
      const dw = state.img.width * scale, dh = state.img.height * scale;
      g.drawImage(state.img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    };
    // pump.fun: ONLY the attached pill logo (/pumpfun.png, transparent
    // background), centred and contained. No wordmark.
    const drawPumpFlag = (g, W, H, state) => {
      flagGround(g, W, H);
      if (!state.img) return;
      const padX = W * 0.12, padY = H * 0.16;
      const scale = Math.min((W - padX * 2) / state.img.width, (H - padY * 2) / state.img.height);
      const dw = state.img.width * scale, dh = state.img.height * scale;
      g.drawImage(state.img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    };
    const flagMat = (paint) => {
      const CW = Math.round(FLAG_W * 64), CH = Math.round(FLAG_H * 64);
      const c = document.createElement("canvas"); c.width = CW; c.height = CH;
      const g = c.getContext("2d");
      const state = { img: null };
      const tex = new THREE.CanvasTexture(c);
      tex.anisotropy = 4;
      const repaint = () => { paint(g, CW, CH, state); tex.needsUpdate = true; };
      paint(g, CW, CH, state);
      // Emissive lift keeps the dark field and logos readable under the night
      // lighting, like the banners' own emissive cloth.
      const mat = new THREE.MeshLambertMaterial({
        map: tex, emissive: 0xffffff, emissiveMap: tex,
        emissiveIntensity: 0.35, side: THREE.DoubleSide,
      });
      return { mat, state, repaint };
    };
    const solFlag = flagMat(drawSolanaFlag);
    const pumpFlag = flagMat(drawPumpFlag);
    const solImg = new Image();
    solImg.onload = () => { solFlag.state.img = solImg; solFlag.repaint(); };
    solImg.src = "/solana.png";
    const pumpImg = new Image();
    pumpImg.onload = () => { pumpFlag.state.img = pumpImg; pumpFlag.repaint(); };
    pumpImg.src = "/pumpfun.png";

    // Place a flag on `wall` at `along`. The pole stands on the wall top and the
    // cloth flies along the wall in direction `dir`. Each flag is yawed ~20deg
    // so its front face turns toward the isometric camera (+x/+z side).
    const placeFlag = (wall, along, flag, dir = 1) => {
      const grp = new THREE.Group();
      const pole = new THREE.Mesh(flagPoleGeo, [postMat, goldMat]);
      grp.add(pole);
      const cloth = new THREE.Mesh(dir < 0 ? flagClothGeoNeg : flagClothGeo, flag.mat);
      cloth.position.set(dir * 0.2, FLAG_POLE_H - 0.35 - FLAG_H / 2, 0);
      grp.add(cloth);
      [pole, cloth].forEach((m) => { m.castShadow = false; m.receiveShadow = false; });
      if (wall === "north") { grp.position.set(along, WALL_LOW, -WMID); grp.rotation.y = 0; }
      else { grp.position.set(-WMID, WALL_LOW, along); grp.rotation.y = Math.PI / 2; } // west
      rampart.add(grp);
    };
    // One Solana flag (north) and one pump.fun flag (west), a symmetric pair on
    // the two camera-facing far walls. The Solana flag stands where the old
    // Solana banner hung (north, along 15). Each cloth flies AWAY from the
    // centre banner toward its corner tower: GULAG is on west along 0 and
    // NO ONE ESCAPES on north along -14, so both flags sit clear of them.
    placeFlag("north", 16, solFlag, 1);
    placeFlag("west", 22, pumpFlag, 1);


    scene.add(rampart);
  }

  // -- Snow -----------------------------------------------------------------
  const SNOW_COUNT = 1400, SNOW_AREA = 48, SNOW_TOP = 30;
  const snowGeo = new THREE.BufferGeometry();
  const snowPos = new Float32Array(SNOW_COUNT * 3);
  const snowVel = new Float32Array(SNOW_COUNT);
  const snowPhase = new Float32Array(SNOW_COUNT);
  for (let i = 0; i < SNOW_COUNT; i++) {
    snowPos[i * 3] = (Math.random() - 0.5) * SNOW_AREA;
    snowPos[i * 3 + 1] = Math.random() * SNOW_TOP;
    snowPos[i * 3 + 2] = (Math.random() - 0.5) * SNOW_AREA;
    snowVel[i] = 2 + Math.random() * 3;
    snowPhase[i] = Math.random() * Math.PI * 2;
  }
  snowGeo.setAttribute("position", new THREE.BufferAttribute(snowPos, 3));
  function makeFlake() {
    const c = document.createElement("canvas");
    c.width = c.height = 32;
    const ctx = c.getContext("2d");
    const g = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.45, "rgba(255,255,255,0.85)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 32, 32);
    return new THREE.CanvasTexture(c);
  }
  const snow = new THREE.Points(snowGeo, new THREE.PointsMaterial({
    size: 0.34, map: makeFlake(), transparent: true, depthWrite: false, opacity: 0.9, sizeAttenuation: true
  }));
  scene.add(snow);

  // -- Drifting cloud shadows -------------------------------------------------
  // Three soft dark blobs sliding slowly across the floor, as if clouds were
  // passing over the winter sun. Per frame this is just three position adds.
  const cloudShadows = [];
  {
    const cc = document.createElement("canvas");
    cc.width = cc.height = 128;
    const cx = cc.getContext("2d");
    // Lumpy silhouette: several overlapping soft blobs
    for (let i = 0; i < 7; i++) {
      const bx = 30 + Math.random() * 68, by = 42 + Math.random() * 44, br = 16 + Math.random() * 20;
      const g = cx.createRadialGradient(bx, by, 0, bx, by, br);
      g.addColorStop(0, "rgba(0,0,0,0.5)");
      g.addColorStop(1, "rgba(0,0,0,0)");
      cx.fillStyle = g;
      cx.fillRect(0, 0, 128, 128);
    }
    const ctex = new THREE.CanvasTexture(cc);
    for (let i = 0; i < 2; i++) {
      const w = 18 + i * 8;
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, w * 0.75),
        new THREE.MeshBasicMaterial({ map: ctex, transparent: true, opacity: 0.1, depthWrite: false })
      );
      m.rotation.x = -Math.PI / 2;
      m.rotation.z = Math.random() * Math.PI * 2;
      // Above the river plane (0.05) so water darkens too, below the fish (0.09)
      m.position.set((Math.random() - 0.5) * MAP_WORLD, 0.068 + i * 0.004, (Math.random() - 0.5) * MAP_WORLD);
      m.renderOrder = 1;
      scene.add(m);
      cloudShadows.push({ mesh: m, vx: 0.55 + Math.random() * 0.5, vz: 0.2 + Math.random() * 0.35 });
    }
  }

  // -- Marker ---------------------------------------------------------------
  const marker = new THREE.Group();
  const markerFill = new THREE.Mesh(new THREE.PlaneGeometry(TILE, TILE), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false }));
  const markerEdge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(TILE, TILE)), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0 }));
  marker.add(markerFill, markerEdge);
  marker.rotation.x = -Math.PI / 2;
  marker.position.y = 0.02;
  scene.add(marker);
  let markerLife = 0;

  // Frag range ring — shown when frag weapon is active
  const fragRing = new THREE.Mesh(
    new THREE.RingGeometry(WEAPONS.frag.range - 0.18, WEAPONS.frag.range + 0.18, 72),
    new THREE.MeshBasicMaterial({ color: 0xff8833, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false })
  );
  fragRing.rotation.x = -Math.PI / 2;
  fragRing.position.y = 0.09;
  fragRing.visible = false;
  scene.add(fragRing);
  function setMarker(x, z, fillCol, edgeCol) {
    marker.position.set(x, 0.02, z);
    markerFill.material.color.setHex(fillCol);
    markerEdge.material.color.setHex(edgeCol);
    markerLife = 1;
  }

  // -- Fighters -------------------------------------------------------------
  function box(w, h, d, color) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0.05 }));
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  }
  // Matte world props (trees, snow caps, stone merlons) skip PBR; fighters keep
  // MeshStandardMaterial via box() so skins stay unchanged.
  function matteBox(w, h, d, color) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color }));
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  }
  function limb(w, h, d, color) {
    const pivot = new THREE.Group();
    const mesh = box(w, h, d, color);
    mesh.position.y = -h / 2;
    pivot.add(mesh);
    pivot.mesh = mesh;
    return pivot;
  }
  // Gold "GULAG" patch printed on the gi chest. One texture per fighter so
  // disposeObject3D can release it without pulling it out from under others.
  function makeChestLabelTex() {
    const c = document.createElement("canvas");
    c.width = 128; c.height = 64;
    const x = c.getContext("2d");
    x.fillStyle = "#e8b430";
    x.font = "bold 32px Arial, sans-serif";
    x.textAlign = "center";
    x.textBaseline = "middle";
    x.fillText("GULAG", 64, 34);
    return new THREE.CanvasTexture(c);
  }
  // glowColor (optional hex) turns the blade into the knight's glowing sword.
  function makeSword(glowColor) {
    const s = new THREE.Group();
    const blade = box(0.1, 0.06, 0.95, 0xc9d2da); blade.position.set(0, 0, 0.55);
    if (glowColor != null) {
      blade.material.dispose();
      blade.material = new THREE.MeshStandardMaterial({ color: 0xffd75e, emissive: glowColor, emissiveIntensity: 0.85, roughness: 0.4, metalness: 0.3 });
    }
    const guard = box(0.34, 0.08, 0.09, glowColor != null ? 0x1a1a1e : 0x3a3f45); guard.position.set(0, 0, 0.05);
    const grip = box(0.09, 0.09, 0.26, glowColor != null ? 0x1a1a1e : 0x6b4a2a); grip.position.set(0, 0, -0.14);
    s.add(blade, guard, grip);
    s.position.set(0, -0.8, 0.05);
    s.rotation.x = -0.15;
    return s;
  }
  function makePistol() {
    const g = new THREE.Group();
    const body = box(0.12, 0.18, 0.3, 0x2a2e33); body.position.set(0, 0, 0.04);
    const barrel = box(0.09, 0.1, 0.32, 0x16181c); barrel.position.set(0, 0.04, 0.26);
    const grip = box(0.11, 0.22, 0.12, 0x3a2a1a); grip.position.set(0, -0.16, -0.06); grip.rotation.x = 0.35;
    g.add(body, barrel, grip);
    g.position.set(0, -0.78, 0.08);
    g.rotation.x = -0.05;
    return g;
  }
  function makeSniper() {
    const g = new THREE.Group();
    const body   = box(0.10, 0.12, 0.50, 0x1a1c22); body.position.set(0,     0,     0.15);
    const barrel = box(0.06, 0.06, 0.50, 0x0d0f12); barrel.position.set(0,   0.02,  0.52);
    const stock  = box(0.10, 0.10, 0.28, 0x5c3d1e); stock.position.set(0,    0,    -0.22);
    const cheek  = box(0.10, 0.06, 0.16, 0x5c3d1e); cheek.position.set(0,    0.08, -0.14);
    const scope  = box(0.07, 0.07, 0.30, 0x111418); scope.position.set(0,    0.12,  0.10);
    const lens   = box(0.07, 0.07, 0.04, 0x1e3a4a); lens.position.set(0,     0.12,  0.28);
    const grip   = box(0.10, 0.18, 0.10, 0x2a2e33); grip.position.set(0,    -0.10,  0.05); grip.rotation.x = 0.35;
    g.add(body, barrel, stock, cheek, scope, lens, grip);
    g.position.set(-0.05, -0.82, 0.05);
    g.rotation.x = -0.08;
    return g;
  }
  function makeGrenade() {
    const g = new THREE.Group();
    // Same dark shell as the thrown projectile in fireGrenade(), hand-sized
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(0.17, 8, 6),
      new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.8, metalness: 0.15 })
    );
    body.castShadow = true;
    const cap = box(0.11, 0.09, 0.11, 0x3a3f45); cap.position.y = 0.18;
    const lever = box(0.05, 0.18, 0.05, 0x8a8f96); lever.position.set(0.08, 0.12, 0.06); lever.rotation.x = 0.5;
    const pin = new THREE.Mesh(
      new THREE.TorusGeometry(0.06, 0.016, 6, 10),
      new THREE.MeshStandardMaterial({ color: 0xb8b0a0, roughness: 0.5, metalness: 0.6 })
    );
    pin.position.set(-0.09, 0.19, 0);
    g.add(body, cap, lever, pin);
    g.position.set(0, -0.8, 0.14);
    return g;
  }
  function makeBar(barColor) {
    const el = document.createElement("div");
    el.className = "bar game-ui";
    const name = document.createElement("div"); name.className = "bar-name";
    const level = document.createElement("div"); level.className = "bar-level";
    const track = document.createElement("div"); track.className = "bar-track";
    const fill = document.createElement("div"); fill.className = "bar-fill";
    fill.style.background = barColor;
    track.appendChild(fill);
    el.append(name, level, track);
    document.body.appendChild(el);
    return { el, name, level, fill, color: barColor };
  }
  // Body builders. Both return the same contract — the animated limb pivots,
  // the nodes to hang off the fighter group, and the material map recolored by
  // recolorFighter — so a fighter can swap styles in place via applyBody().
  function buildMartialBody(P) {
    // Legs — gi pants with gold ankle cuffs and bare feet
    const legL = limb(0.36, 0.68, 0.36, P.pants), legR = limb(0.36, 0.68, 0.36, P.pants);
    legL.position.set(-0.22, 0.94, 0); legR.position.set(0.22, 0.94, 0);
    const cuffL = box(0.38, 0.10, 0.38, P.trim); cuffL.position.y = -0.73;
    const cuffR = box(0.38, 0.10, 0.38, P.trim); cuffR.position.y = -0.73;
    const footL = box(0.34, 0.16, 0.52, P.skin); footL.position.set(0, -0.86, 0.09);
    const footR = box(0.34, 0.16, 0.52, P.skin); footR.position.set(0, -0.86, 0.09);
    legL.add(cuffL, footL); legR.add(cuffR, footR);
    // Torso — sleeveless gi vest
    const torso = box(1.0, 1.0, 0.58, P.gi); torso.position.y = 1.42;
    // Vest shoulder straps sitting on the torso top
    const shlL = box(0.32, 0.12, 0.58, P.gi); shlL.position.set(-0.36, 1.97, 0);
    const shlR = box(0.32, 0.12, 0.58, P.gi); shlR.position.set( 0.36, 1.97, 0);
    // Open collar: bare chest in a gold-trimmed V
    const chest = box(0.30, 0.36, 0.06, P.skin); chest.position.set(0, 1.73, 0.28);
    const vTrimL = box(0.08, 0.66, 0.05, P.trim); vTrimL.position.set(-0.175, 1.64, 0.285); vTrimL.rotation.z =  0.52;
    const vTrimR = box(0.08, 0.66, 0.05, P.trim); vTrimR.position.set( 0.175, 1.64, 0.285); vTrimR.rotation.z = -0.52;
    // Gold edging down the armholes
    const aTrimL = box(0.06, 0.94, 0.05, P.trim); aTrimL.position.set(-0.47, 1.42, 0.285);
    const aTrimR = box(0.06, 0.94, 0.05, P.trim); aTrimR.position.set( 0.47, 1.42, 0.285);
    // "GULAG" chest label
    const labelTex = makeChestLabelTex();
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(0.22, 0.11),
      new THREE.MeshBasicMaterial({ map: labelTex, transparent: true, depthWrite: false })
    );
    label.position.set(0.335, 1.70, 0.33);
    label.renderOrder = 2;
    // Gold sash with knot and hanging straps
    const belt = box(1.04, 0.14, 0.62, P.trim); belt.position.y = 0.96;
    const knot = box(0.20, 0.16, 0.10, P.pants); knot.position.set(0, 0.95, 0.34);
    const strapL = box(0.09, 0.32, 0.06, P.pants); strapL.position.set(-0.10, 0.74, 0.32); strapL.rotation.z =  0.12;
    const strapR = box(0.09, 0.32, 0.06, P.pants); strapR.position.set( 0.10, 0.74, 0.32); strapR.rotation.z = -0.12;
    const tipL = box(0.09, 0.07, 0.065, P.trim); tipL.position.set(-0.12, 0.585, 0.32);
    const tipR = box(0.09, 0.07, 0.065, P.trim); tipR.position.set( 0.12, 0.585, 0.32);
    // Arms — bare, with fingerless gloves and gold wristbands
    const armL = limb(0.28, 0.58, 0.28, P.skin), armR = limb(0.28, 0.58, 0.28, P.skin);
    armL.position.set(-0.64, 1.68, 0); armR.position.set(0.64, 1.68, 0);
    const wristL = box(0.30, 0.06, 0.30, P.trim); wristL.position.y = -0.60;
    const wristR = box(0.30, 0.06, 0.30, P.trim); wristR.position.y = -0.60;
    const gloveL = box(0.30, 0.22, 0.30, P.gi); gloveL.position.y = -0.73;
    const gloveR = box(0.30, 0.22, 0.30, P.gi); gloveR.position.y = -0.73;
    armL.add(wristL, gloveL); armR.add(wristR, gloveR);
    // Head — bare face, headband with gold stripe and tails, spiky hair
    const head = box(0.58, 0.46, 0.54, P.skin); head.position.y = 2.18;
    const faceInk = new THREE.MeshStandardMaterial({ color: 0x14100c, roughness: 0.85, metalness: 0.05 });
    const eyeL = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.06, 0.03), faceInk); eyeL.position.set(-0.13, 2.20, 0.275);
    const eyeR = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.06, 0.03), faceInk); eyeR.position.set( 0.13, 2.20, 0.275);
    const browL = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.045, 0.03), faceInk); browL.position.set(-0.135, 2.27, 0.275); browL.rotation.z = -0.18;
    const browR = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.045, 0.03), faceInk); browR.position.set( 0.135, 2.27, 0.275); browR.rotation.z =  0.18;
    const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.03, 0.02), faceInk); mouth.position.set(0, 2.06, 0.275);
    const band = box(0.62, 0.12, 0.58, P.hair); band.position.y = 2.36;
    const bandStripe = box(0.64, 0.05, 0.60, P.trim); bandStripe.position.y = 2.31;
    const tailA = box(0.07, 0.26, 0.07, P.trim); tailA.position.set(-0.34, 2.18, -0.14); tailA.rotation.z = -0.25; tailA.rotation.x = 0.2;
    const tailB = box(0.07, 0.20, 0.07, P.trim); tailB.position.set(-0.40, 2.10, -0.06); tailB.rotation.z = -0.45;
    const hairCap = box(0.64, 0.20, 0.60, P.hair); hairCap.position.y = 2.50;
    const hairBack = box(0.60, 0.26, 0.14, P.hair); hairBack.position.set(0, 2.26, -0.30);
    const spikes = [
      [-0.18, 2.64, -0.05, 0.20], [0.14, 2.66, 0.08, 0.18], [0.02, 2.68, -0.14, 0.20],
      [0.27, 2.61, -0.02, 0.16], [-0.06, 2.64, 0.17, 0.16], [-0.27, 2.61, 0.09, 0.16]
    ].map(([x, y, z, s]) => { const sp = box(s, s, s, P.hair); sp.position.set(x, y, z); return sp; });
    return {
      legL, legR, armL, armR,
      nodes: [
        legL, legR, torso, shlL, shlR, chest, vTrimL, vTrimR, aTrimL, aTrimR, label,
        belt, knot, strapL, strapR, tipL, tipR, armL, armR,
        head, eyeL, eyeR, browL, browR, mouth, band, bandStripe, tailA, tailB, hairCap, hairBack, ...spikes
      ],
      parts: {
        skin: [head.material, chest.material, armL.mesh.material, armR.mesh.material, footL.material, footR.material],
        gi: [torso.material, shlL.material, shlR.material, gloveL.material, gloveR.material],
        trim: [vTrimL.material, vTrimR.material, aTrimL.material, aTrimR.material, belt.material, tipL.material, tipR.material,
               bandStripe.material, tailA.material, tailB.material, cuffL.material, cuffR.material, wristL.material, wristR.material],
        pants: [legL.mesh.material, legR.mesh.material, knot.material, strapL.material, strapR.material],
        hair: [band.material, hairCap.material, hairBack.material, ...spikes.map((sp) => sp.material)]
      }
    };
  }
  // Procedural canvas maps for the ape skins (degentx, degenty). Each body
  // owns its textures so disposeObject3D can free them with the fighter that
  // created them.
  function makeCanvasTex(size, paint) {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    paint(c.getContext("2d"), size);
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    return tex;
  }
  function paintDiamonds(x, size) {
    x.fillStyle = "#f4f6f8";
    x.fillRect(0, 0, size, size);
    for (let i = 0; i < 90; i++) {
      const px = Math.random() * size, py = Math.random() * size;
      const r = 1.2 + Math.random() * 2.4;
      const g = 210 + Math.floor(Math.random() * 45);
      x.fillStyle = `rgb(${g},${g + 2},${Math.min(255, g + 8)})`;
      x.beginPath(); x.arc(px, py, r, 0, Math.PI * 2); x.fill();
      x.fillStyle = "rgba(255,255,255,0.9)";
      x.fillRect(px - 0.6, py - 0.6, 1.2, 1.2);
    }
    for (let i = 0; i < 28; i++) {
      const px = Math.random() * size, py = Math.random() * size;
      x.fillStyle = Math.random() > 0.5 ? "#ffffff" : "#cfd6de";
      x.fillRect(px, py, 1, 3);
      x.fillRect(px - 1, py + 1, 3, 1);
    }
  }
  function paintFingerprint(x, size) {
    x.fillStyle = "#d5d8de";
    x.fillRect(0, 0, size, size);
    x.strokeStyle = "#8b9098";
    x.lineWidth = 1;
    for (let i = 0; i < 9; i++) {
      x.beginPath();
      x.ellipse(size * 0.5, size * 0.55, 4 + i * 2.4, 6 + i * 2.6, 0.2, 0.2, Math.PI * 1.7);
      x.stroke();
    }
    x.strokeStyle = "#eef1f4";
    for (let y = 2; y < size; y += 3) {
      x.beginPath(); x.moveTo(0, y); x.lineTo(size, y + 1); x.stroke();
    }
  }
  function paintGlitchLabel(x, size) {
    const colors = ["#ff3b6b", "#ffd23b", "#3bff8a", "#3bc8ff", "#b43bff", "#ffffff", "#111111"];
    const cell = size / 8;
    for (let cy = 0; cy < 8; cy++) for (let cx = 0; cx < 8; cx++) {
      x.fillStyle = colors[(cx * 3 + cy * 5 + ((cx * cy) % 3)) % colors.length];
      x.fillRect(cx * cell, cy * cell, cell, cell);
    }
    x.fillStyle = "rgba(255,255,255,0.35)";
    x.fillRect(0, size * 0.35, size, 2);
    x.fillStyle = "rgba(0,0,0,0.35)";
    x.fillRect(size * 0.2, 0, 2, size);
  }
  function paintIridescent(x, size) {
    const bands = ["#1a1020", "#3d1a4a", "#1a3d2a", "#14283d", "#4a1020", "#2a1840", "#0e2a22"];
    for (let y = 0; y < size; y++) {
      x.fillStyle = bands[Math.floor(y / (size / bands.length)) % bands.length];
      x.fillRect(0, y, size, 1);
    }
    for (let i = 0; i < 18; i++) {
      x.fillStyle = ["#5dff9a", "#c46bff", "#4db7ff", "#c42848"][i % 4];
      x.globalAlpha = 0.55;
      x.fillRect(Math.random() * size, Math.random() * size, 2 + Math.random() * 6, 1 + Math.random() * 3);
    }
    x.globalAlpha = 1;
  }
  const DIAMOND_TILE = 0.55;
  function diamondUv(mesh, w, h, d, tex) {
    const uv = mesh.geometry.attributes.uv;
    [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]].forEach(([fu, fv], f) => {
      const ou = Math.random(), ov = Math.random();
      for (let i = f * 4; i < f * 4 + 4; i++) {
        uv.setXY(i, ou + uv.getX(i) * fu / DIAMOND_TILE, ov + uv.getY(i) * fv / DIAMOND_TILE);
      }
    });
    mesh.material.map = tex;
    mesh.material.metalness = 0.38;
    mesh.material.roughness = 0.32;
    mesh.material.needsUpdate = true;
    return mesh;
  }
  function paintMosaic(x, size) {
    x.fillStyle = "#0614c8";
    x.fillRect(0, 0, size, size);
    // Neon mosaic covering nearly every cell so the suit reads as color pixels
    // from gameplay camera distance. A few cobalt gaps keep the royal-blue base.
    const colors = ["#ff2d9a", "#ff7a1a", "#3dffb0", "#111111", "#ff4ec8", "#7cff6a", "#ff9a3c", "#00e5ff", "#1a28ff", "#ff2d9a", "#ff7a1a", "#3dffb0"];
    const cell = 8;
    for (let py = 0; py < size; py += cell) {
      for (let px = 0; px < size; px += cell) {
        const n = (px * 13 + py * 7 + ((px * py) % 17) + ((px ^ py) * 5)) % 13;
        if (n === 0) continue;
        x.fillStyle = colors[n % colors.length];
        x.fillRect(px, py, cell, cell);
      }
    }
  }
  function paintCamo(x, size) {
    x.fillStyle = "#6b4423";
    x.fillRect(0, 0, size, size);
    const speck = ["#3d2614", "#8a5a32", "#c4a06a", "#2a1a0c", "#a07040"];
    for (let i = 0; i < 80; i++) {
      x.fillStyle = speck[i % speck.length];
      x.fillRect((i * 11) % size, (i * 17) % size, 2 + (i % 3), 2 + ((i * 3) % 3));
    }
  }
  function paintLens(x, size) {
    x.fillStyle = "#6a1018";
    x.fillRect(0, 0, size, size);
    for (let i = 0; i < 40; i++) {
      x.fillStyle = i % 2 ? "#3a080c" : "#8a1820";
      x.fillRect((i * 7) % size, (i * 11) % size, 2, 2);
    }
  }
  function paintSprayCan(x, size) {
    x.fillStyle = "#0a0a0c";
    x.fillRect(0, 0, size, size);
    x.strokeStyle = "#39ff14";
    x.lineWidth = 1.4;
    for (let i = 0; i < 14; i++) {
      x.beginPath();
      x.moveTo((i * 9) % size, 0);
      x.lineTo(((i * 9) + 10) % size, size);
      x.stroke();
    }
    x.fillStyle = "#7cff3a";
    for (let i = 0; i < 22; i++) {
      x.fillRect((i * 5) % size, (i * 8) % size, 2, 3);
    }
    x.fillStyle = "#c42828";
    x.fillRect(0, size - 6, size, 4);
  }
  const MOSAIC_TILE = 0.50;
  function mosaicUv(mesh, w, h, d, tex) {
    const uv = mesh.geometry.attributes.uv;
    [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]].forEach(([fu, fv], f) => {
      const ou = ((w * 7 + h * 3 + f) % 10) / 10, ov = ((d * 5 + f * 2) % 10) / 10;
      for (let i = f * 4; i < f * 4 + 4; i++) {
        uv.setXY(i, ou + uv.getX(i) * fu / MOSAIC_TILE, ov + uv.getY(i) * fv / MOSAIC_TILE);
      }
    });
    // Color stays white so the canvas map shows true neon hues. emissiveMap
    // lets those same pixels glow under arena lighting. keepEmissive stops
    // setFighterBright from copying the white material color into emissive,
    // which washed the whole suit to solid white in gameplay.
    mesh.material.map = tex;
    mesh.material.emissiveMap = tex;
    mesh.material.color.setHex(0xffffff);
    mesh.material.emissive.setHex(0xffffff);
    mesh.material.emissiveIntensity = 0.38;
    mesh.material.metalness = 0.08;
    mesh.material.roughness = 0.72;
    mesh.material.userData.keepEmissive = true;
    mesh.material.needsUpdate = true;
    return mesh;
  }

  // Style "2": black/gold armored knight — gold-piped helmet with glowing eyes
  // and smile, pauldrons, centered GULAG chest plate, belted tabard, gauntlets.
  function buildKnightBody(P) {
    // Glowing gold face features. recolorFighter re-tints emissive for
    // materials flagged userData.glow so they follow the trim color.
    const glow = new THREE.MeshStandardMaterial({ color: P.trim, emissive: P.trim, emissiveIntensity: 0.9, roughness: 0.5, metalness: 0.1 });
    glow.userData.glow = true;
    const glowBox = (w, h, d, x, y, z) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), glow);
      m.position.set(x, y, z);
      return m;
    };
    // Legs — armored, knee trim, boots with a gold square on the front
    const legL = limb(0.36, 0.94, 0.36, P.pants), legR = limb(0.36, 0.94, 0.36, P.pants);
    legL.position.set(-0.22, 0.94, 0); legR.position.set(0.22, 0.94, 0);
    const legTrims = [], boots = [], bootSquares = [];
    for (const leg of [legL, legR]) {
      const knee = box(0.38, 0.06, 0.38, P.trim); knee.position.y = -0.42;
      const boot = box(0.40, 0.24, 0.48, P.pants); boot.position.set(0, -0.82, 0.05);
      const bootTrim = box(0.42, 0.05, 0.50, P.trim); bootTrim.position.set(0, -0.71, 0.05);
      const square = glowBox(0.14, 0.10, 0.03, 0, -0.84, 0.29);
      leg.add(knee, boot, bootTrim, square);
      legTrims.push(knee.material, bootTrim.material); boots.push(boot.material); bootSquares.push(square);
    }
    // Torso — armor plate with gold piping and centered GULAG
    const torso = box(1.0, 1.0, 0.58, P.gi); torso.position.y = 1.42;
    const pipeL = box(0.06, 1.0, 0.05, P.trim); pipeL.position.set(-0.28, 1.42, 0.29);
    const pipeR = box(0.06, 1.0, 0.05, P.trim); pipeR.position.set( 0.28, 1.42, 0.29);
    const collar = box(0.62, 0.06, 0.05, P.trim); collar.position.set(0, 1.89, 0.29);
    const labelTex = makeChestLabelTex();
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(0.34, 0.17),
      new THREE.MeshBasicMaterial({ map: labelTex, transparent: true, depthWrite: false })
    );
    label.position.set(0, 1.66, 0.33);
    label.renderOrder = 2;
    // Pauldrons with a gold top plate
    const shlL = box(0.36, 0.28, 0.52, P.gi); shlL.position.set(-0.68, 1.88, 0);
    const shlR = box(0.36, 0.28, 0.52, P.gi); shlR.position.set( 0.68, 1.88, 0);
    const shlTopL = box(0.40, 0.06, 0.56, P.trim); shlTopL.position.set(-0.68, 2.04, 0);
    const shlTopR = box(0.40, 0.06, 0.56, P.trim); shlTopR.position.set( 0.68, 2.04, 0);
    // Belt — dark with a gold buckle and edge lines
    const belt = box(1.06, 0.14, 0.64, P.pants); belt.position.y = 0.96;
    const beltTop = box(1.07, 0.03, 0.65, P.trim); beltTop.position.y = 1.04;
    const beltBot = box(1.07, 0.03, 0.65, P.trim); beltBot.position.y = 0.88;
    const buckle = box(0.20, 0.12, 0.05, P.trim); buckle.position.set(0, 0.96, 0.335);
    // Tabard — long front/back skirt panels with gold hem and edges
    const tabardMats = [], tabardTrims = [], tabardNodes = [];
    for (const zc of [0.26, -0.26]) {
      const panel = box(0.72, 0.55, 0.10, P.gi); panel.position.set(0, 0.62, zc);
      const hem = box(0.74, 0.06, 0.12, P.trim); hem.position.set(0, 0.37, zc);
      const edgeL = box(0.05, 0.55, 0.11, P.trim); edgeL.position.set(-0.36, 0.62, zc);
      const edgeR = box(0.05, 0.55, 0.11, P.trim); edgeR.position.set( 0.36, 0.62, zc);
      tabardNodes.push(panel, hem, edgeL, edgeR);
      tabardMats.push(panel.material); tabardTrims.push(hem.material, edgeL.material, edgeR.material);
    }
    // Arms — armored, gauntlets with gold cuffs
    const armL = limb(0.28, 0.52, 0.28, P.gi), armR = limb(0.28, 0.52, 0.28, P.gi);
    armL.position.set(-0.64, 1.68, 0); armR.position.set(0.64, 1.68, 0);
    const cuffL = box(0.36, 0.06, 0.36, P.trim); cuffL.position.y = -0.53;
    const cuffR = box(0.36, 0.06, 0.36, P.trim); cuffR.position.y = -0.53;
    const gauntL = box(0.34, 0.28, 0.34, P.gi); gauntL.position.y = -0.70;
    const gauntR = box(0.34, 0.28, 0.34, P.gi); gauntR.position.y = -0.70;
    armL.add(cuffL, gauntL); armR.add(cuffR, gauntR);
    // Helmet — gold cross over the crown, framed dark face, side pads
    const helm = box(0.66, 0.58, 0.60, P.hair); helm.position.y = 2.28;
    const crossFB = box(0.10, 0.05, 0.62, P.trim); crossFB.position.y = 2.585;
    const crossLR = box(0.68, 0.05, 0.10, P.trim); crossLR.position.y = 2.585;
    const brow = box(0.10, 0.16, 0.05, P.trim); brow.position.set(0, 2.50, 0.29);
    const face = box(0.46, 0.36, 0.05, P.skin); face.position.set(0, 2.21, 0.305);
    const frameT = box(0.52, 0.04, 0.06, P.trim); frameT.position.set(0, 2.41, 0.305);
    const frameB = box(0.52, 0.04, 0.06, P.trim); frameB.position.set(0, 2.01, 0.305);
    const frameL = box(0.04, 0.44, 0.06, P.trim); frameL.position.set(-0.25, 2.21, 0.305);
    const frameR = box(0.04, 0.44, 0.06, P.trim); frameR.position.set( 0.25, 2.21, 0.305);
    const earL = box(0.10, 0.26, 0.26, P.hair); earL.position.set(-0.37, 2.22, 0);
    const earR = box(0.10, 0.26, 0.26, P.hair); earR.position.set( 0.37, 2.22, 0);
    const earTopL = box(0.11, 0.04, 0.28, P.trim); earTopL.position.set(-0.37, 2.37, 0);
    const earTopR = box(0.11, 0.04, 0.28, P.trim); earTopR.position.set( 0.37, 2.37, 0);
    // Glowing eyes and pixel smile
    const eyeL = glowBox(0.11, 0.06, 0.03, -0.12, 2.27, 0.34);
    const eyeR = glowBox(0.11, 0.06, 0.03,  0.12, 2.27, 0.34);
    const smile = glowBox(0.16, 0.035, 0.03, 0, 2.09, 0.34);
    const smileL = glowBox(0.035, 0.05, 0.03, -0.10, 2.115, 0.34);
    const smileR = glowBox(0.035, 0.05, 0.03,  0.10, 2.115, 0.34);
    return {
      legL, legR, armL, armR,
      nodes: [
        legL, legR, torso, pipeL, pipeR, collar, label, shlL, shlR, shlTopL, shlTopR,
        belt, beltTop, beltBot, buckle, ...tabardNodes, armL, armR,
        helm, crossFB, crossLR, brow, face, frameT, frameB, frameL, frameR,
        earL, earR, earTopL, earTopR, eyeL, eyeR, smile, smileL, smileR
      ],
      parts: {
        skin: [face.material],
        gi: [torso.material, shlL.material, shlR.material, armL.mesh.material, armR.mesh.material,
             gauntL.material, gauntR.material, ...tabardMats],
        trim: [glow, pipeL.material, pipeR.material, collar.material, shlTopL.material, shlTopR.material,
               beltTop.material, beltBot.material, buckle.material, cuffL.material, cuffR.material,
               crossFB.material, crossLR.material, brow.material, frameT.material, frameB.material,
               frameL.material, frameR.material, earTopL.material, earTopR.material, ...legTrims, ...tabardTrims],
        pants: [legL.mesh.material, legR.mesh.material, belt.material, ...boots],
        hair: [helm.material, earL.material, earR.material]
      }
    };
  }
  // Style "3": degentx — diamond-white ape in a rhinestone suit, matte grey
  // face, iridescent spiked crown, fingerprint right hand and glitch-label
  // bottle. Built in the same voxel pipeline as the other fighters so it
  // walks, attacks and holds weapons with the shared limb pivots.
  function buildDegentxBody(P) {
    const diamonds = makeCanvasTex(64, paintDiamonds);
    const suit = (w, h, d, color) => diamondUv(box(w, h, d, color), w, h, d, diamonds);
    const suitLimb = (w, h, d, color) => {
      const l = limb(w, h, d, color);
      diamondUv(l.mesh, w, h, d, diamonds);
      return l;
    };
    const grey = (w, h, d) => {
      const m = box(w, h, d, P.skin);
      m.material.roughness = 0.92;
      m.material.metalness = 0.02;
      return m;
    };

    // Legs — diamond trousers and pale dress shoes
    const legL = suitLimb(0.36, 0.70, 0.36, P.pants), legR = suitLimb(0.36, 0.70, 0.36, P.pants);
    legL.position.set(-0.22, 0.94, 0); legR.position.set(0.22, 0.94, 0);
    const shoeL = box(0.36, 0.16, 0.54, 0xe8eaee); shoeL.position.set(0, -0.86, 0.09);
    const shoeR = box(0.36, 0.16, 0.54, 0xe8eaee); shoeR.position.set(0, -0.86, 0.09);
    shoeL.material.metalness = 0.4; shoeL.material.roughness = 0.3;
    shoeR.material.metalness = 0.4; shoeR.material.roughness = 0.3;
    legL.add(shoeL); legR.add(shoeR);

    // Jacket — broad diamond body, padded shoulders, skirt over the hips
    const torso = suit(1.08, 1.02, 0.62, P.gi); torso.position.y = 1.42;
    const skirt = suit(1.08, 0.28, 0.64, P.gi); skirt.position.y = 0.80;
    const padL = suit(0.34, 0.20, 0.40, P.gi); padL.position.set(-0.68, 1.90, 0);
    const padR = suit(0.34, 0.20, 0.40, P.gi); padR.position.set( 0.68, 1.90, 0);
    // Solid black V-neck, diamond lapels, pocket square on the left chest
    const shirt = box(0.34, 0.52, 0.05, 0x070709); shirt.position.set(0, 1.66, 0.30);
    const vL = box(0.10, 0.58, 0.04, 0x070709); vL.position.set(-0.12, 1.64, 0.315); vL.rotation.z =  0.38;
    const vR = box(0.10, 0.58, 0.04, 0x070709); vR.position.set( 0.12, 1.64, 0.315); vR.rotation.z = -0.38;
    const lapelL = suit(0.16, 0.62, 0.05, P.gi); lapelL.position.set(-0.22, 1.66, 0.325); lapelL.rotation.z =  0.28;
    const lapelR = suit(0.16, 0.62, 0.05, P.gi); lapelR.position.set( 0.22, 1.66, 0.325); lapelR.rotation.z = -0.28;
    const pocket = box(0.16, 0.05, 0.04, 0xf7f8fa); pocket.position.set(-0.32, 1.70, 0.33);
    const pocketPeak = box(0.06, 0.07, 0.04, 0xffffff); pocketPeak.position.set(-0.32, 1.75, 0.33);

    // Arms — diamond sleeves. Left hand matches the suit; right hand is the
    // silver fingerprint grip holding the bottle.
    const armL = suitLimb(0.28, 0.64, 0.28, P.gi), armR = suitLimb(0.28, 0.64, 0.28, P.gi);
    armL.position.set(-0.68, 1.72, 0); armR.position.set(0.68, 1.72, 0);
    const printTex = makeCanvasTex(32, paintFingerprint);
    const handL = box(0.26, 0.22, 0.28, 0xe8eaee); handL.position.y = -0.80;
    const handR = box(0.28, 0.24, 0.30, 0xd5d8de); handR.position.y = -0.80;
    handR.material.map = printTex;
    handR.material.metalness = 0.55;
    handR.material.roughness = 0.28;
    const fingerA = box(0.06, 0.14, 0.07, 0xd5d8de); fingerA.position.set(-0.08, -0.94, 0.10);
    const fingerB = box(0.06, 0.16, 0.07, 0xd5d8de); fingerB.position.set(0.00, -0.96, 0.12);
    const fingerC = box(0.06, 0.14, 0.07, 0xd5d8de); fingerC.position.set(0.08, -0.94, 0.10);
    fingerA.material.map = fingerB.material.map = fingerC.material.map = printTex;
    armL.add(handL); armR.add(handR, fingerA, fingerB, fingerC);

    // Bottle / flask with the glitchy rainbow label, hung from the right hand
    const bottle = new THREE.Group();
    const flask = box(0.22, 0.46, 0.12, 0xe8eaee); flask.position.set(0.02, -1.08, 0.16);
    flask.material.metalness = 0.45; flask.material.roughness = 0.28;
    const cap = box(0.10, 0.08, 0.08, 0xf4f6f8); cap.position.set(0.02, -0.82, 0.16);
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(0.16, 0.16),
      new THREE.MeshBasicMaterial({ map: makeCanvasTex(32, paintGlitchLabel) })
    );
    label.position.set(0.02, -1.08, 0.225);
    bottle.add(flask, cap, label);
    armR.add(bottle);

    // Head — diamond fur, matte grey ape face, heavy brow, half-lidded eyes
    const headGroup = new THREE.Group(); headGroup.position.set(0, 2.18, 0.06);
    const head = suit(0.66, 0.56, 0.58, P.hair);
    const face = grey(0.50, 0.28, 0.04); face.position.set(0, 0.02, 0.30);
    const muzzle = grey(0.40, 0.22, 0.16); muzzle.position.set(0, -0.16, 0.34);
    const brow = grey(0.54, 0.08, 0.08); brow.position.set(0, 0.16, 0.32);
    const browDropL = grey(0.16, 0.05, 0.06); browDropL.position.set(-0.16, 0.12, 0.33); browDropL.rotation.z =  0.25;
    const browDropR = grey(0.16, 0.05, 0.06); browDropR.position.set( 0.16, 0.12, 0.33); browDropR.rotation.z = -0.25;
    const eyeL = box(0.12, 0.05, 0.03, 0x2a2c30); eyeL.position.set(-0.13, 0.05, 0.325);
    const eyeR = box(0.12, 0.05, 0.03, 0x2a2c30); eyeR.position.set( 0.13, 0.05, 0.325);
    const lidL = grey(0.13, 0.04, 0.035); lidL.position.set(-0.13, 0.08, 0.33);
    const lidR = grey(0.13, 0.04, 0.035); lidR.position.set( 0.13, 0.08, 0.33);
    const nose = grey(0.16, 0.10, 0.08); nose.position.set(0, -0.08, 0.42);
    const ink = new THREE.MeshStandardMaterial({ color: 0x1a1c1e, roughness: 0.9, metalness: 0.02 });
    const nostrilL = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.02), ink); nostrilL.position.set(-0.05, -0.10, 0.46);
    const nostrilR = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.02), ink); nostrilR.position.set( 0.05, -0.10, 0.46);
    const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.025, 0.02), ink); mouth.position.set(0, -0.22, 0.43);
    const earL = grey(0.10, 0.20, 0.16); earL.position.set(-0.38, 0.02, -0.02);
    const earR = grey(0.10, 0.20, 0.16); earR.position.set( 0.38, 0.02, -0.02);
    const earInL = grey(0.03, 0.12, 0.08); earInL.position.set(-0.43, 0.02, -0.02);
    const earInR = grey(0.03, 0.12, 0.08); earInR.position.set( 0.43, 0.02, -0.02);

    // Iridescent spiked crown
    const crownMat = new THREE.MeshStandardMaterial({
      color: 0xffffff, map: makeCanvasTex(32, paintIridescent),
      metalness: 0.82, roughness: 0.22, emissive: 0x2a1840, emissiveIntensity: 0.28
    });
    const crown = new THREE.Group(); crown.position.set(0, 0.30, -0.02);
    const band = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.08, 0.54), crownMat);
    band.castShadow = true;
    crown.add(band);
    const spikes = [
      [0, 0.28, 0.22, 0.07, 0.42], [0.20, 0.26, 0.10, 0.06, 0.38], [-0.20, 0.26, 0.10, 0.06, 0.38],
      [0.26, 0.22, -0.10, 0.055, 0.34], [-0.26, 0.22, -0.10, 0.055, 0.34],
      [0.10, 0.24, -0.22, 0.05, 0.36], [-0.10, 0.24, -0.22, 0.05, 0.36]
    ];
    for (const [x, y, z, r, h] of spikes) {
      const spike = new THREE.Mesh(new THREE.ConeGeometry(r, h, 5), crownMat);
      spike.position.set(x, y, z);
      spike.rotation.z = x * 0.35;
      spike.rotation.x = -z * 0.25;
      spike.castShadow = true;
      crown.add(spike);
    }
    headGroup.add(head, face, muzzle, brow, browDropL, browDropR, eyeL, eyeR, lidL, lidR,
                  nose, nostrilL, nostrilR, mouth, earL, earR, earInL, earInR, crown);

    return {
      legL, legR, armL, armR,
      nodes: [
        legL, legR, torso, skirt, padL, padR, shirt, vL, vR, lapelL, lapelR, pocket, pocketPeak,
        armL, armR, headGroup
      ],
      parts: {
        skin: [face.material, muzzle.material, brow.material, browDropL.material, browDropR.material,
               lidL.material, lidR.material, nose.material, earL.material, earR.material,
               earInL.material, earInR.material],
        gi: [torso.material, skirt.material, padL.material, padR.material, lapelL.material, lapelR.material,
             armL.mesh.material, armR.mesh.material],
        trim: [],
        pants: [legL.mesh.material, legR.mesh.material],
        hair: [head.material]
      }
    };
  }
  // Style "4": degenty — cobalt ape in a neon pixel-glitch mosaic, stark white
  // face, crimson rectangular shades, brown camo bow tie, and a black spray
  // can wrapped in acid-green crackle. Same voxel pipeline and limb pivots as
  // degentx so walk, attack and weapon holds stay shared.
  function buildDegentyBody(P) {
    const mosaic = makeCanvasTex(128, paintMosaic);
    const suit = (w, h, d, color) => mosaicUv(box(w, h, d, color), w, h, d, mosaic);
    const suitLimb = (w, h, d, color) => {
      const l = limb(w, h, d, color);
      mosaicUv(l.mesh, w, h, d, mosaic);
      return l;
    };
    const white = (w, h, d) => {
      const m = box(w, h, d, P.skin);
      m.material.roughness = 0.94;
      m.material.metalness = 0.02;
      return m;
    };
    const pixel = (w, h, d, color) => {
      const m = box(w, h, d, color);
      m.material.roughness = 0.55;
      m.material.metalness = 0.05;
      return m;
    };

    // Legs — mosaic trousers and cobalt shoes
    const legL = suitLimb(0.36, 0.70, 0.36, P.pants), legR = suitLimb(0.36, 0.70, 0.36, P.pants);
    legL.position.set(-0.22, 0.94, 0); legR.position.set(0.22, 0.94, 0);
    const shoeL = suit(0.36, 0.16, 0.54, P.pants); shoeL.position.set(0, -0.86, 0.09);
    const shoeR = suit(0.36, 0.16, 0.54, P.pants); shoeR.position.set(0, -0.86, 0.09);
    legL.add(shoeL); legR.add(shoeR);

    // Jacket — broad mosaic body, padded shoulders, skirt over the hips
    const torso = suit(1.08, 1.02, 0.62, P.gi); torso.position.y = 1.42;
    const skirt = suit(1.08, 0.28, 0.64, P.gi); skirt.position.y = 0.80;
    const padL = suit(0.34, 0.20, 0.40, P.gi); padL.position.set(-0.68, 1.90, 0);
    const padR = suit(0.34, 0.20, 0.40, P.gi); padR.position.set( 0.68, 1.90, 0);

    // Brown speckled camo bow tie at the collar
    const camoTex = makeCanvasTex(32, paintCamo);
    const bowC = box(0.10, 0.10, 0.06, P.trim); bowC.position.set(0, 1.90, 0.34);
    const bowL = box(0.16, 0.12, 0.05, P.trim); bowL.position.set(-0.12, 1.90, 0.33);
    const bowR = box(0.16, 0.12, 0.05, P.trim); bowR.position.set( 0.12, 1.90, 0.33);
    for (const bow of [bowC, bowL, bowR]) {
      bow.material.map = camoTex;
      bow.material.color.setHex(0xffffff);
      bow.material.emissive.setHex(0x6b4423);
      bow.material.emissiveIntensity = 0.22;
      bow.material.userData.keepEmissive = true;
      bow.material.needsUpdate = true;
    }

    // A few raised mosaic pixels so the glitch silhouette reads in 3D
    const fleckA = pixel(0.08, 0.08, 0.08, 0xff2d9a); fleckA.position.set(-0.42, 1.62, 0.32);
    const fleckB = pixel(0.07, 0.07, 0.07, 0xff7a1a); fleckB.position.set( 0.38, 1.28, 0.32);
    const fleckC = pixel(0.06, 0.06, 0.06, 0x3dffb0); fleckC.position.set( 0.22, 1.78, 0.32);
    const fleckD = pixel(0.07, 0.07, 0.07, 0x111111); fleckD.position.set(-0.18, 1.18, 0.32);

    // Arms — mosaic sleeves and hands. Right hand keeps a black outline
    // around the mosaic grip holding the spray can.
    const armL = suitLimb(0.28, 0.64, 0.28, P.gi), armR = suitLimb(0.28, 0.64, 0.28, P.gi);
    armL.position.set(-0.68, 1.72, 0); armR.position.set(0.68, 1.72, 0);
    const handL = suit(0.26, 0.22, 0.28, P.gi); handL.position.y = -0.80;
    const handOutline = box(0.32, 0.28, 0.34, 0x050508); handOutline.position.y = -0.80;
    const handR = suit(0.28, 0.24, 0.30, P.gi); handR.position.y = -0.80;
    const fingerA = suit(0.06, 0.14, 0.07, P.gi); fingerA.position.set(-0.08, -0.94, 0.10);
    const fingerB = suit(0.06, 0.16, 0.07, P.gi); fingerB.position.set(0.00, -0.96, 0.12);
    const fingerC = suit(0.06, 0.14, 0.07, P.gi); fingerC.position.set(0.08, -0.94, 0.10);
    armL.add(handL); armR.add(handOutline, handR, fingerA, fingerB, fingerC);

    // Spray can — black body, acid-green crackle, small red accent at the base
    const sprayTex = makeCanvasTex(32, paintSprayCan);
    const can = new THREE.Group();
    const tank = box(0.16, 0.42, 0.16, 0x0a0a0c); tank.position.set(0.04, -1.08, 0.18);
    tank.material.map = sprayTex;
    tank.material.emissive = new THREE.Color(0x1a4a10);
    tank.material.emissiveIntensity = 0.22;
    tank.material.needsUpdate = true;
    const nozzle = box(0.08, 0.08, 0.08, 0x1a1c20); nozzle.position.set(0.04, -0.84, 0.18);
    const capBtn = box(0.05, 0.05, 0.05, 0x39ff14); capBtn.position.set(0.04, -0.78, 0.18);
    can.add(tank, nozzle, capBtn);
    can.rotation.x = -0.35;
    armR.add(can);

    // Head — mosaic fur, stark white ape face, heavy white brow/eye-mask
    const headGroup = new THREE.Group(); headGroup.position.set(0, 2.18, 0.06);
    const head = suit(0.66, 0.56, 0.58, P.hair);
    const mask = white(0.52, 0.22, 0.05); mask.position.set(0, 0.06, 0.30);
    const muzzle = white(0.40, 0.22, 0.16); muzzle.position.set(0, -0.16, 0.34);
    const brow = white(0.56, 0.10, 0.08); brow.position.set(0, 0.16, 0.32);
    const browDropL = white(0.16, 0.05, 0.06); browDropL.position.set(-0.16, 0.12, 0.33); browDropL.rotation.z =  0.25;
    const browDropR = white(0.16, 0.05, 0.06); browDropR.position.set( 0.16, 0.12, 0.33); browDropR.rotation.z = -0.25;
    const nose = white(0.16, 0.10, 0.08); nose.position.set(0, -0.08, 0.42);
    const mouth = white(0.22, 0.04, 0.03); mouth.position.set(0.02, -0.22, 0.43); mouth.rotation.z = -0.18;
    const smirk = white(0.06, 0.05, 0.03); smirk.position.set(0.12, -0.19, 0.435);
    const glitchM = pixel(0.04, 0.03, 0.02, 0xff2d9a); glitchM.position.set(-0.08, -0.22, 0.445);
    const glitchG = pixel(0.03, 0.03, 0.02, 0x3dffb0); glitchG.position.set(0.08, -0.24, 0.445);
    const earL = white(0.10, 0.20, 0.16); earL.position.set(-0.38, 0.02, -0.02);
    const earR = suit(0.10, 0.20, 0.16, P.hair); earR.position.set( 0.38, 0.02, -0.02);
    const earInL = white(0.03, 0.12, 0.08); earInL.position.set(-0.43, 0.02, -0.02);
    const earInR = suit(0.03, 0.12, 0.08, P.hair); earInR.position.set( 0.43, 0.02, -0.02);
    const crownFleckA = pixel(0.08, 0.08, 0.08, 0xff2d9a); crownFleckA.position.set(-0.18, 0.32, 0.08);
    const crownFleckB = pixel(0.07, 0.07, 0.07, 0xff7a1a); crownFleckB.position.set( 0.16, 0.34, -0.04);
    const crownFleckC = pixel(0.06, 0.06, 0.06, 0x3dffb0); crownFleckC.position.set( 0.02, 0.36, 0.12);

    // Dark crimson rectangular sunglasses with a thin bridge
    const lensTex = makeCanvasTex(16, paintLens);
    const lensMat = new THREE.MeshStandardMaterial({
      color: 0x6a1018, map: lensTex, roughness: 0.35, metalness: 0.25,
      emissive: 0x3a080c, emissiveIntensity: 0.18
    });
    const shadeL = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.10, 0.04), lensMat);
    shadeL.position.set(-0.13, 0.05, 0.345);
    const shadeR = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.10, 0.04), lensMat);
    shadeR.position.set( 0.13, 0.05, 0.345);
    const bridge = box(0.08, 0.025, 0.03, 0x4a0c10); bridge.position.set(0, 0.06, 0.345);
    const rimL = box(0.22, 0.12, 0.02, 0x2a080c); rimL.position.set(-0.13, 0.05, 0.328);
    const rimR = box(0.22, 0.12, 0.02, 0x2a080c); rimR.position.set( 0.13, 0.05, 0.328);

    headGroup.add(head, mask, muzzle, brow, browDropL, browDropR, nose, mouth, smirk,
                  glitchM, glitchG, earL, earR, earInL, earInR,
                  crownFleckA, crownFleckB, crownFleckC,
                  rimL, rimR, shadeL, shadeR, bridge);

    return {
      legL, legR, armL, armR,
      nodes: [
        legL, legR, torso, skirt, padL, padR, bowC, bowL, bowR,
        fleckA, fleckB, fleckC, fleckD, armL, armR, headGroup
      ],
      parts: {
        skin: [mask.material, muzzle.material, brow.material, browDropL.material, browDropR.material,
               nose.material, mouth.material, smirk.material, earL.material, earInL.material],
        gi: [],
        trim: [],
        pants: [],
        hair: []
      }
    };
  }
  const BODY_BUILDERS = { 1: buildMartialBody, 2: buildKnightBody, 3: buildDegentxBody, 4: buildDegentyBody };
  // Swap a fighter's body in place: dispose the old subtree (weapons included —
  // they hang off the old armR), attach the new one, and re-point every animated
  // reference. The fighter's group, position, bar, and combat state are untouched.
  function applyBody(f, style, P) {
    if (f.body) { f.group.remove(f.body); disposeObject3D(f.body); }
    f.bodyStyle = skinKey(style) || "1";
    const b = BODY_BUILDERS[f.bodyStyle](P);
    const body = new THREE.Group();
    body.add(...b.nodes);
    f.group.add(body);
    f.body = body;
    f.legL = b.legL; f.legR = b.legR; f.armL = b.armL; f.armR = b.armR;
    f.parts = b.parts;
    // The knight carries the glowing gold blade; other weapons are shared.
    f.swordMesh = makeSword(f.bodyStyle === "2" ? P.trim : null);
    f.pistolMesh = makePistol(); f.pistolMesh.visible = false;
    f.sniperMesh = makeSniper(); f.sniperMesh.visible = false;
    f.grenadeMesh = makeGrenade(); f.grenadeMesh.visible = false;
    b.armR.add(f.swordMesh, f.pistolMesh, f.sniperMesh, f.grenadeMesh);
    updateWeaponVis(f);
  }
  // Live turntable preview of a body style, mounted inside a DOM element (the
  // profile's APPEARANCE tab). Owns a small separate renderer/scene; it only
  // renders while the host is actually visible (a display:none ancestor makes
  // offsetParent null), so the hidden tab costs nothing.
  function mountAppearancePreview(host) {
    let pr;
    try {
      pr = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch (err) {
      console.error("appearance preview unavailable:", err);
      return null;
    }
    pr.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    host.appendChild(pr.domElement);
    const pScene = new THREE.Scene();
    const pCam = new THREE.PerspectiveCamera(30, 1, 0.1, 50);
    pCam.position.set(0, 2.0, 7.4);
    pCam.lookAt(0, 1.4, 0);
    pScene.add(new THREE.HemisphereLight(0xffffff, 0x3a3a3a, 1.0));
    const key = new THREE.DirectionalLight(0xffffff, 0.75);
    key.position.set(2.5, 4, 3);
    pScene.add(key);
    let body = null;
    function resize() {
      const w = host.clientWidth || 1, h = host.clientHeight || 1;
      pr.setSize(w, h, false);
      pCam.aspect = w / h;
      pCam.updateProjectionMatrix();
    }
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    resize();
    let raf = 0;
    (function loop() {
      raf = requestAnimationFrame(loop);
      if (!host.offsetParent) return;
      if (body) body.rotation.y += 0.008;
      pr.render(pScene, pCam);
    })();
    return {
      setAppearance(style, colors) {
        if (body) { pScene.remove(body); disposeObject3D(body); }
        const skin = skinKey(style) || "1";
        const b = BODY_BUILDERS[skin](colors);
        b.armR.add(makeSword(skin === "2" ? colors.trim : null));
        body = new THREE.Group();
        body.add(...b.nodes);
        body.rotation.y = 0.5;
        pScene.add(body);
        resize();
      },
      destroy() {
        cancelAnimationFrame(raf);
        ro.disconnect();
        if (body) { pScene.remove(body); disposeObject3D(body); }
        pr.dispose();
        pr.domElement.remove();
      }
    };
  }
  function makeFighter(cfg) {
    const g = new THREE.Group();
    g.position.copy(cfg.pos);
    g.scale.setScalar(CHAR_SCALE);
    g.visible = false;
    scene.add(g);
    const f = {
      userId: cfg.userId || null,
      name: cfg.name, level: cfg.level ?? 1, isPlayer: !!cfg.isPlayer, group: g,
      maxHp: cfg.hp, hp: cfg.hp, weapon: cfg.weapon, speed: cfg.speed,
      cdTimer: 0, atkAnim: 0, hurt: 0, regenAcc: 0, chargeTimer: 0,
      moving: false, facing: 0, walkPhase: 0,
      target: null, attackTarget: null, dead: false, deadTimer: 0,
      connected: false, networked: false, netTarget: null,
      bar: makeBar(cfg.barColor)
    };
    applyBody(f, cfg.style || "1", cfg.palette);
    setFighterBright(f, visualFlags.brightPlayers);
    return f;
  }
  function updateWeaponVis(f) {
    if (f.swordMesh)   f.swordMesh.visible   = f.weapon.id === "sword";
    if (f.pistolMesh)  f.pistolMesh.visible  = f.weapon.id === "pistol";
    if (f.sniperMesh)  f.sniperMesh.visible  = f.weapon.id === "sniper";
    if (f.grenadeMesh) f.grenadeMesh.visible = f.weapon.id === "frag";
  }
  function recolorFighter(f, palette) {
    Object.keys(f.parts).forEach((key) => f.parts[key].forEach((mat) => {
      mat.color.setHex(palette[key]);
      if (mat.userData.glow) mat.emissive.setHex(palette[key]);
    }));
    setFighterBright(f, visualFlags.brightPlayers);
  }
  function setFighterBright(f, on) {
    if (!f?.group) return;
    f.group.traverse((o) => {
      const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of mats) {
        if (!m.emissive) continue;
        if (m.userData.baseEm == null) {
          m.userData.baseEm = m.emissive.getHex();
          m.userData.baseEi = m.emissiveIntensity;
        }
        if (on) {
          if (m.userData.keepEmissive) {
            m.emissive.setHex(m.userData.baseEm);
            m.emissiveIntensity = m.userData.baseEi;
          } else {
            m.emissive.copy(m.color);
            m.emissiveIntensity = Math.max(m.userData.baseEi || 0, 0.5);
          }
        } else {
          m.emissive.setHex(m.userData.baseEm);
          m.emissiveIntensity = m.userData.baseEi;
        }
      }
    });
  }
  // Fully release an Object3D subtree: every descendant's geometry, its
  // material(s) — material ARRAYS included — and any texture those materials
  // hold. This is the single disposal path for everything removed from the
  // scene; ad-hoc `mesh.geometry.dispose()` calls silently leak when the node
  // is a Group (no geometry/material of its own) or when materials are shared.
  // The Set keeps shared resources from being visited repeatedly (dispose() is
  // idempotent in three.js, so a stray double call is still harmless).
  function disposeObject3D(root) {
    const seen = new Set();
    root.traverse((o) => {
      if (o.isInstancedMesh) o.dispose(); // frees instance matrix/color buffers
      if (o.geometry && !o.geometry.userData?.shared && !seen.has(o.geometry)) { seen.add(o.geometry); o.geometry.dispose(); }
      const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of mats) {
        if (seen.has(m) || m.userData?.shared) continue;
        seen.add(m);
        for (const tex of [m.map, m.bumpMap, m.normalMap, m.roughnessMap, m.emissiveMap, m.metalnessMap, m.alphaMap]) {
          if (!tex || tex.userData?.shared || seen.has(tex)) continue;
          seen.add(tex);
          tex.dispose();
        }
        m.dispose();
      }
    });
  }
  function disposeFighter(f) {
    scene.remove(f.group);
    disposeObject3D(f.group);
    f.bar.el.remove();
  }

  const VISUAL_DEFAULTS = {
    dimming: true,
    redLights: true,
    yellowLights: true,
    brightPlayers: true,
    brightRiver: true,
    brightFish: true,
    snowfall: true,
    walls: true,
    props: true,
  };
  let visualFlags = { ...VISUAL_DEFAULTS };
  const player = makeFighter({ name: "You", isPlayer: true, palette: theme.player, pos: new THREE.Vector3(-12, 0, 4), hp: 100, weapon: WEAPONS.sword, speed: 6.5, barColor: theme.playerBar });
  // Demo AI raiders (foeMode === "ai"). PvP uses the opponents map instead.
  const aiEnemy = makeFighter({ name: "Raider", palette: theme.enemy, pos: new THREE.Vector3(12, 0, -4), hp: 100, weapon: AI_WEAPON, speed: 4.6, barColor: theme.enemyBar, level: randomAiLevel() });
  const aiRaiders = [aiEnemy]; // grows/shrinks via setAiCount
  const opponents = new Map(); // userId -> networked fighter
  let foeMode = "ai"; // "ai" (demo) | "net" (pvp)
  // Raiders advance on the player from anywhere on the map, then hold at this
  // preferred combat distance to plant and snipe. Well inside sniper range (60)
  // so a bot that has closed the gap is always able to fire.
  const AI_ENGAGE = 22;
  const AI_MELEE_MULT = 0.6; // AI raider sword damage scale (player deals full)

  let _foeCache = null;
  function foeList() {
    if (_foeCache) return _foeCache;
    _foeCache = foeMode === "ai" ? aiRaiders : [...opponents.values()];
    return _foeCache;
  }

  function makeAiRaider(i) {
    const sp = randomSpawn();
    const w = aiWeaponFor(i);
    const f = makeFighter({
      name: `Raider ${i + 1}`, palette: theme.enemy,
      pos: new THREE.Vector3(sp.x, 0, sp.z), hp: 100,
      weapon: w, speed: aiSpeedFor(w), barColor: theme.enemyBar, level: randomAiLevel()
    });
    f.networked = false;
    f.connected = true;
    updateWeaponVis(f);
    return f;
  }

  function disposeAiRaider(f) {
    disposeFighter(f);
  }

  // -- Map obstacles --------------------------------------------------------
  // Trees & snow mountains block movement and deflect attacks; fallen logs are
  // ankle-high so they block movement but shots fly over them; the river slows
  // movement and weakens attacks. Built deterministically from a seed so every
  // client in a match shares the exact same layout.
  const BODY_R = 0.6;
  const RIVER_SLOW = 0.5;
  const RIVER_ATK = 0.5;
  const mapGroup = new THREE.Group();
  scene.add(mapGroup);
  let solids = [];        // { x, z, r, low? } — blocks movement; low ones don't block shots
  let riverSegments = []; // array of {x,z} waypoints defining the river centre-line
  let riverHalfW = 0;     // half-width of the river for capsule checks
  let riverFish = [];     // swimming fish — meshes live in mapGroup, animated per frame
  let riverPlane = null;  // blood-red river mesh; kept bright independently of arena dimming
  let riverFlowMaps = null; // shared tileable ripple normal/roughness, scrolled each frame
  let riverNebulaMat = null; // void-nebula overlay material on the water (twinkled each frame)
  let riverMotes = null;     // drifting star motes riding the current { geo, dists, speeds, lats, posAt, mat }

  function makeRng(seedStr) {
    const str = String(seedStr);
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    let a = h >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function inRiver(x, z) {
    if (riverSegments.length < 2) return false;
    const hw2 = riverHalfW * riverHalfW;
    for (let i = 0; i < riverSegments.length - 1; i++) {
      const a = riverSegments[i], b = riverSegments[i + 1];
      const abx = b.x - a.x, abz = b.z - a.z;
      const len2 = abx * abx + abz * abz || 1e-6;
      let t = ((x - a.x) * abx + (z - a.z) * abz) / len2;
      t = Math.max(0, Math.min(1, t));
      const cx = a.x + abx * t, cz = a.z + abz * t;
      const dx = x - cx, dz = z - cz;
      if (dx * dx + dz * dz <= hw2) return true;
    }
    return false;
  }
  function collidesSolid(x, z, selfR) {
    for (const s of solids) {
      const dx = x - s.x, dz = z - s.z, rr = s.r + selfR;
      if (dx * dx + dz * dz < rr * rr) return true;
    }
    return false;
  }
  // Fish are moving obstacles: they block walking (a blocked fighter just
  // stalls until the fish swims past) but never bullets or line of sight.
  const FISH_SCALE = 0.55; // 55% of the previous river-fish size
  const FISH_BLOCK_R = 0.85 * FISH_SCALE;
  function collidesFish(x, z, selfR) {
    for (const F of riverFish) {
      const dx = x - F.g.position.x, dz = z - F.g.position.z;
      const rr = FISH_BLOCK_R + selfR;
      if (dx * dx + dz * dz < rr * rr) return true;
    }
    return false;
  }
  // True if the segment A→B passes within any solid's radius (attack deflected).
  function losBlocked(ax, az, bx, bz) {
    for (const s of solids) {
      if (s.low) continue; // ankle-high obstacles never deflect attacks
      const abx = bx - ax, abz = bz - az;
      const len2 = abx * abx + abz * abz || 1e-6;
      let t = ((s.x - ax) * abx + (s.z - az) * abz) / len2;
      t = Math.max(0, Math.min(1, t));
      const cx = ax + abx * t, cz = az + abz * t;
      const dx = s.x - cx, dz = s.z - cz;
      if (dx * dx + dz * dz < s.r * s.r) return true;
    }
    return false;
  }
  // Where a shot fired from A toward B first strikes a solid, or null if the
  // path is clear. Used so a blocked ranged shot still flies out and thuds into
  // the obstruction instead of never leaving the barrel.
  function rayBlockHit(ax, az, bx, bz) {
    const abx = bx - ax, abz = bz - az;
    const len = Math.hypot(abx, abz) || 1e-6;
    const dx = abx / len, dz = abz / len;
    let bestT = Infinity, hit = null;
    for (const s of solids) {
      if (s.low) continue; // shots fly over ankle-high obstacles
      const fx = ax - s.x, fz = az - s.z;
      const b = 2 * (fx * dx + fz * dz);
      const c = fx * fx + fz * fz - s.r * s.r;
      const disc = b * b - 4 * c;
      if (disc < 0) continue;
      const sq = Math.sqrt(disc);
      let t = (-b - sq) / 2;          // near intersection (entry)
      if (t < 0) t = (-b + sq) / 2;   // origin inside the solid → use exit
      if (t < 0 || t > len) continue;
      if (t < bestT) { bestT = t; hit = s; }
    }
    if (!hit) return null;
    return { x: ax + dx * bestT, z: az + dz * bestT };
  }
  function clearMap() {
    while (mapGroup.children.length) {
      const c = mapGroup.children[0];
      disposeObject3D(c);
      mapGroup.remove(c);
    }
    solids = [];
    riverSegments = [];
    riverHalfW = 0;
    riverFish = []; // meshes were children of mapGroup — already disposed above
    riverPlane = null;
    riverFlowMaps = null; // shared maps stay cached; the river material is disposed with the mesh
    riverNebulaMat = null; // overlay mesh was a mapGroup child — already disposed
    riverMotes = null;     // motes Points was a mapGroup child — already disposed
    snowEdge = null;       // snow-edge overlay lived in mapGroup and was disposed above
    decoBits = []; // stale queued decoration bits must not leak into the next map
  }
  function addTower(x, z) {
    const g = new THREE.Group();
    // Grained-stone tower: grey stone speckled with fine grain and a few faint
    // mortar cracks. One stone material + texture is shared across the
    // base/body/parapet of a tower.
    const stoneCanvas = document.createElement("canvas");
    stoneCanvas.width = stoneCanvas.height = 128;
    const scx = stoneCanvas.getContext("2d");
    scx.fillStyle = "#7c7d80"; scx.fillRect(0, 0, 128, 128);
    // Fine grain speckle — lighter and darker flecks.
    for (let i = 0; i < 2600; i++) {
      const v = Math.random();
      scx.fillStyle = v < 0.5
        ? `rgba(150,152,156,${(0.15 + Math.random() * 0.3).toFixed(2)})`
        : `rgba(70,71,74,${(0.15 + Math.random() * 0.3).toFixed(2)})`;
      scx.fillRect(Math.random() * 128, Math.random() * 128, 1.2, 1.2);
    }
    // A few faint cracks/mortar lines.
    scx.strokeStyle = "rgba(52,53,56,0.5)"; scx.lineWidth = 1; scx.lineCap = "round";
    for (let n = 0; n < 7; n++) {
      let px = Math.random() * 128, py = Math.random() * 128;
      scx.beginPath(); scx.moveTo(px, py);
      for (let s = 0; s < 4; s++) { px += (Math.random() - 0.5) * 40; py += (Math.random() - 0.5) * 40; scx.lineTo(px, py); }
      scx.stroke();
    }
    const stoneTex = new THREE.CanvasTexture(stoneCanvas);
    const stoneMat = new THREE.MeshLambertMaterial({
      map: stoneTex, color: 0x9a9c9f,
    });
    const stoneMesh = (w, h, d) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), stoneMat);
      m.castShadow = true; m.receiveShadow = true; return m;
    };
    const base  = stoneMesh(4.0, 0.5,  4.0); base.position.y  = 0.25;
    const body  = stoneMesh(3.2, 11.0, 3.2); body.position.y  = 6.0;
    const par   = stoneMesh(3.8, 0.6,  3.8); par.position.y   = 11.8;
    const psnow = matteBox(3.9, 0.22, 3.9, 0xdde9f5); psnow.position.y = 12.22;
    [[-1.3,-1.3],[-1.3,1.3],[1.3,-1.3],[1.3,1.3]].forEach(([bx, bz]) => {
      const bt  = matteBox(1.0, 1.4,  1.0, 0x7a7a7a); bt.position.set(bx, 12.9,  bz); g.add(bt);
      const bsn = matteBox(1.1, 0.22, 1.1, 0xe4eef7); bsn.position.set(bx, 13.71, bz); g.add(bsn);
    });
    // Gold GULAG cloth draped flat on top of the tower
    const clothCanvas = document.createElement("canvas");
    clothCanvas.width = 128; clothCanvas.height = 128;
    const cCtx = clothCanvas.getContext("2d");
    cCtx.fillStyle = "#c8940a";
    cCtx.fillRect(0, 0, 128, 128);
    cCtx.strokeStyle = "#7a5800";
    cCtx.lineWidth = 5;
    cCtx.strokeRect(4, 4, 120, 120);
    cCtx.fillStyle = "#0a0800";
    cCtx.font = "bold 34px monospace";
    cCtx.textAlign = "center";
    cCtx.textBaseline = "middle";
    cCtx.fillText("GULAG", 64, 64);
    const clothTex = new THREE.CanvasTexture(clothCanvas);
    const cloth = new THREE.Mesh(
      new THREE.PlaneGeometry(4.4, 4.4),
      new THREE.MeshBasicMaterial({ map: clothTex }),
    );
    cloth.rotation.x = -Math.PI / 2;
    cloth.position.y = 14.0;
    g.add(cloth);
    // Warm-lit arrow-slit windows, two storeys on every face. Instanced —
    // all eight slits on a tower cost a single draw call.
    const winMat = new THREE.MeshLambertMaterial({
      color: 0x1a1206, emissive: 0xffb23e, emissiveIntensity: 1.15,
    });
    const wins = new THREE.InstancedMesh(new THREE.BoxGeometry(0.26, 0.62, 0.1), winMat, 8);
    {
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
      const p = new THREE.Vector3(), s = new THREE.Vector3(1, 1, 1);
      const face = 3.2 / 2 + 0.02; // just proud of the body wall
      let wi = 0;
      [[0, face, 0], [0, -face, 0], [face, 0, Math.PI / 2], [-face, 0, Math.PI / 2]]
        .forEach(([wx, wz, ry]) => {
          for (const wy of [4.4, 7.9]) {
            q.setFromEuler(e.set(0, ry, 0));
            m4.compose(p.set(wx, wy, wz), q, s);
            wins.setMatrixAt(wi++, m4);
          }
        });
    }
    g.add(wins);
    g.add(base, body, par, psnow);
    g.scale.setScalar(PROP_SCALE);
    g.position.set(x, 0, z);
    mapGroup.add(g);
    solids.push({ x, z, r: 2.2 * PROP_SCALE });
  }
  // Ground-scatter decoration bits. Grass blades, snowy tufts, flower stems
  // and blooms are all tinted boxes, so instead of one Mesh each (which used
  // to cost ~250 draw calls per map) they queue up here and render as a
  // single InstancedMesh built by flushDecoBits() at the end of generateMap.
  let decoBits = [];
  function pushDecoBox(x, y, z, sx, sy, sz, ry, color) {
    decoBits.push({ x, y, z, sx, sy, sz, ry, color });
  }
  function flushDecoBits() {
    if (!decoBits.length) return;
    const mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshLambertMaterial({ color: 0xffffff }),
      decoBits.length
    );
    mesh.castShadow = false; // tiny grass/tuft/bloom scatter; shadows stay on fighters, walls, towers, trees, key props
    mesh.receiveShadow = true;
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
    const p = new THREE.Vector3(), s = new THREE.Vector3();
    const col = new THREE.Color();
    decoBits.forEach((b, i) => {
      q.setFromEuler(e.set(0, b.ry, 0));
      // y is the box centre (half its height), so scaling it keeps the
      // upscaled blades and blooms rooted at ground level.
      m4.compose(p.set(b.x, b.y * PROP_SCALE, b.z), q, s.set(b.sx * PROP_SCALE, b.sy * PROP_SCALE, b.sz * PROP_SCALE));
      mesh.setMatrixAt(i, m4);
      mesh.setColorAt(i, col.setHex(b.color));
    });
    mapGroup.add(mesh);
    decoBits = [];
  }
  function addTowerSnowGrass(cx, cz, rng) {
    const count = 6 + Math.floor(rng() * 5);
    for (let i = 0; i < count; i++) {
      const angle = rng() * Math.PI * 2;
      const dist  = (3.2 + rng() * 3.8) * PROP_SCALE; // ring tracks the wider tower base
      const px = cx + Math.cos(angle) * dist;
      const pz = cz + Math.sin(angle) * dist;
      if (Math.abs(px) > MAP_HALF - 1 || Math.abs(pz) > MAP_HALF - 1) continue;
      const bladeCount = 2 + Math.floor(rng() * 3);
      for (let j = 0; j < bladeCount; j++) {
        const ox = (rng() * 2 - 1) * 0.4, oz = (rng() * 2 - 1) * 0.4;
        const h  = 0.28 + rng() * 0.32;
        const col = rng() < 0.5 ? 0xc8dce0 : 0xa8c8b8;
        pushDecoBox(px + ox, h / 2, pz + oz, 0.12, h, 0.12, rng() * Math.PI, col);
      }
    }
  }
  function addGrass(x, z, rng) {
    const count = 2 + Math.floor(rng() * 3); // 2–4 blades
    for (let i = 0; i < count; i++) {
      const ox = (rng() * 2 - 1) * 0.4, oz = (rng() * 2 - 1) * 0.4;
      const h  = 0.3 + rng() * 0.35;
      const col = rng() < 0.5 ? 0x4a7a38 : 0x5a8a42;
      pushDecoBox(x + ox, h / 2, z + oz, 0.12, h, 0.12, rng() * Math.PI, col);
    }
    // Occasional wildflower poking out of a tuft
    if (rng() < 0.3) {
      const stemH = 0.5 + rng() * 0.25;
      const fx = x + (rng() * 2 - 1) * 0.3, fz = z + (rng() * 2 - 1) * 0.3;
      const bloomCol = [0xe8d44f, 0xd9736b, 0xe8e6da][Math.floor(rng() * 3)];
      pushDecoBox(fx, stemH / 2, fz, 0.06, stemH, 0.06, 0, 0x4a6a30);
      pushDecoBox(fx, stemH + 0.04, fz, 0.15, 0.1, 0.15, 0, bloomCol);
    }
    // No solid entry — grass is purely decorative
  }
  // Scattered pebbles and small rocks over the whole field. One InstancedMesh
  // — every stone on the map renders in a single draw call.
  function addPebbleField(rng) {
    const COUNT = 130;
    const stones = new THREE.InstancedMesh(
      new THREE.DodecahedronGeometry(0.17, 0),
      new THREE.MeshLambertMaterial({ color: 0xffffff }),
      COUNT
    );
    stones.castShadow = false;
    stones.receiveShadow = true;
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
    const p = new THREE.Vector3(), s = new THREE.Vector3();
    const col = new THREE.Color();
    let placed = 0;
    for (let attempt = 0; attempt < COUNT * 6 && placed < COUNT; attempt++) {
      const x = (rng() * 2 - 1) * (MAP_HALF - 2);
      const z = (rng() * 2 - 1) * (MAP_HALF - 2);
      if (inRiver(x, z)) continue; // stones would float on the water plane
      const sc = (0.5 + rng() * 1.1) * PROP_SCALE;
      q.setFromEuler(e.set(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI));
      // Squashed and half-sunk so they read as ground stones, not droppings
      m4.compose(p.set(x, 0.05 * sc, z), q, s.set(sc, sc * 0.55, sc));
      stones.setMatrixAt(placed, m4);
      // Mostly grey shale, the odd snow-dusted white
      const l = rng() < 0.22 ? 0.82 + rng() * 0.1 : 0.42 + rng() * 0.25;
      stones.setColorAt(placed, col.setHSL(0.08, 0.04, l));
      placed++;
    }
    stones.count = placed;
    mapGroup.add(stones);
  }
  function addTree(x, z, rng) {
    const rand = rng || Math.random.bind(Math);
    const sc = 0.68 + rand() * 0.66;            // 0.68 – 1.34 scale
    const g = new THREE.Group();
    const trunk = matteBox(0.5, 1.6, 0.5, 0x5c3d1e); trunk.position.y = 0.8;
    // Two foliage shades so a stand of trees doesn't read as copy-paste
    const dark = rand() < 0.45;
    const f1 = matteBox(2.0, 1.4, 2.0, dark ? 0x27522a : 0x2d5e2a); f1.position.y = 2.0;
    const f2 = matteBox(1.3, 1.2, 1.3, dark ? 0x1f451e : 0x254f22); f2.position.y = 3.0;
    // Snow resting on each canopy tier — ties the trees to the falling snow,
    // snow-capped peaks and towers. Tiny slabs, so they skip the shadow pass.
    const s1 = matteBox(2.06, 0.16, 2.06, 0xe6eef6); s1.position.y = 2.76; s1.castShadow = false;
    const s2 = matteBox(1.36, 0.14, 1.36, 0xf1f6fb); s2.position.y = 3.65; s2.castShadow = false;
    g.add(trunk, f1, f2, s1, s2);
    g.scale.setScalar(sc * PROP_SCALE);
    g.position.set(x, 0, z);
    mapGroup.add(g);
    solids.push({ x, z, r: 1.1 * sc * PROP_SCALE });
  }
  function addMountain(x, z, rng, tier = 1) {
    // tier 0 = small hillock, 1 = medium (original), 2 = large peak
    const tierScales = [0.48 + rng() * 0.22, 0.82 + rng() * 0.30, 1.40 + rng() * 0.45];
    const sc = tierScales[tier] ?? tierScales[1];
    const g = new THREE.Group();
    // Rocky base + snow-capped cone.
    const rock = new THREE.Mesh(
      new THREE.ConeGeometry(2.6, 2.2, 7),
      new THREE.MeshLambertMaterial({ color: 0x8b8f96 })
    );
    rock.position.y = 1.1; rock.castShadow = true; rock.receiveShadow = true;
    const snow = new THREE.Mesh(
      new THREE.ConeGeometry(1.7, 2.4, 7),
      new THREE.MeshLambertMaterial({ color: 0xf4f8fb })
    );
    snow.position.y = 2.6; snow.castShadow = true;
    g.add(rock, snow);
    g.scale.setScalar(sc * PROP_SCALE);
    g.rotation.y = rng() * Math.PI;
    g.position.set(x, 0, z);
    mapGroup.add(g);
    solids.push({ x, z, r: 1.9 * sc * PROP_SCALE });
  }
  function addRiverBoulder(x, z, rng) {
    const g = new THREE.Group();
    // sz feeds the geometry, snow cap and solid radius, so scaling it here
    // upsizes the whole boulder consistently.
    const sz = (1.1 + rng() * 0.8) * PROP_SCALE;
    const rock = new THREE.Mesh(
      new THREE.SphereGeometry(sz, 6, 5),
      new THREE.MeshLambertMaterial({ color: 0x7a7875 }),
    );
    rock.position.y = sz * 0.45;
    rock.rotation.set(rng() * 0.6, rng() * Math.PI * 2, rng() * 0.6);
    rock.castShadow = true;
    const snowCap = matteBox(sz * 1.3, sz * 0.32, sz * 1.3, 0xdde9f5);
    snowCap.position.y = sz * 1.0;
    g.add(rock, snowCap);
    g.position.set(x, 0, z);
    mapGroup.add(g);
    solids.push({ x, z, r: sz * 1.05 });
  }
  function addFallenLog(x, z, rng) {
    // Length and girth feed both the mesh and the solid chain below, so the
    // scaled trunk keeps a matching collision footprint.
    const len   = (2.6 + rng() * 2.6) * PROP_SCALE;
    const thick = (0.20 + rng() * 0.12) * PROP_SCALE;
    const g = new THREE.Group();
    // Cylinder lying on its side: rotate so axis runs along local X, then spin in Y.
    const logMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(thick, thick * 1.12, len, 7),
      new THREE.MeshLambertMaterial({ color: 0x4a2e12 })
    );
    logMesh.rotation.z = Math.PI / 2;  // lay flat
    logMesh.position.y = thick;         // sit on ground
    logMesh.castShadow = true; logMesh.receiveShadow = true;
    g.add(logMesh);
    const ry = rng() * Math.PI;
    g.rotation.y = ry;
    g.position.set(x, 0, z);
    mapGroup.add(g);
    // Logs stop movement too: approximate the trunk with a chain of small
    // solids along its axis. They're ankle-high, so `low` keeps attacks
    // flying over them (losBlocked / rayBlockHit skip low solids).
    const dirX = Math.cos(ry), dirZ = -Math.sin(ry); // local X axis after Y-rotation
    const solidR = 0.42 * PROP_SCALE;
    const span = len / 2 - solidR * 0.5;
    const count = Math.max(2, Math.ceil(len / solidR));
    for (let i = 0; i < count; i++) {
      const t = (i / (count - 1)) * 2 - 1; // -1 … 1 along the trunk
      solids.push({ x: x + dirX * span * t, z: z + dirZ * span * t, r: solidR, low: true });
    }
  }
  const riverFlowCache = new Map();
  function getRiverFlowMaps(anisotropy, lowQuality) {
    const size = lowQuality ? 128 : 256;
    const key = `${size}:${anisotropy}`;
    if (riverFlowCache.has(key)) return riverFlowCache.get(key);
    const normal = document.createElement("canvas");
    const rough = document.createElement("canvas");
    normal.width = normal.height = rough.width = rough.height = size;
    const nctx = normal.getContext("2d");
    const rctx = rough.getContext("2d");
    const nImg = nctx.createImageData(size, size);
    const rImg = rctx.createImageData(size, size);
    const heights = new Float32Array(size * size);
    const hash = (ix, iy, seed) => {
      let n = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };
    const fade = (t) => t * t * (3 - 2 * t);
    const noise = (x, y, period, seed) => {
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const fx = fade(x - x0), fy = fade(y - y0);
      const wrap = (v) => ((v % period) + period) % period;
      const v00 = hash(wrap(x0), wrap(y0), seed);
      const v10 = hash(wrap(x0 + 1), wrap(y0), seed);
      const v01 = hash(wrap(x0), wrap(y0 + 1), seed);
      const v11 = hash(wrap(x0 + 1), wrap(y0 + 1), seed);
      const a = v00 + (v10 - v00) * fx;
      const b = v01 + (v11 - v01) * fx;
      return a + (b - a) * fy;
    };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x / size) * 8;
        const v = (y / size) * 8;
        const broad = noise(u, v, 8, 21);
        const fine = noise(u * 2.6, v * 2.6, 21, 37);
        const ripple = Math.sin((x / size) * Math.PI * 10 + broad * 4.2)
          + Math.sin((y / size) * Math.PI * 7 - fine * 3.1) * 0.55;
        heights[y * size + x] = broad * 0.45 + fine * 0.25 + (ripple * 0.5 + 0.5) * 0.3;
      }
    }
    const sample = (x, y) => heights[((y + size) % size) * size + ((x + size) % size)];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (sample(x + 1, y) - sample(x - 1, y)) * 3.4;
        const dy = (sample(x, y + 1) - sample(x, y - 1)) * 3.4;
        let nx = -dx, ny = -dy, nz = 1;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;
        const i = (y * size + x) * 4;
        nImg.data[i] = Math.round((nx * 0.5 + 0.5) * 255);
        nImg.data[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        nImg.data[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        nImg.data[i + 3] = 255;
        const h = heights[y * size + x];
        const rv = Math.round((0.22 + (1 - h) * 0.18) * 255);
        rImg.data[i] = rImg.data[i + 1] = rImg.data[i + 2] = rv;
        rImg.data[i + 3] = 255;
      }
    }
    nctx.putImageData(nImg, 0, 0);
    rctx.putImageData(rImg, 0, 0);
    const makeShared = (canvas, repeat) => {
      const tex = new THREE.CanvasTexture(canvas);
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(repeat, repeat);
      tex.magFilter = THREE.LinearFilter;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = anisotropy;
      tex.userData = tex.userData || {};
      tex.userData.shared = true;
      tex.needsUpdate = true;
      return tex;
    };
    const pack = {
      normal: makeShared(normal, 7.5),
      roughness: makeShared(rough, 7.5),
    };
    riverFlowCache.set(key, pack);
    return pack;
  }
  function buildRiver(rng) {
    const hw    = 7 + rng() * 5;                    // half-width 7–12 → river 14–24 u wide
    riverHalfW  = hw;
    const limit = MAP_HALF - hw - 2;                 // keep bends inside map
    const horiz = rng() < 0.5;

    const clampLat = (v) => Math.max(-limit, Math.min(limit, v));

    // 5 waypoints whose lateral offset follows a single smooth sine wave across
    // the map, so the river always reads as one gentle, continuous curve — never
    // a sharp hairpin/V. The main axis steps monotonically, so it never doubles
    // back on itself. Amplitude and phase are randomized for variety.
    const amp   = limit * (0.4 + rng() * 0.35); // meander depth
    const phase = rng() * Math.PI * 2;          // where the bend sits
    const bends = 0.7 + rng() * 0.7;            // 0.7–1.4 → gentle C to a soft S
    const lat   = (u) => clampLat(Math.sin(phase + u * Math.PI * bends) * amp);
    const c0 = lat(0), c1 = lat(0.25), c2 = lat(0.5), c3 = lat(0.75), c4 = lat(1);

    let wps;
    if (horiz) {
      wps = [
        { x: -MAP_HALF,        z: c0 },
        { x: -MAP_HALF * 0.5,  z: c1 },
        { x:  0,               z: c2 },
        { x:  MAP_HALF * 0.5,  z: c3 },
        { x:  MAP_HALF,        z: c4 },
      ];
    } else {
      wps = [
        { x: c0, z: -MAP_HALF        },
        { x: c1, z: -MAP_HALF * 0.5  },
        { x: c2, z:  0               },
        { x: c3, z:  MAP_HALF * 0.5  },
        { x: c4, z:  MAP_HALF        },
      ];
    }
    // Sample Catmull-Rom bezier so inRiver() checks the same curve drawn on screen.
    const STEPS = 20;
    const sampledPts = [];
    for (let i = 0; i < wps.length - 1; i++) {
      const p0 = wps[Math.max(0, i - 1)];
      const p1 = wps[i];
      const p2 = wps[i + 1];
      const p3 = wps[Math.min(wps.length - 1, i + 2)];
      const cp1x = p1.x + (p2.x - p0.x) / 6, cp1z = p1.z + (p2.z - p0.z) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6, cp2z = p2.z - (p3.z - p1.z) / 6;
      for (let s = 0; s < STEPS; s++) {
        const t = s / STEPS, mt = 1 - t;
        sampledPts.push({
          x: mt*mt*mt*p1.x + 3*mt*mt*t*cp1x + 3*mt*t*t*cp2x + t*t*t*p2.x,
          z: mt*mt*mt*p1.z + 3*mt*mt*t*cp1z + 3*mt*t*t*cp2z + t*t*t*p2.z,
        });
      }
    }
    sampledPts.push(wps[wps.length - 1]);
    riverSegments = sampledPts;

    // Smooth Catmull-Rom bezier canvas texture — organic rounded edges.
    const CS  = 512;
    const rc  = document.createElement("canvas");
    rc.width  = CS; rc.height = CS;
    const rctx = rc.getContext("2d");

    const toU = (wx) => (wx + MAP_HALF) / MAP_WORLD * CS;
    const toV = (wz) => (wz + MAP_HALF) / MAP_WORLD * CS;
    const pts  = wps.map((wp) => ({ u: toU(wp.x), v: toV(wp.z) }));
    const lw   = hw * 2 / MAP_WORLD * CS;

    const crBez = (i) => {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];
      return {
        cp1u: p1.u + (p2.u - p0.u) / 6, cp1v: p1.v + (p2.v - p0.v) / 6,
        cp2u: p2.u - (p3.u - p1.u) / 6, cp2v: p2.v - (p3.v - p1.v) / 6,
      };
    };
    const drawPath = () => {
      rctx.beginPath();
      rctx.moveTo(pts[0].u, pts[0].v);
      for (let i = 0; i < pts.length - 1; i++) {
        const { cp1u, cp1v, cp2u, cp2v } = crBez(i);
        rctx.bezierCurveTo(cp1u, cp1v, cp2u, cp2v, pts[i + 1].u, pts[i + 1].v);
      }
    };

    // One unified blood-red channel, bank to bank. Fine ripples, micro-variation,
    // and a soft wet sheen are baked into the same fill so the river never
    // reads as two stacked bands.
    rctx.clearRect(0, 0, CS, CS);
    rctx.save();
    rctx.strokeStyle = "#ffffff";
    rctx.lineWidth = lw;
    rctx.lineCap = "round";
    rctx.lineJoin = "round";
    drawPath();
    rctx.stroke();
    rctx.restore();

    const mask = rctx.getImageData(0, 0, CS, CS);
    const riverImg = rctx.createImageData(CS, CS);
    const toWorld = (p) => (p / CS) * MAP_WORLD - MAP_HALF;
    const riverHash = (ix, iy) => {
      let n = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ 0x9e3779b9;
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };
    const riverNoise = (x, y) => {
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const fx = x - x0, fy = y - y0;
      const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
      const v00 = riverHash(x0, y0), v10 = riverHash(x0 + 1, y0);
      const v01 = riverHash(x0, y0 + 1), v11 = riverHash(x0 + 1, y0 + 1);
      const a = v00 + (v10 - v00) * sx;
      const b = v01 + (v11 - v01) * sx;
      return a + (b - a) * sy;
    };
    const riverCum = [0];
    for (let i = 1; i < sampledPts.length; i++) {
      riverCum.push(riverCum[i - 1] + Math.hypot(
        sampledPts[i].x - sampledPts[i - 1].x,
        sampledPts[i].z - sampledPts[i - 1].z
      ));
    }
    const nearestRiver = (wx, wz) => {
      let minD = Infinity, along = 0, signed = 0;
      for (let i = 0; i < sampledPts.length - 1; i++) {
        const a = sampledPts[i], b = sampledPts[i + 1];
        const abx = b.x - a.x, abz = b.z - a.z;
        const len2 = abx * abx + abz * abz || 1e-6;
        let t = ((wx - a.x) * abx + (wz - a.z) * abz) / len2;
        t = Math.max(0, Math.min(1, t));
        const px = a.x + abx * t, pz = a.z + abz * t;
        const dx = wx - px, dz = wz - pz;
        const d = Math.hypot(dx, dz);
        if (d < minD) {
          minD = d;
          const len = Math.sqrt(len2);
          along = riverCum[i] + t * len;
          signed = (dx * -abz + dz * abx) / (len || 1);
        }
      }
      return { minD, along, signed };
    };
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    for (let y = 0; y < CS; y++) {
      for (let x = 0; x < CS; x++) {
        const i = (y * CS + x) * 4;
        const cover = mask.data[i + 3] / 255;
        if (cover <= 0.01) continue;
        const wx = toWorld(x + 0.5);
        const wz = toWorld(y + 0.5);
        const { minD, along, signed } = nearestRiver(wx, wz);
        const nBroad = riverNoise(wx * 0.22, wz * 0.22);
        const nFine = riverNoise(wx * 0.95 + 17, wz * 0.95 - 9);
        const nGrain = riverNoise(wx * 2.4 - 4, wz * 2.4 + 6);
        const flow = along * 0.42 + signed * 0.11;
        const ripple = Math.sin(flow + nBroad * 3.4) * 0.55
          + Math.sin(flow * 1.85 - signed * 0.28 + nFine * 2.1) * 0.45;
        const current = Math.sin(along * 0.9 + nFine * 2.6) * 0.5 + 0.5;
        const pocket = Math.max(0, 0.55 - nBroad) * 18;
        const micro = (nFine - 0.5) * 14 + (nGrain - 0.5) * 10 + (current - 0.5) * 9;
        const sheen = Math.max(0, -ripple) ** 1.35 * 16;
        const glint = Math.max(0, ripple) ** 1.9 * 12;
        // Soft recessed bank: same blood-red family, only a narrow contact shade.
        const bank = Math.max(0, (minD - hw * 0.86) / (hw * 0.14));
        const recess = bank * bank * 12;
        riverImg.data[i] = clampByte(68 + micro - sheen + glint * 0.5 - pocket - recess);
        riverImg.data[i + 1] = clampByte(7 + micro * 0.1 - sheen * 0.14 + glint * 0.06 - pocket * 0.1 - recess * 0.16);
        riverImg.data[i + 2] = clampByte(10 + micro * 0.08 - sheen * 0.1 + glint * 0.07 - pocket * 0.08 - recess * 0.12);
        riverImg.data[i + 3] = Math.round(cover * 245);
      }
    }
    rctx.putImageData(riverImg, 0, 0);

    const tex   = new THREE.CanvasTexture(rc);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = snowAnisotropy;
    const flowMaps = getRiverFlowMaps(snowAnisotropy, LOW_QUALITY);
    riverFlowMaps = flowMaps;
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(MAP_WORLD, MAP_WORLD),
      new THREE.MeshStandardMaterial({
        map: tex,
        emissive: 0x3a060a,
        emissiveIntensity: 0.4,
        normalMap: flowMaps.normal,
        normalScale: new THREE.Vector2(0.88, 0.88),
        roughnessMap: flowMaps.roughness,
        roughness: 0.3,
        metalness: 0.08,
        transparent: true,
        depthWrite: false,
        alphaTest: 0.04,
      }),
    );
    plane.rotation.x = -Math.PI / 2;
    plane.position.y  = 0.05;
    plane.receiveShadow = false;
    plane.userData.arenaKeep = true;
    riverPlane = plane;
    mapGroup.add(plane);

    // -- Void-nebula overlay — the same blue as the water above, reimagined as
    // a drifting, twinkling starfield. Painted full-canvas, then masked to the
    // river band and laid over the surface with additive blending so the
    // water's own color shows through. Animated in animate() (twinkle + motes).
    {
      const nc  = document.createElement("canvas");
      nc.width  = nc.height = CS;
      const nx  = nc.getContext("2d");
      // Faint nebula blooms in the river's blood-red tones.
      for (let i = 0; i < 7; i++) {
        const sp = sampledPts[Math.floor(rng() * sampledPts.length)];
        const bu = toU(sp.x), bv = toV(sp.z), r = lw * (0.5 + rng() * 0.9);
        const g = nx.createRadialGradient(bu, bv, 0, bu, bv, r);
        const shade = rng() < 0.5 ? "92,8,12" : "53,4,6";
        g.addColorStop(0, `rgba(${shade},0.28)`);
        g.addColorStop(1, `rgba(${shade},0)`);
        nx.fillStyle = g; nx.fillRect(bu - r, bv - r, r * 2, r * 2);
      }
      // Stars — pale red, matching the river's foam/glint palette.
      for (let i = 0; i < 220; i++) {
        const sp = sampledPts[Math.floor(rng() * sampledPts.length)];
        const u  = toU(sp.x) + (rng() * 2 - 1) * lw * 0.42;
        const v  = toV(sp.z) + (rng() * 2 - 1) * lw * 0.42;
        const s  = rng();
        nx.globalAlpha = 0.5 + rng() * 0.5;
        nx.fillStyle = s < 0.25 ? "rgba(122,12,18,0.7)" : "rgba(92,8,12,0.55)";
        nx.beginPath(); nx.arc(u, v, s < 0.1 ? 1.7 : 0.9, 0, Math.PI * 2); nx.fill();
      }
      nx.globalAlpha = 1;
      // Keep only what falls inside the river band (mask by the stroked path).
      nx.globalCompositeOperation = "destination-in";
      nx.strokeStyle = "#fff";
      nx.lineWidth = lw; nx.lineCap = "round"; nx.lineJoin = "round";
      nx.beginPath();
      nx.moveTo(pts[0].u, pts[0].v);
      for (let i = 0; i < pts.length - 1; i++) {
        const { cp1u, cp1v, cp2u, cp2v } = crBez(i);
        nx.bezierCurveTo(cp1u, cp1v, cp2u, cp2v, pts[i + 1].u, pts[i + 1].v);
      }
      nx.stroke();

      const nplane = new THREE.Mesh(
        new THREE.PlaneGeometry(MAP_WORLD, MAP_WORLD),
        new THREE.MeshBasicMaterial({
          map: new THREE.CanvasTexture(nc), transparent: true, depthWrite: false,
          blending: THREE.AdditiveBlending, opacity: 0.28,
        }),
      );
      nplane.rotation.x = -Math.PI / 2;
      nplane.position.y = 0.061; // above the water plane (0.05), below the fish (0.09)
      nplane.userData.arenaKeep = true;
      mapGroup.add(nplane);
      riverNebulaMat = nplane.material;
    }

    // Snowy boulders scattered on the river
    for (let attempt = 0, count = 0; attempt < 80 && count < 5; attempt++) {
      const si = Math.floor(rng() * (wps.length - 1));
      const t  = rng();
      const a  = wps[si], b = wps[si + 1];
      const cx = a.x + (b.x - a.x) * t, cz = a.z + (b.z - a.z) * t;
      const fdx = b.x - a.x, fdz = b.z - a.z;
      const flen = Math.hypot(fdx, fdz) || 1;
      const perpX = -fdz / flen, perpZ = fdx / flen;
      const off = (rng() * 2 - 1) * hw * 0.55;
      const bx = cx + perpX * off, bz = cz + perpZ * off;
      if (!inRiver(bx, bz)) continue;
      if (collidesSolid(bx, bz, 2.2 * PROP_SCALE)) continue; // spacing margin tracks the bigger boulders
      addRiverBoulder(bx, bz, rng);
      count++;
    }

    // Fish — koi-gold silhouettes swimming the centre-line with a lazy wiggle.
    // Distance-parameterised along the sampled curve so speed is uniform.
    const cum = [0];
    for (let i = 1; i < sampledPts.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(
        sampledPts[i].x - sampledPts[i - 1].x,
        sampledPts[i].z - sampledPts[i - 1].z
      ));
    }
    const riverLen = cum[cum.length - 1];
    const posAt = (dist) => {
      let d = dist % riverLen; if (d < 0) d += riverLen;
      let i = 1;
      while (i < cum.length - 1 && cum[i] < d) i++;
      const a = sampledPts[i - 1], b = sampledPts[i];
      const seg = cum[i] - cum[i - 1] || 1e-6;
      const t = (d - cum[i - 1]) / seg;
      const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
      return { x: a.x + dx * t, z: a.z + dz * t, dirx: dx / len, dirz: dz / len };
    };

    const FISH_COLORS = [0xe8963c, 0xd4a017, 0xf2ce5b];
    const fishCount = 8 + Math.floor(rng() * 4); // 8–11 per river
    for (let i = 0; i < fishCount; i++) {
      const fishColor = FISH_COLORS[Math.floor(rng() * FISH_COLORS.length)];
      const mat = new THREE.MeshStandardMaterial({
        color: fishColor,
        emissive: fishColor,
        emissiveIntensity: 0.92,
        roughness: 0.55, metalness: 0.35,
      });
      const fishG = new THREE.Group();
      const body = new THREE.Mesh(new THREE.SphereGeometry(0.5, 8, 6), mat);
      body.scale.set(1.7, 0.3, 0.65); // long, flat, slim — reads as a fish from above
      const tail = new THREE.Mesh(new THREE.ConeGeometry(0.3, 0.65, 6), mat);
      tail.rotation.z = Math.PI / 2;   // tip toward -x (body nose faces +x)
      tail.scale.y = 0.5;
      tail.position.set(-0.85, 0, 0);
      fishG.add(body, tail);
      fishG.scale.setScalar(PROP_SCALE * FISH_SCALE);
      fishG.position.y = 0.09; // just above the water plane (y = 0.05)
      fishG.userData.arenaKeep = true;
      mapGroup.add(fishG);
      riverFish.push({
        g: fishG, posAt,
        dist: rng() * riverLen,
        speed: (2 + rng() * 2.2) * (rng() < 0.5 ? 1 : -1), // both directions
        lat: hw * (0.15 + rng() * 0.45),   // lateral lane, well inside the banks
        latPhase: rng() * Math.PI * 2,
        wigglePhase: rng() * Math.PI * 2,
      });
    }

    // Star motes riding the current — the nebula's slow-drift layer. Placed and
    // parameterised along the same centre-line the fish use, animated in animate().
    {
      const MOTES = 90;
      const geo    = new THREE.BufferGeometry();
      const pos    = new Float32Array(MOTES * 3);
      const dists  = new Float32Array(MOTES);
      const speeds = new Float32Array(MOTES);
      const lats   = new Float32Array(MOTES);
      for (let i = 0; i < MOTES; i++) {
        dists[i]  = rng() * riverLen;
        speeds[i] = (1 + rng() * 1.6) * (rng() < 0.5 ? 1 : -1); // drift either way
        lats[i]   = (rng() * 2 - 1) * hw * 0.7;                 // lane within the banks
        const p = posAt(dists[i]);
        pos[i * 3]     = p.x - p.dirz * lats[i];
        pos[i * 3 + 1] = 0.07;
        pos[i * 3 + 2] = p.z + p.dirx * lats[i];
      }
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      const mat = new THREE.PointsMaterial({
        size: 0.7 * PROP_SCALE, map: makeFlake(), color: 0x7a0c12,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.85,
      });
      const motePts = new THREE.Points(geo, mat);
      motePts.userData.arenaKeep = true;
      mapGroup.add(motePts);
      riverMotes = { geo, dists, speeds, lats, posAt, mat };
    }

    // Reeds clumped along both banks. Purely decorative (no solids), and
    // instanced so the whole bank vegetation is one draw call.
    {
      const REEDS = 110;
      const geo = new THREE.BoxGeometry(0.09, 1, 0.09);
      geo.translate(0, 0.5, 0); // grow up from ground level
      const reeds = new THREE.InstancedMesh(
        geo,
        new THREE.MeshLambertMaterial({ color: 0xffffff }),
        REEDS
      );
      reeds.castShadow = false;
      reeds.receiveShadow = true;
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
      const p = new THREE.Vector3(), s = new THREE.Vector3();
      const col = new THREE.Color();
      let placed = 0;
      for (let attempt = 0; attempt < REEDS * 8 && placed < REEDS; attempt++) {
        const i = 1 + Math.floor(rng() * (sampledPts.length - 1));
        const a = sampledPts[i - 1], b = sampledPts[i];
        const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
        const side = rng() < 0.5 ? 1 : -1;
        const d = hw + 0.3 + rng() * 1.6; // just beyond the bank
        const rx = b.x + (-dz / len) * d * side + (rng() * 2 - 1) * 0.5;
        const rz = b.z + (dx / len) * d * side + (rng() * 2 - 1) * 0.5;
        if (Math.abs(rx) > MAP_HALF - 1 || Math.abs(rz) > MAP_HALF - 1) continue;
        if (inRiver(rx, rz) || collidesSolid(rx, rz, 0.3)) continue;
        q.setFromEuler(e.set((rng() * 2 - 1) * 0.14, rng() * Math.PI, (rng() * 2 - 1) * 0.14));
        m4.compose(p.set(rx, 0, rz), q, s.set(PROP_SCALE, (0.7 + rng() * 0.9) * PROP_SCALE, PROP_SCALE));
        reeds.setMatrixAt(placed, m4);
        reeds.setColorAt(placed, col.setHex(rng() < 0.45 ? 0x3a3428 : 0x2a261c));
        placed++;
      }
      reeds.count = placed;
      reeds.userData.arenaKeep = true;
      mapGroup.add(reeds);

      // A few lily pads floating in the calmer water near the banks
      const PADS = 14;
      const pads = new THREE.InstancedMesh(
        new THREE.CircleGeometry(0.44, 10),
        new THREE.MeshLambertMaterial({ color: 0xffffff }),
        PADS
      );
      pads.castShadow = false;
      let padCount = 0;
      for (let attempt = 0; attempt < PADS * 10 && padCount < PADS; attempt++) {
        const sp = sampledPts[Math.floor(rng() * sampledPts.length)];
        const px = sp.x + (rng() * 2 - 1) * hw * 0.7;
        const pz = sp.z + (rng() * 2 - 1) * hw * 0.7;
        if (!inRiver(px, pz)) continue;
        if (Math.abs(px) > MAP_HALF - 1 || Math.abs(pz) > MAP_HALF - 1) continue;
        q.setFromEuler(e.set(-Math.PI / 2, 0, rng() * Math.PI * 2));
        const sc = (0.7 + rng() * 0.6) * PROP_SCALE;
        // Sits above the water plane (0.05) and below the fish (0.09)
        m4.compose(p.set(px, 0.07, pz), q, s.set(sc, sc, 1));
        pads.setMatrixAt(padCount, m4);
        pads.setColorAt(padCount, col.setHex(rng() < 0.5 ? 0x3f6e33 : 0x4a7a3a));
        padCount++;
      }
      pads.count = padCount;
      pads.userData.arenaKeep = true;
      mapGroup.add(pads);

      // Winter bank dressing: frosted grass, wet stones, rocky clumps, and
      // snow-dusted twigs. All instanced, decorative only — no collision.
      const bankMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
      const placeBank = (meshInst, count, distMin, distMax, y, scaleFn, colorFn) => {
        let n = 0;
        for (let attempt = 0; attempt < count * 8 && n < count; attempt++) {
          const i = 1 + Math.floor(rng() * (sampledPts.length - 1));
          const a = sampledPts[i - 1], b = sampledPts[i];
          const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
          const side = rng() < 0.5 ? 1 : -1;
          const d = distMin + rng() * (distMax - distMin);
          const rx = b.x + (-dz / len) * d * side + (rng() * 2 - 1) * 0.45;
          const rz = b.z + (dx / len) * d * side + (rng() * 2 - 1) * 0.45;
          if (Math.abs(rx) > MAP_HALF - 1.2 || Math.abs(rz) > MAP_HALF - 1.2) continue;
          if (collidesSolid(rx, rz, 0.35)) continue;
          scaleFn(rx, rz, n);
          meshInst.setColorAt(n, colorFn());
          n++;
        }
        meshInst.count = n;
        meshInst.userData.arenaKeep = true;
        mapGroup.add(meshInst);
      };

      const grassGeo = new THREE.BoxGeometry(0.05, 0.55, 0.05);
      grassGeo.translate(0, 0.28, 0);
      const grass = new THREE.InstancedMesh(grassGeo, bankMat, 90);
      grass.castShadow = false;
      grass.receiveShadow = true;
      placeBank(grass, 90, hw + 0.35, hw + 2.1, 0, (rx, rz, n) => {
        q.setFromEuler(e.set((rng() * 2 - 1) * 0.22, rng() * Math.PI, (rng() * 2 - 1) * 0.22));
        const h = (0.75 + rng() * 0.7) * PROP_SCALE;
        m4.compose(p.set(rx, 0, rz), q, s.set(PROP_SCALE, h, PROP_SCALE));
        grass.setMatrixAt(n, m4);
      }, () => col.setHex(rng() < 0.5 ? 0xc9c2a4 : 0xa8a48c));

      const stoneGeo = new THREE.DodecahedronGeometry(0.22, 0);
      const stones = new THREE.InstancedMesh(stoneGeo, bankMat, 48);
      stones.castShadow = false;
      stones.receiveShadow = true;
      placeBank(stones, 48, hw * 0.78, hw + 1.5, 0.04, (rx, rz, n) => {
        q.setFromEuler(e.set(rng() * 0.6, rng() * Math.PI, rng() * 0.6));
        const sc = (0.75 + rng() * 0.85) * PROP_SCALE;
        m4.compose(p.set(rx, 0.05, rz), q, s.set(sc, sc * 0.55, sc));
        stones.setMatrixAt(n, m4);
      }, () => col.setHex(rng() < 0.5 ? 0x4a4742 : 0x5c5852));

      const rockGeo = new THREE.DodecahedronGeometry(0.48, 0);
      const rocks = new THREE.InstancedMesh(rockGeo, bankMat, 16);
      rocks.castShadow = false;
      rocks.receiveShadow = true;
      placeBank(rocks, 16, hw + 0.8, hw + 2.4, 0.1, (rx, rz, n) => {
        q.setFromEuler(e.set(rng() * 0.4, rng() * Math.PI, rng() * 0.4));
        const sc = (0.7 + rng() * 0.55) * PROP_SCALE;
        m4.compose(p.set(rx, 0.12, rz), q, s.set(sc, sc * 0.62, sc));
        rocks.setMatrixAt(n, m4);
      }, () => col.setHex(rng() < 0.5 ? 0x6a6660 : 0x7a756c));

      const twigGeo = new THREE.CylinderGeometry(0.025, 0.035, 0.7, 4);
      twigGeo.rotateZ(Math.PI / 2);
      const twigs = new THREE.InstancedMesh(twigGeo, bankMat, 28);
      twigs.castShadow = false;
      twigs.receiveShadow = true;
      placeBank(twigs, 28, hw + 0.4, hw + 2.0, 0.04, (rx, rz, n) => {
        q.setFromEuler(e.set(0, rng() * Math.PI, (rng() * 2 - 1) * 0.2));
        const sc = (0.7 + rng() * 0.6) * PROP_SCALE;
        m4.compose(p.set(rx, 0.05, rz), q, s.set(sc, sc, sc));
        twigs.setMatrixAt(n, m4);
      }, () => col.setHex(rng() < 0.55 ? 0xd8dde4 : 0x6a5844));
    }
  }
  // Paints a transparent biome-tint overlay the same size as the arena floor.
  // Red-tinted near the river banks, darker earth near large mountain bases,
  // plus soft snow-drift and worn-earth mottling so the open field isn't flat.
  // Called after all solids are placed so it can read the final solid list.
  function buildBiomeOverlay(rng) {
    const CS = 256; // texel resolution; soft blending means high-res isn't needed
    const bc = document.createElement("canvas");
    bc.width = bc.height = CS;
    const bctx = bc.getContext("2d");
    const imgData = bctx.createImageData(CS, CS);
    const px = imgData.data;
    // Large mountain solids (r >= 1.4) for the dark-earth halo
    const peaks = solids.filter((s) => s.r >= 1.4);

    for (let py = 0; py < CS; py++) {
      for (let pxi = 0; pxi < CS; pxi++) {
        const wx = ((pxi + 0.5) / CS) * MAP_WORLD - MAP_HALF;
        const wz = ((py  + 0.5) / CS) * MAP_WORLD - MAP_HALF;

        let r = 0, g = 0, b = 0, a = 0;

        // River zone — blood-red tint that fades out beyond 2× the river half-width
        if (riverSegments.length > 1) {
          let minD = Infinity;
          for (let i = 0; i < riverSegments.length - 1; i++) {
            const sa = riverSegments[i], sb = riverSegments[i + 1];
            const abx = sb.x - sa.x, abz = sb.z - sa.z;
            const len2 = abx * abx + abz * abz || 1e-6;
            let t = ((wx - sa.x) * abx + (wz - sa.z) * abz) / len2;
            t = Math.max(0, Math.min(1, t));
            const d = Math.hypot(wx - (sa.x + abx * t), wz - (sa.z + abz * t));
            if (d < minD) minD = d;
          }
          const inner = riverHalfW, outer = riverHalfW * 2.4;
          if (minD < outer) {
            const fade = Math.max(0, 1 - (minD - inner) / (outer - inner));
            r = 72; g = 10; b = 14;
            a = Math.round(fade * 52);
          }
        }

        // Mountain halo — dark earthy tint around large peaks
        for (const s of peaks) {
          const d = Math.hypot(wx - s.x, wz - s.z);
          const inner2 = s.r * 1.1, outer2 = s.r * 3.8;
          if (d < outer2) {
            const fade = Math.max(0, 1 - (d - inner2) / (outer2 - inner2));
            const da = Math.round(fade * 44);
            if (da > a) { r = 22; g = 20; b = 16; a = da; }
          }
        }

        const idx = (py * CS + pxi) * 4;
        px[idx] = r; px[idx + 1] = g; px[idx + 2] = b; px[idx + 3] = a;
      }
    }
    bctx.putImageData(imgData, 0, 0);

    // Soft mottling blotches: pale snow drifts and worn dirt patches, baked
    // into this same texture so they cost nothing extra at runtime.
    for (let i = 0; i < 18; i++) {
      const u = rng() * CS, v = rng() * CS, rad = 12 + rng() * 26;
      const snowy = rng() < 0.5;
      const grad = bctx.createRadialGradient(u, v, 0, u, v, rad);
      grad.addColorStop(0, snowy ? "rgba(238,243,250,0.17)" : "rgba(88,74,52,0.13)");
      grad.addColorStop(1, snowy ? "rgba(238,243,250,0)" : "rgba(88,74,52,0)");
      bctx.fillStyle = grad;
      bctx.beginPath(); bctx.arc(u, v, rad, 0, Math.PI * 2); bctx.fill();
    }
    const tex = new THREE.CanvasTexture(bc);
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(MAP_WORLD, MAP_WORLD),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false })
    );
    plane.rotation.x = -Math.PI / 2;
    plane.position.y = 0.03;
    plane.userData.arenaKeep = true;
    mapGroup.add(plane);
  }
  let currentMapSeed = "demo";
  function generateMap(seedStr) {
    currentMapSeed = seedStr || "demo";
    clearMap();
    const rng = makeRng(seedStr || "demo");
    buildRiver(rng);
    // Play-floor watchtowers stay off the combat map — the rampart's corner
    // guard towers sit outside the collision boundary.
    const scatter = (count, adder, gap) => {
      let made = 0, tries = 0;
      while (made < count && tries < count * 40) {
        tries++;
        const x = (rng() * 2 - 1) * (MAP_HALF - 4);
        const z = (rng() * 2 - 1) * (MAP_HALF - 4);
        if (inRiver(x, z) || collidesSolid(x, z, gap)) continue;
        adder(x, z); made++;
      }
    };
    // Spacing gaps scale with the props so the bigger pieces keep the same
    // proportional breathing room instead of crowding each other.
    scatter(18, (x, z) => addTree(x, z, rng), 2.4 * PROP_SCALE);
    scatter(3, (x, z) => addMountain(x, z, rng, 0), 2.2 * PROP_SCALE);  // small hillocks
    scatter(4, (x, z) => addMountain(x, z, rng, 1), 3.4 * PROP_SCALE);  // medium peaks
    scatter(2, (x, z) => addMountain(x, z, rng, 2), 4.8 * PROP_SCALE);  // large peaks
    scatter(10, (x, z) => addFallenLog(x, z, rng), 1.4 * PROP_SCALE);
    scatter(45, (x, z) => addGrass(x, z, rng), 0.6 * PROP_SCALE);
    addPebbleField(rng);
    flushDecoBits(); // all queued grass/tuft/flower boxes → one InstancedMesh
    buildBiomeOverlay(rng);
    paintSnowEdges();
    applyVisualFlags(visualFlags);
    markShadowDirty(LOBBY_SHADOW_SETTLE_MS);
    // Collision / LOS / spawn must use the same solids as the authoritative
    // match server. generateArena() is the shared source of truth; copying it
    // here keeps a future visual-only RNG draw from silently desyncing guns.
    const shared = generateArena(currentMapSeed);
    solids = shared.solids.map((s) => ({ x: s.x, z: s.z, r: s.r, low: !!s.low }));
    riverSegments = shared.riverSegments;
    riverHalfW = shared.riverHalfW;
  }
  // A free, dry spawn point anywhere on the map.
  // Pass a seeded rng (from makeRng) for deterministic placement across clients.
  function randomSpawn(rng) {
    const rand = rng || Math.random.bind(Math);
    for (let i = 0; i < 80; i++) {
      const x = (rand() * 2 - 1) * (MAP_HALF - 3);
      const z = (rand() * 2 - 1) * (MAP_HALF - 3);
      if (!inRiver(x, z) && !collidesSolid(x, z, BODY_R + 0.4)) return { x, z };
    }
    return {
      x: (rand() * 2 - 1) * (MAP_HALF - 3),
      z: (rand() * 2 - 1) * (MAP_HALF - 3),
    };
  }

  // -- State ----------------------------------------------------------------
  let perspective = "offline";
  let controllable = false;
  let matchPhase = "offline";
  let resultSent = false;
  let emitAcc = 0;
  let kills = 0;
  let viewIsGame = false;
  let localUserId = null;
  // Authoritative Durable Object path. False in demo and when
  // VITE_GAME_SERVER_URL is unset — those keep the existing local/Realtime sim.
  let authoritative = false;
  let dashHeld = false;
  let authDashPulse = 0;
  let authAttackPulse = 0;
  // Sniper: keep the attack flag raised after the local charge finishes until
  // the server confirms the shot (sniper cooldown starts, or a shot/hit), with
  // a 1 s safety timeout. Older servers needed ~0.45 s of held attack.
  let sniperHoldUntil = 0;
  // Movement prediction / reconciliation (authoritative PvP).
  const inputLog = createInputLog();
  let netArena = null;
  let netArenaSeed = null;
  let getNetRtt = () => null;
  let flushNetIntent = () => {};
  let reconcileBase = null; // { row, snapT, at } latest authoritative local state
  let lastServerSeqSeen = null;
  let lastSentSeq = 0;
  // Optimistic local ranged shot waiting for the matching server snapshot / event.
  let pendingLocalShot = null; // { weapon, seq, until }

  // Ease the rendered local fighter toward the position predicted from the
  // latest authoritative snapshot plus the inputs sent since. Runs every frame
  // so replay differences are corrected smoothly instead of in 20 Hz steps.
  function reconcileLocalPlayer(dt) {
    if (!authoritative || !reconcileBase || player.dead) return;
    const rtt = getNetRtt();
    const now = performance.now();
    const pred = predictFromSnapshot({
      arena: predictionArena(), row: reconcileBase.row, snapT: reconcileBase.snapT, log: inputLog,
      snapshotAt: reconcileBase.at, nowMs: now,
      rttMs: rtt == null ? 100 : rtt,
    });
    const dx = pred.x - player.group.position.x;
    const dz = pred.z - player.group.position.z;
    const err = Math.hypot(dx, dz);
    if (err > 3) {
      player.group.position.x = pred.x;
      player.group.position.z = pred.z;
    } else if (err > 0.04) {
      const k = dt > 0 ? 1 - Math.pow(0.0005, dt) : 0.3;
      player.group.position.x += dx * k;
      player.group.position.z += dz * k;
    }
  }

  function predictionArena() {
    if (!netArena || netArenaSeed !== currentMapSeed) {
      netArena = generateArena(currentMapSeed);
      netArenaSeed = currentMapSeed;
    }
    return netArena;
  }
  let authAimX = 0;
  let authAimZ = 0;
  let lastMoveX = 0;
  let lastMoveZ = 0;

  // -- Combat ---------------------------------------------------------------
  const ARRIVE = 0.06;
  const bullets = [];
  function moveStep(f, tx, tz, dt) {
    const px = f.group.position.x, pz = f.group.position.z;
    const dx = tx - px, dz = tz - pz;
    const dist = Math.hypot(dx, dz);
    if (dist <= ARRIVE) return true;
    const slow = inRiver(px, pz) ? RIVER_SLOW : 1;
    const step = Math.min(f.speed * slow * dt, dist);
    const lim = MAP_HALF - 0.5;
    const ndx = dx / dist, ndz = dz / dist;
    const nx = Math.max(-lim, Math.min(lim, px + ndx * step));
    const nz = Math.max(-lim, Math.min(lim, pz + ndz * step));
    f.facing = Math.atan2(dx, dz);
    if (!collidesSolid(nx, nz, BODY_R) && !collidesFish(nx, nz, BODY_R)) {
      f.group.position.x = nx; f.group.position.z = nz;
      f.walkPhase += dt * f.speed * 1.6;
      f.moving = true;
      return false;
    }

    // Direct path blocked — find the nearest solid intersecting our path.
    let blocker = null, blockerDSq = Infinity;
    const clearance = BODY_R;
    for (const s of solids) {
      const sdx = s.x - px, sdz = s.z - pz;
      const t = Math.max(0, Math.min(dist, sdx * ndx + sdz * ndz));
      const cx = px + ndx * t, cz = pz + ndz * t;
      const perpSq = (s.x - cx) ** 2 + (s.z - cz) ** 2;
      const limit = s.r + clearance;
      if (perpSq < limit * limit) {
        const dSq = sdx * sdx + sdz * sdz;
        if (dSq < blockerDSq) { blockerDSq = dSq; blocker = s; }
      }
    }

    // Direct path blocked: turn a right angle off the heading and step sideways
    // to slip past the obstacle, then resume chasing on the next frames. The
    // two 90° options are left (-ndz, ndx) and right (ndz, -ndx); prefer the
    // one that steers away from the blocker's centre, fall back to the other.
    let leftFirst = true;
    if (blocker) {
      // cross of heading × (heading→blocker): >0 means blocker sits to the
      // left, so turning right clears it (and vice versa).
      const cross = ndx * (blocker.z - pz) - ndz * (blocker.x - px);
      leftFirst = cross < 0;
    }
    const perps = leftFirst
      ? [[-ndz, ndx], [ndz, -ndx]]
      : [[ndz, -ndx], [-ndz, ndx]];
    for (const [tx90, tz90] of perps) {
      const anx = Math.max(-lim, Math.min(lim, px + tx90 * step));
      const anz = Math.max(-lim, Math.min(lim, pz + tz90 * step));
      if (!collidesSolid(anx, anz, BODY_R) && !collidesFish(anx, anz, BODY_R)) {
        f.group.position.x = anx; f.group.position.z = anz;
        f.facing = Math.atan2(tx90, tz90);
        f.walkPhase += dt * f.speed * 1.6;
        f.moving = true;
        return false;
      }
    }
    return false;
  }
  // Networked opponent interpolation: snap on big jumps (teleport / first
  // packet), otherwise close the gap fast enough to keep pace with the remote
  // player. A fixed catch-up rate keeps motion smooth without trailing behind.
  function netMove(f, tx, tz, dt) {
    const dx = tx - f.group.position.x, dz = tz - f.group.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= ARRIVE) { f.moving = false; return; }
    if (dist > 6) {
      f.group.position.x = tx; f.group.position.z = tz;
      f.facing = Math.atan2(dx, dz);
      return;
    }
    const step = Math.min(dist, Math.max(dist * 16, 8) * dt);
    f.group.position.x += dx / dist * step;
    f.group.position.z += dz / dist * step;
    f.facing = Math.atan2(dx, dz);
    f.walkPhase += dt * f.speed * 1.6;
    f.moving = true;
  }
  // Broadcast the local player's authoritative state. Throttled in the loop,
  // but also forced the instant our HP changes so opponents' bars track damage.
  function emitState() {
    if (perspective !== "player") return;
    emitAcc = 0;
    options.onLocalState?.({
      x: +player.group.position.x.toFixed(2), z: +player.group.position.z.toFixed(2),
      hp: player.hp, maxHp: player.maxHp, facing: +player.facing.toFixed(2),
      weapon: player.weapon.id, name: player.name, level: player.level,
      skin: playerAppearance?.style || "1"
    });
  }
  function applyDamage(def, dmg, bySelf = false) {
    if (def.dead) return;
    // Server owns HP / elims in authoritative PvP. Keep the hurt flash only.
    if (authoritative && foeMode === "net") {
      def.hurt = 0.18;
      return;
    }
    def.hp = Math.max(0, def.hp - dmg);
    def.hurt = 0.18;
    if (bySelf && def !== player) demoDamage += dmg;
    showHitFeedback(def, dmg, bySelf);
    if (def.hp <= 0) {
      killFighter(def);
      // Shadow-ledger (Option A): when the LOCAL player lands a lethal blow on a
      // networked opponent, surface a kill event so the server can corroborate
      // the death independently of any client's self-reported HP.
      if (bySelf && def !== player && def.userId && foeMode === "net") {
        options.onLocalKill?.({ victimId: def.userId });
      }
    }
    if (def === player && foeMode === "net") emitState();
  }

  // -- Combat feel ----------------------------------------------------------
  let demoDamage = 0;
  let demoStartedAt = 0;
  let camShake = 0;
  let dashCd = 0;
  let dashLeft = 0;
  let dashDx = 0;
  let dashDz = 0;
  let globalFireCd = 0;
  const weaponCds = { frag: 0, sword: 0, pistol: 0, sniper: 0 };
  const recentHits = []; // { t, dmg } rolling 1s window for the 50 DPS cap
  const hitBursts = [];
  const dashTrails = [];
  let audioCtx = null;
  let pendingSniper = null;
  const DASH_CD = 3.5;
  const DASH_TIME = 0.16;
  const DASH_DIST = 7.2;
  const GLOBAL_FIRE_GAP = 0.25; // 4 hits/sec ceiling

  function weaponCdLeft(id) {
    return id === "frag" ? fragCd : (weaponCds[id] || 0);
  }
  function recentDps() {
    const now = performance.now();
    while (recentHits.length && now - recentHits[0].t > 1000) recentHits.shift();
    return recentHits.reduce((s, h) => s + h.dmg, 0);
  }
  function canCommitAttack(w, nextDmg) {
    if (!w) return false;
    if (weaponCdLeft(w.id) > 0 || globalFireCd > 0) return false;
    if (recentDps() + nextDmg > 50) return false;
    return true;
  }
  function markAttack(w, dmg) {
    if (w.id === "frag") fragCd = w.cd;
    else weaponCds[w.id] = w.cd;
    player.cdTimer = w.cd;
    globalFireCd = GLOBAL_FIRE_GAP;
    recentHits.push({ t: performance.now(), dmg: Math.max(0, dmg || 0) });
  }

  function ensureAudio() {
    if (!settings.sound) return null;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      return audioCtx;
    } catch {
      return null;
    }
  }
  function tone(freq, dur, type, gain) {
    const ctx = ensureAudio();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    g.gain.setValueAtTime(gain, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + dur);
  }
  function playHitConfirm() { tone(880, 0.06, "square", 0.045); }
  function playElimChime() {
    tone(523, 0.12, "triangle", 0.06);
    setTimeout(() => tone(784, 0.16, "triangle", 0.05), 90);
  }

  function flashFighter(f) {
    if (!f?.group) return;
    f.group.traverse((obj) => {
      const mat = obj.material;
      if (!mat || !mat.emissive) return;
      if (mat.userData._flashSaved == null) {
        mat.userData._flashSaved = mat.emissive.getHex();
        mat.userData._flashInt = mat.emissiveIntensity ?? 1;
      }
      mat.emissive.setHex(0xfff2f2);
      mat.emissiveIntensity = 1.4;
    });
    f.flashUntil = performance.now() + 120;
  }
  function restoreFlash(f) {
    if (!f?.flashUntil || performance.now() < f.flashUntil) return;
    f.flashUntil = 0;
    f.group.traverse((obj) => {
      const mat = obj.material;
      if (!mat || mat.userData._flashSaved == null) return;
      mat.emissive.setHex(mat.userData._flashSaved);
      mat.emissiveIntensity = mat.userData._flashInt ?? 1;
      mat.userData._flashSaved = null;
    });
  }
  function spawnDamageNumber(f, dmg) {
    if (!viewIsGame || !hudRoot) return;
    const el = document.createElement("div");
    el.className = "dmg-float game-ui";
    el.textContent = String(Math.round(dmg));
    hudRoot.appendChild(el);
    const born = performance.now();
    const tick = () => {
      const age = (performance.now() - born) / 700;
      if (age >= 1 || !f.group) { el.remove(); return; }
      const rect = mount.getBoundingClientRect();
      _bv.set(f.group.position.x, 3.4 * CHAR_SCALE + age * 1.2, f.group.position.z).project(camera);
      el.style.left = (rect.left + (_bv.x * 0.5 + 0.5) * rect.width) + "px";
      el.style.top = (rect.top + (-_bv.y * 0.5 + 0.5) * rect.height) + "px";
      el.style.opacity = String(1 - age);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  function spawnHitBurst(x, z, heavy) {
    const n = heavy ? 14 : 8;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(n * 3);
    const vel = [];
    for (let i = 0; i < n; i++) {
      pos[i * 3] = x; pos[i * 3 + 1] = 1.2; pos[i * 3 + 2] = z;
      vel.push({
        x: (Math.random() - 0.5) * (heavy ? 8 : 5),
        y: 1.5 + Math.random() * 3,
        z: (Math.random() - 0.5) * (heavy ? 8 : 5),
      });
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({ color: heavy ? 0xff5533 : 0xffe6a8, size: heavy ? 0.28 : 0.18, transparent: true, opacity: 0.95 });
    const pts = new THREE.Points(geo, mat);
    scene.add(pts);
    hitBursts.push({ pts, vel, t: 0, life: heavy ? 0.38 : 0.26 });
  }
  function showHitFeedback(def, dmg, bySelf) {
    if (!viewIsGame || dmg <= 0) return;
    flashFighter(def);
    spawnDamageNumber(def, dmg);
    spawnHitBurst(def.group.position.x, def.group.position.z, dmg >= 20);
    if (dmg >= 20 || dmg >= 18) camShake = Math.max(camShake, dmg >= 22 ? 0.28 : 0.16);
    if (bySelf) playHitConfirm();
    if (def.hp <= 0) playElimChime();
  }
  function updateHitBursts(dt) {
    for (let i = hitBursts.length - 1; i >= 0; i--) {
      const b = hitBursts[i];
      b.t += dt;
      const arr = b.pts.geometry.attributes.position;
      for (let k = 0; k < b.vel.length; k++) {
        arr.array[k * 3] += b.vel[k].x * dt;
        arr.array[k * 3 + 1] += b.vel[k].y * dt;
        arr.array[k * 3 + 2] += b.vel[k].z * dt;
        b.vel[k].y -= 9 * dt;
      }
      arr.needsUpdate = true;
      b.pts.material.opacity = Math.max(0, 1 - b.t / b.life);
      if (b.t >= b.life) {
        scene.remove(b.pts);
        b.pts.geometry.dispose();
        b.pts.material.dispose();
        hitBursts.splice(i, 1);
      }
    }
    restoreFlash(player);
    foeList().forEach(restoreFlash);
  }

  function dashDirection() {
    camera.updateMatrixWorld(false);
    _wasdR.setFromMatrixColumn(camera.matrixWorld, 0); _wasdR.y = 0; _wasdR.normalize();
    _wasdF.setFromMatrixColumn(camera.matrixWorld, 1); _wasdF.y = 0; _wasdF.normalize();
    let mdx = 0, mdz = 0;
    if (wasd.w) { mdx += _wasdF.x; mdz += _wasdF.z; }
    if (wasd.s) { mdx -= _wasdF.x; mdz -= _wasdF.z; }
    if (wasd.a) { mdx -= _wasdR.x; mdz -= _wasdR.z; }
    if (wasd.d) { mdx += _wasdR.x; mdz += _wasdR.z; }
    const len = Math.hypot(mdx, mdz);
    if (len > 0.01) return { x: mdx / len, z: mdz / len };
    return { x: Math.sin(player.facing), z: Math.cos(player.facing) };
  }
  function tryDash() {
    if (!controllable || player.dead || dashCd > 0 || dashLeft > 0) return;
    const dir = dashDirection();
    dashDx = dir.x; dashDz = dir.z;
    dashLeft = DASH_TIME;
    dashCd = DASH_CD;
    player.facing = Math.atan2(dashDx, dashDz);
    player.attackTarget = null;
    pendingSniper = null;
    spawnDashTrail(player);
    playDashSfx();
    lastLocalDashAt = performance.now();
    if (authoritative) {
      authDashPulse = 4;
      flushNetIntent();
    }
  }
  function spawnDashTrail(f = player) {
    const src = f?.group || player.group;
    const mesh = new THREE.Mesh(
      new THREE.RingGeometry(0.35, 0.7, 16),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.7, side: THREE.DoubleSide })
    );
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(src.position.x, 0.08, src.position.z);
    scene.add(mesh);
    dashTrails.push({ mesh, t: 0 });
  }
  function playDashSfx() { tone(220, 0.08, "sawtooth", 0.035); }
  // Shared shot / slash VFX. Geometries and bullet materials live for the
  // lifetime of the match view; per-instance flash/slash materials are pooled
  // so opacity can animate independently without allocating every shot.
  function markShared(res) {
    if (res) res.userData.shared = true;
    return res;
  }
  const vfxGeo = {
    muzzle: markShared(new THREE.SphereGeometry(0.22, 6, 5)),
    slash: markShared(new THREE.RingGeometry(0.45, 1.15, 12, 1, 0, Math.PI * 0.9)),
    pistolBase: markShared(new THREE.SphereGeometry(0.13 * 1.35, 6, 5)),
    pistolTip: markShared(new THREE.SphereGeometry(0.13, 6, 5)),
    sniperBase: markShared(new THREE.SphereGeometry(0.22 * 1.35, 6, 5)),
    sniperTip: markShared(new THREE.SphereGeometry(0.22, 6, 5)),
  };
  const vfxMat = {
    bulletBase: markShared(new THREE.MeshBasicMaterial({ color: 0x0a0a0a })),
    bulletTip: markShared(new THREE.MeshBasicMaterial({ color: 0xFFD700 })),
  };
  const muzzlePool = [];
  const slashPool = [];
  const bulletPool = [];
  function takeMuzzleMesh() {
    const mesh = muzzlePool.pop() || new THREE.Mesh(
      vfxGeo.muzzle,
      markShared(new THREE.MeshBasicMaterial({ color: 0xfff2a8, transparent: true, opacity: 0.95 })),
    );
    mesh.material.opacity = 0.95;
    mesh.scale.setScalar(1);
    mesh.visible = true;
    return mesh;
  }
  function takeSlashMesh() {
    const mesh = slashPool.pop() || new THREE.Mesh(
      vfxGeo.slash,
      markShared(new THREE.MeshBasicMaterial({ color: 0xffe6a8, transparent: true, opacity: 0.85, side: THREE.DoubleSide })),
    );
    mesh.material.opacity = 0.85;
    mesh.scale.setScalar(1);
    mesh.visible = true;
    return mesh;
  }
  function takeBulletGroup(sniper) {
    const g = bulletPool.pop() || (() => {
      const group = new THREE.Group();
      group.add(new THREE.Mesh(vfxGeo.pistolBase, vfxMat.bulletBase));
      group.add(new THREE.Mesh(vfxGeo.pistolTip, vfxMat.bulletTip));
      return group;
    })();
    g.children[0].geometry = sniper ? vfxGeo.sniperBase : vfxGeo.pistolBase;
    g.children[1].geometry = sniper ? vfxGeo.sniperTip : vfxGeo.pistolTip;
    g.visible = true;
    return g;
  }
  const muzzleFlashes = [];
  function spawnMuzzleFlash(att) {
    if (!att?.group) return;
    const fx = Math.sin(att.facing), fz = Math.cos(att.facing);
    const flash = takeMuzzleMesh();
    flash.position.set(att.group.position.x + fx * 0.85, 1.5 * CHAR_SCALE, att.group.position.z + fz * 0.85);
    scene.add(flash);
    muzzleFlashes.push({ mesh: flash, t: 0 });
  }
  function updateMuzzleFlashes(dt) {
    for (let i = muzzleFlashes.length - 1; i >= 0; i--) {
      const fl = muzzleFlashes[i];
      fl.t += dt;
      fl.mesh.material.opacity = Math.max(0, 0.95 * (1 - fl.t / 0.08));
      fl.mesh.scale.setScalar(1 + fl.t * 8);
      if (fl.t >= 0.08) {
        scene.remove(fl.mesh);
        muzzlePool.push(fl.mesh);
        muzzleFlashes.splice(i, 1);
      }
    }
  }
  const slashFx = [];
  function spawnSlash(f) {
    if (!f?.group) return;
    const mesh = takeSlashMesh();
    mesh.rotation.x = -Math.PI / 2;
    mesh.rotation.z = -f.facing;
    mesh.position.set(f.group.position.x, 0.9 * CHAR_SCALE, f.group.position.z);
    scene.add(mesh);
    slashFx.push({ mesh, t: 0 });
  }
  function updateSlashFx(dt) {
    for (let i = slashFx.length - 1; i >= 0; i--) {
      const s = slashFx[i];
      s.t += dt;
      s.mesh.material.opacity = Math.max(0, 0.85 * (1 - s.t / 0.18));
      s.mesh.scale.setScalar(1 + s.t * 2.4);
      if (s.t >= 0.18) {
        scene.remove(s.mesh);
        slashPool.push(s.mesh);
        slashFx.splice(i, 1);
      }
    }
  }
  let lastLocalShotAt = 0;
  let lastLocalSwingAt = 0;
  let lastLocalDashAt = 0;
  let lastLocalGrenadeAt = 0;
  const recentBlasts = new Map();
  function spawnGrenadeBlast(tx, tz) {
    const key = `${Number(tx).toFixed(1)},${Number(tz).toFixed(1)}`;
    const now = performance.now();
    if (recentBlasts.has(key) && now - recentBlasts.get(key) < 800) return;
    recentBlasts.set(key, now);
    playSfx("frag");
    camShake = Math.max(camShake, 0.32);
    spawnHitBurst(tx, tz, true);
    const blastR = WEAPONS.frag.blastRadius;
    const flashGeo = new THREE.SphereGeometry(blastR, 8, 6);
    const flashMat = new THREE.MeshBasicMaterial({ color: 0xff8800, transparent: true, opacity: 0.75 });
    const flash = new THREE.Mesh(flashGeo, flashMat);
    flash.position.set(tx, 1, tz);
    scene.add(flash);
    explosions.push({ mesh: flash, t: 0 });
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.4, blastR, 24),
      new THREE.MeshBasicMaterial({ color: 0xffcc66, transparent: true, opacity: 0.7, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(tx, 0.12, tz);
    scene.add(ring);
    explosions.push({ mesh: ring, t: 0 });
  }
  function updateDash(dt) {
    if (dashCd > 0) dashCd = Math.max(0, dashCd - dt);
    if (dashLeft > 0) {
      const step = (DASH_DIST / DASH_TIME) * dt;
      const lim = MAP_HALF - 0.5;
      const nx = Math.max(-lim, Math.min(lim, player.group.position.x + dashDx * step));
      const nz = Math.max(-lim, Math.min(lim, player.group.position.z + dashDz * step));
      if (!collidesSolid(nx, nz, BODY_R) && !collidesFish(nx, nz, BODY_R)) {
        player.group.position.x = nx;
        player.group.position.z = nz;
      }
      dashLeft -= dt;
      if (dashLeft <= 0) dashLeft = 0;
      if (Math.random() < 0.45) spawnDashTrail();
    }
    for (let i = dashTrails.length - 1; i >= 0; i--) {
      const tr = dashTrails[i];
      tr.t += dt;
      tr.mesh.material.opacity = Math.max(0, 0.7 * (1 - tr.t / 0.28));
      tr.mesh.scale.setScalar(1 + tr.t * 2.2);
      if (tr.t >= 0.28) {
        scene.remove(tr.mesh);
        tr.mesh.geometry.dispose();
        tr.mesh.material.dispose();
        dashTrails.splice(i, 1);
      }
    }
    if (dashPill) {
      const ready = dashCd <= 0;
      dashPill.classList.toggle("ready", ready);
      dashPill.textContent = ready ? "DASH" : `DASH ${dashCd.toFixed(1)}s`;
    }
  }

  // `impact` is an { x, z } point where the shot is stopped by a solid before it
  // can reach `def`. When given, the bullet flies to that point and deals no
  // damage — the obstruction soaks the round.
  function fireBullet(att, def, dmg, deal, weapon, impact = null) {
    // One choke point for every ranged shot — player, AI raider, or a
    // network opponent's mirrored attack — so gun audio lives in a single spot.
    // Each gun gets its own report: pistol → pistol, sniper → sniper.
    playSfx(weapon?.id === "sniper" ? "sniper" : "pistol");
    spawnMuzzleFlash(att);
    if (att === player) {
      lastLocalShotAt = performance.now();
      pendingLocalShot = {
        weapon: weapon?.id || "pistol",
        seq: lastSentSeq,
        until: lastLocalShotAt + LOCAL_SHOT_PENDING_MS,
      };
    }
    const bulletSpeed = weapon?.bulletSpeed ?? 46;
    const bGroup = takeBulletGroup(weapon?.id === "sniper");
    const fx = Math.sin(att.facing), fz = Math.cos(att.facing);
    bGroup.position.set(att.group.position.x + fx * 0.8, 1.5 * CHAR_SCALE, att.group.position.z + fz * 0.8);
    scene.add(bGroup);
    const target = impact
      ? new THREE.Vector3(impact.x, 1.45 * CHAR_SCALE, impact.z)
      : new THREE.Vector3(def.group.position.x, 1.45 * CHAR_SCALE, def.group.position.z);
    bullets.push({ mesh: bGroup, def: impact ? null : (deal ? def : null), dmg, bySelf: att === player, speed: bulletSpeed, target });
  }
  function updateBullets(dt) {
    for (let i = bullets.length - 1; i >= 0; i--) {
      const b = bullets[i];
      _bulletDir.subVectors(b.target, b.mesh.position);
      const dist = _bulletDir.length(), step = b.speed * dt;
      if (dist <= step || dist < 0.5) {
        if (b.def && !b.def.dead) applyDamage(b.def, b.dmg, b.bySelf);
        scene.remove(b.mesh);
        bulletPool.push(b.mesh);
        bullets.splice(i, 1);
      } else {
        b.mesh.position.addScaledVector(_bulletDir.normalize(), step);
      }
    }
  }

  const grenades = [];
  const explosions = [];
  function fireGrenade(att, tx, tz, dmg) {
    const sx = att.group.position.x, sz = att.group.position.z;
    const dist = Math.hypot(tx - sx, tz - sz);
    const duration = Math.max(0.5, dist / 22);
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.24, 6, 5),
      new THREE.MeshBasicMaterial({ color: 0x222222 })
    );
    mesh.position.set(sx, 1.3, sz);
    scene.add(mesh);
    grenades.push({ mesh, att, sx, sz, tx, tz, elapsed: 0, duration, phase: "flying", fuseTimer: 0, dmg, deal: att === player });
    if (att === player) lastLocalGrenadeAt = performance.now();
  }
  function updateGrenades(dt) {
    for (let i = grenades.length - 1; i >= 0; i--) {
      const g = grenades[i];
      if (g.phase === "flying") {
        g.elapsed += dt;
        const t = Math.min(1, g.elapsed / g.duration);
        g.mesh.position.set(
          g.sx + (g.tx - g.sx) * t,
          1.0 + 4.5 * Math.sin(Math.PI * t),
          g.sz + (g.tz - g.sz) * t
        );
        if (t >= 1) { g.phase = "fuse"; g.fuseTimer = 0; }
      } else {
        g.fuseTimer += dt;
        g.mesh.visible = (Math.floor(g.fuseTimer * 10) % 2 === 0);
        if (g.fuseTimer >= 1.0) {
          // AOE explosion
          spawnGrenadeBlast(g.tx, g.tz);
          const blastR = WEAPONS.frag.blastRadius;
          const allFighters = [player, ...foeList()];
          for (const f of allFighters) {
            if (f.dead || !f.connected) continue;
            if (f === g.att) continue; // thrower doesn't self-damage
            if (foeMode === "net" && f !== player && !g.deal) continue; // PvP: remote grenade only hits local player here; others resolve on their clients
            const d = Math.hypot(f.group.position.x - g.tx, f.group.position.z - g.tz);
            if (d <= blastR) {
              const dmg = Math.max(1, Math.round(g.dmg * (1 - d / blastR)));
              applyDamage(f, dmg, g.deal && f !== player);
              // Grenade damage is only known here — blast falloff, splash on
              // bystanders, or a clean miss — so the settlement ledger is fed
              // per victim actually hit, not from the aim at throw time.
              if (g.deal && f !== player && f.userId && foeMode === "net") {
                options.onGrenadeDamage?.({ victimId: f.userId, dmg });
              }
            }
          }
          scene.remove(g.mesh);
          disposeObject3D(g.mesh);
          grenades.splice(i, 1);
        }
      }
    }
  }
  function updateExplosions(dt) {
    for (let i = explosions.length - 1; i >= 0; i--) {
      const ex = explosions[i];
      ex.t += dt;
      if (ex.t >= 0.45) {
        scene.remove(ex.mesh);
        disposeObject3D(ex.mesh);
        explosions.splice(i, 1);
      } else {
        ex.mesh.material.opacity = 0.75 * (1 - ex.t / 0.45);
        ex.mesh.scale.setScalar(1 + ex.t * 3);
      }
    }
  }
  // Returns true once the attack is committed (cooldown started), so the
  // caller can stop after a single strike rather than auto-repeating.
  function playerAttack(def) {
    if (def.dead || player.hp <= 0) return false;
    const w = player.weapon;
    const preview = Math.max(1, Math.round(w.atk + w.atkVar));
    if (!canCommitAttack(w, preview)) return false;
    markAttack(w, preview);
    player.atkAnim = 0.32;
    // Melee swing sound fires on commit (ranged shots are voiced in fireBullet).
    if (!w.ranged && !w.isGrenade) {
      playSfx("melee");
      spawnSlash(player);
      lastLocalSwingAt = performance.now();
    }
    // Trees / snow mountains in the way stop the attack. Melee simply deflects
    // (swing plays, no hit); a ranged shot still leaves the barrel and thuds
    // into the obstruction, dealing no damage to the sheltered target.
    if (losBlocked(player.group.position.x, player.group.position.z, def.group.position.x, def.group.position.z)) {
      if (w.ranged) {
        const impact = rayBlockHit(player.group.position.x, player.group.position.z, def.group.position.x, def.group.position.z)
          || { x: def.group.position.x, z: def.group.position.z };
        fireBullet(player, def, 0, false, w, impact);
      }
      return true;
    }
    let dmg = Math.max(1, Math.round(w.atk + (Math.random() * 2 - 1) * w.atkVar));
    if (inRiver(player.group.position.x, player.group.position.z)) dmg = Math.max(1, Math.round(dmg * RIVER_ATK));
    if (foeMode === "net") {
      authAimX = def.group.position.x;
      authAimZ = def.group.position.z;
      authAttackPulse = 4;
      if (authoritative) {
        if (w.id === "sniper") sniperHoldUntil = performance.now() + 1000;
        if (w.ranged) fireBullet(player, def, 0, false, w);
        flushNetIntent();
        return true;
      }
      // Optimistic: apply the same damage locally and tell everyone. All
      // clients compute from the identical dmg, so the target's bar drops
      // instantly here instead of after a network round-trip.
      if (w.ranged) fireBullet(player, def, dmg, true, w);
      else applyDamage(def, dmg, true);
      options.onAttack?.({ fromId: localUserId, targetId: def.userId, weapon: w.id, dmg, ranged: !!w.ranged });
    } else {
      if (w.ranged) fireBullet(player, def, dmg, true, w);
      else applyDamage(def, dmg);
    }
    return true;
  }
  function aiAttackOne(e) {
    if (e.cdTimer > 0 || player.dead || e.hp <= 0) return;
    const w = e.weapon;
    e.cdTimer = w.cd;
    e.atkAnim = 0.32;
    if (!w.ranged && !w.isGrenade) playSfx("melee");
    if (losBlocked(e.group.position.x, e.group.position.z, player.group.position.x, player.group.position.z)) {
      if (w.ranged) {
        const impact = rayBlockHit(e.group.position.x, e.group.position.z, player.group.position.x, player.group.position.z)
          || { x: player.group.position.x, z: player.group.position.z };
        fireBullet(e, player, 0, false, w, impact);
      }
      return;
    }
    let dmg = Math.max(1, Math.round(w.atk + (Math.random() * 2 - 1) * w.atkVar));
    // AI swords hit softer than a player's so raiders don't shred you up close.
    if (!w.ranged) dmg = Math.max(1, Math.round(dmg * AI_MELEE_MULT));
    if (inRiver(e.group.position.x, e.group.position.z)) dmg = Math.max(1, Math.round(dmg * RIVER_ATK));
    if (w.ranged) fireBullet(e, player, dmg, true, w);
    else applyDamage(player, dmg);
  }
  function killFighter(f) {
    playSfx("dead");
    f.dead = true;
    f.moving = false;
    f.deadTimer = f.isPlayer ? 1.8 : 2.2;
    if (foeMode === "ai" && aiRaiders.includes(f)) kills++;
    if (f.isPlayer) fragRing.visible = false;
  }
  function handleDead(f, dt) {
    f.group.rotation.z = Math.min(Math.PI / 2, f.group.rotation.z + dt * 5);
    f.group.position.y = Math.max(-0.5, f.group.position.y - dt * 0.7);
    if (foeMode === "net") return; // no respawns in PvP
    // Demo matches are last-one-standing: no mid-fight respawns.
    if (viewIsGame && matchPhase === "active") return;
    f.deadTimer -= dt;
    if (f.deadTimer <= 0) respawn(f);
  }
  function respawn(f) {
    f.hp = f.maxHp; f.dead = false;
    f.group.rotation.z = 0; f.group.position.y = 0;
    f.cdTimer = 0; f.atkAnim = 0; f.hurt = 0; f.moving = false; f.chargeTimer = 0;
    const sp = randomSpawn();
    f.group.position.set(sp.x, 0, sp.z);
    if (f.isPlayer) { f.attackTarget = null; f.target = null; camCenter.set(sp.x, 0, sp.z); fragRing.visible = player.weapon?.isGrenade ?? false; }
  }
  function regen(f, dt) {
    // No regeneration in PvP: opponents clamp our HP with min() so it can never
    // rise on their screens, and the server derives HP as 100 − damage with no
    // regen either — local healing would only desync the three views and cause
    // "I survived on my screen but the server says I lost". Demo mode keeps it.
    if (foeMode === "net") return;
    if (f.hp >= f.maxHp || f.dead) { f.regenAcc = 0; return; }
    f.regenAcc += dt;
    if (f.regenAcc >= 2) { f.hp = Math.min(f.maxHp, f.hp + 1); f.regenAcc -= 2; }
  }
  function nearestFoe() {
    let best = null, bestD = Infinity;
    for (const f of foeList()) {
      if (!f.connected || f.dead) continue;
      const d = Math.hypot(f.group.position.x - player.group.position.x, f.group.position.z - player.group.position.z);
      if (d < bestD) { bestD = d; best = f; }
    }
    return best;
  }
  function localAutoMelee(p) {
    if (p.dead || p.weapon?.id !== "sword") return;
    if (weaponCdLeft("sword") > 0 || globalFireCd > 0) return;
    const w = WEAPONS.sword;
    let best = null, bestD = Infinity;
    for (const f of foeList()) {
      if (!f || f.dead || !f.connected) continue;
      const d = Math.hypot(f.group.position.x - p.group.position.x, f.group.position.z - p.group.position.z);
      if (d > w.range || d >= bestD) continue;
      if (losBlocked(p.group.position.x, p.group.position.z, f.group.position.x, f.group.position.z)) continue;
      bestD = d; best = f;
    }
    if (!best) return;
    const dmg = Math.max(1, Math.round(w.atk + (Math.random() * 2 - 1) * w.atkVar));
    if (recentDps() + dmg > 50) return;
    markAttack(w, dmg);
    p.atkAnim = 0.32;
    playSfx("melee");
    spawnSlash(p);
    lastLocalSwingAt = performance.now();
    p.facing = Math.atan2(best.group.position.x - p.group.position.x, best.group.position.z - p.group.position.z);
    let dealt = dmg;
    if (inRiver(p.group.position.x, p.group.position.z)) dealt = Math.max(1, Math.round(dealt * RIVER_ATK));
    if (foeMode === "net") {
      applyDamage(best, dealt, true);
      options.onAttack?.({ fromId: localUserId, targetId: best.userId, weapon: "sword", dmg: dealt, ranged: false });
    } else {
      applyDamage(best, dealt);
    }
  }

  function updatePlayer(dt) {
    const p = player;
    if (p.dead) { handleDead(p, dt); return; }
    if (p.cdTimer > 0) p.cdTimer -= dt;
    if (globalFireCd > 0) globalFireCd = Math.max(0, globalFireCd - dt);
    for (const id of Object.keys(weaponCds)) {
      if (weaponCds[id] > 0) weaponCds[id] = Math.max(0, weaponCds[id] - dt);
    }
    p.cdTimer = weaponCdLeft(p.weapon?.id);
    if (p.atkAnim > 0) p.atkAnim -= dt;
    regen(p, dt);
    p.moving = false;
    if (!controllable) return;
    if (dashLeft > 0) return;
    // Local modes (demo, and PvP over Realtime when no match server is set):
    // the sword swings by itself at the nearest valid opponent in range, the
    // same rule the authoritative server applies. Never stops movement.
    if (!authoritative) localAutoMelee(p);
    // A click on a rival is one attack. Sniper charge finishes that single
    // click; it does not keep firing while a target stays selected.
    if (pendingSniper) {
      const e = pendingSniper;
      const moving = wasd.w || wasd.a || wasd.s || wasd.d;
      const dist = Math.hypot(e.group.position.x - p.group.position.x, e.group.position.z - p.group.position.z);
      if (!e.connected || e.dead || moving || dist > (p.weapon.range ?? 0)) {
        pendingSniper = null;
        p.chargeTimer = 0;
      } else {
        p.facing = Math.atan2(e.group.position.x - p.group.position.x, e.group.position.z - p.group.position.z);
        p.chargeTimer += dt;
        p.atkAnim = Math.max(p.atkAnim, 0.1);
        if (p.chargeTimer >= (p.weapon.chargeTime ?? 0)) {
          pendingSniper = null;
          p.chargeTimer = 0;
          playerAttack(e);
        }
        return;
      }
    }
    {
      p.attackTarget = null;
      p.chargeTimer = 0;
      // Plant until the attack animation ends so a click-attack does not
      // resume walking on the next frame.
      // Local auto melee must not freeze movement while swinging.
      if (p.atkAnim > 0 && !authoritative && p.weapon?.id !== "sword") return;
      const anyWasd = wasd.w || wasd.a || wasd.s || wasd.d;
      if (anyWasd) {
        // Derive screen-right and screen-up projected on ground from camera matrix
        camera.updateMatrixWorld(false);
        _wasdR.setFromMatrixColumn(camera.matrixWorld, 0); _wasdR.y = 0; _wasdR.normalize();
        _wasdF.setFromMatrixColumn(camera.matrixWorld, 1); _wasdF.y = 0; _wasdF.normalize();
        let mdx = 0, mdz = 0;
        if (wasd.w) { mdx += _wasdF.x; mdz += _wasdF.z; }
        if (wasd.s) { mdx -= _wasdF.x; mdz -= _wasdF.z; }
        if (wasd.a) { mdx -= _wasdR.x; mdz -= _wasdR.z; }
        if (wasd.d) { mdx += _wasdR.x; mdz += _wasdR.z; }
        const mlen = Math.hypot(mdx, mdz) || 1;
        moveStep(p, p.group.position.x + mdx / mlen * 200, p.group.position.z + mdz / mlen * 200, dt);
        p.target = null;
        following = true;
      } else {
        if (p.target && moveStep(p, p.target.x, p.target.z, dt)) p.target = null;
      }
    }
  }
  function nearestAiTarget(e) {
    let best = null, bestD = Infinity;
    const consider = (f) => {
      if (!f || f === e || f.dead || !f.connected) return;
      const d = Math.hypot(f.group.position.x - e.group.position.x, f.group.position.z - e.group.position.z);
      if (d < bestD) { bestD = d; best = f; }
    };
    consider(player);
    if (viewIsGame && matchPhase === "active") aiRaiders.forEach(consider);
    return best;
  }
  function aiAttackTarget(e, target) {
    if (!target || e.cdTimer > 0 || target.dead || e.hp <= 0) return;
    const w = e.weapon;
    e.cdTimer = w.cd;
    e.atkAnim = 0.32;
    if (!w.ranged && !w.isGrenade) playSfx("melee");
    if (losBlocked(e.group.position.x, e.group.position.z, target.group.position.x, target.group.position.z)) {
      if (w.ranged) {
        const impact = rayBlockHit(e.group.position.x, e.group.position.z, target.group.position.x, target.group.position.z)
          || { x: target.group.position.x, z: target.group.position.z };
        fireBullet(e, target, 0, false, w, impact);
      }
      return;
    }
    let dmg = Math.max(1, Math.round(w.atk + (Math.random() * 2 - 1) * w.atkVar));
    if (!w.ranged) dmg = Math.max(1, Math.round(dmg * AI_MELEE_MULT));
    if (inRiver(e.group.position.x, e.group.position.z)) dmg = Math.max(1, Math.round(dmg * RIVER_ATK));
    if (w.ranged) fireBullet(e, target, dmg, true, w);
    else applyDamage(target, dmg);
  }
  function updateAi(dt) {
    for (const e of aiRaiders) {
      if (e.dead) { handleDead(e, dt); continue; }
      if (e.cdTimer > 0) e.cdTimer -= dt;
      if (e.atkAnim > 0) e.atkAnim -= dt;
      e.moving = false;
      regen(e, dt);
      if (!controllable && !(viewIsGame && matchPhase === "active")) { e.chargeTimer = 0; continue; }
      const target = nearestAiTarget(e);
      if (!target) { e.chargeTimer = 0; continue; }
      const dx = target.group.position.x - e.group.position.x, dz = target.group.position.z - e.group.position.z;
      const dist = Math.hypot(dx, dz);
      e.facing = Math.atan2(dx, dz);
      // Hold distance is weapon-aware so the mixed roster all engages correctly:
      // a sniper/pistol plants at range and snipes (never wandering closer than
      // it must), while a melee raider chases all the way into swing range
      // instead of freezing at the old fixed 22-unit stand-off and never hitting.
      const holdDist = e.weapon.ranged
        ? Math.min(AI_ENGAGE, e.weapon.range * 0.9)
        : Math.max(e.weapon.range * 0.6, 1.4);
      if (dist > holdDist) {
        // Too far to plant a reliable shot: chase the player down. moveStep
        // handles steering around trees, logs and the river on the way in.
        e.chargeTimer = 0;
        moveStep(e, target.group.position.x, target.group.position.z, dt);
      } else if (dist <= e.weapon.range) {
        // Within preferred combat distance and in range: plant, face them, and
        // fire — mirroring the player's sniper mechanic of holding the aim pose
        // for chargeTime before the shot is released.
        const ct = e.weapon.chargeTime ?? 0;
        if (ct > 0) {
          if (e.cdTimer <= 0) {
            e.chargeTimer += dt;
            e.atkAnim = Math.max(e.atkAnim, 0.1); // hold the aim pose while charging
            if (e.chargeTimer >= ct) { e.chargeTimer = 0; aiAttackTarget(e, target); }
          }
        } else {
          aiAttackTarget(e, target);
        }
      } else {
        e.chargeTimer = 0;
      }
    }
  }
  function updateNetFoe(f, dt) {
    if (f.dead) { handleDead(f, dt); return; }
    if (f.cdTimer > 0) f.cdTimer -= dt;
    if (f.atkAnim > 0) f.atkAnim -= dt;
    f.moving = false;
    if (authoritative && f.snapBuf?.length) {
      const pose = interpolateRemote(f.snapBuf, performance.now());
      if (pose) {
        const dx = pose.x - f.group.position.x, dz = pose.z - f.group.position.z;
        const dist = Math.hypot(dx, dz);
        f.group.position.x = pose.x;
        f.group.position.z = pose.z;
        if (dist > TELEPORT_DIST) f.walkPhase = 0;
        if (typeof pose.facing === "number") f.facing = pose.facing;
        if (dist > 0.02) {
          f.walkPhase += dt * f.speed * 1.6;
          f.moving = true;
        }
        return;
      }
    }
    if (f.netTarget) netMove(f, f.netTarget.x, f.netTarget.z, dt);
  }
  function updateVisual(f, dt) {
    if (f.dead) return;
    let da = f.facing - f.group.rotation.y;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    f.group.rotation.y += da * Math.min(1, dt * 12);
    const ease = Math.min(1, dt * 10);
    if (f.atkAnim > 0) {
      const k = 1 - f.atkAnim / 0.32;
      f.armR.rotation.x = f.weapon.ranged ? -1.25 * Math.sin(k * Math.PI) : (k < 0.4 ? -2 * (k / 0.4) : -2 + 2.9 * ((k - 0.4) / 0.6));
      f.legL.rotation.x += -f.legL.rotation.x * ease;
      f.legR.rotation.x += -f.legR.rotation.x * ease;
      f.armL.rotation.x += -f.armL.rotation.x * ease;
    } else {
      const sw = f.moving ? Math.sin(f.walkPhase) * 0.7 : 0;
      f.legL.rotation.x += (sw - f.legL.rotation.x) * ease;
      f.legR.rotation.x += (-sw - f.legR.rotation.x) * ease;
      f.armL.rotation.x += (-sw * 0.6 - f.armL.rotation.x) * ease;
      f.armR.rotation.x += (sw * 0.6 - f.armR.rotation.x) * ease;
    }
    const bob = f.moving ? Math.abs(Math.sin(f.walkPhase)) * 0.07 : 0;
    f.group.position.y += (bob - f.group.position.y) * ease;
    if (f.hurt > 0) f.hurt -= dt;
  }

  // -- Health bars ----------------------------------------------------------
  const _bv = new THREE.Vector3();
  const _sunOffset = new THREE.Vector3(20, 40, 12); // pre-alloc: reused every frame
  const _bulletDir = new THREE.Vector3();            // pre-alloc: reused per bullet per frame
  const _wasdR = new THREE.Vector3();
  const _wasdF = new THREE.Vector3();
  const wasd = { w: false, a: false, s: false, d: false };
  function updateBar(f) {
    if (!viewIsGame || !f.connected || f.dead || settings.hideHud) { f.bar.el.style.display = "none"; return; }
    const rect = mount.getBoundingClientRect();
    _bv.set(f.group.position.x, 3.05 * CHAR_SCALE, f.group.position.z).project(camera);
    if (_bv.z > 1) { f.bar.el.style.display = "none"; return; }
    f.bar.el.style.display = "block";
    f.bar.el.style.left = (rect.left + (_bv.x * 0.5 + 0.5) * rect.width) + "px";
    f.bar.el.style.top = (rect.top + (-_bv.y * 0.5 + 0.5) * rect.height) + "px";
    f.bar.fill.style.width = (Math.max(0, f.hp / f.maxHp) * 100) + "%";
    f.bar.fill.style.background = f.hurt > 0 ? "#ff6b6b" : f.bar.color;
    f.bar.name.textContent = f.name;
    f.bar.level.textContent = "LVL " + (f.level ?? 1);
  }

  // -- Picking --------------------------------------------------------------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const _hit = new THREE.Vector3();
  function pickFoe() {
    let best = null, bestDist = Infinity;
    for (const f of foeList()) {
      if (!f.connected || f.dead) continue;
      const hits = raycaster.intersectObject(f.group, true);
      if (hits.length && hits[0].distance < bestDist) { bestDist = hits[0].distance; best = f; }
    }
    return best;
  }
  function handleTap(cx, cy) {
    if (!controllable || player.dead) return;
    const rect = mount.getBoundingClientRect();
    pointer.x = ((cx - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((cy - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const foe = pickFoe();
    if (foe) {
      if (player.weapon.isGrenade) {
        // Frag equipped — throw grenade to foe's feet instead of pursuing
        const tx = foe.group.position.x, tz = foe.group.position.z;
        const dist = Math.hypot(tx - player.group.position.x, tz - player.group.position.z);
        if (dist > player.weapon.range) {
          player.target = new THREE.Vector3(tx, 0, tz);
          setMarker(tx, tz, theme.markerMove[0], theme.markerMove[1]);
          selectSlot(prevSlot !== 1 ? prevSlot : 2);
          return;
        }
        const dmg = Math.max(1, Math.round(player.weapon.atk + (Math.random() * 2 - 1) * player.weapon.atkVar));
        if (!canCommitAttack(WEAPONS.frag, dmg)) return;
        markAttack(WEAPONS.frag, dmg);
        player.atkAnim = 0.32;
        authAimX = tx; authAimZ = tz; authAttackPulse = 4;
        fireGrenade(player, tx, tz, dmg);
        if (authoritative) flushNetIntent();
        if (!authoritative) options.onAttack?.({ fromId: localUserId, targetId: foe.userId, weapon: "frag", dmg, ranged: false, isGrenade: true, tx, tz });
        setMarker(tx, tz, 0xff8800, 0xcc5500);
        selectSlot(prevSlot !== 1 ? prevSlot : 2);
        return;
      }
      if (settings.centerCamera) following = true;
      setMarker(foe.group.position.x, foe.group.position.z, theme.markerAttack[0], theme.markerAttack[1]);
      player.target = null;
      player.attackTarget = null;
      const dx = foe.group.position.x - player.group.position.x;
      const dz = foe.group.position.z - player.group.position.z;
      const dist = Math.hypot(dx, dz);
      player.facing = Math.atan2(dx, dz);
      if (dist > player.weapon.range) {
        player.target = new THREE.Vector3(foe.group.position.x, 0, foe.group.position.z);
        return;
      }
      if ((player.weapon.chargeTime ?? 0) > 0) {
        pendingSniper = foe;
        player.chargeTimer = 0;
        // Raise attack as soon as the local charge starts so the server
        // charges in parallel instead of waiting for the 0.45 s local finish.
        if (authoritative) {
          authAimX = foe.group.position.x;
          authAimZ = foe.group.position.z;
          flushNetIntent();
        }
        return;
      }
      playerAttack(foe);
      return;
    }
    const hit = raycaster.ray.intersectPlane(groundPlane, _hit);
    if (hit) {
      const lim = MAP_HALF - TILE / 2;
      const tx = Math.max(-lim, Math.min(lim, (Math.floor(hit.x / TILE) + 0.5) * TILE));
      const tz = Math.max(-lim, Math.min(lim, (Math.floor(hit.z / TILE) + 0.5) * TILE));
      if (player.weapon.isGrenade) {
        const dist = Math.hypot(tx - player.group.position.x, tz - player.group.position.z);
        if (dist > player.weapon.range) {
          player.attackTarget = null;
          player.target = new THREE.Vector3(tx, 0, tz);
          if (settings.centerCamera) following = true;
          setMarker(tx, tz, theme.markerMove[0], theme.markerMove[1]);
          selectSlot(prevSlot !== 1 ? prevSlot : 2);
          return;
        }
        const dmg = Math.max(1, Math.round(player.weapon.atk + (Math.random() * 2 - 1) * player.weapon.atkVar));
        if (!canCommitAttack(WEAPONS.frag, dmg)) return;
        markAttack(WEAPONS.frag, dmg);
        player.atkAnim = 0.32;
        authAimX = tx; authAimZ = tz; authAttackPulse = 4;
        fireGrenade(player, tx, tz, dmg);
        if (!authoritative) options.onAttack?.({ fromId: localUserId, targetId: null, weapon: "frag", dmg, ranged: false, isGrenade: true, tx, tz });
        setMarker(tx, tz, 0xff8800, 0xcc5500);
        selectSlot(prevSlot !== 1 ? prevSlot : 2);
        return;
      }
      player.attackTarget = null;
      player.target = new THREE.Vector3(tx, 0, tz);
      if (settings.centerCamera) following = true;
      setMarker(tx, tz, theme.markerMove[0], theme.markerMove[1]);
    }
  }
  let isDown = false, dragging = false, sx = 0, sy = 0, lx = 0, ly = 0;
  let pointerHeld = false;
  let hoverFoe = false; // pointer is over a live enemy — drives the crosshair cursor
  const panRight = new THREE.Vector3(), panUp = new THREE.Vector3();
  const canvas = renderer.domElement;
  // Active pointers keyed by id. One point pans/taps (mouse or single finger);
  // two points pinch-to-zoom — the touch equivalent of the mouse wheel.
  const activePointers = new Map();
  let pinchDist = 0; // finger separation (px) at the previous pinch sample

  function twoFingerDist() {
    const p = [...activePointers.values()];
    return p.length < 2 ? 0 : Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
  }
  function zoomBy(factor) {
    camera.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, camera.zoom * factor));
    camera.updateProjectionMatrix();
  }
  // A pinch ended (a finger lifted or was cancelled). Re-seat so a lone
  // remaining finger keeps panning from its current spot without a jump, and so
  // lifting it never fires a stray tap.
  function resumeAfterMultiTouch() {
    pinchDist = 0;
    const rem = [...activePointers.values()][0];
    if (rem) { isDown = true; dragging = true; sx = lx = rem.x; sy = ly = rem.y; }
    else { isDown = false; dragging = false; }
  }

  function _onPointerDown(e) {
    canvas.setPointerCapture(e.pointerId);
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size >= 2) {
      // Second finger down → start a pinch. Abandon the in-progress pan/tap so
      // the gesture never also moves the fighter or the camera centre.
      isDown = false; dragging = true; following = false;
      pinchDist = twoFingerDist();
      return;
    }
    isDown = true; dragging = false; sx = lx = e.clientX; sy = ly = e.clientY;
    pointerHeld = true;
    // Attack happens on tap release, once. Holding a rival does not lock on
    // or keep firing.
  }
  function _onPointerMove(e) {
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // Two or more fingers down: pinch to zoom, and nothing else.
    if (activePointers.size >= 2) {
      const d = twoFingerDist();
      if (pinchDist > 0 && d > 0) zoomBy(d / pinchDist);
      pinchDist = d;
      hoverFoe = false;
      return;
    }
    // Hover pick: show the attack crosshair whenever the pointer is over a live
    // enemy, before any click. Skipped while dragging the camera.
    if (!(isDown && dragging) && controllable && !player.dead) {
      const rect = mount.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      hoverFoe = !!pickFoe();
    } else {
      hoverFoe = false;
    }
    if (!isDown) return;
    if (settings.centerCamera) { lx = e.clientX; ly = e.clientY; return; }
    if (!dragging && Math.hypot(e.clientX - sx, e.clientY - sy) > 5) { dragging = true; following = false; }
    if (dragging) {
      const dx = e.clientX - lx, dy = e.clientY - ly;
      const wpp = (2 * FRUSTUM / size().h) / camera.zoom;
      panRight.setFromMatrixColumn(camera.matrixWorld, 0); panRight.y = 0; panRight.normalize();
      panUp.setFromMatrixColumn(camera.matrixWorld, 1); panUp.y = 0; panUp.normalize();
      camCenter.addScaledVector(panRight, -dx * wpp);
      camCenter.addScaledVector(panUp, dy * wpp);
    }
    lx = e.clientX; ly = e.clientY;
  }
  function _onPointerUp(e) {
    const wasPinch = activePointers.size >= 2;
    activePointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
    if (wasPinch) { resumeAfterMultiTouch(); return; } // lifting one finger of a pinch never taps
    if (!isDown) return;
    isDown = false;
    pointerHeld = false;
    if (dragging) return;
    handleTap(e.clientX, e.clientY);
  }
  function _onPointerCancel(e) {
    const wasPinch = activePointers.size >= 2;
    activePointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
    if (wasPinch) resumeAfterMultiTouch();
    else { isDown = false; dragging = false; }
  }
  function _onWheel(e) {
    // On the landing page the wheel belongs to the document — it scrolls the
    // marketing sections below the fold. Only hijack it for camera zoom while
    // actually in a match.
    if (!viewIsGame) return;
    e.preventDefault();
    zoomBy(Math.exp(-e.deltaY * 0.0012));
  }
  function _onPointerLeave() { hoverFoe = false; }
  canvas.addEventListener("pointerdown", _onPointerDown);
  canvas.addEventListener("pointermove", _onPointerMove);
  canvas.addEventListener("pointerup", _onPointerUp);
  canvas.addEventListener("pointercancel", _onPointerCancel);
  canvas.addEventListener("pointerleave", _onPointerLeave);
  canvas.addEventListener("wheel", _onWheel, { passive: false });

  // -- HUD (attached reference set) -----------------------------------------
  const hud = buildHud();
  const { coords, mmCanvas, hotbar, slots, rivalsEl, fpsEl, pingEl, overlay, renderDistBtn, matchTimerEl, matchNoEl, raiderCountCtrl, raiderCountEl, scorePanel, weaponPanel, keysInfoPanel, muteBtn, dashPill, root: hudRoot } = hud;
  let dashArmed = false;
  const pressDash = (e) => {
    e.preventDefault();
    e.stopPropagation();
    tryDash();
  };
  dashPill.addEventListener("pointerdown", (e) => {
    dashArmed = true;
    pressDash(e);
  });
  dashPill.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (dashArmed) { dashArmed = false; return; }
    tryDash();
  });

  // Top-right menu button: open the app's in-game menu (resume / how to play /
  // settings / leave) rather than jumping straight into settings — on touch
  // devices there is no Esc key, so this is the only way into that menu.
  hud.gearBtn.addEventListener("click", () => {
    if (options.onMenu) options.onMenu();
    else overlay.classList.add("show");
  });

  // Separate frag cooldown — never pollutes the active weapon's cdTimer
  let fragCd = 0;

  // Weapon stat pikes — normalised 0-100 against max values across all weapons
  const _wImg = { sword: "/sword.png", pistol: "/pistol.png", sniper: "/sniper.png", frag: "/frag.png" };
  const _wStats = {
    sword:  { pwr: 89, rng:  4, spd: 100, aoe:  0 },
    pistol: { pwr: 54, rng: 30, spd:  78, aoe:  0 },
    sniper: { pwr: 71, rng:100, spd:  32, aoe:  0 },
    frag:   { pwr: 79, rng: 38, spd:  20, aoe: 100 },
  };
  function renderWeaponPanel(w) {
    const s = _wStats[w.id] || _wStats.sword;
    const img = _wImg[w.id] || "";
    const bars = [
      { lbl: "PWR", pct: s.pwr },
      { lbl: "RNG", pct: s.rng },
      { lbl: "SPD", pct: s.spd },
      { lbl: "AOE", pct: s.aoe },
    ];
    weaponPanel.innerHTML =
      `<img src="${img}" class="wp-icon" alt="${w.name}" />` +
      `<div class="wp-name">${w.name.toUpperCase()}</div>` +
      `<div class="wp-stats">${bars.map((b) =>
        `<div class="wp-stat">` +
        `<div class="wp-bar-wrap"><div class="wp-bar" style="height:${Math.max(4, b.pct)}%"></div></div>` +
        `<div class="wp-lbl">${b.lbl}</div></div>`
      ).join("")}</div>`;
  }

  let activeSlot = 2, prevSlot = 2;
  function selectSlot(n) {
    if (n < 1 || n > 5) return;
    if (activeSlot !== n) prevSlot = activeSlot;
    activeSlot = n;
    slots.forEach((s) => s.classList.toggle("active", parseInt(s.dataset.slot, 10) === n));
    fragRing.visible = false;
    pendingSniper = null;
    if (n === 1) { player.weapon = WEAPONS.frag;   player.attackTarget = null; player.chargeTimer = 0; updateWeaponVis(player); fragRing.visible = !player.dead; }
    else if (n === 2) { player.weapon = WEAPONS.sword;  player.chargeTimer = 0; updateWeaponVis(player); }
    else if (n === 3) { player.weapon = WEAPONS.pistol; player.attackTarget = null; player.chargeTimer = 0; updateWeaponVis(player); }
    else if (n === 4) { player.weapon = WEAPONS.sniper; player.attackTarget = null; player.chargeTimer = 0; updateWeaponVis(player); }
    player.cdTimer = weaponCdLeft(player.weapon.id);
    renderWeaponPanel(player.weapon);
    if (authoritative) flushNetIntent();
  }
  slots.forEach((s) => s.addEventListener("click", () => selectSlot(parseInt(s.dataset.slot, 10))));
  function _onKeyDown(e) {
    if (e.key === "w" || e.key === "W") { wasd.w = true; e.preventDefault(); }
    if (e.key === "a" || e.key === "A") { wasd.a = true; }
    if (e.key === "s" || e.key === "S") { wasd.s = true; e.preventDefault(); }
    if (e.key === "d" || e.key === "D") { wasd.d = true; }
    if (authoritative && (e.key === "Shift" || e.code === "ShiftLeft" || e.code === "ShiftRight")) dashHeld = true;
    if (e.key >= "1" && e.key <= "5") selectSlot(parseInt(e.key, 10));
    if ((e.code === "Space" || e.key === "Shift") && !e.repeat) {
      e.preventDefault();
      tryDash();
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const all = [player, ...foeList()];
      scorePanel.innerHTML = '<div class="sp-title">SCOREBOARD</div>' +
        all.filter((f) => f.connected).map((f) => {
          const pct = Math.round(Math.max(0, f.hp) / f.maxHp * 100);
          const barCol = f === player ? "#33b14a" : "#e0473c";
          return `<div class="sp-row">
            <span class="sp-name">${escapeHtml(f.name || "Player")}</span>
            <div class="sp-bar-wrap"><div class="sp-bar" style="width:${pct}%;background:${barCol}"></div></div>
            <span class="sp-hp">${Math.max(0, f.hp)}/${f.maxHp}</span>
          </div>`;
        }).join('');
      scorePanel.classList.remove("hidden");
    }
  }
  function _onKeyUp(e) {
    if (e.key === "Tab") scorePanel.classList.add("hidden");
    if (e.key === "w" || e.key === "W") wasd.w = false;
    if (e.key === "a" || e.key === "A") wasd.a = false;
    if (e.key === "s" || e.key === "S") wasd.s = false;
    if (e.key === "d" || e.key === "D") wasd.d = false;
    if (e.key === "Shift" || e.code === "ShiftLeft" || e.code === "ShiftRight") dashHeld = false;
  }
  window.addEventListener("keydown", _onKeyDown);
  window.addEventListener("keyup", _onKeyUp);
  // Reset movement keys on blur so held keys don't keep the player moving after alt-tab.
  function _onBlur() { wasd.w = false; wasd.a = false; wasd.s = false; wasd.d = false; dashHeld = false; }
  window.addEventListener("blur", _onBlur);

  // -- Home showcase --------------------------------------------------------
  // Dress the landing background with a player + one AI raider so the home page
  // shows a living arena behind the marketing chrome.
  function showHomeScene() {
    // A live match owns the arena — never let a late lobby refresh (auth
    // events, overlapping UI flows) overwrite it with the idle showcase.
    if (viewIsGame) return;
    foeMode = "ai";
    // Keep exactly one sparring raider (a previous demo may have left extras).
    while (aiRaiders.length > 1) disposeAiRaider(aiRaiders.pop());
    aiEnemy.networked = false;
    aiEnemy.connected = true;
    aiEnemy.name = "Raider";
    updateWeaponVis(aiEnemy);
    updateWeaponVis(player);
    reviveFighter(player, -12, 4);
    reviveFighter(aiEnemy, 12, -4);
    player.connected = true;
    perspective = "offline";
    controllable = false;
    following = false;
    markShadowDirty(LOBBY_SHADOW_SETTLE_MS);
  }
  function reviveFighter(f, x, z) {
    Object.assign(f, { hp: f.maxHp, dead: false, cdTimer: 0, atkAnim: 0, hurt: 0, moving: false, target: null, attackTarget: null, chargeTimer: 0 });
    f.group.position.set(x, 0, z);
    f.group.rotation.set(0, f.group.rotation.y, 0);
  }

  // Settings
  // MSAA (via a >1 pixel ratio) defaults OFF on mobile so a phone renders at 1×
  // out of the gate; the player can re-enable it in Settings if their device
  // can spare the fill rate.
  const settings = { renderDistance: "Far", fog: false, msaa: !LOW_QUALITY, animations: true, centerCamera: false, hideHud: false, fps: true, ping: true, location: false, sound: true };
  function applyFog() {
    if (settings.fog) { const r = RD_FOG[settings.renderDistance]; scene.fog = new THREE.Fog(theme.bg, r[0], r[1]); }
    else scene.fog = null;
  }
  function applyMsaa() { renderer.setPixelRatio(settings.msaa ? Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO) : 1); }
  function refreshHud() {
    document.body.classList.toggle("hud-hidden", settings.hideHud);
    fpsEl.style.display = settings.fps && !settings.hideHud ? "block" : "none";
    pingEl.style.display = settings.ping && !settings.hideHud ? "block" : "none";
    coords.style.display = settings.location && !settings.hideHud ? "block" : "none";
  }
  // Single source of truth for the sound on/off state: drives the audio
  // engine, the on-screen mute button, and the Settings-menu toggle together so
  // flipping any one control keeps the others in sync.
  const soundToggleEl = overlay.querySelector('[data-setting="sound"]');
  function applySound(on) {
    settings.sound = !!on;
    setSfxEnabled(settings.sound);
    muteBtn.classList.toggle("muted", !settings.sound);
    muteBtn.innerHTML = settings.sound ? "&#128266;" : "&#128263;"; // 🔊 / 🔇
    muteBtn.title = settings.sound ? "Mute sound" : "Unmute sound";
    muteBtn.setAttribute("aria-pressed", String(!settings.sound));
    if (soundToggleEl) soundToggleEl.classList.toggle("on", settings.sound);
  }
  muteBtn.addEventListener("click", () => applySound(!settings.sound));

  hud.bindSettings({
    settings, applyFog, applyMsaa, refreshHud, onSound: applySound,
    onCenter: () => { if (settings.centerCamera) following = true; },
  });
  applyFog(); applyMsaa(); refreshHud();
  initSfx(); applySound(settings.sound);

  // Raider count control (demo only)
  raiderCountCtrl.querySelector(".rc-minus").addEventListener("click", () => {
    const next = Math.max(1, aiRaiders.length - 1);
    while (aiRaiders.length < next) aiRaiders.push(makeAiRaider(aiRaiders.length));
    while (aiRaiders.length > next) disposeAiRaider(aiRaiders.pop());
    raiderCountEl.textContent = next;
  });
  raiderCountCtrl.querySelector(".rc-plus").addEventListener("click", () => {
    const next = Math.min(5, aiRaiders.length + 1);
    while (aiRaiders.length < next) aiRaiders.push(makeAiRaider(aiRaiders.length));
    while (aiRaiders.length > next) disposeAiRaider(aiRaiders.pop());
    raiderCountEl.textContent = next;
  });
  renderDistBtn.textContent = settings.renderDistance;

  // Minimap
  const MM = 160;
  const mmDpr = Math.min(window.devicePixelRatio, 2);
  mmCanvas.width = MM * mmDpr; mmCanvas.height = MM * mmDpr;
  const mmCtx = mmCanvas.getContext("2d");
  mmCtx.scale(mmDpr, mmDpr);
  const mmScale = MM / MAP_WORLD;
  const wToMM = (w) => (w + MAP_HALF) * mmScale;

  // Offscreen canvas for static minimap elements (grid, river, solids, border).
  // Rebuilt after generateMap() or applyTheme(); composited each frame.
  const mmStatic = document.createElement("canvas");
  mmStatic.width = MM * mmDpr; mmStatic.height = MM * mmDpr;
  const mmSCtx = mmStatic.getContext("2d");
  mmSCtx.scale(mmDpr, mmDpr);

  function buildMinimapStatic() {
    mmSCtx.clearRect(0, 0, MM, MM);
    mmSCtx.strokeStyle = theme.mm.grid; mmSCtx.lineWidth = 1;
    for (let g = -MAP_HALF; g <= MAP_HALF + 0.01; g += TILE * 5) {
      const p = wToMM(g);
      mmSCtx.beginPath(); mmSCtx.moveTo(p, 0); mmSCtx.lineTo(p, MM); mmSCtx.stroke();
      mmSCtx.beginPath(); mmSCtx.moveTo(0, p); mmSCtx.lineTo(MM, p); mmSCtx.stroke();
    }
    if (riverSegments.length > 1) {
      // Smooth river ribbon tracing the sampled centre-line — round caps and
      // joins keep it clean instead of the old blocky grid-snapped stamps.
      mmSCtx.strokeStyle = "rgba(92,8,12,0.88)";
      mmSCtx.lineWidth = Math.max(2, riverHalfW * 2 * mmScale);
      mmSCtx.lineCap = "round";
      mmSCtx.lineJoin = "round";
      mmSCtx.beginPath();
      mmSCtx.moveTo(wToMM(riverSegments[0].x), wToMM(riverSegments[0].z));
      for (let i = 1; i < riverSegments.length; i++) {
        mmSCtx.lineTo(wToMM(riverSegments[i].x), wToMM(riverSegments[i].z));
      }
      mmSCtx.stroke();
    }
    // Obstacles — small round olive dots.
    mmSCtx.fillStyle = "rgba(40,46,40,0.72)";
    for (const s of solids) {
      mmSCtx.beginPath();
      mmSCtx.arc(wToMM(s.x), wToMM(s.z), 1.6, 0, Math.PI * 2);
      mmSCtx.fill();
    }
    mmSCtx.strokeStyle = theme.mm.border; mmSCtx.lineWidth = 1.5;
    mmSCtx.strokeRect(0.75, 0.75, MM - 1.5, MM - 1.5);
  }
  buildMinimapStatic();

  function arrow(ctx, x, y, ry, color) {
    const hx = Math.sin(ry), hy = Math.cos(ry), px = -hy, py = hx;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x + hx * 6, y + hy * 6);
    ctx.lineTo(x - hx * 4 + px * 3.5, y - hy * 4 + py * 3.5);
    ctx.lineTo(x - hx * 4 - px * 3.5, y - hy * 4 - py * 3.5);
    ctx.closePath();
    ctx.fill();
  }
  function drawMinimap() {
    mmCtx.clearRect(0, 0, MM, MM);
    mmCtx.drawImage(mmStatic, 0, 0, MM, MM);
    mmCtx.strokeStyle = theme.mm.cam; mmCtx.lineWidth = 1;
    mmCtx.strokeRect(wToMM(camCenter.x) - 9, wToMM(camCenter.z) - 9, 18, 18);
    mmCtx.fillStyle = theme.mm.enemy;
    for (const f of foeList()) {
      if (!f.connected || f.dead) continue;
      mmCtx.beginPath();
      mmCtx.arc(wToMM(f.group.position.x), wToMM(f.group.position.z), 3.5, 0, Math.PI * 2);
      mmCtx.fill();
    }
    if (player.connected && !player.dead) arrow(mmCtx, wToMM(player.group.position.x), wToMM(player.group.position.z), player.group.rotation.y, theme.mm.player);
  }

  // Attack cursor
  let cursorAttack = false;
  function cursorUrl() {
    return "url(\"data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='32'%20height='32'%20viewBox='0%200%2032%2032'%3E%3Cg%20fill='none'%20stroke='" + theme.cursor + "'%20stroke-width='2.5'%20stroke-linecap='round'%3E%3Ccircle%20cx='16'%20cy='16'%20r='8'/%3E%3Cpath%20d='M16%202v5M16%2025v5M2%2016h5M25%2016h5'/%3E%3C/g%3E%3C/svg%3E\") 16 16, crosshair";
  }
  function setCursor(on) {
    if (on === cursorAttack) return;
    cursorAttack = on;
    canvas.style.cursor = on ? cursorUrl() : "default";
  }

  // -- Theme switch ---------------------------------------------------------
  let currentMapVariant = "game"; // "game" | "golden"

  function applyTheme(name) {
    theme = THEMES[name] || THEMES.lobby;
    renderer.setClearColor(theme.bg, 1);
    scene.background = skyTex;
    applyFog();
    applySnowStyle();
    if ("game" !== currentMapVariant) {
      currentMapVariant = "game";
      buildArenaWalls("game");
    }
    recolorFighter(player, playerAppearance?.colors || theme.player);
    player.bar.color = theme.playerBar;
    aiRaiders.forEach((r) => { recolorFighter(r, theme.enemy); r.bar.color = theme.enemyBar; });
    // Networked opponents that already reported a skin keep its colors.
    opponents.forEach((o) => { recolorFighter(o, o.netSkin ? APPEARANCE_PRESETS[o.netSkin] : theme.enemy); o.bar.color = theme.enemyBar; });
    cursorAttack = !cursorAttack; setCursor(false);
    buildMinimapStatic();
  }

  // Home / lobby background: dress the idle arena with the full map — river,
  // trees, snow peaks, corner towers — so the landing page shows the real
  // arena instead of an empty grid.
  function idleArena() {
    generateMap("home-showcase");
    buildMinimapStatic();
  }

  // -- Resize ---------------------------------------------------------------
  // Lobby / homepage camera. Landscape keeps the established fully-zoomed-out
  // desktop framing. Portrait is width-limited by the orthographic frustum
  // (left/right = ±FRUSTUM * aspect), so the same zoom crops the yard and
  // Colosseum to a narrow slice. Zoom out just enough that a composed
  // world-width stays in frame, without shrinking the arena into the void.
  // Match zoom is untouched — startMatch() still opens at ZOOM_MIN.
  const LOBBY_PORTRAIT_WORLD_WIDTH = 118;
  const LOBBY_ZOOM_FLOOR = 0.12;
  function lobbyZoomForAspect(a) {
    if (!(a > 0) || a >= 1) return ZOOM_MIN;
    const fitted = (2 * FRUSTUM * a) / LOBBY_PORTRAIT_WORLD_WIDTH;
    return Math.max(LOBBY_ZOOM_FLOOR, Math.min(ZOOM_MIN, fitted));
  }
  function applyLobbyCamera() {
    if (viewIsGame) return;
    const next = lobbyZoomForAspect(aspect);
    if (camera.zoom !== next) {
      camera.zoom = next;
      camera.updateProjectionMatrix();
    }
  }

  function onResize() {
    dim = size();
    aspect = dim.w / dim.h;
    camera.left = -FRUSTUM * aspect; camera.right = FRUSTUM * aspect;
    camera.top = FRUSTUM; camera.bottom = -FRUSTUM;
    camera.updateProjectionMatrix();
    renderer.setSize(dim.w, dim.h, false);
    applyLobbyCamera();
    markShadowDirty();
  }
  const ro = new ResizeObserver(onResize);
  ro.observe(mount);
  onResize();

  // Opponents start at random free spots (placeholders; their real positions
  // arrive over the network and snap into place on the first packet).
  function placeOpponents() {
    opponents.forEach((o) => {
      // Use per-seat seeded RNG when available so all clients agree on positions.
      const rng = o.spawnSeed ? makeRng(o.spawnSeed) : null;
      const sp = randomSpawn(rng);
      o.group.position.set(sp.x, 0, sp.z);
      o.netTarget = { x: sp.x, z: sp.z };
      o.group.rotation.set(0, o.group.rotation.y, 0);
    });
  }

  // -- Result detection -----------------------------------------------------
  function buildStandings() {
    const list = [{ name: player.name, hp: Math.max(0, player.dead ? 0 : player.hp), me: true }];
    if (foeMode === "ai") {
      aiRaiders.forEach((r) => { if (r.connected) list.push({ name: r.name, hp: Math.max(0, r.dead ? 0 : r.hp), me: false }); });
    } else {
      opponents.forEach((o) => { if (o.connected) list.push({ name: o.name, hp: Math.max(0, o.dead ? 0 : o.hp), me: false }); });
    }
    list.sort((a, b) => b.hp - a.hp);
    return list.map((f, i) => ({ rank: i + 1, ...f }));
  }
  function demoStats() {
    return {
      kills,
      damage: Math.round(demoDamage),
      timeMs: demoStartedAt ? Date.now() - demoStartedAt : 0,
    };
  }
  function checkResult() {
    if (authoritative) return;
    if (foeMode === "ai" && viewIsGame && matchPhase === "active" && !resultSent) {
      if (player.dead || player.hp <= 0) {
        resultSent = true;
        controllable = false;
        options.onDemoResult?.("loss", buildStandings(), demoStats());
        return;
      }
      const anyAlive = aiRaiders.some((r) => r.connected && !r.dead);
      if (!anyAlive) {
        resultSent = true;
        controllable = false;
        options.onDemoResult?.("win", buildStandings(), demoStats());
      }
      return;
    }
    if (foeMode !== "net" || matchPhase !== "active" || resultSent) return;
    if (player.hp <= 0) {
      resultSent = true;
      controllable = false; // stop all input immediately
      options.onResultSuggestion?.("loss", buildStandings());
      return;
    }
    if (opponents.size === 0) return; // no rivals yet
    let anyAlive = false;
    opponents.forEach((o) => { if (o.connected && !o.dead) anyAlive = true; });
    if (!anyAlive && player.hp > 0) {
      resultSent = true;
      controllable = false; // stop all input immediately
      options.onResultSuggestion?.("win", buildStandings());
    }
  }

  // -- Match timer ----------------------------------------------------------
  // Wall-clock based: the countdown is derived from an absolute end timestamp
  // (matchEndsAt) every tick, not by accumulating per-frame dt. This keeps it
  // correct across tab-switches (requestAnimationFrame pauses while a tab is
  // hidden and dt is clamped, which would otherwise freeze/desync the timer).
  let matchEndsAt = 0;   // epoch ms when the match ends
  let matchTimerOn = false;
  function fmtTime(s) {
    s = Math.max(0, Math.ceil(s));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  function matchSecsLeft() {
    return matchTimerOn ? Math.max(0, (matchEndsAt - Date.now()) / 1000) : 0;
  }
  function showTimer() {
    matchTimerEl.style.display = matchTimerOn && viewIsGame ? "block" : "none";
  }
  // Friendly sequential match number (matches.match_no), shown under the timer
  // so players can reference the match in support requests / history.
  let matchNumber = null;
  function showMatchNo() {
    // Match number intentionally not shown in-game.
    matchNoEl.textContent = "";
    matchNoEl.style.display = "none";
  }
  function tickTimer() {
    if (!matchTimerOn || resultSent || matchPhase !== "active") return;
    const left = matchSecsLeft();
    matchTimerEl.textContent = fmtTime(left);
    matchTimerEl.classList.toggle("low", left <= 30);
    if (left <= 0) { matchTimerOn = false; resolveByHp(); }
  }
  // Fallback tick independent of requestAnimationFrame so the match still ends
  // (and the player still reports) if the tab is backgrounded at 0:00. Browsers
  // throttle setInterval to ~1s in background but, unlike rAF, keep firing it.
  const _timerFallback = setInterval(tickTimer, 1000);
  // Time's up: highest HP among the survivors wins (tie-break by id).
  function resolveByHp() {
    if (authoritative) return;
    if (resultSent) return;
    resultSent = true;
    controllable = false;
    const field = [{ id: localUserId ?? "", hp: player.dead ? -1 : player.hp, me: true, name: player.name }];
    opponents.forEach((o) => field.push({ id: o.userId, hp: o.dead ? -1 : o.hp, me: false, name: o.name }));
    field.sort((a, b) => b.hp - a.hp || (a.id < b.id ? -1 : 1));
    const standings = field.map((f, i) => ({ rank: i + 1, name: f.name, hp: Math.max(0, f.hp), me: f.me }));
    options.onResultSuggestion?.(field[0].me ? "win" : "loss", standings);
  }

  // -- Loop -----------------------------------------------------------------
  let destroyed = false;
  let fpsAcc = 0, fpsFrames = 0;
  let fpsLastTime = performance.now();
  // Simulation, interpolation, and input stay on every rAF. GPU work is
  // capped separately: 60 fps in a live match, 30 fps on the home/lobby
  // preview, and no renderer.render while the tab is hidden or a full-screen
  // overlay covers the arena canvas.
  let lastRenderAt = 0;
  let arenaWasCovered = false;
  // The 3D scene renders on the capped cadence below, but the 2D HUD/minimap
  // only need to refresh a few times a second — a player can't read text or a
  // radar blip updating faster than ~20 Hz. Throttling these DOM/canvas writes
  // cuts layout + canvas work without any visible change.
  const UI_REFRESH_MS = 50; // ~20 Hz
  let uiAcc = UI_REFRESH_MS; // update on the very first frame
  const clock = new THREE.Clock();
  function animate() {
    if (destroyed) return;
    _foeCache = null; // invalidate per-frame foeList() cache
    const dt = Math.min(clock.getDelta(), 0.05);

    updatePlayer(dt);
    if (foeMode === "ai") updateAi(dt);
    else opponents.forEach((o) => updateNetFoe(o, dt));

    if (settings.animations) {
      updateVisual(player, dt);
      foeList().forEach((f) => updateVisual(f, dt));
    } else {
      player.group.rotation.y = player.facing;
      foeList().forEach((f) => { f.group.rotation.y = f.facing; });
    }
    updateBullets(dt);
    updateGrenades(dt);
    updateExplosions(dt);
    updateMuzzleFlashes(dt);
    updateSlashFx(dt);
    updateDash(dt);
    reconcileLocalPlayer(dt);
    updateHitBursts(dt);
    // Splash loop while the local player wades through the river.
    setWaterLoop(
      perspective === "player" && !player.dead && player.moving &&
      inRiver(player.group.position.x, player.group.position.z)
    );

    // Tick frag's independent cooldown
    if (fragCd > 0) fragCd = Math.max(0, fragCd - dt);

    // Per-slot cooldown sweep — each weapon keeps its own timer.
    const slotWeapons = [WEAPONS.frag, WEAPONS.sword, WEAPONS.pistol, WEAPONS.sniper];
    slots.forEach((s, i) => {
      const cd = s.querySelector(".slot-cd");
      if (!cd) return;
      const w = slotWeapons[i];
      const left = weaponCdLeft(w.id);
      cd.style.setProperty("--cd", w.cd > 0 ? Math.min(1, Math.max(0, left / w.cd)) : 0);
    });

    if (perspective === "player") {
      emitAcc += dt * 1000;
      if (!authoritative && emitAcc >= EMIT_MS) emitState();
      checkResult();
      tickTimer();
    }

    if (settings.centerCamera) following = true;
    if (following) {
      const k = 1 - Math.pow(0.0016, dt);
      camCenter.x += (player.group.position.x - camCenter.x) * k;
      camCenter.z += (player.group.position.z - camCenter.z) * k;
    }
    camCenter.x = Math.max(-MAP_HALF, Math.min(MAP_HALF, camCenter.x));
    camCenter.z = Math.max(-MAP_HALF, Math.min(MAP_HALF, camCenter.z));
    let shakeX = 0, shakeZ = 0;
    if (camShake > 0) {
      camShake = Math.max(0, camShake - dt);
      shakeX = (Math.random() - 0.5) * camShake * 1.6;
      shakeZ = (Math.random() - 0.5) * camShake * 1.6;
    }
    camera.position.set(camCenter.x + CAM_OFFSET.x + shakeX, CAM_OFFSET.y, camCenter.z + CAM_OFFSET.z + shakeZ);
    camera.lookAt(camCenter.x + shakeX, 1, camCenter.z + shakeZ);
    sun.position.copy(player.group.position).add(_sunOffset);
    sun.target.position.copy(player.group.position);

    const sp = snowGeo.attributes.position.array, t = clock.elapsedTime;
    for (let i = 0; i < SNOW_COUNT; i++) {
      sp[i * 3 + 1] -= snowVel[i] * dt;
      sp[i * 3] += Math.sin(snowPhase[i] + t * 1.4) * dt * 0.4;
      if (sp[i * 3 + 1] < 0) { sp[i * 3 + 1] = SNOW_TOP; sp[i * 3] = (Math.random() - 0.5) * SNOW_AREA; sp[i * 3 + 2] = (Math.random() - 0.5) * SNOW_AREA; }
    }
    snowGeo.attributes.position.needsUpdate = true;
    snow.position.set(camCenter.x, 0, camCenter.z);

    // GULAG edge banners: unfurl drop after build, then a continuous cloth wave.
    // Vertices sway along the wall normal, more the further they hang down.
    const bNow = performance.now() * 0.001;
    for (const b of clothBanners) {
      const p = Math.min(1, (bNow - b.born) / 1.6);
      const ease = 1 - Math.pow(1 - p, 3);
      b.mesh.scale.y = 0.02 + 0.98 * ease;
      const flutter = 1 + (1 - ease) * 2.2; // falling cloth flaps harder
      const pos = b.geo.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i), vy = pos.getY(i);
        const droop = -vy / b.h; // 0 at the pinned rim → 1 at the loose hem
        pos.setZ(i,
          (Math.sin(vx * 0.85 + bNow * 2.2 + b.phase) * 0.26 +
           Math.sin(vy * 1.6 + bNow * 3.1 + b.phase * 2) * 0.11) * droop * flutter +
          droop * droop * 0.4); // gentle outward billow away from the wall
      }
      pos.needsUpdate = true;
    }

    if (markerLife > 0) {
      markerLife = Math.max(0, markerLife - dt * 1.4);
      markerFill.material.opacity = markerLife * 0.26;
      markerEdge.material.opacity = markerLife * 0.95;
      const s = 1 + (1 - markerLife) * 0.3;
      marker.scale.set(s, s, 1);
    }

    player.group.visible = player.connected;
    aiRaiders.forEach((r) => { r.group.visible = foeMode === "ai" && r.connected; });
    opponents.forEach((o) => { o.group.visible = foeMode === "net" && o.connected; });
    updateBar(player);
    aiRaiders.forEach((r) => updateBar(r));
    opponents.forEach((o) => updateBar(o));
    setCursor(controllable && !player.dead && (hoverFoe || player.atkAnim > 0 || !!pendingSniper));

    const nowMs = performance.now();
    const minRenderMs = viewIsGame ? MATCH_RENDER_MS : LOBBY_RENDER_MS;
    const overlayCovered = arenaCoveredByOverlay();
    if (overlayCovered || document.hidden) arenaWasCovered = true;
    const shouldRender = !document.hidden && !overlayCovered && (nowMs - lastRenderAt) >= (minRenderMs - 1.25);

    if (settings.fps && shouldRender) {
      fpsFrames++;
      const elapsed = nowMs - fpsLastTime;
      if (elapsed >= 500) {
        const fps = Math.round(fpsFrames / (elapsed / 1000));
        fpsEl.textContent = "FPS " + fps;
        fpsEl.style.color = fps >= 50 ? "#6fcf6f" : fps >= 30 ? "#f0c040" : "#e04040";
        fpsFrames = 0;
        fpsLastTime = nowMs;
      }
    }
    // Frag range ring — follow player, pulse opacity
    if (fragRing.visible) {
      fragRing.position.x = player.group.position.x;
      fragRing.position.z = player.group.position.z;
      fragRing.material.opacity = 0.35 + 0.25 * Math.abs(Math.sin(clock.elapsedTime * 2.8));
    }

    // Cloud shadows drift diagonally and wrap back around past the ledge
    for (const C of cloudShadows) {
      C.mesh.position.x += C.vx * dt;
      C.mesh.position.z += C.vz * dt;
      const wrap = MAP_HALF + 24;
      if (C.mesh.position.x > wrap) C.mesh.position.x = -wrap;
      if (C.mesh.position.z > wrap) C.mesh.position.z = -wrap;
    }

    // Edge flame lamps — cheap two-sine flicker, per-lamp phase offset
    for (const L of edgeLamps) {
      const f = 0.82 + 0.18 * (0.6 * Math.sin(t * 8 + L.phase) + 0.4 * Math.sin(t * 21 + L.phase * 2.3));
      L.sprite.material.opacity = f;
      L.sprite.scale.set((1.0 + 0.25 * f) * PROP_SCALE, (1.45 + 0.45 * f) * PROP_SCALE, 1);
      L.glow.material.opacity = 0.6 * f;
    }

    // Animated arena-side effects (frozen aurora hue-shift, snow-sparkle)
    for (const fx of wallFX) fx(t, dt);
    colosseum.userData.update?.(t);

    // River fish — glide along the curve, drift across lanes, wiggle the nose
    for (const F of riverFish) {
      F.dist += F.speed * dt;
      const p = F.posAt(F.dist);
      const sgn = F.speed < 0 ? -1 : 1;
      const lat = Math.sin(t * 0.5 + F.latPhase) * F.lat;
      F.g.position.x = p.x - p.dirz * lat;
      F.g.position.z = p.z + p.dirx * lat;
      F.g.rotation.y = Math.atan2(-p.dirz * sgn, p.dirx * sgn) + Math.sin(t * 7 + F.wigglePhase) * 0.18;
    }

    // River void-nebula — twinkle the surface overlay, drift the star motes.
    if (riverNebulaMat) riverNebulaMat.opacity = 0.16 + 0.08 * Math.sin(t * 1.4);
    if (riverFlowMaps) {
      riverFlowMaps.normal.offset.x = t * 0.018;
      riverFlowMaps.normal.offset.y = t * 0.011;
      riverFlowMaps.roughness.offset.x = t * 0.018;
      riverFlowMaps.roughness.offset.y = t * 0.011;
    }
    if (riverMotes) {
      const arr = riverMotes.geo.attributes.position;
      for (let i = 0; i < riverMotes.dists.length; i++) {
        riverMotes.dists[i] += riverMotes.speeds[i] * dt;
        const p = riverMotes.posAt(riverMotes.dists[i]);
        arr.setX(i, p.x - p.dirz * riverMotes.lats[i]);
        arr.setZ(i, p.z + p.dirx * riverMotes.lats[i]);
      }
      arr.needsUpdate = true;
      riverMotes.mat.opacity = 0.6 + 0.3 * Math.sin(t * 2.2);
    }

    // Throttled 2D HUD/minimap refresh (~20 Hz) — see UI_REFRESH_MS. Only the
    // DOM text + radar canvas, which a player can't perceive faster than this,
    // are rate-limited. Simulation above still runs every rAF.
    uiAcc += dt * 1000;
    if (uiAcc >= UI_REFRESH_MS) {
      uiAcc = 0;
      const aliveRivals = foeList().filter((f) => f.connected && !f.dead).length;
      rivalsEl.textContent = foeMode === "net" ? `RAIDERS ${aliveRivals}` : `RAIDERS ${aliveRivals} · KILLS ${kills}`;
      coords.textContent = `x ${player.group.position.x.toFixed(1)} · z ${player.group.position.z.toFixed(1)} · ${foeMode === "net" ? `rivals ${aliveRivals}` : `kills ${kills}`}`;
      drawMinimap();
    }
    if (shouldRender) {
      lastRenderAt = nowMs;
      if (arenaWasCovered) {
        markShadowDirty(viewIsGame ? 0 : LOBBY_SHADOW_SETTLE_MS);
        arenaWasCovered = false;
      }
      // autoUpdate stays off. Lobby: bake once the map/banners settle.
      // Match: refresh at ~30 Hz so moving fighters keep contact shadows
      // without paying a 1536² pass on every 60 fps frame.
      if (viewIsGame) {
        if ((nowMs - lastShadowAt) >= (MATCH_SHADOW_MS - 1.25) || shadowMapDirty) {
          renderer.shadowMap.needsUpdate = true;
          lastShadowAt = nowMs;
          shadowMapDirty = false;
        }
      } else if (shadowMapDirty || nowMs < lobbyShadowUntil) {
        renderer.shadowMap.needsUpdate = true;
        shadowMapDirty = false;
        lastShadowAt = nowMs;
      }
      renderer.render(scene, camera);
    }
    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);
  idleArena(); // populate the home/landing background on first load
  snowEdgeReady = true;
  paintSnowEdges();

  function applyVisualFlags(next) {
    visualFlags = { ...VISUAL_DEFAULTS, ...(next || {}) };
    if (visualFlags.dimming) {
      ambient.color.setHex(0x9aabbe); ambient.intensity = 0.16;
      hemi.intensity = 0.12;
      sun.color.setHex(0xd7e0ec); sun.intensity = 0.22;
    } else {
      ambient.color.setHex(0xffffff); ambient.intensity = 0.85;
      hemi.intensity = 0;
      sun.color.setHex(0xffffff); sun.intensity = 0.65;
    }
    for (const obj of fenceLightObjs) obj.visible = !!visualFlags.redLights;
    for (const obj of wallLightObjs) obj.visible = !!visualFlags.yellowLights;
    if (rampartRoot) {
      const lights = new Set([...fenceLightObjs, ...wallLightObjs]);
      rampartRoot.traverse((o) => {
        if (o === rampartRoot || lights.has(o)) return;
        o.visible = !!visualFlags.walls;
      });
      for (const obj of fenceLightObjs) obj.visible = !!visualFlags.redLights;
      for (const obj of wallLightObjs) obj.visible = !!visualFlags.yellowLights;
    }
    snow.visible = !!visualFlags.snowfall;
    for (const child of mapGroup.children) {
      child.visible = child.userData.arenaKeep ? true : !!visualFlags.props;
    }
    if (riverPlane) {
      riverPlane.material.color.setHex(visualFlags.brightRiver ? 0xffffff : 0x6a3030);
      riverPlane.material.emissiveIntensity = visualFlags.brightRiver ? 0.4 : 0.14;
    }
    if (riverNebulaMat) riverNebulaMat.opacity = visualFlags.brightRiver ? 0.12 : 0.04;
    for (const fish of riverFish) {
      fish.g.traverse((o) => {
        if (o.material?.emissive) o.material.emissiveIntensity = visualFlags.brightFish ? 0.92 : 0;
      });
    }
    setFighterBright(player, visualFlags.brightPlayers);
    aiRaiders.forEach((r) => setFighterBright(r, visualFlags.brightPlayers));
    opponents.forEach((o) => setFighterBright(o, visualFlags.brightPlayers));
  }

  // -- Public API -----------------------------------------------------------
  return {
    // Swap the local player's body style ("1" martial artist, "2" knight,
    // "3" degentx, "4" degenty) and part colors. Passing null reverts to the
    // theme default.
    setPlayerAppearance(appearance) {
      playerAppearance = appearance
        ? { style: skinKey(appearance.style) || "1", colors: { ...appearance.colors } }
        : null;
      applyBody(player, playerAppearance?.style || "1", playerAppearance?.colors || theme.player);
      setFighterBright(player, visualFlags.brightPlayers);
    },
    mountAppearancePreview,
    setView(view) {
      viewIsGame = view === "game";
      document.body.classList.toggle("in-game", viewIsGame);
      applyTheme(viewIsGame ? "game" : "lobby");
      if (!viewIsGame) {
        idleArena(); // returning to the lobby restores the showcase arena
        applyLobbyCamera();
      }
      markShadowDirty(viewIsGame ? 0 : LOBBY_SHADOW_SETTLE_MS);
      showTimer();
      showMatchNo();
      if (viewIsGame) { renderWeaponPanel(player.weapon); }
    },
    // Friendly match number for the HUD (null hides it, e.g. demo mode).
    setMatchNumber(n) {
      matchNumber = n || null;
      showMatchNo();
    },
    setMode(mode) {
      perspective = mode;
      controllable = mode === "player";
    },
    setMapVariant(_variant) { applyTheme("game"); },
    showMapToggle(_on) {},
    showRaiderCount(on) { raiderCountCtrl.classList.toggle("hidden", !on); },
    setAiCount(n) {
      const target = Math.max(1, Math.min(5, n));
      while (aiRaiders.length < target) aiRaiders.push(makeAiRaider(aiRaiders.length));
      while (aiRaiders.length > target) disposeAiRaider(aiRaiders.pop());
      raiderCountEl.textContent = target;
    },
    setMatchPhase(phase) {
      matchPhase = phase;
      if (phase === "active" && foeMode === "ai" && viewIsGame) demoStartedAt = Date.now();
    },
    setControllable(on) { controllable = !!on; },
    // endsAtMs anchors the countdown to an absolute wall-clock time (ideally the
    // server's started_at + duration) so it matches the settlement deadline and
    // survives tab-switching. Falls back to now + seconds if not provided.
    setMatchTimer(seconds, endsAtMs) {
      matchEndsAt = endsAtMs || (Date.now() + (seconds || 0) * 1000);
      matchTimerOn = matchEndsAt > Date.now();
      matchTimerEl.textContent = fmtTime(matchSecsLeft());
      matchTimerEl.classList.remove("low");
      showTimer();
    },
    playerAlive() { return !player.dead && player.hp > 0; },
    // Local player's genuine current HP (0 if dead). Used to report a final HP to
    // the server on demand when a peer signals the match is over.
    currentHp() { return player.dead ? 0 : Math.max(0, Math.round(player.hp)); },
    standings() { return buildStandings(); },
    setLocalUser({ userId, displayName, level }) {
      perspective = "player";
      // Do not touch controllable here — callers call setControllable() explicitly
      // after this so they can disable input during countdown without a race.
      localUserId = userId || null;
      player.name = displayName || "You";
      if (typeof level === "number") player.level = level;
      player.connected = true;
    },
    // Demo: single AI raider.
    useAiFoe() {
      foeMode = "ai";
      clearOpponents();
      // Keep only the first raider; extras cleared when count is set
      while (aiRaiders.length > 1) disposeAiRaider(aiRaiders.pop());
      aiEnemy.networked = false;
      aiEnemy.connected = true;
      aiEnemy.name = "Raider";
      aiEnemy.weapon = AI_WEAPON;
      updateWeaponVis(aiEnemy);
    },
    // PvP: switch to networked opponents.
    usePvpFoes() {
      foeMode = "net";
      aiEnemy.connected = false;
    },
    addOpponent({ userId, displayName, seat, matchId, skin }) {
      if (!userId || opponents.has(userId)) {
        const ex = opponents.get(userId);
        if (ex && displayName) ex.name = displayName;
        return;
      }
      const initialSkin = skinKey(skin);
      const f = makeFighter({
        userId, name: displayName || "Rival",
        palette: initialSkin ? APPEARANCE_PRESETS[initialSkin] : theme.enemy,
        style: initialSkin || "1",
        pos: new THREE.Vector3(0, 0, 0), hp: 100, weapon: WEAPONS.sword, speed: 6.5, barColor: theme.enemyBar
      });
      if (initialSkin) f.netSkin = initialSkin;
      f.networked = true;
      f.connected = true;
      // Deterministic spawn: same seed → same position on every client.
      f.spawnSeed = (matchId && seat != null) ? `${matchId}-spawn-${seat}` : null;
      opponents.set(userId, f);
      const rng = f.spawnSeed ? makeRng(f.spawnSeed) : null;
      const sp = randomSpawn(rng);
      f.group.position.set(sp.x, 0, sp.z);
      f.netTarget = { x: sp.x, z: sp.z };
    },
    removeOpponent(userId) {
      const f = opponents.get(userId);
      if (!f) return opponents.size;
      if (player.attackTarget === f) player.attackTarget = null;
      disposeFighter(f);
      opponents.delete(userId);
      return opponents.size;
    },
    clearRemote() { clearOpponents(); },
    resetForMatch(matchId, localSeat) {
      resultSent = false;
      matchTimerOn = false; showTimer();
      demoDamage = 0;
      demoStartedAt = 0;
      dashCd = 0; dashLeft = 0; globalFireCd = 0; camShake = 0;
      weaponCds.frag = weaponCds.sword = weaponCds.pistol = weaponCds.sniper = 0;
      recentHits.length = 0;
      // Clear leftover projectiles from a previous match. Bullets are Groups
      // (the old per-mesh dispose calls hit the group, which has no
      // geometry/material, and leaked the children) — and in-flight grenades /
      // explosion flashes were never cleared at all.
      bullets.splice(0).forEach((b) => { scene.remove(b.mesh); bulletPool.push(b.mesh); });
      grenades.splice(0).forEach((g) => { scene.remove(g.mesh); disposeObject3D(g.mesh); });
      explosions.splice(0).forEach((ex) => { scene.remove(ex.mesh); disposeObject3D(ex.mesh); });
      muzzleFlashes.splice(0).forEach((fl) => { scene.remove(fl.mesh); muzzlePool.push(fl.mesh); });
      slashFx.splice(0).forEach((s) => { scene.remove(s.mesh); slashPool.push(s.mesh); });
      pendingLocalShot = null;
      recentBlasts.clear();
      Object.assign(player, { hp: player.maxHp, dead: false, cdTimer: 0, atkAnim: 0, hurt: 0, moving: false, attackTarget: null, target: null, chargeTimer: 0 });
      player.group.rotation.set(0, player.group.rotation.y, 0);
      const spawnSeed = (matchId && localSeat != null) ? `${matchId}-spawn-${localSeat}` : null;
      const ps = randomSpawn(spawnSeed ? makeRng(spawnSeed) : null);
      player.group.position.set(ps.x, 0, ps.z);
      player.connected = true;
      if (foeMode === "ai") {
        aiRaiders.forEach((r) => {
          Object.assign(r, { hp: r.maxHp, dead: false, cdTimer: 0, atkAnim: 0, hurt: 0, moving: false });
          r.group.rotation.set(0, r.group.rotation.y, 0);
          const es = randomSpawn();
          r.group.position.set(es.x, 0, es.z);
          r.netTarget = { x: es.x, z: es.z };
          r.connected = true;
        });
      } else {
        opponents.forEach((o) => {
          Object.assign(o, { hp: o.maxHp, dead: false, cdTimer: 0, atkAnim: 0, hurt: 0, moving: false });
        });
        placeOpponents();
      }
      camCenter.set(ps.x, 0, ps.z);
      following = true;
      // Start every match fully zoomed out; the player can scroll in from there.
      camera.zoom = ZOOM_MIN;
      camera.updateProjectionMatrix();
      markShadowDirty();
    },
    receivePlayerState(userId, snap) {
      if (!snap || foeMode !== "net") return;
      const f = opponents.get(userId);
      if (!f) return;
      f.connected = true;
      f.netTarget = { x: clamp(snap.x, -MAP_HALF, MAP_HALF), z: clamp(snap.z, -MAP_HALF, MAP_HALF) };
      // maxHp is fixed at fighter creation — never trust the network for it.
      // HP only drops within a match (no respawns). Take the lower of our
      // optimistic value and their authoritative report to avoid bounce-back.
      const snapHp = clamp(snap.hp ?? f.hp, 0, f.maxHp);
      const prevHp = f.hp;
      f.hp = Math.min(f.hp, snapHp);
      if (typeof snap.facing === "number") f.facing = snap.facing;
      if (snap.weapon && WEAPONS[snap.weapon]) { f.weapon = WEAPONS[snap.weapon]; updateWeaponVis(f); }
      if (snap.name) f.name = snap.name;
      if (typeof snap.level === "number") f.level = snap.level;
      // Opponents wear their own saved skin. The snapshot carries the skin id;
      // the first one (or a change) swaps the body / recolors from the preset.
      const skin = skinKey(snap.skin);
      if (skin && f.netSkin !== skin) {
        f.netSkin = skin;
        if (f.bodyStyle !== skin) applyBody(f, skin, APPEARANCE_PRESETS[skin]);
        else recolorFighter(f, APPEARANCE_PRESETS[skin]);
      }
      // State packets may only confirm a death that attack events already drove near-zero.
      // Threshold = 5 HP (lowest weapon min-damage is 1, so ≤5 means 1–5 hits away).
      // This blocks a spoofed jump from full health to 0; real deaths come via
      // receiveAttack → applyDamage → killFighter with per-weapon damage capping.
      if (f.hp <= 0 && !f.dead && prevHp <= 5) killFighter(f);
    },
    receiveAttack(payload) {
      if (!payload || foeMode !== "net") return;
      // Reject events from unknown / nonparticipant senders. The realtime
      // channel is broadcast, so the payload's identity is self-declared — the
      // only trustworthy binding we have is that the sender maps to a fighter we
      // admitted from the authenticated match roster. Without this guard a
      // sender who never joined could broadcast { targetId: <you>, dmg } and
      // drive applyDamage(player, …) directly (the melee branch below never
      // needed `attacker`), killing the local player from outside the match.
      const attacker = payload.fromId ? opponents.get(payload.fromId) : null;
      if (!attacker) return;
      // Clamp to the attacker's known weapon cap so a cheating client can't send
      // sniper damage while holding a sword.
      const weaponCap = attacker.weapon
        ? attacker.weapon.atk + attacker.weapon.atkVar
        : Math.max(...Object.values(WEAPONS).map((w) => w.atk + w.atkVar));
      const dmg = Math.min(Math.max(0, payload.dmg || 0), weaponCap);

      // Coarse plausibility net for a KNOWN attacker: drop events that arrive
      // faster than the weapon's cooldown allows or hit from beyond its reach.
      // Thresholds are deliberately loose (network jitter compresses arrival
      // times; positions are interpolated) — this blocks the blatant hacks
      // (cross-map melee, machine-gun sniper) from wrecking the live match,
      // while the money is protected by the server's settlement caps anyway.
      // The declared weapon is considered alongside the snapshot weapon so a
      // legit attack right after a weapon switch (snapshot still in flight)
      // isn't dropped; a false declaration can only widen these sanity bounds,
      // never the damage cap above.
      if (attacker) {
        const declared = WEAPONS[payload.weapon];
        const w = payload.isGrenade ? WEAPONS.frag : (attacker.weapon || declared || WEAPONS.sword);
        const cdMs = Math.min(w.cd, declared?.cd ?? w.cd) * 600; // 40% jitter slack
        const nowMs = performance.now();
        const lastKey = payload.isGrenade ? "lastFragAt" : "lastAtkAt";
        if (attacker[lastKey] && nowMs - attacker[lastKey] < cdMs) return;
        const reach = Math.max(w.range, declared?.range ?? 0) * 1.5 + 4;
        const ix = payload.isGrenade && typeof payload.tx === "number" ? payload.tx
          : (payload.targetId === localUserId ? player.group.position.x
             : opponents.get(payload.targetId)?.group.position.x);
        const iz = payload.isGrenade && typeof payload.tz === "number" ? payload.tz
          : (payload.targetId === localUserId ? player.group.position.z
             : opponents.get(payload.targetId)?.group.position.z);
        if (typeof ix === "number" && typeof iz === "number") {
          const d = Math.hypot(ix - attacker.group.position.x, iz - attacker.group.position.z);
          if (d > reach) return;
        }
        attacker[lastKey] = nowMs;
      }

      if (payload.isGrenade && attacker) {
        const tx = typeof payload.tx === "number" ? payload.tx : attacker.group.position.x;
        const tz = typeof payload.tz === "number" ? payload.tz : attacker.group.position.z;
        attacker.atkAnim = 0.32;
        fireGrenade(attacker, tx, tz, dmg);
        return;
      }
      if (payload.targetId === localUserId) {
        if (player.dead) return;
        if (attacker) attacker.atkAnim = 0.32;
        if (payload.ranged && attacker) fireBullet(attacker, player, dmg, true, attacker.weapon);
        else { playSfx("melee"); applyDamage(player, dmg); }
      } else {
        const target = opponents.get(payload.targetId);
        if (!target || target.dead) return;
        if (attacker) attacker.atkAnim = 0.32;
        if (payload.ranged && attacker) fireBullet(attacker, target, dmg, true, attacker.weapon);
        else { playSfx("melee"); applyDamage(target, dmg); }
      }
    },
    generateMap(seed) { generateMap(seed); buildMinimapStatic(); },
    setAuthoritative(on) { authoritative = !!on; if (!authoritative) dashHeld = false; },
    collectLocalIntent() {
      camera.updateMatrixWorld(false);
      _wasdR.setFromMatrixColumn(camera.matrixWorld, 0); _wasdR.y = 0; _wasdR.normalize();
      _wasdF.setFromMatrixColumn(camera.matrixWorld, 1); _wasdF.y = 0; _wasdF.normalize();
      let mdx = 0, mdz = 0;
      const anyWasd = wasd.w || wasd.a || wasd.s || wasd.d;
      if (anyWasd) {
        if (wasd.w) { mdx += _wasdF.x; mdz += _wasdF.z; }
        if (wasd.s) { mdx -= _wasdF.x; mdz -= _wasdF.z; }
        if (wasd.a) { mdx -= _wasdR.x; mdz -= _wasdR.z; }
        if (wasd.d) { mdx += _wasdR.x; mdz += _wasdR.z; }
      } else if (player.target) {
        mdx = player.target.x - player.group.position.x;
        mdz = player.target.z - player.group.position.z;
      }
      const mlen = Math.hypot(mdx, mdz);
      lastMoveX = mlen > 1e-4 ? mdx / mlen : 0;
      lastMoveZ = mlen > 1e-4 ? mdz / mlen : 0;
      let aimX = authAimX, aimZ = authAimZ;
      if (player.target) {
        aimX = player.target.x; aimZ = player.target.z;
      }
      const sniperHeld = sniperHoldUntil > 0 && performance.now() < sniperHoldUntil
        && player.weapon?.id === "sniper" && !player.dead;
      if (sniperHoldUntil > 0 && !sniperHeld) sniperHoldUntil = 0;
      const sniperCharging = !!pendingSniper && player.weapon?.id === "sniper" && !player.dead;
      const attack = authAttackPulse > 0 || sniperHeld || sniperCharging;
      if (authAttackPulse > 0) authAttackPulse -= 1;
      const dash = authDashPulse > 0 || dashLeft > 0 || dashHeld;
      if (authDashPulse > 0) authDashPulse -= 1;
      return {
        moveX: lastMoveX, moveZ: lastMoveZ,
        aimX, aimZ, slot: activeSlot,
        attack, dash,
      };
    },
    // Called by the room client each time an input is actually sent.
    recordSentIntent(intent, seq) {
      if (!authoritative || !intent) return;
      const n = Number(seq) || 0;
      if (n) lastSentSeq = n;
      if (pendingLocalShot && intent.attack && n && (!pendingLocalShot.seq || n > pendingLocalShot.seq)) {
        pendingLocalShot.seq = n;
      }
      inputLog.record(intent, performance.now(), n);
    },
    setNetRttProvider(fn) { getNetRtt = typeof fn === "function" ? fn : () => null; },
    setNetIntentFlush(fn) { flushNetIntent = typeof fn === "function" ? fn : () => {}; },
    applyAuthoritativeSnapshot(snap, localId) {
      if (!snap || !authoritative) return;
      const list = snap.players || [];
      for (const row of list) {
        if (row.id === localId) {
          player.hp = Math.max(0, row.hp);
          if (player.hp <= 0 && !player.dead) killFighter(player);
          if (row.cds) {
            const prevSniperCd = weaponCds.sniper;
            const prevSwordCd = weaponCds.sword;
            const nowMs = performance.now();
            const snapSeq = Number(row.seq);
            const pending = pendingLocalShot && nowMs < pendingLocalShot.until ? pendingLocalShot : null;
            if (pendingLocalShot && nowMs >= pendingLocalShot.until) pendingLocalShot = null;
            const mergeCd = (weapon, local, server) => mergeAuthoritativeCooldown({
              localCd: local,
              serverCd: server,
              snapshotSeq: snapSeq,
              pendingShotSeq: pending && pending.weapon === weapon ? pending.seq : null,
              pendingUntil: pending && pending.weapon === weapon ? pending.until : null,
              nowMs,
            });
            weaponCds.sword = Math.max(0, Number(row.cds.sword) || 0);
            weaponCds.pistol = mergeCd("pistol", weaponCds.pistol, row.cds.pistol);
            weaponCds.sniper = mergeCd("sniper", weaponCds.sniper, row.cds.sniper);
            fragCd = Math.max(0, Number(row.cds.frag) || 0);
            player.cdTimer = weaponCdLeft(player.weapon?.id);
            if (pendingLocalShot && Number(row.cds[pendingLocalShot.weapon]) > 0) pendingLocalShot = null;
            // Server confirmed the sniper shot: its cooldown started.
            if (sniperHoldUntil > 0 && prevSniperCd <= 0 && weaponCds.sniper > 0) sniperHoldUntil = 0;
            // Auto melee: the server swung the sword. Show the swing without
            // stopping movement.
            if (prevSwordCd <= 0 && weaponCds.sword > 0 && player.weapon?.id === "sword" && !player.dead) {
              player.atkAnim = Math.max(player.atkAnim, 0.32);
              playSfx("melee");
              spawnSlash(player);
              lastLocalSwingAt = performance.now();
            }
          }
          if (typeof row.dashCd === "number") {
            dashCd = mergeDashCooldown({
              localCd: dashCd,
              serverCd: row.dashCd,
              lastLocalDashAt,
              nowMs: performance.now(),
            });
          }
          const serverSeq = Number(row.seq);
          if (Number.isFinite(serverSeq) && inputLog.size > 0) {
            // Server echoes the last processed input: reconcile to the
            // authoritative state and replay movement up to now.
            if (lastServerSeqSeen != null && serverSeq < lastServerSeqSeen) inputLog.clear();
            lastServerSeqSeen = serverSeq;
            reconcileBase = { row: { ...row }, snapT: snap.t, at: performance.now() };
            reconcileLocalPlayer(0);
            continue;
          }
          const dx = row.x - player.group.position.x;
          const dz = row.z - player.group.position.z;
          const dist = Math.hypot(dx, dz);
          if (dist > 4) {
            player.group.position.x = row.x;
            player.group.position.z = row.z;
          } else if (dist > 0.15) {
            player.group.position.x += dx * 0.18;
            player.group.position.z += dz * 0.18;
          }
        } else {
          const f = opponents.get(row.id);
          if (!f) continue;
          f.connected = row.connected !== false;
          f.netTarget = { x: row.x, z: row.z };
          if (!f.snapBuf) f.snapBuf = [];
          pushRemoteSnapshot(f.snapBuf, {
            t: performance.now(),
            x: row.x,
            z: row.z,
            facing: typeof row.facing === "number" ? row.facing : f.facing,
          });
          f.hp = Math.max(0, row.hp);
          if (typeof row.facing === "number") f.facing = row.facing;
          if (row.weapon && WEAPONS[row.weapon]) { f.weapon = WEAPONS[row.weapon]; updateWeaponVis(f); }
          if (row.name) f.name = row.name;
          // Same skin apply path as receivePlayerState: once netSkin is set,
          // applyTheme keeps the opponent on their saved preset instead of red.
          const skin = skinKey(row.skin);
          if (skin && f.netSkin !== skin) {
            f.netSkin = skin;
            if (f.bodyStyle !== skin) applyBody(f, skin, APPEARANCE_PRESETS[skin]);
            else recolorFighter(f, APPEARANCE_PRESETS[skin]);
          }
          if (row.dead && !f.dead) killFighter(f);
        }
      }
    },
    applyAuthoritativeEvent(ev) {
      if (!authoritative || !ev) return;
      const fighterById = (id) => (id === localUserId ? player : opponents.get(id) || null);
      if (ev.type === "hit") {
        const id = ev.targetId || ev.id;
        const target = id === localUserId ? player : opponents.get(id);
        if (target) {
          target.hurt = 0.18;
          if (typeof ev.hp === "number") target.hp = Math.max(0, ev.hp);
          showHitFeedback(target, ev.dmg || 0, ev.fromId === localUserId);
        }
      }
      if (ev.type === "elim") {
        const f = ev.id === localUserId ? player : opponents.get(ev.id);
        if (f && !f.dead) killFighter(f);
      }
      if (ev.type === "swing") {
        const f = fighterById(ev.id);
        if (f && !f.dead) {
          const already = f.atkAnim > 0.05 || (f === player && performance.now() - lastLocalSwingAt < 400);
          if (!already) {
            f.atkAnim = 0.32;
            playSfx("melee");
            spawnSlash(f);
            if (typeof ev.targetId === "string") {
              const t = fighterById(ev.targetId);
              if (t) f.facing = Math.atan2(t.group.position.x - f.group.position.x, t.group.position.z - f.group.position.z);
            }
          }
        }
      }
      if (ev.type === "shot") {
        const attId = ev.id || ev.fromId;
        const att = fighterById(attId);
        if (att && !att.dead) {
          // Local client already drew this shot on fire. Never replay it,
          // even when the server event arrives after the old 500 ms window
          // (sniper charge + RTT is typically 550–700 ms). Opponent shots
          // still render from the event. pendingLocalShot stays until the
          // snapshot acknowledges the cooldown so a stale packet cannot
          // reopen the weapon.
          if (!skipLocalShotReplay(att === player)) {
            const weapon = WEAPONS[ev.weapon] || att.weapon || WEAPONS.pistol;
            if (typeof ev.facing === "number") att.facing = ev.facing;
            att.atkAnim = 0.32;
            let def = ev.targetId ? fighterById(ev.targetId) : null;
            if (!def && typeof ev.tx === "number" && typeof ev.tz === "number") {
              def = { group: { position: { x: ev.tx, z: ev.tz } }, dead: false };
            }
            if (def) fireBullet(att, def, 0, false, weapon);
            else spawnMuzzleFlash(att);
          }
        }
      }
      if (ev.type === "dash") {
        const f = fighterById(ev.id);
        if (f) {
          const skipLocal = f === player && performance.now() - lastLocalDashAt < 400;
          if (!skipLocal) {
            spawnDashTrail(f);
            playDashSfx();
          }
        }
      }
      if (ev.type === "grenade" && ev.phase === "throw") {
        const att = fighterById(ev.fromId);
        const skipLocal = att === player && performance.now() - lastLocalGrenadeAt < 800;
        if (att && !skipLocal && typeof ev.tx === "number" && typeof ev.tz === "number") {
          att.atkAnim = 0.32;
          fireGrenade(att, ev.tx, ev.tz, 0);
        }
      }
      if (ev.type === "grenade" && ev.phase === "explode") {
        if (typeof ev.tx === "number" && typeof ev.tz === "number") spawnGrenadeBlast(ev.tx, ev.tz);
        else {
          camShake = Math.max(camShake, 0.32);
          playSfx("frag");
        }
      }
    },
    // Populate the landing background with a player + sparring raider. Called
    // whenever the home screen is shown.
    showHomeScene() { showHomeScene(); },
    clearAll() {
      perspective = "offline";
      controllable = false;
      foeMode = "ai";
      clearOpponents();
      clearMap();
      // Trim extra AI raiders back to 1
      while (aiRaiders.length > 1) disposeAiRaider(aiRaiders.pop());
      aiEnemy.networked = false;
      aiEnemy.connected = false;
      aiEnemy.name = "Raider";
      player.connected = false;
      matchTimerOn = false; showTimer();
      matchNumber = null; showMatchNo();
      viewIsGame = false;
      document.body.classList.remove("in-game");
      applyTheme("lobby");
      idleArena(); // restore the populated showcase arena behind the home page
      applyLobbyCamera();
    },
    setPing(ms) {
      if (!pingEl) return;
      if (ms == null) { pingEl.textContent = "-- ms"; pingEl.style.color = ""; return; }
      pingEl.textContent = ms + " ms";
      pingEl.style.color = ms < 80 ? "#6fcf6f" : ms < 160 ? "#f0c040" : "#e04040";
    },
    openSettings() { overlay.classList.add("show"); },
    destroy() {
      destroyed = true;
      setWaterLoop(false); // silence the wade loop when the arena tears down
      clearInterval(_timerFallback);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", _onPointerDown);
      canvas.removeEventListener("pointermove", _onPointerMove);
      canvas.removeEventListener("pointerup", _onPointerUp);
      canvas.removeEventListener("pointercancel", _onPointerCancel);
      canvas.removeEventListener("pointerleave", _onPointerLeave);
      canvas.removeEventListener("wheel", _onWheel);
      window.removeEventListener("keydown", _onKeyDown);
      window.removeEventListener("keyup", _onKeyUp);
      window.removeEventListener("blur", _onBlur);
      player.bar.el.remove();
      aiRaiders.forEach((r) => r.bar.el.remove());
      clearOpponents();
      hud.root.remove();
      // Release everything still attached to the scene (ground + its canvas
      // texture, walls, snow, map objects, fighters, projectiles) before
      // dropping the GL context.
      disposeObject3D(scene);
      for (const mesh of [...muzzlePool, ...slashPool]) {
        mesh.material?.dispose();
      }
      muzzlePool.length = 0; slashPool.length = 0; bulletPool.length = 0;
      for (const geo of Object.values(vfxGeo)) geo.dispose();
      for (const mat of Object.values(vfxMat)) mat.dispose();
      renderer.dispose();
      mount.innerHTML = "";
    }
  };

  function clearOpponents() {
    opponents.forEach((f) => disposeFighter(f));
    opponents.clear();
  }
}

// Builds the attached reference HUD (hint, coords, minimap+label, hotbar,
// gear+settings, fps, ping). Everything is tagged .game-ui so CSS only shows it
// while body.in-game is set.
function buildHud() {
  const root = document.createElement("div");
  root.className = "game-hud-root";
  document.body.appendChild(root);
  const add = (html) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = html.trim();
    const el = tpl.content.firstChild;
    root.appendChild(el);
    return el;
  };

  const hint = add(TOUCH_INPUT
    ? '<div class="hint game-ui"><span class="key">tap</span> move &middot; <span class="key">tap rival</span> attack &middot; <span class="key">hotbar</span> swap weapon &middot; <span class="key">Space/Shift</span> dash (3.5s) &middot; <span class="key">drag</span> pan &middot; <span class="key">pinch</span> zoom</div>'
    : '<div class="hint game-ui"><span class="key">wasd</span> move &middot; <span class="key">click</span> move &middot; <span class="key">click rival</span> attack &middot; <span class="key">1&ndash;4</span> swap weapon &middot; <span class="key">Space/Shift</span> dash (3.5s) &middot; <span class="key">drag</span> pan &middot; <span class="key">scroll</span> zoom &middot; <span class="key">Esc</span> leave</div>');
  const matchTimerEl = add('<div class="match-timer game-ui">0:00</div>');
  const matchNoEl = add('<div class="match-no game-ui"></div>');
  const coords = add('<div class="coords game-ui">x 0.0 &middot; z 0.0</div>');
  add('<div class="mm-label game-ui">map</div>');
  const mmCanvas = add('<canvas class="game-minimap game-ui"></canvas>');
  const hotbar = add('<div class="hotbar game-ui"></div>');
  // Slots 1-4 only: 1=frag, 2=sword, 3=pistol, 4=sniper. No slot 5 (nothing assigned).
  for (let n = 1; n <= 4; n++) {
    const imgSrc = n === 1 ? "/frag.png" : n === 2 ? "/sword.png" : n === 3 ? "/pistol.png" : "/sniper.png";
    const s = document.createElement("div");
    s.className = "slot" + (n === 2 ? " active" : ""); // start on sword
    s.dataset.slot = String(n);
    s.innerHTML = `<img src="${imgSrc}" class="slot-icon" alt="" /><span class="num">${n}</span><div class="slot-cd"></div>`;
    hotbar.appendChild(s);
  }
  const slots = Array.from(hotbar.querySelectorAll(".slot"));
  const raiderCountCtrl = add('<div class="raider-count-ctrl game-ui hidden"><button class="rc-btn rc-minus">−</button><span class="rc-label"><span class="rc-num">1</span> Raiders</span><button class="rc-btn rc-plus">+</button></div>');
  const raiderCountEl = raiderCountCtrl.querySelector(".rc-num");
    const scorePanel = add('<div class="score-panel game-ui hidden"></div>');
    const dashPill = add('<button type="button" class="dash-pill game-ui ready" aria-label="Dash">DASH</button>');
  const weaponPanel = add('<div class="wpanel game-ui"></div>');
  const ctrlRows = TOUCH_INPUT
    ? `<div class="ki-row"><span class="ki-key">Tap</span><span class="ki-desc">Move / Attack</span></div>
    <div class="ki-row"><span class="ki-key">Drag</span><span class="ki-desc">Pan camera</span></div>
    <div class="ki-row"><span class="ki-key">Pinch</span><span class="ki-desc">Zoom</span></div>
    <div class="ki-row"><span class="ki-key">Hotbar 1–4</span><span class="ki-desc">Select weapon</span></div>
    <div class="ki-row"><span class="ki-key">Space / Shift</span><span class="ki-desc">Dash · 3.5s cooldown</span></div>
    <div class="ki-row"><span class="ki-key">Frag ring</span><span class="ki-desc">Throw range</span></div>`
    : `<div class="ki-row"><span class="ki-key">Click</span><span class="ki-desc">Move / Attack</span></div>
    <div class="ki-row"><span class="ki-key">Drag</span><span class="ki-desc">Pan camera</span></div>
    <div class="ki-row"><span class="ki-key">Scroll</span><span class="ki-desc">Zoom</span></div>
    <div class="ki-row"><span class="ki-key">WASD</span><span class="ki-desc">Move</span></div>
    <div class="ki-row"><span class="ki-key">1–4</span><span class="ki-desc">Select weapon</span></div>
    <div class="ki-row"><span class="ki-key">Space / Shift</span><span class="ki-desc">Dash · 3.5s cooldown</span></div>
    <div class="ki-row"><span class="ki-key">Tab</span><span class="ki-desc">Scoreboard</span></div>
    <div class="ki-row"><span class="ki-key">Esc</span><span class="ki-desc">Leave match</span></div>
    <div class="ki-row"><span class="ki-key">Frag ring</span><span class="ki-desc">Throw range</span></div>`;
  const keysInfoPanel = add(`<div class="keys-info-panel game-ui hidden">
    <div class="ki-title">CONTROLS</div>
    ${ctrlRows}
  </div>`);
  add('<button class="gear game-ui" title="Menu">&#9776;</button>');
  const gearBtn = root.querySelector(".gear");
  const muteBtn = add('<button class="mute-btn game-ui" title="Mute sound" aria-pressed="false">&#128266;</button>');
  const rivalsEl = add('<div class="game-rivals game-ui">--</div>');
  const fpsEl = add('<div class="game-fps game-ui">FPS --</div>');
  const pingEl = add('<div class="game-ping game-ui">-- ms</div>');
  const overlay = add(`
    <div class="overlay game-ui">
      <div class="panel">
        <div class="panel-head">Settings<button class="close">&times;</button></div>
        <div class="tabs">
          <button class="tab active" data-tab="options">OPTIONS</button>
          <button class="tab" data-tab="keys">KEY BINDINGS</button>
          <button class="tab" data-tab="commands">COMMANDS</button>
        </div>
        <div class="tab-body" data-body="options">
          <div class="row"><span>Render Distance</span><button class="cycle" data-rd>Far</button></div>
          <div class="row"><span>Fog</span><button class="toggle" data-setting="fog"></button></div>
          <div class="row"><span>Anti-aliasing (MSAA)</span><button class="toggle" data-setting="msaa"></button></div>
          <div class="row"><span>Animations</span><button class="toggle" data-setting="animations"></button></div>
          <div class="row"><span>Sound Effects</span><button class="toggle" data-setting="sound"></button></div>
          <div class="row"><span>Center Camera</span><button class="toggle" data-setting="centerCamera"></button></div>
          <div class="divider"></div>
          <div class="section">OTHER</div>
          <div class="row"><span>Hide HUD</span><button class="toggle" data-setting="hideHud"></button></div>
          <div class="row"><span>FPS Counter</span><button class="toggle" data-setting="fps"></button></div>
          <div class="row"><span>Ping</span><button class="toggle" data-setting="ping"></button></div>
          <div class="row"><span>Location</span><button class="toggle" data-setting="location"></button></div>
        </div>
        <div class="tab-body hidden keys-list" data-body="keys">
          <div class="row"><span>Move</span><span class="k">click tile</span></div>
          <div class="row"><span>Attack / Shoot</span><span class="k">click the rival</span></div>
          <div class="row"><span>Pan camera</span><span class="k">click + drag</span></div>
          <div class="row"><span>Zoom</span><span class="k">mouse wheel</span></div>
          <div class="row"><span>Weapons</span><span class="k">keys 1 – 4</span></div>
          <div class="row"><span>Dash</span><span class="k">Space or Shift · 3.5s cooldown</span></div>
          <div class="row"><span>Leave match</span><span class="k">Esc</span></div>
        </div>
        <div class="tab-body hidden cmd-list" data-body="commands">
          <div class="row"><span>/sword</span><span class="k">equip sword</span></div>
          <div class="row"><span>/pistol</span><span class="k">equip pistol</span></div>
          <div style="opacity:.55;font-size:13px;padding:10px 2px;">More commands coming soon.</div>
        </div>
      </div>
    </div>`);
  const renderDistBtn = overlay.querySelector("[data-rd]");

  // Tabs + open/close
  overlay.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      overlay.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
      tab.classList.add("active");
      overlay.querySelectorAll(".tab-body").forEach((b) => b.classList.toggle("hidden", b.dataset.body !== tab.dataset.tab));
    });
  });
  // NB: gearBtn is intentionally NOT bound here — createArenaGame wires it to
  // the app's in-game menu (options.onMenu), falling back to this settings
  // overlay only when no menu callback was provided.
  overlay.querySelector(".close").addEventListener("click", () => overlay.classList.remove("show"));
  overlay.addEventListener("pointerdown", (e) => { if (e.target === overlay) overlay.classList.remove("show"); });

  function bindSettings(ctx) {
    overlay.querySelectorAll(".toggle").forEach((t) => {
      const key = t.dataset.setting;
      t.classList.toggle("on", !!ctx.settings[key]);
      t.addEventListener("click", () => {
        ctx.settings[key] = !ctx.settings[key];
        t.classList.toggle("on", ctx.settings[key]);
        if (key === "fog") ctx.applyFog();
        else if (key === "msaa") ctx.applyMsaa();
        else if (key === "centerCamera") ctx.onCenter();
        else if (key === "sound") ctx.onSound(ctx.settings.sound);
        else ctx.refreshHud();
      });
    });
    renderDistBtn.addEventListener("click", () => {
      const i = RD_ORDER.indexOf(ctx.settings.renderDistance);
      ctx.settings.renderDistance = RD_ORDER[(i + 1) % RD_ORDER.length];
      renderDistBtn.textContent = ctx.settings.renderDistance;
      ctx.applyFog();
    });
  }

  return { root, coords, matchTimerEl, matchNoEl, mmCanvas, hotbar, slots, rivalsEl, fpsEl, pingEl, overlay, renderDistBtn, bindSettings, raiderCountCtrl, raiderCountEl, scorePanel, weaponPanel, keysInfoPanel, gearBtn, muteBtn, dashPill };
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// Degraded no-op API used when the 3D engine can't start. MUST implement every
// method the real API returns — a missing one throws deep inside init()/teardown
// and strands the app on the loading screen (setPing was missed here once and
// bricked boot whenever the three.js CDN failed).
function stubApi() {
  const noop = () => {};
  return {
    setView: noop, setMode: noop, setMatchPhase: noop, setControllable: noop, setMatchTimer: noop, setMatchNumber: noop, setLocalUser: noop,
    playerAlive: () => false,
    currentHp: () => 0, standings: () => [],
    useAiFoe: noop, usePvpFoes: noop, addOpponent: noop, removeOpponent: () => 0,
    clearRemote: noop, resetForMatch: noop, receivePlayerState: noop,
    receiveAttack: noop, generateMap: noop, clearAll: noop, destroy: noop,
    setMapVariant: noop, showMapToggle: noop, showRaiderCount: noop, setAiCount: noop,
    setPing: noop, openSettings: noop, setPlayerAppearance: noop,
    showHomeScene: noop,
    mountAppearancePreview: () => null
  };
}
