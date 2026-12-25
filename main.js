// Crashed Live: reads the local Riot Client, then the agent select (pregame) and live-match (core-game) endpoints.
// Endpoints: https://valapidocs.techchrism.me/
// Rules baked in:
//  - Agent select is read only (never selects, locks or dodges) and shows your own team. Enemies only appear once the match is live.
//  - Players with "Incognito" (streamer mode) on are shown by agent only and their names are never requested,
//    except your own party: the game shows you their names anyway. Those names are still not sent to the website.
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { createSeen } = require('./seen');

const LOCAL = process.env.LOCALAPPDATA || '';
const LOCKFILE = path.join(LOCAL, 'Riot Games', 'Riot Client', 'Config', 'lockfile');
const LOGFILE = path.join(LOCAL, 'VALORANT', 'Saved', 'Logs', 'ShooterGame.log');
const POLL_MS = 5000;
const PLATFORM = Buffer.from(JSON.stringify({
  platformType: 'PC', platformOS: 'Windows',
  platformOSVersion: '10.0.19042.1.256.64bit', platformChipset: 'Unknown',
})).toString('base64');

let win, current = { status: 'waiting', msg: 'Open VALORANT to start.' };
let region = null, matchId = null, busy = false, clientVersion = null;
const agents = {}, maps = {}, weapons = {}, skinIdx = new Map(), mmrCache = new Map(), statsCache = new Map();
const seen = createSeen();
let selfId = null;                                   // your puuid, for "seen before"
let myParty = new Set();                             // puuids in your party, last time Riot told us

