'use strict';
// Shared by server.js and manage.js: database, PIN hashing, validation of callsigns.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB || path.join(__dirname, 'data', 'c3.db');
const CALLSIGN = /^[A-Z0-9][A-Z0-9_-]{0,23}$/;
const PIN_RE = /^\d{6,12}$/;

function openDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users(
      name TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('admin','user')),
      salt BLOB NOT NULL, hash BLOB NOT NULL,
      fails INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      th TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES users(name) ON DELETE CASCADE ON UPDATE CASCADE,
      expires INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE NOT NULL, ts INTEGER NOT NULL, recv INTEGER NOT NULL,
      sender TEXT NOT NULL, recipient TEXT, t TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marks(id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT);
    CREATE TABLE IF NOT EXISTS positions(
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS positions_name_ts ON positions(name, ts);
  `);
  try { db.exec('ALTER TABLE marks ADD COLUMN kind TEXT'); } catch { /* already there */ }
  // Patrols see other units only when Command allows it (team setting "can see other units").
  try { db.exec('ALTER TABLE users ADD COLUMN see_all INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
  return db;
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const hashPin = (pin, salt) => new Promise((ok, no) =>
  crypto.scrypt(String(pin), salt, 32, SCRYPT, (e, k) => (e ? no(e) : ok(k))));

async function setUser(db, name, role, pin) {
  if (!CALLSIGN.test(name)) throw new Error('Callsign: A-Z, 0-9, - and _ only (max 24)');
  if (!PIN_RE.test(pin)) throw new Error('PIN must be 6 to 12 digits');
  if (role !== 'admin' && role !== 'user') throw new Error('role must be admin or user');
  const salt = crypto.randomBytes(16), hash = await hashPin(pin, salt);
  db.prepare(`INSERT INTO users(name,role,salt,hash,created) VALUES(?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET role=excluded.role, salt=excluded.salt, hash=excluded.hash, fails=0, locked_until=0`)
    .run(name, role, salt, hash, Date.now());
  // A new PIN logs out every existing session of that user.
  db.prepare('DELETE FROM sessions WHERE name=?').run(name);
}

module.exports = { openDb, hashPin, setUser, CALLSIGN, PIN_RE, DB_PATH };
