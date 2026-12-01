# BLASTI — Step-by-Step VPS Deployment Guide
### Oracle Cloud — also works on Hetzner, OVHcloud or any Ubuntu VPS

**For everyone — no developer experience required.** This guide takes you
from *"I have a cloud account"* to *"BLASTI is live on my own VPS,
pulled straight from GitHub, and my desktop app talks to it."*

> **Current production server:** Oracle Cloud instance **https://blastidz.online**
> (Namecheap domain → A record `129.151.242.219`; the raw IP keeps working on
> port 80 as a migration bridge for installs baked with the old origin.
> Previously the plain-IP `http://129.151.242.219`, and before that the
> very first server `68.183.137.227`).
> Moving servers again? Follow the migration box in Part 10.

Just copy-paste the commands exactly as shown. Every step explains what it
does and what you should see.

> **How the app is deployed (the short version):**
> Docker on the VPS runs **only ONE container: PostgreSQL (the database)**.
> Everything else — the API, the web app and the HTTPS gateway — runs
> natively on the server as **system services** that start on boot and
> restart on crash. The code is **pulled from your GitHub repository** —
> nothing is uploaded by hand.

---

## Part 0 — What you will end up with (30 seconds)

```
                        Internet
                            │
              ┌─────────────▼──────────────────┐
              │  Oracle Cloud Instance (VPS)   │
              │                                │
              │   Caddy  :80 / :443            │  ◀── the ONLY public door
              │     ├─ /api/*        ─────┐    │      (automatic HTTPS)
              │     ├─ /socket.io/* ──────┤    │
              │     └─ everything else ──┐│    │
              │                          ││    │
              │   blasti-web  :3000 ◀────┘│    │  systemd service (Next.js)
              │   blasti-api  :3003 ◀─────┘    │  systemd service (Bun)
              │          │                     │
              │   ┌──────▼───────────────┐      │
              │   │ Docker: blasti-db    │      │  ← the ONLY container
              │   │ PostgreSQL 127.0.0.1:5432   │
              │   └──────────────────────┘      │
              └────────────────────────────────┘
        ▲                                      ▲
        │ browser / phone browser              │ desktop app (login, sync, realtime)
        └── http://YOUR-IP  or  https://your-domain
                                  BLASTI_CLOUD_URL="http://YOUR-IP"   ← no /api!
```

| Piece | What it is | How it runs | Port |
|---|---|---|---|
| **Caddy** | HTTPS gateway (padlock 🔒) | native service (`systemd`) | 80, 443 — public |
| **blasti-api** | BLASTI backend (Hono + Socket.IO) | native service, **Bun** | 3003 — localhost only |
| **blasti-web** | BLASTI web app (Next.js) | native service, **Node** | 3000 — localhost only |
| **blasti-db** | PostgreSQL 16 database | **Docker — the only container** | 5432 — localhost only |

Everything is installed for you by **one script**: `scripts/deploy-oracle-vps.sh`
(it is part of the GitHub repo — the server downloads it itself).
The one script provisions **any Ubuntu 22.04+/Debian 12+ VPS, including
Oracle Cloud, Hetzner and OVHcloud**.

---

## Part 1 — What you need