/* ---------- helpers ---------- */
function request(url, { method = 'GET', headers = {}, body, insecure = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method,
      headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      rejectUnauthorized: !insecure, timeout: 12000,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function limiter(n) {
  let active = 0; const q = [];
  const next = () => {
    if (active >= n || !q.length) return;
    active++; const { fn, res, rej } = q.shift();
    fn().then(res, rej).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
const limit = limiter(5);

const TIER_NAMES = ['Iron', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Diamond', 'Ascendant', 'Immortal'];
function tierName(t) {
  if (t === 27) return 'Radiant';
  if (t < 3) return 'Unranked';
  return `${TIER_NAMES[Math.floor((t - 3) / 3)]} ${((t - 3) % 3) + 1}`;
}
const TIER_SET = '03621f52-342b-cf4e-4f86-9350a49c6d04';
const tierIcon = (t) => (t >= 3 ? `https://media.valorant-api.com/competitivetiers/${TIER_SET}/${t}/largeicon.png` : null);
const rankObj = (t) => ({ tier: t, name: tierName(t), icon: tierIcon(t) });
// act labels (E9A3, V26A5) built the same way as the website
const seasonLabels = {};
let curAct = null;                                  // { id, start } newest act that has already started
const prettyAct = (sh) => { const m = /^e(\d+)a(\d+)$/i.exec(sh); if (!m) return sh.toUpperCase(); const e = +m[1]; return e >= 10 ? `V${e + 15}A${m[2]}` : `E${e}A${m[2]}`; };

function push(s) {
  current = s;
  if (win && !win.isDestroyed()) win.webContents.send('state', s);
  queueSend();
}

/* ---------- static assets (agent + rank icons) ---------- */
async function loadAssets() {
  try {
    const a = await request('https://valorant-api.com/v1/agents?isPlayableCharacter=true');
    for (const x of a.json.data) agents[x.uuid.toLowerCase()] = { name: x.displayName, icon: x.displayIcon };
    const mp = await request('https://valorant-api.com/v1/maps');
    for (const x of mp.json.data) if (x.mapUrl) maps[x.mapUrl.toLowerCase()] = { name: x.displayName, art: x.listViewIcon || x.splash || null };
    const se = await request('https://valorant-api.com/v1/seasons');
    for (const x of se.json.data) {
      const m = /Season_Episode(V?)(\d+)(?:-\d+)?_Act(\d+)/i.exec(x.assetPath || '');
      if (x.parentUuid && m) {
        seasonLabels[x.uuid.toLowerCase()] = m[1].toUpperCase() === 'V' ? `V${m[2]}A${m[3]}` : prettyAct(`e${m[2]}a${m[3]}`);
        const start = Date.parse(x.startTime);
        if (start <= Date.now() && (!curAct || start > curAct.start)) curAct = { id: x.uuid.toLowerCase(), start };
      }
    }
    const v = await request('https://valorant-api.com/v1/version');
    clientVersion = v.json.data.riotClientVersion;
  } catch (e) { console.error('asset load failed', e.message); }
  if (!skinIdx.size) await loadSkins();
  if (!buddyIdx.size) await loadCosmetics();
}

/* ---------- weapon skins (for match loadouts) ---------- */
// /v1/weapons returns every weapon with its skins, levels and chromas nested inside. Riot's loadout sockets can hold the skin id, the level id
// or the chroma id depending on the item, so all three ids point at the same entry: { n: skin name, i: icon, std: default skin }.
async function loadSkins() {
  try {
    const r = await request('https://valorant-api.com/v1/weapons');
    for (const w of r.json.data) {
      weapons[w.uuid.toLowerCase()] = w.displayName;
      for (const sk of w.skins || []) {
        const std = /^standard /i.test(sk.displayName) || /^random favorite/i.test(sk.displayName);
        const base = sk.displayIcon || sk.levels?.[0]?.displayIcon || sk.chromas?.[0]?.fullRender || null;
        skinIdx.set(sk.uuid.toLowerCase(), { n: sk.displayName, i: base, std });
        for (const lv of sk.levels || []) skinIdx.set(lv.uuid.toLowerCase(), { n: sk.displayName, i: lv.displayIcon || base, std });
        // a chroma (colour variant) gets its own icon, but keeps the skin's name
        for (const ch of sk.chromas || []) skinIdx.set(ch.uuid.toLowerCase(), { n: sk.displayName, i: ch.displayIcon || ch.fullRender || base, std });
      }
    }
  } catch (e) { console.error('skin load failed', e.message); }
}

// buddies (gun charms), sprays + flex (the expression wheel), player cards and titles: for the full loadout view.
// valorant-api.com is the same source as the skins. Every id (a buddy and each of its levels, a spray and its levels) points at one icon.
const buddyIdx = new Map(), exprIdx = new Map(), cardIdx = new Map(), titleIdx = new Map();
async function loadCosmetics() {
  const get = async (n) => { try { return (await request('https://valorant-api.com/v1/' + n)).json?.data || []; } catch (e) { console.error('cosmetics failed', n, e.message); return []; } };
  const [buddies, sprays, flex, cards, titles] = await Promise.all(['buddies', 'sprays', 'flex', 'playercards', 'playertitles'].map(get));
  for (const b of buddies) {
    buddyIdx.set(b.uuid.toLowerCase(), b.displayIcon || b.levels?.[0]?.displayIcon || null);
    for (const lv of b.levels || []) buddyIdx.set(lv.uuid.toLowerCase(), lv.displayIcon || b.displayIcon || null);
  }
  for (const s of sprays) {
    const ic = s.fullTransparentIcon || s.displayIcon || s.levels?.[0]?.displayIcon || null;
    exprIdx.set(s.uuid.toLowerCase(), ic);
    for (const lv of s.levels || []) exprIdx.set(lv.uuid.toLowerCase(), lv.displayIcon || ic);
  }
  for (const f of flex) exprIdx.set(f.uuid.toLowerCase(), f.displayIcon || null);
  for (const c of cards) cardIdx.set(c.uuid.toLowerCase(), c.largeArt || c.wideArt || c.displayIcon || null);
  for (const t of titles) if (t.titleText) titleIdx.set(t.uuid.toLowerCase(), t.titleText);
}

/* ---------- local Riot Client ---------- */
async function getAuth() {
  const [, , port, password] = fs.readFileSync(LOCKFILE, 'utf8').split(':');
  const basic = 'Basic ' + Buffer.from('riot:' + password).toString('base64');
  const r = await request(`https://127.0.0.1:${port}/entitlements/v1/token`, { headers: { Authorization: basic }, insecure: true });
  if (r.status !== 200) throw new Error('local auth failed');
  return { token: r.json.accessToken, ent: r.json.token, puuid: r.json.subject };
}
const REGION_MAP = {
  na: { region: 'na', shard: 'na' }, eu: { region: 'eu', shard: 'eu' }, ap: { region: 'ap', shard: 'ap' },
  kr: { region: 'kr', shard: 'kr' }, latam: { region: 'latam', shard: 'na' }, br: { region: 'br', shard: 'na' },
};
function getRegion() {
  if (settings.region !== 'auto' && REGION_MAP[settings.region]) return REGION_MAP[settings.region];
  if (region) return region;
  try {
    const log = fs.readFileSync(LOGFILE, 'utf8');
    const m = log.match(/https:\/\/glz-([a-z0-9]+)-1\.([a-z0-9]+)\.a\.pvp\.net/);
    if (m) region = { region: m[1], shard: m[2] };
  } catch {}
  return region;
}
async function riotHeaders(auth) {
  if (!clientVersion) await loadAssets();
  return {
    Authorization: 'Bearer ' + auth.token,
    'X-Riot-Entitlements-JWT': auth.ent,
    'X-Riot-ClientPlatform': PLATFORM,
    'X-Riot-ClientVersion': clientVersion || '',
  };
}
async function pdGet(pd, h, p) {
  for (let i = 0; i < 3; i++) {
    const r = await request(pd + p, { headers: h });
    if (r.status !== 429) return r;
    await sleep(1500 * (i + 1));
  }
  return { status: 429, json: null };
}

/* ---------- rank + stats ---------- */
// Lookups are cached with an expiry. A failed or rate limited lookup is never cached (it used to show up as "unranked" for the rest of the session).
const MMR_TTL = 5 * 60 * 1000, STATS_TTL = 10 * 60 * 1000;
const fresh = (e, ttl) => e && Date.now() - e.t < ttl;
async function getMMR(pd, h, puuid) {
  const hit = mmrCache.get(puuid);
  if (fresh(hit, MMR_TTL)) return hit.v;
  const r = await limit(() => pdGet(pd, h, `/mmr/v1/players/${puuid}`));
  if (r.status !== 404 && (r.status !== 200 || !r.json)) throw new Error(`rank lookup failed (${r.status})`);
  const j = r.json || {};
  const lcu = j.LatestCompetitiveUpdate;
  const seasons = j.QueueSkills?.competitive?.SeasonalInfoBySeasonID || {};
  let peak = 0, peakSeason = '';
  for (const [sid, s] of Object.entries(seasons)) for (const t of Object.keys(s.WinsByTier || {})) if (+t > peak) { peak = +t; peakSeason = sid; }
  const cur = lcu ? seasons[lcu.SeasonID] : null;
  const out = {
    tier: lcu?.TierAfterUpdate ?? 0,
    rr: lcu?.RankedRatingAfterUpdate ?? null,
    peak,
    peakAct: seasonLabels[peakSeason.toLowerCase()] || '',
    last: lcu?.RankedRatingEarned ?? null,
    actWins: cur?.NumberOfWins ?? null,
    actGames: cur?.NumberOfGames ?? null,
  };
  mmrCache.set(puuid, { t: Date.now(), v: out });
  return out;
}
/* ---------- match records (disk cache) ---------- */
// A finished match never changes, so each one is read from Riot once and kept as a tiny record for all 10 players
// (kills, deaths, score, damage, headshots, shots, won). Records live in userData/matchrecs.json, so stats for people
// you have seen before (and your own games) are instant, and a lobby only needs the matches it has not seen.
const recs = new Map();                              // matchId -> { t, r (rounds), p: { puuid: [k, d, score, dmg, hs, shots, won] } }
let recDirty = false;
const recFile = () => path.join(app.getPath('userData'), 'matchrecs.json');
function loadRecs() { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(recFile(), 'utf8')))) recs.set(k, v); } catch {} }
function saveRecs() {
  seen.save();
  if (!recDirty) return; recDirty = false;
  try {
    if (recs.size > 6000) {                          // keep the newest 6000 matches
      const keep = [...recs.entries()].sort((a, b) => b[1].t - a[1].t).slice(0, 6000);
      recs.clear(); keep.forEach(([k, v]) => recs.set(k, v));
    }
    fs.writeFileSync(recFile(), JSON.stringify(Object.fromEntries(recs)));
  } catch {}
}
function compact(det) {
  const won = {}; (det.teams || []).forEach((t) => { won[t.teamId] = !!t.won; });
  const acc = {};
  for (const pl of det.players || []) acc[pl.subject] = [pl.stats?.kills || 0, pl.stats?.deaths || 0, pl.stats?.score || 0, 0, 0, 0, won[pl.teamId] ? 1 : 0, pl.teamId || '', String(pl.characterId || '').toLowerCase()];
  for (const rd of det.roundResults || []) for (const ps of rd.playerStats || []) {
    const a = acc[ps.subject]; if (!a) continue;
    for (const dm of ps.damage || []) { a[3] += dm.damage || 0; a[4] += dm.headshots || 0; a[5] += (dm.headshots || 0) + (dm.bodyshots || 0) + (dm.legshots || 0); }
  }
  const s = {}; (det.teams || []).forEach((t) => { s[t.teamId] = t.roundsWon; });
  const mi = det.matchInfo || {};
  // v: 2 marks records that carry teams, agents, map and score
  return { v: 2, t: mi.gameStartMillis || 0, r: (det.roundResults || []).length, m: String(mi.mapId || '').toLowerCase(), q: mi.queueID || '', s, p: acc };
}
const inflight = new Map();
// returns the record, a { gone } marker when Riot no longer has the match, or null on a temporary failure (not cached, retried later)
function getRec(pd, h, id) {
  if (recs.has(id)) return Promise.resolve(recs.get(id));
  if (!inflight.has(id)) inflight.set(id, limit(() => pdGet(pd, h, `/match-details/v1/matches/${id}`)).then((r) => {
    if (r.status === 200 && r.json) { const c = compact(r.json); recs.set(id, c); recDirty = true; seen.addRecord(selfId, id, c); return c; }
    if (r.status === 404) { const g = { t: 0, r: 0, p: {}, gone: 1 }; recs.set(id, g); recDirty = true; return g; }
    return null;
  }, () => null).finally(() => inflight.delete(id)));
  return inflight.get(id);
}

/* ---------- stats from records ---------- */
// ranked game ids of one player, newest first. stops at `since` (ms, 0 = no limit) or after `max` games
async function getHistory(pd, h, puuid, since, max) {
  const out = [];
  for (let start = 0; out.length < max && start < 600;) {
    const want = Math.min(20, max - out.length);
    const r = await limit(() => pdGet(pd, h, `/match-history/v1/history/${puuid}?startIndex=${start}&endIndex=${start + want}&queue=competitive`));
    if (r.status !== 200) { if (!start) throw new Error(`history lookup failed (${r.status})`); break; }
    const page = r.json?.History || [];
    if (!page.length) break;
    for (const x of page) {
      const t = x.GameStartTime || 0;
      if (since && t < since) return out;
      out.push({ id: x.MatchID, t });
    }
    start += want;
  }
  return out;
}
// totals divided by totals (not an average of per-game averages), same as the website
function computeStats(puuid, ids) {
  let k = 0, d = 0, sc = 0, dmg = 0, hs = 0, shots = 0, rounds = 0, wins = 0, n = 0;
  const form = [];                                   // last results, newest first (true = win)
  for (const x of ids) {
    const rec = recs.get(x.id), a = rec && rec.p && rec.p[puuid];
    if (!a) continue;
    n++; k += a[0]; d += a[1]; sc += a[2]; dmg += a[3]; hs += a[4]; shots += a[5]; rounds += rec.r;
    if (a[6]) wins++;
    if (form.length < 5) form.push(!!a[6]);
  }
  return { n, kd: n ? (d ? k / d : k) : null, hs: shots ? hs / shots : null, acs: rounds ? sc / rounds : null, adr: rounds ? dmg / rounds : null, wins, form };
}
// quick pass: the newest 5 ranked games (this is what shows first)
async function getStats(pd, h, puuid) {
  const hit = statsCache.get(puuid);
  if (fresh(hit, STATS_TTL)) return hit.v;
  const ids = await getHistory(pd, h, puuid, 0, 5);
  await Promise.all(ids.map((x) => getRec(pd, h, x.id)));
  const out = computeStats(puuid, ids);
  if (ids.length && !out.n) throw new Error('match details unavailable');
  out.scope = 'last';
  statsCache.set(puuid, { t: Date.now(), v: out });
  return out;
}

/* ---------- widen the stats to the whole act (or last 20), in the background ---------- */
// Settings -> Stats depth. Every player is read in small turns (CHUNK matches each, round robin, 3 requests at a time) so
// the whole lobby fills in together instead of one player at a time, and the rate limit is never hammered.
const DEPTHS = { quick: 5, recent: 20, act: Infinity };
const ACT_CAP = 150;                                 // never read more than this many ranked games per player
const CHUNK = 8;
const deepQ = limiter(3);
function deepen(lv, p, pd, h) {
  const depth = DEPTHS[settings.statsDepth] ?? DEPTHS.act;
  if (!(depth > 5) || p.deepStarted) return;
  if (depth === Infinity && !curAct) return;         // act start unknown (assets did not load): stay on the quick stats
  p.deepStarted = true; p.deepening = true;
  const since = depth === Infinity ? curAct.start : 0, max = Math.min(depth, ACT_CAP);
  const st = { ids: null, pos: 0, retry: [], pass: 0 };
  const apply = () => {
    if (!lv.alive()) return;
    const ids = st.ids.slice(0, st.pos).filter((x) => !(recs.get(x.id) || {}).gone);
    const s = computeStats(p.puuid, ids);
    if (s.n) {
      s.scope = depth === Infinity ? 'act' : 'last';
      s.of = st.ids.length;                          // games that will be read in total
      s.capped = depth === Infinity && st.ids.length >= max;
      p.stats = s;
    }
    lv.push();
  };
  const turn = async () => {
    if (!lv.alive()) return false;
    try {
      if (!st.ids) { st.ids = await getHistory(pd, h, p.puuid, since, max); apply(); }
      let slice = st.ids.slice(st.pos, st.pos + CHUNK);
      if (slice.length) st.pos += slice.length;
      else if (st.retry.length && st.pass < 2) { slice = st.retry.splice(0, CHUNK); st.pass++; await sleep(4000); }   // matches Riot did not answer: try again once or twice
      if (!slice.length) return false;
      const got = await Promise.all(slice.map((x) => getRec(pd, h, x.id)));
      got.forEach((g, i) => { if (!g) st.retry.push(slice[i]); });
      apply();
      return st.pos < st.ids.length || st.retry.length > 0;
    } catch (e) { console.error('deep stats failed', e.message); return false; }
  };
  const go = () => deepQ(turn).then((more) => {
    if (more && lv.alive()) return go();
    p.deepening = false; if (lv.alive()) { if (st.ids) apply(); else lv.push(); }
  });
  go();
}


/* ---------- seen before ---------- */
const BACKFILL_HISTORY = 40;                         // your latest games, all queues
const BACKFILL_UPGRADES = 100;                       // older cached games of yours to re-read for agent, map and score
let backfilling = false;
const imported = new Set();
// records already on disk count straight away, no requests needed
function importSeen(puuid) {
  if (imported.has(puuid)) return;
  imported.add(puuid);
  for (const [id, rec] of recs) seen.addRecord(puuid, id, rec);
}
// old records lack the details. a failure or 404 never replaces the stats already cached
async function upgradeRec(pd, h, id) {
  const r = await limit(() => pdGet(pd, h, `/match-details/v1/matches/${id}`));
  if (r.status === 200 && r.json) { const c = compact(r.json); recs.set(id, c); recDirty = true; seen.addRecord(selfId, id, c); }
  else if (r.status === 404) { recs.get(id).v = 2; recDirty = true; }          // Riot no longer has it: stop asking
}
// reads your own past games in the background, one at a time so the lobby lookups keep priority
async function backfillSeen(pd, h, puuid) {
  if (backfilling) return;
  backfilling = true;
  try {
    const r = await limit(() => pdGet(pd, h, `/match-history/v1/history/${puuid}?startIndex=0&endIndex=20`));
    const older = await limit(() => pdGet(pd, h, `/match-history/v1/history/${puuid}?startIndex=20&endIndex=${BACKFILL_HISTORY}`));
    const missing = [...(r.json?.History || []), ...(older.json?.History || [])].map((x) => x.MatchID).filter((id) => id !== matchId && !recs.has(id));
    const old = [...recs].filter(([, x]) => !x.v && !x.gone && x.p[puuid]).sort((a, b) => b[1].t - a[1].t).slice(0, BACKFILL_UPGRADES).map(([id]) => id);
    let done = 0;
    for (const id of [...missing, ...old]) {
      if (selfId !== puuid) break;                   // you switched accounts
      const x = recs.get(id);
      if (x && !x.v && !x.gone) await upgradeRec(pd, h, id); else await getRec(pd, h, id);
      if (++done % 5 === 0) pushLive();
      await sleep(1200);
    }
    if (done) pushLive();
  } catch (e) { console.error('seen backfill failed', e.message); }
  finally { backfilling = false; seen.save(); }
}
// hidden players get nothing: linking them to an earlier game would undo streamer mode
function seenFor(p) {
  if (p.self || (p.hidden && !p.party)) return null;
  const s = seen.summary(selfId, p.puuid, live.id);
  if (!s) return null;
  const { agentId, m, q, ...last } = s.last, a = agents[agentId];
  return { ...s, last: { ...last, agent: a?.name || '', icon: a?.icon || null, map: maps[m]?.name || '', queue: q == null ? '' : queueName(q) } };
}

/* ---------- your party in a match ---------- */
async function getParty(glz, h, puuid) {
  const me = await request(`${glz}/parties/v1/players/${puuid}`, { headers: h });
  if (me.status !== 200 || !me.json?.CurrentPartyID) return null;
  const r = await request(`${glz}/parties/v1/parties/${me.json.CurrentPartyID}`, { headers: h });
  return r.status === 200 && Array.isArray(r.json?.Members) ? r.json.Members.map((x) => x.Subject) : null;
}
function markParty(players) {
  for (const p of players) p.party = !p.self && myParty.has(p.puuid);
}
async function fillNames(pd, h, players) {
  const ids = players.filter((p) => !p.name && (p.self || p.party || !p.hidden)).map((p) => p.puuid);
  if (!ids.length) return;
  try {
    const r = await request(`${pd}/name-service/v2/players`, { method: 'PUT', headers: h, body: ids });
    for (const n of Array.isArray(r.json) ? r.json : []) {
      const p = players.find((x) => x.puuid === n.Subject);
      if (p) p.name = `${n.GameName}#${n.TagLine}`;
    }
  } catch (e) { console.error('name lookup failed', e.message); }
}
// asks Riot who is in your party. if it does not answer, the party seen on the lobby screen is kept and this is tried again on the next poll
async function refreshParty(lv, h) {
  if (lv.partyOk || lv.partyBusy) return;
  lv.partyBusy = true;
  try {
    const ids = await getParty(lv.glz, h, selfId);
    if (ids && lv.alive()) {
      lv.partyOk = true;
      ids.forEach((id) => myParty.add(id));        // added, not replaced: a friend who leaves mid-match still queued with you
      markParty(lv.players);
      await fillNames(lv.pd, h, lv.players);
      if (lv.alive()) lv.push();
    }
  } catch (e) { console.error('party lookup failed', e.message); }
  finally { lv.partyBusy = false; }
}

/* ---------- live match ---------- */
const QUEUES = { competitive: 'Competitive', unrated: 'Unrated', swiftplay: 'Swiftplay', spikerush: 'Spike Rush', deathmatch: 'Deathmatch', hurm: 'Team Deathmatch', ggteam: 'Escalation', snowball: 'Snowball Fight', premier: 'Premier', 'premier-seasonmatch': 'Premier' };
const queueName = (q) => (q ? QUEUES[String(q).toLowerCase()] || String(q).replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Custom');
let live = null;                                     // { id, pre, pd, info, players, lastRetry } for the match or agent select on screen
function pushLive() { if (live) push({ status: 'match', info: live.info, players: live.players.map((p) => ({ ...p, seen: seenFor(p) })) }); }

async function fillPlayer(lv, p, pd, h) {
  p.loading = true; p.failed = false;
  try {
    const mmr = await getMMR(pd, h, p.puuid);
    if (!lv.alive()) return;
    p.rank = rankObj(mmr.tier); p.peak = { ...rankObj(mmr.peak), act: mmr.peakAct }; p.rr = mmr.rr; p.last = mmr.last;
    p.act = mmr.actGames ? { wins: mmr.actWins, games: mmr.actGames } : null;
    lv.push();
    p.stats = await getStats(pd, h, p.puuid);
    if (lv.alive()) { lv.push(); deepen(lv, p, pd, h); }
  } catch (e) { p.failed = true; console.error('player lookup failed', e.message); }
  p.loading = false;
  if (lv.alive()) lv.push();
}

// agent shown for one player. in agent select it changes as people pick, and stays marked until they lock in
function agentOf(p, pre) {
  const a = agents[p.CharacterID?.toLowerCase()];
  if (!pre) return a || { name: 'Unknown', icon: null };
  if (!a) return { name: 'Picking agent', icon: null };
  return p.CharacterSelectionState === 'locked' ? a : { name: `${a.name} (picking)`, icon: a.icon };
}

// skins of everyone in the live match (core-game) or in your agent select (pregame): GET .../{core-game|pregame}/v1/matches/{id}/loadouts
// https://valapidocs.techchrism.me/endpoint/current-game-loadouts . Same endpoint VALORANT rank yoinker uses. Each loadout is keyed by weapon id,
// and every weapon has "sockets"; the skin sockets below hold the skin, skin level and chroma ids, which are looked up in valorant-api.com (loadSkins).
// Read only. Streamer mode players are included, like in vRY.
const SOCKET = { skin: 'bcef87d6-209b-46c6-8b19-fbe40bd95abc', level: 'e7c63390-eda7-46e0-bb7a-a6abdacd2433', chroma: '3ad1b2b2-acdb-4524-852f-954a76ddae0a', charm: '77258665-71d1-4623-bc72-44db9bd5b3b3', charmLevel: 'dd3bf334-87f3-40bd-b043-682a57a8dc3a' };
// expression wheel order: pre-round, mid-round, post-round spray, then the flex
const SPRAY_ORDER = ['0814b2fe-4512-60a4-5288-1fbdcec6ca48', '04af080a-4071-487b-61c0-5b9c0cfaac74', '5863985e-43ac-b05d-cb2d-139e72970014', '7cdc908e-4f69-9140-a604-899bd879eed1'];
function readSprays(lo) {
  let sel = (lo.Expressions?.AESSelections || []).map((x) => ({ s: x.SocketID, a: x.AssetID }));
  if (!sel.some((x) => exprIdx.get(String(x.a || '').toLowerCase()))) sel = (lo.Sprays?.SpraySelections || []).map((x) => ({ s: x.SocketID, a: x.SprayID }));   // older shape
  const rank = (s) => { const i = SPRAY_ORDER.indexOf(String(s || '').toLowerCase()); return i < 0 ? 9 : i; };
  return sel.sort((a, b) => rank(a.s) - rank(b.s)).slice(0, 4).map((x) => exprIdx.get(String(x.a || '').toLowerCase()) || null);
}
function readLoadout(items) {
  const out = [];
  for (const [wid, it] of Object.entries(items || {})) {
    const wname = weapons[wid.toLowerCase()];
    if (!wname) continue;                                              // not a weapon we know (e.g. a new one before valorant-api has it)
    const sk = it?.Sockets || {};
    const id = (k) => String(sk[SOCKET[k]]?.Item?.ID || '').toLowerCase();
    const skin = skinIdx.get(id('skin')) || skinIdx.get(id('level'));
    const look = skinIdx.get(id('chroma')) || skin;                    // chroma icon first, so colour variants show the right colour
    const buddy = buddyIdx.get(id('charmLevel')) || buddyIdx.get(id('charm')) || null;
    out.push({ weapon: wname, skin: skin ? skin.n : 'Unknown skin', icon: look ? look.i : null, std: skin ? skin.std : true, buddy });
  }
  return out;
}
async function fillLoadouts(lv, glz, h, id, pre) {
  if (!skinIdx.size) await loadSkins();
  if (!buddyIdx.size) await loadCosmetics();
  const tries = pre ? 10 : 4;                                            // agent select: the loadouts can take a moment to be valid
  for (let i = 0; i < tries && lv.alive(); i++) {
    try {
      const r = await request(`${glz}/${pre ? 'pregame' : 'core-game'}/v1/matches/${id}/loadouts`, { headers: h });
      const list = r.json?.Loadouts;
      if (r.status === 200 && Array.isArray(list) && list.length && r.json.LoadoutsValid !== false) {
        for (const l of list) {
          const lo = l.Loadout || l;                                     // core-game wraps each one as { CharacterID, Loadout }
          const p = lv.players.find((x) => x.puuid === lo.Subject);
          if (p) { p.loadout = readLoadout(lo.Items); p.sprays = readSprays(lo); }
        }
        if (lv.alive()) lv.push();
        return;
      }
    } catch (e) { console.error('loadouts failed', e.message); }
    await sleep(pre ? 3000 : 3000 * (i + 1));                           // not ready yet or rate limited: try again
  }
}

// pre = true builds the agent select lobby (your team only), otherwise the live match
// player card, title and account level from the match's PlayerIdentity. The level stays out when the player hides it
function identityOf(pi) {
  if (!pi) return null;
  return { card: cardIdx.get(String(pi.PlayerCardID || '').toLowerCase()) || null, title: titleIdx.get(String(pi.PlayerTitleID || '').toLowerCase()) || '', level: pi.HideAccountLevel ? null : (Number.isFinite(pi.AccountLevel) ? pi.AccountLevel : null) };
}
async function buildMatch(reg, auth, h, id, pre = false) {
  if (!cardIdx.size) await loadCosmetics();
  const glz = `https://glz-${reg.region}-1.${reg.shard}.a.pvp.net`;
  const pd = `https://pd.${reg.shard}.a.pvp.net`;
  const m = await request(`${glz}/${pre ? 'pregame' : 'core-game'}/v1/matches/${id}`, { headers: h });
  const list = pre ? m.json?.AllyTeam?.Players : m.json?.Players;
  if (m.status !== 200 || !Array.isArray(list)) throw new Error(`match lookup failed (${m.status})`);
  const me = list.find((p) => p.Subject === auth.puuid);
  if (!me) throw new Error('you are not in this match');
  const players = list.map((p) => ({
    puuid: p.Subject,
    ally: pre || p.TeamID === me.TeamID,
    self: p.Subject === auth.puuid,
    hidden: !!p.PlayerIdentity?.Incognito,
    identity: identityOf(p.PlayerIdentity),
    agent: agentOf(p, pre),
    name: null, rank: null, peak: null, stats: null, rr: null, act: null, loading: true, failed: false,
  }));
  const mp = maps[String(m.json.MapID || '').toLowerCase()];
  const info = { map: mp?.name || '', art: mp?.art || null, queue: queueName(pre ? m.json.QueueID : m.json.MatchmakingData?.QueueID), pregame: pre };
  // Names: players who are not hidden, plus your own party
  markParty(players);
  await fillNames(pd, h, players);
  const lv = { id, pre, pd, glz, info, players, lastRetry: Date.now(), push: pushLive };
  lv.alive = () => live === lv;
  live = lv;
  matchId = id;                                      // only set once the match really loaded, so a failed attempt is retried on the next poll
  if (!pre) seen.addLive(selfId, id, {
    t: Date.now(), m: String(m.json.MapID || '').toLowerCase(), q: m.json.MatchmakingData?.QueueID || '',
    players: list.map((p) => ({ puuid: p.Subject, agentId: String(p.CharacterID || '').toLowerCase(), ally: p.TeamID === me.TeamID })),
  });
  pushLive();
  refreshParty(lv, h);
  players.forEach((p) => fillPlayer(live, p, pd, h)); // rank + stats fill in the background; polling keeps running
  fillLoadouts(lv, glz, h, id, pre);                   // skins, in the background
  backfillSeen(pd, h, auth.puuid);                     // picks up the games played since last time
}

// retry players whose rank / stats lookup failed (rate limit), at most every 20s
function retryFailed(h) {
  if (live) refreshParty(live, h);
  const bad = live ? live.players.filter((p) => p.failed && !p.loading) : [];
  if (bad.length && Date.now() - live.lastRetry > 20000) { live.lastRetry = Date.now(); bad.forEach((p) => fillPlayer(live, p, live.pd, h)); }
}

// agent select. returns false when you are not in one
async function updatePregame(reg, auth, h) {
  const glz = `https://glz-${reg.region}-1.${reg.shard}.a.pvp.net`;
  const pr = await request(`${glz}/pregame/v1/players/${auth.puuid}`, { headers: h });
  if (pr.status !== 200 || !pr.json?.MatchID) {
    return !!(live && live.pre && pr.status !== 404);           // temporary errors keep agent select on screen
  }
  const id = pr.json.MatchID;
  if (id !== matchId || !live?.pre) {
    party = null;
    await buildMatch(reg, auth, h, id, true);
    return true;
  }
  // same agent select: only the picks change
  const lv = live, m = await request(`${glz}/pregame/v1/matches/${id}`, { headers: h });
  if (live !== lv) return true;
  let changed = false;
  for (const x of m.json?.AllyTeam?.Players || []) {
    const p = lv.players.find((y) => y.puuid === x.Subject), agent = agentOf(x, true);
    if (p && p.agent.name !== agent.name) { p.agent = agent; changed = true; }
  }
  if (changed) pushLive();
  retryFailed(h);
  return true;
}

/* ---------- home screen: your party ---------- */
let party = null;                                    // { players, queue, state, size, push, alive }
function pushHome() {
  const s = { status: 'idle', msg: 'No live match. Players appear once the game starts.' };
  if (party) s.party = { queue: party.queue, state: party.state, since: party.since, players: party.players.map((p) => ({ ...p })) };
  if (JSON.stringify(s) !== JSON.stringify(current)) push(s);   // only redraw when something changed
}
async function updateHome(reg, auth, h) {
  const glz = `https://glz-${reg.region}-1.${reg.shard}.a.pvp.net`;
  const pd = `https://pd.${reg.shard}.a.pvp.net`;
  let data = null;
  try {
    const me = await request(`${glz}/parties/v1/players/${auth.puuid}`, { headers: h });
    if (me.status === 200 && me.json?.CurrentPartyID) {
      const r = await request(`${glz}/parties/v1/parties/${me.json.CurrentPartyID}`, { headers: h });
      if (r.status === 200 && Array.isArray(r.json?.Members)) data = r.json;
    }
    if (!data) { if (me.status === 404) { party = null; myParty.clear(); } return pushHome(); }   // temporary errors keep the last party on screen
  } catch (e) { console.error('party lookup failed', e.message); return pushHome(); }

  if (!party) { const lv = { players: [], push: pushHome }; lv.alive = () => party === lv; party = lv; }
  const lv = party;
  myParty = new Set(data.Members.map((x) => x.Subject));
  lv.queue = queueName(data.MatchmakingData?.QueueID);
  lv.state = data.State === 'MATCHMAKING' ? 'In queue' : 'In lobby';
  lv.since = data.State === 'MATCHMAKING' ? Date.parse(data.QueueEntryTime) || 0 : 0;   // for the queue timer
  // members who were already there keep their loaded rank and stats
  lv.players = data.Members.map((m) => {
    const p = lv.players.find((x) => x.puuid === m.Subject) || { puuid: m.Subject, ally: true, self: m.Subject === auth.puuid, hidden: false, name: null, rank: null, peak: null, stats: null, rr: null, act: null, loading: false, failed: false };
    const id = m.PlayerIdentity || {};
    const sub = [m.IsOwner ? 'Leader' : '', id.AccountLevel && !id.HideAccountLevel ? `Level ${id.AccountLevel}` : ''].filter(Boolean).join(' · ');
    p.agent = { name: sub || 'In party', icon: /^[0-9a-f-]{36}$/i.test(id.PlayerCardID || '') ? `https://media.valorant-api.com/playercards/${id.PlayerCardID}/smallart.png` : null };
    return p;
  });
  // names of your own party (the game shows these to you too)
  const unnamed = lv.players.filter((p) => !p.name).map((p) => p.puuid);
  if (unnamed.length) {
    try {
      const r = await request(`${pd}/name-service/v2/players`, { method: 'PUT', headers: h, body: unnamed });
      for (const n of Array.isArray(r.json) ? r.json : []) {
        const p = lv.players.find((x) => x.puuid === n.Subject);
        if (p) p.name = `${n.GameName}#${n.TagLine}`;
      }
    } catch (e) { console.error('name lookup failed', e.message); }
  }
  pushHome();
  lv.players.filter((p) => !p.loading && (!p.rank || p.failed)).forEach((p) => fillPlayer(lv, p, pd, h));
}

async function poll() {
  if (busy) return;
  busy = true;
  try {
    let auth;
    try { auth = await getAuth(); }
    catch { region = null; matchId = null; live = null; party = null; return push({ status: 'waiting', msg: 'Open VALORANT to start.' }); }
    const reg = getRegion();
    if (!reg) return push({ status: 'waiting', msg: 'Waiting for VALORANT to finish launching.' });
    const h = await riotHeaders(auth);
    if (selfId !== auth.puuid) {
      selfId = auth.puuid;
      myParty.clear();
      importSeen(selfId);
      backfillSeen(`https://pd.${reg.shard}.a.pvp.net`, h, selfId);
    }
    const glz = `https://glz-${reg.region}-1.${reg.shard}.a.pvp.net`;
    // live match first, then agent select, then the party screen
    const pr = await request(`${glz}/core-game/v1/players/${auth.puuid}`, { headers: h });
    if (pr.status !== 200 || !pr.json?.MatchID) {
      if (await updatePregame(reg, auth, h)) return;
      matchId = null; live = null;
      return await updateHome(reg, auth, h);
    }
    // agent select can have the same id as the match it turns into, so check which one is on screen too
    if (pr.json.MatchID === matchId && !live?.pre) return retryFailed(h);
    party = null;
    await buildMatch(reg, auth, h, pr.json.MatchID);
    if (settings.autoShow && win && !win.isDestroyed() && !win.isVisible()) win.showInactive();
  } catch (e) {
    push({ status: 'error', msg: e.message });
  } finally { busy = false; }
}

/* ---------- send the live match to your website (api/live.js) ---------- */
// Posts the current state to <Website URL>/api/live (throttled, plus a heartbeat every 30s) so live.html on your site can show the lobby.
// Only fields the site needs are sent. Hidden players stay hidden: no name, same as in this app.
let sendTimer = null, siteStatus = { ok: null, msg: '' };
function livePayload() {
  const s = current || {}, reg = getRegion();
  return {
    status: s.status || 'waiting', region: reg ? reg.region : '', info: s.info || null,
    players: (s.players || []).map((p) => ({
      puuid: p.puuid, ally: !!p.ally, self: !!p.self, hidden: !!p.hidden, failed: !!p.failed,
      agent: { name: p.agent?.name || '', icon: p.agent?.icon || null },
      name: p.hidden && !p.self ? null : p.name,
      rank: p.rank ? { tier: p.rank.tier, name: p.rank.name } : null,
      peak: p.peak ? { tier: p.peak.tier, name: p.peak.name, act: p.peak.act } : null,
      rr: p.rr, last: p.last, act: p.act,
      loadout: p.loadout ? p.loadout.map((x) => ({ weapon: x.weapon, skin: x.skin, icon: x.icon, std: !!x.std, buddy: x.buddy || null })) : null,
      identity: p.identity || null, sprays: p.sprays || null,
      stats: p.stats ? { kd: p.stats.kd, hs: p.stats.hs, acs: p.stats.acs, adr: p.stats.adr, form: p.stats.form, n: p.stats.n, scope: p.stats.scope } : null,
    })),
  };
}
function setSiteStatus(ok, msg) {
  siteStatus = { ok, msg };
  if (win && !win.isDestroyed()) win.webContents.send('site', siteStatus);
}
function queueSend() {
  if (sendTimer || !settings.sendLive || !settings.siteUrl) return;
  sendTimer = setTimeout(async () => {
    sendTimer = null;
    try {
      const u = new URL('/api/live', settings.siteUrl);
      if (!/^https?:$/.test(u.protocol)) return setSiteStatus(false, 'Website URL must start with http(s)://');
      const r = await fetch(u.toString(), {
        method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', ...(settings.accessCode ? { 'x-access': settings.accessCode } : {}) },
        body: JSON.stringify(livePayload()),
      });
      if (r.ok) setSiteStatus(true, 'Sending to your website');
      else if (r.status === 401) setSiteStatus(false, 'Website says the access code is wrong');
      else if (r.status === 404) setSiteStatus(false, 'api/live.js is not deployed on that site yet');
      else setSiteStatus(false, 'Website answered ' + r.status);
    } catch (e) { setSiteStatus(false, 'Could not reach the website'); }
  }, 1200);
}

/* ---------- auto update (installer build only) ---------- */
// Needs the GitHub repo in package.json -> build.publish. Checks at start and every 15 minutes, downloads in the background, then shows an Update button.
let updater = null, update = { state: '', version: '', pct: 0, checking: false, msg: '' };   // state: '' | 'downloading' | 'ready'
function setUpdate(patch) {
  update = { ...update, ...patch };
  if (win && !win.isDestroyed()) win.webContents.send('update', update);
}
function installUpdate() {
  if (!updater || update.state !== 'ready') return;
  quitting = true; saveRecs();                      // so "close to tray" does not block the restart
  updater.quitAndInstall(true, true);               // install quietly, then reopen the app
}
function checkUpdates() {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) return;   // the portable exe cannot update itself
  try {
    updater = require('electron-updater').autoUpdater;
    updater.autoDownload = true; updater.autoInstallOnAppQuit = true;
    updater.on('checking-for-update', () => setUpdate({ checking: true, msg: '' }));
    updater.on('update-not-available', () => setUpdate({ checking: false, msg: 'You are on the latest version' }));
    updater.on('update-available', (i) => setUpdate({ checking: false, state: 'downloading', version: i.version, pct: 0, msg: '' }));
    updater.on('download-progress', (p) => setUpdate({ state: 'downloading', pct: Math.round(p.percent) }));
    updater.on('update-downloaded', (i) => setUpdate({ checking: false, state: 'ready', version: i.version, msg: '' }));
    updater.on('error', (e) => { console.error('update check failed', e.message); setUpdate({ checking: false, msg: 'Could not check for updates', ...(update.state === 'downloading' ? { state: '' } : {}) }); });
    const check = () => updater.checkForUpdates().catch(() => {});
    check(); setInterval(check, 15 * 60 * 1000);
  } catch (e) { console.error('updater unavailable', e.message); }
}
// "Check for updates" button on the Updates tab
function manualCheck() {
  if (update.state === 'downloading' || update.state === 'ready' || update.checking) return;
  if (!updater) { setUpdate({ msg: process.env.PORTABLE_EXECUTABLE_DIR ? 'The portable build cannot update itself. Download the new version from GitHub' : 'Updates only work in the installed app' }); return; }
  updater.checkForUpdates().catch(() => {});
}
// release notes shown on the Updates tab, read from this app's GitHub Releases (same repo as build.publish in package.json)
// electron-builder strips the "build" section from the package.json inside the installed app, so the repo is also written here as a fallback.
// keep this in sync with build.publish in package.json
let PUB = { owner: 'crashcrashcrsh', repo: 'crashed-live' };
try { const p = require('./package.json').build.publish; const q = Array.isArray(p) ? p[0] : p; if (q && q.owner && q.repo) PUB = q; } catch {}
let relCache = { at: 0, list: [] };
async function getReleases(force) {
  if (!force && relCache.list.length && Date.now() - relCache.at < 5 * 60 * 1000) return { ok: true, list: relCache.list };
  if (!PUB.owner || !PUB.repo) return { ok: false, list: [], msg: 'No GitHub repo set in package.json' };
  try {
    const r = await fetch(`https://api.github.com/repos/${PUB.owner}/${PUB.repo}/releases?per_page=20`, { headers: { 'User-Agent': 'crashed-live', Accept: 'application/vnd.github+json' } });
    if (!r.ok) return { ok: false, list: relCache.list, msg: r.status === 403 ? 'GitHub rate limit hit. Try again later' : 'GitHub answered ' + r.status };
    const list = (await r.json()).filter((x) => !x.draft).map((x) => ({
      tag: String(x.tag_name || ''), name: String(x.name || x.tag_name || ''), date: x.published_at || x.created_at || '',
      body: String(x.body || '').slice(0, 8000), url: String(x.html_url || ''), pre: !!x.prerelease,
    }));
    relCache = { at: Date.now(), list };
    return { ok: true, list };
  } catch { return { ok: false, list: relCache.list, msg: 'Could not reach GitHub' }; }
}
function openRelease(url) {   // only ever opens this repo's github.com pages
  try { const u = new URL(url); if (u.protocol === 'https:' && u.hostname === 'github.com' && u.pathname.toLowerCase().startsWith(`/${PUB.owner}/${PUB.repo}/`.toLowerCase())) shell.openExternal(u.toString()); } catch {}
}

/* ---------- settings ---------- */
const DEFAULTS = { alwaysOnTop: false, opacity: 1, startup: false, closeToTray: true, region: 'auto', hideAlly: false, autoShow: true, siteUrl: 'https://www.crashed.cc/track-123', sendLive: true, accessCode: '', statsDepth: 'act', showLoadouts: true, bounds: null };
let settings = { ...DEFAULTS }, tray = null, quitting = false;
const ICON = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() { try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch {} }
function saveSettings() { try { fs.writeFileSync(settingsFile(), JSON.stringify(settings)); } catch {} }
function applySettings() {
  if (win && !win.isDestroyed()) {
    win.setAlwaysOnTop(!!settings.alwaysOnTop, 'floating');
    win.setOpacity(Math.min(1, Math.max(0.4, +settings.opacity || 1)));
  }
  try { app.setLoginItemSettings({ openAtLogin: !!settings.startup }); } catch {}
  buildTrayMenu();
}
function patchSettings(patch) {
  patch = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => k in DEFAULTS));
  if ('siteUrl' in patch) patch.siteUrl = String(patch.siteUrl || '').trim().slice(0, 200);
  if ('accessCode' in patch) patch.accessCode = String(patch.accessCode || '').slice(0, 100);
  if ('statsDepth' in patch && !(patch.statsDepth in DEPTHS)) delete patch.statsDepth;
  const depthChanged = 'statsDepth' in patch && patch.statsDepth !== settings.statsDepth;
  const regionChanged = 'region' in patch && patch.region !== settings.region;
  settings = { ...settings, ...patch };
  if (regionChanged) { region = null; matchId = null; party = null; }
  if (depthChanged) { matchId = null; live = null; party = null; statsCache.clear(); }   // rebuild the lobby with the new depth
  saveSettings(); applySettings();
  if (win && !win.isDestroyed()) win.webContents.send('settings', settings);
  if (regionChanged || depthChanged) poll();
  if ('siteUrl' in patch || 'accessCode' in patch || 'sendLive' in patch) { siteStatus = { ok: null, msg: '' }; queueSend(); }
}

