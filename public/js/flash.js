// FlashGames mode: opened with ?flash=… (see flash-run.js and ../shared/flash.js), the game skips every menu and
// plays the campaign from level 1 with the day's modifiers, in a throwaway profile (profile.js never touches the
// real save in a run). Winning a level goes straight on to the next; losing plays it again (One Life: the run is
// over). The run's clock (15 or 5 minutes) belongs to FlashGames: FlashRun.ready() starts it, FlashRun.onEnd() freezes the battle.
import { CAMPAIGN, heroById, AI_LEVELS } from '../shared/data.js';
import { FLASH_MOD_BY_ID, flashBattle, fogSnap, newRun, runScore, runDetail, levelStars, levelPoints, finishBonus } from '../shared/flash.js';
import { Match } from './match.js';
import { audio } from './audio.js';
import { profile } from './profile.js';
import { applyDeviceClass, keepAwake } from './device.js';

const FR = window.FlashRun;
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Math.round(n).toLocaleString('en-US');
const mods = () => FR.mods.map(id => FLASH_MOD_BY_ID[id]).filter(Boolean);
// the FlashGames page may not let its iframe keep the screen awake (asking anyway logs a policy error)
const policy = document.permissionsPolicy || document.featurePolicy;
const canWake = !policy || !policy.allowsFeature || policy.allowsFeature('screen-wake-lock');
const awake = on => { if (canWake) { keepAwake.wanted = on; keepAwake(on); } };

let canvas, hudRoot, layer;
const st = newRun();
let match = null;      // the battle on screen
let counted = true;    // its captures are already in st.captures (it ended)
let levelT0 = 0;       // when the current level first started (ms), retries included
let ended = false;     // the run is over: time, One Life, or all 24 levels
let introTimer = 0;

/** run the game as a FlashGames run (main.js calls this instead of the menus) */
export function startFlash() {
  canvas = $('#game'); hudRoot = $('#hud');
  layer = document.createElement('div');
  layer.className = 'flash-layer';
  document.body.appendChild(layer);
  $('#screens').className = 'screens';
  document.addEventListener('pointerdown', () => audio.init(), { capture: true });
  const set = profile().settings;
  audio.setVolumes({ sfx: set.sfx, music: set.music });
  applyDeviceClass();
  window.addEventListener('resize', applyDeviceClass);
  window.__WW = { get match() { return match; }, flash: st };   // (for testing in the browser console)
  FR.onEnd(() => finish('time'));
  setInterval(report, 400);
  battle(true);
}

/** the score right now, and the line under it */
function live() { return !counted && match && match.game ? match.game.players[0].stats.captured : 0; }
function report() {
  if (ended) return;
  drawChip();
  // (scores count from FlashGames' go; standalone, that is a second after the level card)
  if (!FR.running()) return;
  const n = live();
  FR.score(runScore(st, n), runDetail(st, n));
}

function battle(first) {
  if (ended) return;
  const b = flashBattle(FR, st.level, st.attempts);
  const l = b.level;
  if (match) { match.stop(); match = null; }
  const m = new Match(canvas, hudRoot, {
    mode: 'campaign', role: 'local', me: 0, aiLevel: b.aiLevel, level: l, cfg: b.cfg, fxLevel: profile().settings.fx,
    setup: b.setup, aiRng: b.aiRng, simSpeed: b.simSpeed,
    viewFilter: b.fog ? (v, mm) => fogSnap(v, 0, mm.game) : null,
    flash: { giveUp: FR.has('onelife') ? '🏳️ Give up the run' : '🔁 Give up and replay this level' },
    endDelay: 1700,
    onOver: res => levelOver(m, res),
    onEnd: () => next(m),
  });
  match = m; counted = false;
  // held still (and deaf to orders) until the level card goes away, or until FlashGames says go
  m.hold = true; m.locked = true;
  m.start(0);
  addChip(m);
  awake(true);
  intro(b, first);
  const go = () => {
    if (ended || match !== m) return;
    m.hold = false; m.locked = false;
    if (!levelT0) levelT0 = Date.now();
    layer.querySelector('.flash-intro')?.classList.add('out');
    setTimeout(() => { if (match === m) m.hud && m.hud.toast('💡 ' + esc(l.tip), 'mine'); }, 900);
  };
  clearTimeout(introTimer);
  if (first) FR.ready().then(go);
  else introTimer = setTimeout(go, 1600);
  report();
}

/** a battle just ended (the banner is up): count it right away, so time running out during the banner loses nothing */
function levelOver(m, res) {
  if (ended || m !== match || counted) return;
  counted = true;
  const s = (res.stats && res.stats[0]) || {};
  st.captures += s.captured || 0;
  if (res.win) {
    const stars = levelStars(res.time, s.lostBuildings || 0);
    const secs = (Date.now() - levelT0) / 1000;
    const pts = levelPoints(st.level, stars, secs);
    st.won.push({ id: st.level, stars, secs: Math.round(secs), pts, tries: st.attempts + 1 });
    m.hud && m.hud.toast(`🤘 Level ${st.level} won · ${'★'.repeat(stars)} · <b>+${num(pts)}</b>`, 'mine', 0);
    if (st.level >= CAMPAIGN.length) {
      st.done = true;
      st.bonus = finishBonus(FR.timeLeft());
      finish('won');
      return;
    }
  } else {
    st.losses++;
    if (FR.has('onelife')) { finish('dead'); return; }
  }
  report();
}

