/* OBD Workshop — shift analysis for automatic gearboxes. Pure: no DOM, no requests, no state outside the tracker.
   Input is a stream of samples from one gearbox data block that holds both shaft speeds, so every ratio is exact:
     {ms, turbine, output, speed?, atf?, volts?, pedal?, load?, coolant?}
   A profile supplies its ratio table and its known warm shift times; see profiles/honda-crv-2015-diesel.js.

   What is measured for each shift (from → to):
     dur     s  last sample in the old gear → first sample in the new one. Same definition as the drive dashboard's
                shifts CSV and docs/vehicles/crv/findings.md, so it can be compared with them. Longest it can have been.
     min     s  first → last sample between gears: the shortest it can have been. The truth lies between min and dur.
     slide   s  time for the ratio to move from 10 % to 90 % of the way, interpolated between samples. Finer than dur.
     flare  rpm highest input speed above what the old gear would give at that road speed: slip, not acceleration.
     pull       output-shaft acceleration through the shift ÷ just before it (1 = no loss, 0 = none, < 0 = slowed).
     shiftRpm   input speed as the old gear let go; inGear: seconds spent in it.
     quality    'good' | 'fair' | 'rough' from the sampling gaps. Rough shifts are listed but not used in averages. */
'use strict';
const SHIFT_TOL = 0.03;          // a ratio within 3 % of a gear counts as that gear
const SHIFT_MIN_OUTPUT = 80;     // below this output speed (rpm) the ratio is too coarse to use
const SHIFT_MAX_GAP = 1500;      // ms without data: forget what was happening
const SHIFT_MAX_LEN = 5000;      // ms between gears: not one shift any more
const SHIFT_BANDS = [            // gearbox oil temperature
  {id:'cold', label:'Cold (under 25 °C)', max:25},
  {id:'warming', label:'Warming (25–39 °C)', max:40},
  {id:'warm', label:'Warm (40 °C and over)', max:Infinity}
];
const shiftBand = atf => atf == null ? null : SHIFT_BANDS.find(b => atf < b.max).id;
const median = list => { const a = list.filter(Number.isFinite).sort((x,y) => x-y), n = a.length; return n ? (a[(n-1)>>1] + a[n>>1])/2 : null; };
const percentile = (list, p) => { const a = list.filter(Number.isFinite).sort((x,y) => x-y); return a.length ? a[Math.min(a.length-1, Math.ceil(p*a.length)-1)] : null; };

function ratioGear(ratio, ratios){
  let best = 0;
  ratios.forEach((x,k) => { if (Math.abs(x-ratio) < Math.abs(ratios[best]-ratio)) best = k; });
  return Math.abs(ratios[best]-ratio) <= SHIFT_TOL*ratios[best] ? best+1 : null;
}
function measureShift(eng, inside, end, ratios){
  const rf = ratios[eng.gear-1], rt = ratios[end.gear-1], a = eng.hist[eng.hist.length-1], e = end.s;
  const pts = [a, ...inside, e], prog = s => (rf - s.turbine/s.output)/(rf - rt), r3 = x => Math.round(x*1000)/1000;
  const dur = (e.ms - a.ms)/1000, min = inside.length > 1 ? (inside[inside.length-1].ms - inside[0].ms)/1000 : 0;
  // First time the ratio has moved 10 % (either way: a flare starts the wrong way), and first time it reaches 90 %.
  const cross = (f, level) => { for (let i=1;i<pts.length;i++){ const p0=f(pts[i-1]), p1=f(pts[i]);
    if (p1 >= level) return pts[i-1].ms + (p0 >= level ? 0 : (level-p0)/(p1-p0))*(pts[i].ms-pts[i-1].ms); } return e.ms; };
  const slide = inside.length ? Math.max(0, cross(prog, 0.9) - cross(s => Math.abs(prog(s)), 0.1))/1000 : null;
  let gap = 0; for (let i=1;i<pts.length;i++) gap = Math.max(gap, pts[i].ms-pts[i-1].ms);
  const flare = Math.max(0, ...[...inside, e].map(s => s.turbine - Math.max(rf, rt)*s.output));
  // Acceleration over the 0.4–1.2 s before the shift, against acceleration through it.
  const b = eng.hist.find(s => a.ms - s.ms <= 1200 && a.ms - s.ms >= 400);
  const before = b ? (a.output-b.output)/((a.ms-b.ms)/1000) : null, during = dur > 0 ? (e.output-a.output)/dur : null;
  return {from:eng.gear, to:end.gear, start:a.ms, end:e.ms, dur:r3(dur), min:r3(min), slide:slide == null ? null : r3(slide),
    flare:Math.round(flare), pull: before > 30 && during != null ? Math.round(during/before*100)/100 : null,
    shiftRpm:a.turbine, inGear:r3((a.ms-eng.since)/1000), speed:a.speed ?? null, atf:a.atf ?? null, volts:a.volts ?? null,
    pedal:a.pedal ?? null, load:a.load ?? null, coolant:a.coolant ?? null, samples:inside.length,
    quality: gap <= 250 && inside.length > 1 ? 'good' : gap <= 450 ? 'fair' : 'rough'};
}
/* Feed samples in order; push() returns a finished shift, or null. A new gear must be seen twice in a row, so sweeping
   past 2nd on the way from 4th to 1st is not mistaken for a shift. slips lists the times a low gear let go and came back. */
