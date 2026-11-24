// FlashGames mode test (no browser): node tools/flashtest.mjs [seconds]
// Checks public/flash.json against the modifiers in public/shared/flash.js, that each modifier does what it says,
// that a run is the same for everyone with the same seed, the score, and plays every modifier alone and every
// allowed pair and triple in a live battle (two computer cats, `seconds` of battle each; default 40).
import fs from 'node:fs';
import { Game } from '../public/shared/game.js';
import { AI } from '../public/shared/ai.js';
import { TICK, CAMPAIGN, HEROES, BUILDINGS, AI_RANK, PURR, MAX_CATNIP, SKILL_MAX, resolveMap, campaignSeed, heroById } from '../public/shared/data.js';
import {
  FLASH_MODS, FLASH_MOD_BY_ID, FLASH_PICK, FLASH_MAX_SCORE, SCORING_TEXT, SCORE, FOG_SIGHT, flashBattle, flashHero, fogSnap,
  newRun, runScore, runDetail, levelStars, levelPoints, finishBonus,
} from '../public/shared/flash.js';
import { maskSnap } from '../public/shared/game.js';

const SECS = +process.argv[2] || 40;
let fails = 0, checks = 0;
const ok = (cond, msg) => { checks++; if (!cond) { fails++; console.log('✗ ' + msg); } };

