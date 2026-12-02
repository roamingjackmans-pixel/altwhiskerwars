// FlashGames mode: the daily speedrun (15 or 5 minutes) at josephjackman.com/games/flashgames/ (protocol: the FlashGames
// repo's docs/PROTOCOL.md). A run plays the campaign from level 1 in order with the day's modifiers.
// This file is the rules of a run, with no DOM: the modifiers, how each battle is set up, and the score.
// The browser side is js/flash.js; tools/flashtest.mjs tests this file; public/flash.json lists the same modifiers.
import { HEROES, heroById, CAMPAIGN, campaignSeed, resolveMap, aiSkills, AI_RANK, AI_LEVELS, BUILDINGS, PURR, SKILL_MAX } from './data.js';
import { ZONES } from './game.js';

/** The day's modifiers (ids are stable: old days' plans refer to them). flash.json carries the same list. */
export const FLASH_MODS = [
  { id: 'flood', icon: '🍼', name: 'Kitten Flood', text: 'Every building on the map starts with 20 extra cats, strays too.', excludes: ['boom'] },
  { id: 'zoomies', icon: '⚡', name: 'Double Zoomies', text: 'Every squad on the field runs twice as fast.', excludes: ['turbo'] },
  { id: 'giants', icon: '🦣', name: 'Giant Cats', text: 'Your cats are giants: half as many, half the kittens, but each one fights like 2.5 cats.' },
  { id: 'harder', icon: '💪', name: 'Rival on Steroids', text: 'Every rival plays one difficulty harder, with stronger skills.' },
  { id: 'catnip', icon: '🌿', name: 'Bottomless Catnip', text: 'Your catnip bar is always full: skills only wait for their cooldowns.', excludes: ['drought'] },
  { id: 'maxed', icon: '🌟', name: 'Maxed Out', text: 'Every one of your skills is at level 5.' },
  { id: 'drought', icon: '⏳', name: 'Skill Drought', text: 'After anyone casts a skill, all their skills wait 60 seconds.', excludes: ['catnip'] },
  { id: 'fog', icon: '🌁', name: 'Pea-Soup Fog', text: 'Fog everywhere: strays and rival squads far from your cats are hidden.' },
  { id: 'level3', icon: '🏗️', name: 'Fixer-Upper', text: 'Every building on the map starts at level 3.' },
  { id: 'roulette', icon: '🎲', name: 'Hero Roulette', text: 'You get a different random hero for every level.' },
  { id: 'onelife', icon: '💀', name: 'One Life', text: 'Lose a single level and the run is over.' },
  { id: 'turbo', icon: '⏩', name: 'Fast Forward', text: 'Battles run 1.5× faster: kittens, catnip, cooldowns, squads and the computer.', excludes: ['zoomies'] },
  { id: 'hype', icon: '⭐', name: 'Hype Train', text: 'You start every battle at full Purr Power (5 stars). Keep busy or it drains away.' },
  { id: 'towers', icon: '🗼', name: 'Tower Town', text: 'Every stray building is a Scratch Tower that shoots at everyone.' },
  { id: 'boom', icon: '🐣', name: 'Baby Boom', text: 'Every building makes kittens three times as fast.', excludes: ['flood'] },
  { id: 'sudden', icon: '⏱️', name: 'Sudden Death', text: 'Each battle lasts only 3 minutes, then the biggest army wins.' },
];
export const FLASH_MOD_BY_ID = Object.fromEntries(FLASH_MODS.map(m => [m.id, m]));
/** how many modifiers a day gets ([min, max]) and the server's sanity cap on a score */
export const FLASH_PICK = [2, 3];
export const FLASH_MAX_SCORE = 500000;

