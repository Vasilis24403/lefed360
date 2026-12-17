# C3 Patrol server

One Node.js process: login, WebSocket relay for messages/positions/requests, SQLite database, offline map packs.
No paid services and no Google/Firebase. Needs **Node.js 22.13 or newer** (uses the built-in `node:sqlite`).

```
cd server
npm install
node manage.js add-user COMMAND admin 123456     # Command account (PIN: 6–12 digits)
node server.js                                   # http://127.0.0.1:8080
```

Patrol accounts are created from the app: Command → ☰ Teams → **+ New team**, fill in the callsign and a **login PIN**.
Each patrol phone then logs in with that callsign and PIN. Command can also use a desktop browser at the server address.

## Free hosting

### Option A: your PC + Cloudflare Quick Tunnel (free, no account, no card)
Good for training and tests. The server runs on your PC; Cloudflare gives it a public **https** address.
1. Install `cloudflared`: `winget install --id Cloudflare.cloudflared`
2. Terminal 1: `cd server` then `set TRUST_PROXY=1` and `node server.js`
3. Terminal 2: `cloudflared tunnel --url http://127.0.0.1:8080`
4. It prints an address like `https://random-words.trycloudflare.com`. Type that into the app's **Server address**.

Limits: online only while the PC and both terminals run; the address **changes every time** cloudflared restarts
(phones must re-enter it). Data stays on your PC in `server/data/c3.db`.

### Option B: Oracle Cloud "Always Free" VM (free 24/7)
Oracle asks for a card to verify identity but does not charge Always Free resources.
1. Create an Always Free Ubuntu VM (Ampere A1 or E2.1.Micro). Open port 22 only.
2. On the VM:
   ```
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs git
   git clone <this repo> c3 && cd c3/server && npm install
   node manage.js add-user COMMAND admin <PIN>
   sudo cp deploy/c3patrol.service /etc/systemd/system/ && sudo systemctl enable --now c3patrol
   ```
3. HTTPS without opening ports or buying a domain: run the Quick Tunnel from Option A on the VM as a service
   (`deploy/cloudflared.service`). The address changes only when the VM reboots; check it with
   `journalctl -u cloudflared | grep trycloudflare`.
   For a fixed address, use a free DuckDNS subdomain + Caddy (`deploy/Caddyfile`, opens ports 80/443).

Not recommended: Render/Koyeb/Railway free tiers either sleep, cost money, or wipe the disk (the database would be lost).

## Offline maps
- The app keeps every map tile it has shown (up to 500 MB) and uses it without network.
- For whole areas, put an MBTiles file (raster PNG/JPG) in `server/tiles/`, e.g. `server/tiles/area.mbtiles`.
  It appears in the map's layer menu as **Offline: …**, and **⬇ Save map area** downloads the visible area
  (current zoom + 4 levels) onto the phone. Make MBTiles with QGIS (*Generate XYZ tiles (MBTiles)*) or MOBAC.
  Respect the tile source's licence; do not bulk-download from tile.openstreetmap.org.

## Security
- PINs: scrypt-hashed; 5 wrong PINs lock the account (5 min, doubling up to 60); 30 failed logins per IP per 10 min.
- Sessions: random 256-bit tokens, stored hashed, valid 7 days; logout, new PIN or team deletion revokes them.
- The server sets sender and role on every event; it validates every field and enforces who may do what
  (orders, routes, danger zones and teams: Command only; marks: owner or Command).
- Private delivery: a patrol only receives events addressed to it or to all, plus its own.
- Run behind HTTPS (tunnel or Caddy) with `TRUST_PROXY=1`. The release app refuses plain http.
- Backups: copy `server/data/c3.db*` (or `sqlite3 c3.db ".backup b.db"`).

## Tests
```
node test.js        # 36 end-to-end checks (needs COMMAND/111111 and ALPHA/222222 in a test DB)
node loadtest.js http://127.0.0.1:8080 50 60   # 50 phones for 60 s
```
Environment: `PORT` (8080), `HOST` (127.0.0.1), `DB` (data/c3.db), `TILES_DIR` (tiles), `WEB_ROOT`, `TRUST_PROXY`, `ORIGINS`.