/** after the banner: the next level, or this one again */
function next(m) {
  if (ended || m !== match) return;
  const last = st.won[st.won.length - 1];
  if (last && last.id === st.level) { st.level++; st.attempts = 0; levelT0 = 0; }
  else st.attempts++;
  battle(false);
}

/** the run is over: 'time' (FlashGames' clock), 'won' (all 24 levels) or 'dead' (One Life) */
function finish(reason) {
  if (ended) return;
  const n = live();
  if (!counted) { counted = true; st.captures += n; }
  ended = true;
  clearTimeout(introTimer);
  if (match) {
    // freeze the battle where it stands: no more simulation, no more orders
    match.hold = true; match.locked = true;
    match.cancelAll && match.cancelAll();
  }
  audio.music(null);
  awake(false);
  const score = runScore(st), detail = runDetail(st);
  FR.over(score, detail, reason);
  drawChip();
  showFinal(reason, score, detail);
}

// ---------------- what's on screen ----------------
function intro(b, first) {
  const l = b.level, me = heroById(b.hero), foe = heroById(l.enemy);
  const ai = (AI_LEVELS[b.aiLevel] || AI_LEVELS.normal).name;
  const retry = st.attempts > 0;
  layer.querySelector('.flash-intro')?.remove();
  const el = document.createElement('div');
  el.className = 'flash-intro';
  el.innerHTML = `<div class="fi-card">
    <div class="fi-k">⚡ FlashGames · Level ${l.id} / ${CAMPAIGN.length}${retry ? ` · try ${st.attempts + 1}` : ''}</div>
    <div class="fi-t">${esc(l.name)}</div>
    <div class="fi-v">You: <b>${esc(me.name)}</b> vs <b>${esc(foe.name)}</b> <span class="fi-ai">${l.boss ? '👑 ' : ''}${esc(ai)}</span></div>
    ${first ? `<div class="fi-mods">${mods().map(m => `<div><span>${m.icon}</span><b>${esc(m.name)}</b> ${esc(m.text)}</div>`).join('')}</div>` : ''}
  </div>`;
  layer.appendChild(el);
}

/** the run's level and score, and the day's modifiers, in the HUD's top bar (tap for what they do) */
function addChip(m) {
  const host = hudRoot.querySelector('.hud-center');
  if (!host) return;
  const c = document.createElement('div');
  c.className = 'flash-chip';
  c.title = mods().map(x => `${x.icon} ${x.name}: ${x.text}`).join('\n');
  c.innerHTML = `<span class="fc-lv"></span><span class="fc-sc"></span><span class="fc-mods">${mods().map(x => x.icon).join('')}</span>`;
  c.addEventListener('click', () => m.hud && m.hud.toast(mods().map(x => `${x.icon} <b>${esc(x.name)}</b>: ${esc(x.text)}`).join('<br>')));
  host.appendChild(c);
  hudRoot.classList.add('flash-run');   // (toasts and hints move down below the chip)
  m.applyPadding();
  drawChip();
}
function drawChip() {
  const c = hudRoot.querySelector('.flash-chip');
  if (!c) return;
  c.querySelector('.fc-lv').textContent = st.done ? `★ ${CAMPAIGN.length}/${CAMPAIGN.length}` : `LV ${st.level}/${CAMPAIGN.length}`;
  c.querySelector('.fc-sc').textContent = num(ended ? runScore(st) : runScore(st, live()));
}

function showFinal(reason, score, detail) {
  layer.querySelector('.flash-intro')?.remove();
  const title = reason === 'won' ? '🏆 CITY CONQUERED!' : reason === 'dead' ? '💀 RUN OVER' : "⏰ TIME'S UP!";
  const sub = reason === 'won' ? `All ${CAMPAIGN.length} rivals beaten · +${num(st.bonus)} time bonus` : reason === 'dead' ? 'One Life: a lost level ends the run' : 'The battle is frozen where it stood';
  const rows = st.won.map(w => `<div class="ff-row"><span>Lv ${w.id} · ${esc(CAMPAIGN[w.id - 1].name)}</span><span class="ff-st">${'★'.repeat(w.stars)}${'☆'.repeat(3 - w.stars)}</span><span>${Math.floor(w.secs / 60)}:${String(w.secs % 60).padStart(2, '0')}</span><b>+${num(w.pts)}</b></div>`).join('');
  const el = document.createElement('div');
  el.className = 'flash-final';
  el.innerHTML = `<div class="ff-card">
    <div class="ff-t">${title}</div>
    <div class="ff-s">${esc(sub)}</div>
    <div class="ff-score">${num(score)}</div>
    <div class="ff-d">${esc(detail)}</div>
    ${rows ? `<div class="ff-rows">${rows}</div>` : '<div class="ff-d">No level won this time.</div>'}
    <div class="ff-mods">${mods().map(m => `<span title="${esc(m.text)}">${m.icon} ${esc(m.name)}</span>`).join('')}</div>
  </div>`;
  layer.appendChild(el);
}
