// Player profile, currency, unlocks and achievements (saved in this browser).
import { HEROES, FURS, HATS, ACHIEVEMENTS, COINS, AI_LEVELS, AI_RANK, CAMPAIGN, LEGACY_CAMPAIGN, HERO_BY_ID, LEGACY_HEROES, SKILL_MAX, skillUpgradeCost } from '../shared/data.js';

const KEY = 'altwhiskerwars.profile.v1';
const NAMES = ['Spike', 'Ziggy', 'Razor', 'Jinx', 'Vex', 'Riot', 'Static', 'Glitch', 'Fang', 'Hex', 'Neon', 'Grimm', 'Vandal', 'Rebel', 'Moshpit'];

function today() { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }

function fresh() {
  return {
    v: 1,
    id: Math.random().toString(36).slice(2, 10),
    name: NAMES[Math.floor(Math.random() * NAMES.length)] + Math.floor(Math.random() * 90 + 10),
    coins: 200,
    xp: 0, level: 1,
    heroes: HEROES.filter(h => h.cost === 0).map(h => h.id),
    furs: FURS.filter(f => f.cost === 0).map(f => f.id),
    hats: ['none'],
    equip: { hero: HEROES[0].id, fur: 'ginger', hat: 'none' },
    stats: { matches: 0, wins: 0, onlineMatches: 0, onlineWins: 0, captures: 0, spells: 0, produced: 0, bestStreak: 0, streak: 0, fastestWin: 0 },
    ach: {},
    campaign: {}, campaignV: 2, settingsV: 2,
    history: [],
    lastDaily: '', lastFirstWin: '',
    settings: { sfx: 0.8, music: 0.45, muted: false, fx: 'high', showTips: true, layout: 'auto', vibrate: true, fullscreen: false },
    seenTutorial: false,
    tutorialDone: false,
    skills: {},
  };
}

// A FlashGames run (?flash=…) plays on a throwaway profile: the real one is never read or written.
const FLASH = typeof window !== 'undefined' && !!(window.FlashRun && window.FlashRun.active);

let P = load();

function load() {
  if (FLASH) return { ...fresh(), name: 'You', seenTutorial: true, tutorialDone: true };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw);
      const base = fresh();
      // (campaignV comes from the save itself: saves from before it existed still need their campaign moved)
      return migrate({ ...base, ...p, campaignV: p.campaignV || 1, settingsV: p.settingsV || 1, equip: { ...base.equip, ...p.equip }, stats: { ...base.stats, ...p.stats }, settings: { ...base.settings, ...p.settings } });
    }
  } catch { /* storage blocked */ }
  return fresh();
}
/**
 * Saves from before the 24-hero roster: each old hero becomes the new hero with the same skills, so unlocked heroes,
 * the main hero and every skill level carry over.
 */
function migrate(p) {
  const id = h => LEGACY_HEROES[h] || h;
  p.heroes = [...new Set((p.heroes || []).map(id).filter(h => HERO_BY_ID[h]))];
  for (const h of HEROES) if (h.cost === 0 && !p.heroes.includes(h.id)) p.heroes.push(h.id);
  p.equip.hero = HERO_BY_ID[id(p.equip.hero)] ? id(p.equip.hero) : HEROES[0].id;
  const sk = {};
  for (const [h, lv] of Object.entries(p.skills || {})) { const n = id(h); sk[n] = { ...(sk[n] || {}), ...lv }; }
  p.skills = sk;
  for (const r of p.history || []) r.hero = id(r.hero);
  // the 12-level campaign became 24 levels (one per hero): stars move to the level with the same rival
  if ((p.campaignV || 1) < 2) {
    const c = {};
    for (const [lv, stars] of Object.entries(p.campaign || {})) { const n = LEGACY_CAMPAIGN[lv]; if (n) c[n] = Math.max(c[n] || 0, stars); }
    p.campaign = c;
    p.campaignV = 2;
  }
  // full screen battles on phones used to be on unless you turned them off; now they start off for everyone
  if ((p.settingsV || 1) < 2) {
    p.settings.fullscreen = false;
    p.settingsV = 2;
  }
  return p;
}
export function save() { if (FLASH) return; try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* ignore */ } }
export function profile() { return P; }
export function resetProfile() { P = fresh(); save(); }

const listeners = new Set();
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { save(); for (const f of listeners) try { f(P); } catch (e) { console.error(e); } }

