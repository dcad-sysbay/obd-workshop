// Run with: node tests/parsers.test.js
// Loads the pure parts of the app (core/parsers.js, core/profiles.js and every profile) in a sandbox
// and checks them against real replies recorded from the cars. No browser or adapter needed.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');
const ctx = vm.createContext({ console });
const load = f => vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
load('core/parsers.js');
load('core/safety.js');
load('core/profiles.js');
load('core/shifts.js');
for (const f of fs.readdirSync(path.join(root, 'profiles')).sort()) load('profiles/' + f);
const core = vm.runInContext(`({ setEcu: e => { currentEcu = e; }, frames, demux, payload, bitmap, parseDtcs,
  decodeReadiness, decodePid, parseMode06, positives, encodeFrames, vinOf, redactVinRaw, PROFILES, detectProfile,
  isAllowedRequest, resolveDashboard, tileState, STD_TILES, DASH_LIMITS, supportedPids, visibleTiles, makeReadings, MID_NAMES,
  analyseShifts, summariseShifts, judgeShift, shiftReference, samplesFromTripCsv, kmhPer1000, gearBinOf, steadyGearSample, learnGearRatios, gearFromRatios })`, ctx);
const honda = core.PROFILES.find(p => p.id === 'honda-crv-2015-diesel').parsers;
const P = { ...core, ...honda };
P.setEcu('10');
// Values come from another VM realm, so compare by value rather than by prototype.
const same = (a, b) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b));

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('demux splits engine and gearbox replies', () => {
  const d = P.demux('18DAF110064100983B8011\r18DAF11E06410098180003\r>');
  assert.strictEqual(d['10'], '4100983B8011');
  assert.strictEqual(d['1E'], '410098180003');
});

t('supported-PID bitmaps decode per ECU', () => {
  const raw = '18DAF110064100983B8011\r18DAF11E06410098180003\r>';
  P.setEcu('10');
  const e = P.bitmap(P.payload(raw, '4100'), 0);
  same(e.ids.map(x => x.toString(16)), ['1','4','5','b','c','d','f','10','11','1c']);
  assert.ok(e.more);
  P.setEcu('1E');
  const g = P.bitmap(P.payload(raw, '4100'), 0);
  same(g.ids.map(x => x.toString(16)), ['1','4','5','c','d','1f']);
  P.setEcu('10');
});

t('multi-frame VIN reassembles', () => {
  const raw = P.encodeFrames('10', '490201' + Buffer.from('SHSRE60000AB12345').toString('hex').toUpperCase()).join('\r') + '\r>';
  const h = P.payload(raw, '4902');
  const vin = Buffer.from(h.slice(2), 'hex').toString();
  assert.match(vin, /^[A-HJ-NPR-Z0-9]{17}$/);
});

t('DTC parsing: none, NO DATA, and codes', () => {
  same(P.parseDtcs('18DAF110024300\r18DAF11E024300\r>', '43'), []);
  assert.strictEqual(P.parseDtcs('NO DATA\r>', '4A'), null);
  same(P.parseDtcs('18DAF11006430204012433\r>', '43'), ['P0401', 'P2433']);
});

t('readiness decodes diesel monitors (engine raw 000EEA00)', () => {
  const r = P.decodeReadiness('000EEA00');
  assert.strictEqual(r.mil, false);
  assert.strictEqual(r.ignition, 'compression');
  assert.ok(r.monitors.filter(m => m.supported).every(m => m.complete));
});

t('mode 06 DPF test passes with real reply', () => {
  const raw = '18DAF110101346B2E1050262\r18DAF110210000199BB2E205\r18DAF11022107D0000FFFF55\r>';
  const tests = P.parseMode06(P.payload(raw, '') ?? P.demux(raw)['10']);
  assert.strictEqual(tests.length, 2);
  assert.ok(tests.every(x => x.pass));
});

t('gearbox 3083 decodes speeds, ATF and voltage', () => {
  const a = P.parseGb3083('FFFF8003002A002A002A04B504B7518E8D0084F040001C00000000000000000000000000');
  same(a, { speed: 42, turbine: 1205, output: 1207, atf: 41, volts: 14.2 });
});

t('gearbox 3087 serial', () => {
  const g = P.parseGb3087('FFFFFFFC' + Buffer.from('TESTSERIAL000001').toString('hex').toUpperCase() + '05050000000000000005012209440000');
  assert.match(g.serial, /^[ -~]{16}$/);
});

