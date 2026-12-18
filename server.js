const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const CaddyManager = require('./CaddyManager');
require('dotenv').config();

function envInt(name, def) {
    const n = Number(process.env[name] || def);
    if (!Number.isInteger(n)) {
        console.error(`${name} must be an integer, got '${process.env[name]}'`);
        process.exit(1);
    }
    return n;
}

const SIGNALING_PORT = envInt('SIGNALING_PORT', 8081);
const PORT_RANGE_START = envInt('PORT_RANGE_START', 9000);
const PORT_RANGE_END = envInt('PORT_RANGE_END', 9100);
// Raw TCP tunnels (client --tcp=PORT): the exact port is bound on 0.0.0.0,
// no subdomain, no Caddy. Unset = feature off. Must not overlap 9000-9100.
const TCP_PORT_RANGE_START = envInt('TCP_PORT_RANGE_START', 0);
const TCP_PORT_RANGE_END = envInt('TCP_PORT_RANGE_END', 0);
const BASE_DOMAIN = process.env.BASE_DOMAIN || 'local.test';
const HTTPS_ENABLED = process.env.HTTPS_ENABLED === 'true';

// Only lowercase alphanumerics + hyphens, cannot start/end with hyphen.
// Prevents Caddyfile injection via crafted subdomain.
const SUBDOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// Shared secrets, comma-separated: one for everyone or one per machine
// (revoke = delete it here + restart). Required: never an open server.
const AUTH_TOKENS = (process.env.AUTH_TOKENS || '').split(',').map(t => t.trim()).filter(Boolean);
if (!AUTH_TOKENS.length) {
    console.error('AUTH_TOKENS is not set: refusing to start an open tunnel server (see SETUP.md §3).');
    process.exit(1);
}
// Separate secret for the status page's admin view. Unset = admin off.
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
// Caddy serves the home page + signaling ws on this host (wss when
// HTTPS_ENABLED), e.g. the bare BASE_DOMAIN. Every label is checked with
// the subdomain regex: this string reaches the Caddy snippet.
const SIGNALING_HOST = (process.env.SIGNALING_HOST || '').toLowerCase();
if (SIGNALING_HOST && !SIGNALING_HOST.split('.').every(l => SUBDOMAIN_RE.test(l))) {
    console.error(`SIGNALING_HOST '${SIGNALING_HOST}' is not a valid hostname.`);
    process.exit(1);
}
// A host one label under BASE_DOMAIN would collide with a tunnel of that
// name (two Caddy sites, one hostname -> failed reload): reserve it.
const RESERVED_SUBDOMAIN = SIGNALING_HOST.endsWith(`.${BASE_DOMAIN}`) ? SIGNALING_HOST.slice(0, -BASE_DOMAIN.length - 1) : '';

function bearerMatches(req, tokens) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return false;
    const got = Buffer.from(m[1]);
    return tokens.some(t => {
        const b = Buffer.from(t);
        return t && b.length === got.length && crypto.timingSafeEqual(b, got);
    });
}

// Above this many queued ws bytes, pause the TCP socket feeding it.
const WS_HIGH_WATER = 1024 * 1024;
// How long a subdomain's current owner gets to answer a ping before a
// new claimant takes the name over (see probeOwner).
const PROBE_TIMEOUT = 3000;

// One loopback port, two jobs: plain GETs get the status page/API,
// upgrades get the tunnel ws. Caddy (TLS) is the sole way in.
const HOME_HTML = fs.readFileSync(path.join(__dirname, 'home.html'));
const httpServer = http.createServer(handleHttp);
// Bearer token on the upgrade request; a miss is a 401 before any ws exists.
const wss = new WebSocket.Server({
    server: httpServer,
    verifyClient: ({ req }) => bearerMatches(req, AUTH_TOKENS)
});
httpServer.listen(SIGNALING_PORT, '127.0.0.1');
wss.on('error', (err) => {
    console.error('Signaling server error:', err.message);
});
// ponytail: fixed 30s heartbeat, env-tunable if ops ever needs it.
const HEARTBEAT_INTERVAL = 30000;
const hbTimer = setInterval(() => {
    for (const ws of wss.clients) {
        if (ws.isAlive === false) {
            try { ws.terminate(); } catch (e) {}
            continue;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch (e) {}
    }
}, HEARTBEAT_INTERVAL);
if (typeof hbTimer.unref === 'function') hbTimer.unref();
wss.on('close', () => clearInterval(hbTimer));
const clientTunnels = new Map(); // Maps publicPort -> { ws, publicServer, subdomain }
const subdomainMap = new Map(); // Maps subdomain -> publicPort
// Every tunnel assigned since this process started, for the status page's
// "disconnected" rows. key ('sub' or 'tcp:PORT') -> { url, tcp, ip, since, lastSeen }.
// ponytail: memory only, lost on restart, capped at SEEN_MAX (oldest dropped).
const seen = new Map();
const SEEN_MAX = 500;

function tunnelUrl(info) {
    return info.tcp ? `tcp://${BASE_DOMAIN}:${info.publicPort}` : `${HTTPS_ENABLED ? 'https' : 'http'}://${info.subdomain}.${BASE_DOMAIN}`;
}

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
};