export function setName(n) { P.name = String(n || '').trim().slice(0, 16) || P.name; changed(); }
export function equip(kind, id) { P.equip[kind] = id; changed(); }
export function addCoins(n) { P.coins = Math.max(0, Math.round(P.coins + n)); changed(); }
export function owns(kind, id) { return (kind === 'hero' ? P.heroes : kind === 'fur' ? P.furs : P.hats).includes(id); }

export function xpForLevel(lv) { return 100 + (lv - 1) * 60; }

/** Try to buy. Returns { ok, msg, newAch } */
export function buy(kind, id) {
  const list = kind === 'hero' ? HEROES : kind === 'fur' ? FURS : HATS;
  const item = list.find(x => x.id === id);
  if (!item) return { ok: false, msg: 'Unknown item' };
  if (owns(kind, id)) return { ok: false, msg: 'Already owned' };
  if (P.coins < item.cost) return { ok: false, msg: `Need ${item.cost - P.coins} more fish coins` };
  P.coins -= item.cost;
  (kind === 'hero' ? P.heroes : kind === 'fur' ? P.furs : P.hats).push(id);
  const newAch = checkAchievements({});
  changed();
  return { ok: true, newAch };
}

/** Daily gift: returns coins granted or 0 */
export function claimDaily() {
  if (P.lastDaily === today()) return 0;
  P.lastDaily = today();
  P.coins += COINS.dailyGift;
  changed();
  return COINS.dailyGift;
}
export function dailyAvailable() { return P.lastDaily !== today(); }

function grant(id) {
  if (P.ach[id]) return null;
  const a = ACHIEVEMENTS.find(x => x.id === id);
  if (!a) return null;
  P.ach[id] = Date.now();
  P.coins += a.reward;
  return a;
}

function checkAchievements(ctx) {
  const out = [];
  const g = id => { const a = grant(id); if (a) out.push(a); };
  const s = P.stats;
  if (s.wins >= 1) g('firstwin');
  if (s.onlineMatches >= 1) g('online1');
  if (s.onlineWins >= 5) g('online5');
  if (ctx.maxCottage >= 5) g('maxcottage');
  if (s.captures >= 50) g('capture50');
  if (s.spells >= 50) g('spells50');
  if (P.heroes.length >= 5) g('heroes5');
  if (ctx.realWin && ctx.lostBuildings === 0) g('flawless');
  if (ctx.realWin && ctx.time > 0 && ctx.time < 180) g('speedy');
  // beating a harder computer counts for every easier one too
  const rank = AI_RANK.indexOf(ctx.ai);
  for (const lv of ['insane', 'brutal', 'mythic', 'apex']) if (ctx.realWin && rank >= AI_RANK.indexOf(lv)) g(lv);
  if (CAMPAIGN.every(l => (P.campaign[l.id] || 0) > 0)) g('campaign');
  if (P.furs.length + P.hats.length - 3 >= 5) g('fashion');
  if (ctx.peakArmy >= 200) g('army200');
  return out;
}

/**
 * Record a finished match and pay out rewards.
 * r = { mode:'online'|'practice'|'campaign', win, draw, ai, stats:{...myStats}, time, opponent, hero, map, level? }
 * Returns a breakdown for the results screen.
 */