/* ---------- tracker tab helpers ---------- */
function siteOrigin() { try { const u = new URL(settings.siteUrl); return /^https?:$/.test(u.protocol) ? u.origin : ''; } catch { return ''; } }
// the tracker page for one player on your site: <Website URL>?u=name#tag&r=region&p=puuid
function profileUrl(p) {
  try {
    const u = new URL(settings.siteUrl), reg = getRegion();
    if (!/^https?:$/.test(u.protocol) || !p || typeof p.name !== 'string' || !p.name.includes('#') || p.name.length > 40) return '';
    u.search = ''; u.hash = '';
    u.searchParams.set('u', p.name);
    if (reg) u.searchParams.set('r', reg.region);
    if (/^[0-9a-f-]{36}$/i.test(String(p.puuid || ''))) u.searchParams.set('p', p.puuid);
    return u.toString();
  } catch { return ''; }
}

/* ---------- tray + window ---------- */
function showWin() { if (!win) return; win.show(); if (win.isMinimized()) win.restore(); win.focus(); }
function buildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show tracker', click: showWin },
    { label: 'Always on top', type: 'checkbox', checked: !!settings.alwaysOnTop, click: (m) => patchSettings({ alwaysOnTop: m.checked }) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}
function createTray() {
  tray = new Tray(ICON.resize({ width: 16, height: 16 }));
  tray.setToolTip('Crashed Live');
  tray.on('click', () => (win && win.isVisible() && !win.isMinimized() ? win.hide() : showWin()));
  buildTrayMenu();
}
function createWindow() {
  const b = settings.bounds || {};
  // open large (or bigger, if you made it bigger last time), but never larger than the screen
  const area = (b.width ? screen.getDisplayMatching(b) : screen.getPrimaryDisplay()).workArea;
  const width = Math.min(area.width, Math.max(b.width || 0, 1200)), height = Math.min(area.height, Math.max(b.height || 0, 900));
  const clamp = (v, lo, hi) => (v == null ? undefined : Math.min(Math.max(v, lo), hi));
  win = new BrowserWindow({
    width, height, x: clamp(b.x, area.x, area.x + area.width - width), y: clamp(b.y, area.y, area.y + area.height - height), minWidth: 380, minHeight: 440,
    frame: false, show: false, backgroundColor: '#070707', title: 'Crashed Live', icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, webviewTag: true },
  });
  win.setMenu(null);
  // the Tracker tab is a <webview>. it may only ever load your own site (Settings -> Website URL) and gets no access to the app
  win.webContents.on('will-attach-webview', (e, prefs, params) => {
    delete prefs.preload; prefs.nodeIntegration = false; prefs.contextIsolation = true; prefs.sandbox = true;
    try { if (new URL(params.src).origin !== siteOrigin()) e.preventDefault(); } catch { e.preventDefault(); }
  });
  win.once('ready-to-show', () => { win.show(); applySettings(); });
  win.loadFile('index.html');
  let t; const keep = () => { clearTimeout(t); t = setTimeout(() => { if (!win.isDestroyed() && !win.isMinimized()) { settings.bounds = win.getBounds(); saveSettings(); } }, 500); };
  win.on('resize', keep); win.on('move', keep);
  win.on('close', (e) => { if (!quitting && settings.closeToTray) { e.preventDefault(); win.hide(); } });
}