// ---------------- the score ----------------
// A whole number that only goes up. Winning levels is most of it (later levels are worth more), then stars and
// speed for each level won, a little for every building captured on the way (lost attempts too), and a bonus with
// the time left for beating all 24.
export const SCORE = {
  level: 1000, perLevel: 100,   // a won level: 1,000 + 100 × its number (level 1: 1,100 · level 24: 3,400)
  star: 250,                    // per campaign star: ★ win · ★★ in under 5 minutes · ★★★ also without losing a building
  fastSecs: 300, perFastSec: 5, // +5 per second under 5:00 the level took (real time, retries included)
  capture: 10,                  // per building captured
  finish: 5000, perSecLeft: 20, // beating all 24 levels: 5,000 + 20 per second left on the clock
};
export const SCORING_TEXT = '1,000 + 100 × the level number for each level won, 250 per campaign star (★ win · ★★ under 5 min · ★★★ no building lost), +5 per second under 5:00 a level took (retries count), 10 per building captured, and 5,000 + 20 per second left for beating all 24.';

/** campaign stars for a won battle: ★ win, ★★ under 5 minutes of battle, ★★★ also without losing a building */
export const levelStars = (battleSecs, lostBuildings) => 1 + (battleSecs < 300 ? 1 : 0) + (lostBuildings === 0 ? 1 : 0);
/** points for winning level `id` with `stars`, `realSecs` after the level first started */
export function levelPoints(id, stars, realSecs) {
  const speed = Math.max(0, Math.floor(SCORE.fastSecs - realSecs)) * SCORE.perFastSec;
  return SCORE.level + SCORE.perLevel * id + SCORE.star * stars + speed;
}
export const finishBonus = msLeft => SCORE.finish + Math.floor(Math.max(0, msLeft) / 1000) * SCORE.perSecLeft;

/** a run's progress: the level being played, levels won, buildings captured in finished battles */
export function newRun() { return { level: 1, won: [], captures: 0, attempts: 0, losses: 0, bonus: 0, done: false }; }
/** the score so far (`live`: buildings captured in the battle going on now) */
export function runScore(st, live = 0) {
  return st.won.reduce((a, w) => a + w.pts, 0) + (st.captures + live) * SCORE.capture + st.bonus;
}
/** the short line under the score, e.g. "Level 4 · 3 won · 7★ · 41 captures" */
export function runDetail(st, live = 0) {
  const stars = st.won.reduce((a, w) => a + w.stars, 0);
  const caps = st.captures + live;
  const head = st.done ? `All ${CAMPAIGN.length} levels!` : `Level ${st.level}`;
  return `${head} · ${st.won.length} won · ${stars}★ · ${caps} capture${caps === 1 ? '' : 's'}`;
}

// ---------------- one battle of the run ----------------
const has = (run, id) => run.mods.includes(id);
const bump = ai => AI_RANK[Math.min(AI_RANK.indexOf(ai) + 1, AI_RANK.length - 1)];
const u32 = r => (Math.floor(r() * 4294967296) >>> 0) || 1;

/** your hero for a level: one from the day's seed for the whole run, or a new one every level (Hero Roulette) */
export function flashHero(run, levelId) {
  const r = run.rng(has(run, 'roulette') ? 'hero-' + levelId : 'hero');
  return HEROES[Math.floor(r() * HEROES.length) % HEROES.length].id;
}

/** the computer's difficulty on a campaign level (one harder with Rival on Steroids) */
export function flashAiLevel(run, l) { return has(run, 'harder') ? bump(l.ai) : l.ai; }

/** the level's map with the map modifiers applied (a fresh copy) */
export function flashMap(run, l) {
  const map = resolveMap(l.map, campaignSeed(l));
  for (const b of map.buildings) {
    if (b.count == null) b.count = 10;
    if (has(run, 'towers') && b.owner < 0 && b.type !== 'cattree') { b.type = 'tower'; b.level = Math.min(b.level || 1, BUILDINGS.tower.maxLevel); }
    if (has(run, 'level3')) b.level = Math.min(3, BUILDINGS[b.type].maxLevel);
    if (has(run, 'flood')) b.count += 20;
    if (has(run, 'giants') && b.owner === 0) b.count = Math.ceil(b.count / 2);
  }
  return map;
}