| # | Requirement | Notes |
|---|---|---|
| 1 | A cloud account — **Oracle Cloud** (or Hetzner, OVHcloud, any provider) | [cloud.oracle.com](https://cloud.oracle.com) — sign up |
| 2 | Your computer | Windows 10/11 (use **PowerShell**), macOS or Linux (use **Terminal**) |
| 3 | The BLASTI GitHub repo | `https://github.com/raizel820/BLASTI-MULTI-PLATFORM` (public — no GitHub login needed on the server) |
| 4 | A domain name *(optional but recommended)* | Needed for automatic HTTPS. You can start with just the IP |
| 5 | 30–45 minutes | Most of it is unattended installing/building |

**Recommended Oracle shape:** `VM.Standard.E2.2` — x86, **2 OCPU / 4 GB RAM**.
The **Always Free A1.Flex** (ARM, up to 4 OCPU / 24 GB total) is plenty too —
Bun, Node.js and PostgreSQL all ship arm64 builds. Smaller 2 GB instances
work as well (the installer adds swap memory automatically), but 4 GB builds
noticeably faster.

---

## Part 2 — Create the VPS (Oracle Cloud console)

1. Log in at [cloud.oracle.com](https://cloud.oracle.com).
2. Menu ☰ → **Compute → Instances → Create instance**.
3. **Name:** `blasti`.
4. **Image:** *Canonical Ubuntu 24.04* (x86 or ARM — both work).
5. **Shape:** `VM.Standard.E2.2` (4 GB), or the free **A1.Flex** (2–4 OCPU).
6. **SSH keys:** paste your public key — or let Oracle generate a pair and
   download the private key (you need it for every login).
7. **Networking (CRITICAL on Oracle):** open **TCP 22**, **TCP 80** and
   **TCP 443** to source `0.0.0.0/0` in the subnet's **Security List**
   (Ingress Rules). Oracle blocks every port at the CLOUD level by default —
   a fresh BLASTI install is unreachable if this is skipped. (On other
   providers you can often skip this — the installer configures the firewall.)
8. Click **Create** and wait until the instance shows **RUNNING**.
9. **Write down the Public IP address** (shown on the instance page,
   e.g. `203.0.113.10`). You will use it constantly.

> 💡 Oracle's Ubuntu image also ships a locked-down OS firewall
> (`/etc/iptables/rules.v4`). If ports stay closed even after the Security
> List is right, apply the iptables fix in Part 12 once.

---

## Part 3 — Connect to the VPS (first time)

**Windows:** click Start, type **PowerShell**, press Enter, then type
(replace the IP with YOUR server's IP):

```bash
ssh-keygen -R 129.151.242.219
ssh ubuntu@129.151.242.219
```

**macOS / Linux:** open **Terminal** and type the same command.

- First time only, you will see a fingerprint question — type `yes` and Enter.
- On **Oracle Cloud** you log in as `ubuntu` by SSH key (no password prompt).
  The installer expects `root`, so do this ONE-TIME box, then `exit` and
  reconnect as `ssh root@129.151.242.219`:

```bash
sudo mkdir -p /root/.ssh
sudo cp ~/.ssh/authorized_keys /root/.ssh/authorized_keys
sudo chown -R root:root /root/.ssh
sudo chmod 700 /root/.ssh && sudo chmod 600 /root/.ssh/authorized_keys
```

- With **password auth** (provider-dependent): type the root password (nothing
  appears while typing — that is normal) and press Enter.
- ✅ Success looks like: the prompt changes to something like
  `root@blasti:~#`. You are now "inside" the server. All commands in the
  next Part are typed there.

---

## Part 4 — Install BLASTI (one shot, from GitHub)

Stay inside the ssh session (`root@blasti:~#`). A fresh VPS has no
curl/git/node/bun — **the installer adds everything itself**. Copy-paste
these **two commands**, one at a time:

**Command 1 — download the installer from GitHub:**

```bash
curl -fsSL https://raw.githubusercontent.com/raizel820/BLASTI-MULTI-PLATFORM/master/scripts/deploy-oracle-vps.sh -o blasti-deploy.sh
```

**Command 2 — run it:**

```bash
bash blasti-deploy.sh server-install
```

That's it. The installer now runs unattended for roughly **8–15 minutes**
(installing Docker, Bun, Node, Caddy, cloning the code from GitHub, building
the web app). You will see `[deploy]` progress lines the whole time.

> ✅ **Success looks like** a box at the end that says **"BLASTI is UP on
> this server"** with your web address. Open that address in your browser —
> you should see the BLASTI login page.
>
> ❌ If a line ends with `[FAIL]`, note the message and jump to Part 12
> (Troubleshooting).

### Alternative: run the installer from your own computer

If you have a copy of the repo on your own machine and prefer to trigger
everything remotely (works from Windows PowerShell too):

```bash
git clone https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git blasti
cd blasti
./scripts/deploy-oracle-vps.sh install root@203.0.113.10
```

This connects to the VPS over ssh and performs **exactly the same
install** (the code still comes from GitHub, not from your machine).
If your VPS uses password auth, ssh asks for it once.

---

## Part 5 — What the installer did (plain English)

1. Added **2 GB swap** if the VPS has under 4 GB RAM (build headroom).
2. Installed **Docker** — used **only** to run the PostgreSQL container.
3. Installed **Bun** (runs the API) and **Node.js 22** (runs the web app).
4. Installed **Caddy** — the HTTPS gateway on ports 80/443.
5. Turned on the **firewall**: only ssh (22), HTTP (80) and HTTPS (443) are
   reachable. The database and both app services are **localhost-only**.
6. Created the **environment file** `/etc/blasti/blasti.env` with **random
   secrets** (see Part 6).
7. **Cloned your GitHub repo** to `/opt/blasti`.
8. Started **one Docker container**: `blasti-db` (PostgreSQL 16, data stored
   in a Docker volume that survives restarts and updates).
9. Created the database tables and seeded the default accounts (only when
   the database is empty — your data is never wiped by updates).
10. Built the web app (`next build`) and registered two **system services**:
    `blasti-api` and `blasti-web` — they start on boot and restart on crash.
11. Rendered `/etc/caddy/Caddyfile` and started Caddy with **automatic
    HTTPS** (once a domain points here).
12. Waited until `GET /api/health` answered OK.

---

## Part 6 — .env configurations (all of them, in one place)

BLASTI uses **three small configuration files**. Only the first one lives on
the VPS; the other two live where the app runs (your Windows PC / phone).

### 6.1 Server: `/etc/blasti/blasti.env` (the VPS environment file)

Created **automatically** with random secrets. It is the single place that
configures the database container, the API and the web app on the VPS.

**View it** (on the server):

```bash
cat /etc/blasti/blasti.env
```

**What it looks like after a fresh install** (your values differ):

```bash
# ══════════════════════════════════════════════════════════════
# BLASTI VPS environment - generated by deploy-oracle-vps.sh
# ══════════════════════════════════════════════════════════════

# ── PostgreSQL (the ONLY Docker container) ─────────────────────
POSTGRES_USER=blasti
POSTGRES_PASSWORD=9f2c4ba71d0e8a63c5f7...      # random - keep private
POSTGRES_DB=blasti

# ── Database URL used by the API + Prisma CLI ──────────────────
DATABASE_URL=postgresql://blasti:9f2c4ba7...@127.0.0.1:5432/blasti?schema=public

# ── Security secrets ───────────────────────────────────────────
NEXTAUTH_SECRET=4be21d0c9f7a8b6355e0c1...     # signs login sessions
INTERNAL_SECRET=77c0ffa1b2e34d5589aa0f...     # API-to-API trust
CRON_SECRET=52aa0be17c3d94f6bb12e0a1f...      # maintenance endpoint

# ── Networking (all app ports bind to localhost only) ──────────
API_PORT=3003
HOST=127.0.0.1
WEB_PORT=3000
INTERNAL_API_URL=http://127.0.0.1:3003
API_PROXY_URL=http://127.0.0.1:3003

# ── Public address (set by the installer; --domain updates it) ─
SITE_ADDRESS=:80                          # ← becomes https://your-domain
CORS_ORIGIN=http://203.0.113.10           # ← becomes https://your-domain
ALLOWED_ORIGINS=http://203.0.113.10       # ← becomes https://your-domain
```

**Variable reference:**

| Variable | Meaning | Change it when… |
|---|---|---|
| `POSTGRES_USER` / `POSTGRES_DB` | Database login + database name | Never (keep `blasti`) |
| `POSTGRES_PASSWORD` | Database password (random) | Never — regenerate only on a full reset |
| `DATABASE_URL` | Full database address — must match the three lines above | Never edit alone (keep it in sync with the password) |
| `NEXTAUTH_SECRET` | Session-signing key (random) | Never |
| `INTERNAL_SECRET` | Trust secret between BLASTI components | Never |
| `CRON_SECRET` | Protects the maintenance endpoint | Never |
| `API_PORT` / `HOST` | Where the API listens — `127.0.0.1` = not reachable from outside | Never |
| `WEB_PORT` | Where the web app listens | Never |
| `INTERNAL_API_URL` / `API_PROXY_URL` | How the web app reaches the API internally | Never |
| `SITE_ADDRESS` | The public door Caddy opens: `:80` (IP, HTTP) or `https://your-domain` | When adding/changing the domain — or just re-run `update --domain` |
| `CORS_ORIGIN` / `ALLOWED_ORIGINS` | Which origins may call the API | Automatically updated together with the domain |

**Editing it safely** (on the server):

```bash
nano /etc/blasti/blasti.env      # edit: arrows to move, Ctrl+O then Enter to save, Ctrl+X to exit
systemctl restart blasti-api blasti-web   # apply the change
```

> ⚠️ The file is `chmod 600` (root-only) and lives **outside the repo** —
> git updates never touch it, and it is never committed anywhere.

### 6.2 Desktop app: `apps/desktop/.env` (on your Windows PC)

The desktop app is local-first: it works offline and uses your VPS **only
for login, cloud sync and realtime**. One variable points it at the VPS.

Create or edit the file `apps/desktop/.env` inside your local BLASTI folder:

```bash
BLASTI_CLOUD_URL="http://203.0.113.10"
```

> ### ⚠️ The value must be the bare origin — NEVER add `/api`
> The app adds `/api/...` paths **itself**. Adding the suffix yourself
> doubles it and breaks the connection (`/api/api/health` → 404):
>
> ```
> ✅ BLASTI_CLOUD_URL="http://203.0.113.10"        ← raw IP (testing)
> ✅ BLASTI_CLOUD_URL="https://your-domain.com"    ← domain + HTTPS (production)
> ❌ BLASTI_CLOUD_URL="http://203.0.113.10/api"    ← DO NOT — double /api
> ```

Recent builds **auto-correct** a trailing `/api` and print a warning, but
write the correct value anyway.

**Where the app looks for the variable** (first match wins):

1. `apps/desktop/.env` — the dedicated desktop file (recommended)
2. Project root `.env` — only `BLASTI_*` keys are read from it
3. OS environment variable — overrides both files

**For the installed .exe** (no rebuild needed): edit (or create) this file
with Notepad, then restart the app:

```
%LOCALAPPDATA%\Programs\BLASTI\resources\.env
```

**Verify inside the app:** start it with `bun run electron:dev` and check
the startup line — it is the ground truth of what will be used:

```
[BLASTI Desktop] Cloud API → http://203.0.113.10  [source: …apps\desktop\.env]
```

✅ That line + a successful login = the desktop is talking to YOUR VPS.
❌ `[source: built-in default — NO cloud URL configured]` = the file/variable
name is wrong (the banner lists every location it checked).

> The first login imports ("initial-sync") your workspace from the VPS, so
> the VPS must be reachable **before** the first login succeeds. If a
> previous wrong URL locked the workspace (REVOKED), fixing the URL and
> logging in fresh clears it.

### 6.3 Web app build: `NEXT_PUBLIC_API_URL` (leave it EMPTY on the VPS)

This variable is **baked into the web bundle at build time**. On the VPS the
installer explicitly builds with `NEXT_PUBLIC_API_URL=""` (empty) so the
browser calls the API **same-origin** (`/api/*` on your own domain) and
Caddy routes it to the internal API. You never need to touch this — it is
listed here so you know why it must stay empty for VPS deployments.
(It is only used non-empty for phone/emulator builds.)

### 6.4 PostgreSQL container: `ops/postgres.compose.yml`

The database container reads `POSTGRES_USER`, `POSTGRES_PASSWORD`,
`POSTGRES_DB` **from `/etc/blasti/blasti.env`** (section 6.1) — there is no
separate database .env file to manage. The compose file also publishes the
port on **127.0.0.1 only**, so the database is invisible to the internet.

### 6.5 Transactional email (Resend — e.g. a dedicated subdomain like `verify.blastidz.online`)

Email (verification OTP at registration, password reset, notifications) is
sent through **Resend**. No env var is required — the provider is configured
once in the admin panel and stored AES-encrypted in the database:

1. **Resend dashboard → Domains** — add your domain/subdomain, add the DNS
   records it shows (DKIM `resend._domainkey`, the `send` SPF/MX pair), and
   wait for the green **Verified** badge.
2. **Resend dashboard → API Keys** — create a *restricted sending* key (`re_...`).
3. **BLASTI admin panel → Settings → Notifications & Providers → EMAIL (Resend)** —
   turn the channel ON, paste the key, and set the From address to an address
   on the verified domain, e.g. `BLASTI <no-reply@verify.blastidz.online>`.
4. Press **Test connection** (free probe — no email sent) then **Send test email**.

> The `RESEND_API_KEY` env var in section 6.1 is only a half-fallback: it can
> supply the KEY when the channel was never configured, but the ON/OFF switch
> and the From address live in the database — production sends only after the
> admin-panel setup above.

---

## Part 7 — Verify the deployment (2-minute checklist)

On the **server** (ssh session):

```bash
systemctl status blasti-api blasti-web caddy --no-pager   # all three: active (running)
docker ps                                                  # ONE container: blasti-db (healthy)
curl http://127.0.0.1:3003/api/health                      # {"status":"ok",...}
```

From **your own computer** (replace the IP):

```
curl http://203.0.113.10/api/health       → {"status":"ok",...}
```

then open **http://203.0.113.10** in a browser → the BLASTI login page.

**First login — change the default passwords NOW:**

| Role | Username | Default password |
|---|---|---|
| Platform super-admin | `admin` | `admin123` |
| Demo agency owner | `owner1` | `owner123` |

---

## Part 8 — Add a domain + automatic HTTPS

**Production already runs this way: `https://blastidz.online` (Namecheap →
Oracle VPS `129.151.242.219`).** The steps below are both the record of how
it was done and the recipe for any future domain.

1. **Oracle Cloud console FIRST — open port 443.** Port 80 is already open
   (the site serves plain HTTP today), but HTTPS needs 443 too. In the OCI
   console: *Networking → Virtual Cloud Networks → your VCN → Subnet →
   Security List → Add Ingress Rule*:

   | Source CIDR | IP Protocol | Destination Port |
   |---|---|---|
   | `0.0.0.0/0` | TCP | `443` |

   (The host firewall part is already handled by the deploy script — it
   inserts ACCEPT rules for 80+443 into Oracle's default REJECT-all iptables.)

2. At your DNS provider (Namecheap for blastidz.online), create a DNS
   **A record** pointing the name at the VPS IP:

   | Type | Name | Value | TTL |
   |---|---|---|---|
   | A | `@` (root domain) | `129.151.242.219` | Automatic |
   | A | `www` | `129.151.242.219` | Automatic |

   Namecheap: *Domain List → Manage → Advanced DNS → Add New Record →
   A Record*. Leave Nameservers as Namecheap BasicDNS (or point them at
   Cloudflare — but keep the proxy OFF/grey-cloud until the certificate is
   issued, or use Full(strict) TLS mode).

3. Wait until the name resolves (`ping blastidz.online` must show the
   VPS IP — Namecheap propagates in minutes, allow up to 24 h), then
   ssh into the server and run the **update with the domain**:

   ```bash
   sudo bash /opt/blasti/scripts/deploy-oracle-vps.sh update --domain blastidz.online
   ```

   (Fresh installs instead: `sudo bash deploy-oracle-vps.sh --domain blastidz.online`.)

   The `www` alias needs no extra step: the deploy script bakes a
   `www.<domain>` Caddy site block (own Let's Encrypt certificate + a
   308 redirect of every path to the canonical apex) on every
   domain-mode install/update — just keep the `www` A record pointing
   at the same VPS IP.

   This rewrites `SITE_ADDRESS` / `CORS_ORIGIN` / `ALLOWED_ORIGINS` in
   `/etc/blasti/blasti.env` (Part 6.1) and re-renders the Caddyfile. Since
   0.6.36 the domain switch keeps **both doors**: `https://blastidz.online`
   (Let's Encrypt TLS) AND `http://129.151.242.219` (cleartext migration
   bridge) — apps still baked with the raw-IP origin never break.

4. Caddy **automatically obtains and renews** the Let's Encrypt certificate
   (HTTP-01 challenge on port 80). Verify: open `https://blastidz.online` —
   padlock 🔒, no warnings. And `https://blastidz.online/api/health` → JSON.

5. Update the clients to the `https://` origin:
   - **Web:** just use `https://blastidz.online` (same app, new door).
   - **Mobile/desktop:** new builds are baked with `https://blastidz.online`
     (0.6.36+); publish installers/APKs from the Public App admin tab and
     push the update — installs on the old origin keep working via the IP
     bridge until every device migrated.
   - **Webhooks:** re-point the Chargily webhook to
     `https://blastidz.online/api/payment/webhook` and the messaging
     webhooks (admin → Providers) to `https://blastidz.online/api/webhooks/*`
     — the admin page renders the exact URLs from `PUBLIC_BASE_URL`
     (set it to `https://blastidz.online` in `/etc/blasti/blasti.env`).

> The domain also switches the web login/sessions to secure cookies — tell
> all users the new `https://` address.

### 8.1 The one-click SSL script (the manual PowerShell step)

Normal workflow: **download the app here → push to GitHub → Actions build +
deploy automatically → then run the dedicated SSL script once from your own
Windows PowerShell.** It grants HTTPS for **both** `blastidz.online` AND
`www.blastidz.online` (www gets its own auto-TLS certificate + a 308 redirect
to the apex) and performs every app-side update that goes with it (CORS
origins, gateway config + validation + reload). Safe to re-run at any time.

```powershell
# on Windows, from the folder that holds blasti-ssl.ps1 + blasti-ssl.sh:
.\blasti-ssl.ps1                 # defaults: root@129.151.242.219, blastidz.online
.\blasti-ssl.ps1 -Check          # verify only (DNS + 200 + 308), changes nothing
.\blasti-ssl.ps1 -Vps root@IP -Domain your.domain   # any other server/domain
```

Or directly on the server (same effect, no PowerShell needed):

```bash
sudo bash /opt/blasti/scripts/blasti-ssl.sh            # apply
sudo bash /opt/blasti/scripts/blasti-ssl.sh --check    # verify only
```

What the script does, in order: DNS check (apex + www, warn-only) →
`/etc/blasti/blasti.env` **strict-HTTPS** (`SITE_ADDRESS` becomes the apex
ONLY — cleartext doors like `:80` / `http://IP` are removed; `CORS_ORIGIN` +
`ALLOWED_ORIGINS` gain apex + www and lose any cleartext origin) → gateway
config rendered from the repo template (or patched in place when the
template is missing) with the `www.<domain>` site block **and a legacy
raw-IP rescue block** ensured (`http://<server-ip>` becomes a redirect-only
door to the apex, so old installs baked with the bare IP land on HTTPS
instead of a dead TLS handshake) → config **validated** before reload →
gateway reloaded + api restarted → live verification (`/api/health` → 200,
`https://www.…` → 308 → apex). A backup of the previous config is kept at
`/etc/caddy/Caddyfile.pre-ssl.bak`.

---

## Part 9 — Update the app (always from GitHub)

New code is deployed by **pulling the latest commit from GitHub** and
rebuilding — your database, uploaded files and secrets are never touched.

**Update from your computer (one command):**

```bash
./scripts/deploy-oracle-vps.sh update root@203.0.113.10
```

**Or update on the server (ssh in, then):**

```bash
bash /opt/blasti/scripts/deploy-oracle-vps.sh server-update
```

Both do: `git pull` from GitHub → `bun install` → database schema update →
`next build` → restart `blasti-api` + `blasti-web` + Caddy.

### Auto-update on every new commit (BUILT-IN, on by default)

The VPS updates **itself**: a systemd timer (`blasti-watcher.timer`)
checks GitHub every 2 minutes, and when a new commit is there it runs a full
update automatically (pull → rebuild → restart — your data and secrets are
never touched). It is armed by the installer and by every `server-update`.

You just work normally: `git push` → ~2 minutes later the site is updated.

**Useful commands (ssh into the VPS):**

```bash
systemctl status blasti-watcher.timer                 # is it on?
journalctl -u blasti-watcher.service -n 50 --no-pager # what did it do?
bash /opt/blasti/scripts/deploy-oracle-vps.sh server-watch-disable  # turn OFF
bash /opt/blasti/scripts/deploy-oracle-vps.sh server-watch-install  # turn ON again
```

**Good to know:**

- A failed rebuild (e.g. a broken push) does **not** get forgotten: the
  watcher retries it after 30 minutes, and immediately when your **next**
  commit lands. The site keeps running the previous working build until a
  deploy succeeds at the restart stage.
- The watcher and a manual `server-update` can never run at the same time
  (they share one lock — no memory problems on the small VPS).
- One caveat of true auto-deploy: whatever lands on `master` goes live. Push
  small, tested commits — and if a push breaks the site, push the fix (or
  disable the watcher first).

---

## Part 10 — Backups

**Quick manual backup** (from your computer — writes a .sql file next to you):

```bash
./scripts/deploy-oracle-vps.sh backup root@203.0.113.10
```

**Restore a backup** (careful — overwrites the current database):

```bash
./scripts/deploy-oracle-vps.sh restore root@203.0.113.10 blasti-2026-01-01.sql
```

**Automated safety net (Oracle Cloud):** Console → your instance →
**Boot volume backup policy** (assign *Bronze* = weekly, small extra cost) —
or simply rely on the `pg_dump` routine above. Keep both.

### Migrating to a NEW VPS (provider change or fresh instance)

Done it once? Do it again in four steps:

```bash
# 1 — dump the OLD server (from your computer):
./scripts/deploy-oracle-vps.sh backup root@OLD_IP

# 2 — install BLASTI on the NEW server (Parts 2–4):
./scripts/deploy-oracle-vps.sh install root@NEW_IP

# 3 — restore the data onto the NEW server:
./scripts/deploy-oracle-vps.sh restore root@NEW_IP blasti-YYYY-MM-DD.sql

# 4 — repoint every client at the NEW_IP (see Part 6.2):
#     desktop dev:      apps/desktop/.env       BLASTI_CLOUD_URL="http://NEW_IP"
#     installed .exe:   %LOCALAPPDATA%\Programs\BLASTI\resources\.env
#     phone:            apps/web/.env.production  NEXT_PUBLIC_API_URL=http://NEW_IP
#                       then rebuild: bun run build:mobile && bun run mobile:apk
```

The database (agencies, users, tickets) travels inside the `.sql` dump.
If you use file attachments, also copy the uploaded-files directory from
the old server's disk to the new one.

---

## Part 11 — Everyday operations cheat sheet

```bash
# ── from your computer ────────────────────────────────────────
./scripts/deploy-oracle-vps.sh status root@IP          # everything at a glance
./scripts/deploy-oracle-vps.sh logs  root@IP api       # api | web | db | caddy
./scripts/deploy-oracle-vps.sh update root@IP          # ship the latest code
./scripts/deploy-oracle-vps.sh backup root@IP          # dump the database

# ── on the server (ssh root@IP) ───────────────────────────────
systemctl status blasti-api blasti-web caddy   # are the services running?
systemctl restart blasti-api                   # restart one service
journalctl -u blasti-api -n 100 --no-pager     # last 100 API log lines
journalctl -u blasti-api -f                    # live-follow the API log (Ctrl-C stops)
docker logs --tail 100 blasti-db               # database logs
docker restart blasti-db                       # restart the database container
cat /etc/blasti/blasti.env                     # view the .env configuration (Part 6.1)
cd /opt/blasti                                 # the app's code (from GitHub)
```

---

## Part 12 — Troubleshooting

| Symptom | Likely cause → Fix |
|---|---|
| Installer line `[FAIL] could not detect the public IP` | Rare network hiccup → re-run `bash blasti-deploy.sh server-install` (it resumes safely) |
| `curl /api/health` says connection refused | API not running → `systemctl status blasti-api` and `journalctl -u blasti-api -n 50 --no-pager`; after fixing, `systemctl restart blasti-api` |
| `docker ps` shows blasti-db restarting/unhealthy | Check `docker logs blasti-db`; usually a mismatched `POSTGRES_PASSWORD` vs `DATABASE_URL` in `/etc/blasti/blasti.env` (Part 6.1) — keep them in sync |
| Web page loads but login spins | API unhealthy → check `curl http://127.0.0.1:3003/api/health` **on the server** and the API logs |
| Desktop probe shows **`/api/api/health` → 404** | `BLASTI_CLOUD_URL` has a trailing `/api` → remove it (bare origin only, Part 6.2) |
| Desktop: `[source: built-in default — NO cloud URL configured]` | Variable not found → create `apps/desktop/.env` exactly as in Part 6.2 and restart the app |
| Desktop: workspace locked / REVOKED after a wrong URL | Fix the URL, then log in **fresh** — a successful cloud login clears the revoked state |
| No HTTPS / certificate pending | DNS A-record not pointing at the VPS yet, or re-run `server-update --domain …` (Part 8). Caddy retries automatically |
| Ports unreachable from the internet (Oracle Cloud) | Two firewalls: ① the CLOUD Security List → add Ingress Rules TCP 22/80/443 (Part 2.7); ② the OS image ships a locked iptables → run once: `sudo iptables -F INPUT && sudo netfilter-persistent save` — then `curl http://IP/api/health` from your PC |
| `update` says "no git repo" | You installed long ago with the old method → re-run the Part 4 installer (it detects and refreshes the clone) |
| Build killed / "Killed" during update | VPS ran out of memory → the installer adds swap automatically on ≤4 GB; for manual runs: `sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
| Site reachable on the IP but not the domain | DNS not propagated (can take up to 24 h) → `ping your-domain` until it shows the VPS IP |
| Everything is slow / server unresponsive | Check memory: `free -h` (on the server). 4 GB instances are the comfortable minimum |

**Reset a service to factory settings** (last resort — wipes the database):

```bash
# on the server
docker stop blasti-db && docker rm blasti-db
docker volume rm blasti_pgdata
docker compose -f /opt/blasti/ops/postgres.compose.yml --env-file /etc/blasti/blasti.env up -d
systemctl restart blasti-api blasti-web
# the seed re-creates the default accounts on the next API start
```

---

## Part 13 — Signed Android releases on the VPS (AAB + APK)

The release pair — the **Google Play AAB** (payments stripped, Play policy)
and the **release APK** (full edition, distributed from the website) — is
built AND signed **on the VPS**, never on GitHub. The signing key uploaded in
Admin → Public Apps Settings → App Signing lives only on the server; it and
its passwords never travel through GitHub.

**First-time setup — one command on the VPS** (a bare server ships with no
JDK and no Android SDK; `keytool` comes INSIDE the JDK):

```bash
bash /opt/blasti/scripts/setup-android-build-env.sh
```

Idempotent — safe to re-run. It installs (with a no-root fallback into
`~/.blasti/`):

- a **JDK 21** (via `apt`/`dnf` when possible, otherwise an Eclipse Temurin
  tarball) → provides `java`, `javac` AND `keytool`. **JDK 21 is the BLASTI
  standard and it STAYS** — if you installed JDK 21 manually (as the admin
  did), the script DETECTS it and keeps it (supported range: 17–24; Gradle
  8.14.3 runs on 17–24, AGP 8.13 requires 17+). Among several valid JDKs the
  newest wins, so a manual 21 is never shadowed by an older 17. A JRE-only
  install is REJECTED (it has no keytool — the build fails in one line).
- the **Android SDK** (cmdline-tools + platform-tools + android-36 +
  build-tools, licenses accepted),
- `/opt/blasti/.android-env.json` — the toolchain path map every BLASTI
  process (API prechecks, `scripts/gradle.js`, keystore verification) reads
  when the environment has no `JAVA_HOME`/`ANDROID_HOME` (systemd has none).

Then, in the admin UI: **Public Apps Settings → App Signing** — the Java /
Android SDK / keytool prechecks turn green, **Verify stored key** becomes
available for any key uploaded before the JDK existed, and **Build on
server** runs the full two-pass build (play edition → AAB, direct edition →
signed APK, same key for both). The **Platform Settings → VPS Server** page
also shows the live build-toolchain state (JDK version + path, keytool,
Android SDK packages) plus every installed package/kit/tool on the server.

**Signing-key security (0.6.137 audit hardening):** the uploaded keystore and
its credentials are stored with defense-in-depth — no plaintext secrets on
the box:

- **Passwords encrypted at rest** — `blasti-release-signing.json` carries
  only AES-256-GCM ciphertext (`enc:v1:…`). The decryption master key lives
  OUTSIDE the repo at `~/.blasti/signing-master.key` (0600; override with
  `BLASTI_SIGNING_MASTER_KEY`). Older 0.6.133 plaintext configs are migrated
  automatically on first access.
- **Key material outside the repo** — the keystore lives in
  `~/.blasti/signing/` (0700 dir, 0600 file), so repo zips, backups and
  source exports can never carry it away. Legacy repo-stored copies are
  relocated automatically.
- **Build-time plaintext exists only in memory** — the build route and
  `scripts/gradle.js` decrypt the passwords and pass them to Gradle as env
  vars for that process only.
- **Permissions enforced on every access** — 0700/0600 everywhere; the
  App Signing page shows the live audit panel (encryption, location, master
  key source, permissions) so the state is always visible.
- **Secrets never leave the server** — GET responses carry presence flags
  only; GitHub/CI receive nothing (unchanged since 0.6.134).

**Update messages (0.6.137):** the update message shown to users for EVERY
kind of update is written in Admin → Public Apps Settings → **Update
Messages** (EN/AR/FR, placeholders `{version}` `{commit}` `{run}`
`{platform}` `{date}`): the installer release notes (app), the differential
patch message (delta) and the default push-campaign message (push). When a
template is configured it REPLACES the CI's hardcoded "Automated build from
commit xxx (run #N)" notes; empty kinds keep the old behaviour.

**Disk hygiene (automatic):** after EVERY build — success, failure or cancel
— the pipeline garbage-collects the workspace: the web export, all Gradle
outputs/intermediates and the repo-root artifact copies are deleted; only the
**signed AAB/APK** (stored under `storage/app-versions/`), the **last 10
build logs** and the **Gradle caches** are kept. Escape hatches:
`BLASTI_BUILD_KEEP_WORKSPACE=1` keeps everything for debugging;
`BLASTI_BUILD_CLEAN_GRADLE_CACHE=1` also wipes `~/.gradle` (makes the next
build slow again).

---

## Part 14 — Cost & sizing notes

| Plan / shape | RAM/vCPU | Verdict |
|---|---|---|
| **Oracle Always Free A1.Flex (ARM)** | up to 4 OCPU / 24 GB | ✅ **Free-forever tier — recommended** |
| Any 1 GB plan | 1 GB | ❌ Not enough for the Next.js build |
| Any 2 GB plan | 2 GB | ⚠️ Works (installer adds 2 GB swap) — testing/small teams |
| **Any 4 GB / 2 vCPU plan** | 4 GB | ✅ **Recommended (paid)** — comfortable builds + Postgres headroom |
| Any 8 GB plan | 8 GB | Many agencies / heavy ticket volume |

- Docker runs **only** the tiny Postgres container — the apps run natively,
  so a 4 GB VPS has plenty of headroom.
- Enable boot-volume backups (Oracle) or provider snapshots on top of the
  Part 10 `pg_dump` routine.
- Firewall keeps the database and app ports **invisible from the internet** —
  only Caddy's 80/443 are public.

---

*Automation behind this guide: `scripts/deploy-oracle-vps.sh`
(install / update / status / logs / backup / restore — plus the on-VPS
`server-install` / `server-update` / `server-watch-install` helpers) and
`scripts/watch-and-deploy.sh` (the engine behind the built-in auto-updater).
This guide is the single deployment reference.*
