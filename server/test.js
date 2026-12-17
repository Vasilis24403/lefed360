'use strict';
// End-to-end checks against a running server: node test.js [http://127.0.0.1:8080]
// Needs accounts COMMAND/111111 (admin) and ALPHA/222222 (user).
const WebSocket = require('ws');
const BASE = process.argv[2] || 'http://127.0.0.1:8080';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const post = (p, b, h = {}) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(b) });
const login = async (name, pin) => (await (await post('/api/login', { name, pin })).json());
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client(token, since = 0) {
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws'), got = [], acks = {}, c = { ws, got, acks };
  c.ready = new Promise((res, rej) => {
    ws.on('open', () => ws.send(JSON.stringify({ k: 'hello', token, since })));
    ws.on('message', d => { const m = JSON.parse(d);
      if (m.k === 'auth' && !m.ok) rej(new Error('auth')); if (m.k === 'synced') res();
      if (m.k === 'ev') got.push(...m.e); if (m.k === 'ack' || m.k === 'nack') acks[m.uid] = m; });
    ws.on('close', code => { c.closed = code; rej(new Error('closed ' + code)); });
  });
  let n = 0;
  c.send = e => { e.uid = e.uid || 'test-' + Date.now() + '-' + (n++) + Math.random(); e.ts = e.ts || Date.now(); ws.send(JSON.stringify({ k: 'ev', e })); return e.uid; };
  return c;
}

