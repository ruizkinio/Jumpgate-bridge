# Self-Hosting Jumpgate Bridge for $0/month (Single-Node Mode)

This kit runs Jumpgate Bridge in **production-hardened single-node mode** (`NODE_ENV=production` + `JUMPGATE_SINGLE_NODE=1`):

- **Zero external databases:** durable state (profiles, paired devices, imported providers, Trakt credentials, watch history) lives in one persistent SQLite volume (`/app/.data/jumpgate.sqlite3`), while short-lived pairing codes, playback claims, rate limits, and on-demand subtitle buffers live in process memory.
- **Full production security:** HTTPS `PUBLIC_BASE_URL`, HSTS, `Secure` cookies, CSRF protection, envelope encryption, SSRF private-IP blocking, and `/test-encrypt` disabled remain strictly enforced.
- **Trakt is optional:** if you omit `TRAKT_CLIENT_SECRET`, Bridge starts normally and fails closed cleanly on Trakt OAuth routes.
- **Always-on friendly:** uses ~80–120 MB RAM with sub-second startup and zero cold-start wake timeouts.

> **Scaling boundary:** Run strictly **one** Bridge container per SQLite volume (`replicas: 1`). Restarting the container preserves all durable SQLite state (profiles, devices, providers, Trakt tokens, history), while clearing in-flight 10-minute pairing codes, active playback claims, and cached subtitle buffers.

---

## 1. Prepare `.env` and Generate Secrets

Clone the repository onto your server or home machine, then enter `deploy/selfhost/`:

```bash
cd deploy/selfhost
cp .env.example .env
chmod 600 .env
```

Generate the four required security secrets (works with Node 24 installed locally, or via Docker without installing Node):

```bash
# With Node 24 locally (from the repository root):
npm run secrets:generate

# Or with Docker only (no local Node install required):
docker run --rm node:24-alpine node -e "const {randomBytes}=require('node:crypto');const s=()=>randomBytes(32).toString('base64url');const id='primary-'+new Date().getUTCFullYear();console.log('CONFIG_SECRET='+s());console.log('JUMPGATE_TOKEN_PEPPER='+s());console.log('JUMPGATE_ENVELOPE_PRIMARY_KEY_ID='+id);console.log('JUMPGATE_ENVELOPE_KEYRING='+JSON.stringify([{id,key:s()}]));"
```

Edit `deploy/selfhost/.env` and set:
- `PUBLIC_BASE_URL=https://bridge.yourdomain.com` (exact HTTPS origin, no trailing slash)
- `JUMPGATE_TRUST_PROXY=1`
- The four generated secret lines (`CONFIG_SECRET`, `JUMPGATE_TOKEN_PEPPER`, `JUMPGATE_ENVELOPE_PRIMARY_KEY_ID`, `JUMPGATE_ENVELOPE_KEYRING`)
- Optional `TRAKT_CLIENT_ID` / `TRAKT_CLIENT_SECRET` (register `https://bridge.yourdomain.com/auth/trakt/callback` if using Trakt) and `TMDB_API_KEY`.

---

## 2. Choose a $0/month Always-On Host

Avoid sleep-on-idle free PaaS tiers: a 30–50 second wake delay exceeds Stremio's stream/subtitle timeouts and pauses background Trakt/cleanup intervals. Use one of these always-on $0/month setups instead:

### Option A: Oracle Cloud Always Free (ARM VM + Caddy Auto-HTTPS)

Oracle Cloud Free Tier includes up to 4 Ampere A1 ARM OCPUs and 24 GB RAM always-on for $0/month (even a 1 OCPU / 1 GB VM is more than enough).

