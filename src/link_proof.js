'use strict';

// Osobny bufor działa też podczas ponawiania połączenia WS. Wyłącznie cele stałe.
const childProcess = require('node:child_process');
const { Resolver } = require('node:dns').promises;
const { parsePing } = require('./measure');

function echo() {
    const win = process.platform === 'win32';
    const args = win ? ['-n', '1', '-w', '2000'] : ['-n', '-c', '1', '-W', '2'];
    return new Promise(resolve => {
        childProcess.execFile('ping', [...args, '1.1.1.1'], { timeout: 5000 }, (error, stdout) => {
            const ping = parsePing(stdout, 1, win);
            if (error?.code === 'ENOENT' || error?.killed) return resolve(undefined);
            // Brak trasy może zakończyć ping bez statystyk.
            if (error || ping?.loss === 100) return resolve(null);
            if (!ping?.ok) return resolve(undefined);
            resolve(ping.rtt);
        });
    });
}

async function resolveTime() {
    const resolver = new Resolver({ timeout: 3000, tries: 1 });
    const start = performance.now();
    try {
        const answers = await resolver.resolve4('sensmos.com');
        return answers.length ? performance.now() - start : null;
    } catch { return null; }
}

const probe = () => Promise.all([echo(), resolveTime()]);
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const round = v => Math.round(v * 100) / 100;

function summarize(slot, samples) {
    const pings = samples.map(s => s[0]).filter(Number.isFinite);
    const dns = samples.map(s => s[1]).filter(Number.isFinite);
    const rtt = pings.length ? mean(pings) : null;
    return {
        slot, sent: samples.length, received: pings.length,
        rtt_ms: rtt === null ? null : round(rtt),
        jitter_ms: pings.length < 2 ? null : round(Math.sqrt(mean(pings.map(v => (v - rtt) ** 2)))),
        dns_ok: dns.length, dns_ms: dns.length ? round(mean(dns)) : null,
    };
}

class LinkProof {
    constructor(measure = probe, now = Date.now) {
        this.measure = measure;
        this.now = now;
        this.queue = [];
        this.samples = [];
        this.minute = -1;
    }

    start() {
        this.tick();
        this.timer = setInterval(() => this.tick(), 10000);
        this.timer.unref();
        return this;
    }

    stop() {
        this.stopped = true;
        clearInterval(this.timer);
    }

    async tick() {
        const minute = Math.floor(this.now() / 60000);
        if (this.busy || this.stopped || minute <= this.minute) return;
        this.busy = true;
        this.minute = minute;
        const slot = Math.floor(minute / 5) * 300;
        if (this.slot !== slot) {
            if (this.samples.length) this.queue.push(summarize(this.slot, this.samples));
            this.slot = slot;
            this.samples = [];
            this.queue = this.queue.filter(w => w.slot >= slot - 86400);
        }
        try {
            const pair = await this.measure();
            if (!this.stopped && pair.every(v => v === null || (Number.isFinite(v) && v >= 0 && v <= 30000)))
                this.samples.push(pair);
        } catch { /* Błąd lokalnego narzędzia nie jest utratą pakietu. */ }
        finally { this.busy = false; }
    }

    batch() { return this.queue.slice(0, 12); }

    ack(slot) {
        if (this.batch().some(w => w.slot === slot)) this.queue = this.queue.filter(w => w.slot > slot);
    }
}

module.exports = { LinkProof, summarize };