function makeShiftTracker(ratios){
  let eng = null, inside = [], cand = null, last = null;
  const slips = [];
  const reset = () => { eng = null; inside = []; cand = null; };
  const engage = (gear, first, s) => { eng = {gear, since:first.ms, hist:[first, s]}; inside = []; cand = null; };
  function push(s){
    if (!s || !Number.isFinite(s.turbine) || !Number.isFinite(s.output)) return null;
    if (last && s.ms - last.ms > SHIFT_MAX_GAP) reset();
    last = s;
    if (s.output < SHIFT_MIN_OUTPUT){ reset(); return null; }
    const g = ratioGear(s.turbine/s.output, ratios);
    if (!eng){
      if (g && cand?.gear === g) engage(g, cand.s, s); else cand = g ? {gear:g, s} : null;
      return null;
    }
    if (g === eng.gear){
      const dev = Math.max(0, ...inside.map(x => Math.abs(x.turbine/x.output/ratios[g-1]-1)));
      if (inside.length > 1 && !cand && dev > 0.08 && g <= 4)
        slips.push({gear:g, start:inside[0].ms, dur:(s.ms-inside[0].ms)/1000, deviation:Math.round(dev*100), atf:s.atf ?? null, speed:s.speed ?? null});
      inside = []; cand = null; eng.hist.push(s);
      while (eng.hist.length > 2 && s.ms - eng.hist[0].ms > 1500) eng.hist.shift();
      return null;
    }
    if (g && cand?.gear === g){
      const shift = measureShift(eng, inside, cand, ratios);
      engage(g, cand.s, s);
      return shift;
    }
    if (cand) inside.push(cand.s);
    cand = g ? {gear:g, s} : null;
    if (!g) inside.push(s);
    if (inside.length && s.ms - inside[0].ms > SHIFT_MAX_LEN) reset();
    return null;
  }
  return {push, slips, shifting: () => !!(eng && (inside.length || cand)), gear: () => eng && !inside.length && !cand ? eng.gear : null};
}
function analyseShifts(samples, ratios){
  const t = makeShiftTracker(ratios), shifts = [];
  for (const s of samples){ const x = t.push(s); if (x) shifts.push(x); }
  return {shifts, slips:t.slips};
}

/* What is normal: this car's own earlier warm shifts once there are enough of them, else the profile's known figures.
   known = {'1>2': {typical, slow}}; slow is the time beyond which a shift is called slow. */
const SHIFT_HISTORY_MIN = 8;
function shiftReference(from, to, history, known){
  const own = (history || []).filter(x => x.from === from && x.to === to && x.atf >= 40 && x.quality !== 'rough').map(x => x.dur);
  const k = known?.[`${from}>${to}`] || null;
  if (own.length >= SHIFT_HISTORY_MIN){ const m = median(own); return {typical:m, slow:Math.max(percentile(own, 0.9), m*1.4), n:own.length, source:'own'}; }
  return k ? {...k, n:null, source:'known'} : null;
}
function shiftStats(list){
  const use = list.filter(x => x.quality !== 'rough'), of = k => use.map(x => x[k]);
  return {n:use.length, rough:list.length-use.length, dur:median(of('dur')), worst:use.length ? Math.max(...of('dur')) : null, slide:median(of('slide')),
    flare:median(of('flare')), worstFlare:use.length ? Math.max(...of('flare')) : null, pull:median(of('pull')),
    shiftRpm:median(of('shiftRpm')), pedal:median(of('pedal')), load:median(of('load'))};
}
// One row per low-gear shift type that happened, each split into oil temperature bands.
function summariseShifts(shifts, history, known){
  const pairs = [[1,2],[2,3],[3,4],[4,5],[4,3],[3,2],[2,1]];
  return pairs.map(([from,to]) => {
    const all = shifts.filter(x => x.from === from && x.to === to), ref = shiftReference(from, to, history, known);
    return {from, to, ref, all:shiftStats(all), slow: ref ? all.filter(x => x.quality !== 'rough' && x.dur > ref.slow).length : null,
      bands:Object.fromEntries(SHIFT_BANDS.map(b => [b.id, shiftStats(all.filter(x => shiftBand(x.atf) === b.id))]))};
  }).filter(r => r.all.n || r.all.rough);
}
const SHIFT_NEED = 3;            // fewest shifts in a band before anything is said about it
/* Plain-English reading of one upshift type, most important first: [{level:'ok'|'warn'|'bad'|'na', text}].
   Compares cold with warm, then says what kind of slow it is: a long slide, slip (flare) or simply a later change. */