t('gear from ZF 9HP ratios', () => {
  assert.strictEqual(P.gearOf({ turbine: 2529, output: 1825 }).gear, 4);
  assert.strictEqual(P.gearOf({ turbine: 1205, output: 1207 }).gear, 5);
  assert.strictEqual(P.gearOf({ turbine: 1205, output: 600 }).state, 'shifting');
  assert.strictEqual(P.gearOf({ turbine: 700, output: 0 }).label, 'P/N');
});

t('ATF level-check phases', () => {
  const ph = [[20, false], [33, false], [38, true], [41, true], [47, true], [null, false]].map(([x, b]) => P.svcPhaseOf(x, b));
  same(ph, ['warm', 'blip', 'heat', 'window', 'hot', 'nodata']);
});

t('dashboard shift detector finds a 1→2; revving in 1st is not flare', () => {
  const d = P.makeShiftDetector(); const out = [];
  [[700, 0], [1400, 298], [1600, 340], [1700, 420], [1250, 440], [1300, 458]].forEach(([tu, o], i) => {
    const r = d({ ms: i * 120, turbine: tu, output: o, atf: 15, speed: 10 }); if (r) out.push(r);
  });
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].from, 1); assert.strictEqual(out[0].to, 2); assert.strictEqual(out[0].flare, 0);
  assert.strictEqual(out[0].turbAtStart, 1600);
});
t('1st gear reading 4.57–4.60 is still 1st: the shift is not started early (26 Dec 2026, logged as 1.97 s)', () => {
  // [ms, turbine, output] around the 1→2 at 21 °C gearbox oil.
  const smp = [[0, 1187, 251], [212, 1239, 262], [347, 1211, 257], [724, 1165, 255], [845, 1149, 250], [1048, 1122, 249], [1246, 1071, 258],
    [1427, 1024, 272], [1552, 920, 267], [1809, 883, 280], [1948, 878, 302], [2316, 879, 309], [2463, 923, 323]].map(([ms, turbine, output]) => ({ ms, turbine, output, atf: 21, speed: 9 }));
  assert.strictEqual(P.gearOf(smp[3]).gear, 1); assert.strictEqual(P.gearOf(smp[4]).gear, 1);
  assert.strictEqual(P.gearOf(smp[6]).state, 'shifting');
  const d = P.makeShiftDetector(), out = smp.map(d).filter(Boolean);
  assert.strictEqual(out.length, 1); assert.strictEqual(out[0].dur, 1.103); assert.strictEqual(out[0].flare, 0);
  same(out[0].dur, P.analyseShifts(smp, P.ZF9).shifts[0].dur);
});
t('dashboard readings: one miss keeps a value, silence drops them, unsupported PIDs do not count', () => {
  const r = P.makeReadings();
  r.put('0C', [1, 2]); r.put('05', [60]);
  for (let i = 0; i < 5; i++) r.put('0F', null);                      // never answered: unsupported
  same(Object.keys(r.pid).sort(), ['05', '0C']);
  r.put('05', null); same(r.pid['05'], [60]); r.put('0C', [1, 3]); r.put('05', null); assert.ok(!('05' in r.pid)); assert.ok('0C' in r.pid);
  r.put('05', [61]); r.put('04', [9]);
  r.put('0C', null); r.put('05', null); assert.ok('04' in r.pid); r.put('04', null);
  same(Object.keys(r.pid), [], 'three lost in a row: the engine is off');
  r.put('0C', [1, 4]); same(r.pid, { '0C': [1, 4] });
});

/* ---------- Low-gear shift analysis (core/shifts.js) ---------- */
// One simulated pull-away: 1st, then a 1→2 shift of a known length, then 2nd, sampled every `step` ms from `phase`.
function pullAway({ t0 = 0, len = 0.8, step = 130, phase = 0, atf = 15, flare = 0, pedal = 12 }){
  const out = [], T = 2.5;                               // the shift starts 2.5 s after pulling away
  for (let ms = phase; ms < 6000; ms += step){
    const x = ms / 1000, output = 60 + 110 * x, p = Math.max(0, Math.min(1, (x - T) / len));
    const ratio = 4.70 + (2.84 - 4.70) * p, bump = p > 0 && p < 0.35 ? flare : 0;
    out.push({ ms: t0 + ms, output: Math.round(output), turbine: Math.round(output * (bump ? 4.70 : ratio) + bump), speed: 10, atf, volts: 14, pedal });
  }
  return out;
}
const drive = list => list.flatMap((o, i) => [...pullAway({ ...o, t0: i * 10000 }), { ms: i * 10000 + 6100, turbine: 700, output: 0, atf: o.atf }]);

