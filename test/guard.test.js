'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const packet = require('dns-packet');
const { Guard } = require('../src/guard');
const dns = require('../src/guard_dns');
const { Hub } = require('../src/hub');

function dir(t) {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-guard-'));
    t.after(() => fs.rmSync(data, { force: true, recursive: true }));
    return data;
}

const arp = 'IP address HW type Flags HW address Mask Device\n192.168.1.2 0x1 0x2 00:11:22:33:44:55 * eth0\n';
const tick = () => new Promise(resolve => setImmediate(resolve));

test('passive only: ARP, DHCP leases and mDNS source, no discovery sends, probes or names', async t => {
    const data = dir(t), notifications = [], files = { '/proc/net/arp': arp };
    t.mock.method(os, 'networkInterfaces', () => ({ eth0: [{ address: '192.168.1.1', cidr: '192.168.1.1/25' }] }));
    const listener = new EventEmitter();
    let closed = false;
    Object.assign(listener, { bind: (port, cb) => { assert.equal(port, 5353); cb(); }, close: () => { closed = true; },
        addMembership: group => assert.equal(group, '224.0.0.251'), send: assert.fail });
    t.mock.method(require('node:dgram'), 'createSocket', () => listener);
    for (const [module, key] of [[require('node:net'), 'connect'], [require('node:net'), 'createConnection'],
        [require('node:dns'), 'lookup'], [require('node:child_process'), 'execFile'], [global, 'fetch']])
        t.mock.method(module, key, () => assert.fail('active LAN probe'));
    const cfg = { data, guardLeases: 'leases' };
    const options = { readFile: file => files[file] || '', notify: async (_, msg) => notifications.push(msg) };
    const g = new Guard(cfg, {}, assert.fail, options);
    g.start();
    t.after(() => { if (!closed) g.stop(); });
    assert.deepEqual(g.report(), { devices: 1, dns: 'off', cgnat: false });
    files.leases = '0 02:22:33:44:55:66 192.168.1.3 private-name *\n1 02:00:00:00:00:11 192.168.1.20 old *';
    const send = (address, type = 'response') => listener.emit('message', packet.encode({ type,
        questions: [{ name: 'secret.local', type: 'A' }] }), { address, port: 5353 });
    send('192.168.1.3');
    send('192.168.1.4');
    send('192.168.1.1');
    send('192.168.1.5', 'query');
    send('8.8.8.8');
    send('192.168.1.150');
    send('10.0.0.1');
    g.poll();
    await tick();
    assert.equal(g.report().devices, 3);
    assert.deepEqual(g.inventory().devices[1].sources, ['dhcp', 'mdns']);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].message, /192\.168\.1\.4/);
    const report = g.report();
    assert.match(report.alert, /^[0-9a-f]{32}$/);
    assert.doesNotMatch(JSON.stringify(report), /192\.168|private-name|secret|mac/);
    files['/proc/net/arp'] += '192.168.1.4 0x1 0x2 02:22:33:44:55:77 * eth0\n';
    g.poll();
    g.stop();
    assert.ok(closed);
    assert.doesNotMatch(fs.readFileSync(path.join(data, 'guard.json'), 'utf8'), /private-name|secret/);
    const restarted = new Guard(cfg, {}, assert.fail, options);
    restarted.poll();
    assert.deepEqual(restarted.report(), report);
    assert.equal(notifications.length, 1);
    restarted.ack('bad');
    assert.equal(restarted.report().alert, report.alert);
    restarted.ack(report.alert);
    assert.equal(new Guard(cfg, null, assert.fail, options).report().alert, undefined);
});

