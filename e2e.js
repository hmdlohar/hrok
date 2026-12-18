// End-to-end check (project rule 5). Real server + real client.js, temp
// Caddyfile, no caddy needed. Run: npm test
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const SIG = 18081, START = 19000, END = 19009, TCP = 19100;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrok-e2e-'));
const snippet = path.join(dir, 'hrok-tunnels.caddy');
const env = {
    ...process.env, SIGNALING_PORT: SIG, PORT_RANGE_START: START, PORT_RANGE_END: END,
    TCP_PORT_RANGE_START: TCP, TCP_PORT_RANGE_END: TCP + 9,
    BASE_DOMAIN: 'e2e.test', AUTH_TOKENS: 'tokA, tokB', SIGNALING_HOST: 'hrok.e2e.test', ADMIN_TOKEN: 'adm', CADDYFILE_PATH: path.join(dir, 'Caddyfile'), CADDY_RELOAD_COMMAND: 'true'
};
const procs = [];
const run = (file, args = [], extra = {}) => {
    const p = spawn(process.execPath, [path.join(__dirname, file), ...args], { env: { ...env, ...extra }, stdio: 'ignore' });
    procs.push(p);
    return p;
};
const exitCode = (p) => new Promise(r => (p.exitCode !== null ? r(p.exitCode) : p.once('exit', r)));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const read = () => (fs.existsSync(snippet) ? fs.readFileSync(snippet, 'utf8') : '');
async function until(fn, what, ms = 5000) {
    for (const t = Date.now() + ms; Date.now() < t; await sleep(50)) if (fn()) return;
    throw new Error(`timeout: ${what}`);
}
const portOf = (sub) => Number((read().match(new RegExp(`${sub}\\.e2e\\.test \\{\\n\\s+reverse_proxy localhost:(\\d+)`)) || [])[1]);

// Raw protocol client: resolves with the first non-DATA reply and whether the ws closed.
function raw(requestedSubdomain, opts = {}) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${SIG}`, { headers: { Authorization: 'Bearer tokA' }, ...opts });
        const msgs = [];
        ws.on('open', () => {
            ws.send('not json');
            ws.send(JSON.stringify(opts.tcpPort ? { type: 'REQUEST_TUNNEL', tcpPort: opts.tcpPort } : { type: 'REQUEST_TUNNEL', requestedSubdomain }));
            if (opts.twice) ws.send(JSON.stringify({ type: 'REQUEST_TUNNEL', requestedSubdomain: 'second' }));
        });
        ws.on('message', (d) => { msgs.push(JSON.parse(d)); if (msgs.length === 1) resolve({ ws, msg: msgs[0], msgs }); });
        ws.on('close', () => { ws.closed = true; });
        ws.on('error', () => {});
    });
}

const status = (tok) => fetch(`http://127.0.0.1:${SIG}/api/status`, tok ? { headers: { Authorization: `Bearer ${tok}` } } : {});
let lastStatus = [];
setInterval(() => status('adm').then(r => r.json()).then(d => { lastStatus = d.tunnels; }, () => {}), 100).unref();

