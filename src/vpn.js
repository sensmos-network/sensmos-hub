'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { keccak_256 } = require('@noble/hashes/sha3');
const { Linux } = require('./vpn_linux');

function verify(text, sig) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return null;
    const bytes = Buffer.from(sig.slice(2), 'hex');
    const v = bytes[64] >= 27 ? bytes[64] - 27 : bytes[64];
    if (v !== 0 && v !== 1) return null;
    const signature = secp256k1.Signature.fromCompact(bytes.subarray(0, 64));
    if (signature.hasHighS()) return null;
    const message = Buffer.from(text, 'utf8');
    const prefix = Buffer.from('\x19Ethereum Signed Message:\n' + message.length);
    const digest = keccak_256(Buffer.concat([prefix, message]));
    const pub = signature.addRecoveryBit(v).recoverPublicKey(digest).toRawBytes(false);
    return '0x' + Buffer.from(keccak_256(pub.subarray(1))).subarray(-20).toString('hex');
}

// Dolna połowa u32 to identyfikatory peerów mostu, górna to sesje UDP.
const UDP = 0x80000000;
const validKey = s => typeof s === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(s) &&
    Buffer.from(s, 'base64').toString('base64') === s && Buffer.from(s, 'base64').some(Boolean);

class Vpn {
    constructor(hub, driver = new Linux(hub.cfg), recover = verify, now = () => performance.now()) {
        this.hub = hub;
        this.driver = driver;
        this.recover = recover;
        this.now = now;
        this.peers = new Map();
        this.sockets = new Map();
        this.activity = new Map();
        this.until = 0;
    }

    async start() {
        try {
            this.key = await this.driver.start(() => this.fail());
            if (this.stopped || !validKey(this.key)) return this.fail();
            this.poll();
            this.timer = setInterval(() => this.poll(), 2000);
        } catch { this.fail(); }
    }

    poll() {
        if (this.stopped) return;
        try {
            if (this.peers.size && this.now() >= this.until) this.replace(new Map());
            for (const [id, sock] of this.sockets)
                if (id >= UDP && this.now() >= sock.expires) this.closeSocket(id);
            const stats = this.peers.size ? this.stats() : [];
            const nonce = crypto.randomBytes(32).toString('hex');
            this.pending = { nonce, at: this.now() };
            const cfg = this.hub.cfg;
            this.hub.send({ type: 'tun_state', st: 'vpn', tid: 0, vpn: {
                nonce, owner: cfg.owner.toLowerCase(), hub_key: this.key, lan: cfg.vpnLan, port: cfg.vpnExternalPort, stats,
            } });
        } catch { this.fail(); }
    }

    authorized(p) {
        if (!p || !Number.isInteger(p.id) || p.id < 1 || p.id > 2147483647 ||
            !Number.isInteger(p.slot) || p.slot < 2 || p.slot > 254 || !validKey(p.public_key) || p.public_key === this.key ||
            typeof p.full_tunnel !== 'boolean' || typeof p.signature !== 'string' ||
            typeof p.relay_hash !== 'string' || !/^(-|[0-9a-f]{64})$/.test(p.relay_hash) ||
            !/^\d{10}$/.test(String(p.signed_at))) return false;
        const old = this.peers.get(p.id);
        if (old) return ['slot','public_key','full_tunnel','relay_hash','signed_at','signature'].every(k => old[k] === p[k]);
        const text = ['sensmos', 'vpn-grant', this.hub.id.id, this.key, this.hub.cfg.vpnLan,
            p.public_key, p.full_tunnel ? 'full' : 'split', p.relay_hash, p.signed_at].join(':');
        try { return this.recover(text, p.signature) === this.hub.cfg.owner.toLowerCase(); }
        catch { return false; }
    }

    apply(m) {
        if (this.stopped || !this.pending || m.nonce !== this.pending.nonce || this.now() - this.pending.at > 2000 ||
            !Array.isArray(m.peers) || m.peers.length > 32) return;
        this.pending = null;
        const next = new Map(), slots = new Set(), keys = new Set();
        for (const p of m.peers) {
            if (!this.authorized(p) || slots.has(p.slot) || keys.has(p.public_key) || next.has(p.id)) continue;
            next.set(p.id, p);
            slots.add(p.slot);
            keys.add(p.public_key);
        }
        try {
            this.replace(next);
            this.until = this.now() + 5000;
            clearTimeout(this.expiry);
            this.expiry = setTimeout(() => {
                try { if (this.peers.size) this.replace(new Map()); } catch { this.fail(); }
            }, 5000);
        } catch { this.fail(); }
    }