function handleHttp(req, res) {
    const url = (req.url || '/').split('?')[0];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, SECURITY_HEADERS);
        return res.end();
    }
    if (url === '/') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(HOME_HTML);
    }
    if (url === '/api/status') {
        const json = (code, obj) => {
            res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(obj));
        };
        if (!ADMIN_TOKEN) return json(404, { error: 'Admin is disabled on this server (ADMIN_TOKEN not set).' });
        if (!bearerMatches(req, [ADMIN_TOKEN])) return json(401, { error: 'Invalid admin token.' });
        return json(200, status());
    }
    res.writeHead(404, SECURITY_HEADERS);
    res.end();
}

function status() {
    const live = new Map();
    for (const [, info] of clientTunnels) {
        if (!info.publicServer.listening) continue;
        const name = info.tcp ? `tcp:${info.publicPort}` : info.subdomain;
        live.set(name, {
            name, url: tunnelUrl(info), tcp: info.tcp, ip: info.ws.clientIp, since: info.since,
            sessions: info.sessions.size, connected: true
        });
    }
    const tunnels = [...live.values()];
    for (const [key, s] of seen) {
        if (!live.has(key)) tunnels.push({ ...s, sessions: 0, connected: false });
    }
    // Client tokens go to the admin only, for the copy-command box.
    return { now: Date.now(), clients: wss.clients.size, tokens: AUTH_TOKENS, tunnels };
}

const caddy = new CaddyManager({
    baseDomain: BASE_DOMAIN,
    httpsEnabled: HTTPS_ENABLED,
    caddyfilePath: process.env.CADDYFILE_PATH,
    signalingHost: SIGNALING_HOST,
    signalingPort: SIGNALING_PORT
});
// Startup write: the signaling route must exist before any tunnel does,
// and a crashed previous run's stale routes get dropped.
syncCaddy();

function safeSend(ws, obj, cb) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
        ws.send(JSON.stringify(obj), cb);
        return true;
    } catch (e) {
        return false;
    }
}

function rejectAndClose(ws, message) {
    safeSend(ws, { type: 'ERROR', message });
    // Delay close one tick so the ERROR frame flushes before the handshake.
    setTimeout(() => { try { ws.close(); } catch (e) {} }, 50);
}

function syncCaddy() {
    const tunnelConfig = new Map();
    for (const [, info] of clientTunnels) {
        if (!info.tcp) tunnelConfig.set(info.subdomain, info.publicPort);
    }
    caddy.updateCaddyfile(tunnelConfig);
}

function cleanupTunnels(ws) {
    let changed = false;
    for (const [port, info] of clientTunnels) {
        if (info.ws === ws) {
            console.log(`Client on port ${port} (${info.tcp ? 'tcp' : info.subdomain}) disconnected`);
            const s = seen.get(info.tcp ? `tcp:${port}` : info.subdomain);
            if (s && s.since === info.since) s.lastSeen = Date.now();
            try { info.publicServer.close(); } catch (e) {}
            clientTunnels.delete(port);
            if (info.tcp) continue;
            subdomainMap.delete(info.subdomain);
            changed = true;
        }
    }
    if (changed) syncCaddy();
}

