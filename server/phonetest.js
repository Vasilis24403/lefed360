'use strict';
// Field-style test on a real phone over USB (debug build, adb reverse tcp:8080 tcp:8080, devtools forwarded to :9334).
// The phone logs in as ALPHA; Node plays COMMAND.   node phonetest.js
const WebSocket = require('ws'), { execFileSync } = require('node:child_process'), path = require('node:path');
const ADB = path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe');
const adb = (...a) => { try { return execFileSync(ADB, a, { encoding: 'utf8', maxBuffer: 64 << 20 }); } catch (e) { return String(e.stdout || ''); } };
const LOCAL = 'http://127.0.0.1:8080', sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('ok  ', m); } else { fail++; console.log('FAIL', m); } };
const until = async (f, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(300); } return false; };

(async () => {
  adb('shell', 'am', 'start', '-n', 'com.c3.patrol/.MainActivity'); await sleep(3000);
  const pid = adb('shell', 'pidof', 'com.c3.patrol').trim();
  adb('forward', 'tcp:9334', 'localabstract:webview_devtools_remote_' + pid); adb('reverse', 'tcp:8080', 'tcp:8080');
  const pages = await (await fetch('http://127.0.0.1:9334/json', { signal: AbortSignal.timeout(5000) })).json();
  const page = pages.find(p => p.url.includes('appassets')); if (!page) throw new Error('app page not found: ' + JSON.stringify(pages));
  const cdp = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false }); await new Promise((r, j) => { cdp.on('open', r); cdp.on('error', j); setTimeout(() => j(new Error('devtools connect timeout')), 8000); });
  let id = 0; const wait = new Map(), errors = [];
  cdp.on('message', d => { const m = JSON.parse(d); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); });
  const call = (method, params = {}) => new Promise(r => { const i = ++id; wait.set(i, r); cdp.send(JSON.stringify({ id: i, method, params })); });
  const js = async expr => (await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  await call('Runtime.enable');
  await js('localStorage.clear();AndroidBridge.clearSession();true'); await call('Page.reload'); await sleep(3000);

  // Command (Node)
  const C = await (await fetch(LOCAL + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"COMMAND","pin":"111111"}' })).json();
  const cws = new WebSocket(LOCAL.replace('http', 'ws') + '/ws'), got = [];
  await new Promise(r => { cws.on('open', () => cws.send(JSON.stringify({ k: 'hello', token: C.token, since: -1 }))); cws.on('message', d => { const m = JSON.parse(d); if (m.k === 'ev') got.push(...m.e); if (m.k === 'synced') r(); }); });
  const order = text => cws.send(JSON.stringify({ k: 'ev', e: { t: 'order', to: 'ALPHA', text, uid: 'pt-' + Math.random(), ts: Date.now() } }));
  cws.send(JSON.stringify({ k: 'ev', e: { t: 'team', key: 'ALPHA', data: { men: 4, role: 'Recon', names: ['Test'], pos: [40.646, 22.94] }, uid: 'pt-team-' + Date.now(), ts: Date.now() } }));
  await sleep(500);

  // 1. Login on the phone through the form
  await js(`$("srv").value="localhost:8080";$("srv").oninput();$("callsign").value="alpha";$("pin").value="222222";$("gpsMode").value="gps";$("go").click();true`);
  ok(await until(() => js('$("net").className==="on"')), 'phone logs in as ALPHA and connects (green dot)');
  ok(await js('$("app").style.display') === 'flex', 'app screen shown');

  // 2. Native background connection + positions (needs a GPS fix; indoors may take a while)
  const posOk = await until(() => got.some(e => e.t === 'pos' && e.from === 'ALPHA'), 45000);
  ok(posOk, 'COMMAND receives ALPHA GPS positions from the phone' + (posOk ? '' : ' (no GPS fix indoors?)'));

  // 3. Request from the phone UI
  await js(`show("req");document.querySelector('[data-k="EVAC"]').click();true`);
  ok(await until(() => got.some(e => e.t === 'sos' && e.from === 'ALPHA' && e.kind === 'EVAC')), 'EVAC pressed on the phone reaches COMMAND');

  // 4. Order to the phone while the app is open
  order('foreground order');
  ok(await until(() => js('$("log").textContent.includes("foreground order")')), 'order shows in the phone chat');

  // 5. App in background: order -> Android notification
  adb('shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME'); await sleep(2000);
  order('background order 42');
  ok(await until(() => +adb('shell', 'dumpsys notification --noredact | grep -c "background order 42"').trim() > 0, 15000), 'background order shows as an Android notification');

  // 6. Offline queue on the phone: cut the link, send, restore
  adb('shell', 'am', 'start', '-n', 'com.c3.patrol/.MainActivity'); await sleep(2000);
  adb('reverse', '--remove', 'tcp:8080'); await js('ws&&ws.close();true');
  await until(() => js('$("net").className==="off"'), 5000);
  await js(`show("chat");$("txt").value="sent with no signal";sendText();true`);
  ok(await js('outbox.length') >= 1, 'message queued while offline');
  await sleep(2000); adb('reverse', 'tcp:8080', 'tcp:8080');
  ok(await until(() => got.some(e => e.text === 'sent with no signal'), 45000), 'queued message delivered after the connection returns');

  // 7. Offline maps: tiles cached on the phone
  const cached = adb('shell', 'run-as', 'com.c3.patrol', 'sh', '-c', 'ls cache/tiles 2>/dev/null | wc -l').trim();
  ok(+cached > 0, `map tiles cached on the phone (${cached} folders)`);

  ok(errors.length === 0, 'no JavaScript errors on the phone' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log(`\n${pass} passed, ${fail} failed`);
  cws.close(); cdp.close(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
