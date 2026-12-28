// Format sensmos_store (StoreCrypto). Jedynym kluczem odbiorcy jest publiczne X25519.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');

const CHUNK = 1024 * 1024, BLOCK = 10 * CHUNK;

function seal(key, nonce, data, aad) {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    if (aad) cipher.setAAD(aad);
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

function wrap(dek, boxPub) {
    if (!/^[0-9a-f]{64}$/.test(boxPub)) throw new Error('invalid Store key');
    const owner = Buffer.from(boxPub, 'hex');
    const publicKey = crypto.createPublicKey({ format: 'jwk', key: {
        kty: 'OKP', crv: 'X25519', x: owner.toString('base64url'),
    } });
    const eph = crypto.generateKeyPairSync('x25519');
    const pub = Buffer.from(eph.publicKey.export({ format: 'jwk' }).x, 'base64url');
    const secret = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey });
    const info = Buffer.concat([Buffer.from('sensmos:store:dek:v1'), pub, owner]);
    const key = Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(32), info, 32));
    secret.fill(0);
    try {
        const nonce = crypto.randomBytes(12);
        return JSON.stringify({ x: Buffer.concat([pub, nonce, seal(key, nonce, dek)]).toString('base64') });
    } finally { key.fill(0); }
}

async function* frames(source, dek) {
    const salt = crypto.randomBytes(8), buf = Buffer.alloc(CHUNK);
    let used = 0, index = 0;
    function frame() {
        const aad = Buffer.alloc(4);
        aad.writeUInt32BE(index++);
        const encrypted = seal(dek, Buffer.concat([salt, aad]), buf.subarray(0, used), aad);
        used = 0;
        return encrypted;
    }
    yield salt;
    try {
        for await (const data of source) {
            for (let off = 0; off < data.length;) {
                const n = Math.min(CHUNK - used, data.length - off);
                buf.set(data.subarray(off, off + n), used);
                off += n;
                used += n;
                if (used === CHUNK) yield frame();
            }
        }
        if (used) yield frame();
        if (!index) throw new Error('empty backup');
    } finally { buf.fill(0); }
}

// Store potrzebuje skrótów przed put. Na dysk tymczasowy trafia wyłącznie szyfrogram.
async function encrypt(source, file, boxPub, name, signal) {
    const dek = crypto.randomBytes(32);
    try {
        const wrapped_key = wrap(dek, boxPub);
        const nonce = crypto.randomBytes(12);
        const name_enc = Buffer.concat([nonce, seal(dek, nonce, Buffer.from(name), Buffer.from('name'))]).toString('base64');
        const whole = crypto.createHash('sha256'), blocks = [];
        let block = crypto.createHash('sha256'), size = 0;
        async function* hashed() {
            for await (const data of frames(source, dek)) {
                whole.update(data);
                for (let off = 0; off < data.length;) {
                    const n = Math.min(BLOCK - size % BLOCK, data.length - off);
                    block.update(data.subarray(off, off + n));
                    size += n;
                    off += n;
                    if (size % BLOCK === 0) {
                        blocks.push(block.digest('hex'));
                        block = crypto.createHash('sha256');
                    }
                }
                yield data;
            }
        }
        await pipeline(hashed(), fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
        if (size % BLOCK) blocks.push(block.digest('hex'));
        return { wrapped_key, name_enc, size, blocks, sha256: whole.digest('hex') };
    } finally { dek.fill(0); }
}

module.exports = { encrypt };