t('shift timing: the true length always lies between min and dur, whatever the sampling phase', () => {
  for (const len of [0.5, 0.9, 1.6]) for (let phase = 0; phase < 130; phase += 13){
    const { shifts } = P.analyseShifts(pullAway({ len, phase }), P.ZF9);
    assert.strictEqual(shifts.length, 1);
    const x = shifts[0];
    // A ratio within 3 % still counts as the gear, so the ends of the slide are not visible: allow for that part.
    const seen = len * (1 - (0.03 * 4.70 + 0.03 * 2.84) / (4.70 - 2.84));
    assert.ok(x.from === 1 && x.to === 2 && x.quality === 'good');
    assert.ok(x.min <= len && x.dur >= seen, `len ${len}: ${x.min}–${x.dur}`);
    assert.ok(Math.abs(x.slide - 0.8 * len) < 0.05, `slide ${x.slide} for ${len}`);
  }
});

t('shift tracker: flare is slip above the old gear, not normal acceleration', () => {
  same(P.analyseShifts(pullAway({}), P.ZF9).shifts[0].flare, 0);
  const x = P.analyseShifts(pullAway({ flare: 300 }), P.ZF9).shifts[0];
  assert.ok(x.flare > 280 && x.flare < 320, String(x.flare));
});

t('shift tracker: sweeping past a gear, a stop, lost replies and a gear that comes back are not shifts', () => {
  const s = (i, turbine, output) => ({ ms: i * 130, turbine, output, atf: 40 });
  // 4th to 1st, one sample close to 2nd on the way: one 4→1 shift, no 4→2.
  const down = P.analyseShifts([[552, 400], [545, 395], [700, 350], [852, 300], [1050, 260], [1175, 250], [1128, 240]].map(([a, b], i) => s(i, a, b)), P.ZF9).shifts;
  same(down.map(x => [x.from, x.to]), [[4, 1]]);
  assert.strictEqual(P.analyseShifts([[1410, 300], [1410, 300], [700, 0], [852, 300], [852, 300]].map(([a, b], i) => s(i, a, b)), P.ZF9).shifts.length, 0);
  const gap = [s(0, 1410, 300), s(1, 1410, 300), s(20, 852, 300), s(21, 852, 300)];
  assert.strictEqual(P.analyseShifts(gap, P.ZF9).shifts.length, 0, 'a gear change across a 2.5 s gap is not timed');
  const slip = P.analyseShifts([[852, 300], [852, 300], [1000, 300], [1010, 300], [852, 300]].map(([a, b], i) => s(i, a, b)), P.ZF9);
  assert.strictEqual(slip.shifts.length, 0); assert.strictEqual(slip.slips.length, 1); assert.strictEqual(slip.slips[0].gear, 2);
});

