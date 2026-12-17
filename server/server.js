'use strict';
// C3 Patrol server: login (PIN, scrypt), WebSocket event relay, SQLite storage, offline map tiles (MBTiles).
// Run: node server.js   (env: PORT, HOST, DB, WEB_ROOT, TILES_DIR, TRUST_PROXY=1 behind a TLS proxy/tunnel)
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');
const { openDb, hashPin, setUser, CALLSIGN } = require('./lib');
const { buildAAR } = require('./aar');

// On Render (RENDER is set by the platform) listen on all interfaces and trust its TLS proxy.
const ON_RENDER = !!process.env.RENDER;
const PORT = +process.env.PORT || 8080, HOST = process.env.HOST || (ON_RENDER ? '0.0.0.0' : '127.0.0.1');
const WEB_ROOT = path.resolve(process.env.WEB_ROOT || path.join(__dirname, '..', 'app', 'src', 'main', 'assets'));
const TILES_DIR = path.resolve(process.env.TILES_DIR || path.join(__dirname, 'tiles'));
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || (ON_RENDER && process.env.TRUST_PROXY !== '0');
const SESSION_MS = 7 * 864e5, MAX_EVENT = 8 * 1024 * 1024, POS_KEEP_MS = 7 * 864e5;
const APP_ORIGIN = 'https://appassets.androidplatform.net';
const extraOrigins = (process.env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

const db = openDb();
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// ---------------- Sessions ----------------
const q = {
  user: db.prepare('SELECT * FROM users WHERE name=?'),
  callsigns: db.prepare("SELECT name, role FROM users ORDER BY role='admin' DESC, name"),
  fail: db.prepare('UPDATE users SET fails=?, locked_until=? WHERE name=?'),
  okLogin: db.prepare('UPDATE users SET fails=0, locked_until=0 WHERE name=?'),
  newSess: db.prepare('INSERT INTO sessions(th,name,expires,created) VALUES(?,?,?,?)'),
  sess: db.prepare('SELECT s.name, u.role, u.see_all FROM sessions s JOIN users u ON u.name=s.name WHERE s.th=? AND s.expires>?'),
  delSess: db.prepare('DELETE FROM sessions WHERE th=?'),
  delUserSess: db.prepare('DELETE FROM sessions WHERE name=?'),
  addEvent: db.prepare('INSERT INTO events(uid,ts,recv,sender,recipient,t,body) VALUES(?,?,?,?,?,?,?) ON CONFLICT(uid) DO NOTHING RETURNING id'),
  eventsSince: db.prepare(`SELECT id, body FROM events WHERE id>? AND (? OR recipient IS NULL OR recipient='ALL' OR recipient=? OR sender=?) ORDER BY id LIMIT 200`),
  maxId: db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM events'),
  addPos: db.prepare('INSERT INTO positions(name,ts,lat,lon) VALUES(?,?,?,?)'),
  recentPos: db.prepare(`SELECT name, ts, lat, lon FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY name ORDER BY ts DESC) rn
     FROM positions WHERE ts>?) WHERE rn<=80 ORDER BY ts`),
  markOwner: db.prepare('SELECT owner, kind FROM marks WHERE id=?'),
  setMark: db.prepare('INSERT INTO marks(id,owner,kind) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING'),
  delMark: db.prepare('DELETE FROM marks WHERE id=?'),
  renameUser: db.prepare('UPDATE users SET name=? WHERE name=?'),
  delUser: db.prepare("DELETE FROM users WHERE name=? AND role='user'"),
  setSee: db.prepare("UPDATE users SET see_all=? WHERE name=? AND role='user'"),
  allEvents: db.prepare('SELECT body FROM events ORDER BY id'),
  track: db.prepare('SELECT ts, lat, lon FROM positions WHERE name=? ORDER BY ts'),
};
function session(token) {
  if (typeof token !== 'string' || token.length > 100) return null;
  return q.sess.get(sha(token), Date.now()) || null;
}

// ---------------- Rate limiting ----------------
const ipHits = new Map(); // FAILED login attempts per IP: [count, windowStart] (phones often share one IP)
function ipAllowed(ip) { const h = ipHits.get(ip); return !h || Date.now() - h[1] > 10 * 6e4 || h[0] < 30; }
function ipFailed(ip) {
  const now = Date.now(), h = ipHits.get(ip);
  if (!h || now - h[1] > 10 * 6e4) ipHits.set(ip, [1, now]); else h[0]++;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of ipHits) if (now - v[1] > 10 * 6e4) ipHits.delete(k); }, 6e4).unref();