1. Provision an Always Free Ubuntu 24.04 ARM VM and install Docker Engine + Compose plugin.
2. Open TCP ports `80` and `443` in both the Oracle Cloud VCN Security List and the VM firewall (`ufw allow 80,443/tcp` or `iptables`).
3. Point a DNS `A` record (`bridge.yourdomain.com`) to the VM's public IP.
4. Uncomment `JUMPGATE_DOMAIN=bridge.yourdomain.com` in `deploy/selfhost/.env`.
5. Build and start Bridge + Caddy (automatic Let's Encrypt TLS):

```bash
docker compose --profile caddy up -d --build
```

Verify health:

```bash
curl -fsS https://bridge.yourdomain.com/health/ready
# {"ok":true,"status":"ready"}
```

### Option B: Google Cloud Always Free (`e2-micro` + Caddy Auto-HTTPS)

Google Cloud Free Tier includes one `e2-micro` VM (2 vCPU shared, 1 GB RAM, 30 GB standard persistent disk) in `us-west1`, `us-central1`, or `us-east1` for $0/month.

1. Create an `e2-micro` VM in an eligible US region with Debian/Ubuntu and check **Allow HTTP traffic** + **Allow HTTPS traffic**.
2. Add a small swap file so `docker build` never runs out of memory on 1 GB RAM:

```bash
sudo fallocate -l 1G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

3. Install Docker Engine + Compose plugin, point DNS `A` record (`bridge.yourdomain.com`) to the VM IP, uncomment `JUMPGATE_DOMAIN=bridge.yourdomain.com` in `.env`, and run:

```bash
docker compose --profile caddy up -d --build
```

### Option C: Home PC / Mini-PC / NAS + Cloudflare Tunnel (Zero Open Ports)

Ideal if you already run an always-on home PC, Raspberry Pi, mini-PC, or NAS — no router port forwarding and no static public IP needed.

1. In Cloudflare Zero Trust (**Networks -> Tunnels**), create a new Cloudflared tunnel and copy its token.
2. Add a **Public Hostname** route in that tunnel:
   - Subdomain/Domain: `bridge.yourdomain.com`
   - Service: `HTTP` -> `bridge:7515`
3. In `deploy/selfhost/.env`, set:
   - `PUBLIC_BASE_URL=https://bridge.yourdomain.com`
   - `JUMPGATE_TRUST_PROXY=1`
   - `CLOUDFLARE_TUNNEL_TOKEN=<your-tunnel-token>`
4. Build and start Bridge + `cloudflared`:

```bash
docker compose --profile tunnel up -d --build
```

Verify health:

```bash
curl -fsS https://bridge.yourdomain.com/health/ready
# {"ok":true,"status":"ready"}
```

---

## 3. Connect Jumpgate (Kodi) and Stremio

1. Open **Jumpgate** on Android / Android TV -> **Jumpgate Profile Manager** -> **Advanced: Bridge Server (Self-Hosted)** -> enter `https://bridge.yourdomain.com` and save.
2. Start normal **Pair-First Setup** in Jumpgate to get your short pairing code.
3. Open `https://bridge.yourdomain.com/configure` in a browser, pair Jumpgate with that code, import your Stremio profile providers, and install the private addon URL on that matching Stremio profile only (never tick **Apply for all profiles**).

---

## 4. Backups and Upgrades

Because encrypted records in SQLite depend on the keys in `.env`, back up **both** `.env` and the `jumpgate-data` volume (store `.env` encrypted separately):

```bash
# Consistent SQLite snapshot into ./jumpgate-backup.sqlite3
docker compose exec bridge node -e "const DB=require('better-sqlite3');const db=new DB('/app/.data/jumpgate.sqlite3',{readonly:true});db.backup('/app/.data/backup.sqlite3').then(()=>{db.close();process.exit(0);});"
docker compose cp bridge:/app/.data/backup.sqlite3 ./jumpgate-backup.sqlite3
docker compose exec bridge rm -f /app/.data/backup.sqlite3
```

To upgrade to a newer commit:

```bash
git pull --ff-only
docker compose --profile <caddy|tunnel> up -d --build
```
