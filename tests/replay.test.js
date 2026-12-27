// Run with: node tests/replay.test.js
// Replays drive the tests: the pure responder (core/replay.js) with a controlled clock, a headless end-to-end run of
// the real app (initElm, fault codes, readiness) against the CR-V demo replay, and a privacy check on every replay file.
// No browser, adapter or car needed.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');
const src = f => fs.readFileSync(path.join(root, f), 'utf8');
const REPLAY_DIR = path.join(root, 'replays');
const replayFiles = fs.readdirSync(REPLAY_DIR).filter(f => f.endsWith('.json') && f !== 'index.json').sort();
const readReplay = f => JSON.parse(fs.readFileSync(path.join(REPLAY_DIR, f), 'utf8'));
const CRV = 'crv-2015-diesel.json';

let n = 0;
const pending = [];
const t = (name, fn) => pending.push([name, fn]);

/* ---------- Pure parts: parsers, allowlist, responder, profiles ---------- */
const pure = vm.createContext({ console });
for (const f of ['core/parsers.js', 'core/safety.js', 'core/replay.js', 'core/profiles.js', 'core/shifts.js',
  ...fs.readdirSync(path.join(root, 'profiles')).sort().map(f => 'profiles/' + f)])
  vm.runInContext(src(f), pure, { filename: f });
const P = vm.runInContext(`({ demux, frames, positives, vinOf, makeReplayResponder, DROP_FROM_SESSION, isAllowedRequest,
  INIT_AT, encodeFramesFor: encodeFrames, honda: profileById('honda-crv-2015-diesel').parsers })`, pure);

t('responder cycles replies in order and reports each missing request once', () => {
  const seen = [];
  const r = P.makeReplayResponder({ responses: { '0105': ['A', 'B'], '03': ['C'] } }, { onMissing: c => seen.push(c) });
  assert.deepStrictEqual(['0105', '0105', '0105', '03', '03'].map(r), ['A', 'B', 'A', 'C', 'C']);
  assert.strictEqual(r('22F190'), 'NO DATA');
  assert.strictEqual(r('22F190'), 'NO DATA');
  assert.strictEqual(r('ATRV'), 'OK');
  for (const c of P.INIT_AT) r(c);                       // adapter settings are never recorded, so never "missing"
  assert.deepStrictEqual(seen, ['22F190', 'ATRV']);
  assert.deepStrictEqual([...r.missing()], ['22F190', 'ATRV']);
});

t('responder always identifies itself as a replay', () => {
  const r = P.makeReplayResponder({ responses: { ATI: ['ELM327 v2.1'] } });
  assert.match(r('ATZ'), /replay/);
  assert.match(r('ATI'), /replay/);
});

t('strict responder throws on a missing request', () => {
  const r = P.makeReplayResponder({ responses: {} }, { strict: true });
  assert.strictEqual(r('ATE0'), 'OK');
  assert.throws(() => r('0902'), /Replay has no answer for 0902/);
});

t('responder rejects a file that is not a replay', () => {
  for (const bad of [null, {}, { responses: null }]) assert.throws(() => P.makeReplayResponder(bad), /not recognised/);
});

t('controlled clock steps through the CR-V drive in recorded order', () => {
  const rep = readReplay(CRV);
  let now = 1000;
  const r = P.makeReplayResponder(rep, { clock: () => now, strict: true });
  const list = rep.responses['223083'];
  const gearAt = raw => P.honda.gearOf(P.honda.parseGb3083(P.positives(raw, '22', '3083')['1E']))?.gear ?? null;
  const got = [], want = [];
  for (let k = 0; k < list.length; k++){
    now = 1000 + k * rep.stepMs + Math.floor(rep.stepMs / 2);
    const raw = r('223083'); assert.strictEqual(raw, list[k], `step ${k}`);
    got.push(gearAt(raw)); want.push(gearAt(list[k]));
  }
  assert.deepStrictEqual(got, want);
  const seq = got.filter(g => g).filter((g, i, a) => i === 0 || g !== a[i - 1]);
  assert.strictEqual(seq[0], 1, 'drive starts in first gear');
  assert.ok(seq.indexOf(2) > seq.indexOf(1), 'a 1→2 shift is in the drive');
  assert.ok(new Set(seq).size >= 4, 'several gears are used');
  now = 1000 + list.length * rep.stepMs;                // wraps round to the start
  assert.strictEqual(r('223083'), list[0]);
});

