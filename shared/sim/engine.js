// Authoritative match simulation. Zero DOM / Three.js. Steps at a fixed dt
// (50ms at 20 Hz) and emits combat events plus compact snapshots.

import {
  PLAYER_HP, PLAYER_SPEED, BODY_R, RIVER_SLOW, RIVER_ATK, MAP_LIMIT,
  TICK_DT, DISCONNECT_GRACE_SEC, DASH_SPEED, DASH_DURATION, DASH_COOLDOWN,
  ZONE_TICK_SEC, ZONE_TICK_DAMAGE, WEAPONS, weaponForSlot, zoneRadiusAt, zoneStateAt,
  isAllowedMaxPlayers,
} from "./constants.js";
import {
  generateArena, inRiver, collidesSolid, collidesFish, losBlocked,
  spawnForSeat, makeRng,
} from "./arena.js";

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function emptyInput() {
  return { moveX: 0, moveZ: 0, aimX: 0, aimZ: 0, slot: 2, attack: false, dash: false, seq: 0 };
}

export class MatchSimulation {
  constructor({ matchId, seed, durationSec = 300, maxPlayers = 2 } = {}) {
    this.matchId = matchId || "match";
    this.seed = seed || this.matchId;
    this.durationSec = durationSec;
    this.maxPlayers = isAllowedMaxPlayers(maxPlayers) ? maxPlayers : 2;
    this.arena = generateArena(this.seed);
    this.rng = makeRng(`${this.seed}-combat`);
    this.players = new Map();
    this.grenades = [];
    this.elapsed = 0;
    this.tick = 0;
    this.zoneAcc = 0;
    this.events = [];
    this.ended = false;
    this.winnerId = null;
    this.endReason = null;
  }

  addPlayer({ id, seat, name }) {
    if (!id || this.players.has(id)) return this.players.get(id);
    const sp = spawnForSeat(this.arena, this.matchId, seat ?? this.players.size + 1);
    const p = {
      id, seat: seat ?? this.players.size + 1, name: name || "Fighter",
      x: sp.x, z: sp.z, hp: PLAYER_HP, dead: false,
      facing: 0, slot: 2, weapon: "sword",
      cd: { sword: 0, pistol: 0, sniper: 0, frag: 0 },
      chargeTimer: 0,
      dashCd: 0, dashLeft: 0, dashX: 0, dashZ: 0,
      connected: true, disconnectedAt: null,
      input: emptyInput(),
      lastSeq: 0,
      damageDealt: 0,
    };
    this.players.set(id, p);
    return p;
  }

  setInput(id, raw) {
    const p = this.players.get(id);
    if (!p || p.dead || this.ended) return;
    const seq = Number(raw?.seq) || 0;
    if (seq && seq < p.lastSeq) return;
    if (seq) p.lastSeq = seq;
    const slot = clamp(Math.round(Number(raw?.slot) || p.slot), 1, 4);
    p.slot = slot;
    p.weapon = weaponForSlot(slot).id;
    p.input = {
      moveX: clamp(Number(raw?.moveX) || 0, -1, 1),
      moveZ: clamp(Number(raw?.moveZ) || 0, -1, 1),
      aimX: Number.isFinite(Number(raw?.aimX)) ? Number(raw.aimX) : p.x,
      aimZ: Number.isFinite(Number(raw?.aimZ)) ? Number(raw.aimZ) : p.z,
      slot,
      attack: !!raw?.attack,
      dash: !!raw?.dash,
      seq,
    };
  }

  disconnect(id) {
    const p = this.players.get(id);
    if (!p || p.dead) return;
    p.connected = false;
    p.disconnectedAt = this.elapsed;
    p.input = emptyInput();
  }

  reconnect(id) {
    const p = this.players.get(id);
    if (!p) return false;
    if (p.dead) return false;
    if (p.disconnectedAt != null && (this.elapsed - p.disconnectedAt) > DISCONNECT_GRACE_SEC) {
      return false;
    }
    p.connected = true;
    p.disconnectedAt = null;
    return true;
  }

