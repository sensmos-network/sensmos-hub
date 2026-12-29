'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { BlockList, isIPv4 } = require('node:net');
const { parseArp } = require('./pro_net');
const ha = require('./ha');

const MAX = 1024;
const privateIp = ip => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const shared = new BlockList();
shared.addSubnet('100.64.0.0', 10);

function detectsCgnat(interfaces, routes) {
    if (Object.values(interfaces).flat().some(i => isIPv4(i?.address) && shared.check(i.address))) return true;
    for (const line of routes.split('\n')) {
        const [, destination, gateway, flags, , , , mask] = line.trim().split(/\s+/);
        if (destination !== '00000000' || (mask && mask !== '00000000') ||
            (parseInt(flags, 16) & 3) !== 3 || !/^[a-f0-9]{8}$/i.test(gateway)) continue;
        // /proc/net/route prints the IPv4 gateway as a native-endian integer.
        const octets = Buffer.from(gateway, 'hex');
        if (os.endianness() === 'LE') octets.reverse();
        if (shared.check(octets.join('.'))) return true;
    }
    return false;
}

function leases(text, now) {
    const rows = [];
    for (const line of text.split('\n')) {
        const [expiry, mac, ip] = line.trim().split(/\s+/);
        if (!/^\d+$/.test(expiry) || (+expiry && +expiry * 1000 <= now) || !privateIp(ip)) continue;
        rows.push({ ip, mac: mac.toLowerCase() });
    }
    return rows;
}

function read(file) {
    if (!file) return '';
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

class Guard {
    constructor(cfg, haCfg, log, { readFile = read, now = Date.now, notify = ha.notify } = {}) {
        this.cfg = cfg;
        this.ha = haCfg;
        this.log = log;
        this.read = readFile;
        this.now = now;
        this.notify = notify;
        this.file = path.join(cfg.data, 'guard.json');
        this.mdns = new Set();
        const interfaces = Object.values(os.networkInterfaces()).flat().filter(i => !i.internal && privateIp(i.address));
        this.local = interfaces.map(i => i.address);
        this.subnets = new BlockList();
        for (const nic of interfaces) {
            const prefix = Number(nic.cidr?.split('/')[1]);
            if (Number.isInteger(prefix) && prefix > 0 && prefix <= 32) this.subnets.addSubnet(nic.address, prefix);
        }
        this.state = { devices: [], initialized: false };
        try {
            const saved = JSON.parse(read(this.file));
            if (Array.isArray(saved.devices)) this.state = saved;
        } catch {}
    }

    save() {
        try {
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
            fs.renameSync(this.file + '.tmp', this.file);
            this.savedAt = this.now();
        } catch { this.log('Guard: local inventory write failed'); }
    }

    // Only the source address of a multicast response is used. No service names or TXT records.
    observe(packet, peer) {
        if (peer.port === 5353 && packet.length >= 12 && (packet[2] & 0x80) &&
            privateIp(peer.address) && this.subnets.check(peer.address) && !this.local.includes(peer.address) && this.mdns.size < MAX)
            this.mdns.add(peer.address);
    }

    poll() {
        const now = this.now(), state = this.state;
        const previousCount = state.devices.length;
        const devices = state.devices = state.devices.filter(d => now - d.last < 30 * 86400_000);
        const byIp = new Map(devices.map(d => [d.ip, d]));
        const byMac = new Map(devices.filter(d => d.mac).map(d => [d.mac, d]));
        const fresh = [];
        function record({ ip, mac }, source) {
            if (!privateIp(ip) || (mac && (!/^([a-f0-9]{2}:){5}[a-f0-9]{2}$/.test(mac) ||
                mac === '00:00:00:00:00:00' || (parseInt(mac, 16) & 1)))) return;
            let row = mac && byMac.get(mac);
            const sameIp = byIp.get(ip);
            if (!row && (!mac || !sameIp?.mac)) row = sameIp;
            if (!row) {
                if (devices.length >= MAX) return;
                row = { first: now, sources: [] };
                devices.push(row);
                if (state.initialized) fresh.push(row);
            }
            if (row.ip !== ip && byIp.get(row.ip) === row) byIp.delete(row.ip);
            row.ip = ip;
            row.last = now;
            if (mac) { row.mac = mac; byMac.set(mac, row); }
            if (!row.sources.includes(source)) row.sources.push(source);
            byIp.set(ip, row);
        }
        for (const d of leases(this.read(this.cfg.guardLeases), now)) record(d, 'dhcp');
        for (const d of parseArp(this.read('/proc/net/arp'))) record(d, 'arp');
        for (const ip of this.mdns) record({ ip }, 'mdns');
        this.mdns.clear();
        state.initialized = true;
        const full = devices.length >= MAX;
        const justFull = full && !state.full;
        state.full = full;
        if (fresh.length || justFull) {
            state.alert = randomBytes(16).toString('hex');
            if (justFull) this.log('Guard: LAN inventory full');
            if (this.ha) state.notice = full ? 'LAN inventory full. New devices cannot be added.' : fresh.slice(0, 10).map(d => [d.ip, d.mac].filter(Boolean).join(' · ')).join('\n\n');
        }
        if (fresh.length || justFull || devices.length !== previousCount || !this.savedAt || now - this.savedAt >= 900_000) this.save();
        if (this.ha && state.notice && !this.notifying) {
            const notice = state.notice;
            this.notifying = true;
            this.notify(this.ha, { notification_id: 'sensmos_guard', title: full ? 'Sensmos Hub · Inventory full' : 'Sensmos Hub · New LAN device', message: notice })
                .then(() => { if (state.notice === notice) { delete state.notice; this.save(); } })
                .catch(() => this.log('Guard: Home Assistant notification failed'))
                .finally(() => { this.notifying = false; });
        }
    }

    report() {
        return { devices: this.state.devices.length, dns: this.dns?.status || 'off',
            cgnat: detectsCgnat(os.networkInterfaces(), this.read('/proc/net/route')),
            ...(this.state.alert ? { alert: this.state.alert } : {}) };
    }

    ack(event) {
        if (event && event === this.state.alert) { delete this.state.alert; this.save(); }
    }

    inventory() { return { devices: this.state.devices, dns: this.dns?.status || 'off' }; }

    start() {
        this.poll();
        this.timer = setInterval(() => this.poll(), 30_000);
        if (this.cfg.mdns !== false) {
            const socket = this.socket = require('node:dgram').createSocket({ type: 'udp4', reuseAddr: true });
            socket.on('error', () => this.log('Guard: mDNS listener unavailable'));
            socket.on('message', (packet, peer) => this.observe(packet, peer));
            socket.bind(5353, () => {
                for (const address of this.local) {
                    try { socket.addMembership('224.0.0.251', address); }
                    catch { this.log('Guard: mDNS membership unavailable'); }
                }
            });
        }
        if (this.cfg.guardDns === true) {
            try { this.dns = require('./guard_dns').start(this.cfg, this.log); }
            catch { this.dns = { status: 'error' }; this.log('Guard: invalid DNS configuration'); }
        }
        return this;
    }

    stop() {
        clearInterval(this.timer);
        if (this.state.initialized) this.save();
        try { this.socket?.close(); } catch {}
        this.dns?.stop?.();
    }
}

module.exports = { Guard, privateIp, leases };