/* ---------- Privacy: every replay file in the public repo ---------- */
const VIN_SHAPED = /[A-HJ-NPR-Z0-9]{17}/g;
const asciiRuns = hex => (hex.match(/.{2}/g) || []).map(b => { const c = parseInt(b, 16); return c >= 32 && c < 127 ? String.fromCharCode(c) : '|'; }).join('');
function privacyProblems(rep){
  const out = [];
  for (const [cmd, list] of Object.entries(rep.responses || {})){
    if (P.DROP_FROM_SESSION.test(cmd)) out.push(`${cmd} must not be in a replay (serial or identity block)`);
    for (const raw of list){
      // Decoded ASCII from each ECU's payload and from the flattened frames, plus the raw text itself
      // (where a VIN-shaped run must contain a letter beyond F, so plain hex frame lines are not mistaken for one).
      const texts = [...Object.values(P.demux(raw)).map(asciiRuns), asciiRuns(P.frames(raw))];
      const found = texts.flatMap(s => [...s.matchAll(VIN_SHAPED)].map(m => m[0]).filter(v => /[A-Z]/.test(v)));
      found.push(...[...String(raw).matchAll(VIN_SHAPED)].map(m => m[0]).filter(v => /[G-Z]/.test(v)));
      for (const v of found){
        if (!/^0+$/.test(v.slice(6))) out.push(`${cmd}: VIN-shaped text ${v.slice(0, 6)}… is not masked`);
      }
    }
  }
  return out;
}

t('privacy check catches an unmasked VIN and a serial block', () => {
  const vinRaw = vm.runInContext(`encodeFrames('10', '490201' + ${JSON.stringify(Buffer.from('SHSRE60000AB12345').toString('hex').toUpperCase())}).join('\\r')`, pure);
  assert.strictEqual(P.vinOf(vinRaw), 'SHSRE60000AB12345');
  const probs = privacyProblems({ responses: { '0902': [vinRaw], '223087': ['x'], '22F18C': ['y'] } });
  assert.ok(probs.some(p => /0902: VIN-shaped/.test(p)), probs.join('; '));
  assert.ok(probs.some(p => /^223087/.test(p)) && probs.some(p => /^22F18C/.test(p)));
  assert.deepStrictEqual(privacyProblems({ responses: { '0902': [vm.runInContext(`redactVinRaw(${JSON.stringify(vinRaw)})`, pure)] } }), []);
});

t('every replay file: no unmasked VIN, no serial blocks, read-only requests, sensible size', () => {
  assert.ok(replayFiles.length >= 1);
  for (const f of replayFiles){
    const rep = readReplay(f);
    assert.strictEqual(rep.format, 'obd-replay/1', `${f}: format`);
    assert.deepStrictEqual(privacyProblems(rep), [], `${f}: privacy`);
    for (const cmd of Object.keys(rep.responses))
      assert.ok(P.isAllowedRequest(cmd) || P.INIT_AT.includes(cmd), `${f}: recorded request ${cmd} is not read-only`);
    assert.ok(fs.statSync(path.join(REPLAY_DIR, f)).size < 2e6, `${f}: keep replay files under 2 MB`);
  }
});

t('replays/index.json lists every replay file, and only existing ones', () => {
  const idx = JSON.parse(src('replays/index.json'));
  const listed = idx.replays.map(x => x.file);
  for (const x of idx.replays){
    assert.match(x.file, /^[\w.-]+\.json$/); assert.ok(x.label, `${x.file} needs a label`);
    assert.ok(replayFiles.includes(x.file), `index.json lists missing file ${x.file}`);
  }
  for (const f of replayFiles) assert.ok(listed.includes(f), `${f} is not listed in replays/index.json`);
  assert.strictEqual(new Set(listed).size, listed.length, 'duplicate entry in index.json');
});