setInterval(() => {
  db.prepare('DELETE FROM positions WHERE ts<?').run(Date.now() - POS_KEEP_MS);
  db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
}, 36e5).unref();

// ---------------- Event validation ----------------
// Every event is rebuilt from known fields only; sender and role always come from the session.
const STATUS = ['Moving', 'Halted', 'In contact', 'Low supplies'], SOS = ['EVAC', 'REINFORCEMENTS'];
const ACT = ['On foot', 'Vehicle', 'Armed', 'Unknown'], DIRS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const KINDS = ['enemy', 'drone', 'ied', 'minefield', 'aed', 'medevac', 'cff'];
// MEDEVAC and call-for-fire go only to Command (and the patrol that sent them); other marks go to everyone.
const PRIVATE_KINDS = ['medevac', 'cff'];
// Recipient for a private mark event: a patrol's own event goes to Command; Command's update goes to the owning patrol
// (admins receive everything anyway).
// Patrol's private marks go patrol <-> Command. Marks Command places itself (e.g. call for fire) go to every unit.
const privTo = (owner, me) => (me.role === 'admin' ? (owner !== me.name ? owner : 'ALL') : 'COMMAND');
const MGRS = /^\d{1,2}[C-X] [A-Z]{2} \d{5} \d{5}$/, ID = /^[\w.-]{1,80}$/;
const DATA_URL = /^data:[\w.+/-]{1,100}(;[\w=.,-]{1,60})*;base64,[A-Za-z0-9+/=]*$/;
const MIME = /^[\w.+/-]{1,100}(;[\w=.,-]{1,60})*$/;
class Bad extends Error {}
const need = (c, m) => { if (!c) throw new Bad(m); };
const str = (v, max, name) => { if (v == null) return ''; need(typeof v === 'string' && v.length <= max, name + ' too long'); return v; };
const ll = (p, name) => {
  need(Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180, 'bad ' + name);
  return [+p[0], +p[1]];
};
const mgrs = (v, name) => { need(typeof v === 'string' && MGRS.test(v), 'bad ' + name); return v; };
const call = (v, name) => { need(typeof v === 'string' && CALLSIGN.test(v), name + ': A-Z, 0-9, - and _ only'); return v; };
const dest = v => (v == null || v === 'ALL' ? 'ALL' : call(v, 'to'));

