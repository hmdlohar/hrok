# hrok

Expose a local TCP port on a public subdomain. A tiny self-hosted ngrok:
one Node server on your VPS behind Caddy (automatic HTTPS), one client
on your machine. Nothing else.

```
browser ─▶ https://myapp.example.com ─▶ Caddy ─▶ hrok server ══wss══▶ hrok client ─▶ localhost:3000
```

## Install the client

**Linux (x64)** — installs to `~/.local/bin`, no sudo:

```bash
curl -fsSL https://raw.githubusercontent.com/hmdlohar/hrok/main/install.sh | sh
```

**Windows (x64, PowerShell)** — installs to `%LOCALAPPDATA%\hrok` and adds it to PATH, no admin:

```powershell
irm https://raw.githubusercontent.com/hmdlohar/hrok/main/install.ps1 | iex
```

**Any OS with Node ≥20** (incl. macOS):

```bash
npm i -g @hmdlohar/hrok
```

Or grab `hrok` / `hrok.exe` from [Releases](https://github.com/hmdlohar/hrok/releases).
Re-running an installer upgrades in place.

## Use

```bash
hrok --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
# -> https://myapp.<your-domain>
```

| Flag | Default | |
|---|---|---|
| `--server=` | `ws://localhost:8081` | your hrok server |
| `--token=` | — | Auth token from the server's `AUTH_TOKENS` (wrong/missing → exits with a 401 error) |
| `--local=` | `127.0.0.1:3000` | `PORT` or `HOST:PORT` to expose |
| `--subdomain=` | random | `a-z0-9-`, max 63 chars |
| `--tcp=` | — | Raw public TCP port on the server instead of a subdomain (no Caddy). Server must allow it in `TCP_PORT_RANGE_START/END` |
| `--proxy=` | — | `USER:PASS`. Run a built-in HTTP proxy (CONNECT + http) and tunnel to it instead of `--local` |

### Raw TCP port (SSH, databases, …)

```bash
hrok --server=wss://<your-domain> --token=<token> --tcp=10001 --local=22
# -> <your-domain>:10001, e.g. ssh -p 10001 user@<your-domain>
hrok --remove --tcp=10001   # if installed with --startup (service hrok-tcp10001)
```

No TLS, no auth added — the app must protect itself. The port must be in
the server's `TCP_PORT_RANGE_START/END` and open in its firewall.

### Use this machine's IP as a proxy

```bash
hrok --server=wss://<your-domain> --token=<token> --tcp=10000 --proxy=robot:<secret>
# robot/browser proxy: http://robot:<secret>@<VPS_IP>:10000
```

Service: same flags with `--startup` (service `hrok-tcp10000`); remove with
`hrok --remove --tcp=10000`.

The client reconnects on its own and keeps its subdomain across blips.

## Run at startup

```bash
hrok --startup --server=wss://<your-domain> --token=<token> --local=3000 --subdomain=myapp
hrok --remove --subdomain=myapp
```

- **Windows:** service `hrok-myapp` (one UAC prompt).
- **Linux:** systemd unit (asks for sudo itself; don't type `sudo hrok`).
- **macOS:** launchd daemon (asks for sudo itself).
- **No sudo?** Add `--user` (Linux/macOS) for a per-user service. Pass
  `--user` to `--remove` too.

Same flags again with `--startup` replaces the service. Details and logs:
[SETUP.md §7–8](SETUP.md).

## Run the server

One VPS with DNS for `example.com` and `*.example.com`, Node 20, Caddy and
pm2. `https://example.com` then shows a home page with copy-paste install
and connect commands; log in there with `ADMIN_TOKEN` to see connected
tunnels and get commands with a real token filled in. Step-by-step: [SETUP.md](SETUP.md). How it works:
[ARCHITECTURE.md](ARCHITECTURE.md).

## Develop

```bash
npm install
npm test               # end-to-end: real server + client, temp Caddyfile
npm run build:win      # dist/hrok.exe
npm run build:linux    # dist/hrok
```

Releases: push a `v*` tag; GitHub Actions builds both binaries and
attaches them to the release.

License: ISC
