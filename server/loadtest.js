'use strict';
// Load test: N patrol phones + 1 command, positions every 3 s, chat and alerts, for D seconds.
//   node loadtest.js [http://127.0.0.1:8080] [N=50] [D=60]      (needs COMMAND/111111; creates LT01..LTnn teams)
const WebSocket = require('ws');
const BASE = process.argv[2] || 'http://127.0.0.1:8080', N = +process.argv[3] || 50, D = (+process.argv[4] || 60) * 1000;
const post = (p, b) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };

function connect(token, onEv) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws');
    ws.on('open', () => ws.send(JSON.stringify({ k: 'hello', token, since: -1 })));
    ws.on('message', d => { const m = JSON.parse(d); if (m.k === 'synced') res(ws); if (m.k === 'ev') m.e.forEach(onEv); if (m.k === 'nack') stats.nack++; });
    ws.on('error', rej); ws.on('close', () => stats.closed++);
  });
}
const stats = { sent: 0, nack: 0, closed: 0, posLat: [], msgLat: [], recv: 0 };

(async () => {
  const C = await post('/api/login', { name: 'COMMAND', pin: '111111' });
  if (!C.token) throw new Error('COMMAND login failed: ' + JSON.stringify(C));
  const sendAt = new Map();
  const teamsUp = new Set();
  const cmd = await connect(C.token, e => { stats.recv++; if (e.t === 'team') teamsUp.add(e.key); const t0 = sendAt.get(e.uid); if (t0) (e.t === 'pos' ? stats.posLat : stats.msgLat).push(Date.now() - t0); });
  let u = 0; const ev = (ws, e) => { e.uid = 'lt-' + Date.now() + '-' + (u++); e.ts = Date.now(); sendAt.set(e.uid, Date.now()); stats.sent++; ws.send(JSON.stringify({ k: 'ev', e })); };

  const names = Array.from({ length: N }, (_, i) => 'LT' + String(i + 1).padStart(2, '0'));
  for (const n of names) { ev(cmd, { t: 'team', key: n, data: { men: 4, role: 'Infantry', names: [], pos: [40.64, 22.94] }, pin: '555555' }); await sleep(100); }
  const tw = Date.now(); while (names.some(n => !teamsUp.has(n))) { if (Date.now() - tw > 120000) throw new Error('teams not created'); await sleep(200); }
  console.log(`${N} team accounts created in ${Date.now() - tw} ms`);

  const t0 = Date.now();
  const phones = await Promise.all(names.map(async n => {
    const r = await post('/api/login', { name: n, pin: '555555' }); if (!r.token) throw new Error(n + ' login: ' + JSON.stringify(r));
    return { n, ws: await connect(r.token, () => { stats.recv++; }), pos: [40.6 + Math.random() * .1, 22.9 + Math.random() * .1] };
  }));
  console.log(`${N} phones logged in and connected in ${Date.now() - t0} ms`);

  const timers = phones.map((p, i) => setTimeout(() => {
    p.iv = setInterval(() => { p.pos = [p.pos[0] + (Math.random() - .5) * 1e-3, p.pos[1] + (Math.random() - .5) * 1e-3]; ev(p.ws, { t: 'pos', pos: p.pos }); }, 3000);
    p.iv2 = setInterval(() => ev(p.ws, Math.random() < .2
      ? { t: 'sos', kind: 'EVAC', to: 'COMMAND', pos: p.pos, m: '34T FL 12345 12345' }
      : { t: 'msg', to: 'COMMAND', text: 'status ok ' + Date.now() }), 20000 + Math.random() * 20000);
  }, i * 60));
  const orders = setInterval(() => ev(cmd, { t: 'order', to: 'ALL', text: 'all units report' }), 10000);
  await sleep(D);
  timers.forEach(clearTimeout); phones.forEach(p => { clearInterval(p.iv); clearInterval(p.iv2); }); clearInterval(orders);
  await sleep(2000);

  console.log(`events sent ${stats.sent}, received (all clients) ${stats.recv}, rejected ${stats.nack}, dropped connections ${stats.closed}`);
  console.log(`position -> command latency ms: p50 ${pct(stats.posLat, .5)}  p95 ${pct(stats.posLat, .95)}  max ${pct(stats.posLat, 1)}  (n=${stats.posLat.length})`);
  console.log(`message/alert -> command latency ms: p50 ${pct(stats.msgLat, .5)}  p95 ${pct(stats.msgLat, .95)}  max ${pct(stats.msgLat, 1)}  (n=${stats.msgLat.length})`);
  const h = await (await fetch(BASE + '/healthz')).json(); console.log('server', h);
  for (const n of names) ev(cmd, { t: 'delteam', key: n }); await sleep(1000);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