/* ---------- Headless end-to-end: the real app against the CR-V demo replay ---------- */
// Stub DOM: enough of an element for the app (text, classes, attributes, child elements found by selector).
// With {clock}, the app's Date is replaced by a controlled clock, so timestamps and replay steps are exact.
function appSandbox({ clock = null, timeScale = 1 } = {}){
  const els = {}, listeners = {};
  const el = id => {
    const cls = new Set(), attrs = {}, kids = {};
    return { id, textContent: '', innerHTML: '', className: '', value: '', disabled: false, scrollTop: 0, scrollHeight: 0,
      style: {}, dataset: {}, click(){},
      classList: { add: (...c) => c.forEach(x => cls.add(x)), remove: (...c) => c.forEach(x => cls.delete(x)),
        toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : !!f; on ? cls.add(c) : cls.delete(c); return on; },
        contains: c => cls.has(c) },
      setAttribute: (k, v) => { attrs[k] = String(v); }, getAttribute: k => attrs[k] ?? null,
      querySelector: sel => (kids[sel] ||= el(id + ' ' + sel)),
      addEventListener: (ev, fn) => { (listeners[id + ':' + ev] ||= []).push(fn); } };
  };
  const store = {};
  const globals = {
    console, setTimeout: (f, ms = 0, ...a) => setTimeout(f, ms / timeScale, ...a), clearTimeout, setInterval, clearInterval, TextEncoder, TextDecoder, URLSearchParams,
    document: { getElementById: id => (els[id] ||= el(id)), querySelectorAll: () => [], addEventListener(){}, hidden: false,
      createElement: () => el('_'), documentElement: el('_') },
    navigator: {}, location: { search: '' }, window: {},
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    fetch: async url => {
      const f = path.join(root, url);
      if (!f.startsWith(root + path.sep) || !fs.existsSync(f)) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, 'utf8')) };
    },
  };
  if (clock){
    class ClockDate extends Date {
      constructor(...a){ if (a.length) super(...a); else super(clock()); }
      static now(){ return clock(); }
    }
    globals.Date = ClockDate;
  }
  const ctx = vm.createContext(globals);
  const files = ['core/parsers.js', 'core/safety.js', 'core/replay.js', 'core/transport.js', 'core/profiles.js', 'core/shifts.js',
    ...fs.readdirSync(path.join(root, 'profiles')).sort().map(f => 'profiles/' + f), 'core/app.js'];
  for (const f of files) vm.runInContext(src(f), ctx, { filename: f });
  const writes = [];
  ctx.__writes = writes;
  return { ctx, els, listeners, writes, run: code => vm.runInContext(code, ctx), log: () => els.log.textContent,
    click: async id => { for (const fn of listeners[id + ':click'] || []) await fn({ target: els[id] }); } };
}

t('headless: CR-V replay runs initElm, codes and readiness with no codes and all monitors complete', async () => {
  const s = appSandbox();
  // Record what the app sends by wrapping the replay transport's write.
  const rep = readReplay(CRV);
  s.ctx.__rep = rep;
  await s.run(`(async () => { const p = connectReplay(__rep, 'crv-2015-diesel.json');
    const w = transport.write; transport.write = b => { __writes.push(new TextDecoder().decode(b).trim()); return w(b); };
    await p; })()`);
  assert.strictEqual(s.run('transport.kind'), 'replay');
  assert.strictEqual(s.run('JSON.stringify(respondingEcus)'), '["10","1E"]', 'engine (10) and gearbox (1E) answer 0100');
  assert.strictEqual(s.run('activeProfile.id'), 'honda-crv-2015-diesel', 'CR-V profile picked from the masked VIN');
  assert.match(s.els.status.textContent, /Replay · ready/);
  assert.match(s.log(), /ECUs answering: [^\n]+, /);

  await s.run('scanCodes()');
  const codes = s.els.codes.innerHTML;
  assert.strictEqual((codes.match(/Stored: none/g) || []).length, 2, 'engine and gearbox: no stored codes');
  assert.strictEqual((codes.match(/Pending: none/g) || []).length, 2, 'engine and gearbox: no pending codes');
  assert.doesNotMatch(codes, /class="warn"|Scan failed/);
  assert.match(s.log(), /Codes 10: Stored=none Pending=none/);
  assert.match(s.log(), /Codes 1E: Stored=none Pending=none/);

  await s.run('readReadiness()');
  const rd = s.els.readiness.innerHTML;
  assert.match(rd, /MIL \(check-engine light\): <span class="ok">Off/);
  assert.match(rd, /All supported monitors complete/);
  assert.match(rd, /compression ignition/);
  assert.doesNotMatch(rd, /Not complete/);

  // Every request actually written was read-only, and the file answered all of them.
  assert.ok(s.writes.length >= 10);
  for (const c of s.writes) assert.ok(P.isAllowedRequest(c) || P.INIT_AT.includes(c), `sent ${c}`);
  assert.deepStrictEqual([...s.run('transport.replay.missing()')], [], 'the CR-V demo answers every request of this flow');
  assert.doesNotMatch(s.log(), /Replay has no answer/);
});

