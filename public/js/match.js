// Whisker Wars match controller: runs/receives the simulation, handles input, feeds renderer + HUD.
import { Game, radiusOf, SFX, ZONES, PF, maskSnap, bfxHas } from '../shared/game.js';
import { AI } from '../shared/ai.js';
import { TICK, SNAP_EVERY, BTYPES, BUILDINGS, HEROES, heroById, findSpell, skillAt, PURR, BASE_SPEED, WORLD_W, WORLD_H, strayRegrowRate } from '../shared/data.js';
import { Renderer, spellTargetOk } from './render.js';
import { Hud } from './hud.js';
import { audio } from './audio.js';
import { isPhone, isPortrait, vibrate } from './device.js';

const LEFT_BIT = 1 << SFX.indexOf('left');
const PCTS = [0.25, 0.5, 0.75, 1];

// A tiny worker-based metronome keeps the simulation running even when the tab is in the background.
let metronomeUrl = null;
function makeMetronome(ms, fn) {
  try {
    if (!metronomeUrl) metronomeUrl = URL.createObjectURL(new Blob([`let i=null;onmessage=e=>{clearInterval(i);if(e.data>0)i=setInterval(()=>postMessage(0),e.data)}`], { type: 'text/javascript' }));
    const w = new Worker(metronomeUrl);
    w.onmessage = fn;
    w.postMessage(ms);
    return { stop: () => { w.postMessage(0); w.terminate(); } };
  } catch {
    const i = setInterval(fn, ms);
    return { stop: () => clearInterval(i) };
  }
}

class Interp {
  constructor(delay) { this.buf = []; this.delay = delay; this.clock = null; }
  push(s) {
    s._b = new Map(s.b.map(a => [a[0], a]));
    s._s = new Map(s.s.map(a => [a[0], a]));
    this.buf.push(s);
    if (this.buf.length > 60) this.buf.shift();
    if (this.clock == null) this.clock = s.t - this.delay;
  }
  get latest() { return this.buf[this.buf.length - 1]; }
  advance(dt) {
    if (!this.buf.length) return;
    const latest = this.latest.t;
    this.clock += dt;
    const target = latest - this.delay;
    const err = target - this.clock;
    if (Math.abs(err) > 0.6) this.clock = target;
    else this.clock += err * Math.min(1, dt * 1.5);
    if (this.clock > latest) this.clock = latest;
  }
  frame() {
    const B = this.buf;
    if (!B.length) return null;
    let a = B[0], b = B[0];
    for (let k = 0; k < B.length; k++) {
      if (B[k].t <= this.clock) a = B[k];
      if (B[k].t >= this.clock) { b = B[k]; break; }
      b = B[k];
    }
    const span = b.t - a.t;
    const u = span > 0 ? Math.max(0, Math.min(1, (this.clock - a.t) / span)) : 1;
    return { a, b, u };
  }
}

export class Match {
  /**
   * opts: { mode:'practice'|'campaign'|'online'|'attract', role:'local'|'host'|'guest', me, cfg?, info?,
   *         aiLevel?, send?(msg), onEnd?(result), level? }
   */
  constructor(canvas, hudRoot, opts) {
    this.canvas = canvas;
    this.opts = opts;
    this.mode = opts.mode;
    this.role = opts.role;
    this.me = opts.me ?? 0;
    this.attract = opts.mode === 'attract';
    this.renderer = new Renderer(canvas);
    this.renderer.fxLevel = opts.fxLevel || 'high';
    this.phone = !this.attract && isPhone();
    this.renderer.phone = this.phone;
    this.interp = new Interp(opts.role === 'guest' ? 0.16 : 0.05);
    this.ui = { sources: [], point: null, hover: null, target: null, selected: null, targeting: null, targetingSlot: -1, prediction: null, allMode: false };
    this.pct = 0.5;
    this.over = false;
    this.ended = false;
    this.lastTap = { id: -1, t: 0 };
    this.remoteEvents = [];

    if (this.role !== 'guest') {
      this.game = new Game(opts.cfg);
      // (FlashGames runs: setup tweaks the fresh battle, aiRng seeds each computer cat's dice)
      if (opts.setup) opts.setup(this.game);
      this.info = this.game.staticInfo();
      this.ais = [];
      this.game.players.forEach((p, i) => { if (p.ai) this.ais.push(new AI(this.game, i, p.ai, opts.aiRng ? opts.aiRng(i) : undefined)); });
      this.full = this.game.snapshot();
      this.interp.push(this.viewOf(this.full));
    } else {
      this.info = opts.info;
      if (opts.firstSnap) this.interp.push(opts.firstSnap);
    }
    // Player 2 sees the (point-symmetric) map turned around, so everyone's base starts on the left
    // (or at the bottom when a portrait screen shows the field standing up).
    // 2 players: player 2 sees the field turned around. 3-5 players: the view is mirrored so your own base
    // sits on the left (landscape) / bottom, wherever your seat is.
    const home = (this.info.buildings || []).find(b => b.o === this.me);
    if ((this.info.players || []).length > 2 && home) {
      this.flipX = home.x > WORLD_W / 2 + 1;
      this.flipY = home.y < WORLD_H / 2 - 1;
    } else this.flipX = this.flipY = this.me === 1;
    this.rotate = isPortrait();
    if (!this.attract) {
      this.hud = new Hud(hudRoot, this);
      this.hud.setup(this.info, this.me);
    }
    this.applyPadding();
    this.renderer.setMatch(this.info, this.me, this.makeView());
    if (!this.attract) this.bindInput();
    this.onResize = () => {
      const rot = isPortrait();
      if (rot !== this.rotate) {
        // the phone was turned: rebuild the view and drop half-finished gestures
        this.rotate = rot;
        this.cancelAll && this.cancelAll();
        this.applyPadding();
        this.renderer.setView(this.makeView());
      } else this.applyPadding();
    };
    window.addEventListener('resize', this.onResize);
    window.addEventListener('orientationchange', this.onResize);
  }