  drainEvents() {
    const ev = this.events;
    this.events = [];
    return ev;
  }

  snapshot() {
    const players = [];
    for (const p of this.players.values()) {
      players.push({
        id: p.id, seat: p.seat, name: p.name,
        x: +p.x.toFixed(3), z: +p.z.toFixed(3),
        hp: Math.max(0, Math.round(p.hp)),
        facing: +p.facing.toFixed(3),
        weapon: p.weapon, slot: p.slot,
        dead: p.dead, connected: p.connected,
        dashCd: +p.dashCd.toFixed(3),
        cds: {
          sword: +p.cd.sword.toFixed(3),
          pistol: +p.cd.pistol.toFixed(3),
          sniper: +p.cd.sniper.toFixed(3),
          frag: +p.cd.frag.toFixed(3),
        },
      });
    }
    const zone = zoneStateAt(this.elapsed, this.durationSec);
    return {
      tick: this.tick,
      t: +this.elapsed.toFixed(3),
      zone: { radius: +zone.radius.toFixed(3), active: zone.active },
      players,
      ended: this.ended,
      winnerId: this.winnerId,
    };
  }

  step(dt = TICK_DT) {
    if (this.ended) return this.snapshot();
    this.elapsed += dt;
    this.tick += 1;

    for (const p of this.players.values()) this._tickCooldowns(p, dt);
    for (const p of this.players.values()) this._move(p, dt);
    for (const p of this.players.values()) this._combat(p, dt);
    this._grenades(dt);
    this._zone(dt);
    this._disconnects();
    this._checkEnd();
    return this.snapshot();
  }

  _tickCooldowns(p, dt) {
    for (const k of Object.keys(p.cd)) p.cd[k] = Math.max(0, p.cd[k] - dt);
    p.dashCd = Math.max(0, p.dashCd - dt);
    if (p.dashLeft > 0) p.dashLeft = Math.max(0, p.dashLeft - dt);
  }

  _blocked(x, z) {
    return collidesSolid(this.arena, x, z, BODY_R)
      || collidesFish(this.arena, x, z, BODY_R, this.elapsed);
  }

  _tryStep(p, nx, nz) {
    nx = clamp(nx, -MAP_LIMIT, MAP_LIMIT);
    nz = clamp(nz, -MAP_LIMIT, MAP_LIMIT);
    if (!this._blocked(nx, nz)) {
      p.x = nx; p.z = nz;
      return true;
    }
    if (!this._blocked(nx, p.z)) { p.x = nx; return true; }
    if (!this._blocked(p.x, nz)) { p.z = nz; return true; }
    return false;
  }

  _move(p, dt) {
    if (p.dead) return;
    const inp = p.input;
    if (inp.dash && p.dashCd <= 0 && p.dashLeft <= 0) {
      let dx = inp.moveX, dz = inp.moveZ;
      let len = Math.hypot(dx, dz);
      if (len < 1e-4) {
        dx = Math.sin(p.facing); dz = Math.cos(p.facing); len = 1;
      }
      p.dashX = dx / len; p.dashZ = dz / len;
      p.dashLeft = DASH_DURATION;
      p.dashCd = DASH_COOLDOWN;
      this.events.push({ type: "dash", id: p.id, x: p.x, z: p.z });
    }

    if (p.dashLeft > 0) {
      const step = DASH_SPEED * dt;
      this._tryStep(p, p.x + p.dashX * step, p.z + p.dashZ * step);
      p.facing = Math.atan2(p.dashX, p.dashZ);
      return;
    }

    let mx = inp.moveX, mz = inp.moveZ;
    const mag = Math.hypot(mx, mz);
    if (mag < 1e-4) return;
    if (mag > 1) { mx /= mag; mz /= mag; }
    const slow = inRiver(this.arena, p.x, p.z) ? RIVER_SLOW : 1;
    const step = PLAYER_SPEED * slow * dt;
    this._tryStep(p, p.x + mx * step, p.z + mz * step);
    p.facing = Math.atan2(mx, mz);
    const aimDx = inp.aimX - p.x, aimDz = inp.aimZ - p.z;
    if (Math.hypot(aimDx, aimDz) > 0.2) p.facing = Math.atan2(aimDx, aimDz);
  }

