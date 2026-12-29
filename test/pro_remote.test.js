'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const dns = require('node:dns');
const { Access, resolveTarget, parseTarget, redirectPath } = require('../src/pro_remote');
const { UiTunnel } = require('../src/pro_ui');
const { ProAgent } = require('../src/pro');
const target = 'ha.lan:8123';
const args = { target, consent_id: 7, device_id: 'a'.repeat(64) };
const cmd = 'cmd12345678';
const lease = nonce => ({ t: 'lease', nonce, cmd, targets: [target], device_id: args.device_id, consent_id: 7, ttl: 6000, expires: null });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('only private unicast addresses, all DNS answers and Hub interfaces checked', async t => {
    t.mock.method(os, 'networkInterfaces', () => ({ eth: [
        { address: '192.168.10.2', netmask: '255.255.255.128' }, { address: 'fd02:0:0:0::2' },
    ] }));
    for (const host of ['127.1.2.3', '127.1', '0x7f000001', '2130706433', 'localhost', 'sub.localhost', '0.0.0.0',
        '192.168.10.2', '192.168.10.127', '192.168.1.255', '172.32.0.1', '172.15.1.2', '100.64.1.1',
        '169.254.169.254', '8.8.8.8', '224.0.0.5', '255.255.255.255', '[::1]', '[::]', '[fe80::a]', '[fd02::2]',
        '[::ffff:7f00:1]', '[ff00::1]', '[fc::1]', '[fda::1]', '[2001:4860::1]', '*.lan', 'user@ha.lan', 'ha.lan/path', '10.0.0.1:80'])
        await assert.rejects(resolveTarget(host + ':80', async () => { throw new Error('unexpected DNS'); }), /invalid|refused/, host);
    for (const host of ['10.0.0.1', '172.16.0.1', '172.31.1.2', '192.168.10.4', '[fc00::a]', '[fdff::1]'])
        assert.ok((await resolveTarget(host + ':443')).ip);
    for (const bad of ['127.0.0.1', '192.168.10.2', '169.254.3.2', '8.8.8.8', '::1', 'fe80::3'])
        await assert.rejects(resolveTarget(target, async () => [{ address: '10.1.2.3' }, { address: bad }]), /refused/);
    for (const v of ['ha:0', 'ha:65536', 'ha:080', 'http://ha:80', 'ha:80/']) assert.equal(parseTarget(v), null);
});

test('lease bound to request time, command, device and exact target', () => {
    let time = 0;
    const a = new Access(cmd, args, () => time);
    assert.ok(!a.permits(target));
    const reply = lease(a.check().nonce);
    for (const bad of [{ targets: [] }, { targets: ['ha.lan:443'] }, { cmd: 'other' }, { device_id: 'other' }, { ttl: 6001 }, { nonce: 'old' }])
        assert.ok(!a.renew({ ...reply, ...bad }));
    time = 5500;
    assert.ok(a.renew(reply));
    assert.ok(a.permits(target));
    assert.ok(!a.renew(reply));
    assert.ok(!a.permits('ha.lan:80'));
    time = 6000;
    assert.ok(!a.permits(target));
});

test('agent requires local device, control and UI switches, secure transport', async () => {
    for (const options of [{ control: false }, { ui: false }, { be: 'http://example.test' }, { env: {} }]) {
        const a = new ProAgent({ code: 'SP-ABCD-2345', dir: __dirname, identity: {}, env: { HUB_PRO_DEVICE_ID: args.device_id }, ...options });
        await assert.rejects(a.exec('remote_open', args, cmd), /refused/);
    }
});

function transport(t) {
    const sockets = [], requests = [], frames = [];
    let lookups = 0;
    class WS extends EventEmitter {
        constructor(url, ...opts) {
            super();
            this.url = url;
            this.options = opts.at(-1);
            sockets.push(this);
            this.readyState = 1;
            queueMicrotask(() => this.emit('open'));
        }
        send(s) { frames.push(JSON.parse(s)); }
        close() { this.readyState = 3; this.emit('close'); }
        terminate() { this.close(); }
    }
    t.mock.method(os, 'networkInterfaces', () => ({}));
    t.mock.method(dns.promises, 'lookup', async (host, opts) => {
        assert.equal(host, 'ha.lan');
        assert.equal(opts.all, true);
        return [{ address: ++lookups === 1 ? '10.1.2.3' : '127.0.0.1' }];
    });
    t.mock.method(http, 'request', (options, cb) => {
        const req = Object.assign(new EventEmitter(), { options, cb, end() {}, destroy() { this.destroyed = true; } });
        requests.push(req);
        return req;
    });
    return { WS, frames, requests, sockets, lookups: () => lookups };
}

