const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');
const WebSocket = require('ws');
const { encrypt } = require('./backup_crypto');

const errors = {
    confirm_hub: 'Confirm this Hub with the owner wallet in the Sensmos app.',
    open_store: 'Open Store in the owner’s phone app to register the public key.',
    no_package: 'An active Store package is required.',
    arrears: 'Check the GALU balance for the Store package.',
    full: 'Store needs room for a new backup before older backups can be removed.',
    store_unavailable: 'Store is unavailable. Check the connection and the package.',
    denied: 'Store could not verify the Hub.',
    busy: 'A previous backup transfer is still pending.',
    key_changed: 'The Store key changed. The next attempt will use the new key.',
    no_ha: 'Home Assistant backups unavailable. Check Supervisor access or mount the backup directory read-only.',
    empty: 'No Home Assistant backup found. Create a backup in Home Assistant first.',
    changed: 'The archive is still changing. Waiting for a complete backup.',
    local: 'Could not encrypt the archive. Check the Store key and local temporary space.',
    config: 'Use HH:MM in UTC for the backup time and a retention count from 1 to 365.',
};

function failure(code) { return Object.assign(new Error(code), { code }); }
const fingerprint = s => crypto.createHash('sha256').update(s).digest('hex');

function config(env = process.env) {
    if (!/^(1|true|yes)$/i.test(env.HUB_BACKUP_ENABLED || '')) return null;
    return {
        time: env.HUB_BACKUP_TIME || '03:00', keep: Number(env.HUB_BACKUP_KEEP || 7),
        token: env.SUPERVISOR_TOKEN, dir: env.HUB_BACKUP_DIR || '/backup',
    };
}

async function latest({ token, dir }, signal) {
    if (token) {
        const get = async suffix => {
            const res = await fetch('http://supervisor/backups' + suffix, {
                headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal,
            });
            if (!res.ok) throw failure('no_ha');
            return res;
        };
        const list = await (await get('')).json();
        if (list.result !== 'ok' || !Array.isArray(list.data?.backups)) throw failure('no_ha');
        const b = list.data.backups.filter(x => typeof x?.slug === 'string' && /^[a-zA-Z0-9_-]+$/.test(x.slug) &&
            Number.isFinite(Date.parse(x.date)) && x.location !== '.cloud_backup' && x.content?.homeassistant !== false)
            .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
        if (!b) throw failure('empty');
        return {
            id: fingerprint(b.slug + ':' + b.date), date: new Date(b.date),
            async *read() {
                const res = await get('/' + b.slug + '/download');
                if (!res.body || /json|html/i.test(res.headers.get('content-type') || '')) throw failure('no_ha');
                let n = 0;
                for await (const chunk of res.body) { n += chunk.length; yield chunk; }
                if (!n || (b.size_bytes && n !== b.size_bytes)) throw failure('changed');
            },
        };
    }

    const files = await fs.promises.readdir(dir, { withFileTypes: true });
    let best;
    for (const f of files) {
        if (!f.isFile() || !/\.tar$/i.test(f.name)) continue;
        const file = path.join(dir, f.name);
        const stat = await fs.promises.lstat(file);
        if (stat.isFile() && (!best || stat.mtimeMs > best.stat.mtimeMs)) best = { file, stat };
    }
    if (!best) throw failure('empty');
    const { file, stat } = best;
    if (!stat.size || Date.now() - stat.mtimeMs < 60_000) throw failure('changed');
    const same = s => s.isFile() && s.ino === stat.ino && s.size === stat.size && s.mtimeMs === stat.mtimeMs;
    return {
        id: fingerprint([path.basename(file), stat.size, stat.mtimeMs].join(':')), date: stat.mtime,
        async *read() {
            const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
            try {
                if (!same(await handle.stat())) throw failure('changed');
                let n = 0;
                for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
                    n += chunk.length;
                    yield chunk;
                }
                if (n !== stat.size || !same(await handle.stat())) throw failure('changed');
            } finally { await handle.close(); }
        },
    };
}

async function upload(ws, file, meta, source_id, keep, ask) {
    const put = await ask({ type: 'put', ...meta, source_id, keep });
    if (!Number.isInteger(put.sid) || put.sid < 1 || put.sid > 65535) throw failure('store_unavailable');
    const sid = Buffer.alloc(2);
    sid.writeUInt16BE(put.sid);
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) {
        await new Promise((resolve, reject) => ws.send(Buffer.concat([sid, chunk]), err => err ? reject(err) : resolve()));
    }
    const result = await ask({ type: 'put_end', sid: put.sid });
    if (result.type !== 'put_state' || result.sid !== put.sid || result.st !== 'ok') throw failure('store_unavailable');
}

