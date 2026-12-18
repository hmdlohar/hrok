# hrok — VPS Setup

One-time provisioning. ~10 minutes on a fresh VPS, less on one that
already runs Caddy (see §2b).
Debian/Ubuntu commands shown; other distros need manual equivalents.

You need: root (or sudo), a domain whose DNS you control, a VPS IP.

## 0. DNS first (so ACME works later)

At your registrar, point both records at the VPS IP:

```
A  @          -> <VPS_IP>
A  *.<domain> -> <VPS_IP>
```

Get the IP with `hostname -I | awk '{print $1}'`.

Plus one record for the domain itself — clients dial it and it serves
the home page with copy-paste commands (`SIGNALING_HOST` in §3). The
wildcard does NOT cover the bare name:

```
A  <domain>   -> <VPS_IP>
```

## 1. Node.js 20

Skip if `node -v` is already v18+.

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo bash -
sudo apt-get install -y nodejs
node -v
```

Non-Debian distros: install Node 20+ from your package manager, then
continue below.

## 2. Caddy (systemd-owned)

Skip if `caddy version` already works.

```bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
sudo install -m 0755 -d /usr/share/keyrings
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
sudo apt-get update
sudo apt-get install -y caddy
caddy version   # must be >= v2.7 (hrok's snippet uses stream_close_delay)
```

Enable + start the service. **On a fresh VPS this blanks
`/etc/caddy/Caddyfile` — back it up first if the machine already
serves something:**

```bash
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig  # if it has content
echo "" | sudo tee /etc/caddy/Caddyfile
sudo systemctl enable caddy
sudo systemctl restart caddy
```

## 2b. Caddy already serving something? (coexist, don't wipe)

**Skip the blanking step above.** hrok never rewrites your Caddyfile —
it writes only its own snippet (`/etc/caddy/hrok-tunnels.caddy`) and
adds one `import` line to your existing file. Your site blocks are left
alone.

What you must do manually, once:

1. Pick a domain (or subdomain) for tunnels that does NOT collide with
   existing sites, e.g. tunnels on `*.tun.example.com` while your app
   serves `app.example.com`. Add the wildcard DNS:
   `A *.tun.example.com -> <VPS_IP>`.
2. Make sure that domain isn't already claimed by an existing site block
   (Caddy routes by hostname — first match wins, duplicates warn). Same
   for the home/signaling host `SIGNALING_HOST` (usually `BASE_DOMAIN` itself).
3. Use that domain as `BASE_DOMAIN` in §3 below. On startup the
   server appends `import /etc/caddy/hrok-tunnels.caddy` to your
   Caddyfile and reloads — verify with
   `caddy fmt --overwrite /etc/caddy/Caddyfile && systemctl reload caddy`
   if the reload ever complains.

Optional, lets Caddy bind :80/:443 without root:

```bash
sudo setcap 'cap_net_bind_service=+ep' "$(command -v caddy)"
```

## 3. hrok server

```bash
git clone <repo-url> /opt/hrok   # or wherever you keep it
cd /opt/hrok
npm install
```

Generate one client token per machine (or one shared by all — your call;
the server just accepts any token in the list):

```bash
openssl rand -hex 32   # repeat per token
```

Write `.env` (production values — note `HTTPS_ENABLED=true` so Caddy
provisions ACME certs on :443; `chmod 600 .env`, it holds the tokens):

```
SIGNALING_PORT=8081
# Home page + clients at https/wss://<your-domain> (Caddy -> 127.0.0.1:8081).
SIGNALING_HOST=<your-domain>
# Required, comma-separated. Server refuses to start without it.
# Revoke a machine: delete its token, pm2 restart hrok.
AUTH_TOKENS=<laptop-token>,<robot-token>
# Admin login on the home page (shows tunnels + client tokens). Another
# `openssl rand -hex 32`. Leave unset to disable the admin view.
ADMIN_TOKEN=<admin-token>
PORT_RANGE_START=9000
PORT_RANGE_END=9100
BASE_DOMAIN=<your-domain>
HTTPS_ENABLED=true
# Optional: raw TCP tunnels (hrok --tcp=PORT, e.g. the built-in proxy).
# Leave out to disable. Must not overlap PORT_RANGE.
TCP_PORT_RANGE_START=10000
TCP_PORT_RANGE_END=10049
```

## 4. Firewall

Skip if you don't use UFW. **Order matters: allow SSH before enabling,
or you lock yourself out.**

```bash
sudo ufw allow OpenSSH   # or: sudo ufw allow 22/tcp
sudo ufw --force enable
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 10000:10049/tcp  # only if TCP_PORT_RANGE is set (raw TCP tunnels)
```

Cloud VPS? Open the same ports in the provider's firewall/security group.

Signaling (`8081`) and `9000-9100` stay localhost-only (Caddy dials
them). The server binds them to `127.0.0.1`, so they're unreachable
from outside even without UFW — don't open them. Upgrading an older
install that had opened 8081: `sudo ufw delete allow 8081/tcp`.

## 5. Run the server under pm2

```bash
sudo npm install -g pm2
pm2 start /opt/hrok/server.js --name hrok --cwd /opt/hrok
pm2 save
pm2 startup systemd -u root --hp /root  # prints a command — run it
```

## 6. Verify

```bash
pm2 status          # hrok should be online
pm2 logs hrok       # watch for "Client assigned port ..."
systemctl is-active caddy
ss -ltnp | grep 8081   # must show 127.0.0.1:8081, not 0.0.0.0
head -5 /etc/caddy/hrok-tunnels.caddy   # signaling site for <your-domain> first
curl -s https://<your-domain>/ | grep -c 'Admin login'   # home page up -> 1
```

From your laptop:

```bash
node client.js --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
# visit https://myapp.<your-domain>

