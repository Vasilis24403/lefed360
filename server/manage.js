'use strict';
// Account admin from the server's shell.
//   node manage.js add-user COMMAND admin 123456   create or reset (PIN 6-12 digits)
//   node manage.js del-user ALPHA
//   node manage.js list
//   node manage.js logout-all                      revoke every session
const { openDb, setUser } = require('./lib');
const [cmd, name, role, pin] = process.argv.slice(2), db = openDb();
(async () => {
  if (cmd === 'add-user') { await setUser(db, String(name || '').toUpperCase(), role, String(pin || process.env.PIN || '')); console.log('saved', name.toUpperCase(), role); }
  else if (cmd === 'del-user') console.log(db.prepare('DELETE FROM users WHERE name=?').run(String(name).toUpperCase()).changes ? 'deleted' : 'no such user');
  else if (cmd === 'list') console.table(db.prepare('SELECT name, role, fails, locked_until FROM users ORDER BY role, name').all());
  else if (cmd === 'logout-all') console.log('revoked', db.prepare('DELETE FROM sessions').run().changes);
  else console.log('usage: node manage.js add-user NAME admin|user PIN | del-user NAME | list | logout-all');
})().catch(e => { console.error(e.message); process.exit(1); });
