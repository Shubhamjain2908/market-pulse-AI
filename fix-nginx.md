# Technical Specification: Resolve 504 Gateway Time-out on /auth/snapshot/db

## 1. Environment & System Context

- Host: Oracle Cloud Free Tier Micro VM (vcn-pulse-ai, ~1 GB RAM / 954 MiB total, 4 GiB `/swapfile`, burstable low-IOPS single-core vCPU).
- Reverse Proxy: Nginx 1.24.0 (Ubuntu), domain `marketpulse-sj.duckdns.org`, proxying `/auth/*` to `http://127.0.0.1:3001`.
- Application: `market-pulse-ai` (`kite-auth`, PM2 process name `kite-auth`, script `dist/auth/kite-auth-server.js`), Node.js + Express 5.3.0, located at `/home/ubuntu/market-pulse-ai`.
- Source files:
  - `src/auth/kite-auth-server.ts`
    - `GET /auth/snapshot/db` (line ~97): zips the entire `data/` directory synchronously.
    - `GET /auth/snapshot/cue-db` (line ~160): zips `/home/ubuntu/cue/db/` synchronously.
    - `GET /auth/cue-dashboard` (line ~77): serves `/home/ubuntu/cue/dist/dashboard.html`.
  - `deploy/pull-db.sh`: downloads `/auth/snapshot/db`, then runs `unzip -o <zip> -d .`. It expects the archive to contain a `data/` folder.
- Actual data paths:
  - Main DB: `/home/ubuntu/market-pulse-ai/data/market-pulse.db` (~511 MB locally, WAL mode).
  - Extra files in `data/`: `backfill_errors.json`, `quality_garp_funnel.jsonl`, `trading.db`.
  - CUE is a separate app on the same VM (`/home/ubuntu/cue`). Market Pulse does not own it. We only read its DB at `/home/ubuntu/cue/db/cue.db` for the CUE snapshot route.
- Auth: the Express routes have **no** auth middleware. Auth is expected at Nginx (`auth_basic` / `allow` / `deny`) or at the server block. Verify this before editing Nginx and copy all auth rules into the new locations.

## 2. Root Cause Analysis

1. **CPU & Disk I/O Starvation During On-the-Fly Compression**
   - `GET /auth/snapshot/db` calls `execSync('zip -r ... data/')` inside the request handler.
   - `execSync` blocks the Node.js event loop for the full zip duration.
   - The database is ~511 MB. Default zip compression on the single burstable vCPU takes longer than 60 seconds.
   - System memory is healthy (~497 MiB available, 483 MiB swap used), confirming CPU/I/O saturation and event-loop blocking, not an OOM kill.
2. **Nginx Default Timeout (60 s)**
   - Nginx's default `proxy_read_timeout` is 60 s.
   - The upstream sends no response header until the zip finishes. Nginx drops the connection and returns 504 Gateway Time-out.
3. **Cascading Event-Loop Blocking & Retries**
   - Clients retry failed `GET /auth/snapshot/db` requests, queueing multiple 500 MB snapshot jobs.
   - While the event loop is blocked, lightweight routes such as `GET /auth/cue-dashboard` stall, then log `ECONNABORTED (Error: Request aborted)` in Express.
4. **Same Bug on `/auth/snapshot/cue-db`**
   - This route also runs `execSync('zip -r ... db/')`. It blocks the same event loop and needs the same fix.

## 3. Target Architecture & Solutions

Implement **Phase 1 (Recommended Production Fix)** to move compression out of the request path and let Nginx send the file. Use **Phase 2 (Fallback)** only if the consumer strictly requires real-time, on-demand snapshots.

### Phase 1: Pre-Built Background Snapshot + Nginx X-Accel-Redirect (Recommended)

Keep auth in Nginx (and/or Express), then let Nginx send the pre-built file directly from disk.

#### Step 1.1: Snapshot Script

Create `/home/ubuntu/market-pulse-ai/scripts/build-db-snapshot.sh` and make it executable.

Requirements:
- Preserve the `data/` folder layout so `deploy/pull-db.sh` (`unzip -o <zip> -d .`) still works.
- Include `data/market-pulse.db` (from `sqlite3 .backup`) and the other current `data/` files.
- Build the CUE archive too (`db/` layout) so `/auth/snapshot/cue-db` also stops blocking the event loop.
- Use the backup directory for temp files, **not `/tmp`**. `/tmp` may be RAM-backed on a small VM; a 511 MB temp backup there can cause memory pressure.
- Use `flock` to prevent overlapping runs.
- Use `nice -n 19 ionice -c 3` and fast compression (`-1`).
- Write to a temp archive, then `mv` atomically to the final name.
- Check free disk space first. The backup plus archive needs about 1.5 GB free.