t('headless: a request the replay cannot answer is logged once, and blocked requests still never reach it', async () => {
  const s = appSandbox();
  s.ctx.__rep = readReplay(CRV);
  await s.run(`connectReplay(__rep, 'crv')`);
  assert.match(await s.run(`command('22F18C')`), /NO DATA/);
  await s.run(`command('22F18C')`);
  assert.strictEqual((s.log().match(/Replay has no answer for 22F18C/g) || []).length, 1);
  await assert.rejects(s.run(`command('1003')`), /Blocked/);
  assert.ok(!s.run('transport.replay.missing()').includes('1003'), 'a blocked request is refused before the replay sees it');
});

t('headless: replay buttons come from replays/index.json', async () => {
  const s = appSandbox();
  await new Promise(r => setTimeout(r, 20));          // loadReplayList() runs at start-up
  const html = s.els.replayList.innerHTML;
  for (const x of JSON.parse(src('replays/index.json')).replays)
    assert.ok(html.includes(`data-replay="${x.file}"`) && html.includes(`Replay ${x.label}`), `button for ${x.file}`);
});

/* ---------- Drive dashboard and trip CSV against the CR-V replay ---------- */
// recordDrive() runs the real drive dashboard headless on the CR-V replay with a controlled clock (each request
// written moves time on 100 ms), stops after `rows` dashboard updates, then taps "Save trip CSV". It returns every
// request sent, a snapshot of the dashboard after each update, and the files that would be downloaded.
// tests/fixtures/crv-drive-v0.17.json holds the same recording made with v0.17 (which changed only the shift results and
// the gear shown while 1st takes up drive); the CR-V must reproduce it exactly. To re-record (only for a deliberate change to the CR-V output):
//   WRITE_DRIVE_GOLDEN=1 node tests/replay.test.js
const DRIVE_EPOCH = Date.UTC(2026, 11, 17, 12, 0, 0);
const GOLDEN = path.join(__dirname, 'fixtures', 'crv-drive-v0.17.json');
async function recordDrive({ profile = null, fast = false, rows = 60, tiles = [] } = {}){
  let now = DRIVE_EPOCH;
  const s = appSandbox({ clock: () => now, timeScale: 20 });
  s.ctx.__rep = readReplay(CRV);
  s.ctx.__tick = () => { now += 100; };
  await s.run(`connectReplay(__rep, 'crv-2015-diesel.json')`);
  if (profile) s.run(`applyProfile(profileById(${JSON.stringify(profile)}))`);
  s.run(`{ const w = transport.write; transport.write = b => { __writes.push(new TextDecoder().decode(b).trim()); __tick(); return w(b); }; }`);
  const $ = id => s.ctx.document.getElementById(id);
  const snaps = [];
  const snap = () => [$('dSpd').textContent, $('dGear').textContent, $('dRpm').textContent,
    $('dArc').getAttribute('stroke-dasharray'), $('dArc').getAttribute('stroke'),
    $('dWarn').classList.contains('hidden') ? '' : $('dWarn').textContent,
    ...tiles.map(id => { const t = $(id); return [t.querySelector('.v span').textContent, t.querySelector('.s i').style.width,
      t.classList.contains('bad') ? 'bad' : t.classList.contains('warn') ? 'warn' : ''].join(' '); })].join(' | ');
  Object.defineProperty($('dRec'), 'textContent', { get: () => '', set(){ snaps.push(snap()); if (snaps.length >= rows) s.run('driving = false'); } });
  if (fast) s.run('fastMode = true');
  s.writes.length = 0;
  await s.run('driveStart()');
  const writes = s.writes.slice();
  s.ctx.__files = [];
  s.run('download = (name, text) => __files.push({ name, text })');
  s.run('saveTrip()');
  await new Promise(r => setTimeout(r, 120));          // the shifts CSV follows 800 ms (scaled) after the trip CSV
  return { s, writes, snaps, files: s.ctx.__files.map(f => ({ name: f.name, text: f.text })),
    missing: [...s.run('transport.replay.missing()')], title: $('dTitle').textContent };
}
const CRV_TILES = ['tCool', 'tAtf', 'tBoost', 'tVolt', 'tLoad', 'tRail'];
const tileMarkup = html => html.replace(/>\s+</g, '><').trim();