// Handshake status for a given Authorization header (101 = accepted).
function handshake(authorization) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${SIG}`, authorization ? { headers: { Authorization: authorization } } : {});
        ws.on('open', () => { ws.close(); resolve(101); });
        ws.on('unexpected-response', (req, res) => { req.destroy(); resolve(res.statusCode); });
        ws.on('error', () => resolve(0));
    });
}

function echoThrough(port, text) {
    return new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => s.write(text));
        s.on('data', (d) => { resolve(d.toString()); s.destroy(); });
        s.on('error', reject);
    });
}

// Raw proxy exchange: send `req`, then (after a 200) `after`; resolve with everything received.
function proxyTalk(port, req, after) {
    return new Promise((resolve, reject) => {
        let got = '';
        const s = net.connect(port, '127.0.0.1', () => s.write(req));
        s.on('data', (d) => {
            got += d.toString();
            if (after && got.includes(' 200 ') && !got.includes(after)) { s.write(after); after = null; return; }
            if (!after || !got.includes(' 200 ')) { resolve(got); s.destroy(); }
        });
        s.on('close', () => resolve(got));
        s.on('error', reject);
    });
}
const canConnect = (port, host = '127.0.0.1') => new Promise((res) => {
    const s = net.connect(port, host, () => { s.destroy(); res(true); });
    s.on('error', () => res(false));
});

(async () => {
    // A foreign process on START: tunnels must skip it, not fail.
    const squatter = net.createServer().listen(START, '127.0.0.1');
    const echo = net.createServer((s) => s.pipe(s)).listen(0, '127.0.0.1');
    await new Promise(r => echo.once('listening', r));

    assert.strictEqual(await exitCode(run('server.js', [], { AUTH_TOKENS: ' , ', SIGNALING_PORT: SIG + 1 })), 1, 'no AUTH_TOKENS -> refuse to start');
    console.log('ok  server refuses to start without AUTH_TOKENS');

    run('server.js');
    await sleep(500);

    assert.match(read(), /http:\/\/hrok\.e2e\.test \{\n\s+reverse_proxy 127\.0\.0\.1:18081 \{\n\s+stream_close_delay 24h/, 'signaling site written at startup');
    assert.strictEqual(await handshake(), 401, 'no token -> 401');
    assert.strictEqual(await handshake('Bearer nope'), 401, 'wrong token -> 401');
    assert.strictEqual(await handshake('Bearer tokB'), 101, 'second listed token accepted');
    assert.strictEqual(await exitCode(run('client.js', [`--server=ws://127.0.0.1:${SIG}`, '--token=nope'])), 1, 'client exits on 401');
    console.log('ok  signaling site + 401 without/with bad token + client exits on 401');

    const home = await fetch(`http://127.0.0.1:${SIG}/`);
    assert.strictEqual(home.status, 200);
    assert.match(await home.text(), /Admin login/, 'home page served');
    assert.ok(!(await fetch(`http://127.0.0.1:${SIG}/`).then(r => r.text())).includes('tokA'), 'home page never embeds a token');
    assert.strictEqual((await status()).status, 401, 'status without token -> 401');
    assert.strictEqual((await status('tokA')).status, 401, 'client token is not admin');
    assert.strictEqual((await fetch(`http://127.0.0.1:${SIG}/nope`)).status, 404);
    console.log('ok  home page public, /api/status admin-only');

    const client = run('client.js', [`--server=ws://127.0.0.1:${SIG}`, '--token=tokA', `--local=${echo.address().port}`, '--subdomain=t1']);
    await until(() => portOf('t1'), 't1 route');
    assert.strictEqual(portOf('t1'), START + 1, 'skips EADDRINUSE port');
    assert.strictEqual(await echoThrough(portOf('t1'), 'hello'), 'hello', 'TCP echo through tunnel');
    console.log('ok  assign + echo + port conflict skipped');

    const st = await (await status('adm')).json();
    assert.deepStrictEqual(st.tokens, ['tokA', 'tokB'], 'admin sees client tokens');
    assert.ok(st.tunnels.some(t => t.name === 't1' && t.connected && t.url === 'http://t1.e2e.test' && t.ip), 't1 listed as connected');
    console.log('ok  status lists live tunnel + tokens for admin');

    const lan = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal);
    if (lan) {
        await assert.rejects(new Promise((res, rej) => {
            const s = net.connect(portOf('t1'), lan.address, () => { s.destroy(); res(); });
            s.on('error', rej);
        }), 'tunnel port must not accept on LAN address');
        console.log('ok  tunnel port is loopback-only');
        assert.ok(!(await canConnect(SIG, lan.address)), 'signaling must not accept on LAN address');
        console.log('ok  signaling port is loopback-only');
    }

    const reserved = await raw('hrok');
    assert.match(reserved.msg.subdomain, /^hrok-[a-z0-9]{1,2}$/, 'signaling name reserved');
    console.log('ok  SIGNALING_HOST label is never handed to a tunnel');

    const bad = await raw('Bad_Sub');
    assert.strictEqual(bad.msg.type, 'ERROR');
    await until(() => bad.ws.closed, 'bad subdomain closed');
    console.log('ok  invalid subdomain rejected + closed');

    const twice = await raw('once', { twice: true });
    await sleep(300);
    assert.strictEqual(twice.msgs.filter(m => m.type === 'TUNNEL_ASSIGNED').length, 1);
    assert.ok(!read().includes('second.'), 'second REQUEST_TUNNEL ignored');
    console.log('ok  one tunnel per connection, garbage frame ignored');

    // Half-open owner (never pongs) loses its name to a new claimant.
    const dead = await raw('dead1', { autoPong: false });
    assert.strictEqual(dead.msg.subdomain, 'dead1');
    const taker = await raw('dead1');
    assert.strictEqual(taker.msg.subdomain, 'dead1', 'dead owner reaped');
    // A live owner keeps its name; claimant gets a suffix.
    const live = await raw('once');
    assert.match(live.msg.subdomain, /^once-[a-z0-9]{1,2}$/);
    console.log('ok  dead owner reaped, live owner kept');

    client.kill();
    await until(() => !read().includes('t1.'), 't1 route removed');
    console.log('ok  disconnect removes route');
    await until(() => lastStatus.some(t => t.name === 't1' && !t.connected && t.lastSeen), 't1 shown disconnected', 3000);
    console.log('ok  status keeps disconnected tunnel');

    // Raw TCP tunnel + built-in proxy (--tcp, --proxy).
    const AUTH = 'Proxy-Authorization: Basic ' + Buffer.from('robot:s3cret').toString('base64') + '\r\n';
    const web = require('http').createServer((q, r) => r.end('via-proxy')).listen(0, '127.0.0.1');
    await new Promise(r => web.once('listening', r));
    const proxy = run('client.js', [`--server=ws://127.0.0.1:${SIG}`, '--token=tokB', `--tcp=${TCP}`, '--proxy=robot:s3cret']);
    let up = false;
    await until(() => { canConnect(TCP).then(v => { up = v; }); return up; }, 'tcp tunnel up');
    assert.ok(!read().includes(`:${TCP}`), 'tcp tunnel never reaches Caddy');
    if (lan) {
        assert.ok(await canConnect(TCP, lan.address), 'tcp tunnel listens publicly');
    }
    const ep = echo.address().port;
    const conn = await proxyTalk(TCP, `CONNECT 127.0.0.1:${ep} HTTP/1.1\r\nHost: 127.0.0.1:${ep}\r\n${AUTH}\r\n`, 'ping');
    assert.match(conn, /^HTTP\/1\.1 200 /, 'CONNECT established');
    assert.ok(conn.endsWith('ping'), 'bytes echo through CONNECT');
    const noAuth = await proxyTalk(TCP, `CONNECT 127.0.0.1:${ep} HTTP/1.1\r\nHost: 127.0.0.1:${ep}\r\n\r\n`);
    assert.match(noAuth, /^HTTP\/1\.1 407 /, 'CONNECT without auth rejected');
    const wp = web.address().port;
    const get = await proxyTalk(TCP, `GET http://127.0.0.1:${wp}/ HTTP/1.1\r\nHost: 127.0.0.1:${wp}\r\nConnection: close\r\n${AUTH}\r\n`);
    assert.match(get, /^HTTP\/1\.1 200 [\s\S]*via-proxy/, 'plain http through proxy');
    console.log('ok  tcp tunnel public + proxy CONNECT/http + 407 without auth');

    const outOfRange = await raw(null, { tcpPort: TCP + 10 });
    assert.strictEqual(outOfRange.msg.type, 'ERROR', 'tcp port outside range rejected');
    const taken = await raw(null, { tcpPort: TCP });
    assert.strictEqual(taken.msg.type, 'ERROR', 'live owner keeps tcp port');
    console.log('ok  tcp port range enforced, live owner kept');

    proxy.kill();
    let down = false;
    await until(() => { canConnect(TCP).then(v => { down = !v; }); return down; }, 'tcp port released');
    console.log('ok  disconnect releases tcp port');

    squatter.close(); echo.close(); web.close();
    console.log('all passed');
})().catch((e) => { console.error('FAIL', e.message); process.exitCode = 1; })
    .finally(() => { procs.forEach(p => p.kill()); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(), 100); });