test('legacy HA opens on the add-on host without a LAN link or lease and closes on bye', async t => {
    const { WS, frames, requests, sockets } = transport(t);
    const identity = { id: 'b'.repeat(64), sign: message => { assert.match(message, /^pro-ui\|b{64}\|\d+$/); return 'sig'; } };
    const agent = new ProAgent({ code: 'SP-ABCD-2345', dir: __dirname, ha: {}, env: {}, identity, log() {} });
    t.after(() => agent.stop());
    agent.supCall = async () => ({ port: 8123, ssl: false });
    agent.ui.WS = WS;
    await agent.exec('ui_open', {});
    assert.ok(!new URL(sockets[0].url).searchParams.has('cmd'));
    assert.deepEqual(frames, []);
    assert.equal(agent.remoteUi, null);
    await assert.rejects(agent.exec('remote_open', args, cmd), /refused/);
    const send = m => sockets[0].emit('message', JSON.stringify(m));
    send({ t: 'h', id: 1, p: '/', target });
    assert.equal(frames.at(-1).err, 'refused');
    assert.equal(requests.length, 0);
    send({ t: 'h', id: 2, p: '/' });
    send({ t: 'wo', id: 3, p: '/api/websocket' });
    assert.equal(requests[0].options.hostname, '127.0.0.1');
    assert.equal(requests[0].options.port, '8123');
    assert.equal(sockets[1].url, 'ws://127.0.0.1:8123/api/websocket');
    send({ t: 'bye' });
    assert.ok(requests[0].destroyed);
    assert.ok(sockets.every(s => s.readyState === 3));
});

test('HA and LAN use independent tunnels, stream IDs and close commands', async t => {
    const { WS, frames, requests, sockets } = transport(t);
    const agent = new ProAgent({ code: 'SP-ABCD-2345', dir: __dirname, ha: {}, log() {},
        env: { HUB_PRO_DEVICE_ID: args.device_id, HUB_HA_URL: 'http://127.0.0.1:8123' },
        identity: { id: 'b'.repeat(64), sign: () => 'sig' } });
    t.after(() => agent.stop());
    agent.remoteUi.WS = agent.ui.WS = WS;
    await agent.exec('ui_open', {});
    const frame = { t: 'h', id: 1, m: 'GET', p: '/' };
    agent.ui.onFrame(JSON.stringify(frame));
    await agent.exec('remote_open', args, cmd);
    assert.equal(new URL(sockets[1].url).searchParams.get('cmd'), cmd);
    assert.equal(await agent.exec('ui_open', {}), 'already open');
    const nonce = frames[0].nonce;
    const lan = m => agent.remoteUi.onFrame(JSON.stringify(m));
    lan({ ...frame, target });
    assert.equal(frames.at(-1).err, 'refused');
    assert.equal(requests.length, 1);
    lan(lease(nonce));
    lan({ ...frame, target });
    await tick();
    assert.deepEqual(requests.map(r => r.options.hostname), ['127.0.0.1', '10.1.2.3']);
    await agent.exec('ui_close', {});
    assert.ok(requests[0].destroyed && !requests[1].destroyed && agent.remoteUi.isOpen());
    await agent.exec('ui_open', {});
    lan({ t: 'revoke' });
    assert.ok(requests[1].destroyed && !agent.remoteUi.isOpen() && agent.ui.isOpen());
});

async function setup(t) {
    const { WS, frames, requests, sockets, lookups } = transport(t);
    const tunnel = new UiTunnel({ wsUrl: 'wss://example.test/v1/pro/ui-agent', identity: { id: 'a'.repeat(64), sign: () => 'sig' }, WS, log() {} });
    await tunnel.open({ cmd, args });
    t.after(() => tunnel.close());
    const send = m => sockets[0].emit('message', JSON.stringify(m));
    const allow = (extra = {}) => send({ ...lease(frames.at(-1).nonce), ...extra });
    const httpFrame = { t: 'h', id: 1, m: 'GET', p: '/', target };
    const wsFrame = { t: 'wo', id: 2, p: '/api/websocket', target };
    return { tunnel, send, allow, frames, requests, sockets, httpFrame, wsFrame, lookups };
}