if (process.env.WRITE_DRIVE_GOLDEN) t('write the CR-V drive recording', async () => {
  const out = { about: 'CR-V drive dashboard and trip/shift CSV recorded headless on replays/crv-2015-diesel.json. ' +
    'The CR-V profile must reproduce this exactly (tests/replay.test.js).', tilesHtml: '' };
  for (const [k, o] of [['normal', { rows: 120 }], ['fast', { rows: 600, fast: true }]]){
    const r = await recordDrive({ ...o, tiles: CRV_TILES });
    out.tilesHtml = tileMarkup(r.s.ctx.document.getElementById('dTiles').innerHTML);
    out[k] = { writes: r.writes.join(' '), snaps: r.snaps, files: r.files };
  }
  fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
  fs.writeFileSync(GOLDEN, JSON.stringify(out, null, 1) + '\n');
});

if (!process.env.WRITE_DRIVE_GOLDEN){
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  for (const [k, o] of [['normal', { rows: 120 }], ['fast', { rows: 600, fast: true }]])
    t(`headless: CR-V drive dashboard and trip/shift CSV match the recording exactly (${k} mode)`, async () => {
      const r = await recordDrive({ ...o, tiles: CRV_TILES }), g = golden[k];
      assert.strictEqual(r.title, 'CR-V · drive');
      assert.strictEqual(tileMarkup(r.s.ctx.document.getElementById('dTiles').innerHTML), golden.tilesHtml, 'tile markup');
      assert.strictEqual(r.writes.join(' '), g.writes, 'requests sent, in order');
      r.snaps.forEach((x, i) => assert.strictEqual(x, g.snaps[i], `dashboard after update ${i + 1}`));
      assert.strictEqual(r.snaps.length, g.snaps.length);
      assert.deepStrictEqual(r.files.map(f => f.name), g.files.map(f => f.name), 'download names');
      r.files.forEach((f, i) => assert.strictEqual(f.text, g.files[i].text, `${f.name} byte for byte`));
      assert.strictEqual(r.files[0].text.split('\n')[0], 't,speed,gear,rpm,coolant,atf,boost_bar,volts,load,rail_bar,turbine,output');
      assert.strictEqual(r.files[1].text.split('\n')[0], 't,from,to,dur,flare,turbAtStart,atf,coolant,speed,load');
      assert.ok(r.files[1].text.includes(',1,2,'), 'the recording includes a 1→2 shift');
      assert.deepStrictEqual(r.missing, []);
    });
}

