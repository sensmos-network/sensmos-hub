'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ha = require('./ha');

const HOUR = 3600, COLLECT = 600;
const EXPIRES_AFTER = 2 * HOUR + COLLECT + 300; // zapas na ping po zamknięciu kolejnej godziny
const PREFIX = 'sensor.sensmos_street_';
const METRICS = {
    temp_out: { name: 'Temperature', cls: 'temperature', unit: '°C', min: -60, max: 65, step: 0.5 },
    rain_mm: { name: 'Hourly rain', cls: 'precipitation', unit: 'mm', min: 0, max: 500, step: 0.1 },
    pm25: { name: 'PM2.5', cls: 'pm25', unit: 'µg/m³', min: 0, max: 1000, step: 1 },
};
const ids = Object.keys(METRICS);
const keys = [...ids, 'frost'];
const hourOf = now => Math.floor(now / HOUR) * HOUR;
const valid = (id, v) => Number.isFinite(v) && v >= METRICS[id].min && v <= METRICS[id].max;
const entity = s => typeof s === 'string' && /^sensor\.[a-z0-9_]{1,120}$/.test(s) && !s.startsWith(PREFIX);
const sharing = selection => ids.some(id => selection[id]);
const empty = () => ({ temp_out: '', rain_mm: '', pm25: '', frost: '' });

function reading(id, sensor) {
    if (id === 'frost') id = 'temp_out';
    if (!sensor || !entity(sensor.entity_id) || sensor.device_class !== METRICS[id].cls || !Number.isFinite(sensor.value)) return null;
    // Opad to licznik narastający, ograniczenie zakresu dotyczy dopiero przyrostu.
    if (id === 'rain_mm') return sensor.unit === 'mm' && sensor.value >= 0 ? sensor.value : null;
    const value = ha.nativeValue(id, sensor, sensor.value)?.value;
    return valid(id, value) ? value : null;
}

function selection(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(k => !keys.includes(k) || (input[k] !== '' && !entity(input[k])))) return null;
    return { ...empty(), ...input };
}

// Próbki z istniejącego odpytywania HA, najwyżej jedna na minutę. Zmiana
// wyboru zeruje bufor. Ani próbki, ani wartości godzinowe nie trafiają na dysk.
class Samples {
    constructor(hour) {
        this.hour = hour;
        this.values = { temp_out: [], rain_mm: [], pm25: [] };
    }

    add(now, readings) {
        for (const id of ids) {
            const v = readings[id], list = this.values[id];
            if (v == null || Math.floor(list.at(-1)?.at / 60) === Math.floor(now / 60)) continue;
            list.push({ at: now, v });
        }
    }

    finish(now, rain) {
        const values = {};
        for (const id of ids) {
            const list = this.values[id];
            if (list.length < 3 || list.at(-1).at - list[0].at < 600) continue;
            let v;
            if (id === 'rain_mm') {
                // Pomiar blisko obu granic godziny. Reset licznika lub luka na
                // granicy oznacza brak pomiaru, nigdy sztuczne zero.
                if (rain == null || list[0].at - this.hour > 120 || now - this.hour - HOUR > 120 ||
                    rain < list.at(-1).v || list.some((x, i) => i && x.v < list[i - 1].v)) continue;
                v = rain - list[0].v;
            } else {
                const a = list.map(x => x.v).sort((a, b) => a - b);
                const mid = Math.floor(a.length / 2);
                v = a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
            }
            const step = METRICS[id].step;
            if (valid(id, v)) values[id] = Number((Math.round(v / step + 1e-9) * step).toFixed(1));
        }
        return Object.keys(values).length ? { hour: this.hour, values } : null;
    }
}

class StreetClimate {
    constructor({ dir, cfg, clock = Date.now, scope = () => [cfg.url] }) {
        this.cfg = cfg;
        this.clock = () => Math.floor(clock() / 1000);
        this.file = path.join(dir, 'street-climate.json');
        // Po zmianie właściciela lub instalacji HA nowy użytkownik musi sam
        // wybrać sensory. Nie kopiujemy identyfikatorów do pliku ustawień.
        this.scope = () => createHash('sha256').update(JSON.stringify(scope())).digest('hex');
        this.choice = empty();
        try {
            const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (saved.scope === this.scope()) this.choice = selection(saved.choice) || empty();
        } catch {}
        this.ready = false;
        this.writes = Promise.resolve();
        this.values = {};
    }

    connect(ready) { this.ready = ready; }

    status(sensors) {
        const options = {};
        for (const id of ids) options[id] = sensors.filter(s => reading(id, s) != null)
            .map(s => ({ id: s.entity_id, name: s.name }));
        return { options, choice: this.choice, values: this.values, hour: this.published ?? null,
            accepted: this.accepted ?? null, write_error: !!this.writeError };
    }