const verdict = (list, history = []) => { const sum = P.summariseShifts(P.analyseShifts(drive(list), P.ZF9).shifts, history, P.WARM_SHIFTS); return { sum, text: P.judgeShift(sum, 1, 2).map(l => `${l.level}: ${l.text}`).join('\n') }; };
t('verdict: slow when cold, and it says so against the same drive warm', () => {
  const cold = Array(4).fill({ len: 1.7, atf: 12 }), warm = Array(4).fill({ len: 0.8, atf: 55 });
  const v = verdict([...cold, ...warm]).text;
  assert.match(v, /warn: 1→2 is slower when cold: typically 1\.\d\d s cold \(4 shifts\) against 0\.\d\d s warm on this drive/);
  assert.match(v, /4 of 8 1→2 shifts took longer than 1\.40 s/); assert.match(v, /No sign of slip/);
  assert.doesNotMatch(v, /pedal was/);
  assert.match(verdict([...cold.map(x => ({ ...x, pedal: 5 })), ...warm.map(x => ({ ...x, pedal: 25 }))]).text, /pedal was lighter in the cold shifts/);
});
t('verdict: normal, too few, warm only, and slip', () => {
  assert.match(verdict([...Array(4).fill({ len: 0.8, atf: 12 }), ...Array(4).fill({ len: 0.8, atf: 55 })]).text, /ok: 1→2 is not clearly slower when cold/);
  assert.match(verdict(Array(2).fill({ atf: 12 })).text, /Only 2 usable cold 1→2 shifts/);
  assert.match(verdict(Array(4).fill({ atf: 50 })).text, /cold question is still open/);
  assert.match(verdict(Array(4).fill({ atf: 12, flare: 300 })).text, /bad: Revs typically rise [23]\d\d rpm/);
  assert.match(P.judgeShift([], 1, 2)[0].text, /No 1→2 shift/);
});
t('normal shift times come from this car\'s own warm history once there are eight', () => {
  const own = n => Array.from({ length: n }, () => ({ from: 1, to: 2, dur: 0.7, atf: 60, quality: 'good' }));
  same(P.shiftReference(1, 2, own(7), P.WARM_SHIFTS).source, 'known');
  const r = P.shiftReference(1, 2, [...own(8), { from: 1, to: 2, dur: 3, atf: 10, quality: 'good' }], P.WARM_SHIFTS);
  same([r.source, r.typical, r.n], ['own', 0.7, 8]);
  same(P.shiftReference(4, 3, [], P.WARM_SHIFTS), null);
});
t('shift test stages follow oil temperature and shift counts', () => {
  const id = (startAtf, atf, cold, warm) => P.shiftTestStage({ startAtf, atf, cold, warm }).id;
  same([id(null, null, 0, 0), id(8, 8, 0, 0), id(8, 20, 5, 0), id(8, 30, 2, 0), id(8, 45, 5, 2), id(8, 50, 5, 5), id(45, 50, 0, 5)],
    ['nodata', 'cold', 'coldDone', 'warming', 'warm', 'done', 'done']);
});
t('saved files: a trip CSV with shaft speeds is analysed, one without is refused', () => {
  const rows = drive([{ len: 0.8, atf: 15 }]).map(s => [new Date(1e12 + s.ms).toISOString(), s.speed ?? '', s.atf, s.turbine, s.output].join(','));
  const run = P.stParseFile(['t,speed,atf,turbine,output', ...rows].join('\n'));
  same(run.shifts.map(x => [x.from, x.to, x.atf]), [[1, 2, 15]]);
  assert.strictEqual(P.stParseFile('t,speed,gear\n2026-01-01T00:00:00Z,1,1'), null);
  assert.strictEqual(P.stParseFile('{"format":"other"}'), null);
});

t('frame encoder round-trips through demux (29-bit and 11-bit)', () => {
  const long = '6230830102030405060708090A0B0C0D0E0F10111213';
  assert.strictEqual(P.demux(P.encodeFrames('1E', long).join('\r'))['1E'], long);
  assert.strictEqual(P.demux(P.encodeFrames('7E8', '410C0BB8').join('\r'))['7E8'], '410C0BB8');
});

t('VIN read and masked for saved sessions', () => {
  const vin = 'SHSRE60000AB12345';
  const raw = P.encodeFrames('10', '490201' + Buffer.from(vin).toString('hex').toUpperCase()).join('\r') + '\r>';
  assert.strictEqual(P.vinOf(raw), vin);
  assert.strictEqual(P.vinOf(P.redactVinRaw(raw)), 'SHSRE600000000000');
});

t('profile detection: CR-V by VIN, otherwise generic', () => {
  assert.strictEqual(P.detectProfile({ vin: 'SHSRE60000AB12345' }).id, 'honda-crv-2015-diesel');
  assert.strictEqual(P.detectProfile({ vin: 'WMWXR31000T000000' }).id, 'generic');
  assert.strictEqual(P.detectProfile({ vin: null }).id, 'generic');
});

/* ---------- MINI F55 (B38 petrol, manual) — synthetic VINs only ---------- */
const MINI = 'mini-f55-2021-b38-petrol';
const mini = () => P.PROFILES.find(p => p.id === MINI);
t('profile detection: MINI F55 by make + model code, also from a masked (saved-session) VIN', () => {
  assert.strictEqual(P.detectProfile({ vin: 'WMW32DK0000000000' }).id, MINI);
  assert.strictEqual(P.detectProfile({ vin: 'WMW32D00000000000' }).id, MINI, 'saved sessions keep only 6 characters');
  assert.strictEqual(P.detectProfile({ vin: 'WMWXR31000T000000' }).id, 'generic', 'other MINI models stay generic');
  assert.strictEqual(P.detectProfile({ vin: 'WBA32DK0000000000' }).id, 'generic', 'BMW make code is not a MINI');
  const vin = 'WMW32DK0000000000';
  const raw = P.encodeFrames('7E8', '490201' + Buffer.from(vin).toString('hex').toUpperCase()).join('\r') + '\r>';
  assert.strictEqual(P.vinOf(raw), vin, '11-bit 7E8 replies are read');
  assert.strictEqual(P.detectProfile({ vin: P.vinOf(P.redactVinRaw(raw)) }).id, MINI);
});

