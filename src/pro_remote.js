'use strict';

const crypto = require('crypto');
const net = require('net');
const os = require('os');
const dns = require('dns');
const { performance } = require('perf_hooks');

function privateIp(ip) {
    if (net.isIPv6(ip)) return !ip.includes('%') && /^f[cd][a-f0-9]{2}:/i.test(ip);
    if (!net.isIPv4(ip)) return false;
    const [a, b, , d] = ip.split('.').map(Number);
    return d !== 0 && d !== 255 && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

function parseTarget(value) {
    if (typeof value !== 'string' || value.length > 260) return null;
    const m = /^(?:\[([a-f0-9:]+)\]|([a-z0-9.-]{1,253})):([1-9]\d{0,4})$/.exec(value);
    if (!m || +m[3] > 65535) return null;
    const host = m[1] || m[2];
    if (m[1] && !net.isIPv6(host)) return null;
    if (net.isIP(host)) {
        if (!privateIp(host)) return null;
    } else {
        if (/(^|\.)localhost$/.test(host) || /^(?:0x[a-f0-9]+|\d+)(?:\.(?:0x[a-f0-9]+|\d+))*$/.test(host)) return null;
        if (!host.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) return null;
    }
    return { host, port: +m[3] };
}

function localAddress(ip, interfaces = os.networkInterfaces()) {
    const canon = addr => net.isIPv6(addr) ? new URL('http://[' + addr.split('%')[0] + ']').hostname : addr;
    const v4 = addr => addr.split('.').reduce((n, octet) => (n << 8) | +octet, 0);
    for (const nic of Object.values(interfaces).flat()) {
        if (!nic?.address) continue;
        if (canon(nic.address) === canon(ip)) return true;
        if (net.isIPv4(ip) && net.isIPv4(nic.address) && net.isIPv4(nic.netmask)) {
            const mask = v4(nic.netmask), network = v4(nic.address) & mask;
            if (v4(ip) === network || v4(ip) === (network | ~mask)) return true;
        }
    }
    return false;
}

async function resolveTarget(target, lookup = dns.promises.lookup) {
    const parsed = parseTarget(target);
    if (!parsed) throw new Error('invalid target');
    const { host, port } = parsed;
    const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
    const interfaces = os.networkInterfaces();
    if (!addresses.length || addresses.some(({ address }) => !privateIp(address) || localAddress(address, interfaces)))
        throw new Error('address refused');
    const ip = addresses[0].address;
    const protocol = port === 443 || port === 8443 ? 'https:' : 'http:';
    return { ip, host, port, protocol, authority: target, servername: net.isIP(host) ? undefined : host };
}

// Location wraca do przeglądarki jako ścieżka w tym samym tunelu.
function redirectPath(to, path, endpoint) {
    try {
        const base = new URL(endpoint.protocol + '//' + endpoint.authority + path);
        const u = new URL(to, base);
        if (u.origin !== base.origin || u.username || u.password || u.pathname.startsWith('//')) return null;
        return u.pathname + u.search + u.hash;
    } catch { return null; }
}

const LEASE_MS = 6000;
class Access {
    constructor(cmd, args, now = () => performance.now()) {
        this.cmd = cmd;
        this.args = args;
        this.now = now;
        this.deadline = now() + LEASE_MS;
        this.expires = Infinity;
        this.allowed = false;
    }

    check() {
        this.nonce = crypto.randomBytes(16).toString('hex');
        this.sent = this.now();
        return { t: 'check', nonce: this.nonce };
    }

    expired() { return this.now() >= this.deadline || Date.now() >= this.expires; }

    renew(m) {
        if (!this.nonce || m.nonce !== this.nonce || this.expired() || m.cmd !== this.cmd ||
            m.consent_id !== this.args.consent_id || m.device_id !== this.args.device_id ||
            !Array.isArray(m.targets) || !m.targets.includes(this.args.target) || !parseTarget(this.args.target) ||
            !Number.isInteger(m.ttl) || m.ttl <= 0 || m.ttl > LEASE_MS ||
            (m.expires !== null && !Number.isSafeInteger(m.expires))) return false;
        this.nonce = null;
        this.deadline = this.sent + m.ttl;
        this.expires = Math.min(this.expires, m.expires ?? Infinity);
        this.allowed = !this.expired();
        return this.allowed;
    }

    permits(target) { return this.allowed && !this.expired() && this.args.target === target; }
}

module.exports = { Access, resolveTarget, parseTarget, localAddress, redirectPath };