  _rollDamage(w) {
    const variance = (this.rng() * 2 - 1) * (w.atkVar || 0);
    return Math.max(1, Math.round(w.atk + variance));
  }

  _applyDamage(victim, dmg, attackerId, weapon) {
    if (!victim || victim.dead || dmg <= 0) return 0;
    const dealt = Math.min(victim.hp, Math.max(0, Math.round(dmg)));
    victim.hp = Math.max(0, victim.hp - dealt);
    const attacker = attackerId ? this.players.get(attackerId) : null;
    if (attacker) attacker.damageDealt += dealt;
    this.events.push({
      type: "hit", fromId: attackerId || null, targetId: victim.id,
      dmg: dealt, hp: victim.hp, weapon: weapon || null,
    });
    if (victim.hp <= 0) {
      victim.dead = true;
      victim.hp = 0;
      this.events.push({ type: "elim", id: victim.id, by: attackerId || null, weapon: weapon || null });
    }
    return dealt;
  }

  _pickTarget(p, range) {
    const inp = p.input;
    let best = null, bestScore = Infinity;
    for (const o of this.players.values()) {
      if (o.id === p.id || o.dead) continue;
      const d = Math.hypot(o.x - p.x, o.z - p.z);
      if (d > range) continue;
      const aimD = Math.hypot(o.x - inp.aimX, o.z - inp.aimZ);
      const score = aimD + d * 0.05;
      if (score < bestScore) { bestScore = score; best = o; }
    }
    return best;
  }

  _combat(p, dt) {
    if (p.dead || !p.input.attack) {
      p.chargeTimer = 0;
      return;
    }
    const w = weaponForSlot(p.slot);
    if (w.isGrenade) {
      this._throwGrenade(p, w);
      return;
    }
    if (p.cd[w.id] > 0) return;
    const target = this._pickTarget(p, w.range);
    if (!target) { p.chargeTimer = 0; return; }

    const ct = w.chargeTime || 0;
    if (ct > 0) {
      p.chargeTimer += dt;
      if (p.chargeTimer < ct) return;
      p.chargeTimer = 0;
    }

    p.cd[w.id] = w.cd;
    p.facing = Math.atan2(target.x - p.x, target.z - p.z);

    if (losBlocked(this.arena, p.x, p.z, target.x, target.z)) return;

    let dmg = this._rollDamage(w);
    if (inRiver(this.arena, p.x, p.z)) dmg = Math.max(1, Math.round(dmg * RIVER_ATK));
    this._applyDamage(target, dmg, p.id, w.id);
  }

  _throwGrenade(p, w) {
    if (p.cd.frag > 0) return;
    const inp = p.input;
    let tx = inp.aimX, tz = inp.aimZ;
    const dist = Math.hypot(tx - p.x, tz - p.z);
    if (dist > w.range) {
      const s = w.range / (dist || 1);
      tx = p.x + (tx - p.x) * s;
      tz = p.z + (tz - p.z) * s;
    }
    tx = clamp(tx, -MAP_LIMIT, MAP_LIMIT);
    tz = clamp(tz, -MAP_LIMIT, MAP_LIMIT);
    p.cd.frag = w.cd;
    let dmg = this._rollDamage(w);
    if (inRiver(this.arena, p.x, p.z)) dmg = Math.max(1, Math.round(dmg * RIVER_ATK));
    const flight = Math.max(0.5, Math.hypot(tx - p.x, tz - p.z) / 22);
    this.grenades.push({
      fromId: p.id, tx, tz, dmg, flight, fuse: w.fuseTime, blast: w.blastRadius,
      elapsed: 0, phase: "flying",
    });
    this.events.push({ type: "grenade", fromId: p.id, tx, tz, phase: "throw" });
  }