t('headless: generic profile on the CR-V replay shows standard tiles only and records their columns', async () => {
  const r = await recordDrive({ profile: 'generic', rows: 30, tiles: ['tCool', 'tVolt', 'tLoad', 'tIat'] });
  const html = r.s.ctx.document.getElementById('dTiles').innerHTML;
  assert.deepStrictEqual([...html.matchAll(/id="(\w+)"/g)].map(m => m[1]), ['tCool', 'tVolt', 'tLoad', 'tIat']);
  assert.strictEqual(r.title, 'Car · drive');
  assert.ok(!r.writes.includes('223083') && !r.writes.includes('010B') && !r.writes.includes('0123') && !r.writes.includes('0133'),
    'no Honda block, boost, rail or barometer requests');
  assert.ok(r.writes.includes('010D') && r.writes.includes('ATRV'), 'speed and voltage from standard requests');
  assert.strictEqual(r.files.length, 1, 'no shifts CSV without a shift detector');
  const [head, ...rows] = r.files[0].text.split('\n');
  assert.strictEqual(head, 't,speed,gear,rpm,coolant,volts,load,intake');
  assert.strictEqual(r.files[0].name, 'obd-trip-' + r.files[0].name.slice(9));
  assert.strictEqual(rows.length, 30);
  for (const x of rows) assert.strictEqual(x.split(',').length, 8);
  assert.match(rows[0], /^2026-12-17T12:00:\d\d\.\d{3}Z,\d+,,\d+,\d+,[\d.]+,\d+,\d+$/, rows[0]);
  for (const w of r.writes) assert.ok(P.isAllowedRequest(w), `sent ${w}`);
  assert.deepStrictEqual(r.missing, [], 'the CR-V replay answers every standard request');
});

t('auto-detect starts on the generic profile until a VIN is read', async () => {
  const s = appSandbox();
  assert.strictEqual(s.run('activeProfile.id'), 'generic');
  assert.match(s.ctx.document.getElementById('dTiles').innerHTML, /id="tIat"/);
  s.ctx.__rep = readReplay(CRV);
  await s.run(`connectReplay(__rep, 'crv')`);
  assert.strictEqual(s.run('activeProfile.id'), 'honda-crv-2015-diesel');
  assert.match(s.ctx.document.getElementById('dTiles').innerHTML, /id="tAtf"/);
});

// The dashboard on the CR-V replay, one snapshot per update. at(i, s) runs after update i and can change what answers.
async function driveWith(rows, at){
  let now = DRIVE_EPOCH, n = 0;
  const s = appSandbox({ clock: () => now, timeScale: 20 }), seen = [];
  s.ctx.__rep = readReplay(CRV); s.ctx.__tick = ms => { now += ms; }; s.ctx.__mute = null;
  await s.run(`connectReplay(__rep, 'crv')`);
  s.run(`{ const c = command; command = (x, ms) => { __tick(100); return __mute?.test(x) ? Promise.resolve('NO DATA\\r\\r>') : c(x, ms); }; }`);
  const $ = id => s.ctx.document.getElementById(id), show = id => $(id).querySelector('.v span').textContent;
  Object.defineProperty($('dRec'), 'textContent', { get: () => '', set(){
    seen.push({ rpm: $('dRpm').textContent, speed: $('dSpd').textContent, warn: $('dWarn').textContent, coolant: show('tCool'), load: show('tLoad'),
      rail: show('tRail'), boost: show('tBoost'), atf: show('tAtf'), volts: show('tVolt'), row: s.run('trip[trip.length-1]') });
    if (++n >= rows) s.run('driving = false'); else at(n, s); } });
  await s.run('driveStart()');
  return seen;
}
t('headless: engine readings go blank when the engine ECU stops answering, and come back with it', async () => {
  const seen = await driveWith(30, (i, s) => { if (i === 10) s.ctx.__mute = /^01/; if (i === 20) s.ctx.__mute = null; });
  assert.match(seen[9].rpm, /^\d+ rpm$/); assert.notStrictEqual(seen[9].coolant, '—');
  for (const x of seen.slice(11, 20)){
    assert.strictEqual(x.rpm, '— rpm');
    for (const k of ['coolant', 'load', 'rail', 'boost']) assert.strictEqual(x[k], '—', k);
    for (const k of ['rpm', 'coolant', 'load', 'rail_bar', 'boost_bar']) assert.strictEqual(x.row[k], '', `${k} in the trip CSV`);
    assert.notStrictEqual(x.atf, '—', 'the gearbox still answers'); assert.notStrictEqual(x.volts, '—');
    assert.doesNotMatch(x.warn, /charging low/, 'no charging warning with the engine off');
  }
  const back = seen[29];
  assert.match(back.rpm, /^\d+ rpm$/);
  for (const k of ['coolant', 'load', 'rail', 'boost']) assert.notStrictEqual(back[k], '—', k);
});
t('headless: one lost reply keeps the last reading', async () => {
  const seen = await driveWith(14, (i, s) => { s.ctx.__mute = i === 10 ? /^0105/ : null; });
  assert.strictEqual(seen[10].coolant, seen[9].coolant); assert.notStrictEqual(seen[10].coolant, '—');
});
t('headless: after a long pause nothing from before it is shown', async () => {
  // 88 minutes with the tablet asleep; on waking, load and rail (read every third update) do not answer.
  const seen = await driveWith(14, (i, s) => { if (i === 10){ s.ctx.__tick(88*60000); s.ctx.__mute = /^01(04|23)/; } });
  assert.notStrictEqual(seen[9].load, '—');
  assert.strictEqual(seen[10].load, '—'); assert.strictEqual(seen[10].row.rail_bar, '');
  assert.notStrictEqual(seen[10].coolant, '—', 'everything else is read again at once');
});

