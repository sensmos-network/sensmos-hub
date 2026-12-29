'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ha = require('../src/ha');
const lan = require('../src/lan');
const { Hub } = require('../src/hub');
const { StreetClimate } = require('../src/street_climate');

const hour = Date.UTC(2026, 11, 28, 12) / 1000;
const temperature = (value = 1.33) => ({ entity_id: 'sensor.garden', device_class: 'temperature', unit: '°C', value, name: 'Garden' });
const rain = value => ({ entity_id: 'sensor.rain', device_class: 'precipitation', unit: 'mm', value, name: 'Rain' });
const dust = value => ({ entity_id: 'sensor.particles', device_class: 'pm25', unit: 'μg/m³', value, name: 'Air' });
const reported = { ...temperature(), entity_id: 'sensor.sensmos_street_temp_out' };
const privateSensor = { ...temperature(30), entity_id: 'sensor.inside' };
const list = [temperature(), rain(800), dust(5), privateSensor, reported];
const choice = { temp_out: 'sensor.garden', rain_mm: 'sensor.rain', pm25: 'sensor.particles' };
const cfg = { url: 'http://fake-ha', token: 'test-token' };
const headers = { Authorization: 'Bearer 123456', 'Content-Type': 'application/json' };

function setup(t, ready = true) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'street-'));
    const requests = [];
    let now = hour;
    const c = new StreetClimate({ dir, cfg, clock: () => now * 1000 });
    c.connect(ready);
    const real = global.fetch;
    t.mock.method(global, 'fetch', async (url, opts) => {
        if (!url.startsWith(cfg.url)) return real(url, opts);
        assert.equal(opts.headers.Authorization, 'Bearer test-token');
        requests.push({ path: url.slice(cfg.url.length), ...JSON.parse(opts.body) });
        return { ok: true };
    });
    t.after(async () => { await c.writes; await c.notification; });
    return { dir, c, requests, at: seconds => { now = hour + seconds; } };
}

test('przy wyłączonej funkcji brak strony, ustawień i odczytu HA, bez uzgodnienia brak udostępniania', async t => {
    const { c, requests } = setup(t, false);
    const server = lan.start({ port: 0, pin: '123456', sensors: () => assert.fail(), log() {} });
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const [pathname, method] of [['', 'GET'], ['/settings', 'GET'], ['/settings', 'POST']])
        assert.equal((await fetch(base + '/street-climate' + pathname, { method, headers })).status, 404);
    assert.equal(c.save(choice, list), false);
    c.connect(true);
    c.poll(list);
    assert.equal(c.packet(), undefined);
    const out = [];
    Hub.prototype.ping.call({ id: { id: 'hub' }, send: x => out.push(x) });
    assert.equal(Object.hasOwn(out[0], 'street_climate'), false);
    await c.writes;
    assert.equal(requests.length, 0);
});