```bash
#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="/var/backups/market-pulse-ai"
LOCK_FILE="${BACKUP_DIR}/.snapshot.lock"
REPO_ROOT="/home/ubuntu/market-pulse-ai"
DATA_DIR="${REPO_ROOT}/data"
SOURCE_DB="${DATA_DIR}/market-pulse.db"
CUE_DB_DIR="/home/ubuntu/cue/db"

MAIN_STAGE="${BACKUP_DIR}/stage-market"
MAIN_TMP="${BACKUP_DIR}/.market-pulse-data.tmp.zip"
MAIN_FINAL="${BACKUP_DIR}/market-pulse-data.zip"
CUE_STAGE="${BACKUP_DIR}/stage-cue"
CUE_TMP="${BACKUP_DIR}/.cue-data.tmp.zip"
CUE_FINAL="${BACKUP_DIR}/cue-data.zip"

mkdir -p "${BACKUP_DIR}"

exec 200>"${LOCK_FILE}"
flock -n 200 || exit 0

cleanup() {
  rm -rf "${MAIN_STAGE}" "${CUE_STAGE}" "${MAIN_TMP}" "${CUE_TMP}"
}
trap cleanup EXIT

# Need room for the SQLite backup and the zip.
avail_kb="$(df -Pk "${BACKUP_DIR}" | awk 'NR==2 {print $4}')"
if [ "${avail_kb}" -lt 1572864 ]; then
  echo "Not enough free disk space in ${BACKUP_DIR}" >&2
  exit 1
fi

# Main market-pulse snapshot (keeps data/ path for deploy/pull-db.sh).
rm -rf "${MAIN_STAGE}"
mkdir -p "${MAIN_STAGE}/data"
sqlite3 "${SOURCE_DB}" ".backup '${MAIN_STAGE}/data/market-pulse.db'"
for f in backfill_errors.json quality_garp_funnel.jsonl trading.db; do
  if [ -f "${DATA_DIR}/${f}" ]; then
    cp -p "${DATA_DIR}/${f}" "${MAIN_STAGE}/data/"
  fi
done
(cd "${MAIN_STAGE}" && nice -n 19 ionice -c 3 zip -r -1 "${MAIN_TMP}" data/)
mv -f "${MAIN_TMP}" "${MAIN_FINAL}"
chmod 644 "${MAIN_FINAL}"

# CUE snapshot (keeps db/ path).
if [ -d "${CUE_DB_DIR}" ]; then
  rm -rf "${CUE_STAGE}"
  mkdir -p "${CUE_STAGE}/db"
  sqlite3 "${CUE_DB_DIR}/cue.db" ".backup '${CUE_STAGE}/db/cue.db'"
  (cd "${CUE_STAGE}" && nice -n 19 ionice -c 3 zip -r -1 "${CUE_TMP}" db/)
  mv -f "${CUE_TMP}" "${CUE_FINAL}"
  chmod 644 "${CUE_FINAL}"
fi
```

Note: `zip` names the archive exactly as given. The temp names end in `.zip` so `zip` does not append another `.zip`. If the CUE app needs extra files in `/home/ubuntu/cue/db/`, copy them into `${CUE_STAGE}/db/` the same way as the main `data/` files.

Schedule with crontab:

Schedule every 12 hours at 08:00 and 20:00 IST:

```cron
CRON_TZ=Asia/Kolkata
0 8,20 * * * /home/ubuntu/market-pulse-ai/scripts/build-db-snapshot.sh >> /home/ubuntu/market-pulse-ai/deploy/logs/db-snapshot.log 2>&1
```

`CRON_TZ` makes the schedule use IST even if the VM clock is UTC. Check with `date` on the VM. Run the script once manually to create the first files. A 12-hour schedule means a snapshot can be up to 12 hours old.

#### Step 1.2: Configure Nginx Internal Locations & Timeouts

Find the active site file under `/etc/nginx/sites-enabled/` (verify the real filename; do not assume it is an `sites-available` name).

1. Add internal locations for both archives:

```nginx
location /internal-backups/ {
    internal;
    alias /var/backups/market-pulse-ai/;
    sendfile on;
    tcp_nopush on;
    aio threads;
}
```

`internal;` blocks direct external access. Keep that location out of any public path.

2. Configure the two snapshot routes. **Copy the existing `auth_basic`, `auth_basic_user_file`, `allow`, and `deny` directives from the current snapshot location or server block.** Do not drop auth while adding a new exact location.

```nginx
location = /auth/snapshot/db {
    auth_basic "Market Pulse Snapshot";
    auth_basic_user_file /etc/nginx/.htpasswd;
    # Copy any allow/deny rules from the existing config.

    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    send_timeout 300s;
}

location = /auth/snapshot/cue-db {
    auth_basic "Market Pulse Snapshot";
    auth_basic_user_file /etc/nginx/.htpasswd;
    # Copy any allow/deny rules from the existing config.

    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    send_timeout 300s;
}
```

Use the actual auth method found in the current config. If auth is defined at the `server` or `http` level, it is inherited and these blocks do not need to repeat it. Check with `sudo nginx -T`.

3. Validate and reload:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

#### Step 1.3: Update Both Snapshot Handlers in `kite-auth-server.ts`

For `GET /auth/snapshot/db`:
- Keep auth behavior unchanged.
- Check that `/var/backups/market-pulse-ai/market-pulse-data.zip` exists with `fs.promises.access`.
- If missing: return `503 Service Unavailable` with `Retry-After: 60`.
- If present: set headers and `res.end()`:

```ts
res.setHeader('Content-Type', 'application/zip');
res.setHeader('Content-Disposition', `attachment; filename="market-pulse-data-${isoDateIst()}.zip"`);
res.setHeader('X-Accel-Redirect', '/internal-backups/market-pulse-data.zip');
res.end();
```

For `GET /auth/snapshot/cue-db`:
- Same pattern, using `/var/backups/market-pulse-ai/cue-data.zip` and `X-Accel-Redirect: /internal-backups/cue-data.zip`.
- Keep the existing `404` behavior when `/home/ubuntu/cue/db` does not exist, or return `503` when only the archive is missing.

Remove the `execSync` checkpoint/zip code and `createReadStream` streaming code from both handlers. Do not keep a fallback that rebuilds on request, or the event loop can still block.

Deployment order: create the script and first snapshot, update Nginx, reload Nginx, then deploy the Node.js change. If the Node.js route sends `X-Accel-Redirect` before Nginx has the internal location, Nginx ignores the header and the client gets an empty response.

#### Step 1.4: Keep `deploy/pull-db.sh` Working

The archive now contains `data/market-pulse.db` plus the other `data/` files, so `unzip -o <zip> -d .` still replaces `data/`. Verify with `unzip -l`.

Also fix the unused credentials in `deploy/pull-db.sh`: it documents `SNAPSHOT_USER` / `SNAPSHOT_PASS` but the `curl` call has no auth. Add:

```bash
: "${SNAPSHOT_USER:?Set SNAPSHOT_USER}"
: "${SNAPSHOT_PASS:?Set SNAPSHOT_PASS}"
curl --fail --user "${SNAPSHOT_USER}:${SNAPSHOT_PASS}" \
  "https://marketpulse-sj.duckdns.org/auth/snapshot/db" -o "${ZIP}"
```

(Remove `-X` for a simple GET, or keep it if required by local style.)

### Phase 2: Fallback / Hardening (If Live On-Demand Snapshot Is Required)

If the consumer strictly requires real-time DB state:

1. **Single-Flight Guard:** Add a per-endpoint in-memory mutex in the handler. Reject concurrent requests with `429 Too Many Requests` and `Retry-After: 60`. This stops retries from stacking.
2. **Async Child Process Only:** Use `child_process.spawn` with low priority rather than `execSync`. Write to a temp file, then stream with `createReadStream` and clean up on `close`. Never use `execSync`, `readFileSync`, `zlib.*Sync`, or in-memory buffers for 500 MB payloads.
3. **SQLite Concurrency:** Keep WAL mode and ensure `PRAGMA busy_timeout = 5000;` is set. Use `sqlite3 .backup` to a temp DB instead of zipping the live DB and WAL files.
4. **Nginx:** Keep `proxy_buffering off`, `proxy_read_timeout 600s`, `proxy_send_timeout 600s`, and `send_timeout 600s` on both snapshot routes.
5. **Same changes for `/auth/snapshot/cue-db`.**

