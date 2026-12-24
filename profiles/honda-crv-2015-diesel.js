/* Vehicle profile: 2015 Honda CR-V 1.6 i-DTEC, AWD, 9-speed automatic (ZF 9HP48). Ireland.
   Everything Honda-specific lives here: decoded gearbox data (22 3083 / 3087), gear from shaft-speed ratio,
   the ATF service mode and the gearbox live card. Proven on the car — see docs/vehicles/crv/findings.md.
   Low-gear shift test: core/shifts.js does the timing. Read-only: only 01/09 PIDs and 22 3083 / 22 3087 are requested. */
(() => {
'use strict';

/* ---------- Parsers (pure; tested in tests/parsers.test.js) ---------- */
// Honda gearbox blocks (found by discovery, CR-V 1.6 i-DTEC 9-speed)
const ZF9 = [4.70, 2.84, 1.91, 1.38, 1.00, 0.81, 0.70, 0.58, 0.48];
function parseGb3083(h){
  const b = (h||'').match(/../g)?.map(x=>parseInt(x,16)) || [];
  if (b.length < 16) return null;
  return {speed:b[4]*256+b[5], turbine:b[10]*256+b[11], output:b[12]*256+b[13], atf:b[14]-40, volts:b[15]/10};
}
function parseGb3087(h){
  const b = (h||'').match(/../g)?.map(x=>parseInt(x,16)) || [];
  if (b.length < 22) return null;
  return {gear:b[20], target:b[21], serial: b.slice(4,20).every(c=>c>=32&&c<127) ? String.fromCharCode(...b.slice(4,20)) : null};
}
function gearOf(a){
  if (!a) return null;
  if (a.output <= 100) return {gear:null, label:'P/N', state:'stopped'};
  const r = a.turbine / a.output, i = ZF9.reduce((b,x,k) => Math.abs(x-r) < Math.abs(ZF9[b]-r) ? k : b, 0);
  return Math.abs(ZF9[i]-r) < 0.06 ? {gear:i+1, label:String(i+1), state:'engaged', ratio:r} : {gear:null, label:'…', state:'shifting', ratio:r};
}
// Level-check phase per Honda 9-speed procedure: 32 °C, blip, then 40–46 °C window.
function svcPhaseOf(t, blipDone){
  if (t == null) return 'nodata';
  if (t > 46) return 'hot';
  if (!blipDone) return t < 32 ? 'warm' : 'blip';
  return t < 40 ? 'heat' : 'window';
}
// Shift detector: feed samples {ms, turbine, output, atf, speed}; returns a completed shift or null.
function makeShiftDetector(){
  let lastEng=null, trans=null;
  return function(smp){
    const g = gearOf(smp);
    if (!g) return null;
    if (g.state === 'engaged'){
      let done = null;
      if (trans && lastEng && g.gear !== lastEng.gear){
        done = {from:lastEng.gear, to:g.gear, start:lastEng.ms, end:smp.ms, dur:(smp.ms-lastEng.ms)/1000,
                flare: Math.max(0, trans.maxTurb - lastEng.turbine), atf:lastEng.atf, speed:lastEng.speed, turbAtStart:lastEng.turbine};
      }
      lastEng = {gear:g.gear, ms:smp.ms, turbine:smp.turbine, atf:smp.atf, speed:smp.speed}; trans = null;
      return done;
    }
    if (g.state === 'shifting' && lastEng){ trans ||= {maxTurb:smp.turbine}; trans.maxTurb = Math.max(trans.maxTurb, smp.turbine); }
    if (g.state === 'stopped'){ lastEng=null; trans=null; }
    return null;
  };
}

/* ---------- Drive dashboard tile ---------- */
// Gearbox oil temperature from block 3083 (the profile's sample() each update), with Honda's guidance limits.
const ATF_TILE = {id:'tAtf', key:'atf', label:'Gearbox oil', unit:'°C',
  value: c => c.a?.atf ?? null, frac: v => (v-20)/100,
  level: v => v>=115 ? 'bad' : v>=100 ? 'warn' : null,
  warn: v => v>=115 ? `Gearbox oil ${v} °C — ease off` : null};

/* ---------- Shared reads ---------- */
async function read3083(){ try { return parseGb3083(positives(await command('223083', 2500),'22','3083')['1E']); } catch(e){ return null; } }

/* ---------- Gearbox live card ---------- */
/* ---------- Gearbox live ---------- */
let gbReading=false;
async function gbStart(){
  if (busy) return;
  stopLive(); busy=true; gbReading=true; setButtons();
  $('gbLive').classList.add('hidden'); $('gbStop').classList.remove('hidden');
  log('Gearbox readings started');
  try {
    while (gbReading && connected()){
      let a=null, g=null;
      try { a = parseGb3083(positives(await command('223083', 2500),'22','3083')['1E']); } catch(e){}
      try { g = parseGb3087(positives(await command('223087', 2500),'22','3087')['1E']); } catch(e){}
      // Gear is derived from the measured turbine/output ratio (validated against ZF 9HP ratios on two drives).
      // Block 3087 bytes 20-21 tracked gear on one drive but stayed at 02 F8 on another, so it is shown only as a raw status code.
      if (a){
        if (a.output > 100){
          const r = a.turbine / a.output, i = ZF9.reduce((b,x,k) => Math.abs(x-r) < Math.abs(ZF9[b]-r) ? k : b, 0);
          if (Math.abs(ZF9[i]-r) < 0.06){ $('gbGear').textContent = String(i+1); $('gbGearNote').innerHTML = '<span class="ok">Engaged (from shaft speeds)</span>'; }
          else { $('gbGear').textContent = '…'; $('gbGearNote').innerHTML = '<span class="warn">Shifting</span>'; }
        } else { $('gbGear').textContent = '—'; $('gbGearNote').textContent = 'Stationary / P / N'; }
      }
      if (g) $('gbGearNote').innerHTML += ` <span class="na">· status ${g.gear.toString(16).toUpperCase().padStart(2,'0')} ${g.target.toString(16).toUpperCase().padStart(2,'0')}</span>`;
      if (a){
        $('gbAtf').textContent = a.atf;
        $('gbAtfNote').innerHTML = a.atf < 40 ? 'Cold' : a.atf <= 95 ? '<span class="ok">Normal range</span>' : a.atf <= 110 ? '<span class="warn">Warm — heavy use</span>' : '<span class="bad">Hot</span>';
        $('gbTurb').textContent = a.turbine; $('gbOut').textContent = a.output; $('gbSpd').textContent = a.speed;
        $('gbVolt').textContent = `System voltage ${a.volts.toFixed(1)} V`;
        if (a.output > 100){
          const r = a.turbine / a.output, near = ZF9.reduce((best,x,i) => Math.abs(x-r) < Math.abs(ZF9[best]-r) ? i : best, 0);
          $('gbRatio').textContent = r.toFixed(2);
          $('gbRatioNote').innerHTML = Math.abs(ZF9[near]-r) < 0.05 ? `<span class="ok">Matches ${near+1}${['st','nd','rd'][near]||'th'} (${ZF9[near]})</span>` : '<span class="warn">Between ratios — shifting or converter slip</span>';
        } else { $('gbRatio').textContent = '—'; $('gbRatioNote').textContent = 'Stationary'; }
      }
      await delay(400);
    }
  } finally {
    gbReading=false; busy=false; setButtons();
    $('gbLive').classList.remove('hidden'); $('gbStop').classList.add('hidden');
    log('Gearbox readings stopped');
  }
}

/* ---------- ATF service mode ---------- */
/* ---------- ATF service mode ---------- */
let svcRec=null, svcRunning=false;
function loadValidation(){ try { return JSON.parse(localStorage.getItem('crv-atf-validation')||'null'); } catch(e){ return null; } }
function showValidation(v){
  if (!v){ $('coldOut').innerHTML=''; return; }
  const cls = v.pass ? 'ok' : 'warn';
  $('coldOut').innerHTML = `<div class="code"><b>${new Date(v.at).toLocaleString()}</b><br>ATF ${v.atf} °C · Coolant ${v.coolant} °C · Intake air ${v.iat} °C<br><span class="${cls}">${v.pass ? 'Readings agree — ATF value validated for the level check.' : 'Readings disagree by more than expected. Either the car was not fully cold, or the ATF byte is not what we think — use an IR thermometer on the sump as a cross-check.'}</span></div>`;
}
async function coldCheck(){
  await withBusy(async () => {
    $('coldOut').innerHTML = '<div class="empty">Reading…</div>';
    const c = await pid1('05'), i = await pid1('0F'), a = await read3083();
    if (!c || !i || !a){ $('coldOut').innerHTML = '<div class="empty">Could not read all three values — is the engine running and the gearbox ECU answering?</div>'; return; }
    const v = {at:new Date().toISOString(), atf:a.atf, coolant:c[0]-40, iat:i[0]-40};
    v.pass = Math.abs(v.atf - v.coolant) <= 4 && Math.abs(v.atf - v.iat) <= 6;
    try { localStorage.setItem('crv-atf-validation', JSON.stringify(v)); } catch(e){}
    showValidation(v); log(`ATF cold check: ATF ${v.atf}, coolant ${v.coolant}, IAT ${v.iat} → ${v.pass?'PASS':'CHECK'}`);
  });
}
function svcLog(text){
  const el = $('svLog'), t = svcRec ? fmtTime(Date.now()-svcRec.t0) : '';
  el.textContent += (el.textContent?'\n':'') + `[${t}] ${text}`; el.scrollTop = el.scrollHeight;
}
function svcEvent(text){
  if (!svcRec) return;
  const last = svcRec.samples[svcRec.samples.length-1];
  svcRec.events.push({t:new Date().toISOString(), atf:last?.atf ?? null, event:text});
  svcLog(`${text}${last?` @ ${last.atf} °C`:''}`);
}
const PHASES = {
  nodata:['ph-grey','Waiting for gearbox data…'],
  warm:['ph-grey','Engine running in P, car level. Waiting for ATF to reach 32 °C.'],
  blip:['ph-blue','Raise engine to 2,000 rpm for about 5 seconds, then release.'],
  heat:['ph-amber','Warming to 40 °C — get ready at the level plug.'],
  window:['ph-green','REMOVE LEVEL PLUG NOW — keep engine running. Refit when it just drips.'],
  hot:['ph-red','Above 46 °C — refit plug, switch engine off, let it cool, then Restart guide.']
};
async function svcStart(){
  if (busy) return;
  audioInit(); stopLive(); busy=true; svcRunning=true; setButtons();
  svcRec = {tool:`OBD Workshop v${VERSION}`, startedAt:new Date().toISOString(), t0:Date.now(), validation:loadValidation(), blipDone:false, samples:[], events:[]};
  $('svLog').textContent=''; $('svc').classList.remove('hidden'); keepAwake(true);
  svcLog('Guide started'); if (!svcRec.validation?.pass) svcLog('Note: ATF reading not yet validated by a cold-start check');
  let phase=null, blipSince=null;
  try {
    while (svcRunning && connected()){
      const a = await read3083(), r = await pid1('0C'), c = await pid1('05');
      const rpm = r ? Math.round((r[0]*256+r[1])/4) : null, t = a ? a.atf : null;
      if (rpm != null) $('svR').textContent = rpm;
      if (c) $('svC').textContent = (c[0]-40)+'°';
      const g = gearOf(a); if (g) $('svG').textContent = g.label;
      $('svE').textContent = fmtTime(Date.now()-svcRec.t0);
      if (t != null){
        $('svT').textContent = t;
        $('svMark').style.left = Math.max(0, Math.min(100, (t-20)*2.5)) + '%';
        svcRec.samples.push({t:new Date().toISOString(), atf:t, rpm, coolant:c?c[0]-40:null});
      }
      if (svcPhaseOf(t, svcRec.blipDone) === 'blip' && rpm != null){
        if (rpm >= 1800){ blipSince ??= Date.now(); if (Date.now()-blipSince >= 4000){ svcRec.blipDone = true; svcEvent('Blip to 2,000 rpm detected'); } }
        else blipSince = null;
      }
      const ph = svcPhaseOf(t, svcRec.blipDone);
      if (ph !== phase){
        phase = ph; const [cls, msg] = PHASES[ph];
        $('svPhase').className = 'phase ' + cls; $('svPhase').textContent = msg;
        if (ph === 'blip') beep(660, 200, 1);
        if (ph === 'window') beep(1046, 220, 2);
        if (ph === 'hot') beep(330, 350, 3);
        if (ph !== 'nodata') svcLog(`Stage: ${msg}`);
      }
      await delay(500);
    }
  } finally {
    svcRunning=false; busy=false; setButtons(); keepAwake(false);
    $('svc').classList.add('hidden');
    if (svcRec){ svcRec.finishedAt = new Date().toISOString(); $('svcDl').classList.remove('hidden'); log(`ATF service guide finished · ${svcRec.samples.length} samples, ${svcRec.events.length} events`); }
  }
}

/* ---------- Low-gear shift test ----------
   Reads block 3083 as fast as the adapter allows and almost nothing else, because the time between replies is what
   limits how well a shift can be timed. Pedal, load and coolant are read in between, never while a shift is under way.
   Timing and verdicts are pure functions in core/shifts.js. */
// Warm shift times (s) from 171 shifts on 17 Dec 2026 (findings.md). 1→2: slowest warm shift was 1.4 s. The others had
// only a median recorded, so their limits use the same proportion (×1.57) until this car's own history replaces them.
const WARM_SHIFTS = {'1>2':{typical:0.89, slow:1.40}, '2>3':{typical:0.65, slow:1.02}, '3>4':{typical:0.54, slow:0.85},
  '4>5':{typical:0.52, slow:0.82}, '3>2':{typical:1.10, slow:1.73}};
const SHIFT_TARGET = 5, ST_FORMAT = 'crv-shift-test/1', ST_HISTORY = 'crv-shift-history', ST_LAST = 'crv-shift-last';
const ST_FIELDS = ['ms','turbine','output','speed','atf','volts','pedal','load','coolant'];
// What the driver should do now, from the oil temperature and the 1→2 shifts captured so far.
function shiftTestStage({startAtf, atf, cold, warm}){
  if (atf == null) return {id:'nodata', cls:'ph-grey', msg:'Waiting for gearbox data…'};
  if (warm >= SHIFT_TARGET && (cold >= SHIFT_TARGET || atf >= 25)) return {id:'done', cls:'ph-green', msg: cold >= 3 ? 'All done. Park safely, then tap Finish.' : 'Warm shifts done. Park safely, then tap Finish.'};
  if (atf < 25) return cold < SHIFT_TARGET
    ? {id:'cold', cls:'ph-blue', msg:`Cold shifts: ${cold} of ${SHIFT_TARGET}. From each stop, pull away gently and steadily into 3rd.`}
    : {id:'coldDone', cls:'ph-amber', msg:'Cold shifts done. Keep driving normally while the oil warms up.'};
  if (atf < 40) return {id:'warming', cls:'ph-amber', msg:`Oil at ${atf} °C. Keep driving normally until it reaches 40 °C.`};
  return {id:'warm', cls:'ph-blue', msg:`Warm shifts: ${warm} of ${SHIFT_TARGET}. Pull away the same gentle way as before.${startAtf >= 25 ? ' (Not a cold start.)' : ''}`};
}
const stStore = {
  get(k){ try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch(e){ return null; } },
  set(k, v){ try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch(e){ return false; } }
};
const stPack = samples => samples.map(s => ST_FIELDS.map(k => s[k] ?? null));
const stUnpack = rows => rows.map(r => Object.fromEntries(ST_FIELDS.map((k,i) => [k, r[i]])));
let stRun=null, stRunning=false;
async function stStart(){
  if (busy) return;
  audioInit(); stopLive(); busy=true; stRunning=true; setButtons();
  const run = stRun = {format:ST_FORMAT, tool:`OBD Workshop v${VERSION}`, replay:transport?.kind === 'replay', startedAt:new Date().toISOString(), samples:[], shifts:[], slips:[]};
  const tracker = makeShiftTracker(ZF9), t0 = Date.now(), extra = {pedal:null, load:null, coolant:null};
  const parked = ['49','05','04'], moving = ['49','04','49','05'];
  let n=0, k=0, stage=null, startAtf=null, pedalRest=null, rate='';
  $('st').classList.remove('hidden'); $('stBig').textContent='—'; $('stList').textContent='No shifts yet.'; keepAwake(true);
  log('Low-gear shift test started');
  try {
    while (stRunning && connected()){
      const a = await read3083(), ms = lastCmdAt;            // when the request went out: steadier than when the reply was handled
      if (a){
        const s = {ms, ...a, ...extra};
        startAtf ??= a.atf;
        if (run.samples.length < 40000) run.samples.push(s);
        const x = tracker.push(s);
        if (x){ run.shifts.push(x); stShowShifts(run.shifts); }
      }
      n++;
      // One other reading for every five gearbox readings: none while a shift is under way, or likely soon (revs up in 1st or 2nd).
      const soon = a && tracker.gear() <= 2 && a.output >= 80 && a.turbine > 1200;
      if (n % 5 === 0 && !tracker.shifting() && !soon){
        const list = a?.output ? moving : parked, pid = list[k++ % list.length], b = await pid1(pid);
        if (b && pid === '49'){ const v = Math.round(b[0]*1000/255)/10; pedalRest = Math.min(pedalRest ?? v, v); extra.pedal = Math.round((v-pedalRest)*10)/10; }
        if (b && pid === '04') extra.load = Math.round(b[0]*100/255);
        if (b && pid === '05') extra.coolant = b[0]-40;
      }
      const m = run.samples; if (n % 10 === 0 && m.length > 20) rate = (20000/(m[m.length-1].ms-m[m.length-21].ms)).toFixed(1);
      const one2 = run.shifts.filter(x => x.from === 1 && x.to === 2 && x.quality !== 'rough'), count = id => one2.filter(x => shiftBand(x.atf) === id).length;
      const st = shiftTestStage({startAtf, atf:a ? a.atf : m[m.length-1]?.atf ?? null, cold:count('cold'), warm:count('warm')});
      if (st.id !== stage){ if (stage && stage !== 'nodata') beep(st.id === 'done' ? 1046 : 660, 200, st.id === 'done' ? 2 : 1); stage = st.id; }
      $('stPhase').className = 'phase ' + st.cls; $('stPhase').textContent = st.msg;
      if (a){ $('stGear').textContent = a.output < 80 ? '—' : tracker.gear() ?? '…'; $('stAtf').textContent = a.atf + '°'; $('stVolt').textContent = a.volts.toFixed(1); }
      $('stRate').textContent = rate || '—';
      $('stRec').textContent = `● REC ${fmtTime(Date.now()-t0)} · ${run.shifts.length} shifts${run.replay ? ' · REPLAY' : ''}`;
    }
  } finally {
    stRunning=false; busy=false; setButtons(); keepAwake(false); $('st').classList.add('hidden');
    run.finishedAt = new Date().toISOString(); run.slips = tracker.slips;
    log(`Low-gear shift test finished · ${run.samples.length} readings, ${run.shifts.length} shifts`);
    stReport(run);                                           // judged against earlier drives, so before this one joins them
    if (!run.replay && run.samples.length){
      if (!stStore.set(ST_LAST, stFile(run))) log('This shift test is too big to keep in the browser: download the file before closing the page');
      stRemember(run);
    }
  }
}
function stShowShifts(shifts){
  const one2 = shifts.filter(x => x.from === 1 && x.to === 2), x = one2[one2.length-1];
  if (x) $('stBig').textContent = x.dur.toFixed(2);
  $('stList').textContent = shifts.slice(-5).reverse().map(y => `${y.from}→${y.to} ${y.dur.toFixed(2)} s`).join('   ·   ');
}
const stFile = run => ({...run, fields:ST_FIELDS, samples:stPack(run.samples)});
const stFileText = run => JSON.stringify(stFile(run));
// Warm and cold shifts from real drives, kept in this browser so later tests are compared with this car's own figures.
function stRemember(run){
  const old = (stStore.get(ST_HISTORY) || []).filter(x => x.run !== run.startedAt);
  const add = run.shifts.filter(x => x.quality !== 'rough' && Math.max(x.from, x.to) <= 5).map(({from,to,dur,atf,quality}) => ({run:run.startedAt, from, to, dur, atf, quality}));
  stStore.set(ST_HISTORY, [...old, ...add].slice(-3000));
}
// 1→2 time against gearbox oil temperature: one dot per shift.
function stChart(run, history, ref){
  const now = run.shifts.filter(x => x.from === 1 && x.to === 2 && x.quality !== 'rough' && x.atf != null);
  const old = history.filter(x => x.from === 1 && x.to === 2 && x.atf != null);
  if (!now.length) return '';
  const xs = [...now, ...old].map(x => x.atf), x0 = Math.min(0, ...xs), x1 = Math.max(60, ...xs), y1 = Math.max(1.6, ...[...now, ...old].map(x => x.dur))*1.05;
  const X = v => (44 + (v-x0)/(x1-x0)*580).toFixed(1), Y = v => (210 - v/y1*190).toFixed(1);
  const xt = []; for (let v=Math.ceil(x0/20)*20; v<=x1; v+=20) xt.push(v);
  const yt = []; for (let v=0; v<=y1; v+=y1 > 3 ? 1 : 0.5) yt.push(v);
  return `<h3>Each 1→2 shift against oil temperature</h3><svg id="stChart" viewBox="0 0 640 250" role="img" aria-label="1 to 2 shift time against gearbox oil temperature" style="width:100%;max-width:760px;display:block;font:13px system-ui">
${yt.map(v => `<line x1="44" x2="624" y1="${Y(v)}" y2="${Y(v)}" stroke="#2a3a47"/><text x="36" y="${+Y(v)+4}" text-anchor="end" fill="#a9bac5">${v.toFixed(1)}</text>`).join('')}
${xt.map(v => `<text x="${X(v)}" y="228" text-anchor="middle" fill="#a9bac5">${v}</text>`).join('')}
<text x="624" y="246" text-anchor="end" fill="#a9bac5">Gearbox oil, °C</text><text x="4" y="12" fill="#a9bac5">Seconds</text>
${ref ? `<line x1="44" x2="624" y1="${Y(ref.slow)}" y2="${Y(ref.slow)}" stroke="#a9bac5" stroke-dasharray="5 4"/><text x="624" y="${+Y(ref.slow)+16}" text-anchor="end" fill="#edf4f7">Slow above ${ref.slow.toFixed(2)} s</text>` : ''}
${old.map(x => `<circle cx="${X(x.atf)}" cy="${Y(x.dur)}" r="4" fill="none" stroke="#8a9ba6" stroke-width="1.5"/>`).join('')}
${now.map(x => `<circle cx="${X(x.atf)}" cy="${Y(x.dur)}" r="5" fill="#85bdff" stroke="#17232e" stroke-width="2"/><circle cx="${X(x.atf)}" cy="${Y(x.dur)}" r="14" fill="transparent" data-shift="${run.shifts.indexOf(x)}"><title>${stDescribe(x)}</title></circle>`).join('')}
</svg><p class="small"><span style="color:#85bdff">●</span> this drive${old.length ? ' &nbsp; ○ earlier drives' : ''}. Tap a dot for its details.</p><p id="stPick" class="small"></p>`;
}
const stDescribe = x => `${x.from}→${x.to}: ${x.dur.toFixed(2)} s (at least ${x.min.toFixed(2)} s)${x.slide != null ? `, ratio slide ${x.slide.toFixed(2)} s` : ''}, flare ${x.flare} rpm, shifted at ${x.shiftRpm} rpm and ${x.speed ?? '?'} km/h, oil ${x.atf ?? '?'} °C${x.pedal != null ? `, pedal ${Math.round(x.pedal)} %` : ''}${x.quality === 'rough' ? ' — timing rough, not used' : ''}`;
function stReport(run){
  stRun = run;
  const history = (stStore.get(ST_HISTORY) || []).filter(x => x.run !== run.startedAt);
  const sum = summariseShifts(run.shifts, history, WARM_SHIFTS), row12 = sum.find(r => r.from === 1 && r.to === 2);
  const f = v => v == null ? '—' : v.toFixed(2), atfs = run.samples.map(s => s.atf).filter(Number.isFinite);
  const lines = run.shifts.length ? judgeShift(sum, 1, 2) : [{level:'na', text:'No gear changes were recorded. Drive with the test running, then tap Finish.'}];
  for (const r of sum) if (r.slow && !(r.from === 1 && r.to === 2)) lines.push({level:'warn', text:`${r.from}→${r.to}: ${r.slow} of ${r.all.n} took longer than ${r.ref.slow.toFixed(2)} s (slowest ${f(r.all.worst)} s).`});
  if (run.slips.length) lines.push({level:'warn', text:`${run.slips.length} time${run.slips.length === 1 ? '' : 's'} a low gear let go and came back without changing (longest ${Math.max(...run.slips.map(x => x.dur)).toFixed(1)} s). Can be a cancelled shift.`});
  const volts = run.samples.filter(s => s.output > 100 && s.volts > 0).map(s => s.volts), low = volts.filter(v => v < 12.8).length;
  if (volts.length) lines.push({level: low > volts.length*0.05 ? 'warn' : 'ok', text:`Voltage while moving: typically ${median(volts).toFixed(1)} V, lowest ${Math.min(...volts).toFixed(1)} V${low ? `, under 12.8 V for ${Math.max(1, Math.round(low/volts.length*100))} % of the drive` : ''}.`});
  const mark = {ok:'✓', warn:'!', bad:'!!', na:'·'};
  const cell = s => s.n ? `${f(s.dur)} s <span class="na">×${s.n}</span>` : '—';
  const slowest = run.shifts.filter(x => x.quality !== 'rough' && x.to > x.from && x.to <= 5).sort((a,b) => b.dur-a.dur).slice(0,5);
  $('stOut').innerHTML = `<h3>Result · ${esc(new Date(run.startedAt).toLocaleString('en-IE'))}${run.replay ? ' · REPLAY, not a live car' : ''}</h3>
<p class="small">${run.shifts.length} shifts${atfs.length ? `, gearbox oil ${atfs[0]} → ${atfs[atfs.length-1]} °C` : ''}.</p>
<div class="code-list">${lines.map(l => `<div class="code"><span class="${l.level}">${mark[l.level]}</span> ${esc(l.text)}</div>`).join('')}</div>
${stChart(run, history, row12?.ref)}
${sum.length ? `<h3>Typical time by oil temperature</h3><div class="tablewrap"><table><thead><tr><th>Shift</th><th>Under 25 °C</th><th>25–39 °C</th><th>40 °C and over</th><th>Slowest</th><th>Slide</th><th>Flare</th><th>Pull kept</th><th>Normal warm</th></tr></thead><tbody>${
  sum.map(r => `<tr><th>${r.from}→${r.to}</th><td>${cell(r.bands.cold)}</td><td>${cell(r.bands.warming)}</td><td>${cell(r.bands.warm)}</td><td>${f(r.all.worst)} s</td><td>${f(r.all.slide)} s</td><td>${r.all.flare == null ? '—' : Math.round(r.all.flare)+' rpm'}</td><td>${r.all.pull == null ? '—' : Math.round(r.all.pull*100)+' %'}</td><td>${r.ref ? f(r.ref.typical)+' s' : 'not known'}</td></tr>`).join('')}</tbody></table></div>
<details class="small"><summary>What the columns mean</summary><p><b>Time</b> runs from the last reading in the old gear to the first in the new one, the same way as findings.md, so it can read slightly long but never short. <b>×</b> is the number of shifts. <b>Slide</b> is how long the ratio itself takes to move across (10 % to 90 %), worked out between readings. <b>Flare</b> is how far the revs rise above the old gear: over 150 rpm suggests slip. <b>Pull kept</b> is acceleration through the shift compared with just before it. <b>Normal warm</b> comes from your own earlier warm tests once there are ${SHIFT_HISTORY_MIN} of that shift, and from the 17 Dec 2026 drive until then; for shifts other than 1→2 the slow limit is an estimate until your own figures replace it.</p></details>` : ''}
${slowest.length ? `<h3>Slowest upshifts</h3><div class="code-list">${slowest.map(x => `<div class="code small">${esc(stDescribe(x))}</div>`).join('')}</div>` : ''}`;
  $('stDl').classList.toggle('hidden', !run.samples.length);
  $('stKeep').classList.add('hidden');
}
// A shift test file, or a drive dashboard trip CSV that has the shaft speeds: analysed again with the current rules.
function stParseFile(text){
  let samples = null, run = null;
  try { const j = JSON.parse(text); if (j?.format === ST_FORMAT && Array.isArray(j.samples)){ samples = stUnpack(j.samples); run = j; } } catch(e){ samples = samplesFromTripCsv(text); }
  if (!samples?.length) return null;
  const {shifts, slips} = analyseShifts(samples, ZF9), iso = i => new Date(samples[i].ms).toISOString();
  return {format:ST_FORMAT, tool:run?.tool || 'trip CSV', replay:!!run?.replay, startedAt:run?.startedAt || iso(0), finishedAt:run?.finishedAt || iso(samples.length-1), samples, shifts, slips};
}
function stOpenFile(file){
  const fr = new FileReader();
  fr.onload = () => {
    const run = stParseFile(String(fr.result));
    if (!run){ $('stOut').innerHTML = '<div class="empty">That file has no gearbox shaft speeds. Choose a shift test file (crv-shift-test-….json) or a trip CSV (crv-trip-….csv) saved by this page.</div>'; return; }
    stReport(run); log(`Analysed ${file.name}: ${run.shifts.length} shifts`);
    $('stKeep').classList.toggle('hidden', run.replay || (stStore.get(ST_HISTORY) || []).some(x => x.run === run.startedAt));
  };
  fr.readAsText(file);
}

const cardsHtml = `
<section class="card" id="jobShift"><h2>Low-gear shift test</h2>
<p class="small">Times every gear change, cold and then warm, to answer one question: is the 1→2 shift slow, and why? Allow 20 to 30 minutes of ordinary driving.</p>
<ol class="steps">
<li><b>Leave the car standing overnight</b>, or for at least 6 hours. The first few minutes are what matter.</li>
<li><b>Before starting off:</b> mount the tablet, start the engine, connect (top of this page) and tap <b>Start shift test</b>. Check that <b>Gearbox oil</b> on the test screen reads under 25 °C.
<div class="row"><button id="stStart" class="btn primary" disabled>Start shift test</button></div></li>
<li><b>Select D and drive.</b> From each stop, pull away with a gentle, steady pedal until the car is in 3rd. Five cold 1→2 shifts are enough. Do not touch the tablet: it counts for you and beeps when the stage changes.</li>
<li><b>Keep driving normally</b> until the oil reaches 40 °C, then pull away the same gentle way five more times. These are the warm comparison.</li>
<li><b>Park, then tap Finish.</b> The result appears below.</li>
<li><b>Tap Download shift test file.</b> It is saved in the tablet's Downloads folder; attach it in your Claude project chat.
<div class="row"><button id="stDl" class="btn primary hidden">Download shift test file</button></div></li>
</ol>
<div id="stOut" style="margin-top:12px" aria-live="polite"></div>
<details class="small"><summary>Analyse a drive you already saved</summary><p>Choose an earlier shift test file or trip CSV. No car or adapter needed. A trip CSV recorded with Shift focus on gives the best timing.</p>
<div class="row"><label class="btn">Choose a file…<input id="stFile" type="file" accept=".json,.csv,application/json,text/csv" class="hidden"></label><button id="stKeep" class="btn hidden">Use this drive for future comparisons</button></div></details>
</section>

<section class="card" id="jobAtf"><h2>Gearbox oil: check and level</h2>
<p class="small">Only needed when changing the gearbox oil. Fluid: <b>Honda ATF-Type 3.1 (08263-999-01HE)</b> or <b>ZF LifeguardFluid 9 (AA01.500.001)</b>, both listed for the 9HP48 in ZF TE-ML 11. No additives.</p>
<h3>Part 1: check the temperature reading (once)</h3>
<ol class="steps">
<li>Leave the car standing for at least 6 hours.</li>
<li>Start the engine, connect, and within the first minute tap <b>Run cold-start check</b>.</li>
<li>Gearbox oil, coolant and intake air should agree. If they do, the oil temperature can be trusted for part 2.</li>
</ol>
<div class="row"><button id="coldCheck" class="btn" disabled>Run cold-start check</button></div>
<div id="coldOut" class="code-list" style="margin-top:10px"></div>
<h3>Part 2: set the oil level (with a helper)</h3>
<ol class="steps">
<li>Raise the car so that it is <b>level</b>, on stands or a lift. Select <b>P</b>, engine running.</li>
<li>Tap <b>Start level-check guide</b> and wait for the oil to reach <b>32&nbsp;°C</b>.</li>
<li>When told, hold 2,000&nbsp;rpm for about 5 seconds.</li>
<li>Between <b>40 and 46&nbsp;°C</b> (40 is ideal), with the engine still running, remove the level plug. Refit it when the oil just drips.</li>
<li>Above 46&nbsp;°C: refit the plug, switch off, let it cool and start the guide again.</li>
</ol>
<div class="row"><button id="svcStart" class="btn primary" disabled>Start level-check guide</button><button id="svcDl" class="btn hidden">Download last service record</button></div>
</section>

<section class="card"><div class="diagline"><h2 style="margin:0">Gearbox live (Honda data)</h2><div class="row"><button id="gbLive" class="btn" disabled>Start gearbox readings</button><button id="gbStop" class="btn hidden">Stop</button></div></div>
<p class="small">Gear, gearbox oil temperature and shaft speeds as they happen. Useful for a quick look while parked or as a passenger; to time gear changes use the <b>Low-gear shift test</b>.</p>
<div class="metrics">
<div class="metric"><div class="label">Gear</div><div class="value"><span id="gbGear">—</span></div><div id="gbGearNote" class="small">Waiting</div></div>
<div class="metric"><div class="label">ATF temperature</div><div class="value"><span id="gbAtf">—</span> <span class="unit">°C</span></div><div id="gbAtfNote" class="small">Waiting</div></div>
<div class="metric"><div class="label">Ratio</div><div class="value"><span id="gbRatio">—</span></div><div id="gbRatioNote" class="small">Turbine ÷ output</div></div>
<div class="metric"><div class="label">Turbine (input)</div><div class="value"><span id="gbTurb">—</span> <span class="unit">rpm</span></div><div class="small">After torque converter</div></div>
<div class="metric"><div class="label">Output shaft</div><div class="value"><span id="gbOut">—</span> <span class="unit">rpm</span></div><div class="small">To the wheels</div></div>
<div class="metric"><div class="label">Road speed</div><div class="value"><span id="gbSpd">—</span> <span class="unit">km/h</span></div><div id="gbVolt" class="small">—</div></div>
</div></section>`;
const jobsHtml = `<a class="job" href="#jobShift"><b>Time the slow low-gear shifts</b><span>From a cold start, 20–30 min drive</span></a>
<a class="job" href="#jobAtf"><b>Check or set the gearbox oil level</b><span>Car raised and level, with a helper</span></a>`;
const overlaysHtml = `
<div id="st" class="overlay hidden">
 <div class="otop"><span class="live-dot"></span><span class="tt">Low-gear shift test</span><span id="stRec" class="small"></span><button id="stExit" class="btn">Finish</button></div>
 <div id="stPhase" class="phase ph-grey">Waiting for gearbox data…</div>
 <div class="big-temp"><span id="stBig">—</span><span style="font-size:.3em;color:var(--muted)"> s</span></div>
 <div class="small" style="text-align:center;font-size:16px">Last 1→2 shift</div>
 <div id="stList" class="phase ph-grey" style="font-weight:600">No shifts yet.</div>
 <div class="svc-foot" style="margin-top:auto"><div>Gear<b id="stGear">—</b></div><div>Gearbox oil<b id="stAtf">—</b></div><div>Voltage<b id="stVolt">—</b></div><div>Readings per second<b id="stRate">—</b></div></div>
</div><div id="svc" class="overlay hidden">
 <div class="otop"><span class="live-dot"></span><span class="tt">ATF level check · 9-speed</span><button id="svcExit" class="btn">Finish</button></div>
 <div class="big-temp"><span id="svT">—</span><span style="font-size:.3em;color:var(--muted)">°C ATF</span></div>
 <div class="tbar"><div class="win" style="left:50%;width:15%"></div><div id="svMark" class="mark" style="left:0"></div></div>
 <div class="tscale" style="position:relative;height:16px"><span style="position:absolute;left:0">20</span><span style="position:absolute;left:30%;transform:translateX(-50%)">32</span><span style="position:absolute;left:50%;transform:translateX(-50%)">40</span><span style="position:absolute;left:65%;transform:translateX(-50%)">46</span><span style="position:absolute;right:0">60 °C</span></div>
 <div id="svPhase" class="phase ph-grey">Waiting for data…</div>
 <div class="row" style="justify-content:center">
  <button class="btn" data-ev="Level plug removed">Plug out</button>
  <button class="btn" data-ev="Just dripping — plug refitted (level OK)">Dripping → refitted</button>
  <button class="btn" data-ev="Nothing came out — level low, plug refitted">Nothing came out</button>
  <button class="btn" data-ev="Fluid added via fill plug">Added fluid</button>
  <button id="svBlip" class="btn">Blip done</button>
  <button id="svRestart" class="btn">Restart guide</button>
 </div>
 <div class="svc-foot"><div>RPM<b id="svR">—</b></div><div>Gear<b id="svG">—</b></div><div>Coolant<b id="svC">—</b></div><div>Elapsed<b id="svE">0:00</b></div></div>
 <div id="svLog" class="log" style="height:110px;margin-top:10px"></div>
</div>`;

registerProfile({
  id: 'honda-crv-2015-diesel',
  name: 'Honda CR-V 2015 · 1.6 i-DTEC · 9-speed auto',
  short: 'CR-V',
  filePrefix: 'crv',
  vehicle: '2015 Honda CR-V 1.6 i-DTEC AWD 9-speed automatic (user provided)',
  // Honda VINs: SHS (UK-built), JHM/JHL (Japan), 2HK/5J6 (N. America); RE = CR-V model code.
  match: ({vin}) => /^(SHS|JHM|JHL|2HK|5J6)RE/.test(vin || ''),
  ecuNames: {'10':'Engine ECU (CAN ID 10)','1E':'Gearbox ECU (CAN ID 1E)','B4':'Windscreen camera (CAN ID B4)'},
  sweepPresets: `
<optgroup label="Swept 16 Dec 2026 (evening) — nothing new found">
<option value="22:3100:3FFF" selected>✓ 22 · 3100–3FFF (nothing new)</option>
<option value="21:00:FF">✓ 21 · 00–FF (not supported)</option>
<option value="22:3000:30FF">✓ 22 · 3000–30FF (300D, 3080–309F)</option>
</optgroup>
<optgroup label="Already swept 16 Dec 2026">
<option value="22:F180:F19F">✓ 22 · F180–F19F (identification — found F181, F190)</option>
<option value="22:1000:10FF">✓ 22 · 1000–10FF (nothing found)</option>
<option value="22:2000:20FF">✓ 22 · 2000–20FF (nothing found)</option>
<option value="22:4000:40FF">✓ 22 · 4000–40FF (nothing found)</option>
</optgroup>`,
  discoveryNote: '<b>Status:</b> all likely ranges are now swept. Over broadcast read requests this car exposes engine block 300D and gearbox blocks 3080–309F only.',
  jobsHtml, cardsHtml, overlaysHtml,
  buttons: ['stStart','gbLive','coldCheck','svcStart'],
  // Drive dashboard: tiles and trip CSV columns as recorded since v0.11 (tests/fixtures/crv-drive-v0.13.json).
  // Trip CSV: t,speed,gear,rpm,coolant,atf,boost_bar,volts,load,rail_bar,turbine,output
  dashboard: {
    tiles: ['coolant', ATF_TILE, 'boost', 'volts', 'load', 'rail'],
    csvExtra: ['turbine','output'],
    baroEcu: '1E',
    shiftDetector: makeShiftDetector,
    sample: async () => { const a = await read3083(); return a ? {speed:a.speed, gear:gearOf(a), atf:a.atf, volts:a.volts, turbine:a.turbine, output:a.output} : null; }
  },
  init(){
    $('stStart').addEventListener('click', stStart);
    $('stExit').addEventListener('click', () => { stRunning = false; });
    $('stDl').addEventListener('click', () => stRun && download(`crv-shift-test-${stRun.startedAt.replace(/:/g,'-').slice(0,19)}.json`, stFileText(stRun)));
    $('stFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) stOpenFile(f); e.target.value=''; });
    $('stKeep').addEventListener('click', () => { stRemember(stRun); $('stKeep').classList.add('hidden'); log('Drive added to the shift comparison history'); });
    $('stOut').addEventListener('click', e => { const i = e.target?.dataset?.shift; if (i != null && stRun?.shifts[i]) $('stPick').textContent = stDescribe(stRun.shifts[i]); });
    const kept = stStore.get(ST_LAST), keptRun = kept && stParseFile(JSON.stringify(kept)); if (keptRun) stReport(keptRun);
    $('gbLive').addEventListener('click', gbStart);
    $('gbStop').addEventListener('click', () => { gbReading = false; });
    $('coldCheck').addEventListener('click', coldCheck);
    $('svcStart').addEventListener('click', svcStart);
    $('svcExit').addEventListener('click', () => { svcRunning = false; });
    $('svBlip').addEventListener('click', () => { if (svcRec && !svcRec.blipDone){ svcRec.blipDone = true; svcEvent('Blip confirmed manually'); } });
    $('svRestart').addEventListener('click', () => { if (svcRec){ svcRec.blipDone = false; svcEvent('Guide restarted'); } });
    document.querySelectorAll('#svc [data-ev]').forEach(b => b.addEventListener('click', () => svcEvent(b.dataset.ev)));
    $('svcDl').addEventListener('click', () => svcRec && download(`crv-atf-service-${stamp()}.json`, JSON.stringify(svcRec, null, 2)));
    document.addEventListener('visibilitychange', () => { if (!document.hidden && (svcRunning || stRunning)) keepAwake(true); });
    showValidation(loadValidation());
  },
  stop(){ gbReading = false; svcRunning = false; stRunning = false; },
  parsers: {ZF9, parseGb3083, parseGb3087, gearOf, svcPhaseOf, makeShiftDetector, WARM_SHIFTS, shiftTestStage, stParseFile}
});
})();