test('CGNAT detection follows local interfaces and active default gateways without sending addresses', t => {
    const addresses = { eth0: [{ address: '192.168.1.2' }], tun0: [{ address: '::1' }] };
    t.mock.method(os, 'networkInterfaces', () => addresses);
    t.mock.method(os, 'endianness', () => 'LE');
    let routes = '';
    const g = new Guard({ data: dir(t) }, null, assert.fail, { readFile(file) {
        assert.equal(file, '/proc/net/route');
        return routes;
    } });
    for (const [address, cgnat] of [['100.63.255.255', false], ['100.64.0.0', true],
        ['100.127.255.255', true], ['100.128.0.0', false], ['::1', false]]) {
        addresses.tun0[0].address = address;
        assert.deepEqual(g.report(), { devices: 0, dns: 'off', cgnat });
    }
    routes = 'Iface Destination Gateway Flags RefCnt Use Metric Mask\n' +
        'eth0 00000000 0101A8C0 0003 0 0 1 00000000\n' +
        'eth1 0000000A 01004064 0003 0 0 0 000000FF\n' +
        'eth1 00000000 01004064 0002 0 0 0 00000000\n' +
        'eth1 00000000 01004064 0003 0 0 0 00000080\n' +
        'eth1 00000000 invalid 0003\n';
    assert.equal(g.report().cgnat, false);
    routes += 'eth1\t00000000\t01004064\t0003\t0\t0\t2\t00000000\n';
    assert.deepEqual(g.report(), { devices: 0, dns: 'off', cgnat: true });
    routes = '';
    assert.equal(g.report().cgnat, false);
});

test('Hub sends only aggregate metadata in ping and consumes matching acknowledgement', t => {
    t.mock.method(os, 'networkInterfaces', () => ({ eth0: [{ address: '100.70.1.2' }] }));
    const hub = new Hub({ data: dir(t), log() {} });
    t.after(() => hub.stop());
    let last;
    hub.send = m => { last = m; };
    hub.ping();
    assert.ok(!('guard' in last));
    hub.guard = new Guard(hub.cfg, null, assert.fail, { readFile: () => '' });
    hub.guard.state.alert = 'a'.repeat(32);
    hub.ping();
    assert.deepEqual(last.guard, { devices: 0, dns: 'off', cgnat: true, alert: hub.guard.state.alert });
    hub.handle({ type: 'guard_ack', event: last.guard.alert });
    assert.equal(hub.guard.report().alert, undefined);
});

test('LAN inventory requires a PIN and is absent when Guard is off', async t => {
    for (const enabled of [false, true]) {
        const guard = enabled ? new Guard({ data: dir(t) }, null, assert.fail) : null;
        const server = require('../src/lan').start({ guard, pin: '123456', port: 0, log() {} });
        await new Promise(resolve => server.once('listening', resolve));
        t.after(() => server.close());
        const url = 'http://127.0.0.1:' + server.address().port + '/guard';
        assert.equal((await fetch(url)).status, enabled ? 403 : 404);
        const response = await fetch(url, { headers: { authorization: 'Bearer 123456' } });
        assert.equal(response.status, enabled ? 200 : 404);
        if (enabled) {
            assert.equal(response.headers.get('cache-control'), 'no-store');
            assert.deepEqual(await response.json(), { devices: [], dns: 'off' });
        }
    }
});

const options = { guardDnsBind: '192.168.1.2', guardDnsClients: '192.168.1.3,192.168.1.4',
    guardDnsUpstream: '192.168.1.1', guardDnsBlock: 'Ads.Example., blocked.example' };
test('DNS requires private bind, explicit clients, resolver and denylist', () => {
    for (const change of [{ guardDnsBind: '0.0.0.0' }, { guardDnsBind: '8.8.8.8' }, { guardDnsClients: '' },
        { guardDnsClients: '1.1.1.1' }, { guardDnsUpstream: options.guardDnsBind }, { guardDnsBlock: '*' }])
        assert.throws(() => dns.settings({ ...options, ...change }));
});

test('DNS denies outside clients, blocks exact names and subdomains locally, forwards only clean questions', async () => {
    const cfg = dns.settings(options);
    const query = name => packet.encode({ type: 'query', id: 33, questions: [{ name, type: 'A' }] });
    const address = '192.168.1.3';
    const sent = [];
    async function lookup(q, server) {
        sent.push({ q, server });
        return packet.encode({ type: 'response', id: 999, questions: [q],
            answers: [{ name: q.name, type: 'A', data: '192.168.1.8', ttl: 30 }] });
    }
    for (const who of ['8.8.8.8', '192.168.1.5']) assert.equal(await dns.answer(query('test.example'), who, cfg, false, lookup), null);
    assert.equal(await dns.answer(Buffer.alloc(2), address, cfg, true, lookup), null);
    for (const name of ['ads.example', 'A.ADS.Example', 'blocked.example']) {
        const response = await dns.answer(query(name), address, cfg, false, lookup);
        assert.equal(packet.decode(response).rcode, 'NXDOMAIN');
    }
    assert.deepEqual(sent, []);
    const response = packet.decode(await dns.answer(query('noads.example'), address, cfg, true, lookup));
    assert.equal(response.id, 33);
    assert.equal(response.answers[0].data, '192.168.1.8');
    assert.equal(sent[0].server, options.guardDnsUpstream);
    assert.equal(sent.length, 1);
    const failed = await dns.answer(query('test.example'), address, cfg, false, async () => { throw Error(); });
    assert.equal(packet.decode(failed).rcode, 'SERVFAIL');
});