function clean(e, me) {
  need(e && typeof e === 'object' && !Array.isArray(e), 'bad event');
  need(typeof e.uid === 'string' && e.uid.length >= 8 && e.uid.length <= 100, 'bad uid');
  const ts = Number.isFinite(e.ts) && Math.abs(e.ts - Date.now()) < 30 * 864e5 ? Math.round(e.ts) : Date.now();
  const o = { t: e.t, uid: e.uid, ts, from: me.name, role: me.role }, admin = me.role === 'admin';
  const adminOnly = () => need(admin, 'command only');
  switch (e.t) {
    case 'pos': o.pos = ll(e.pos, 'pos'); break;
    case 'status': need(STATUS.includes(e.status), 'bad status'); o.status = e.status; break;
    case 'timer': need([0, 15, 30, 60].includes(e.min), 'bad timer'); o.min = e.min; break;
    case 'checkin': break;
    case 'msg': case 'order':
      if (e.t === 'order') adminOnly();
      o.to = dest(e.to); o.text = str(e.text, 4000, 'text');
      if (e.pos != null) { o.pos = ll(e.pos, 'pos'); o.m = mgrs(e.m, 'MGRS'); } // shared coordinates
      if (e.data != null) {
        need(typeof e.data === 'string' && e.data.length <= MAX_EVENT && DATA_URL.test(e.data), 'bad attachment');
        need(typeof e.mime === 'string' && MIME.test(e.mime), 'bad mime');
        o.data = e.data; o.mime = e.mime; o.fname = str(e.fname, 200, 'file name') || 'file';
      } else need(o.text.trim() || o.pos, 'empty message');
      break;
    case 'sitrep':
      o.to = dest(e.to); o.pos = ll(e.pos, 'pos'); o.m = mgrs(e.m, 'MGRS');
      need(/^\d{1,5}$/.test(String(e.size)), 'bad size'); o.size = String(e.size);
      need(ACT.includes(e.act) && DIRS.includes(e.dir), 'bad report'); o.act = e.act; o.dir = e.dir;
      o.notes = str(e.notes, 2000, 'notes'); break;
    case 'sos':
      need(SOS.includes(e.kind), 'bad request'); o.kind = e.kind; o.to = dest(e.to);
      o.pos = ll(e.pos, 'pos'); o.m = mgrs(e.m, 'MGRS'); break;
    case 'clear': o.who = call(e.who, 'who'); need(o.who === me.name || admin, 'command only'); break;
    case 'route': adminOnly(); o.to = dest(e.to); o.A = ll(e.A, 'A'); o.B = ll(e.B, 'B'); o.a = mgrs(e.a, 'A'); o.b = mgrs(e.b, 'B');
      // Optional road geometry and order details (Command's "move" orders).
      if (e.path != null) { need(Array.isArray(e.path) && e.path.length >= 2 && e.path.length <= 3000, 'bad route path'); o.path = e.path.map(p => ll(p, 'route point')); }
      if (e.km != null) { need(Number.isFinite(e.km) && e.km >= 0 && e.km < 10000, 'bad distance'); o.km = Math.round(e.km * 100) / 100; }
      if (e.min != null) { need(Number.isFinite(e.min) && e.min >= 0 && e.min < 100000, 'bad duration'); o.min = Math.round(e.min); }
      if (e.mode != null) { need(['foot', 'car', 'direct'].includes(e.mode), 'bad travel mode'); o.mode = e.mode; }
      o.text = str(e.text, 500, 'order'); break;
    case 'danger': adminOnly(); o.c = ll(e.c, 'center'); need(Number.isFinite(e.r) && e.r > 0 && e.r <= 50000, 'bad radius');
      o.r = Math.round(e.r); o.m = mgrs(e.m, 'MGRS'); break;
    case 'mark': {
      need(typeof e.id === 'string' && ID.test(e.id) && KINDS.includes(e.kind), 'bad mark');
      const prev = q.markOwner.get(e.id);
      need(!prev || prev.owner === me.name || admin, 'not your mark');
      need(!prev || !prev.kind || prev.kind === e.kind, 'mark type cannot change');
      o.id = e.id; o.kind = e.kind; o.by = prev ? prev.owner : me.name; o.m = mgrs(e.m, 'MGRS');
      o.to = PRIVATE_KINDS.includes(e.kind) ? privTo(o.by, me) : 'ALL';
      if (e.kind === 'minefield') {
        need(Array.isArray(e.poly) && e.poly.length >= 3 && e.poly.length <= 60, 'bad area'); o.poly = e.poly.map(p => ll(p, 'corner'));
      } else o.pos = ll(e.pos, 'pos');
      need(e.f && typeof e.f === 'object' && !Array.isArray(e.f) && Object.keys(e.f).length <= 25, 'bad form');
      o.f = {};
      for (const [k, v] of Object.entries(e.f)) { need(/^[a-z]{1,12}$/.test(k), 'bad field'); o.f[k] = str(String(v), 500, k); }
      o.text = str(e.text, 6000, 'text'); break;
    }
    case 'unmark': {
      need(typeof e.id === 'string' && ID.test(e.id), 'bad mark');
      const prev = q.markOwner.get(e.id); need(!prev || prev.owner === me.name || admin, 'not your mark'); o.id = e.id;
      o.to = prev && PRIVATE_KINDS.includes(prev.kind) ? privTo(prev.owner, me) : 'ALL'; break;
    }
    case 'team':
      adminOnly(); o.key = call(e.key, 'Callsign'); if (e.old != null) o.old = call(e.old, 'old callsign');
      need(e.data && typeof e.data === 'object', 'bad team');
      need(Number.isInteger(e.data.men) && e.data.men >= 0 && e.data.men <= 999, 'bad number of men');
      need(Array.isArray(e.data.names) && e.data.names.length <= 60, 'too many names');
      o.data = { men: e.data.men, role: str(e.data.role, 40, 'role') || 'Patrol', names: e.data.names.map(n => str(String(n), 60, 'name')), pos: ll(e.data.pos, 'pos'), see: e.data.see === true };
      if (e.pin != null && e.pin !== '') { need(/^\d{6,12}$/.test(String(e.pin)), 'PIN must be 6 to 12 digits'); o._pin = String(e.pin); }
      break;
    case 'delteam': adminOnly(); o.key = call(e.key, 'Callsign'); break;
    default: throw new Bad('unknown event type');
  }
  return o;
}