wss.on('connection', (ws, req) => {
    // Caddy sets X-Forwarded-For; only Caddy can reach this loopback port.
    ws.clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // sessionId -> public-side socket. Single map per ws, routed by ONE
    // message handler (previously a new ws.on('message') was added per
    // TCP connection and never removed -> listener leak).
    const sessions = new Map();

    ws.on('message', (data) => {
        let msg;
        try {
            msg = JSON.parse(data);
        } catch (e) { return; }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'REQUEST_TUNNEL') {
            if (msg.tcpPort !== undefined && msg.tcpPort !== null) handleTcpRequest(ws, msg.tcpPort, sessions);
            else handleTunnelRequest(ws, msg.requestedSubdomain, sessions);
        } else if (msg.type === 'DATA' && typeof msg.sessionId === 'string') {
            const socket = sessions.get(msg.sessionId);
            if (socket && typeof msg.payload === 'string') {
                // ponytail: no backpressure toward a slow public reader —
                // writes buffer in memory. Needs PAUSE/RESUME frames (or
                // ws.pause(), which stalls every session) if bulk downloads
                // to slow clients ever matter.
                try {
                    socket.write(Buffer.from(msg.payload, 'base64'));
                } catch (e) {}
            }
        } else if (msg.type === 'CLOSE_CONNECTION' && typeof msg.sessionId === 'string') {
            const socket = sessions.get(msg.sessionId);
            sessions.delete(msg.sessionId);
            if (socket) {
                try { socket.destroy(); } catch (e) {}
            }
        }
    });

    ws.on('close', () => {
        for (const [, socket] of sessions) {
            try { socket.destroy(); } catch (e) {}
        }
        sessions.clear();
        cleanupTunnels(ws);
    });

    ws.on('error', () => {});
});

function randomName() {
    return Math.random().toString(36).substring(2, 8);
}

const taken = (name) => subdomainMap.has(name) || name === RESERVED_SUBDOMAIN;

function pickSubdomain(name) {
    name = name || randomName();
    if (taken(name)) {
        const suffix = Math.random().toString(36).substring(2, 4);
        name = `${name.slice(0, 63 - suffix.length - 1)}-${suffix}`;
    }
    while (taken(name)) name = randomName();
    return name;
}

// A reconnecting client may find its own old, half-open ws still holding
// the name (server notices dead peers only after up to 60s). Ping the
// owner: no pong in PROBE_TIMEOUT → it's dead, reap it now and hand the
// name over. A live owner keeps it; the claimant gets a suffix.
function probeOwner(owner, cb) {
    let done = false;
    const finish = (alive) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        owner.removeListener('pong', onPong);
        cb(alive);
    };
    const onPong = () => finish(true);
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT);
    owner.on('pong', onPong);
    try { owner.ping(); } catch (e) { finish(false); }
}

function handleTunnelRequest(ws, requestedSubdomain, sessions) {
    if (requestedSubdomain !== undefined && requestedSubdomain !== null && requestedSubdomain !== '') {
        if (typeof requestedSubdomain !== 'string' || !SUBDOMAIN_RE.test(requestedSubdomain)) {
            rejectAndClose(ws, 'Invalid subdomain (use 1-63 chars: a-z, 0-9, hyphen)');
            return;
        }
    }
    // One tunnel per connection: otherwise a single socket can loop
    // REQUEST_TUNNEL and drain the whole port pool.
    if (ws.tunnelRequested) return;
    ws.tunnelRequested = true;

    const ownerPort = requestedSubdomain ? subdomainMap.get(requestedSubdomain) : undefined;
    if (ownerPort === undefined) {
        bindTunnel(ws, pickSubdomain(requestedSubdomain), sessions, PORT_RANGE_START);
        return;
    }
    const owner = clientTunnels.get(ownerPort).ws;
    probeOwner(owner, (alive) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!alive) {
            console.log(`Owner of '${requestedSubdomain}' missed probe, reaping it`);
            try { owner.terminate(); } catch (e) {}
            cleanupTunnels(owner);
        }
        bindTunnel(ws, pickSubdomain(requestedSubdomain), sessions, PORT_RANGE_START);
    });
}

// Raw TCP tunnel on the exact port the client asked for. Same owner probe
// as subdomains: a reconnecting client reclaims its port from its own
// half-open ws; a live owner keeps it and the claimant is rejected.
function handleTcpRequest(ws, tcpPort, sessions) {
    if (!TCP_PORT_RANGE_START || !TCP_PORT_RANGE_END) {
        rejectAndClose(ws, 'TCP tunnels are disabled on this server');
        return;
    }
    if (!Number.isInteger(tcpPort) || tcpPort < TCP_PORT_RANGE_START || tcpPort > TCP_PORT_RANGE_END) {
        rejectAndClose(ws, `TCP port must be ${TCP_PORT_RANGE_START}-${TCP_PORT_RANGE_END}`);
        return;
    }
    if (ws.tunnelRequested) return;
    ws.tunnelRequested = true;

    const owner = clientTunnels.get(tcpPort)?.ws;
    if (!owner) {
        bindTunnel(ws, null, sessions, tcpPort, true);
        return;
    }
    probeOwner(owner, (alive) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (alive) {
            rejectAndClose(ws, `TCP port ${tcpPort} is in use by another client`);
            return;
        }
        console.log(`Owner of tcp port ${tcpPort} missed probe, reaping it`);
        try { owner.terminate(); } catch (e) {}
        cleanupTunnels(owner);
        bindTunnel(ws, null, sessions, tcpPort, true);
    });
}