async function run({ be, identity, owner, options, status, signal, due }) {
    signal.throwIfAborted();
    const url = new URL('/v1/store', be);
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        throw failure('store_unavailable');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { handshakeTimeout: 15_000, maxPayload: 8192 });
    const abort = () => ws.terminate();
    const ping = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.ping(); }, 25_000);
    const local = new AbortController();
    const stop = AbortSignal.any([signal, local.signal]);
    signal.addEventListener('abort', abort, { once: true });
    ws.on('error', () => local.abort());
    ws.on('close', () => local.abort());

    async function ask(message) {
        const reply = await new Promise((resolve, reject) => {
            const fail = () => { clean(); reject(failure('store_unavailable')); };
            const receive = raw => {
                clean();
                try { resolve(JSON.parse(raw.toString())); } catch { fail(); }
            };
            const timer = setTimeout(fail, message.type === 'put_end' ? 120_000 : 30_000);
            function clean() {
                clearTimeout(timer);
                stop.removeEventListener('abort', fail);
                ws.off('message', receive);
            }
            if (stop.aborted) return fail();
            stop.addEventListener('abort', fail, { once: true });
            ws.once('message', receive);
            ws.send(JSON.stringify(message));
        });
        if (reply.ok === false) throw failure(reply.error);
        return reply;
    }

    let tmp;
    try {
        await once(ws, 'open', { signal: stop });
        const { nonce } = await ask({ type: 'hub_backup' });
        if (!/^[0-9a-f]{64}$/.test(nonce)) throw failure('denied');
        const signature = identity.sign(`sensmos:hub-backup:v1:${nonce}:${identity.id}:${owner}`);
        const auth = await ask({ type: 'auth', device_id: identity.id, owner, signature });
        if (!auth.ok || !/^[0-9a-f]{64}$/.test(auth.box_pub)) throw failure('open_store');
        status.last = auth.last?.completed_at;
        status.bytes = Number(auth.last?.size_b || 0);
        if (status.last && Date.parse(status.last) >= due) return 'saved';
        status.state = 'reading';
        const source = await latest(options, stop);
        if (source.id === auth.last?.source_id) return 'unchanged';
        const name = 'Home-Assistant-' + source.date.toISOString().replace(/[:.]/g, '-') + '.tar';
        status.state = 'encrypting';
        tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sensmos-ha-'));
        const file = path.join(tmp, 'cipher');
        const meta = await encrypt(source.read(), file, auth.box_pub, name, stop);
        status.state = 'sending';
        await upload(ws, file, meta, source.id, options.keep, ask);
        status.last = new Date().toISOString();
        status.bytes = meta.size;
        return 'saved';
    } catch (e) {
        if (e.code === 'already_present') return 'unchanged';
        throw e;
    } finally {
        clearInterval(ping);
        signal.removeEventListener('abort', abort);
        local.abort();
        ws.close();
        if (tmp) await fs.promises.rm(tmp, { recursive: true, force: true });
    }
}

class Backups {
    constructor({ be, identity, owner, options, log, execute = run }) {
        this.args = { be, identity, owner: owner.toLowerCase(), options };
        this.execute = execute;
        this.log = log;
        this.status = { state: 'waiting', time: options.time, keep: options.keep, via: options.token ? 'Supervisor' : 'Docker' };
    }
    start() {
        const { time, keep } = this.status;
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isInteger(keep) || keep < 1 || keep > 365) {
            this.status.state = 'error';
            this.status.error = errors.config;
            this.log(errors.config);
            return this;
        }
        this.timer = setInterval(() => this.tick(), 60_000);
        this.tick();
        return this;
    }
    async tick(now = Date.now()) {
        const s = this.status;
        const due = Date.parse(new Date(now).toISOString().slice(0, 10) + 'T' + s.time + ':00Z');
        if (this.busy || this.stopped || now < due || this.done === due || now < this.retry) return;
        this.busy = new AbortController();
        const signal = AbortSignal.any([this.busy.signal, AbortSignal.timeout(105 * 60_000)]);
        s.state = 'checking';
        delete s.error;
        try {
            s.state = await this.execute({ ...this.args, status: s, due, signal });
            this.done = due;
            this.log('HA backup', s.state, s.bytes || 0, 'B');
        } catch (e) {
            if (this.stopped) return;
            const fallback = s.state === 'reading' ? 'no_ha' : s.state === 'encrypting' ? 'local' : 'store_unavailable';
            s.error = Object.hasOwn(errors, e.code) ? errors[e.code] : errors[fallback];
            s.state = 'error';
            this.retry = now + 15 * 60_000;
            this.log('HA backup', s.error);
        } finally { this.busy = null; }
    }
    stop() {
        this.stopped = true;
        clearInterval(this.timer);
        this.busy?.abort();
    }
}

module.exports = { Backups, config, latest, run };