/* ---------- Low-gear shift test ---------- */
t('headless: shift test on the CR-V replay times shifts, sends only read requests and saves nothing to history', async () => {
  let now = DRIVE_EPOCH;
  const s = appSandbox({ clock: () => now, timeScale: 20 });
  s.ctx.__rep = readReplay(CRV); s.ctx.__tick = () => { now += 100; };
  await s.run(`connectReplay(__rep, 'crv')`);
  s.run(`{ const w = transport.write; transport.write = b => { __writes.push(new TextDecoder().decode(b).trim()); __tick();
    if (__writes.length === 700) $('stExit').onstop(); return w(b); }; }`);
  s.ctx.document.getElementById('stExit').onstop = () => s.listeners['stExit:click'].forEach(f => f());
  await s.click('stStart');
  const out = s.els.stOut.innerHTML, sent = new Set(s.writes);
  assert.deepStrictEqual([...sent].sort(), ['0104', '0105', '0149', '223083']);
  assert.ok(s.writes.filter(w => w === '223083').length > s.writes.length * 0.8, 'nearly every request is the gearbox block');
  assert.match(out, /REPLAY, not a live car/); assert.match(out, /<svg id="stChart"/); assert.match(out, /1→2/);
  assert.match(out, /cold question is still open/);
  assert.strictEqual(s.run(`localStorage.getItem('crv-shift-history')`), null);
  assert.strictEqual(s.run(`localStorage.getItem('crv-shift-last')`), null);
  assert.ok(s.els.st.classList.contains('hidden')); assert.strictEqual(s.run('busy'), false);
  // The downloaded file gives the same shifts when it is opened again.
  s.ctx.__files = []; s.run('download = (name, text) => __files.push({ name, text })'); await s.click('stDl');
  const f = s.ctx.__files[0]; assert.match(f.name, /^crv-shift-test-2026-12-17T12-00-\d\d\.json$/);
  s.ctx.__text = f.text;
  const again = s.run(`profileById('honda-crv-2015-diesel').parsers.stParseFile(__text)`);
  assert.ok(again.shifts.length > 5);
  assert.strictEqual(JSON.stringify(again.shifts), JSON.stringify(JSON.parse(f.text).shifts));
  assert.doesNotMatch(f.text, /SHSRE|"vin"/i);
});

t('saved sessions carry the time of every reply', async () => {
  let now = DRIVE_EPOCH;
  const s = appSandbox({ clock: () => now });
  s.ctx.__rep = readReplay(CRV);
  await s.run(`connectReplay(__rep, 'crv')`);
  now += 5000; await s.run(`command('223083')`); now += 200; await s.run(`command('223083')`);
  const rep = JSON.parse(s.run(`JSON.stringify(sessionToReplay(''))`));
  assert.deepStrictEqual(rep.times['223083'], [5000, 5200]);
  for (const k of Object.keys(rep.responses)) assert.strictEqual(rep.times[k].length, rep.responses[k].length);
});

