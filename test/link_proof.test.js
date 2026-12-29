'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Hub } = require('../src/hub');
const { LinkProof, summarize } = require('../src/link_proof');

test('ping bez trasy liczy stratę i zachowuje DNS, ENOENT i killed pomijają próbkę', async t => {
    let minute = 0;
    const errors = [{ code: 'ENOENT' }, { killed: true }, { code: 2 }, { code: 1 }, null];
    t.mock.method(require('node:child_process'), 'execFile', (bin, args, opts, done) => {
        assert.equal(bin, 'ping');
        done(errors[minute], minute === 3 ? '100% packet loss' : '', 'Network is unreachable');
    });
    t.mock.method(require('node:dns').promises.Resolver.prototype, 'resolve4', async () => ['192.0.2.1']);
    const series = new LinkProof(undefined, () => minute * 60000);
    for (; minute <= 5; minute++) await series.tick();
    const [window] = series.batch();
    assert.deepEqual([window.sent, window.received, window.dns_ok], [2, 0, 2]);
});

test('timer co 10 s z dryfem pobiera dokładnie jedną próbkę na minutę UTC', async t => {
    let now = 59999, tick, step;
    t.mock.method(global, 'setInterval', (fn, ms) => {
        tick = fn; step = ms;
        return { unref() {} };
    });
    const series = new LinkProof(async () => [null, 1], () => now).start();
    assert.equal(step, 10000);
    await Promise.resolve();
    while (now < 300000) { now += step + 1; await tick(); }
    assert.equal(series.batch()[0].sent, 5);
});

test('link proof: jitter is population deviation, DNS and ICMP have separate denominators', () => {
    assert.deepEqual(summarize(300, [[10, 5], [null, 15], [20, null], [null, null], [null, null]]), {
        slot: 300, sent: 5, received: 2, rtt_ms: 15, jitter_ms: 5, dns_ok: 2, dns_ms: 10,
    });
    assert.equal(summarize(300, [[20, null]]).jitter_ms, null);
    assert.equal(summarize(300, [[null, null]]).rtt_ms, null);
});

test('both switches are required, no probes or added payload by default and with old BE', async t => {
    let calls = 0;
    t.mock.method(LinkProof.prototype, 'start', function () { calls++; return this; });
    const h = Object.create(Hub.prototype);
    h.cfg = {};
    h.id = { id: 'test' };
    h.send = msg => { assert.equal('link_proof' in msg, false); };
    h.configureLinkProof({ link_proof: true });
    h.ping();
    h.cfg.linkProof = false;
    h.configureLinkProof({ link_proof: true });
    h.ping();
    h.cfg.linkProof = true;
    h.configureLinkProof({});
    h.ping();
    assert.equal(calls, 0);
    h.configureLinkProof({ link_proof: true });
    const series = h.linkProof;
    h.configureLinkProof({ link_proof: true });
    assert.equal(calls, 1);
    h.configureLinkProof({});
    assert.equal(series.stopped, true);
    assert.equal(h.linkProof, null);
});

test('offline queue: only completed UTC windows, ACK, retry, gaps and 24h bound', async () => {
    let minute = 0;
    const series = new LinkProof(async () => minute === 2 ? [undefined, 2] : [null, null], () => minute * 60000);
    for (; minute < 5; minute++) { await series.tick(); await series.tick(); }
    assert.deepEqual(series.batch(), []);
    await series.tick();
    const h = Object.create(Hub.prototype);
    h.linkProof = series;
    h.id = { id: 'test' };
    let frame;
    h.send = msg => { frame = msg; };
    h.ping();
    assert.deepEqual(frame.link_proof, [{ slot: 0, sent: 4, received: 0, rtt_ms: null,
        jitter_ms: null, dns_ok: 0, dns_ms: null }]);
    series.ack(999999);
    assert.deepEqual(series.batch(), frame.link_proof);
    series.ack(0);
    assert.deepEqual(series.batch(), []);
    for (minute = 15; minute < 1600; minute += 5) await series.tick();
    assert.equal(series.batch().length, 12);
    assert.equal(series.queue.length, 288);
    series.stop();
    minute += 5;
    await series.tick();
    assert.equal(series.queue.length, 288);
});