t('MINI profile sends nothing of its own and has a petrol dashboard', () => {
  const src = fs.readFileSync(path.join(root, 'profiles', MINI + '.js'), 'utf8');
  assert.doesNotMatch(src, /\bcommand\(/, 'no command() calls in the MINI profile');
  assert.doesNotMatch(src, /WMW32DK0|WMW32D[A-Z0-9]{11}/, 'no VIN in the profile');
  const p = mini(), D = P.resolveDashboard(p);
  same(D.csvColumns, ['t','speed','gear','rpm','coolant','intake','volts','load','stft','ltft','throttle','cat_temp']);
  assert.strictEqual(D.rpmMax, 6500);
  assert.strictEqual(D.shiftDetector, null); assert.strictEqual(D.sample, null);
  assert.strictEqual(D.hideUnsupported, true); assert.strictEqual(typeof D.gear, 'function');
  assert.ok(!D.tiles.some(t => ['tAtf', 'tBoost', 'tRail'].includes(t.id)), 'no gearbox oil, boost or rail tiles');
  same(p.buttons, []);
  assert.strictEqual(p.ecuNames['7E8'], 'Engine (DME)');
  assert.match(p.sweepPresets, /22:F180:F19F/);
  assert.strictEqual((p.sweepPresets.match(/<option/g) || []).length, 1, 'identification range only');
  // Gear table starts empty, so the dashboard shows no gear until it is learned.
  same(p.parsers.GEAR_RATIOS, []);
  assert.strictEqual(D.gear({ rpm: 2000, speed: 60 }), null);
});

t('petrol PIDs decode', () => {
  const v = (n, h) => P.decodePid(n, h).value;
  assert.strictEqual(v(0x06, '80'), 0); assert.strictEqual(v(0x06, '9A'), 20.3); assert.strictEqual(v(0x07, '70'), -12.5);
  assert.strictEqual(v(0x0E, '90'), 8); assert.strictEqual(v(0x14, 'B4FF'), 0.9); assert.strictEqual(v(0x15, '14FF'), 0.1);
  assert.strictEqual(v(0x24, '80000000'), 1); assert.strictEqual(v(0x34, '7AE18000'), 0.96);
  assert.strictEqual(v(0x3C, '2134'), 810); assert.strictEqual(v(0x44, '8000'), 1);
  assert.strictEqual(P.decodePid(0x3C, '2134').unit, '°C');
});

t('monitor test names cover petrol monitors and keep the CR-V names', () => {
  const N = P.MID_NAMES;
  same(['01','02','31','41','42','85','90','B2'].map(m => N[m]), ['Exhaust gas sensor B1S1','Exhaust gas sensor B1S2','EGR B1',
    'Sensor heater B1S1','Sensor heater B1S2','Boost pressure B1','NOx adsorber B1','PM filter (DPF) B1']);
  same(['03','05','10','21','39','3D','4C','A1','A2','A4'].map(m => N[m]), ['Exhaust gas sensor B1S3','Exhaust gas sensor B2S1',
    'Exhaust gas sensor B4S4','Catalyst B1','EVAP (cap off / 0.150")','EVAP purge flow','Sensor heater B3S4','Misfire (general)',
    'Misfire cylinder 1','Misfire cylinder 3']);
  // A petrol catalyst result: MID 21, TID 80, unsigned ratio — value inside its limits passes.
  const [r] = P.parseMode06('4621800A' + '0050' + '0000' + '0100');
  assert.strictEqual(N[r.mid], 'Catalyst B1'); assert.strictEqual(r.pass, true);
});

t('petrol tiles: fuel trims, throttle and catalyst, with warnings', () => {
  const D = P.resolveDashboard(mini());
  const tileOf = id => D.tiles.find(t => t.id === id);
  const st = (id, pid) => P.tileState(tileOf(id), { pid, a: null, rpm: 900, volts: null, baro: null, limits: D.limits });
  const s = st('tStft', { '06': [0x9A] });
  assert.strictEqual(s.text, '+20.3'); assert.strictEqual(s.csv, '20.3'); assert.strictEqual(s.level, 'warn'); assert.strictEqual(s.warn, null);
  assert.strictEqual(st('tStft', { '06': [0x80] }).text, '0.0');
  assert.strictEqual(st('tLtft', { '07': [0x70] }).level, 'warn');
  assert.strictEqual(st('tLtft', { '07': [0x70] }).warn, null);
  assert.strictEqual(st('tLtft', { '07': [0x9A] }).level, 'bad');
  assert.strictEqual(st('tLtft', { '07': [0x9A] }).warn, 'Long-term fuel trim +20.3 % — running lean, scan codes when parked');
  assert.match(st('tLtft', { '07': [0x60] }).warn, /−?-?25\.0 % — running rich/);
  assert.strictEqual(st('tLtft', { '07': [0x84] }).level, null);
  assert.strictEqual(st('tThr', { '11': [0x80] }).text, 50);
  assert.strictEqual(st('tCat', { '3C': [0x21, 0x34] }).text, 810);
  assert.strictEqual(st('tCat', { '3C': [0x21, 0x34] }).level, null);
  assert.strictEqual(st('tCat', { '3C': [0x2A, 0xF8] }).level, 'bad');
  assert.strictEqual(st('tCat', { '3C': [0x2A, 0xF8] }).warn, 'Catalyst 1060 °C — ease off (possible misfire)');
  // MINI limits: hotter coolant and lower running voltage are normal on the B38 (to be proven).
  assert.strictEqual(P.tileState(tileOf('tCool'), { pid: { '05': [150] }, limits: D.limits }).level, null, '110 °C is normal');
  assert.strictEqual(P.tileState(tileOf('tCool'), { pid: { '05': [158] }, limits: D.limits }).level, 'bad');
  assert.strictEqual(P.tileState(tileOf('tVolt'), { volts: 12.5, rpm: 800, limits: D.limits }).level, null);
  assert.strictEqual(P.tileState(tileOf('tVolt'), { volts: 12.0, rpm: 800, limits: D.limits }).level, 'warn');
});

t('tiles hidden when the engine does not list their PID as supported', () => {
  // The CR-V diesel engine's own support bitmaps (0100, 0120, 0140): no fuel trims, throttle yes, no catalyst temperature.
  const sup = P.supportedPids({ '00': [0x98, 0x3B, 0x80, 0x11], '20': [0xA0, 0x18, 0x00, 0x01], '40': [0x0A, 0xD0, 0x00, 0x00] });
  for (const n of [0x04, 0x05, 0x0C, 0x0D, 0x0F, 0x11, 0x23]) assert.ok(sup.has(n), 'supports ' + n.toString(16));
  for (const n of [0x06, 0x07, 0x3C, 0x20, 0x40]) assert.ok(!sup.has(n), 'not ' + n.toString(16));
  const D = P.resolveDashboard(mini());
  same(P.visibleTiles(D.tiles, sup).map(t => t.id), ['tCool', 'tIat', 'tVolt', 'tLoad', 'tThr']);
  assert.strictEqual(P.visibleTiles(D.tiles, null).length, D.tiles.length, 'no bitmap: show everything');
});

// A synthetic drive in a six-speed car: steady runs in each gear, gear changes with the clutch in, and coasting.
function syntheticDrive(truth, perGear = 60, seed = 7){
  let x = seed; const rnd = () => (x = (x * 16807) % 2147483647) / 2147483647;
  const rows = [];
  for (let g = 0; g < truth.length; g++){
    for (let k = 0; k < perGear; k++){
      const rpm = 1300 + rnd() * 2500, speed = Math.round(rpm * truth[g] / 1000 * (1 + (rnd() - 0.5) * 0.01));
      rows.push({ rpm: Math.round(rpm), speed });
    }
    for (let k = 0; k < 6; k++) rows.push({ rpm: Math.round(900 + rnd() * 2000), speed: Math.round(10 + rnd() * 90) });   // clutch in
  }
  return rows;
}
function learnFrom(rows){
  const hist = {}; let prev = null;
  for (const cur of rows){ if (P.steadyGearSample(prev, cur)){ const b = P.gearBinOf(P.kmhPer1000(cur.speed, cur.rpm)); hist[b] = (hist[b] || 0) + 1; } prev = cur; }
  return hist;
}
t('gear estimate: learns six ratios from steady driving and ignores clutch-in readings', () => {
  const truth = [7.6, 13.4, 19.8, 26.5, 32.6, 38.9];
  const got = P.learnGearRatios(learnFrom(syntheticDrive(truth)));
  assert.strictEqual(got.length, 6, JSON.stringify(got));
  got.forEach((r, i) => assert.ok(Math.abs(r - truth[i]) / truth[i] < 0.02, `gear ${i + 1}: ${r} vs ${truth[i]}`));
  // A gear barely driven is not guessed: five found, so no table yet.
  const short = syntheticDrive(truth).filter((r, i) => i < 66 * 5 || i >= 66 * 5 + 50);
  assert.strictEqual(P.learnGearRatios(learnFrom(short)).length, 5);
  assert.strictEqual(P.learnGearRatios({}).length, 0);
  // Estimating from a table.
  assert.strictEqual(P.gearFromRatios({ rpm: 2000, speed: 60 }, []), null, 'empty table: no gear');
  assert.strictEqual(P.gearFromRatios({ rpm: 2000, speed: 53 }, truth).gear, 4);
  assert.strictEqual(P.gearFromRatios({ rpm: 2000, speed: 15 }, truth).label, '1');
  same(P.gearFromRatios({ rpm: 900, speed: 50 }, truth), { gear: null, label: '—', ratio: 55.56 });
  assert.strictEqual(P.gearFromRatios({ rpm: 800, speed: 0 }, truth), null, 'stopped');
  assert.ok(!P.steadyGearSample({ rpm: 2000, speed: 40 }, { rpm: 2600, speed: 40 }), 'ratio jumped: clutch or shift');
  assert.ok(!P.steadyGearSample({ rpm: 900, speed: 20 }, { rpm: 900, speed: 20 }), 'too slow to learn');
});

t('tools/learn-gear-ratios.py finds the same ratios as the dashboard', () => {
  const { spawnSync } = require('child_process'), os = require('os');
  const truth = [7.6, 13.4, 19.8, 26.5, 32.6, 38.9], rows = syntheticDrive(truth);
  const f = path.join(os.tmpdir(), `gear-test-${process.pid}.csv`);
  fs.writeFileSync(f, ['t,speed,gear,rpm,coolant', ...rows.map(r => `x,${r.speed},,${r.rpm},90`)].join('\n'));
  const r = spawnSync('python3', [path.join(root, 'tools', 'learn-gear-ratios.py'), f], { encoding: 'utf8' });
  fs.unlinkSync(f);
  if (r.error){ console.log('   (python3 not available, skipped)'); return; }
  assert.strictEqual(r.status, 0, r.stderr);
  const js = P.learnGearRatios(learnFrom(rows));
  assert.match(r.stdout, new RegExp('const GEAR_RATIOS = \\[' + js.join(', ').replace(/\./g, '\\.') + '\\];'), r.stdout);
});

t('every profile has the required fields and only whitelisted requests', () => {
  for (const p of P.PROFILES){
    for (const k of ['id', 'name', 'short', 'filePrefix', 'vehicle', 'ecuNames', 'dashboard']) assert.ok(p[k] !== undefined, `${p.id} lacks ${k}`);
    const src = fs.readFileSync(path.join(root, 'profiles', p.id + '.js'), 'utf8');
    for (const m of src.matchAll(/command\('([0-9A-Z]+)'/g)) assert.ok(P.isAllowedRequest(m[1]), `${p.id} sends non-whitelisted ${m[1]}`);
  }
});

t('every profile dashboard resolves to valid tiles, CSV columns and read-only polls', () => {
  for (const p of P.PROFILES){
    const D = P.resolveDashboard(p);
    assert.ok(D.tiles.length >= 1, `${p.id}: no tiles`);
    assert.strictEqual(D.tiles.length, (p.dashboard.tiles || []).length, `${p.id}: a tile name is not in STD_TILES`);
    for (const t of D.tiles){
      for (const k of ['id', 'key', 'label', 'unit']) assert.ok(typeof t[k] === 'string' && t[k], `${p.id}: tile lacks ${k}`);
      assert.strictEqual(typeof t.value, 'function');
      if (t.pid){
        assert.ok(P.isAllowedRequest('01' + t.pid), `${p.id}: tile ${t.id} polls non-whitelisted 01${t.pid}`);
        assert.ok(Array.isArray(t.every) && t.every.length === 2 && t.every.every(x => Number.isInteger(x) && x >= 1), `${p.id}: ${t.id} every`);
      }
    }
    assert.strictEqual(new Set(D.tiles.map(t => t.id)).size, D.tiles.length, `${p.id}: duplicate tile id`);
    assert.strictEqual(new Set(D.csvColumns).size, D.csvColumns.length, `${p.id}: duplicate CSV column`);
    same(D.csvColumns.slice(0, 4), ['t', 'speed', 'gear', 'rpm']);
  }
  same(P.resolveDashboard(P.PROFILES.find(p => p.id === 'honda-crv-2015-diesel')).csvColumns,
    ['t','speed','gear','rpm','coolant','atf','boost_bar','volts','load','rail_bar','turbine','output']);
  same(P.resolveDashboard(P.PROFILES.find(p => p.id === 'generic')).csvColumns, ['t','speed','gear','rpm','coolant','volts','load','intake']);
});

t('dashboard warnings: coolant, charging and gearbox oil thresholds, and profile overrides', () => {
  const crv = P.resolveDashboard(P.PROFILES.find(p => p.id === 'honda-crv-2015-diesel'));
  const tileOf = id => crv.tiles.find(t => t.id === id);
  const st = (id, c, limits = crv.limits) => P.tileState(tileOf(id), { pid: {}, a: null, rpm: null, volts: null, baro: null, limits, ...c });
  same(P.DASH_LIMITS, { coolantWarn: 102, coolantBad: 108, chargeLow: 12.8, voltsHigh: 15.0, trimWarn: 10, trimBad: 20, catWarn: 900, catBad: 1000 });
  const cool = v => st('tCool', { pid: { '05': [v + 40] } });
  assert.strictEqual(cool(101).level, null); assert.strictEqual(cool(102).level, 'warn'); assert.strictEqual(cool(108).level, 'bad');
  assert.strictEqual(cool(107).warn, null); assert.strictEqual(cool(108).warn, 'Coolant 108 °C — pull over safely');
  assert.strictEqual(st('tCool', {}).text, '—'); assert.strictEqual(st('tCool', {}).csv, '');
  const volt = (v, rpm) => st('tVolt', { volts: v, rpm });
  assert.strictEqual(volt(12.7, 800).level, 'warn');
  assert.strictEqual(volt(12.7, 800).warn, 'Battery 12.7 V while running — charging low');
  assert.strictEqual(volt(12.7, 400).level, null, 'engine off: resting voltage is not a charging fault');
  assert.strictEqual(volt(12.8, 800).level, null);
  assert.strictEqual(volt(15.1, 800).level, 'bad');
  assert.strictEqual(volt(14.0, 800).text, '14.0');
  const atf = v => st('tAtf', { a: { atf: v } });
  assert.strictEqual(atf(99).level, null); assert.strictEqual(atf(100).level, 'warn'); assert.strictEqual(atf(115).level, 'bad');
  assert.strictEqual(atf(115).warn, 'Gearbox oil 115 °C — ease off');
  const boost = st('tBoost', { pid: { '0B': [181] }, baro: 100 });
  assert.strictEqual(boost.text, '0.81'); assert.strictEqual(boost.csv, '0.81');
  assert.strictEqual(st('tBoost', { pid: { '0B': [101] } }).text, '0.00', 'barometer defaults to 101 kPa');
  // A profile can move a threshold without copying the tile.
  const lim = P.resolveDashboard({ dashboard: { tiles: ['coolant'], limits: { coolantWarn: 105 } } }).limits;
  assert.strictEqual(lim.coolantWarn, 105); assert.strictEqual(lim.coolantBad, 108);
  assert.strictEqual(st('tCool', { pid: { '05': [144] } }, lim).level, null);
});

t('CR-V demo replay: no VIN or serial, and it drives through gears', () => {
  const rep = JSON.parse(fs.readFileSync(path.join(root, 'replays', 'crv-2015-diesel.json'), 'utf8'));
  const txt = JSON.stringify(rep);
  assert.ok(!('223087' in rep.responses), 'serial block must not be in a public replay');
  const vin = P.vinOf(rep.responses['0902'][0]);
  assert.ok(/^SHSRE60{11}$/.test(vin), 'VIN must be masked');
  const gears = new Set(rep.responses['223083'].map(r => P.gearOf(P.parseGb3083(P.positives(r, '22', '3083')['1E']))?.gear).filter(Boolean));
  assert.ok(gears.has(1) && gears.has(2) && gears.size >= 4, 'replay should include several gears');
  assert.ok(txt.length < 2e6);
});

console.log(`\n${n} tests passed`);