test('UDP and TCP listeners use only the configured DNS upstream and stop together', async t => {
    const udp = new EventEmitter(), server = new EventEmitter(), sent = [], requests = [];
    const listening = (port, addr, cb) => {
        assert.deepEqual([port, addr], [53, options.guardDnsBind]);
        cb();
    };
    udp.bind = server.listen = listening;
    udp.send = (reply, port, address, cb) => {
        sent.push({ reply, port, address, cb });
        if (cb) cb(Error('ENOBUFS'));
        else udp.emit('error', Error('ENOBUFS'));
    };
    udp.close = () => { udp.closed = true; };
    server.close = () => { server.closed = true; };
    const net = require('node:net');
    t.mock.method(require('node:dgram'), 'createSocket', () => udp);
    t.mock.method(net, 'createServer', accept => { server.accept = accept; return server; });
    const socket = () => Object.assign(new EventEmitter(), { setTimeout() {}, pause() {}, destroy() { this.emit('close'); } });
    t.mock.method(net, 'createConnection', target => {
        requests.push(target);
        const upstream = socket();
        upstream.write = buf => {
            const q = packet.streamDecode(buf);
            const response = packet.streamEncode({ type: 'response', questions: q.questions, id: q.id });
            upstream.emit('data', response.subarray(0, 1));
            upstream.emit('data', response.subarray(1));
        };
        queueMicrotask(() => upstream.emit('connect'));
        return upstream;
    });
    const service = dns.start(options, assert.fail);
    assert.equal(service.status, 'on');
    const question = { type: 'query', questions: [{ name: 'allowed.example', type: 'A' }], id: 45 };
    const peer = { address: '192.168.1.3', port: 42000 };
    udp.emit('message', packet.encode(question), { ...peer, address: '192.168.1.6' });
    udp.emit('message', packet.encode(question), peer);
    const client = socket();
    client.remoteAddress = peer.address;
    client.end = buf => { client.reply = packet.streamDecode(buf); client.destroy(); };
    server.accept(client);
    client.emit('data', packet.streamEncode(question));
    await tick();
    assert.deepEqual(requests, Array(2).fill({ host: options.guardDnsUpstream, port: 53, family: 4 }));
    assert.equal(sent.length, 1);
    assert.equal(typeof sent[0].cb, 'function');
    assert.equal(service.status, 'on');
    assert.equal(sent[0].address, peer.address);
    assert.equal(packet.decode(sent[0].reply).id, 45);
    assert.equal(client.reply.id, 45);
    service.stop();
    assert.ok(udp.closed && server.closed);
});

test('inventory capacity alerts once even during the first poll, without disclosing addresses', async t => {
    t.mock.method(os, 'networkInterfaces', () => ({ eth: [{ address: '10.0.0.1', cidr: '10.0.0.1/16' }] }));
    const notices = [], logs = [];
    const g = new Guard({ data: dir(t) }, {}, msg => logs.push(msg),
        { readFile: () => '', notify: async (_, msg) => notices.push(msg) });
    const data = packet.encode({ type: 'response' });
    for (let i = 0; i < 1030; i++) g.observe(data, { address: '10.0.' + (1 + Math.floor(i / 240)) + '.' + (i % 240 + 1), port: 5353 });
    g.poll();
    await tick();
    const report = g.report();
    assert.equal(report.devices, 1024);
    assert.ok(report.alert);
    assert.match(notices[0].message, /inventory full/i);
    assert.equal(logs.length, 1);
    g.ack(report.alert);
    g.poll();
    assert.equal(g.report().alert, undefined);
    assert.equal(notices.length, 1);
});