// ---------------- WebSocket ----------------
const clients = new Set();
/**
 * What a client may receive. Command: everything. A patrol: its own events and those addressed to it; other units'
 * positions, status, team records and traffic only with Command's permission (me.see). Without it, from the
 * rest of the net it gets Command's broadcasts and hazard marks (IED, enemy, minefield...), which are safety information.
 */
function canSeeEv(me, e) {
  if (me.role === 'admin' || e.from === me.name || e.to === me.name) return true;
  if (e.t === 'team' || e.t === 'delteam') return me.see || e.key === me.name || e.old === me.name;
  if (e.t === 'clear') return me.see || e.who === me.name;
  if (e.to && e.to !== 'ALL') return false;
  return me.see || e.role === 'admin' || e.t === 'mark' || e.t === 'unmark';
}
const sendJson = (ws, o) => { if (ws.readyState === 1) ws.send(typeof o === 'string' ? o : JSON.stringify(o)); };

function broadcast(e) {
  const msg = '{"k":"ev","e":[' + JSON.stringify(e) + ']}';
  for (const c of clients) {
    if (!c.me) continue;
    if (e.t === 'pos' && !c.wantPos) continue;
    if (canSeeEv(c.me, e)) sendJson(c.ws, msg);
  }
}
function kick(name) { for (const c of clients) if (c.me && c.me.name === name) c.ws.close(4001, 'logged out'); }

async function accept(c, raw) {
  let e;
  try { e = clean(raw, c.me); } catch (err) {
    if (err instanceof Bad) return sendJson(c.ws, { k: 'nack', uid: raw && raw.uid, msg: err.message });
    throw err;
  }
  const now = Date.now();
  if (e.t === 'pos') { // positions: own table, max one per second, not part of the event log
    // Keyed on the fix time, so a queue flushed after a dead zone is still stored as a trail.
    if (e.ts >= (c.lastPos || 0) + 900) { c.lastPos = e.ts; q.addPos.run(e.from, e.ts, e.pos[0], e.pos[1]); broadcast(e); }
    return sendJson(c.ws, { k: 'ack', uid: e.uid });
  }
  const pin = e._pin; delete e._pin;
  if (e.t === 'team' && e.old && e.old !== e.key && q.user.get(e.key)) return sendJson(c.ws, { k: 'nack', uid: e.uid, msg: 'That callsign already has an account' });
  let id;
  db.exec('BEGIN');
  try {
    const r = q.addEvent.get(e.uid, e.ts, now, e.from, e.to || null, e.t, '');
    if (!r) { db.exec('COMMIT'); return sendJson(c.ws, { k: 'ack', uid: e.uid }); } // duplicate from an offline retry
    id = r.id; e.seq = id; // `seq` = server order; `id` belongs to marks
    db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify(e), id);
    if (e.t === 'mark') q.setMark.run(e.id, e.by, e.kind);
    if (e.t === 'unmark') q.delMark.run(e.id);
    if (e.t === 'team' && e.old && e.old !== e.key) { const u = q.user.get(e.old); if (u && u.role === 'user') { q.renameUser.run(e.key, e.old); q.delUserSess.run(e.key); } }
    if (e.t === 'delteam') { q.delUserSess.run(e.key); q.delUser.run(e.key); }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  if (e.t === 'team' && e.old && e.old !== e.key) kick(e.key);
  if (e.t === 'team') { // visibility permission changed: store it and make that patrol's app reload with the new view
    const u = q.user.get(e.key);
    if (u && u.role === 'user' && !!u.see_all !== e.data.see) {
      q.setSee.run(e.data.see ? 1 : 0, e.key);
      // Explicit message first: some proxies do not pass custom close codes through.
      for (const x of clients) if (x.me && x.me.name === e.key) { sendJson(x.ws, { k: 'reload', msg: 'permissions changed' }); setTimeout(() => x.ws.close(4002, 'permissions changed'), 300); }
    }
  }
  if (e.t === 'delteam') kick(e.key);
  if (pin) {
    const u = q.user.get(e.key);
    if (u && u.role === 'admin') sendJson(c.ws, { k: 'nack', uid: 'pin-' + e.uid, msg: 'Cannot set a PIN for a command account here' });
    else { await setUser(db, e.key, 'user', pin); kick(e.key); log('pin set', e.key, 'by', e.from); }
  }
  sendJson(c.ws, { k: 'ack', uid: e.uid, id });
  broadcast(e);
}