test('LAN: dostęp z PIN-em, niezależna zgoda, zapis, wyłącznie pasujące sensory, wycofanie', async t => {
    const { c, dir, at } = setup(t);
    const server = lan.start({ port: 0, pin: '123456', climate: c, sensors: () => ({ sensors: list }), log() {} });
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port + '/street-climate';
    const get = () => fetch(url + '/settings', { headers }).then(r => r.json());
    const post = data => fetch(url + '/settings', { method: 'POST', headers, body: JSON.stringify(data) });
    assert.match(await (await fetch(url)).text(), /Local frost alert/);
    for (const method of ['GET', 'POST']) assert.equal((await fetch(url + '/settings', { method })).status, 403);
    const initial = await get();
    assert.deepEqual(initial.options.temp_out.map(x => x.id), ['sensor.garden', 'sensor.inside']);
    assert.ok(Object.values(initial.choice).every(x => x === ''));
    for (const input of [{ temp_out: 'sensor.rain' }, { frost: reported.entity_id }, { bogus: 'sensor.garden' },
        { pm25: 'sensor.unknown' }, { temp_out: '../private' }, [], null])
        assert.equal((await post(input)).status, 400);
    assert.equal((await post(choice)).status, 200);
    assert.deepEqual(new StreetClimate({ dir, cfg }).choice, { ...choice, frost: '' });
    const newOwner = new StreetClimate({ dir, cfg, scope: () => ['other owner'] });
    assert.ok(Object.values(newOwner.choice).every(x => !x), 'nowy właściciel nie dziedziczy zgody');
    assert.deepEqual(new ha.Shared(dir).list(), []);
    for (const seconds of [0, 300, 600, 3600]) { at(seconds); c.poll(list); }
    assert.ok(c.packet()?.values);
    c.connect(false);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url + '/settings')).status, 403);
    assert.equal((await get()).choice.temp_out, choice.temp_out);
    assert.equal((await post({ frost: choice.temp_out })).status, 200);
    assert.equal(new StreetClimate({ dir, cfg }).choice.frost, choice.temp_out);
    assert.equal((await post(choice)).status, 400);
    c.connect(true);
    assert.equal(c.packet(), undefined);
    assert.equal((await post({})).status, 200);
    assert.ok(Object.values((await get()).choice).every(x => !x));
    assert.deepEqual(fs.readdirSync(dir), ['street-climate.json']);
});

test('mediany godzinowe, jednostki, przyrost deszczu, ponowienie i ACK, bez nazw oraz próbek w ping', async t => {
    const { c, at } = setup(t);
    assert.ok(c.save(choice, list));
    for (const [i, temp] of [2.78, 4.12, 60, 2.92].entries()) {
        at(i * 900);
        c.poll([temperature(temp), rain(800 + i * 0.1), dust(i * 2.4), privateSensor]);
        assert.equal(c.packet(), undefined);
    }
    at(3600);
    c.poll([temperature(-4), rain(800.53), dust(38)]);
    const expected = { hour, values: { temp_out: 3.5, rain_mm: 0.5, pm25: 4 } };
    const out = [];
    Hub.prototype.ping.call({ id: { id: 'hub' }, climate: c, send: x => out.push(x) });
    assert.deepEqual(out[0].street_climate, expected);
    c.connect(false);
    assert.equal(c.packet(), undefined);
    c.connect(true);
    assert.deepEqual(c.packet(), expected);
    c.receive({ hour, accepted: true });
    assert.equal(c.packet(), undefined);
    at(4200);
    assert.deepEqual(c.packet(), { hour });
    c.receive({ hour, values: {} });
    assert.equal(c.packet(), undefined);
});

test('brak starych próbek po zmianie zgody, niepełna godzina i reset licznika nie dają zera', async t => {
    const { c, at } = setup(t);
    c.save(choice, list);
    c.poll(list);
    at(600); c.poll(list);
    at(1800); c.poll([temperature(), rain(1), dust(0)]);
    at(3600); c.poll(list);
    assert.deepEqual(c.packet().values, { temp_out: 1.5, pm25: 5 });
    c.save({ rain_mm: choice.rain_mm }, list);
    assert.equal(c.packet(), undefined);
    at(3900); c.poll(list);
    at(4300); c.poll(list);
    at(5000); c.poll(list);
    at(7200); c.poll(list);
    assert.equal(c.packet(), undefined);
    c.save({}, list);
    at(7400); c.poll(list);
    assert.equal(c.packet(), undefined);
});