// Reserves the first free port >= fromPort plus the subdomain
// synchronously (so concurrent requests can't double-book), then
// listens. EADDRINUSE (a foreign process on that port) moves on to the
// next port instead of failing every client that lands on it.
// tcp: bind exactly fromPort on 0.0.0.0, no subdomain, no Caddy route.
function bindTunnel(ws, subdomain, sessions, fromPort, tcp = false) {
    let port = fromPort;
    while (!tcp && port <= PORT_RANGE_END && clientTunnels.has(port)) port++;
    if (!tcp && port > PORT_RANGE_END) {
        rejectAndClose(ws, 'No public ports available');
        return;
    }

    const publicServer = net.createServer((socket) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            socket.destroy();
            return;
        }
        let session;
        do {
            session = Math.random().toString(36).substring(2, 8);
        } while (sessions.has(session));
        sessions.set(session, socket);
        safeSend(ws, { type: 'NEW_CONNECTION', sessionId: session });
        socket.on('data', (data) => {
            // Backpressure: pause this socket while the ws is backed up;
            // resume once the frame we just queued has been flushed.
            const sent = safeSend(ws, {
                type: 'DATA',
                sessionId: session,
                payload: data.toString('base64')
            }, () => socket.resume());
            if (sent && ws.bufferedAmount > WS_HIGH_WATER) socket.pause();
        });
        // 'close' (not 'end') so half-closed/reset sockets also notify
        // the client and release the session entry.
        socket.on('close', () => {
            if (sessions.delete(session)) {
                safeSend(ws, { type: 'CLOSE_CONNECTION', sessionId: session });
            }
        });
        socket.on('error', () => {
            socket.destroy();
        });
    });

    const info = { ws, publicServer, subdomain, publicPort: port, tcp, sessions, since: Date.now() };
    clientTunnels.set(port, info);
    if (!tcp) subdomainMap.set(subdomain, port);

    publicServer.on('error', (err) => {
        if (publicServer.listening) {
            console.error(`Public server error on port ${port}:`, err.message);
            return;
        }
        // Bind failed: release the reservation (only if still ours — the
        // ws may have closed and been cleaned up meanwhile).
        if (clientTunnels.get(port)?.publicServer !== publicServer) return;
        clientTunnels.delete(port);
        if (tcp) {
            console.error(`TCP port ${port} bind failed:`, err.message);
            rejectAndClose(ws, `TCP port ${port} could not be bound (${err.code || err.message})`);
            return;
        }
        subdomainMap.delete(subdomain);
        if (err.code === 'EADDRINUSE') {
            console.error(`Port ${port} in use by another process, trying next`);
            bindTunnel(ws, subdomain, sessions, port + 1);
            return;
        }
        console.error(`Public server error on port ${port}:`, err.message);
        rejectAndClose(ws, 'Failed to bind public port');
    });

    // Subdomain tunnels bind loopback only: Caddy is the sole entry point
    // (TLS, host routing). TCP tunnels are public by design — the firewall
    // (TCP range open in UFW) and the app's own auth guard them.
    publicServer.listen(port, tcp ? '0.0.0.0' : '127.0.0.1', () => {
        // ws closed during the async bind: cleanupTunnels already dropped
        // the reservation, so just release the port.
        if (clientTunnels.get(port)?.publicServer !== publicServer) {
            publicServer.close();
            return;
        }
        if (!tcp) syncCaddy();
        const key = tcp ? `tcp:${port}` : subdomain;
        seen.delete(key); // re-insert = newest last, so the cap drops the oldest
        seen.set(key, { name: key, url: tunnelUrl(info), tcp, ip: ws.clientIp, since: info.since, lastSeen: null });
        if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
        safeSend(ws, {
            type: 'TUNNEL_ASSIGNED',
            publicPort: port,
            subdomain,
            fullUrl: tunnelUrl(info)
        });
        console.log(tcp ? `Client assigned public tcp port ${port}.` : `Client assigned port ${port} and subdomain ${subdomain}.`);
    });
}