Phase 2 still compresses on the same vCPU. It only removes the event-loop block. Phase 1 is still better for a low-power VM.

## 4. Deploy Steps on the VM (in this order)

1. Copy `scripts/build-db-snapshot.sh` and `deploy/nginx-snapshot.conf.example` to the VM.
2. Check disk: `df -h /var/backups`. You need about 1.5 GB free.
3. Build one snapshot by hand and check the layout:
   ```bash
   chmod +x /home/ubuntu/market-pulse-ai/scripts/build-db-snapshot.sh
   sudo mkdir -p /var/backups/market-pulse-ai
   sudo chown ubuntu:ubuntu /var/backups/market-pulse-ai
   /home/ubuntu/market-pulse-ai/scripts/build-db-snapshot.sh
   unzip -l /var/backups/market-pulse-ai/market-pulse-data.zip | head
   unzip -l /var/backups/market-pulse-ai/cue-data.zip | head
   ```
   Expect `data/market-pulse.db` and `db/cue.db` in the lists.
4. Check the current Nginx config: `sudo nginx -T`. Find the active site file and its auth rules. Add the blocks from `deploy/nginx-snapshot.conf.example`, and copy the auth rules. Then run `sudo nginx -t && sudo systemctl reload nginx`.
5. Pull the latest `main` or this branch on the VM. Run `pnpm install && pnpm build && pm2 restart kite-auth`.
6. Add the cron job for user `ubuntu`:
   ```bash
   crontab -e
   ```
   ```cron
   CRON_TZ=Asia/Kolkata
   0 8,20 * * * /home/ubuntu/market-pulse-ai/scripts/build-db-snapshot.sh >> /home/ubuntu/market-pulse-ai/deploy/logs/db-snapshot.log 2>&1
   ```
   Confirm the log path exists. If not, create `deploy/logs/` first.
7. Run the checks in section 6.

## 5. Agent Execution Checklist

1. Inspect code: `src/auth/kite-auth-server.ts` (both snapshot routes), `deploy/pull-db.sh`, and `deploy/ecosystem.config.cjs`.
2. Inspect active Nginx config: `sudo nginx -T`, find `sites-enabled/`, and record the current auth rules.
3. Check disk and `/tmp`: `df -h /var/backups /tmp` and `findmnt /tmp`. Confirm at least ~1.5 GB free for snapshots.
4. Add `scripts/build-db-snapshot.sh`, run it once, and check `unzip -l /var/backups/market-pulse-ai/market-pulse-data.zip` shows `data/market-pulse.db`.
5. Update Nginx with both internal-backed snapshot locations, preserving auth. Run `sudo nginx -t && sudo systemctl reload nginx`.
6. Update both Express handlers to check the file and send `X-Accel-Redirect`. Build and deploy.
7. Fix auth usage in `deploy/pull-db.sh`.
8. Add the 08:00/20:00 IST cron entry and confirm it writes to the log file.
9. Restart PM2: `pm2 restart kite-auth`.

## 6. Verification & Acceptance Criteria

- [ ] Direct/proxied header test: `curl -I -u "$SNAPSHOT_USER:$SNAPSHOT_PASS" https://marketpulse-sj.duckdns.org/auth/snapshot/db` returns `200 OK`, `Content-Type: application/zip`, and first byte in under 500 ms.
- [ ] Full transfer test: `SNAPSHOT_USER=... SNAPSHOT_PASS=... ./deploy/pull-db.sh` completes without 504 or `ECONNABORTED`, and local `data/market-pulse.db` is updated.
- [ ] Archive layout test: `unzip -l /var/backups/market-pulse-ai/market-pulse-data.zip` shows `data/market-pulse.db`; `cue-data.zip` shows `db/cue.db`.
- [ ] Auth test: request without credentials returns `401` (or the existing auth failure), and `/internal-backups/market-pulse-data.zip` returns `404`/`403` from outside.
- [ ] Missing-file test: with the archive renamed, the route returns `503` and `Retry-After: 60`, not a 504.
- [ ] No event-loop contention: while a snapshot is building or downloading, `GET /auth/cue-dashboard` responds in under 200 ms.
- [ ] Memory stability: `free -h` stays stable with no new swap spikes during snapshot build and download.
- [ ] CUE snapshot: `/auth/snapshot/cue-db` returns fast via `X-Accel-Redirect` and no longer blocks `/auth/cue-dashboard`.