/* ---------- MINI F55 profile ---------- */
t('headless: MINI profile on the CR-V replay hides tiles the engine does not support, never learns from a replay', async () => {
  const r = await recordDrive({ profile: 'mini-f55-2021-b38-petrol', rows: 30, tiles: ['tCool', 'tIat', 'tVolt', 'tLoad', 'tThr'] });
  const $ = id => r.s.ctx.document.getElementById(id);
  assert.strictEqual(r.title, 'MINI · drive');
  const html = $('dTiles').innerHTML;
  assert.deepStrictEqual([...html.matchAll(/id="(\w+)"/g)].map(m => m[1]), ['tCool', 'tIat', 'tVolt', 'tLoad', 'tStft', 'tLtft', 'tThr', 'tCat']);
  for (const id of ['tStft', 'tLtft', 'tCat']) assert.ok($(id).classList.contains('hidden'), `${id} hidden (diesel engine has no such PID)`);
  for (const id of ['tCool', 'tIat', 'tVolt', 'tLoad', 'tThr']) assert.ok(!$(id).classList.contains('hidden'), `${id} shown`);
  assert.ok(r.writes.includes('0100') && r.writes.includes('0120') && !r.writes.includes('0140'), 'reads only the support bitmaps it needs');
  for (const w of ['0106', '0107', '013C', '223083', '010B', '0123']) assert.ok(!r.writes.includes(w), `does not poll ${w}`);
  assert.ok(r.writes.includes('0111') && r.writes.includes('010D') && r.writes.includes('ATRV'));
  for (const w of r.writes) assert.ok(P.isAllowedRequest(w), `sent ${w}`);
  assert.strictEqual(r.files.length, 1, 'no shifts CSV');
  const [head, ...rows] = r.files[0].text.split('\n');
  assert.strictEqual(head, 't,speed,gear,rpm,coolant,intake,volts,load,stft,ltft,throttle,cat_temp');
  assert.match(r.files[0].name, /^mini-trip-/);
  assert.strictEqual(rows.length, 30);
  for (const x of rows) assert.match(x, /^[^,]+,\d+,,\d+,\d+,\d+,[\d.]+,\d+,,,\d+,$/, x);
  assert.ok(r.snaps.every(x => x.split(' | ')[1] === '—'), 'no gear shown: the gear table starts empty');
  assert.strictEqual(r.s.run(`localStorage.getItem('mini-f55-gear-hist')`), null, 'nothing learned from a replay');
  assert.deepStrictEqual(r.missing, []);
});

// A tiny synthetic MINI session (11-bit CAN, engine at 7E8, masked VIN): enough to check the car is recognised.
function miniReplay(){
  const fr = hex => P.encodeFramesFor('7E8', hex).join('\r');
  const vin = Buffer.from('WMW32D' + '0'.repeat(11)).toString('hex').toUpperCase();
  return { format: 'obd-replay/1', note: 'synthetic MINI test session', responses: {
    '0100': [fr('4100BE3FA813')], '0902': [fr('490201' + vin)], '0101': [fr('410100076500')],
    '03': [fr('4300')], '07': [fr('4700')], '0A': [fr('4A00')], 'ATDP': ['ISO 15765-4 (CAN 11/500)'] } };
}
t('headless: a MINI on 11-bit CAN (7E8) is recognised from its masked VIN and reads codes and petrol readiness', async () => {
  const s = appSandbox();
  s.ctx.__rep = miniReplay();
  await s.run(`connectReplay(__rep, 'mini-test')`);
  assert.strictEqual(s.run('JSON.stringify(respondingEcus)'), '["7E8"]');
  assert.strictEqual(s.run('engineEcu()'), '7E8');
  assert.strictEqual(s.run('activeProfile.id'), 'mini-f55-2021-b38-petrol');
  assert.match(s.els.addrMode.textContent, /Engine \(DME\)/, 'ECU named by the MINI profile');
  await s.run('scanCodes()');
  assert.match(s.els.codes.innerHTML, /Stored: none/);
  await s.run('readReadiness()');
  const rd = s.els.readiness.innerHTML;
  assert.match(rd, /spark ignition/);
  for (const m of ['Catalyst', 'Evaporative system', 'O2 sensor', 'O2 sensor heater']) assert.match(rd, new RegExp(m));
  assert.match(s.els.miniGearStatus.innerHTML, /Learning: 0 of 6 gears/);
});

(async () => {
  for (const [name, fn] of pending){ await fn(); n++; console.log('ok -', name); }
  console.log(`\n${n} tests passed`);
})().catch(e => { console.error('FAIL:', e); process.exit(1); });
