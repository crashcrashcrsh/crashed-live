// Vercel serverless function: /api/live   (save this file as api/live.js next to api/val.js)
// The desktop app POSTs the current live match here, live.html GETs it. Stored in the same Upstash Redis as api/val.js
// (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, or Vercel's KV_REST_API_URL / KV_REST_API_TOKEN).
// Uses the same ACCESS_CODE as api/val.js: set it, otherwise anyone who finds the URL can read your lobby or post fake data.
// The record expires by itself after 10 minutes.

const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const ART = 'https://media.valorant-api.com/';
const REGIONS = ['na', 'eu', 'ap', 'kr', 'latam', 'br'];
const STATUS = ['match', 'idle', 'waiting', 'error'];

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function redis(cmds) {
  if (!RURL || !RTOKEN) throw new Error('redis_not_configured');
  const r = await fetch(RURL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RTOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
    signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).map(x => { if (x && x.error) throw new Error(x.error); return x && x.result; });
}

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const numOrNull = v => (typeof v === 'number' && isFinite(v) ? v : null);
const art = v => (typeof v === 'string' && v.startsWith(ART) && v.length < 300 ? v : null);

// keep only the fields the page draws, with limits, so a bad post cannot store junk
function clean(b) {
  const out = {
    status: STATUS.includes(b.status) ? b.status : 'waiting',
    region: REGIONS.includes(b.region) ? b.region : '',
    info: b.info && typeof b.info === 'object' ? { map: str(b.info.map, 40), art: art(b.info.art), queue: str(b.info.queue, 40) } : null,
    players: [],
    t: Date.now(),                       // server clock: the page compares it with the server's "now", so clock drift does not matter
  };
  (Array.isArray(b.players) ? b.players : []).slice(0, 10).forEach(p => {
    if (!p || typeof p !== 'object') return;
    const rk = p.rank && typeof p.rank === 'object' ? { tier: numOrNull(p.rank.tier) || 0, name: str(p.rank.name, 24) } : null;
    const pk = p.peak && typeof p.peak === 'object' ? { tier: numOrNull(p.peak.tier) || 0, name: str(p.peak.name, 24), act: str(p.peak.act, 10) } : null;
    const st = p.stats && typeof p.stats === 'object' ? {
      kd: numOrNull(p.stats.kd), hs: numOrNull(p.stats.hs), acs: numOrNull(p.stats.acs), adr: numOrNull(p.stats.adr),
      form: Array.isArray(p.stats.form) ? p.stats.form.slice(0, 5).map(x => !!x) : [],
    } : null;
    out.players.push({
      puuid: /^[0-9a-f-]{36}$/i.test(String(p.puuid || '')) ? p.puuid : '',
      ally: !!p.ally, self: !!p.self, hidden: !!p.hidden, failed: !!p.failed,
      agent: { name: str(p.agent && p.agent.name, 24), icon: art(p.agent && p.agent.icon) },
      name: p.hidden ? null : (typeof p.name === 'string' && p.name.includes('#') && p.name.length <= 40 ? p.name : null),
      rank: rk, peak: pk, rr: numOrNull(p.rr), last: numOrNull(p.last),
      act: p.act && typeof p.act === 'object' ? { wins: numOrNull(p.act.wins) || 0, games: numOrNull(p.act.games) || 0 } : null,
      stats: st,
    });
  });
  return out;
}

module.exports = async function handler(req, res) {
  try {
    const code = process.env.ACCESS_CODE;
    if (code && req.headers['x-access'] !== code) return send(res, 401, { error: 'access_code', message: 'wrong or missing access code' });

    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      await redis([['SET', 'live', JSON.stringify(clean(b)), 'EX', '600']]);
      return send(res, 200, { ok: true });
    }
    const raw = (await redis([['GET', 'live']]))[0];
    return send(res, 200, { status: 200, data: raw ? JSON.parse(raw) : null, now: Date.now() });
  } catch (e) {
    return send(res, 502, { error: 'store_error', message: 'live: ' + String(e && e.message || e).slice(0, 100) });
  }
};
