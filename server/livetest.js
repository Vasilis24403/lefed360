'use strict';
// Multi-device check against a live server (e.g. Render). Plays COMMAND plus N patrol devices at once.
//   node livetest.js https://lefed360.onrender.com <COMMAND PIN> [patrols=3]
// Creates temporary teams LIVETEST1..N, checks positions, messages, orders and privacy, then deletes them.
const WebSocket = require('ws');
const [, , BASE = 'http://127.0.0.1:8080', CMD_PIN, N_ARG = '3'] = process.argv;
const N = Math.max(2, Math.min(10, +N_ARG || 3));
if (!CMD_PIN) { console.log('usage: node livetest.js <server url> <COMMAND PIN> [patrols]'); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('ok  ', m); } else { fail++; console.log('FAIL', m); } };
const until = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(100); } return false; };

async function login(name, pin) {
  const r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, pin }), signal: AbortSignal.timeout(90000) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${name} login: ${j.error || r.status}`); return j;
}
function client(token, since = Date.now()) {
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws'), got = [], acks = {}, c = { ws, got, acks };
  c.ready = new Promise((res, rej) => {
    ws.on('open', () => ws.send(JSON.stringify({ k: 'hello', token, since })));
    ws.on('message', d => { const m = JSON.parse(d);
      if (m.k === 'auth' && !m.ok) rej(new Error('auth')); if (m.k === 'synced') res();
      if (m.k === 'ev') got.push(...m.e.map(e => ({ ...e, _at: Date.now() }))); if (m.k === 'ack' || m.k === 'nack') acks[m.uid] = m; if (m.k === 'reload') c.reload = true; });
    ws.on('error', rej); ws.on('close', code => { c.closed = code; rej(new Error('closed ' + code)); });
  });
  let n = 0;
  c.send = e => { e.uid = 'live-' + Date.now() + '-' + (n++) + '-' + Math.random().toString(36).slice(2); e.ts = Date.now(); ws.send(JSON.stringify({ k: 'ev', e })); return e.uid; };
  return c;
}

(async () => {
  console.log(`Server ${BASE}, COMMAND + ${N} patrols`);
  let t = Date.now(); const up = await fetch(BASE + '/', { signal: AbortSignal.timeout(90000) }).catch(e => e);
  ok(up.ok, `server reachable (${Date.now() - t} ms${Date.now() - t > 5000 ? ', was asleep' : ''})`);

  const C = await login('COMMAND', CMD_PIN); ok(C.me.role === 'admin', 'COMMAND login');
  const cmd = client(C.token); await cmd.ready;

  const names = Array.from({ length: N }, (_, i) => 'LIVETEST' + (i + 1)), pins = {}, P = {}, tokens = {};
  try {
    for (const [i, name] of names.entries()) {
      pins[name] = String(100000 + Math.floor(Math.random() * 900000));
      const u = cmd.send({ t: 'team', key: name, data: { men: 2, role: 'Test', names: [], pos: [40.6 + i / 100, 22.9] }, pin: pins[name] });
      ok(await until(() => cmd.acks[u]) && cmd.acks[u].k === 'ack', `create team ${name}`);
    }
    for (const name of names) { const s = await login(name, pins[name]); tokens[name] = s.token; P[name] = client(s.token); }
    await Promise.all(names.map(n => P[n].ready)); ok(true, `${N} patrol devices connected at once`);
    for (const n of names) P[n].send({ t: 'status', status: 'Halted' }); // ensure cmd has them all online

    // Each patrol reports a position and messages COMMAND
    for (const [i, n] of names.entries()) { P[n].send({ t: 'pos', pos: [40.61 + i / 100, 22.91] }); P[n].send({ t: 'msg', to: 'COMMAND', text: 'hello from ' + n }); }
    t = Date.now();
    ok(await until(() => names.every(n => cmd.got.some(e => e.t === 'msg' && e.from === n))), `COMMAND got all ${N} messages (${Date.now() - t} ms)`);
    ok(await until(() => names.every(n => cmd.got.some(e => e.t === 'pos' && e.from === n))), 'COMMAND sees all patrol positions');

    // Privacy: a patrol must not see another patrol's private message to COMMAND
    await sleep(500);
    ok(!P[names[0]].got.some(e => e.t === 'msg' && e.from === names[1]), `${names[0]} cannot read ${names[1]}'s message to COMMAND`);

    // Order to ALL reaches every device; direct message reaches only its patrol
    const ord = cmd.send({ t: 'order', to: 'ALL', text: 'live test order' }); t = Date.now();
    ok(await until(() => names.every(n => P[n].got.some(e => e.uid === ord))), `order to ALL reached all ${N} devices (${Date.now() - t} ms)`);
    const dm = cmd.send({ t: 'msg', to: names[0], text: 'just for you' });
    ok(await until(() => P[names[0]].got.some(e => e.uid === dm)), `direct message reached ${names[0]}`);
    await sleep(500); ok(!names.slice(1).some(n => P[n].got.some(e => e.uid === dm)), 'direct message not seen by other patrols');

    // Visibility: without Command's permission a patrol sees neither other patrols nor their broadcasts
    const b = P[names[1]].send({ t: 'msg', to: 'ALL', text: 'broadcast from ' + names[1] });
    ok(await until(() => cmd.got.some(e => e.uid === b)), `COMMAND got ${names[1]}'s ALL message`);
    await sleep(800);
    ok(!P[names[0]].got.some(e => e.uid === b), `${names[0]} does not get ${names[1]}'s ALL message (no permission)`);
    ok(!P[names[0]].got.some(e => e.t === 'pos' && e.from !== names[0]), `${names[0]} does not see other patrols' positions`);
    // Command grants permission: the patrol's connection is told to reload, then it sees the others
    const u0 = cmd.send({ t: 'team', old: names[0], key: names[0], data: { men: 2, role: 'Test', names: [], pos: [40.6, 22.9], see: true } });
    ok(await until(() => P[names[0]].reload), `${names[0]} told to reload after permission change`); P[names[0]].ws.close();
    P[names[0]] = client(tokens[names[0]], 0); await P[names[0]].ready;
    ok(await until(() => P[names[0]].got.some(e => e.t === 'team' && e.key === names[1])), `${names[0]} now sees the other teams`);
    const b2 = P[names[1]].send({ t: 'msg', to: 'ALL', text: 'second broadcast' });
    ok(await until(() => P[names[0]].got.some(e => e.uid === b2)), `${names[0]} now gets ${names[1]}'s ALL message`);
  } catch (e) { fail++; console.log('FAIL', e.message); }
  finally {
    for (const n of names) { const u = cmd.send({ t: 'delteam', key: n }); await until(() => cmd.acks[u], 5000); }
    ok(true, 'temporary teams deleted');
    for (const c of [cmd, ...Object.values(P)]) c.ws.close();
  }
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