export function recordMatch(r) {
  const lines = [];
  let coins = 0;
  const st = r.stats || {};
  if (r.mode === 'online') {
    const c = r.win ? COINS.onlineWin : r.draw ? Math.round((COINS.onlineWin + COINS.onlineLoss) / 2) : COINS.onlineLoss;
    lines.push([r.win ? 'Online victory' : r.draw ? 'Online draw' : 'Online battle', c]); coins += c;
  } else {
    const L = AI_LEVELS[r.ai] || AI_LEVELS.normal;
    const c = r.win ? L.coinsWin : L.coinsLoss;
    lines.push([r.win ? `Beat ${L.name} AI` : `Battled ${L.name} AI`, c]); coins += c;
  }
  const perf = Math.min(COINS.perfMax, Math.round((st.captured || 0) * COINS.perfPerCapture + (st.spells || 0) * COINS.perfPerSpell));
  if (perf > 0) { lines.push(['Captures & spells bonus', perf]); coins += perf; }
  if (r.win && P.lastFirstWin !== today()) { P.lastFirstWin = today(); lines.push(['First win of the day!', COINS.firstWinOfDay]); coins += COINS.firstWinOfDay; }
  let stars = 0;
  if (r.mode === 'campaign' && r.win && r.level) {
    stars = 1 + (r.time < 300 ? 1 : 0) + ((st.lostBuildings || 0) === 0 ? 1 : 0);
    const prev = P.campaign[r.level.id] || 0;
    if (!prev) { lines.push([`Level ${r.level.id} cleared!`, r.level.reward]); coins += r.level.reward; }
    else if (stars > prev) { const c = COINS.newStar * (stars - prev); lines.push(['New star record', c]); coins += c; }
    P.campaign[r.level.id] = Math.max(prev, stars);
  }

  // stats
  const s = P.stats;
  s.matches++;
  if (r.win) { s.wins++; s.streak++; s.bestStreak = Math.max(s.bestStreak, s.streak); if (!s.fastestWin || r.time < s.fastestWin) s.fastestWin = r.time; }
  else s.streak = 0;
  if (r.mode === 'online') { s.onlineMatches++; if (r.win) s.onlineWins++; }
  s.captures += st.captured || 0;
  s.spells += st.spells || 0;
  s.produced += st.produced || 0;

  // xp
  const xp = 40 + (r.win ? 60 : 0) + Math.min(60, (st.captured || 0) * 3);
  P.xp += xp;
  const levelUps = [];
  while (P.xp >= xpForLevel(P.level)) {
    P.xp -= xpForLevel(P.level);
    P.level++;
    const bonus = COINS.levelUpBase + P.level * COINS.levelUpPerLevel;
    levelUps.push({ level: P.level, coins: bonus });
    coins += bonus;
    lines.push([`Reached level ${P.level}!`, bonus]);
  }
  P.coins += coins;

  P.history.unshift({ t: Date.now(), mode: r.mode, win: !!r.win, draw: !!r.draw, opp: r.opponent || '?', hero: r.hero, map: r.map, time: r.time });
  P.history = P.history.slice(0, 15);

  // flawless / speed achievements only count when the opponent was actually defeated
  const realWin = r.win && (r.why === 'wiped' || r.why === 'time');
  const ach = checkAchievements({ win: r.win, realWin, lostBuildings: st.lostBuildings, time: r.time, ai: r.ai, maxCottage: st.maxCottage, peakArmy: st.peakArmy });
  for (const a of ach) lines.push([`🏆 ${a.name}`, a.reward]);
  const total = coins + ach.reduce((a, x) => a + x.reward, 0);
  changed();

  // what can I afford now?
  const nextHero = HEROES.filter(h => !P.heroes.includes(h.id)).sort((a, b) => a.cost - b.cost)[0] || null;
  return { lines, total, xp, levelUps, achievements: ach, stars, nextHero, coins: P.coins };
}

export function publicProfile() {
  return { id: P.id, name: P.name, level: P.level, hero: P.equip.hero, fur: P.equip.fur, hat: P.equip.hat, heroes: P.heroes.slice(), fc: P.friendCode || '' };
}
export function setSetting(k, v) { P.settings[k] = v; changed(); }
export function heroUnlocked(id) { return P.heroes.includes(id) || (HERO_BY_ID[id] && HERO_BY_ID[id].cost === 0); }

// ---------------- skill levels (upgraded with fish) ----------------
/** level (1..SKILL_MAX) of one of a hero's skills */
export function skillLevel(heroId, skillId) {
  const lv = ((P.skills || {})[heroId] || {})[skillId] || 1;
  return Math.max(1, Math.min(SKILL_MAX, lv | 0));
}
/** { skillId: level } for every skill of a hero (what goes into a battle) */
export function skillLevels(heroId) {
  const h = HERO_BY_ID[heroId];
  if (!h) return {};
  return Object.fromEntries(h.spells.map(s => [s.id, skillLevel(heroId, s.id)]));
}
/** Spend fish to raise a skill one level. Returns { ok, msg, lv } */
export function upgradeSkill(heroId, skillId) {
  const h = HERO_BY_ID[heroId];
  if (!h || !h.spells.some(s => s.id === skillId)) return { ok: false, msg: 'Unknown skill' };
  if (!heroUnlocked(heroId)) return { ok: false, msg: 'Unlock this hero first' };
  const lv = skillLevel(heroId, skillId);
  if (lv >= SKILL_MAX) return { ok: false, msg: 'Already max level' };
  const cost = skillUpgradeCost(lv);
  if (P.coins < cost) return { ok: false, msg: `Need ${cost - P.coins} more fish` };
  P.coins -= cost;
  P.skills = P.skills || {};
  P.skills[heroId] = { ...(P.skills[heroId] || {}), [skillId]: lv + 1 };
  changed();
  return { ok: true, lv: lv + 1 };
}
/** the tutorial pays out once */
export function finishTutorial() {
  if (P.tutorialDone) return 0;
  P.tutorialDone = true;
  P.coins += COINS.tutorial;
  changed();
  return COINS.tutorial;
}