  // ---------- view ----------
  /** world <-> view mapping for this player and screen shape */
  makeView() {
    const W = WORLD_W, H = WORLD_H, fx = this.flipX, fy = this.flipY, rotate = this.rotate;
    const fwd = (x, y) => {
      if (fx) x = W - x;
      if (fy) y = H - y;
      return rotate ? { x: y, y: W - x } : { x, y };
    };
    const inv = (x, y) => {
      let wx = x, wy = y;
      if (rotate) { wx = W - y; wy = x; }
      if (fx) wx = W - wx;
      if (fy) wy = H - wy;
      return { x: wx, y: wy };
    };
    this.fwd = fwd; this.inv = inv;
    // every screen zooms onto the buildings so the battle fills as much of it as possible
    return { w: rotate ? H : W, h: rotate ? W : H, fwd, fit: !this.attract };
  }
  applyPadding() {
    if (this.attract) { this.renderer.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); return; }
    if (this.phone && this.hud) {
      this.hud.layoutPhone(this.rotate);
      const pad = this.hud.phonePadding();
      // the tutorial's coach card sits under the top bar: keep the battlefield clear of it
      if (this.tutorial) pad.top += this.tutorial.space();
      this.renderer.setPadding(pad);
      return;
    }
    // desktop: the field may slide under the HUD bars wherever that hides no building
    const panels = this.hud ? this.hud.desktopPanels() : [];
    const card = this.tutorial && this.tutorial.rect();
    if (card) panels.push(card);
    this.renderer.avoid = panels.length ? panels : null;
    const pad = this.hud ? this.hud.desktopPadding() : { top: 52, bottom: 76, left: 6, right: 6 };
    if (this.tutorial) pad.top += this.tutorial.space();
    this.renderer.setPadding(pad);
  }

  // ---------- lifecycle ----------
  start(countdown = 3) {
    this.running = true;
    let last = performance.now();
    const frame = now => {
      if (!this.running) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      this.raf = requestAnimationFrame(frame);
      try { this.frame(dt); }
      catch (e) { if (!this._errLogged) { this._errLogged = true; console.error('frame error', e); } }
    };
    this.raf = requestAnimationFrame(frame);
    const go = () => {
      if (!this.running) return;
      if (this.role !== 'guest') this.startSim();
      if (!this.attract) audio.music('battle');
      if (this.phone && this.hud) { this.hud.coach(); setTimeout(() => this.hud && this.running && this.hud.fsTip(), 1500); }
    };
    if (countdown > 0 && !this.attract) {
      this.hud.countdown(countdown, go);
    } else go();
  }
  startSim() {
    let last = performance.now(), acc = 0;
    this.metro = makeMetronome(25, () => {
      const now = performance.now();
      if (this.paused || this.hold || this.hostAway) { last = now; return; }
      // (simSpeed: a FlashGames modifier runs the whole battle faster)
      acc += Math.min(1.5, (now - last) / 1000) * (this.opts.simSpeed || 1);
      last = now;
      let steps = 0;
      while (acc >= TICK && steps < 30) {
        acc -= TICK; steps++;
        this.simStep();
        if (this.game.over) break;
      }
    });
  }
  simStep() {
    const g = this.game;
    if (!g.over) {
      for (const ai of this.ais) ai.update(TICK);
      g.step(TICK);
    } else if (this.finalSent) return;
    // (a match can also end between ticks, e.g. a surrender command)
    this.publish(g.snapshot(), g.over);
    if (g.over) {
      this.finalSent = true;
      if (this.metro) { this.metro.stop(); this.metro = null; }
    }
  }
  /** What this player may see: other players' building counts are hidden (unless a Spy Eye / Food Poisoning of theirs shows them). */
  viewOf(snap) {
    const v = this.role !== 'guest' && this.me >= 0 ? maskSnap(snap, this.me) : snap;
    // (a FlashGames modifier can hide more, e.g. fog over strays and far-off rival squads)
    return this.opts.viewFilter ? this.opts.viewFilter(v, this) : v;
  }
  publish(snap, force) {
    this.full = snap;
    this.interp.push(this.viewOf(snap));
    if (this.role === 'host' && this.opts.send) {
      if (snap.e.length) this.remoteEvents.push(...snap.e);
      if (this.game.tickNo % SNAP_EVERY === 0 || force) {
        const out = { t: snap.t, b: snap.b, s: snap.s, p: snap.p, e: this.remoteEvents };
        if (snap.over) out.over = snap.over;
        // each guest gets their own copy, with the counts they may not see taken out
        if (this.opts.sendSnap) this.opts.sendSnap(out); else this.opts.send({ type: 'snap', s: out });
        this.remoteEvents = [];
      }
    }
  }
  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    if (this.metro) { this.metro.stop(); this.metro = null; }
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('orientationchange', this.onResize);
    this.unbindInput && this.unbindInput();
    if (this.hud) this.hud.destroy();
  }

  // (a FlashGames run never pauses: its clock keeps going anyway)
  get canPause() { return this.role === 'local' && !this.opts.flash; }
  setPaused(v) { if (this.canPause) this.paused = !!v; }
  netPause(v) { this.paused = !!v; }
  /** host: my app was covered, so the battle (which runs here) waits for everyone until I'm back */
  setHostAway(v) { this.hostAway = !!v; }
  currentSnap(seat) { const s = seat != null && this.full ? maskSnap(this.full, seat) : this.interp.latest; return { t: s.t, b: s.b, s: s.s, p: s.p, e: [] }; }

  // network entry points
  remoteCommand(c, from = 1) { if (this.game && !this.game.over) this.game.command(from, c); }
  pushRemoteSnap(s) { this.interp.push(s); }
  forceEnd(winner, why) {
    if (this.game) { if (!this.game.over) { this.game.finish(winner, why); this.simStep(); } }
    else if (!this.over) { const last = this.interp.latest; this.handleOver({ w: winner, why, stats: null, time: last ? Math.round(last.t) : 0 }); }
  }

  sendCmd(c) {
    if (this.over || this.locked) return;
    if (this.role === 'guest') this.opts.send && this.opts.send({ type: 'cmd', c });
    else this.game.command(this.me, c);
  }

  // ---------- per-frame ----------
  frame(dt) {
    this.interp.advance(dt);
    const f = this.interp.frame();
    if (!f) { this.renderer.draw(null, null, dt); return; }
    const V = this.buildView(f.a, f.b, f.u);
    this.view = V;
    // process events for snapshots we've now reached
    for (const s of this.interp.buf) {
      if (s._done || s.t > this.interp.clock + 1e-6) continue;
      s._done = true;
      for (const e of s.e) this.handleEvent(e, V);
      if (s.over) this.handleOver(s.over);
    }
    if (!this.attract) this.refreshUI(V);
    if (this.tutorial) this.tutorial.update(V, dt);
    this.renderer.draw(V, this.attract ? null : this.ui, dt);
    if (this.hud) this.hud.update(V, dt);
    if (this.attract && this.game && this.game.over && !this.restarting) {
      this.restarting = true;
      setTimeout(() => this.opts.onEnd && this.opts.onEnd({ attract: true }), 2500);
    }
  }

  buildView(a, b, u) {
    const pos = this.renderer.bpos;
    // phones draw buildings a little larger than their footprint so they are easy to see and tap
    const art = this.renderer.artScale || 1;
    const buildings = [], byId = new Map();
    for (const arr of b.b) {
      const [id, owner, ti, level, count, fx, cap, tlv, full, fx2] = arr;
      const p = pos.get(id);
      const prev = a._b.get(id);
      const c = prev && prev[1] === owner && count >= 0 && prev[4] >= 0 ? prev[4] + (count - prev[4]) * u : count;
      const type = BTYPES[ti];
      const o = { id, x: p.x, y: p.y, owner, type, level, count: c, fx, fx2: fx2 || 0, cap, tlv: tlv || 0, full: full || 0, radius: radiusOf(type, level) * art };
      buildings.push(o); byId.set(id, o);
    }
    const squads = [], squadById = new Map();
    for (const arr of b.s) {
      const [id, owner, count, x, y, fx0, to] = arr;
      const prev = a._s.get(id);
      const wx = prev ? prev[3] + (x - prev[3]) * u : x, wy = prev ? prev[4] + (y - prev[4]) * u : y;
      const v = this.fwd(wx, wy);
      const sx = v.x, sy = v.y;
      let fx = fx0;
      if (this.rotate) {
        // face the way the squad walks on screen
        const tp = pos.get(to);
        if (tp && Math.abs(tp.x - sx) > 2) fx = tp.x < sx ? (fx | LEFT_BIT) : (fx & ~LEFT_BIT);
      } else if (this.flipX) fx ^= LEFT_BIT;
      const o = { id, owner, count, x: sx, y: sy, fx, to };
      squads.push(o); squadById.set(id, o);
    }
    const players = b.p.map(arr => ({
      catnip: arr[0], purr: arr[1], cds: [arr[2], arr[3], arr[4], arr[11] || 0], buffs: arr[5], alive: arr[6], army: arr[7], stars: arr[8], gcd: arr[9], scoutCd: arr[10] || 0,
      scouting: !!(arr[5] & PF.scouting), silenced: !!(arr[5] & PF.silenced), purrLock: !!(arr[5] & PF.purrLock),
      golden: !!(arr[5] & PF.golden), glacier: !!(arr[5] & PF.glacier), blood: !!(arr[5] & PF.blood),
      stolen: arr[12] || '', stolenLv: arr[13] || 0, hypno: arr[14] ?? -1,
    }));
    // lasting skill areas, turned like everything else (lanes and walls keep their direction on screen)
    const zones = (b.z || []).map(([k, x, y, r, o, left, deg, w]) => {
      const v = this.fwd(x, y);
      const z = { k: ZONES[k], x: v.x, y: v.y, r, o, left, w: w || 0 };
      if (deg || ZONES[k] === 'barrier' || ZONES[k] === 'wind' || ZONES[k] === 'wave') {
        const a = (deg || 0) * Math.PI / 180, q = this.fwd(x + Math.cos(a) * 100, y + Math.sin(a) * 100);
        z.ux = (q.x - v.x) / 100; z.uy = (q.y - v.y) / 100;
      }
      return z;
    });
    return { t: a.t + (b.t - a.t) * u, buildings, byId, squads, squadById, players, zones, timeLimit: this.info.timeLimit };
  }

  handleEvent(e, V) {
    if (e.x != null && e.y != null && (this.flipX || this.flipY || this.rotate)) { const p = this.fwd(e.x, e.y); e = { ...e, x: p.x, y: p.y }; }
    this.renderer.event(e, V);
    if (this.hud) this.hud.onEvent(e, V);
    if (this.tutorial) this.tutorial.onEvent(e, V);
    if (this.attract) return;
    const me = this.me;
    switch (e.k) {
      case 'send': if (e.o === me) audio.play('send', { vol: 0.6 }); break;
      case 'arrive': audio.play(e.f ? 'pop' : 'hit', { vol: e.f ? 0.35 : 0.6 }); break;
      case 'cap':
        audio.play(e.o === me ? 'capture' : e.prev === me ? 'lost' : 'pop', { vol: e.o === me || e.prev === me ? 0.9 : 0.5 });
        if (e.o === me && Math.random() < 0.5) audio.play('meow', { vol: 0.5 });
        if (this.phone && (e.o === me || e.prev === me)) vibrate(e.o === me ? 18 : [12, 60, 12]);
        break;
      case 'fight': audio.play('fight', { vol: 0.55 }); break;
      case 'shot': audio.play('shot', { vol: 0.28 }); break;
      case 'up': audio.play('upgrade', { vol: e.o === me ? 0.8 : 0.4 }); break;
      case 'conv': audio.play('convert', { vol: e.o === me ? 0.8 : 0.4 }); break;
      case 'star': if (e.o === me) audio.play('star'); break;
      case 'emote': audio.play(e.id === 'hiss' ? 'hiss' : e.id === 'love' ? 'purr' : e.id === 'nap' ? 'snore' : 'meow', { vol: 0.7, pitch: e.o === me ? 1.1 : 0.95 }); break;
      case 'warp': if (e.o === me) audio.play('warp'); break;
      case 'out':
        if (e.o !== me || this.over || (this.info.players || []).length <= 2) break;
        if (this.role === 'local' && this.game && !this.game.over) {
          // practice: once you're out the battle is over for you (the leading computer cat takes the win)
          const g = this.game, score = q => g.armyOf(q.idx) + g.buildings.filter(b => b.owner === q.idx).length * 5;
          const alive = g.players.filter(p => p.alive).sort((a, b) => score(b) - score(a));
          g.finish(alive.length ? alive[0].idx : -1, 'out');
        } else if (this.hud) {
          audio.play('lost');
          this.hud.toast('😿 You are out! Watching the rest of the battle...', 'theirs', me);
        }
        break;
      case 'boom': audio.play('explosion'); break;
      case 'bounced': audio.play('shield'); break;
      case 'warpin': audio.play('warp', { vol: 0.6 }); break;
      case 'blocked': audio.play('shield'); break;
      case 'err': if (e.o === me) audio.play('error'); break;
      case 'spell': {
        const s = {
          stone: 'shield', boots: 'buff', star: 'star', sneak: 'hiss', popup: 'upgrade', boom: 'cannon', ranks: 'buff', bomb: 'explosion',
          shackle: 'curse', even: 'coinflip', fury: 'buff', fire: 'explosion', beam: 'warp', cloak: 'smoke', uturn: 'ufo', pods: 'warp',
          spy: 'magic', fog: 'smoke', hypno: 'magic', fence: 'zap', intel: 'magic', rewind: 'warp', shortcut: 'warp', chain: 'zap',
          build: 'upgrade', transfer: 'warp', mean: 'coinflip', gold: 'star', snatch: 'magic', cycle: 'heal', slug: 'magic', moths: 'buff',
          arms: 'buff', shrink: 'curse', cannon: 'cannon', fort: 'upgrade', stash: 'smoke', barrier: 'zap', heads: 'buff', clone: 'magic',
          ufo: 'ufo', pulse: 'buff', aura: 'shield', grav: 'ufo', chill: 'freeze', wave: 'freeze', glacier: 'freeze', hail: 'freeze',
          qsand: 'curse', unity: 'warp', wind: 'buff', worm: 'vacuum', totem: 'buff', stones: 'buff', rain: 'magic', sand: 'vacuum',
          haunt: 'magic', possess: 'curse', redirect: 'warp', ghosts: 'magic', seal: 'curse', mines: 'cannon', thief: 'coin', reap: 'heal',
          bones: 'buff', steal: 'coinflip', blood: 'magic', cauldron: 'smoke',
          kboom: 'heal', hush: 'snore', paper: 'magic', charm: 'meow', freeze: 'freeze', fly: 'buff', frost: 'freeze', tornado: 'vacuum',
          vortex: 'buff', pfreeze: 'freeze', chicken: 'magic', magnet: 'ufo', crumble: 'explosion', revive: 'heal', home: 'warp', panic: 'hiss',
          soul: 'magic', invuln: 'shield', slowmo: 'magic', plague: 'curse', defect: 'meow', bounce: 'shield', swap: 'coinflip', echo: 'curse',
        }[e.fx] || 'spell';
        audio.play('spell', { vol: 0.5 });
        audio.play(s, { vol: 0.85 });
        break;
      }
    }
  }

  handleOver(over) {
    if (this.over) return;
    this.over = true;
    this.ui.sources = []; this.ui.targeting = null; this.ui.selected = null;
    if (this.attract) return;
    const win = over.w === this.me, draw = over.w < 0;
    audio.music(null);
    audio.play(win ? 'victory' : draw ? 'coin' : 'defeat');
    this.hud.banner(win ? 'VICTORY!' : draw ? 'DRAW!' : 'DEFEAT', win ? 'win' : draw ? 'draw' : 'lose', over.why);
    const result = () => ({ win, draw, winner: over.w, why: over.why, stats: over.stats, time: over.time ?? Math.round(this.view ? this.view.t : 0), me: this.me, info: this.info });
    // (FlashGames counts a won level the moment it is won, then moves on sooner)
    if (this.opts.onOver) this.opts.onOver(result());
    setTimeout(() => {
      if (this.ended) return;
      this.ended = true;
      this.opts.onEnd && this.opts.onEnd(result());
    }, this.opts.endDelay ?? 2600);
  }

  // ---------- helpers for UI ----------
  myHero() { return heroById(this.info.players[this.me].hero) || HEROES[0]; }
  /** one of my skills this battle, with its numbers at my level (Mockingbird shows the copied skill once it has one) */
  mySkill(slot) {
    const me = this.view && this.view.players[this.me];
    const base = this.mySlotSpell(slot);
    if (me && me.stolen && base && base.id === 'steal') {
      const st = findSpell(me.stolen);
      if (st) return { ...skillAt(st, me.stolenLv || 1), stolen: true };
    }
    return base;
  }
  /** the skill in one of my slots (Riddle's are rolled at the start of the battle) */
  mySlotSpell(slot) {
    const pl = this.info.players[this.me] || {};
    const id = pl.slots && pl.slots[slot];
    const sp = (id && findSpell(id)) || this.myHero().spells[slot];
    if (!sp) return null;
    const lv = (pl.lvs && pl.lvs[slot]) || (pl.skills || {})[sp.id] || 1;
    return skillAt(sp, lv);
  }
  /** a building I can send cats from: mine, or one I have just hypnotized */
  canSendFrom(b, V = this.view) { return !!b && (b.owner === this.me || (!!V && !!V.players[this.me] && V.players[this.me].hypno === b.id)); }
  estAttack(V) {
    let forge = 0;
    for (const b of V.buildings) if (b.owner === this.me && b.type === 'forge' && !bfxHas(b, 'frozen') && !b.tlv) forge += BUILDINGS.forge.atkBonus[b.level - 1];
    const P = V.players[this.me];
    return (1 + Math.min(0.6, forge)) * (1 + (P ? P.stars * PURR.atk : 0)) * (this.seatRule(this.me).atk || 1);
  }
  estSpeed(V) {
    const P = V.players[this.me];
    let v = BASE_SPEED * (1 + (P ? P.stars * PURR.spd : 0));
    if (this.info.rules && this.info.rules.zoomies) v *= 1.5;
    if (this.info.rules && this.info.rules.speed) v *= this.info.rules.speed;
    return v;
  }
  /** a building's defense as far as I can tell (its owner's Purr Power stars are public) */
  estDefense(b, V) {
    let d = BUILDINGS[b.tlv ? 'tower' : b.type].defense;
    if (b.owner >= 0 && V) { const P = V.players[b.owner]; if (P) d *= 1 + P.stars * PURR.def; }
    if (bfxHas(b, 'paper')) d *= 0.25;
    return d * (this.seatRule(b.owner).def || 1);
  }
  /** a FlashGames modifier on one seat ({} in every normal battle) */
  seatRule(i) { const s = this.info.rules && this.info.rules.seat; return (i >= 0 && s && s[i]) || {}; }
  refreshUI(V) {
    const ui = this.ui;
    ui.prediction = null;
    if (ui.sources.length && ui.target != null) {
      const tb = V.byId.get(ui.target);
      if (tb) {
        let n = 0, walk = 0;
        const nav = this.renderer.nav;
        for (const id of ui.sources) {
          if (id === tb.id) continue;
          const b = V.byId.get(id);
          if (b) { n += Math.floor(b.count * this.pct); if (nav) walk = Math.max(walk, nav.len(id, tb.id)); }
        }
        if (tb.owner === this.me) ui.prediction = { text: `+${n} 🐾`, neutral: true };
        else if (tb.count < 0) ui.prediction = { text: `${n} ⚔ ?`, neutral: true };   // enemy cats hidden
        else {
          // an enemy building keeps making kittens while your cats walk the long way round
          let defenders = tb.count;
          if (tb.owner >= 0) {
            const prod = BUILDINGS[tb.type].prod[tb.level - 1] || 0;
            if (prod > 0 && tb.count < tb.cap) defenders = Math.min(tb.cap, tb.count + prod * walk / this.estSpeed(V));
          } else if (tb.full > tb.count) {
            // a stray you already hurt grows back while you walk
            defenders = Math.min(tb.full, tb.count + strayRegrowRate(tb.full) * walk / this.estSpeed(V));
          }
          const need = defenders * this.estDefense(tb, V) / this.estAttack(V);
          const good = n > need + 0.3;
          ui.prediction = { text: `${n} ⚔ ${Math.ceil(need)}${good ? ' ✔' : ''}`, good };
        }
      }
    }
    // drop sources we no longer own
    if (ui.sources.length) ui.sources = ui.sources.filter(id => this.canSendFrom(V.byId.get(id), V));
    if (ui.allMode && !ui.sources.length) this.setAll(false);
    if (ui.selected != null) { const b = V.byId.get(ui.selected); if (!b || b.owner !== this.me) { ui.selected = null; this.hud.closeBMenu(); } else this.hud.positionBMenu(b); }
  }

  pick(wx, wy, slack = 14) {
    const V = this.view;
    if (!V) return null;
    // fingers are big: on phones a touch within ~38px of a building counts, nearest one wins
    const s = this.renderer.view.scale;
    const touchR = this.phone ? 38 / s : 0;
    const extra = this.phone ? Math.max(slack, 12 / s) : slack;
    let best = null, bd = Infinity;
    for (const b of V.buildings) {
      const dx = wx - b.x, dy = (wy - (b.y - b.radius * 0.45)) * 0.85;
      const d = Math.hypot(dx, dy);
      if (d < Math.max(b.radius + extra, touchR) && d < bd) { bd = d; best = b; }
    }
    return best;
  }

  /** "ALL" button: every building you own becomes a source; the next tap picks the target. */
  toggleAll() {
    if (this.over || !this.view) return;
    if (this.ui.allMode) { this.setAll(false); return; }
    this.closeMenu(); this.cancelTargeting();
    const mine = this.view.buildings.filter(b => b.owner === this.me && b.count >= 1).map(b => b.id);
    if (!mine.length) { audio.play('error'); return; }
    this.ui.allMode = true; this.ui.sources = mine; this.ui.point = null; this.ui.target = null;
    this.hud && this.hud.setAll(true);
    audio.play('click'); vibrate(8);
  }
  setAll(on) {
    this.ui.allMode = !!on;
    if (!on) { this.ui.sources = []; this.ui.target = null; }
    this.hud && this.hud.setAll(!!on);
  }

  // ---------- commands from HUD ----------
  setPct(p) { this.pct = p; this.hud && this.hud.setPct(p); audio.play('click', { vol: 0.5 }); }
  selectSpell(slot) {
    if (this.over || !this.view) return;
    const sp = this.mySkill(slot);
    if (!sp) return;
    const P = this.view.players[this.me];
    if (this.ui.targetingSlot === slot) { this.cancelTargeting(); return; }
    if (P && P.silenced) { audio.play('error'); this.hud.flashSpell(slot, '🤫 Hush! No skills right now'); return; }
    if (!P || (P.cds[slot] > 0 && !sp.stolen) || P.gcd > 0) { audio.play('error'); this.hud.flashSpell(slot, 'Recharging...'); return; }
    if (P.catnip < sp.cost) { audio.play('error'); this.hud.flashSpell(slot, 'Need more catnip!'); return; }
    this.closeMenu();
    if (sp.target === 'global') { this.sendCmd({ k: 'spell', slot }); this.hud.pulseTip(slot); return; }
    this.ui.targeting = sp; this.ui.targetingSlot = slot;
    this.canvas.style.cursor = 'crosshair';
    this.hud.setTargeting(slot);
    audio.play('click');
  }
  cancelTargeting() {
    this.ui.targeting = null; this.ui.targetingSlot = -1;
    this.canvas.style.cursor = '';
    this.hud && this.hud.setTargeting(-1);
  }
  castAt(wx, wy) {
    const sp = this.ui.targeting, slot = this.ui.targetingSlot;
    if (!sp) return;
    if (sp.target === 'area') {
      const w = this.inv(wx, wy);
      this.sendCmd({ k: 'spell', slot, x: Math.round(w.x), y: Math.round(w.y) }); this.cancelTargeting(); vibrate(15); return;
    }
    const b = this.pick(wx, wy, 24);
    if (b && spellTargetOk(sp, b, this.me)) { this.sendCmd({ k: 'spell', slot, b: b.id }); this.cancelTargeting(); }
    else { audio.play('error'); this.hud.toast('Pick a highlighted building', 'warn'); }
  }
  upgrade(id) { this.sendCmd({ k: 'up', b: id }); }
  convert(id, to) { this.sendCmd({ k: 'conv', b: id, to }); this.closeMenu(); }
  emote(id) { this.sendCmd({ k: 'emote', id }); }
  surrender() { this.sendCmd({ k: 'surrender' }); }
  openMenu(b) { this.ui.selected = b.id; this.hud.openBMenu(b, this.view); audio.play('click', { vol: 0.6 }); }
  closeMenu() { if (this.ui.selected != null) { this.ui.selected = null; this.hud.closeBMenu(); } }

  // ---------- input ----------
  bindInput() {
    const c = this.canvas;
    const W = ev => { const r = c.getBoundingClientRect(); return this.renderer.toWorld(ev.clientX - r.left, ev.clientY - r.top); };
    let drag = null;
    const down = ev => {
      if (this.over) return;
      if (ev.button === 2) { this.cancelAll(); return; }
      audio.init();
      const p = W(ev);
      this.ui.point = p;
      if (this.ui.targeting) { this.castAt(p.x, p.y); return; }
      const b = this.pick(p.x, p.y);
      if (this.ui.allMode) {
        const from = b ? this.ui.sources.filter(id => id !== b.id) : [];
        if (b && from.length) {
          this.sendCmd({ k: 'send', from, to: b.id, pct: this.pct });
          audio.play('mew', { vol: 0.55, pitch: 1.1 }); vibrate(14);
        }
        this.setAll(false);
        return;
      }
      if (this.ui.selected != null && b && b.id !== this.ui.selected) {
        this.sendCmd({ k: 'send', from: [this.ui.selected], to: b.id, pct: this.pct });
        audio.play('mew', { vol: 0.5 }); vibrate(10);
        this.closeMenu();
        return;
      }
      if (this.canSendFrom(b)) {
        drag = { sources: [b.id], sx: ev.clientX, sy: ev.clientY, t0: performance.now(), moved: false, pid: ev.pointerId, foreign: b.owner !== this.me };
        this.ui.sources = [b.id];
        if (this.phone) vibrate(6);
        try { c.setPointerCapture(ev.pointerId); } catch { }
        // press and hold one of your own buildings: what it does and what it makes, until you let go
        if (b.owner === this.me) {
          const d = drag;
          d.holdTimer = setTimeout(() => {
            if (drag !== d || d.moved || this.over) return;
            d.held = true;
            this.closeMenu();
            this.ui.sources = []; this.ui.target = null;
            this.hud.showHoldTip({ kind: 'b', id: b.id });
            vibrate(12);
          }, 380);
        }
      } else {
        this.closeMenu();
        if (b) { this.ui.hover = b.id; }
      }
    };
    const move = ev => {
      const p = W(ev);
      this.ui.point = p;
      const b = this.pick(p.x, p.y);
      this.ui.hover = b ? b.id : null;
      if (!drag) { this.ui.target = this.ui.allMode && b ? b.id : null; return; }
      if (!drag.moved && Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) > (drag.held ? 18 : 9)) {
        drag.moved = true; clearTimeout(drag.holdTimer); this.closeMenu();
        // dragging away from a held building puts the info away and sends cats as usual
        if (drag.held) { drag.held = false; this.hud.hideHoldTip(); }
      }
      if (!drag.moved) return;
      if (b && b.owner === this.me && !drag.sources.includes(b.id)) {
        drag.sources.push(b.id);
        audio.play('hover', { pitch: 1 + drag.sources.length * 0.08 });
        if (this.phone) vibrate(5);
      }
      this.ui.sources = drag.sources;
      this.ui.target = b && !(drag.sources.length === 1 && drag.sources[0] === b.id) ? b.id : null;
    };
    const up = ev => {
      if (!drag) return;
      const d = drag; drag = null;
      clearTimeout(d.holdTimer);
      try { c.releasePointerCapture(d.pid); } catch { }
      // letting go of a held building just puts its info away
      if (d.held) { this.hud.hideHoldTip(); this.ui.sources = []; this.ui.target = null; return; }
      const p = W(ev);
      const b = this.pick(p.x, p.y);
      if (!d.moved && performance.now() - d.t0 < 450) {
        const id = d.sources[0];
        const now = performance.now();
        // a hypnotized building has no menu: drag from it to give its cats their order
        if (d.foreign) { this.hud.toast('🌀 Drag from the spellbound building to where its cats should go', 'mine'); this.ui.sources = []; this.ui.target = null; return; }
        if (this.lastTap.id === id && now - this.lastTap.t < 330) { this.upgrade(id); this.lastTap.id = -1; this.closeMenu(); }
        else {
          this.lastTap = { id, t: now };
          const vb = this.view.byId.get(id);
          if (this.ui.selected === id) this.closeMenu(); else if (vb) this.openMenu(vb);
        }
      } else if (b && d.moved) {
        const from = d.sources.filter(id => id !== b.id);
        if (from.length) {
          this.sendCmd({ k: 'send', from, to: b.id, pct: this.pct });
          audio.play('mew', { vol: 0.55, pitch: 1 + Math.random() * 0.2 }); vibrate(10);
        }
      }
      this.ui.sources = []; this.ui.target = null;
    };
    const ctx = ev => { ev.preventDefault(); if (drag) return; this.cancelAll(); };
    const wheel = ev => {
      if (this.over) return;
      ev.preventDefault();
      const i = PCTS.indexOf(this.pct);
      const n = Math.max(0, Math.min(PCTS.length - 1, i + (ev.deltaY > 0 ? -1 : 1)));
      if (n !== i) this.setPct(PCTS[n]);
    };
    const key = ev => {
      if (this.over || ev.target.tagName === 'INPUT') return;
      const k = ev.key.toLowerCase();
      const nSk = 4;
      if (k >= '1' && k <= '9' && +k <= nSk) this.selectSpell(+k - 1);
      else if (k === 'q') this.setPct(0.25); else if (k === 'w') this.setPct(0.5); else if (k === 'e') this.setPct(0.75); else if (k === 'r') this.setPct(1);
      else if (k === 'escape') this.cancelAll();
      else if (k === 'u' && this.ui.hover != null) { const b = this.view.byId.get(this.ui.hover); if (b && b.owner === this.me) this.upgrade(b.id); }
      else if (k === 't') this.hud.toggleEmotes();
      else if (k === 'm') this.hud.toggleMute();
    };
    c.addEventListener('pointerdown', down);
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('contextmenu', ctx);
    c.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', key);
    this.unbindInput = () => {
      c.removeEventListener('pointerdown', down); c.removeEventListener('pointermove', move); c.removeEventListener('pointerup', up);
      c.removeEventListener('pointercancel', up); c.removeEventListener('contextmenu', ctx); c.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', key);
      c.style.cursor = '';
    };
  }
  cancelAll() { this.cancelTargeting(); this.closeMenu(); this.setAll(false); this.ui.sources = []; this.ui.target = null; this.hud && this.hud.closeEmotes(); }
}