function judgeShift(summary, from, to){
  const name = `${from}→${to}`, row = summary.find(r => r.from === from && r.to === to), s = x => x.toFixed(2) + ' s';
  if (!row) return [{level:'na', text:`No ${name} shift was recorded.`}];
  const {cold, warm} = row.bands, out = [];
  const here = warm.n >= SHIFT_NEED, ref = here ? warm.dur : row.ref?.typical ?? null;
  const refText = here ? 'warm on this drive' : row.ref?.source === 'own' ? 'your earlier warm drives' : 'the 17 Dec 2026 warm drive';
  if (cold.n < SHIFT_NEED) out.push({level:'na', text: cold.n
    ? `Only ${cold.n} usable cold ${name} shift${cold.n === 1 ? '' : 's'}: at least ${SHIFT_NEED} are needed to judge the cold shift.`
    : `No usable cold ${name} shift (gearbox oil under 25 °C), so the cold question is still open.`});
  else if (ref == null) out.push({level:'na', text:`Cold ${name} typically takes ${s(cold.dur)}; there is no warm figure to compare it with yet.`});
  else {
    const slower = cold.dur >= ref*1.25 && cold.dur - ref >= 0.15;
    out.push({level: slower ? 'warn' : 'ok', text:`${name} is ${slower ? 'slower when cold' : 'not clearly slower when cold'}: typically ${s(cold.dur)} cold (${cold.n} shifts) against ${s(ref)} ${refText}.`});
    if (here && cold.pedal != null && warm.pedal != null && Math.abs(cold.pedal-warm.pedal) > 8)
      out.push({level:'na', text:`The pedal was ${cold.pedal < warm.pedal ? 'lighter' : 'firmer'} in the cold shifts than in the warm ones, and a lighter pedal alone makes shifts longer. Repeat with the same pedal to be sure.`});
    if (here && cold.shiftRpm - warm.shiftRpm > 300)
      out.push({level:'na', text:`Cold, the gearbox holds ${from}${from === 1 ? 'st' : from === 2 ? 'nd' : from === 3 ? 'rd' : 'th'} to about ${Math.round(cold.shiftRpm)} rpm against ${Math.round(warm.shiftRpm)} rpm warm. That is a later change, which can feel sluggish even when the shift itself is quick.`});
  }
  const slowNow = row.ref && row.all.dur > row.ref.slow;
  if (row.slow) out.push({level: slowNow ? 'bad' : 'warn', text:`${row.slow} of ${row.all.n} ${name} shifts took longer than ${s(row.ref.slow)}, the limit used for a slow one; the slowest was ${s(row.all.worst)}.`});
  else if (row.ref && row.all.n) out.push({level:'ok', text:`None of the ${row.all.n} usable ${name} shifts took longer than ${s(row.ref.slow)}, the limit used for a slow one.`});
  const wf = Math.max(cold.flare ?? 0, warm.flare ?? 0, row.all.flare ?? 0);
  if (row.all.n >= SHIFT_NEED) out.push(wf > 150
    ? {level:'bad', text:`Revs typically rise ${Math.round(wf)} rpm above the old gear during ${name}: a sign of slip between gears.`}
    : {level:'ok', text:`No sign of slip: revs typically rise ${Math.round(wf)} rpm at most above the old gear during ${name}.`});
  if (row.all.rough) out.push({level:'na', text:`${row.all.rough} more ${name} shift${row.all.rough === 1 ? ' was' : 's were'} left out because the adapter's replies were too far apart.`});
  return out;
}

/* Samples from a drive-dashboard trip CSV (needs t, turbine and output columns), so older drives can be analysed too. */
function samplesFromTripCsv(text){
  const [head, ...rows] = String(text).trim().split(/\r?\n/), cols = head.split(',');
  if (!['t','turbine','output'].every(c => cols.includes(c))) return null;
  const num = v => v === '' || v == null || !Number.isFinite(+v) ? null : +v;
  return rows.map(r => { const c = r.split(','), get = k => cols.includes(k) ? num(c[cols.indexOf(k)]) : null;
    return {ms:Date.parse(c[cols.indexOf('t')]), turbine:get('turbine'), output:get('output'), speed:get('speed'), atf:get('atf'),
      volts:get('volts'), load:get('load'), coolant:get('coolant'), pedal:null}; })
    .filter(s => Number.isFinite(s.ms) && s.turbine != null && s.output != null);
}
