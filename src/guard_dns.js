'use strict';

const net = require('node:net');
const dgram = require('node:dgram');
const packet = require('dns-packet');
const { randomInt } = require('node:crypto');
const { privateIp } = require('./guard');

const list = value => String(value || '').split(',').map(s => s.trim()).filter(Boolean);
const domain = name => name.length <= 253 && name.split('.').every(s => /^[a-z0-9_-]{1,63}$/i.test(s));
const MAX_PENDING = 48;

function settings(cfg) {
    const bind = cfg.guardDnsBind, upstream = cfg.guardDnsUpstream;
    const clients = new Set(list(cfg.guardDnsClients));
    const blocked = new Set(list(cfg.guardDnsBlock).map(s => s.toLowerCase().replace(/\.$/, '')));
    if (!privateIp(bind) || !net.isIPv4(upstream) || upstream === bind || /^(0|127|22[4-9]|23\d|24\d|25\d)\./.test(upstream) ||
        !clients.size || ![...clients].every(privateIp) || !blocked.size || ![...blocked].every(domain))
        throw new Error('Invalid DNS configuration');
    return { bind, clients, upstream, blocked };
}

function denied(name, blocked) {
    for (let part = name.toLowerCase(); part; part = part.replace(/^[^.]+\.?/, '')) {
        if (blocked.has(part)) return true;
    }
    return false;
}

// One DNS message per TCP connection, with the two-byte length prefix.
function readFrame(socket, max, receive) {
    let buf = Buffer.alloc(0);
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 2) return;
        const size = buf.readUInt16BE();
        if (size < 12 || size > max || buf.length > size + 2) return socket.destroy();
        if (buf.length === size + 2) { socket.pause(); receive(buf.subarray(2)); }
    });
}

function frame(data) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(data.length);
    return Buffer.concat([len, data]);
}

// The operator sets one recursive resolver. Clients cannot supply a destination or extra records.
function resolve(question, upstream) {
    return new Promise((accept, reject) => {
        const id = randomInt(65536);
        const query = packet.encode({ type: 'query', id, flags: packet.RECURSION_DESIRED, questions: [question] });
        const socket = net.createConnection({ host: upstream, port: 53, family: 4 });
        const deadline = setTimeout(() => socket.destroy(), 3500);
        socket.once('connect', () => socket.write(frame(query)));
        socket.on('error', reject);
        socket.once('close', () => { clearTimeout(deadline); reject(new Error('DNS unavailable')); });
        readFrame(socket, 65535, data => {
            try {
                const reply = packet.decode(data), q = reply.questions[0];
                if (reply.type === 'response' && reply.id === id && reply.questions.length === 1 &&
                    q.name.toLowerCase() === question.name.toLowerCase() && q.type === question.type && q.class === 'IN')
                    accept(data);
            } catch {}
            socket.destroy();
        });
    });
}

async function answer(data, address, cfg, tcp, lookup = resolve) {
    if (!cfg.clients.has(address) || data.length < 12 || data.length > 4096 ||
        data.readUInt16BE(4) !== 1 || data.readUInt32BE(6) !== 0 || data.readUInt16BE(10) > 1) return null;
    let query;
    try { query = packet.decode(data); } catch { return null; }
    const q = query.questions[0];
    if (query.type !== 'query' || query.opcode !== 'QUERY' || q.class !== 'IN' || !domain(q.name)) return null;
    const local = code => packet.encode({ id: query.id, type: 'response', questions: [q],
        flags: (query.flags & packet.RECURSION_DESIRED) | packet.RECURSION_AVAILABLE | code });
    if (denied(q.name, cfg.blocked)) return local(3); // NXDOMAIN
    if (['ANY', 'AXFR', 'IXFR', 'OPT'].includes(q.type)) return local(5);
    try {
        const reply = await lookup(q, cfg.upstream);
        if (!tcp && reply.length > 512) return local(packet.TRUNCATED_RESPONSE);
        reply.writeUInt16BE(query.id);
        return reply;
    } catch { return local(2); }
}

function start(options, log) {
    const cfg = settings(options);
    const udp = dgram.createSocket('udp4');
    const sockets = new Set();
    let pending = 0, ready = 0, stopped = false;
    const service = { status: 'error', stop };
    async function handle(message, address, tcp, send) {
        if (stopped || pending >= MAX_PENDING) return;
        pending++;
        try {
            const reply = await answer(message, address, cfg, tcp);
            if (!stopped && reply) send(reply);
        } catch {} finally { pending--; }
    }
    udp.on('message', (message, peer) => {
        if (cfg.clients.has(peer.address)) handle(message, peer.address, false, reply => udp.send(reply, peer.port, peer.address, () => {}));
    });
    const tcp = net.createServer(socket => {
        socket.on('error', () => socket.destroy());
        if (!cfg.clients.has(socket.remoteAddress) || sockets.size >= MAX_PENDING) return socket.destroy();
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        readFrame(socket, 4096, message => handle(message, socket.remoteAddress, true, reply => socket.end(frame(reply))));
    });
    function stop() {
        stopped = true;
        for (const socket of sockets) socket.destroy();
        try { udp.close(); } catch {}
        tcp.close();
    }
    function listening() {
        if (stopped) return stop();
        if (++ready === 2) service.status = 'on';
    }
    function failed() {
        if (stopped) return;
        service.status = 'error';
        log('Guard: DNS listener unavailable');
        stop();
    }
    udp.on('error', failed);
    tcp.on('error', failed);
    udp.bind(53, cfg.bind, listening);
    tcp.listen(53, cfg.bind, listening);
    return service;
}

module.exports = { settings, answer, start };
