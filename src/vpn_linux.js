'use strict';

const { spawn, spawnSync } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const IFACE = 'smvpn0';
const host = slot => '10.219.19.' + slot;
const host6 = slot => 'fd19:519:19::' + slot;
const ipv4 = ip => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);

function homeLan(lan, interfaces = os.networkInterfaces()) {
    if (typeof lan !== 'string' || !/^\d+\.\d+\.\d+\.\d+\/(1[6-9]|2[0-9]|30)$/.test(lan)) return false;
    const [ip, bits] = lan.split('/');
    if (!net.isIPv4(ip)) return false;
    const [a, b] = ip.split('.').map(Number);
    if (!((a === 10 && b !== 219) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return false;
    const size = 2 ** (32 - bits);
    return Object.values(interfaces).flat().some(n => !n.internal && n.family === 'IPv4' &&
        n.cidr?.endsWith('/' + bits) && Math.floor(ipv4(n.address) / size) * size === ipv4(ip));
}

function firewall(lan) {
    return `add table inet smvpn
delete table inet smvpn
table inet smvpn {
    set home { type ipv4_addr; flags timeout; timeout 5s; }
    set full { type ipv4_addr; flags timeout; timeout 5s; }
    set full6 { type ipv6_addr; flags timeout; timeout 5s; }
    chain inbound {
        type filter hook input priority -10; policy accept;
        iifname "smvpn0" ip saddr @home ip daddr ${lan} accept
        iifname "smvpn0" drop
    }
    chain forward {
        type filter hook forward priority -10; policy accept;
        iifname "smvpn0" oifname "smvpn0" drop
        iifname "smvpn0" ip saddr @home ip daddr ${lan} accept
        iifname "smvpn0" ip saddr @full accept
        iifname "smvpn0" ip6 saddr @full6 accept
        iifname "smvpn0" drop
        oifname "smvpn0" ip daddr @home ct state established,related accept
        oifname "smvpn0" ip6 daddr @full6 ct state established,related accept
        oifname "smvpn0" drop
    }
    chain nat {
        type nat hook postrouting priority srcnat; policy accept;
        iifname "smvpn0" ip saddr 10.219.19.0/24 masquerade
        iifname "smvpn0" ip6 saddr fd19:519:19::/64 masquerade
    }
}
`;
}

function leases(peers, ipv6) {
    let rules = '';
    for (const group of ['home', 'full', 'full6']) {
        const ips = peers.filter(p => group === 'home' || (p.full_tunnel && (group !== 'full6' || ipv6)))
            .map(p => group === 'full6' ? host6(p.slot) : host(p.slot));
        rules += 'flush set inet smvpn ' + group + '\n';
        if (ips.length) rules += `add element inet smvpn ${group} { ${ips.join(', ')} }\n`;
    }
    return rules;
}

function command(bin, args, input) {
    const r = spawnSync(bin, args, { timeout: 750, killSignal: 'SIGKILL', input, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('VPN command failed');
    return r.stdout.trim();
}

class Linux {
    constructor(cfg, run = command) {
        this.cfg = cfg;
        this.run = run;
    }

    async start(onExit) {
        const { data, vpnLan, vpnPort, vpnExternalPort } = this.cfg;
        if (process.platform !== 'linux' || !homeLan(vpnLan) || os.networkInterfaces()[IFACE] ||
            ![vpnPort, vpnExternalPort].every(n => Number.isInteger(n) && n >= 0 && n <= 65535) || !vpnPort ||
            fs.readFileSync('/proc/sys/net/ipv4/ip_forward', 'utf8').trim() !== '1') throw new Error('VPN prerequisites');
        const file = path.join(data, 'vpn-private');
        if (!fs.existsSync(file)) fs.writeFileSync(file, this.run('wg', ['genkey']) + '\n', { flag: 'wx', mode: 0o600 });
        fs.chmodSync(file, 0o600);
        this.run('nft', ['-f', '-'], firewall(vpnLan));
        const child = this.child = spawn('wireguard-go', ['-f', IFACE], { stdio: 'ignore' });
        child.once('error', onExit);
        child.once('exit', onExit);
        for (let n = 0; n < 40; n++) {
            await new Promise(resolve => setTimeout(resolve, 50));
            if (this.child !== child) throw new Error('VPN stopped');
            if (fs.existsSync('/var/run/wireguard/' + IFACE + '.sock')) break;
        }
        this.run('wg', ['set', IFACE, 'private-key', file, 'listen-port', String(vpnPort)]);
        this.run('ip', ['address', 'add', host(1) + '/24', 'dev', IFACE]);
        const forwarding = '/proc/sys/net/ipv6/conf/all/forwarding';
        this.ipv6 = fs.existsSync(forwarding) && fs.readFileSync(forwarding, 'utf8').trim() === '1';
        if (this.ipv6) this.run('ip', ['-6', 'address', 'add', host6(1) + '/64', 'dev', IFACE]);
        this.run('ip', ['link', 'set', 'dev', IFACE, 'mtu', '1380', 'up']);
        return this.run('wg', ['show', IFACE, 'public-key']);
    }

    update(previous, next) {
        const args = ['set', IFACE];
        const removed = new Set();
        for (const [id, p] of previous) if (!next.has(id)) {
            removed.add(p.slot);
            args.push('peer', p.public_key, 'remove');
        }
        // Nowy klucz nie może odziedziczyć pełnego tunelu po usuniętym urządzeniu.
        if ([...next.values()].some(p => removed.has(p.slot))) this.run('nft', ['-f', '-'], leases([]));
        for (const [id, p] of next) if (!previous.has(id))
            args.push('peer', p.public_key, 'allowed-ips', host(p.slot) + '/32' +
                (this.ipv6 && p.full_tunnel ? ',' + host6(p.slot) + '/128' : ''));
        if (args.length > 2) this.run('wg', args);
        this.run('nft', ['-f', '-'], leases([...next.values()], this.ipv6));
    }

    stats() {
        const rows = field => this.run('wg', ['show', IFACE, field]).split('\n').map(line => line.split(/\s+/));
        const times = new Map(rows('latest-handshakes'));
        return rows('transfer').map(([key, rx, tx]) => ({ key, rx: Number(rx), tx: Number(tx), at: Number(times.get(key)) }));
    }

    stop() {
        if (!this.child) return;
        const child = this.child;
        this.child = null;
        child.kill('SIGTERM');
        setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 200).unref();
        try { this.run('nft', ['-f', '-'], leases([])); } catch {}
    }
}

module.exports = { Linux, homeLan, firewall, leases };
