const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { buffer } = require('node:stream/consumers');
const WebSocket = require('ws');
const backup = require('../src/backup');
const { encrypt } = require('../src/backup_crypto');

const owner = crypto.generateKeyPairSync('x25519');
const raw = k => Buffer.from(k.export({ format: 'jwk' }).x, 'base64url');
const box = raw(owner.publicKey).toString('hex');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
function temp(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

// Niezależny od kodu Huba czytnik wg StoreCrypto.unwrapDek, decryptName i _decryptFrames z Z14.
function openStore(pair, meta, cipher) {
    function open(key, nonce, bytes, aad) {
        const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
        d.setAuthTag(bytes.subarray(-16));
        if (aad) d.setAAD(aad);
        return Buffer.concat([d.update(bytes.subarray(0, -16)), d.final()]);
    }
    const b = Buffer.from(JSON.parse(meta.wrapped_key).x, 'base64');
    assert.equal(b.length, 92);
    const eph = b.subarray(0, 32);
    const spki = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), eph]);
    const secret = crypto.diffieHellman({ privateKey: pair.privateKey,
        publicKey: crypto.createPublicKey({ format: 'der', type: 'spki', key: spki }) });
    const prk = crypto.createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
    const key = crypto.createHmac('sha256', prk).update('sensmos:store:dek:v1')
        .update(eph).update(raw(pair.publicKey)).update(Buffer.of(1)).digest();
    const dek = open(key, b.subarray(32, 44), b.subarray(44));
    const name = Buffer.from(meta.name_enc, 'base64');
    const filename = open(dek, name.subarray(0, 12), name.subarray(12), Buffer.from('name')).toString();
    const chunks = [];
    for (let off = 8, i = 0; off < cipher.length; off += 1048592, i++) {
        const aad = Buffer.alloc(4);
        aad.writeUInt32BE(i);
        const nonce = Buffer.concat([cipher.subarray(0, 8), aad]);
        chunks.push(open(dek, nonce, cipher.subarray(off, off + 1048592), aad));
    }
    return { filename, data: Buffer.concat(chunks) };
}

test('Z14: otwiera właściciel, brak klucza prywatnego na Hubie, ramki i bloki niezależne od fragmentacji', async t => {
    const dir = temp(t);
    const data = crypto.randomBytes(10 * 1024 * 1024 + 97);
    const name = 'Łódź HA.tar';
    const file = path.join(dir, 'enc');
    const meta = await encrypt([data.subarray(0, 5), data.subarray(5, 98765), data.subarray(98765)], file, box, name);
    const cipher = fs.readFileSync(file);
    assert.deepEqual(Object.keys(meta).sort(), ['blocks','name_enc','sha256','size','wrapped_key']);
    assert.equal(meta.size, data.length + 8 + 11 * 16);
    assert.equal(meta.sha256, hash(cipher));
    assert.deepEqual(meta.blocks, [hash(cipher.subarray(0, 10485760)), hash(cipher.subarray(10485760))]);
    assert.deepEqual(openStore(owner, meta, cipher), { filename: name, data });
    assert.throws(() => openStore({ publicKey: owner.publicKey }, meta, cipher));
    assert.throws(() => openStore(crypto.generateKeyPairSync('x25519'), meta, cipher));
    assert.doesNotMatch(JSON.stringify(meta), /Łódź/);
    cipher[1048600] ^= 1;
    assert.throws(() => openStore(owner, meta, cipher));
    await assert.rejects(encrypt([], path.join(dir, 'empty'), box, name), /empty/);
});

test('Supervisor używa tylko własnego API, pomija obce ścieżki i pobiera najnowszą kopię HA', async t => {
    const calls = [];
    t.mock.method(global, 'fetch', async (url, opts) => {
        calls.push(url);
        assert.equal(opts.headers.Authorization, 'Bearer fixture');
        assert.equal(opts.redirect, 'error');
        if (calls.length === 2) return new Response(Buffer.from('tar'));
        return Response.json({ result: 'ok', data: { backups: [
            { slug: 'old', date: '2026-03-01' }, { slug: 'new', date: '2026-04-01', size_bytes: 3 },
            { slug: '../else', date: '2026-05-01' }, { slug: 'app', date: '2026-05-02', content: { homeassistant: false } },
        ] } });
    });
    const source = await backup.latest({ token: 'fixture' });
    assert.equal((await buffer(source.read())).toString(), 'tar');
    assert.deepEqual(calls, ['http://supervisor/backups', 'http://supervisor/backups/new/download']);
});

test('Docker: tylko ukończone .tar, zmiana rozmiaru przerywa odczyt', async t => {
    const dir = temp(t);
    fs.writeFileSync(path.join(dir, 'unfinished.tar.part'), 'x');
    await assert.rejects(backup.latest({ dir }), /empty/);
    const file = path.join(dir, 'ha.tar');
    fs.writeFileSync(file, 'a');
    await assert.rejects(backup.latest({ dir }), /changed/);
    fs.utimesSync(file, 1000, 1000);
    const source = await backup.latest({ dir });
    fs.appendFileSync(file, 'b');
    await assert.rejects(buffer(source.read()), /changed/);
});

test('wyłączenie i harmonogram UTC, bez równoległych lub powtórnych wysyłek', async () => {
    assert.equal(backup.config({}), null);
    assert.equal(backup.config({ HUB_BACKUP_ENABLED: '0', SUPERVISOR_TOKEN: 'fixture' }), null);
    const options = backup.config({ HUB_BACKUP_ENABLED: '1', HUB_BACKUP_TIME: '05:05', HUB_BACKUP_KEEP: '3' });
    assert.equal(options.keep, 3);
    const now = Date.parse('2026-12-01T05:05Z');
    let runs = 0;
    const job = new backup.Backups({ options, owner: 'owner', log() {}, execute: async () => { runs++; return 'saved'; } });
    await job.tick(now - 1);
    assert.equal(runs, 0);
    await Promise.all([job.tick(now), job.tick(now)]);
    await job.tick(now + 60000);
    assert.equal(runs, 1);
    await job.tick(now + 86400000);
    job.stop();
    await job.tick(now + 172800000);
    assert.equal(runs, 2);
});