test('no permission, denied target, unsafe path and connection cap refuse before dialing', async t => {
    const { send, allow, frames, httpFrame, wsFrame, requests, sockets, lookups } = await setup(t);
    const nonce = frames[0].nonce;
    send(httpFrame);
    send(wsFrame);
    allow({ nonce });
    send({ ...httpFrame, target: 'ha.lan:8124' });
    send({ ...wsFrame, target: '10.1.2.3:8123' });
    send({ ...httpFrame, m: 'CONNECT' });
    send({ ...httpFrame, p: '//other/' });
    assert.equal(lookups(), 0);
    assert.equal(sockets.length, 1);
    assert.equal(requests.length, 0);
    for (let id = 1; id <= 17; id++) send({ ...httpFrame, id });
    await tick();
    assert.equal(requests.length, 16);
    assert.equal(frames.find(m => m.id === 17).err, 'refused');
});

test('HTTP and WS pin one checked IP, cross-target redirects never reach browser or LAN', async t => {
    const { send, allow, frames, httpFrame, wsFrame, requests, sockets, lookups } = await setup(t);
    allow();
    send(httpFrame);
    send(wsFrame);
    await tick();
    assert.equal(lookups(), 1);
    assert.equal(requests[0].options.hostname, '10.1.2.3');
    assert.equal(requests[0].options.headers.host, target);
    assert.equal(sockets[1].url, 'ws://10.1.2.3:8123/api/websocket');
    assert.equal(sockets[1].options.followRedirects, false);
    const res = { statusCode: 302, headers: { location: 'http://10.1.2.3:8123/' }, destroy() { this.destroyed = true; } };
    requests[0].cb(res);
    assert.ok(res.destroyed);
    assert.equal(frames.at(-1).err, 'refused');
    assert.equal(requests.length, 1);
    const endpoint = { protocol: 'http:', authority: target };
    assert.equal(redirectPath('http://ha.lan:8123/auth', '/', endpoint), '/auth');
    for (const url of ['//evil.lan/', 'http://ha.lan:80/', '/..//evil', 'https://ha.lan:8123/'])
        assert.equal(redirectPath(url, '/', endpoint), null);
});

test('revocation while DNS is pending never starts a LAN request', async t => {
    const { send, allow, httpFrame, wsFrame, requests, sockets } = await setup(t);
    let finish;
    dns.promises.lookup.mock.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    allow();
    send(httpFrame); send(wsFrame);
    send({ t: 'revoke' });
    finish([{ address: '10.2.3.4' }]);
    await tick();
    assert.equal(requests.length, 0);
    assert.equal(sockets.length, 1);
});

for (const mode of ['revoke', 'expiry', 'lost confirmation']) {
    test(mode + ' tears down open LAN HTTP and WS within 10 seconds', { timeout: 9500 }, async t => {
        const { send, allow, httpFrame, wsFrame, requests, sockets, tunnel } = await setup(t);
        const start = Date.now();
        allow(mode === 'expiry' ? { expires: start + 300, ttl: 300 } : {});
        send(httpFrame); send(wsFrame);
        await tick();
        assert.equal(tunnel.streams.size, 2);
        if (mode === 'revoke') send({ t: 'revoke' });
        while (tunnel.isOpen() && Date.now() - start < 9000) await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(requests[0].destroyed);
        assert.equal(sockets[1].readyState, 3);
        assert.ok(Date.now() - start < 10000);
        assert.equal(tunnel.streams.size, 0);
    });
}

test('the first check starts the lease after a slow WS open, regardless of wall clock skew', () => {
    let time = 0;
    const access = new Access(cmd, args, () => time);
    time = 12000;
    const reply = { ...lease(access.check().nonce), expires: 1 };
    assert.ok(access.renew(reply));
    time += 6000;
    assert.ok(access.expired());
    assert.ok(!access.renew(lease(access.check().nonce)));
});

test('failed DNS lookup can be retried, successful result is pinned', async t => {
    const { send, allow, frames, httpFrame, requests } = await setup(t);
    dns.promises.lookup.mock.mockImplementationOnce(async () => { throw Error('EAI_AGAIN'); });
    allow();
    send(httpFrame);
    await tick();
    assert.equal(frames.at(-1).err, 'refused');
    send(httpFrame);
    await tick();
    assert.equal(requests[0].options.hostname, '10.1.2.3');
});