// the same seeded streams as flash-run.js (FlashRun.rng)
function stream(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function hashSalt(s) { let h = 2166136261 >>> 0; s = String(s); for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0; return h; }
const makeRun = (mods, seed = 12345) => ({ seed, mods, has: id => mods.includes(id), rng: salt => stream(seed ^ hashSalt(salt ?? '')) });

/** a battle the way js/flash.js builds one, with a computer cat playing your seat too */
function live(mods, levelId, attempt = 0, seed = 12345, youAi = 'hard') {
  const run = makeRun(mods, seed);
  const b = flashBattle(run, levelId, attempt);
  const g = new Game(b.cfg);
  b.setup(g);
  const ais = [new AI(g, 0, youAi, run.rng('test-you')), new AI(g, 1, b.cfg.players[1].ai, b.aiRng(1))];
  const step = sec => { for (let k = 0; k < sec / TICK * b.simSpeed && !g.over; k++) { for (const a of ais) a.update(TICK); g.step(TICK); const s = g.snapshot(); if (b.fog) fogSnap(maskSnap(s, 0), 0, g); } };
  return { run, b, g, step };
}
function sane(g, label) {
  const bad = [];
  for (const b of g.buildings) if (!Number.isFinite(b.count) || b.count < -0.01) bad.push(`building ${b.id} count ${b.count}`);
  for (const s of g.squads) if (!Number.isFinite(s.count) || !Number.isFinite(s.x) || !Number.isFinite(s.y)) bad.push(`squad ${s.id}`);
  for (const p of g.players) if (!Number.isFinite(p.catnip) || !Number.isFinite(p.purr)) bad.push(`player ${p.idx} catnip/purr`);
  ok(!bad.length, `${label}: ${bad.slice(0, 3).join(', ')}`);
}

// ---------- flash.json matches the game ----------
const fj = JSON.parse(fs.readFileSync(new URL('../public/flash.json', import.meta.url), 'utf8'));
ok(fj.v === 1 && fj.id === 'altwhiskerwars', 'flash.json: v 1, id altwhiskerwars');
for (const k of ['name', 'tagline', 'goal', 'scoring']) ok(typeof fj[k] === 'string' && fj[k].length > 5, `flash.json: ${k}`);
ok(fj.scoring === SCORING_TEXT, 'flash.json: scoring is the same text as SCORING_TEXT');
ok(fj.maxScore === FLASH_MAX_SCORE, 'flash.json: maxScore');
ok(JSON.stringify(fj.pick) === JSON.stringify(FLASH_PICK), 'flash.json: pick');
ok(fj.modifiers.length >= 12 && fj.modifiers.length <= 16, 'flash.json: 12-16 modifiers');
ok(JSON.stringify(fj.modifiers.map(m => m.id)) === JSON.stringify(FLASH_MODS.map(m => m.id)), 'flash.json: same modifier ids, same order');
for (const m of fj.modifiers) {
  const g = FLASH_MOD_BY_ID[m.id];
  ok(g && g.name === m.name && g.text === m.text, `flash.json: ${m.id} name/text match the game`);
  ok(JSON.stringify(m.excludes || []) === JSON.stringify((g && g.excludes) || []), `flash.json: ${m.id} excludes match the game`);
  for (const x of m.excludes || []) {
    ok(FLASH_MOD_BY_ID[x], `${m.id} excludes unknown ${x}`);
    ok((FLASH_MOD_BY_ID[x]?.excludes || []).includes(m.id), `${m.id} excludes ${x} but not the other way round`);
  }
}
ok(new Set(FLASH_MODS.map(m => m.id)).size === FLASH_MODS.length, 'modifier ids are unique');

// ---------- every modifier does what it says ----------
const base = id => live([], id), plain = base(1);
{
  const { g } = live(['flood'], 1);
  const map = resolveMap(CAMPAIGN[0].map, campaignSeed(CAMPAIGN[0]));
  ok(g.buildings.every((b, k) => b.count === (map.buildings[k].count ?? 10) + 20), 'flood: every building +20 cats');
}
{
  const { g } = live(['zoomies'], 1), s = { owner: 0, fx: {}, x: 0, y: 0 };
  ok(Math.abs(g.squadSpeed(s) - 2 * plain.g.squadSpeed(s)) < 1e-9, 'zoomies: squads twice as fast');
}
{
  const { g } = live(['giants'], 1);
  const mine = g.buildings.filter(b => b.owner === 0), theirs = g.buildings.filter(b => b.owner === 1);
  const pm = plain.g.buildings.filter(b => b.owner === 0);
  ok(mine.every((b, k) => b.count === Math.ceil(pm[k].count / 2)), 'giants: your buildings start with half');
  ok(Math.abs(g.attack(0) - 2.5 * g.attack(1)) < 1e-9, 'giants: your cats hit 2.5x');
  ok(Math.abs(g.defense(mine[0]) - 2.5 * plain.g.defense(pm[0])) < 1e-9, 'giants: your buildings defend 2.5x');
  ok(Math.abs(g.defense(theirs[0]) - plain.g.defense(plain.g.buildings.find(b => b.owner === 1))) < 1e-9, 'giants: rival unchanged');
  const c = mine.find(b => b.type === 'cottage'); c.count = 0;
  const pc = pm.find(b => b.type === 'cottage'); pc.count = 0;
  g.step(TICK); plain.g.step(TICK);
  ok(Math.abs(c.count - pc.count / 2) < 1e-6, 'giants: half the kittens');
}
for (const l of CAMPAIGN) {
  const b = flashBattle(makeRun(['harder']), l.id);
  ok(b.aiLevel === AI_RANK[AI_RANK.indexOf(l.ai) + 1], `harder: level ${l.id} ${l.ai} -> ${b.aiLevel}`);
  ok(flashBattle(makeRun([]), l.id).aiLevel === l.ai, `no harder: level ${l.id} keeps ${l.ai}`);
}
{
  const { g, step } = live(['catnip'], 3);
  step(1);
  ok(g.players[0].catnip === MAX_CATNIP && g.players[1].catnip < 5, 'catnip: your bar stays full, the rival\'s does not');
}
{
  const { g } = live(['maxed'], 1);
  ok(g.players[0].slots.every(s => s.lv === SKILL_MAX), 'maxed: your skills at level 5');
  ok(plain.g.players[0].slots.every(s => s.lv === 1), 'no maxed: a fresh player\'s level-1 skills');
}
{
  // Skill Drought: Stone Paws on your own building, then every skill waits 60 s
  const g = new Game({ map: resolveMap('meadow', 1), seed: 3, rules: { skillGap: 60 }, players: [{ name: 'A', hero: 'barnaby' }, { name: 'B', hero: 'mortar', ai: 'easy' }] });
  g.players[0].catnip = 100;
  g.command(0, { k: 'spell', slot: 0, b: g.buildings.find(b => b.owner === 0).id });
  ok(g.players[0].stats.spells === 1 && g.players[0].cds.every(c => c >= 60) && g.players[0].gcd >= 60, 'drought: every skill waits 60 s after a cast');
  g.players[0].catnip = 100;
  g.command(0, { k: 'spell', slot: 1, x: 800, y: 450 });
  ok(g.players[0].stats.spells === 1, 'drought: a second skill right after is refused');
}
{
  const { g } = live(['fog'], 1);
  const snap = maskSnap(g.snapshot(), 0);
  const home = g.buildings.find(b => b.owner === 0);
  const far = g.buildings.filter(b => b.owner < 0 && !g.buildings.some(o => o.owner === 0 && Math.hypot(o.x - b.x, o.y - b.y) <= FOG_SIGHT));
  const near = g.buildings.filter(b => b.owner < 0 && Math.hypot(home.x - b.x, home.y - b.y) <= FOG_SIGHT);
  const f = fogSnap(snap, 0, g), byId = new Map(f.b.map(a => [a[0], a]));
  ok(far.length >= 3 && far.every(b => byId.get(b.id)[4] === -1), `fog: far strays hide their cats (${far.length})`);
  ok(near.length >= 2 && near.every(b => byId.get(b.id)[4] >= 0), `fog: strays near your buildings stay visible (${near.length})`);
  // every campaign level starts with a couple of strays in sight and most of the map in fog
  for (const l of CAMPAIGN) {
    const q = live(['fog'], l.id).g, v = fogSnap(maskSnap(q.snapshot(), 0), 0, q).b.filter(a => a[1] < 0);
    const seen = v.filter(a => a[4] >= 0).length;
    ok(seen >= 2 && seen <= v.length / 2, `fog: level ${l.id} starts with ${seen} of ${v.length} strays in sight`);
  }
  ok(f.b.filter(a => a[1] === 0).every(a => a[4] >= 0), 'fog: your own counts stay');
  const rival = g.buildings.find(b => b.owner === 1);
  g.command(1, { k: 'send', from: [rival.id], to: far[0].id, pct: 0.5 });
  const f2 = fogSnap(maskSnap(g.snapshot(), 0), 0, g);
  ok(g.squads.some(s => s.owner === 1) && !f2.s.some(s => s[1] === 1), 'fog: far rival squads are hidden');
  ok(maskSnap(plain.g.snapshot(), 0).b.filter(a => a[1] < 0).every(a => a[4] >= 0), 'no fog: strays visible');
}
{
  const { g } = live(['level3'], 4);
  ok(g.buildings.every(b => b.level === Math.min(3, BUILDINGS[b.type].maxLevel)), 'level3: every building level 3');
}
{
  const one = CAMPAIGN.map(l => flashHero(makeRun([]), l.id)), rou = CAMPAIGN.map(l => flashHero(makeRun(['roulette']), l.id));
  ok(new Set(one).size === 1, 'no roulette: one hero for the whole run');
  ok(new Set(rou).size >= 6, 'roulette: a different hero most levels');
  ok(rou.every(h => heroById(h)), 'roulette: real heroes');
  const days = new Set(Array.from({ length: 40 }, (_, k) => flashHero(makeRun([], 1000 + k), 1)));
  ok(days.size >= 10, 'the hero comes from the seed (different days, different heroes)');
}
ok(flashBattle(makeRun(['turbo']), 1).simSpeed === 1.5 && flashBattle(makeRun([]), 1).simSpeed === 1, 'turbo: battles run 1.5x');
{
  const { g } = live(['hype'], 1);
  ok(g.stars(0) === 5 && g.stars(1) === 0 && g.players[0].purr === PURR.max, 'hype: you start at 5 stars');
}
{
  const { g } = live(['towers'], 10);
  ok(g.buildings.filter(b => b.owner < 0).every(b => b.type === 'tower' || b.type === 'cattree'), 'towers: every stray is a tower');
  const orig = flashBattle(makeRun([]), 10).cfg.map.buildings;
  ok(g.buildings.filter(b => b.owner >= 0).every(b => b.type === orig[b.id].type), 'towers: your and the rival\'s buildings stay');
}
{
  const a = live(['boom'], 1), p = base(1);
  const c = a.g.buildings.find(b => b.owner === 0 && b.type === 'cottage'), pc = p.g.buildings.find(b => b.owner === 0 && b.type === 'cottage');
  c.count = pc.count = 0;
  a.g.step(TICK); p.g.step(TICK);
  ok(Math.abs(c.count - 3 * pc.count) < 1e-6, 'boom: kittens three times as fast');
}
{
  const { g, step } = live(['sudden'], 24);
  ok(g.timeLimit === 180, 'sudden: 3-minute battles');
  step(200);
  ok(g.over && g.time <= 181, 'sudden: the battle is over by 3:00');
}

// ---------- the same run for everyone ----------
{
  const a = live(['roulette', 'towers'], 11, 2, 777), b = live(['roulette', 'towers'], 11, 2, 777);
  a.step(60); b.step(60);
  ok(JSON.stringify(a.g.snapshot().b) === JSON.stringify(b.g.snapshot().b), 'same seed, same battle (computer dice are seeded)');
  const c = live(['roulette', 'towers'], 11, 3, 777);
  c.step(60);
  ok(JSON.stringify(c.b.cfg.map) === JSON.stringify(a.b.cfg.map), 'a retry plays the same map');
}

// ---------- the score ----------
{
  const st = newRun();
  let last = runScore(st);
  ok(last === 0, 'score starts at 0');
  for (let id = 1; id <= CAMPAIGN.length; id++) {
    st.captures += 3;
    const s1 = runScore(st); ok(s1 >= last, 'score never goes down (captures)'); last = s1;
    const stars = levelStars(200 + id * 10, id % 2);
    st.won.push({ id, stars, secs: 100 + id, pts: levelPoints(id, stars, 100 + id) }); st.level = id + 1;
    const s2 = runScore(st); ok(s2 > last, 'score goes up with every level won'); last = s2;
  }
  st.done = true; st.bonus = finishBonus(120000);
  ok(runScore(st) === last + SCORE.finish + 120 * SCORE.perSecLeft, 'beating all 24: 5,000 + 20 per second left');
  ok(runScore(st) < FLASH_MAX_SCORE, 'a perfect-ish run is under maxScore');
  ok(levelPoints(1, 3, 60) === 1000 + 100 + 750 + 240 * 5, 'level points: 1,000 + 100/level + 250/star + 5/s under 5:00');
  ok(levelPoints(5, 1, 400) === 1500 + 250, 'no speed bonus past 5:00');
  ok(levelStars(299, 0) === 3 && levelStars(300, 0) === 2 && levelStars(100, 1) === 2 && levelStars(400, 2) === 1, 'stars like the campaign');
  ok(runDetail(newRun(), 2) === 'Level 1 · 0 won · 0★ · 2 captures' && runDetail(st).startsWith('All 24 levels!'), 'detail line');
  ok(runDetail(st).length <= 120, 'detail line fits');
}

// ---------- every modifier alone, every allowed pair and triple, in a live battle ----------
const ids = FLASH_MODS.map(m => m.id);
const clash = (a, b) => (FLASH_MOD_BY_ID[a].excludes || []).includes(b) || (FLASH_MOD_BY_ID[b].excludes || []).includes(a);
const combos = [];
for (const a of ids) combos.push([a]);
for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
  if (clash(ids[i], ids[j])) continue;
  combos.push([ids[i], ids[j]]);
  for (let k = j + 1; k < ids.length; k++) if (!clash(ids[i], ids[k]) && !clash(ids[j], ids[k])) combos.push([ids[i], ids[j], ids[k]]);
}
let n = 0, ends = 0;
const t0 = Date.now();
for (const mods of combos) {
  // alone: the first, a random-map, a boss and the last level; combinations: one level each, all 24 in turn
  const levels = mods.length === 1 ? [1, 11, 21, 24] : [1 + (n % CAMPAIGN.length)];
  for (const lv of levels) {
    n++;
    try {
      const { g, step } = live(mods, lv, n % 3, 1000 + n);
      step(mods.length === 1 ? SECS * 2 : SECS);
      if (g.over) ends++;
      sane(g, `${mods.join('+')} level ${lv}`);
    } catch (e) { ok(false, `${mods.join('+')} level ${lv}: ${e.stack}`); }
  }
}
console.log(`${combos.length} modifier sets (${ids.length} alone, the rest pairs and triples), ${n} battles, ${ends} ended early, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(fails ? `\n${fails} of ${checks} checks FAILED` : `\nall ${checks} checks passed`);
process.exit(fails ? 1 : 0);
