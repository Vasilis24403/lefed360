'use strict';
// Drives the real web app (index.html) through Chrome DevTools Protocol against a running server.
//   node uitest.js <devtools ws url of a page> <server base url as seen by that page> <app url>
// Logs in as COMMAND in the page, then plays a patrol (ALPHA) from Node and checks the page reacts.
const WebSocket = require('ws');
const [, , DEVTOOLS, SRV, APP] = process.argv;
const LOCAL = 'http://127.0.0.1:8080';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('ok  ', m); } else { fail++; console.log('FAIL', m); } };

(async () => {
  const cdp = new WebSocket(DEVTOOLS, { perMessageDeflate: false }); await new Promise(r => cdp.on('open', r));
  let id = 0; const wait = new Map(), errors = [];
  cdp.on('message', d => { const m = JSON.parse(d); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); });
  const call = (method, params = {}) => new Promise(r => { const i = ++id; wait.set(i, r); cdp.send(JSON.stringify({ id: i, method, params })); });
  const js = async expr => { const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result?.result?.value; };
  await call('Runtime.enable');
  await js('localStorage.clear()');
  await call('Page.navigate', { url: APP }); await sleep(2500);

  // Login as COMMAND through the form
  await js(`$("srv").value=${JSON.stringify(SRV)};$("srv").oninput();$("callsign").value="command";$("pin").value="111111";$("go").click();true`);
  await sleep(2500);
  ok(await js('$("app").style.display') === 'flex', 'COMMAND logged in through the form');
  ok(await js('$("net").className') === 'on', 'connected (green dot)');

  // Create team BRAVO with PIN from the UI
  await js(`editTeam(null);$("eN").value="bravo";$("eP").value="444444";$("eS").click();true`); await sleep(1500);
  ok(await js('"BRAVO" in patrols'), 'team BRAVO created from team editor');
  const B = await (await fetch(LOCAL + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'BRAVO', pin: '444444' }) })).json();
  ok(!!B.token, 'BRAVO logs in with the PIN set in the app');

  // Patrol side from Node
  const ws = new WebSocket(LOCAL.replace('http', 'ws') + '/ws'); const got = [];
  await new Promise(r => { ws.on('open', () => ws.send(JSON.stringify({ k: 'hello', token: B.token, since: 0 }))); ws.on('message', d => { const m = JSON.parse(d); if (m.k === 'ev') got.push(...m.e); if (m.k === 'synced') r(); }); });
  const ev = e => ws.send(JSON.stringify({ k: 'ev', e: { uid: 'ui-' + Math.random(), ts: Date.now(), ...e } }));
  ev({ t: 'pos', pos: [40.65, 22.95] }); await sleep(600);
  ok(JSON.stringify(await js('patrols.BRAVO.pos')) === '[40.65,22.95]', 'BRAVO position shown on Command map');
  ev({ t: 'sos', kind: 'EVAC', to: 'COMMAND', pos: [40.65, 22.95], m: '34T FL 12345 12345' }); await sleep(1500);
  ok(await js('(sos.BRAVO||{}).kind') === 'EVAC', 'EVAC request reaches Command');
  ok((await js('$("alerts").textContent')).includes('EVAC'), 'EVAC listed under Active requests');
  ok(await js('notifs.length') >= 1 && (await js('$("navreq").textContent')).match(/\d/), 'notification + unread badge');

  // Command -> BRAVO order from the chat box
  await js(`show("chat");$("to").value="BRAVO";$("txt").value="move to grid 123";sendText();true`); await sleep(800);
  ok(got.some(e => e.t === 'order' && e.text === 'move to grid 123' && e.from === 'COMMAND'), 'order typed in the app reaches BRAVO');

  // Offline queue: drop the page's socket, send while offline, then reconnect
  await js('window.__orig=WebSocket.prototype.send;ws.close();true'); await sleep(300);
  await js(`$("txt").value="sent while offline";sendText();true`);
  ok(await js('outbox.length') >= 1 && JSON.parse(await js('localStorage.getItem("c3outbox:COMMAND")')).length >= 1, 'offline message kept in the saved outbox');
  await sleep(3500);
  ok(await js('outbox.length') === 0, 'outbox emptied after reconnect');
  ok(got.some(e => e.text === 'sent while offline'), 'offline message delivered after reconnect');

  // Escaping: a hostile-looking text renders as text
  ev({ t: 'msg', to: 'COMMAND', text: '<img src=x onerror="window.pwned=1">' }); await sleep(800);
  ok(!(await js('!!window.pwned')) && (await js('$("log").innerHTML')).includes('&lt;img'), 'HTML in messages is escaped');

  // Reload keeps the session
  await call('Page.reload'); await sleep(3000);
  ok(await js('$("app").style.display') === 'flex' && await js('me.name') === 'COMMAND', 'session resumes after reload');
  ok(await js('(sos.BRAVO||{}).kind') === 'EVAC', 'state rebuilt from server history');

  // Logout
  await js('window.confirm=()=>true;$("out").click();true'); await sleep(2500);
  ok(await js('$("login").style.display') !== 'none' && !(await js('localStorage.getItem("c3sess")')), 'logout returns to login and clears session');

  await fetch(LOCAL + '/healthz');
  ok(errors.length === 0, 'no JavaScript errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log(`\n${pass} passed, ${fail} failed`);
  ws.close(); cdp.close(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