test('harmonogram rusza tylko za zgodą obu stron i zatrzymuje się po rozłączeniu', t => {
    const { Hub } = require('../src/hub');
    let starts = 0;
    t.mock.method(backup.Backups.prototype, 'start', function () { starts++; return this; });
    const be = crypto.createECDH('secp256k1');
    const hub = new Hub({ data: temp(t), owner: '0x' + 'a'.repeat(40), bePub: be.generateKeys('hex'), log() {} });
    t.after(() => hub.stop());
    const connect = enabled => {
        hub.stopping = false;
        hub.onIdentified({ enonce: '0'.repeat(32), ha_backup: enabled }, Buffer.alloc(16));
        hub.stopping = true;
    };
    connect(true);
    hub.onClose();
    hub.cfg.backup = backup.config({ HUB_BACKUP_ENABLED: '1' });
    connect(false);
    hub.onClose();
    assert.equal(starts, 0);
    connect(true);
    const job = hub.backups;
    hub.onClose();
    assert.equal(starts, 1);
    assert.equal(job.stopped, true);
});

test('brak HA: czytelny błąd bez ścieżki i tokenu, próba ponownie po kwadransie', async t => {
    const options = { dir: path.join(temp(t), 'private-dir'), time: '00:00', keep: 3 };
    const log = [];
    const job = new backup.Backups({ options, owner: 'owner', log: (...args) => log.push(args.join(' ')),
        execute: async ({ status }) => { status.state = 'reading'; await backup.latest(options); } });
    const now = Date.now();
    await job.tick(now);
    assert.match(job.status.error, /Home Assistant.*Supervisor.*directory/);
    assert.doesNotMatch(log[0], /private-dir/);
    await job.tick(now + 60000);
    assert.equal(log.length, 1);
    await job.tick(now + 900000);
    assert.equal(log.length, 2);
});

test('Docker → WS Store → odtworzenie Z14, nazwa i treść nie wychodzą jawnie, bez duplikatu po restarcie', async t => {
    const dir = temp(t);
    const data = Buffer.concat([Buffer.from('private HA configuration'), crypto.randomBytes(1048576)]);
    const file = path.join(dir, 'secret-name.tar');
    fs.writeFileSync(file, data);
    fs.utimesSync(file, 1700000000, 1700000000);
    const srv = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    t.after(() => srv.close());
    await once(srv, 'listening');
    const identity = require('../src/identity').load(dir);
    const address = '0x' + '1'.repeat(40);
    let meta, puts = 0;
    const chunks = [];
    srv.on('connection', (ws, req) => {
        assert.equal(req.url, '/v1/store');
        const nonce = crypto.randomBytes(32).toString('hex');
        const send = obj => ws.send(JSON.stringify(obj));
        ws.on('message', (raw, bin) => {
            assert.equal(raw.includes('private HA configuration'), false);
            if (bin) {
                assert.equal(raw.readUInt16BE(), 31);
                assert.ok(raw.length <= 1048578);
                return chunks.push(raw.subarray(2));
            }
            const m = JSON.parse(raw);
            assert.equal(raw.includes('secret-name'), false);
            if (m.type === 'hub_backup') return send({ type: m.type, nonce });
            if (m.type === 'auth') {
                const pub = crypto.createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([
                    Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'), identity.pub]) });
                const payload = `sensmos:hub-backup:v1:${nonce}:${identity.id}:${address}`;
                assert.ok(crypto.verify('sha256', Buffer.from(payload), pub, Buffer.from(m.signature, 'hex')));
                return send({ type: 'auth', ok: true, box_pub: box,
                    last: meta && { completed_at: '2025-01-01', size_b: meta.size, source_id: meta.source_id } });
            }
            if (m.type === 'put') {
                puts++;
                meta = m;
                assert.equal(m.keep, 4);
                return send({ type: 'put', ok: true, sid: 31 });
            }
            assert.deepEqual(m, { type: 'put_end', sid: 31 });
            send({ type: 'put_state', sid: 31, st: 'ok' });
        });
    });
    const args = { be: 'http://127.0.0.1:' + srv.address().port, options: { dir, keep: 4 },
        identity, owner: address, status: {}, signal: AbortSignal.timeout(10000), due: Date.now() };
    assert.equal(await backup.run(args), 'saved');
    assert.equal(await backup.run(args), 'unchanged');
    assert.equal(puts, 1);
    const cipher = Buffer.concat(chunks);
    assert.equal(hash(cipher), meta.sha256);
    const restored = openStore(owner, meta, cipher);
    assert.deepEqual(restored.data, data);
    assert.match(restored.filename, /^Home-Assistant-.*\.tar$/);
});

test('lokalny podgląd tylko po włączeniu, stan za PIN-em', async t => {
    let status;
    const server = require('../src/lan').start({ port: 0, log() {}, pin: '123456', backup: () => status });
    t.after(() => server.close());
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/backup';
    assert.equal((await fetch(url)).status, 404);
    status = { state: 'saved', bytes: 42 };
    assert.match(await (await fetch(url)).text(), /Home Assistant backups/);
    assert.equal((await fetch(url + '/status')).status, 403);
    const res = await fetch(url + '/status', { headers: { authorization: 'Bearer 123456' } });
    assert.deepEqual(await res.json(), status);
});