    save(input, sensors) {
        const choice = selection(input);
        if (!choice || (!this.ready && ids.some(id => choice[id] && !this.choice[id]))) return false;
        if (keys.some(k => choice[k] && choice[k] !== this.choice[k] &&
            !sensors.some(s => s.entity_id === choice[k] && reading(k, s) != null))) return false;
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ scope: this.scope(), choice }) + '\n', { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        if (this.choice.frost !== choice.frost) this.cold = null;
        if (ids.some(id => choice[id] !== this.choice[id])) {
            this.samples = this.pending = this.sent = this.accepted = this.published = null;
            this.values = {};
            this.publish();
        }
        this.choice = choice;
        return true;
    }

    poll(sensors) {
        const now = this.clock(), hour = hourOf(now);
        const get = key => reading(key, sensors?.find(s => s.entity_id === this.choice[key]));
        if (this.choice.frost) this.frost(now, get('frost'));
        if (!sharing(this.choice)) {
            // Jeżeli HA był niedostępny w chwili wycofania zgody, ponów
            // wygaszenie stanów po odzyskaniu połączenia.
            if (sensors && this.writeError) this.publish();
            return;
        }
        if (this.published != null && now >= this.published + EXPIRES_AFTER) {
            this.values = {};
            this.published = null;
            this.publish();
        } else if (sensors && this.writeError) this.publish();
        if (!this.ready) return;
        const readings = Object.fromEntries(ids.map(id => [id, get(id)]));
        if (this.samples?.hour !== hour) {
            this.pending = this.samples?.hour === hour - HOUR ? this.samples.finish(now, readings.rain_mm) : null;
            this.samples = new Samples(hour);
            this.accepted = this.sent = null;
        }
        this.samples.add(now, readings);
        if (sensors && (!this.refreshAt || now >= this.refreshAt)) this.publish();
    }

    // Dane tylko jako opcjonalny fragment zaszyfrowanego ping. Ponowienie
    // do potwierdzenia, po HH:10 już wyłącznie żądanie wspólnej mediany.
    packet() {
        if (!this.ready || !sharing(this.choice)) return;
        const now = this.clock(), hour = hourOf(now) - HOUR;
        if (now % HOUR < COLLECT) {
            if (this.pending?.hour === hour && this.accepted == null) {
                this.sent = hour;
                return this.pending;
            }
        } else {
            this.pending = null;
            if (this.sent === hour && this.accepted !== false && this.published !== hour) return { hour };
        }
    }

    receive(msg) {
        const now = this.clock();
        if (!this.ready || !sharing(this.choice) || msg.hour !== this.sent || msg.hour !== hourOf(now) - HOUR) return;
        if (typeof msg.accepted === 'boolean') {
            this.accepted = msg.accepted;
            this.pending = null;
            return;
        }
        if (now % HOUR < COLLECT || !msg.values || this.published === msg.hour || this.accepted === false) return;
        this.values = {};
        for (const id of ids) {
            const item = msg.values[id];
            if (!item || !valid(id, item.value) || !Number.isSafeInteger(item.sources) || item.sources < 3 ||
                ![1, 2, 3].includes(item.source_level)) continue;
            this.values[id] = { value: item.value, sources: item.sources, source_level: item.source_level };
        }
        this.published = msg.hour;
        this.publish();
    }

    // Ponawiaj po restarcie HA i nadpisuj nieaktualne stany przez unavailable.
    // Kolejka chroni przed powrotem starego wyniku po zmianie wyboru.
    publish() {
        this.refreshAt = this.clock() + 300;
        const values = this.values, hour = this.published;
        this.writes = this.writes.then(async () => {
            const jobs = ids.map(id => {
                const m = METRICS[id], item = values[id];
                return ha.post(this.cfg, '/api/states/' + PREFIX + id, {
                    state: item?.value ?? 'unavailable',
                    attributes: { friendly_name: 'Sensmos · Nearby · ' + m.name, device_class: m.cls,
                        unit_of_measurement: m.unit, ...(item ? { sources: item.sources, source_level: item.source_level,
                            hour: new Date(hour * 1000).toISOString() } : {}) },
                });
            });
            this.writeError = (await Promise.allSettled(jobs)).some(result => result.status === 'rejected');
            if (this.writeError) this.refreshAt = 0;
        });
    }

    frost(now, temp) {
        if (temp == null || temp >= 1) { this.cold = null; return; }
        if (!this.cold || now - this.cold.last > 150) this.cold = { start: now };
        const cold = this.cold;
        cold.last = now;
        if (cold.alerted || now - cold.start < 900) return;
        cold.alerted = true;
        const nearby = this.values.temp_out?.value;
        const also = nearby < 1 && now < this.published + EXPIRES_AFTER;
        this.notification = ha.notify(this.cfg, { notification_id: 'sensmos_street_frost',
            title: 'Sensmos · Frost risk',
            message: `Your thermometer has been below 1 °C for 15 minutes. Now ${temp.toFixed(1)} °C.` +
                (also ? ` The nearby hourly median was also below 1 °C (${nearby} °C).` : ''),
        }).catch(() => { cold.alerted = false; });
    }
}

module.exports = { StreetClimate };