function replay(c, since) {
  const admin = c.me.role === 'admin' ? 1 : 0;
  for (;;) {
    const rows = q.eventsSince.all(since, admin, c.me.name, c.me.name);
    if (!rows.length) break;
    const vis = admin || c.me.see ? rows : rows.filter(r => canSeeEv(c.me, JSON.parse(r.body)));
    if (vis.length) sendJson(c.ws, '{"k":"ev","e":[' + vis.map(r => r.body).join(',') + ']}');
    since = rows[rows.length - 1].id;
    if (rows.length < 200) break;
  }
  return since;
}

function onHello(c, m) {
  const s = session(m.token);
  if (!s) { sendJson(c.ws, { k: 'auth', ok: false }); return c.ws.close(4001, 'bad token'); }
  c.me = { name: s.name, role: s.role, see: !!s.see_all }; c.wantPos = m.pos !== false;
  let since = Number.isInteger(m.since) ? m.since : 0;
  if (since < 0) since = q.maxId.get().m;       // native client: only new events
  sendJson(c.ws, { k: 'auth', ok: true, me: c.me });
  if (c.wantPos && !m.since) {
    const p = q.recentPos.all(Date.now() - 864e5).filter(r => c.me.role === 'admin' || c.me.see || r.name === c.me.name).map(r => ({ t: 'pos', from: r.name, role: 'user', ts: r.ts, pos: [r.lat, r.lon], uid: 'p' }));
    for (let i = 0; i < p.length; i += 500) sendJson(c.ws, { k: 'ev', e: p.slice(i, i + 500) });
  }
  const last = replay(c, since);
  sendJson(c.ws, { k: 'synced', lastId: last });
}

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_EVENT + 64 * 1024 });
wss.on('connection', (ws, req) => {
  const c = { ws, me: null, alive: true, tokens: 40, refill: Date.now() };
  clients.add(c);
  const authTimer = setTimeout(() => { if (!c.me) ws.close(4001, 'no hello'); }, 10000);
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', async data => {
    let m; try { m = JSON.parse(data); } catch { return ws.close(1003, 'bad json'); }
    try {
      if (m.k === 'hello') return onHello(c, m);
      if (!c.me) return ws.close(4001, 'hello first');
      if (m.k === 'ev') {
        const now = Date.now(); c.tokens = Math.min(40, c.tokens + (now - c.refill) / 50); c.refill = now; // 20 events/s
        if (c.tokens < 1) return sendJson(ws, { k: 'nack', uid: m.e && m.e.uid, msg: 'slow down', retry: true });
        c.tokens--; return await accept(c, m.e);
      }
      if (m.k === 'ping') return sendJson(ws, { k: 'pong' });
    } catch (err) { log('error', err); sendJson(ws, { k: 'nack', uid: m.e && m.e.uid, msg: 'server error', retry: true }); }
  });
  ws.on('close', () => { clearTimeout(authTimer); clients.delete(c); });
  ws.on('error', () => {});
});
setInterval(() => { for (const c of clients) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; c.ws.ping(); } }, 30000).unref();