/** battle rules from the modifiers (game.js reads speed, prod, skillGap and seat; normal battles never set them) */
export function flashRules(run) {
  const rules = {};
  if (has(run, 'zoomies')) rules.speed = 2;
  if (has(run, 'boom')) rules.prod = 3;
  if (has(run, 'drought')) rules.skillGap = 60;
  const me = {};
  if (has(run, 'giants')) Object.assign(me, { atk: 2.5, def: 2.5, prod: 0.5 });
  if (has(run, 'catnip')) me.fullCatnip = true;
  if (Object.keys(me).length) rules.seat = { 0: me };
  return rules;
}

/**
 * Everything one battle needs. run = { seed, mods, rng(salt) } (window.FlashRun in the browser);
 * attempt counts from 0 (a lost level is played again with the next attempt's dice, the same for everyone).
 * Returns { level, hero, aiLevel, cfg (for new Game), setup(game), aiRng(seat), simSpeed, fog, timeLimit }.
 */
export function flashBattle(run, levelId, attempt = 0) {
  const l = CAMPAIGN.find(x => x.id === levelId) || CAMPAIGN[0];
  const hero = flashHero(run, l.id);
  const h = heroById(hero);
  const aiLevel = flashAiLevel(run, l);
  const foe = heroById(l.enemy);
  // a fresh player's skills (all level 1), unless Maxed Out
  const skills = has(run, 'maxed') ? Object.fromEntries(h.spells.map(s => [s.id, SKILL_MAX])) : {};
  const timeLimit = has(run, 'sudden') ? 180 : 600;
  const cfg = {
    map: flashMap(run, l),
    seed: u32(run.rng(`battle-${l.id}-${attempt}`)),
    timeLimit,
    rules: flashRules(run),
    players: [
      { name: 'You', hero, fur: h.fur, hat: 'none', skills },
      { name: foe.name, hero: l.enemy, fur: foe.fur, hat: l.boss ? 'crown' : 'none', ai: aiLevel, skills: aiSkills(l.enemy, aiLevel, !!l.boss) },
    ],
  };
  return {
    level: l, hero, aiLevel, cfg, timeLimit,
    setup: game => { if (has(run, 'hype')) game.players[0].purr = PURR.max; },
    aiRng: seat => run.rng(`ai-${l.id}-${attempt}-${seat}`),
    simSpeed: has(run, 'turbo') ? 1.5 : 1,
    fog: has(run, 'fog'),
  };
}

// ---------------- Pea-Soup Fog ----------------
/** how far your buildings and squads see through the fog */
export const FOG_SIGHT = 380;
const SPY = ZONES.indexOf('spy');
/**
 * What seat `seat` sees in the fog, from a snapshot already masked for that seat: strays out of sight show "?" and
 * rival squads out of sight are gone. Your buildings, your squads and your Spy Eye see.
 */
export function fogSnap(snap, seat, game) {
  const eyes = [];
  for (const a of snap.b) if (a[1] === seat) { const b = game.byId.get(a[0]); if (b) eyes.push([b.x, b.y, FOG_SIGHT]); }
  for (const s of snap.s) if (s[1] === seat) eyes.push([s[3], s[4], FOG_SIGHT * 0.7]);
  for (const z of snap.z || []) if (z[0] === SPY && z[4] === seat) eyes.push([z[1], z[2], z[3]]);
  const seen = (x, y) => eyes.some(([ex, ey, r]) => (ex - x) * (ex - x) + (ey - y) * (ey - y) <= r * r);
  return {
    ...snap,
    b: snap.b.map(a => {
      if (a[1] >= 0) return a;
      const b = game.byId.get(a[0]);
      return b && seen(b.x, b.y) ? a : [a[0], a[1], a[2], a[3], -1, a[5], a[6], a[7], 0, a[9]];
    }),
    s: snap.s.filter(s => s[1] === seat || seen(s[3], s[4])),
  };
}

/** one line for the corner: the AI's name for a level */
export const aiName = ai => (AI_LEVELS[ai] || AI_LEVELS.normal).name;