# raw TCP tunnel + built-in proxy (needs TCP_PORT_RANGE):
node client.js --server=wss://<your-domain> --token=<token> --tcp=10000 --proxy=robot:<secret>
curl -x http://robot:<secret>@<VPS_IP>:10000 https://api.ipify.org   # prints the client machine's IP
```

## 7. Binary clients (end users, no Node needed)

One-liners (download the latest release, no admin/sudo; re-run to
upgrade):

```bash
# Linux x64 -> ~/.local/bin/hrok
curl -fsSL https://raw.githubusercontent.com/hmdlohar/hrok/main/install.sh | sh
```
```powershell
# Windows x64 -> %LOCALAPPDATA%\hrok\hrok.exe, added to user PATH
irm https://raw.githubusercontent.com/hmdlohar/hrok/main/install.ps1 | iex
```

Or download `hrok.exe` / `hrok` (Linux x64, `chmod +x`) from the repo's
GitHub Releases by hand. Releases are built automatically from `v*` tags
by the release workflow — to cut one:
`git tag v1.0.0 && git push origin v1.0.0`. The installers fetch
`releases/latest/download/<file>`, so they need a published (non-draft)
release with both assets. Linux binary service verbs: same as §8
(`--startup [--user]`). The rest of this section is Windows.

Upgrading with `install.ps1` while the service runs is fine: it renames
the locked exe to `hrok.exe.old` and drops the new one in place; the
service picks it up on its next restart (`sc stop` + `sc start`).

Run a tunnel from any prompt (same flags as the node client):

```powershell
.\hrok.exe --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
```

Start with the machine / survive crashes as a Windows service:

```powershell
.\hrok.exe --startup --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
# one UAC prompt; service 'hrok-myapp' installs and starts.
# logs: <exe dir>\daemon\hrok-myapp.out.log / .err.log