/* ---------- app ---------- */
if (!app.requestSingleInstanceLock()) { app.quit(); }
else {
  app.on('second-instance', showWin);
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() !== 'webview') return;
    contents.setWindowOpenHandler(({ url }) => { try { if (/^https?:$/.test(new URL(url).protocol)) shell.openExternal(url); } catch {} return { action: 'deny' }; });
    contents.on('will-navigate', (ev, url) => { try { if (new URL(url).origin !== siteOrigin()) { ev.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } } catch { ev.preventDefault(); } });
  });
  app.whenReady().then(async () => {
    loadSettings(); loadRecs(); seen.load(path.join(app.getPath('userData'), 'seen.json'));
    setInterval(saveRecs, 30000);
    createWindow(); createTray();
    ipcMain.handle('get-state', () => current);
    ipcMain.handle('update:get', () => update);
    ipcMain.handle('app:info', () => ({ version: app.getVersion(), portable: !!process.env.PORTABLE_EXECUTABLE_DIR, packaged: app.isPackaged }));
    ipcMain.on('update:install', installUpdate);
    ipcMain.on('update:check', manualCheck);
    ipcMain.handle('releases:get', (_e, force) => getReleases(!!force));
    ipcMain.on('open-release', (_e, url) => openRelease(url));
    ipcMain.handle('site:get', () => siteStatus);
    ipcMain.handle('settings:get', () => settings);
    ipcMain.handle('settings:set', (_e, patch) => patchSettings(patch || {}));
    ipcMain.on('win:minimize', () => win && win.minimize());
    ipcMain.on('win:close', () => win && win.close());
    ipcMain.on('win:quit', () => { quitting = true; app.quit(); });
    ipcMain.on('refresh', () => { matchId = null; live = null; party = null; statsCache.clear(); mmrCache.clear(); poll(); });
    // open a player's profile on your own tracker site (Settings -> Website URL). only http(s) links are ever opened
    ipcMain.on('open-profile', (_e, p) => { const u = profileUrl(p); if (u) shell.openExternal(u); });   // ctrl+click: open in the browser instead
    ipcMain.handle('profile-url', (_e, p) => profileUrl(p));
    ipcMain.handle('tracker-url', () => (siteOrigin() ? settings.siteUrl : ''));
    ipcMain.on('open-external', (_e, url) => { try { if (new URL(url).origin === siteOrigin()) shell.openExternal(url); } catch {} });
    await loadAssets();
    poll(); setInterval(poll, POLL_MS);
    setInterval(queueSend, 30000);      // heartbeat so the website knows the app is still running
    checkUpdates();
  });
  app.on('before-quit', () => { quitting = true; saveRecs(); });
  app.on('window-all-closed', () => { if (quitting) app.quit(); });
}