'use strict';
// After action report (plain text) for one patrol: timeline of events and movement, with times and coordinates.
// toMGRS is the same function as in app/src/main/assets/index.html.
function toMGRS(lat,lon){
 lat=Math.max(-80,Math.min(84,lat));const z=Math.floor((lon+180)/6)+1,a=6378137,e2=.00669437999014,ep2=e2/(1-e2),k0=.9996,d=Math.PI/180;
 const p=lat*d,l=(lon-((z-1)*6-180+3))*d,s=Math.sin(p),c=Math.cos(p),t=Math.tan(p),N=a/Math.sqrt(1-e2*s*s),T=t*t,C=ep2*c*c,A=c*l;
 const M=a*((1-e2/4-3*e2*e2/64-5*e2**3/256)*p-(3*e2/8+3*e2*e2/32+45*e2**3/1024)*Math.sin(2*p)+(15*e2*e2/256+45*e2**3/1024)*Math.sin(4*p)-35*e2**3/3072*Math.sin(6*p));
 const x=k0*N*(A+(1-T+C)*A**3/6+(5-18*T+T*T+72*C-58*ep2)*A**5/120)+5e5;
 let y=k0*(M+N*t*(A*A/2+(5-T+9*C+4*C*C)*A**4/24+(61-58*T+T*T+600*C-330*ep2)*A**6/720));if(lat<0)y+=1e7;
 const band="CDEFGHJKLMNPQRSTUVWX"[Math.min(19,Math.floor((lat+80)/8))],cols=["ABCDEFGH","JKLMNPQR","STUVWXYZ"][(z-1)%3],rows="ABCDEFGHJKLMNPQRSTUV";
 const col=cols[Math.floor(x/1e5)-1],row=rows[(Math.floor(y/1e5)+(z%2?0:5))%20],pad=n=>String(Math.floor(n%1e5)).padStart(5,"0");
 return `${z}${band} ${col}${row} ${pad(x)} ${pad(y)}`}