test('HA REST: tylko dozwolone atrybuty, próg i Z10, brak danych oraz wygaśnięcie po utracie łączności', async t => {
    const { c, at, requests } = setup(t);
    c.save(choice, list);
    for (const seconds of [0, 300, 600, 3600]) { at(seconds); c.poll(list); }
    c.packet();
    at(4200);
    const values = {
        temp_out: { value: 0, sources: 3, source_level: 3, lat: 50, foo: 'private' },
        pm25: { value: 10, sources: 2, source_level: 3 },
        rain_mm: { value: 0, sources: 5, source_level: 0 },
    };
    c.receive({ hour: hour - 3600, values });
    assert.deepEqual(c.status(list).values, {});
    c.receive({ hour, values });
    await c.writes;
    const [ts, rs, ps] = requests.slice(-3);
    assert.deepEqual(ts, { path: '/api/states/sensor.sensmos_street_temp_out', state: 0, attributes: {
        friendly_name: 'Sensmos · Nearby · Temperature', device_class: 'temperature', unit_of_measurement: '°C',
        sources: 3, source_level: 3, hour: '2026-12-28T12:00:00.000Z',
    } });
    assert.equal(rs.state, 'unavailable');
    assert.equal(ps.state, 'unavailable');
    assert.ok(!JSON.stringify(requests).includes('private'));
    c.connect(false);
    at(7800); c.poll(list);
    at(8099); c.poll(list);
    assert.equal(c.status(list).values.temp_out.value, 0);
    const fail = t.mock.method(ha, 'post', async () => { throw Error('HA offline'); });
    at(8100); c.poll(list);
    await c.writes;
    assert.equal(c.status(list).hour, null);
    assert.ok(c.status(list).write_error);
    fail.mock.restore();
    requests.length = 0;
    at(8160); c.poll(list);
    await c.writes;
    assert.equal(requests.length, 3);
    assert.equal(c.status(list).write_error, false);
    assert.ok(requests.slice(-3).every(x => x.state === 'unavailable' && !('sources' in x.attributes)));
});

test('wycofanie w trakcie awarii HA ponawia wygaszenie stanów po powrocie i zatrzymuje ruch', async t => {
    const { c, at, requests } = setup(t);
    c.save(choice, list);
    await c.writes;
    const fail = t.mock.method(ha, 'post', async () => { throw Error('HA offline'); });
    c.save({}, list);
    await c.writes;
    assert.ok(c.status(list).write_error);
    fail.mock.restore();
    requests.length = 0;
    at(60); c.poll(list);
    await c.writes;
    assert.equal(requests.length, 3);
    assert.ok(requests.every(x => x.state === 'unavailable'));
    at(3600); c.poll(list);
    await c.writes;
    assert.equal(requests.length, 3);
    assert.equal(c.packet(), undefined);
});

test('przymrozek działa bez połączenia, bez udostępniania, raz na spadek, z przerwaniem po błędzie HA', async t => {
    const { c, at, requests } = setup(t);
    c.save({ frost: 'sensor.garden' }, list);
    c.connect(false);
    const cold = [{ ...temperature(32), unit: '°F' }];
    for (let i = 0; i <= 20; i++) {
        at(60 * i); c.poll(i === 10 ? null : cold);
        assert.equal(c.packet(), undefined);
    }
    assert.equal(requests.length, 0);
    for (let i = 21; i <= 30; i++) { at(60 * i); c.poll(cold); }
    await c.notification;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/api/services/persistent_notification/create');
    assert.match(requests[0].message, /0.0 °C/);
    assert.doesNotMatch(requests[0].message, /nearby/);
    c.poll([temperature(1)]);
    for (let i = 31; i <= 46; i++) { at(60 * i); c.poll(cold); }
    await c.notification;
    assert.equal(requests.length, 2);
});

test('przymrozek uzupełnia tylko świeża mediana z okolicy, nigdy sama nie wywołuje alertu', async t => {
    const { c, at, requests } = setup(t);
    c.save({ temp_out: choice.temp_out, frost: choice.temp_out }, list);
    for (const seconds of [0, 300, 600, 3600]) { at(seconds); c.poll(list); }
    c.packet();
    at(4200);
    c.receive({ hour, values: { temp_out: { value: -1, sources: 3, source_level: 3 } } });
    c.poll(list);
    await c.writes;
    assert.ok(requests.every(x => x.path.startsWith('/api/states/')));
    for (let i = 0; i <= 15; i++) { at(6960 + 60 * i); c.poll([temperature(0.9)]); }
    await c.notification;
    assert.match(requests.find(x => x.message).message, /nearby/);
});