.\hrok.exe --remove --subdomain=myapp   # stop + uninstall
```

Use this Windows machine's IP as a proxy (server needs `TCP_PORT_RANGE`, §3):

```powershell
.\hrok.exe --startup --server=wss://<your-domain> --token=<token> --tcp=10000 --proxy=robot:<secret>
# service 'hrok-tcp10000'; proxy URL: http://robot:<secret>@<VPS_IP>:10000
.\hrok.exe --remove --tcp=10000
```

Notes for support:

- Service name is `hrok-<subdomain>` (`hrok` if no subdomain). Re-running
  `--startup` with different flags reinstalls with the new flags.
- If the service flaps, the cause is in `daemon\hrok-<sub>.err.log` —
  usually a rejected subdomain, a rejected token (`401`) or an
  unreachable `--server`.
- Keep the exe where it was first run: the service points at that path
  (`sc qc hrok-myapp` shows it). Moving the exe requires `--startup` again.
- **Upgrading the exe** (no reinstall — the service runs whatever exe
  is at its path; flags, auto-start and recovery settings are kept).
  Admin prompt:
  ```powershell
  sc qc hrok-myapp     # BINARY_PATH_NAME = where the exe lives
  sc stop hrok-myapp   # a running exe is locked
  copy /Y <new>\hrok.exe <that path>\hrok.exe
  sc start hrok-myapp
  ```
  The wire protocol is stable, so old clients keep working against a
  newer server — upgrading clients is optional unless release notes say
  otherwise. Exception: servers with auth need clients that know
  `--token` (see Maintenance → Migrating to auth + wss).

## 8. npm clients (Windows / Linux / macOS, Node ≥20)

Publishing (maintainer, once per release): bump `version` in
`package.json`, `npm login`, `npm publish`. Only `client.js` ships.

End users:

```bash
npm i -g @hmdlohar/hrok
hrok --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
npx @hmdlohar/hrok --local=3000 ...   # one-off, no install (not with --startup)
```

Start with the machine — same verbs on every OS:

```bash
hrok --startup --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
hrok --remove --subdomain=myapp
```

Don't type `sudo hrok` — with nvm, sudo can't find node. hrok asks for
sudo itself, passing absolute paths.

No sudo at all? Add `--user` (Linux/macOS) for a per-user service:

```bash
hrok --startup --user --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
hrok --remove --user --subdomain=myapp
# Linux logs: journalctl --user-unit hrok-myapp -f
# macOS logs: ~/Library/Logs/hrok-myapp.log
```

Linux `--user` also runs at boot if linger is on (hrok tries
`loginctl enable-linger`; if denied, ask an admin for
`sudo loginctl enable-linger <you>`). macOS `--user` starts at login only.

- **Linux:** asks for sudo; installs systemd unit `hrok-myapp` running
  as you. Logs: `journalctl -u hrok-myapp -f`. Needs systemd — on
  Alpine etc. use pm2 instead.
- **macOS:** asks for sudo; installs `/Library/LaunchDaemons/hrok-myapp.plist`.
  Logs: `/var/log/hrok-myapp.log`.
- **Windows:** one UAC prompt, like the exe. Files + logs in
  `%ProgramData%\hrok\`.
- **Upgrade:** `npm i -g @hmdlohar/hrok`, then restart the service
  (`sudo systemctl restart hrok-myapp` / `sc stop` + `sc start` /
  `sudo launchctl kickstart -k system/hrok-myapp`; with `--user`:
  `systemctl --user restart hrok-myapp` /
  `launchctl kickstart -k gui/$(id -u)/hrok-myapp`).
- **Changed Node version (nvm, reinstall)?** The service pins the old
  node path — run `--startup` again.

## Maintenance

- Update: `cd /opt/hrok && git pull && npm install && pm2 restart hrok`.
  Restart drops all tunnels for ~1-2s; clients reconnect on their own.
  Sanity check: `ss -ltnp | grep ':90'` shows tunnel ports on
  `127.0.0.1` only.
- Change domain/port range: edit `.env`, then `pm2 restart hrok`.
- Logs: `pm2 logs hrok`. Status: `pm2 status`.
- Rotate/revoke a token: edit `AUTH_TOKENS` in `.env`, `pm2 restart hrok`.
  Clients with a removed token exit with a 401 error (services
  restart-loop until re-installed with `--startup ... --token=<new>`).
- **Migrating to auth + wss** (servers set up before tokens existed):
  upgrade Caddy to ≥ 2.7; add `AUTH_TOKENS` + `SIGNALING_HOST` to
  `.env`; `git pull && npm install && pm2 restart hrok`;
  `sudo ufw delete allow 8081/tcp`. Every client must then be upgraded
  (older ones have no `--token`) and re-run with
  `--server=wss://<your-domain> --token=<token>` (`--startup` again
  for services). Old `ws://<VPS_IP>:8081` clients can no longer connect.
- **Had `SIGNALING_SUBDOMAIN=hrok`?** It's gone (ignored now): set
  `SIGNALING_HOST=hrok.<your-domain>` to keep existing clients working,
  or `SIGNALING_HOST=<your-domain>` + the `A <domain>` record (§0) and
  re-run clients with `--server=wss://<your-domain>`. Add `ADMIN_TOKEN`
  for the admin view. `pm2 restart hrok`.
- Caddy routes live in `/etc/caddy/hrok-tunnels.caddy` (auto-imported
  from your Caddyfile) — never hand-edit that snippet while hrok runs.
  Your own site blocks are untouched.