    revoke(id) {
        this.pending = null;
        if (!this.peers.has(id)) return;
        const next = new Map(this.peers);
        next.delete(id);
        try { this.replace(next); } catch { this.fail(); }
    }

    replace(next) {
        if (next.size || this.peers.size) this.driver.update(this.peers, next);
        let resetUdp = false;
        for (const [id, peer] of this.peers) {
            if (next.has(id)) continue;
            if (peer.relay_hash !== '-') resetUdp = true;
            this.activity.delete(id);
            this.closeSocket(id);
        }
        this.peers = next;
        this.hasRelay = [...next.values()].some(p => p.relay_hash !== '-');
        // Przed odpowiedzią WG nie znamy jeszcze peera sesji UDP.
        if (resetUdp) for (const id of this.sockets.keys()) if (id >= UDP) this.closeSocket(id);
    }

    stats() {
        const times = new Map(this.driver.stats().map(r => [r.key, r]));
        const changes = [];
        for (const [id, p] of this.peers) {
            const r = times.get(p.public_key);
            if (!r?.at) continue;
            let a = this.activity.get(id);
            if (a && a.at === r.at && a.rx === r.rx && a.tx === r.tx) continue;
            if (!a || r.at - a.last > 180) {
                a = { start: r.at, baseRx: a?.rx || 0, baseTx: a?.tx || 0 };
                this.activity.set(id, a);
            }
            Object.assign(a, { last: Math.floor(Date.now() / 1000), at: r.at, rx: r.rx, tx: r.tx });
            changes.push({ id, start: a.start, last: a.last, rx: r.rx - a.baseRx, tx: r.tx - a.baseTx });
        }
        return changes;
    }

    fromRelay(frame) {
        if (this.stopped || this.now() >= this.until || frame.length < 36 || frame.length > 1504) return;
        const id = frame.readUInt32BE(), udp = id >= UDP;
        if (!this.hasRelay || (!udp && (!this.peers.has(id) || this.peers.get(id).relay_hash === '-'))) return;
        let sock = this.sockets.get(id);
        if (udp && sock && this.now() >= sock.expires) {
            this.closeSocket(id);
            sock = null;
        }
        if (!sock) {
            if (udp && (this.sockets.size >= 96 || frame.readUInt32LE(4) !== 1 || frame.length !== 152)) return;
            sock = dgram.createSocket('udp4');
            this.sockets.set(id, sock);
            sock.on('error', () => { if (this.sockets.get(id) === sock) this.closeSocket(id); });
            sock.on('message', (data, src) => {
                if (src.address !== '127.0.0.1' || src.port !== this.hub.cfg.vpnPort || this.sockets.get(id) !== sock ||
                    this.now() >= this.until || data.length < 32 || data.length > 1500 || this.hub.ws.bufferedAmount > 65536) return;
                if (udp && this.now() >= sock.expires) return this.closeSocket(id);
                if (udp && !sock.established) {
                    const type = data.readUInt32LE();
                    if (type === 2 && data.length === 92) sock.receiver = data.readUInt32LE(4);
                    else if (type !== 3 || data.length !== 64) return;
                }
                const header = Buffer.alloc(4);
                header.writeUInt32BE(id);
                this.hub.sendTun(0, Buffer.concat([header, data]));
            });
            sock.bind(0, '127.0.0.1');
        }
        if (udp) {
            if (!sock.established && frame.readUInt32LE(4) === 4 && frame.readUInt32LE(8) === sock.receiver)
                sock.established = true;
            if (!sock.established && (frame.readUInt32LE(4) !== 1 || frame.length !== 152)) return;
            sock.expires = this.now() + (sock.established ? 180000 : 10000);
        }
        sock.send(frame.subarray(4), this.hub.cfg.vpnPort, '127.0.0.1');
    }

    closeSocket(id) {
        try { this.sockets.get(id)?.close(); } catch {}
        this.sockets.delete(id);
    }

    fail() {
        if (!this.stopped) this.hub.log('VPN disabled: check WireGuard, TUN, IPv4 forwarding and LAN settings');
        this.stop();
    }

    stop() {
        if (this.stopped) return;
        this.stopped = true;
        clearInterval(this.timer);
        clearTimeout(this.expiry);
        for (const id of this.sockets.keys()) this.closeSocket(id);
        this.peers.clear();
        this.driver.stop();
    }
}

module.exports = { Vpn };