// ---------------- After action report ----------------
const R = 6371000, rad = Math.PI / 180;
const dist = (a, b) => { const x = (b[1] - a[1]) * rad * Math.cos((a[0] + b[0]) / 2 * rad), y = (b[0] - a[0]) * rad; return Math.sqrt(x * x + y * y) * R; };
const ll = p => (Array.isArray(p) && p.length === 2 ? p : null);
const fmtLL = p => `${p[0].toFixed(5)}, ${p[1].toFixed(5)}`;
const fmtDur = ms => { const m = Math.round(ms / 6e4); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
const fmtKm = m => (m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m');
const one = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const MARKS = { enemy: 'Enemy unit', drone: 'Drone sighting', ied: 'IED', minefield: 'Minefield', aed: 'AED', medevac: 'MEDEVAC 9-line', cff: 'Call for fire' };

/** Is event e part of the story of patrol `team`? (sent by it, addressed to it, about it, or Command/all-hands traffic it received) */
function concerns(e, team) {
  if (e.from === team || e.to === team) return true;
  if (e.t === 'clear') return e.who === team;
  if (e.t === 'team' || e.t === 'delteam') return e.key === team || e.old === team;
  if (e.t === 'mark' || e.t === 'unmark') return e.by === team || (e.role === 'admin' && (e.to === 'ALL' || !e.to));
  if (e.to === 'ALL' || !e.to) return e.role === 'admin' || e.t === 'msg';
  return false;
}

function describe(e, marks) {
  const to = e.to && e.to !== 'ALL' ? ' → ' + e.to : e.to === 'ALL' ? ' → ALL' : '';
  switch (e.t) {
    case 'status': return `STATUS: ${e.status}`;
    case 'timer': return e.min ? `CHECK-IN TIMER: every ${e.min} min` : 'CHECK-IN TIMER: off';
    case 'checkin': return 'CHECK-IN: OK';
    case 'msg': case 'order': {
      const mt = String(e.mime || ''), att = !e.data ? '' : mt.startsWith('image') ? `PHOTO (${one(e.fname)})` : mt.startsWith('audio') ? `VOICE MESSAGE (${one(e.fname)})` : `FILE ${one(e.fname)}`;
      return `${e.t === 'order' ? 'ORDER' : 'MESSAGE'}${to}: ${[one(e.text), att, e.pos ? `COORDINATES ${e.m}` : ''].filter(Boolean).join(' + ')}`;
    }
    case 'sitrep': return `CONTACT REPORT${to}: ${e.size} observed, ${e.act}, heading ${e.dir}${e.notes ? ' — ' + one(e.notes) : ''}`;
    case 'sos': return `REQUEST${to}: ${e.kind}`;
    case 'clear': return e.who === e.from ? `REQUEST CANCELLED by ${e.who}` : `REQUEST RESOLVED for ${e.who}`;
    case 'route': return `MOVE ORDER${to}: ${e.a} → ${e.b}${e.km != null ? ` (${e.km} km${e.min != null ? ', ~' + e.min + ' min' : ''}, ${e.mode === 'car' ? 'vehicle' : e.mode === 'foot' ? 'on foot' : 'direct line'})` : ''}${e.text ? ' — ' + one(e.text) : ''}`;
    case 'danger': return `DANGER AREA: radius ${e.r} m`;
    case 'mark': {
      const f = Object.entries(e.f || {}).filter(([, v]) => one(v)).map(([k, v]) => `${k}=${one(v)}`).join('; ');
      return `MARK ${marks.has(e.id) ? 'UPDATED' : 'PLACED'}: ${MARKS[e.kind] || e.kind}${e.by && e.by !== e.from ? ` (owner ${e.by})` : ''}${f ? ' — ' + f : ''}${e.text ? ' — ' + one(e.text) : ''}`;
    }
    case 'unmark': { const m = marks.get(e.id); return `MARK REMOVED: ${m ? MARKS[m.kind] || m.kind : e.id}`; }
    case 'team': return `${e.old && e.old !== e.key ? `TEAM RENAMED ${e.old} → ${e.key}` : 'TEAM SET UP'}: ${e.data.men} men, ${one(e.data.role)}${e.data.names.length ? ' (' + e.data.names.map(one).join(', ') + ')' : ''}`;
    case 'delteam': return `TEAM DELETED: ${e.key}`;
    default: return e.t.toUpperCase();
  }
}

/**
 * Plain-text after action report for one patrol.
 * events: parsed event bodies in server order; fixes: [{ts,lat,lon}] of the patrol; tzMin: viewer's getTimezoneOffset().
 */
function buildAAR({ team, events, fixes, requestedBy, tzMin = 0, now = Date.now() }) {
  const off = -tzMin * 6e4, pad = n => String(n).padStart(2, '0');
  const tzName = 'UTC' + (tzMin <= 0 ? '+' : '-') + pad(Math.floor(Math.abs(tzMin) / 60)) + ':' + pad(Math.abs(tzMin) % 60);
  const T = ts => new Date(ts + off).toISOString().replace('T', ' ').slice(0, 19);
  const track = fixes.map(f => ({ ts: f.ts, p: [f.lat, f.lon] }));
  const fixAt = ts => { let lo = 0, hi = track.length - 1, r = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (track[m].ts <= ts) { r = track[m]; lo = m + 1; } else hi = m - 1; } return r; };

  const marks = new Map(), lines = [], counts = {};
  let teamInfo = null, start = null;
  for (const e of events) {
    if (e.t === 'team' && (e.key === team || e.old === team)) { teamInfo = e.data; if (start == null) start = e.ts; }
    if (!concerns(e, team)) { if (e.t === 'mark') marks.set(e.id, e); continue; }
    let p = null, how = '';
    if (e.t === 'danger') p = ll(e.c);
    else if (e.t === 'route') p = ll(e.A);
    else if (e.t === 'mark') p = ll(e.pos) || (Array.isArray(e.poly) && e.poly[0]) || null;
    else if (e.t === 'unmark') { const m = marks.get(e.id); p = m ? ll(m.pos) || (m.poly && m.poly[0]) : null; }
    else if (e.t === 'team') p = ll(e.data && e.data.pos);
    else p = ll(e.pos);
    if (!p && (e.from === team || e.to === team || e.who === team)) { const f = fixAt(e.ts); if (f) { p = f.p; how = ' (last fix)'; } }
    const where = p ? `${fmtLL(p)} | ${toMGRS(p[0], p[1])}${how}` : 'position unknown';
    let text = describe(e, marks);
    if (e.t === 'route') text += ` (B: ${fmtLL(e.B)})`;
    if (e.t === 'mark' && e.poly) text += ` (area of ${e.poly.length} corners)`;
    lines.push(`${T(e.ts)} | ${e.from.padEnd(10)} | ${where}\n    ${text}`);
    if (e.from === team) counts[e.t] = (counts[e.t] || 0) + 1;
    if (e.t === 'mark') marks.set(e.id, e);
  }

  // Movement: keep a fix every 30 s or 50 m, plus the first and last.
  let total = 0, moves = [], last = null;
  track.forEach((f, i) => {
    if (i) total += dist(track[i - 1].p, f.p);
    if (!last || i === track.length - 1 || f.ts - last.ts >= 30e3 || dist(last.p, f.p) >= 50) { moves.push(f); last = f; }
  });

  const first = Math.min(...[start, track[0] && track[0].ts, ...events.filter(e => concerns(e, team)).map(e => e.ts)].filter(Number.isFinite));
  const end = Math.max(...[track.length && track[track.length - 1].ts, ...events.filter(e => concerns(e, team)).map(e => e.ts)].filter(Number.isFinite));
  const rule = '='.repeat(72), sub = '-'.repeat(72);
  const out = [
    rule, `AFTER ACTION REPORT — ${team}`, rule,
    `Generated:    ${T(now)} (${tzName}) by ${requestedBy}`,
    `Times:        ${tzName}`,
    teamInfo ? `Unit:         ${teamInfo.men} men, ${one(teamInfo.role)}${teamInfo.names.length ? ' — ' + teamInfo.names.map(one).join(', ') : ''}` : 'Unit:         (no team record)',
    Number.isFinite(first) ? `Period:       ${T(first)} → ${T(end)} (${fmtDur(end - first)})` : 'Period:       no activity recorded',
    `Movement:     ${track.length} GPS fixes, ${fmtKm(total)} travelled`,
    track.length ? `First fix:    ${T(track[0].ts)} | ${fmtLL(track[0].p)} | ${toMGRS(...track[0].p)}` : null,
    track.length ? `Last fix:     ${T(track[track.length - 1].ts)} | ${fmtLL(track[track.length - 1].p)} | ${toMGRS(...track[track.length - 1].p)}` : null,
    `Sent by unit: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing'}`,
    '', sub, `TIMELINE (${lines.length} entries)   time | from | lat, lon | MGRS`, sub,
    ...(lines.length ? lines : ['(no events)']),
    '', sub, `MOVEMENT LOG (${moves.length} of ${track.length} fixes: every 30 s or 50 m)   time | lat, lon | MGRS`, sub,
    ...(moves.length ? moves.map(f => `${T(f.ts)} | ${fmtLL(f.p)} | ${toMGRS(...f.p)}`) : ['(no GPS fixes received)']),
    '', rule, 'END OF REPORT', rule, '',
  ].filter(l => l !== null);
  return out.join('\r\n');
}

module.exports = { buildAAR, toMGRS, concerns };