(async () => {
  // Login
  let r = await post('/api/login', { name: 'ALPHA', pin: '000000' }); ok(r.status === 401, 'wrong pin rejected');
  const A = await login('ALPHA', '222222'), C = await login('COMMAND', '111111');
  ok(A.token && A.me.role === 'user', 'ALPHA login'); ok(C.token && C.me.role === 'admin', 'COMMAND login');
  r = await fetch(BASE + '/api/me', { headers: { Authorization: 'Bearer ' + A.token } }); ok(r.ok, '/api/me with token');
  r = await fetch(BASE + '/api/me', { headers: { Authorization: 'Bearer nope' } }); ok(r.status === 401, '/api/me bad token');

  const a = client(A.token), c = client(C.token); await Promise.all([a.ready, c.ready]);
  const bad = client('garbage'); await bad.ready.catch(() => {}); await sleep(200); ok(bad.closed === 4001, 'ws bad token closed');

  // Team with PIN (admin) creates the BRAVO account
  let u = c.send({ t: 'team', key: 'BRAVO', data: { men: 3, role: 'Recon', names: ['x'], pos: [40.6, 22.9] }, pin: '333333' });
  await sleep(400); ok(c.acks[u] && c.acks[u].k === 'ack', 'team ack');
  ok(!JSON.stringify(a.got).includes('333333'), 'PIN never broadcast');
  const B = await login('BRAVO', '333333'); ok(B.token, 'BRAVO can log in with team PIN');
  const b = client(B.token); await b.ready;

  // Permissions
  u = a.send({ t: 'order', to: 'ALL', text: 'x' }); await sleep(200); ok(a.acks[u].k === 'nack', 'user cannot send orders');
  u = a.send({ t: 'clear', who: 'BRAVO' }); await sleep(200); ok(a.acks[u].k === 'nack', 'user cannot clear others');
  u = a.send({ t: 'delteam', key: 'BRAVO' }); await sleep(200); ok(a.acks[u].k === 'nack', 'user cannot delete teams');

  // Validation (stored XSS attempts)
  u = a.send({ t: 'sos', kind: '<img src=x onerror=alert(1)>', to: 'COMMAND', pos: [40, 22], m: '34T FL 12345 12345' }); await sleep(200); ok(a.acks[u].k === 'nack', 'bad sos kind rejected');
  u = a.send({ t: 'sos', kind: 'EVAC', to: 'COMMAND', pos: [40, 22], m: '<b>' }); await sleep(200); ok(a.acks[u].k === 'nack', 'bad MGRS rejected');
  u = a.send({ t: 'msg', to: 'COMMAND', text: '', data: 'javascript:alert(1)', mime: 'text/html', fname: 'x' }); await sleep(200); ok(a.acks[u].k === 'nack', 'javascript: attachment rejected');
  u = a.send({ t: 'mark', id: "x');alert(1);('", kind: 'ied', pos: [40, 22], m: '34T FL 12345 12345', f: {} }); await sleep(200); ok(a.acks[u].k === 'nack', 'bad mark id rejected');

  // Spoofing: from/role come from the session
  c.got.length = 0;
  u = a.send({ t: 'status', status: 'Halted', from: 'COMMAND', role: 'admin' }); await sleep(300);
  const st = c.got.find(e => e.uid === u); ok(st && st.from === 'ALPHA' && st.role === 'user', 'sender cannot be spoofed');

  // Delivery: patrol -> COMMAND message is not seen by other patrols
  b.got.length = 0; c.got.length = 0;
  u = a.send({ t: 'msg', to: 'COMMAND', text: 'private to command' }); await sleep(300);
  ok(c.got.some(e => e.uid === u), 'COMMAND gets patrol message'); ok(!b.got.some(e => e.uid === u), 'other patrol does not');
  u = c.send({ t: 'order', to: 'BRAVO', text: 'go north' }); await sleep(300);
  ok(b.got.some(e => e.uid === u), 'BRAVO gets its order'); ok(!a.got.some(e => e.uid === u), 'ALPHA does not get BRAVO order');

  // Offline queue: the same uid sent twice is stored once
  const dup = 'dup-' + Date.now(); c.got.length = 0;
  a.send({ uid: dup, t: 'checkin' }); a.send({ uid: dup, t: 'checkin' }); await sleep(300);
  ok(c.got.filter(e => e.uid === dup).length === 1, 'retry is de-duplicated');

  // Positions: live + replay on a fresh connection
  a.send({ t: 'pos', pos: [40.64, 22.94] }); await sleep(300);
  ok(c.got.some(e => e.t === 'pos' && e.from === 'ALPHA'), 'COMMAND gets ALPHA position');
  const c2 = client(C.token); await c2.ready; ok(c2.got.some(e => e.t === 'pos' && e.from === 'ALPHA'), 'positions replayed on connect');
  ok(c2.got.some(e => e.uid === u), 'history replayed on connect');
  const c3 = client(C.token, -1); await c3.ready; ok(!c3.got.some(e => e.t !== 'pos'), 'since=-1 gets no history');

  // Mark ownership
  const mid = 'ALPHA-mark-' + Date.now();
  u = a.send({ t: 'mark', id: mid, kind: 'ied', pos: [40, 22], m: '34T FL 12345 12345', f: { status: 'Suspected' } }); await sleep(200); ok(a.acks[u].k === 'ack', 'mark created');
  u = b.send({ t: 'unmark', id: mid }); await sleep(200); ok(b.acks[u].k === 'nack', 'other patrol cannot delete mark');
  u = c.send({ t: 'unmark', id: mid }); await sleep(200); ok(c.acks[u].k === 'ack', 'command can delete mark');

  // Who sees which report: MEDEVAC / call for fire -> Command only; enemy / IED / drone / minefield -> everyone
  const M = '34T FL 12345 12345', now = Date.now();
  a.got.length = 0; b.got.length = 0; c.got.length = 0;
  const med = 'ALPHA-med-' + now, cff = 'ALPHA-cff-' + now, en = 'ALPHA-en-' + now, dr = 'ALPHA-dr-' + now, mf = 'ALPHA-mf-' + now, ied2 = 'ALPHA-ied-' + now;
  a.send({ t: 'mark', id: med, kind: 'medevac', pos: [40, 22], m: M, f: { pa: '1' } });
  a.send({ t: 'mark', id: cff, kind: 'cff', pos: [40, 22], m: M, f: { wo: 'Adjust fire' } });
  a.send({ t: 'mark', id: en, kind: 'enemy', pos: [40, 22], m: M, f: { size: '5' } });
  a.send({ t: 'mark', id: dr, kind: 'drone', pos: [40, 22], m: M, f: {} });
  a.send({ t: 'mark', id: ied2, kind: 'ied', pos: [40, 22], m: M, f: {} });
  a.send({ t: 'mark', id: mf, kind: 'minefield', poly: [[40, 22], [40.001, 22], [40.001, 22.001]], m: M, f: {} });
  await sleep(500);
  const seen = (cl, id) => cl.got.some(e => e.t === 'mark' && e.id === id);
  ok(seen(c, med) && seen(c, cff), 'MEDEVAC and call for fire reach Command');
  ok(!seen(b, med) && !seen(b, cff), 'other patrols do NOT see MEDEVAC / call for fire');
  ok([en, dr, ied2, mf].every(id => seen(b, id) && seen(c, id)), 'enemy, drone, IED, minefield seen by all');
  b.got.length = 0; a.got.length = 0;
  c.send({ t: 'mark', id: med, kind: 'medevac', pos: [40, 22], m: M, f: { pa: '1', status: 'Completed' } }); await sleep(300);
  ok(seen(a, med) && !seen(b, med), 'Command closing a MEDEVAC is seen by its patrol only');
  u = a.send({ t: 'mark', id: med, kind: 'enemy', pos: [40, 22], m: M, f: {} }); await sleep(200); ok(a.acks[u].k === 'nack', 'cannot turn a MEDEVAC into a public mark');
  b.got.length = 0; c.send({ t: 'unmark', id: cff }); await sleep(300); ok(!b.got.some(e => e.id === cff), 'removing a call for fire is not shown to other patrols');
  const b2 = client(B.token); await b2.ready; ok(!b2.got.some(e => e.id === med || e.id === cff) && b2.got.some(e => e.id === en), 'history replay respects the same rules'); b2.ws.close();

  // Delete team: account removed and its socket closed
  c.send({ t: 'delteam', key: 'BRAVO' }); await sleep(500);
  ok(b.closed === 4001, 'deleted team is disconnected');
  r = await post('/api/login', { name: 'BRAVO', pin: '333333' }); ok(r.status === 401, 'deleted team cannot log in');

  // Logout revokes the token
  await post('/api/logout', {}, { Authorization: 'Bearer ' + B.token });
  // Lockout after 5 wrong PINs (uses a throwaway account would be better; ALPHA unlocks via manage.js)
  for (let i = 0; i < 5; i++) await post('/api/login', { name: 'COMMAND', pin: '999999' });
  r = await post('/api/login', { name: 'COMMAND', pin: '111111' }); ok(r.status === 429, 'account locks after 5 wrong PINs');

  // Headers / CORS
  r = await fetch(BASE + '/', { headers: { Origin: 'https://evil.example' } });
  ok(r.headers.get('x-content-type-options') === 'nosniff', 'security headers'); ok(!r.headers.get('access-control-allow-origin'), 'no CORS for foreign origin');
  r = await fetch(BASE + '/api/me', { headers: { Origin: 'https://appassets.androidplatform.net', Authorization: 'Bearer ' + A.token } });
  ok(r.headers.get('access-control-allow-origin') === 'https://appassets.androidplatform.net', 'CORS for the app');
  r = await fetch(BASE + '/..%2f..%2fserver%2flib.js'); ok(r.status === 404, 'no path traversal');

  console.log(`\n${pass} passed, ${fail} failed`);
  for (const x of [a, c, c2, c3]) x.ws.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