// ---------------- HTTP ----------------
const ipOf = req => (TRUST_PROXY && (req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())) || req.socket.remoteAddress;
const originOk = (req, o) => !o || o === APP_ORIGIN || extraOrigins.includes(o) || o === `https://${req.headers.host}` || o === `http://${req.headers.host}`;
function headers(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Map tile servers (OpenStreetMap) block requests without a Referer; send only our origin, never paths or tokens.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (TRUST_PROXY) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const o = req.headers.origin;
  if (o && originOk(req, o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition'); }
}
const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
function body(req) {
  return new Promise((ok, no) => {
    let n = 0, chunks = [];
    req.on('data', d => { n += d.length; if (n > 10240) { no(new Bad('too large')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { no(new Bad('bad json')); } });
    req.on('error', no);
  });
}
const bearer = req => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7) : null; };
const DUMMY_SALT = crypto.randomBytes(16);

async function login(req, res) {
  const ip = ipOf(req);
  if (!ipAllowed(ip)) return json(res, 429, { error: 'Too many attempts. Wait 10 minutes.' });
  const b = await body(req), name = String(b.name || '').trim().toUpperCase(), pin = String(b.pin || '');
  const u = CALLSIGN.test(name) ? q.user.get(name) : null, now = Date.now();
  if (u && u.locked_until > now) return json(res, 429, { error: `Account locked. Try again in ${Math.ceil((u.locked_until - now) / 6e4)} min.` });
  const h = await hashPin(pin, u ? u.salt : DUMMY_SALT);
  if (!u || !crypto.timingSafeEqual(h, u.hash)) {
    if (u) { const f = u.fails + 1; q.fail.run(f, f >= 5 ? now + Math.min(60, 5 * 2 ** (Math.floor(f / 5) - 1)) * 6e4 : 0, name); }
    ipFailed(ip); log('login FAIL', name, ip);
    return json(res, 401, { error: 'Wrong callsign or PIN' });
  }
  q.okLogin.run(name);
  const token = crypto.randomBytes(32).toString('base64url');
  q.newSess.run(sha(token), name, now + SESSION_MS, now);
  log('login ok', name, ip);
  json(res, 200, { token, me: { name: u.name, role: u.role } });
}

// Offline map packs: tiles/<name>.mbtiles (standard MBTiles, TMS rows).
const tileDbs = new Map();
function tileDb(name) {
  if (!/^[\w-]{1,40}$/.test(name)) return null;
  if (tileDbs.has(name)) return tileDbs.get(name);
  const f = path.join(TILES_DIR, name + '.mbtiles');
  if (!fs.existsSync(f)) return null;
  const t = new DatabaseSync(f, { readOnly: true }), meta = {};
  for (const r of t.prepare('SELECT name, value FROM metadata').all()) meta[r.name] = r.value;
  const v = { get: t.prepare('SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?'), meta };
  tileDbs.set(name, v); return v;
}
function tilesets() {
  if (!fs.existsSync(TILES_DIR)) return [];
  return fs.readdirSync(TILES_DIR).filter(f => f.endsWith('.mbtiles')).map(f => f.slice(0, -8)).map(n => {
    const m = (tileDb(n) || {}).meta || {};
    return { name: n, title: m.name || n, format: m.format || 'png', minzoom: +m.minzoom || 0, maxzoom: +m.maxzoom || 18, bounds: m.bounds ? m.bounds.split(',').map(Number) : null, attribution: m.attribution || '' };
  });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  try {
    headers(req, res);
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    if (p === '/healthz') return json(res, 200, { ok: true, clients: clients.size, rssMB: Math.round(process.memoryUsage().rss / 1048576) });
    if (p === '/api/login' && req.method === 'POST') return await login(req, res);
    if (p === '/api/logout' && req.method === 'POST') { const t = bearer(req); if (t) q.delSess.run(sha(t)); return json(res, 200, { ok: true }); }
    // Login screen picker: callsigns only (no PINs, no positions). Remove this line to hide the account list.
    if (p === '/api/callsigns' && req.method === 'GET') return json(res, 200, { callsigns: q.callsigns.all().map(u => ({ name: u.name, role: u.role })) });
    // After action report (text file). Patrols get their own; Command any team: /api/aar?team=ALPHA&tz=-120
    if (p === '/api/aar' && req.method === 'GET') {
      const s = session(bearer(req)); if (!s) return json(res, 401, { error: 'not logged in' });
      const team = s.role === 'admin' ? String(url.searchParams.get('team') || '').toUpperCase() : s.name;
      if (!CALLSIGN.test(team)) return json(res, 400, { error: 'Choose a team' });
      const tz = Math.max(-840, Math.min(840, parseInt(url.searchParams.get('tz'), 10) || 0));
      const me = { name: s.name, role: s.role, see: !!s.see_all };
      const events = q.allEvents.all().map(r => JSON.parse(r.body)).filter(e => canSeeEv(me, e));
      const txt = buildAAR({ team, events, fixes: q.track.all(team), requestedBy: s.name, tzMin: tz });
      log('aar', team, 'for', s.name);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="AAR-${team}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt"` });
      return res.end(txt);
    }
    if (p === '/api/me') { const s = session(bearer(req)); return s ? json(res, 200, { me: s }) : json(res, 401, { error: 'not logged in' }); }
    if (p === '/api/tilesets') { return session(bearer(req)) ? json(res, 200, tilesets()) : json(res, 401, { error: 'not logged in' }); }
    let m = p.match(/^\/tiles\/([\w-]+)\/(\d+)\/(\d+)\/(\d+)(\.\w+)?$/);
    if (m) {
      if (!session(url.searchParams.get('k'))) { res.writeHead(401); return res.end(); }
      const t = tileDb(m[1]); if (!t) { res.writeHead(404); return res.end(); }
      const z = +m[2], x = +m[3], y = +m[4], row = t.get.get(z, x, (1 << z) - 1 - y);
      if (!row) { res.writeHead(404, { 'Cache-Control': 'private, max-age=86400' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': t.meta.format === 'jpg' ? 'image/jpeg' : t.meta.format === 'webp' ? 'image/webp' : 'image/png', 'Cache-Control': 'private, max-age=2592000' });
      return res.end(row.tile_data);
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
    // App downloads for testers: put .apk files in server/downloads/ -> https://<server>/download/<name>.apk
    m = p.match(/^\/download\/([\w.-]+\.apk)$/);
    if (m) {
      const f = path.join(__dirname, 'downloads', m[1]);
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': `attachment; filename="${m[1]}"`, 'Content-Length': fs.statSync(f).size });
      return fs.createReadStream(f).pipe(res);
    }
    // Static web app (Command can use a desktop browser at the server address).
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    const f = path.resolve(WEB_ROOT, rel);
    if (!f.startsWith(WEB_ROOT + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(f).pipe(res);
  } catch (err) {
    if (err instanceof Bad) return json(res, 400, { error: err.message });
    log('error', err); if (!res.headersSent) json(res, 500, { error: 'server error' }); else res.end();
  }
});
server.on('upgrade', (req, sock, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws' || !originOk(req, req.headers.origin)) { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req));
});
server.listen(PORT, HOST, async () => {
  log(`C3 server on http://${HOST}:${PORT}  db=${require('./lib').DB_PATH}  web=${WEB_ROOT}`);
  // Hosts without a shell (e.g. Render free): create the command account from ADMIN_NAME / ADMIN_PIN if none exists.
  // Defaults for a test setup: COMMAND / 123456 and 10 teams with PIN 123456. Override with ADMIN_PIN,
  // SEED_TEAMS (0 = none) and SEED_PIN. Only applied to an empty database, so real data is never touched.
  const ADMIN = String(process.env.ADMIN_NAME || 'COMMAND').toUpperCase(), ADMIN_PIN = String(process.env.ADMIN_PIN || '123456');
  if (!db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) {
    try { await setUser(db, ADMIN, 'admin', ADMIN_PIN); log('created command account', ADMIN); }
    catch (e) { log('command account bootstrap failed:', e.message); }
  }
  const nTeams = Math.min(26, Math.max(0, parseInt(process.env.SEED_TEAMS ?? '10', 10) || 0)), teamPin = String(process.env.SEED_PIN || '123456');
  if (nTeams && !db.prepare("SELECT 1 FROM users WHERE role='user'").get() && !db.prepare("SELECT 1 FROM events WHERE t IN ('team','delteam')").get()) {
    const names = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO', 'FOXTROT', 'GOLF', 'HOTEL', 'INDIA', 'JULIETT', 'KILO', 'LIMA', 'MIKE',
      'NOVEMBER', 'OSCAR', 'PAPA', 'QUEBEC', 'ROMEO', 'SIERRA', 'TANGO', 'UNIFORM', 'VICTOR', 'WHISKEY', 'XRAY', 'YANKEE', 'ZULU'].slice(0, nTeams);
    try {
      for (const [i, key] of names.entries()) {
        await setUser(db, key, 'user', teamPin);
        const now = Date.now(), uid = 'seed-team-' + key, a = i * 2 * Math.PI / names.length;
        const e = { t: 'team', uid, ts: now, from: ADMIN, role: 'admin', key,
          data: { men: 4, role: 'Patrol', names: [], pos: [+(40.64 + 0.012 * Math.cos(a)).toFixed(5), +(22.94 + 0.016 * Math.sin(a)).toFixed(5)] } };
        const r = q.addEvent.get(uid, now, now, ADMIN, null, 'team', '');
        if (r) { e.seq = r.id; db.prepare('UPDATE events SET body=? WHERE id=?').run(JSON.stringify(e), r.id); }
      }
      log('created', names.length, 'teams:', names.join(' '));
    } catch (e) { log('team bootstrap failed:', e.message); }
  }
  if (!db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) log('No command account yet. Create one: node manage.js add-user COMMAND admin <6+ digit PIN>');
});
