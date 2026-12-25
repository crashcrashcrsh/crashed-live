// "Seen before": every match you shared with someone, per account, saved in userData/seen.json.
// Kept apart from matchrecs.json because that cache is trimmed, and lobby stats lookups would push your old games out.
const fs = require('fs');

const MAX_MATCHES = 3000;                            // per account, newest kept

function createSeen() {
  let file = null, dirty = false;
  let data = {};                                     // self puuid -> match id -> { t, m (map url), q, w (your result), sc [yours, theirs], p: { puuid: [agent id, ally] } }

  function load(path) {
    file = path;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { data = {}; }
  }

  function save() {
    if (!dirty || !file) return;
    try {
      for (const [self, matches] of Object.entries(data)) {
        const all = Object.entries(matches);
        if (all.length > MAX_MATCHES) data[self] = Object.fromEntries(all.sort((a, b) => b[1].t - a[1].t).slice(0, MAX_MATCHES));
      }
      fs.writeFileSync(file + '.tmp', JSON.stringify(data));
      fs.renameSync(file + '.tmp', file);            // a crash mid-write cannot wipe the history
      dirty = false;
    } catch (e) { console.error('seen save failed', e.message); }
  }

  // newer information wins, but an empty value never replaces a known one
  function merge(self, id, next) {
    const matches = data[self] || (data[self] = {});
    const old = matches[id];
    if (old) {
      for (const k of ['m', 'q', 'w', 'sc']) if (next[k] == null || next[k] === '') next[k] = old[k];
      next.t = next.t || old.t;
      for (const [puuid, v] of Object.entries(old.p)) {
        const n = next.p[puuid];
        next.p[puuid] = n ? [n[0] || v[0], n[1] ?? v[1]] : v;
      }
      if (JSON.stringify(old) === JSON.stringify(next)) return;
    }
    matches[id] = next;
    dirty = true;
  }

  // a finished match record (see compact() in main.js). Records saved by older versions have no teams, agents or map.
  function addRecord(self, id, rec) {
    const me = self && rec && rec.p && rec.p[self];
    if (!me || rec.gone) return;
    const rows = Object.entries(rec.p);
    const decided = rows.some(([, a]) => a[6]);      // false on a draw
    const p = {};
    for (const [puuid, a] of rows) {
      if (puuid === self) continue;
      // no team stored: in a match with a winner, the same result means the same team. A draw leaves it unknown
      const ally = a[7] && me[7] ? +(a[7] === me[7]) : decided ? +(a[6] === me[6]) : null;
      p[puuid] = [a[8] || '', ally];
    }
    const other = rec.s && Object.keys(rec.s).find((team) => team !== me[7]);
    merge(self, id, {
      t: rec.t, m: rec.m || '', q: rec.q ?? null,
      w: decided ? me[6] : null,
      sc: other && rec.s[me[7]] != null ? [rec.s[me[7]], rec.s[other]] : null,
      p,
    });
  }

  // the match on screen right now, so it counts even if Riot's match details are never read
  function addLive(self, id, { t, m, q, players }) {
    if (!self) return;
    const p = {};
    for (const x of players) if (x.puuid !== self) p[x.puuid] = [x.agentId || '', x.ally ? 1 : 0];
    const known = data[self]?.[id];
    merge(self, id, { t: known ? known.t : t, m, q, w: null, sc: null, p });
  }

  // every earlier match shared with `puuid`. `exclude` is the match on screen
  function summary(self, puuid, exclude) {
    let n = 0, withYou = 0, against = 0, last = null;
    for (const [id, e] of Object.entries(data[self] || {})) {
      const v = id !== exclude && e.p[puuid];
      if (!v) continue;
      n++;
      if (v[1] === 1) withYou++; else if (v[1] === 0) against++;
      if (!last || e.t > last.t) last = { t: e.t, agentId: v[0], ally: v[1], m: e.m, q: e.q, w: e.w, sc: e.sc };
    }
    return n ? { n, with: withYou, against, last } : null;
  }

  return { load, save, addRecord, addLive, summary };
}

module.exports = { createSeen };