  _grenades(dt) {
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
      g.elapsed += dt;
      if (g.phase === "flying") {
        if (g.elapsed >= g.flight) { g.phase = "fuse"; g.elapsed = 0; }
        continue;
      }
      if (g.elapsed < g.fuse) continue;
      this.events.push({ type: "grenade", fromId: g.fromId, tx: g.tx, tz: g.tz, phase: "explode" });
      for (const f of this.players.values()) {
        if (f.dead) continue;
        const d = Math.hypot(f.x - g.tx, f.z - g.tz);
        if (d <= g.blast) {
          const splash = Math.max(1, Math.round(g.dmg * (1 - d / g.blast)));
          this._applyDamage(f, splash, g.fromId, "frag");
        }
      }
      this.grenades.splice(i, 1);
    }
  }

  _zone(dt) {
    const zone = zoneStateAt(this.elapsed, this.durationSec);
    if (!zone.active) return;
    this.zoneAcc += dt;
    if (this.zoneAcc < ZONE_TICK_SEC) return;
    this.zoneAcc -= ZONE_TICK_SEC;
    for (const p of this.players.values()) {
      if (p.dead) continue;
      const d = Math.hypot(p.x, p.z);
      if (d > zone.radius) {
        this._applyDamage(p, ZONE_TICK_DAMAGE, null, "zone");
        this.events.push({ type: "zone", id: p.id, dmg: ZONE_TICK_DAMAGE, hp: p.hp, radius: zone.radius });
      }
    }
  }

  _disconnects() {
    for (const p of this.players.values()) {
      if (p.dead || p.connected || p.disconnectedAt == null) continue;
      if (this.elapsed - p.disconnectedAt >= DISCONNECT_GRACE_SEC) {
        p.dead = true;
        p.hp = 0;
        this.events.push({ type: "elim", id: p.id, by: null, weapon: "disconnect" });
      }
    }
  }

  _alive() {
    return [...this.players.values()].filter((p) => !p.dead);
  }

  _checkEnd() {
    if (this.ended || this.players.size === 0) return;
    const alive = this._alive();
    const timedOut = this.elapsed >= this.durationSec;
    if (alive.length <= 1 || timedOut) {
      let winner = alive[0] || null;
      if (timedOut && alive.length !== 1) {
        const field = [...this.players.values()].map((p) => ({
          id: p.id,
          hp: p.dead ? -1 : p.hp,
          dmg: p.damageDealt,
        }));
        field.sort((a, b) => b.hp - a.hp || b.dmg - a.dmg || (a.id < b.id ? -1 : 1));
        winner = this.players.get(field[0].id);
      }
      this.ended = true;
      this.winnerId = winner && !winner.dead ? winner.id : (winner ? winner.id : null);
      if (alive.length === 1) this.winnerId = alive[0].id;
      this.endReason = timedOut && alive.length !== 1 ? "timeout" : (alive.length <= 1 ? "last_standing" : "timeout");
      if (alive.length === 0) {
        const field = [...this.players.values()];
        field.sort((a, b) => b.hp - a.hp || b.damageDealt - a.damageDealt || (a.id < b.id ? -1 : 1));
        this.winnerId = field[0]?.id || null;
      }
      this.events.push({
        type: "match_end",
        winnerId: this.winnerId,
        reason: this.endReason,
        t: this.elapsed,
      });
    }
  }

  resultSummary() {
    const hp = [...this.players.values()].map((p) => ({
      user_id: p.id, hp: p.dead ? 0 : Math.max(0, Math.round(p.hp)),
      dc: !p.connected, dmg: p.damageDealt,
    }));
    return {
      source: "authoritative",
      reason: this.endReason,
      secs: +this.elapsed.toFixed(2),
      winner_id: this.winnerId,
      hp,
    };
  }
}

export { WEAPONS, TICK_DT };
