/* OBD Workshop — core app: standard OBD cards (live, codes, readiness, survey), manufacturer-data
   discovery, read-only console, drive dashboard, profile selection, replay and session saving.
   Vehicle-specific features come from the active profile (profiles/*.js). */
'use strict';
const VERSION = '0.17';
let reading=false, loopTimer=null, busy=false, lastRpm=0, surveyReport=null;

const setStatus = (s,on=false) => { $('status').textContent=s; $('dot').classList.toggle('live',on); };
const connected = () => !!(transport && transport.isOpen());
function setButtons(){
  const on = connected();
  $('connect').classList.toggle('hidden', on);
  $('connectAll').classList.toggle('hidden', on);
  $('connectSerial').classList.toggle('hidden', on);
  $('disconnect').classList.toggle('hidden', !on);
  for (const id of ['live','openDrive','scan','ready','survey','probeId','sweep','watch','csend', ...(activeProfile?.buttons || [])]) if ($(id)) $(id).disabled = !on || busy;
  $('replayBox').classList.toggle('hidden', on);
  $('connectHelp').classList.toggle('hidden', on);
  $('jobsHint').textContent = on ? 'Tap a job to go to its steps.' : 'Connect first, then tap a job to go to its steps. Jobs made for your car appear once it is recognised.';
}

/* ---------- Live data ---------- */
async function poll(){
  await targetEcu(engineEcu());
  try {
    const p = payload(await command('010C'),'410C'); if (!p || p.length<4) throw 0;
    lastRpm = Math.round((parseInt(p.slice(0,2),16)*256 + parseInt(p.slice(2,4),16))/4);
    $('rpm').textContent = lastRpm; $('rpmNote').textContent = lastRpm>300 ? 'Engine running' : 'Engine off';
  } catch(e){ $('rpmNote').textContent='RPM unavailable'; }
  try {
    const p = payload(await command('0105'),'4105'); if (!p || p.length<2) throw 0;
    const t = parseInt(p.slice(0,2),16)-40;
    $('temp').textContent = t; $('tempNote').textContent = t>=80 ? 'At operating temperature' : 'Warming up';
  } catch(e){ $('tempNote').textContent='Coolant unavailable'; }
  try {
    const m = clean(await command('ATRV')).match(/(\d+(?:\.\d+)?)\s*V/i); if (!m) throw 0;
    const v = parseFloat(m[1]); $('volt').textContent = v.toFixed(1);
    let note, cls;
    if (lastRpm>300){ if (v<13.2){note='Low for charging';cls='warn'} else if (v>14.9){note='High — check regulator';cls='bad'} else {note='Charging normally';cls='ok'} }
    else { if (v<12.0){note='Battery low';cls='bad'} else if (v<12.4){note='Battery part-charged';cls='warn'} else {note='Battery healthy at rest';cls='ok'} }
    $('voltNote').innerHTML = `<span class="${cls}">${note}</span>`;
  } catch(e){ $('voltNote').textContent='Voltage unavailable'; }
}
async function startLive(){
  if (reading || busy) return; reading=true;
  $('live').classList.add('hidden'); $('stop').classList.remove('hidden'); log('Live readings started');
  while (reading && connected()){ await poll(); if (reading) await new Promise(r => loopTimer=setTimeout(r,1200)); }
}
function stopLive(){
  if (reading) log('Live readings stopped');
  reading=false; if (loopTimer) clearTimeout(loopTimer);
  $('live').classList.remove('hidden'); $('stop').classList.add('hidden');
}

/* ---------- Fault codes ---------- */
const DTC_SVCS = [['03','43','Stored'],['07','47','Pending'],['0A','4A','Permanent']];
async function readDtcs(ecu){
  await targetEcu(ecu);
  const res = {};
  for (const [svc,marker,label] of DTC_SVCS){
    try { const raw = await command(svc, 6000); res[label] = {raw:clean(raw), codes:parseDtcs(raw, marker)}; }
    catch(e){ res[label] = {error:e.message, codes:null}; }
  }
  return res;
}
async function withBusy(fn){
  if (busy) return; stopLive(); busy=true; setButtons();
  try { await fn(); } finally { busy=false; setButtons(); try { await targetEcu(engineEcu()); } catch(e){} }
}
function renderDtcBlock(ecu, res){
  const answered = Object.values(res).some(r => r.codes !== null);
  if (!answered) return `<div class="code"><b>${esc(ecuName(ecu))}</b> <span class="na">No reply to generic code requests (this module may not support them).</span></div>`;
  const items = [];
  for (const [label, r] of Object.entries(res)){
    if (r.codes === null) { items.push(`<span class="na">${label}: no reply</span>`); continue; }
    items.push(r.codes.length ? `<span class="warn">${label}: ${r.codes.map(esc).join(', ')}</span>` : `<span class="ok">${label}: none</span>`);
  }
  return `<div class="code"><b>${esc(ecuName(ecu))}</b><br>${items.join(' · ')}</div>`;
}
async function scanCodes(){
  await withBusy(async () => {
    const box=$('codes'); box.className='empty'; box.textContent='Scanning…';
    const blocks=[];
    for (const ecu of ecuList(true)){
      try { const res = await readDtcs(ecu); blocks.push(renderDtcBlock(ecu,res));
        log(`Codes ${ecu}: ` + Object.entries(res).map(([k,v]) => `${k}=${v.codes===null?'n/a':(v.codes.join(',')||'none')}`).join(' '));
      } catch(e){ blocks.push(`<div class="code"><b>${esc(ecuName(ecu))}</b> <span class="bad">Scan failed: ${esc(e.message)}</span></div>`); }
    }
    box.className='code-list'; box.innerHTML=blocks.join('');
  });
}

/* ---------- Readiness ---------- */
function renderReadiness(r){
  if (!r) return '<div class="empty">No readiness data returned.</div>';
  const mon = r.monitors.map(m => {
    const s = !m.supported ? '<span class="na">Not supported</span>' : m.complete ? '<span class="ok">Complete</span>' : '<span class="warn">Not complete</span>';
    return `<div><span>${esc(m.name)}</span>${s}</div>`;
  }).join('');
  const incomplete = r.monitors.filter(m => m.supported && !m.complete).length;
  return `<div class="code-list"><div class="code">MIL (check-engine light): ${r.mil?'<span class="bad">ON</span>':'<span class="ok">Off</span>'} · Confirmed codes: ${r.dtcCount} · Engine type: ${r.ignition} ignition · ${incomplete?`<span class="warn">${incomplete} monitor(s) not yet complete</span>`:'<span class="ok">All supported monitors complete</span>'}</div><div class="mon">${mon}</div></div>`;
}
async function readReadiness(){
  await withBusy(async () => {
    const box=$('readiness'); box.className='empty'; box.textContent='Reading…';
    try {
      await targetEcu(engineEcu());
      const p = payload(await command('0101', 6000), '4101');
      const r = decodeReadiness(p && p.slice(0,8));
      box.className=''; box.innerHTML = renderReadiness(r);
      if (r) log(`Readiness: MIL ${r.mil?'on':'off'}, ${r.dtcCount} codes, incomplete: ${r.monitors.filter(m=>m.supported&&!m.complete).map(m=>m.name).join(', ')||'none'}`);
    } catch(e){ box.className='empty'; box.textContent=`Read failed: ${e.message}`; }
  });
}

/* ---------- Capability survey ---------- */
async function runSurvey(){
  await withBusy(async () => {
    const includeId = $('includeIdentity').checked;
    surveyReport = {
      tool:`OBD Workshop v${VERSION}`, createdAt:new Date().toISOString(),
      vehicle: activeProfile?.vehicle || 'Not identified', profile: activeProfile?.id || null,
      adapter:{name:adapterName, link:bleInfo},
      addressing: 'functional broadcast, headers on, replies split by CAN source', respondingEcus: respondingEcus.slice(),
      identityIncluded: includeId,
      scope:'Read-only generic OBD survey. Does not enumerate manufacturer (service 22) data.',
      ecus:{}, results:[]
    };
    $('download').classList.add('hidden'); $('surveySummary').innerHTML='';
    const status = s => { $('surveyStatus').textContent = s; };
    const record = async (ecu, kind, cmd, identifying=false, timeout=6500) => {
      const item = {ecu, kind, command:cmd}; let raw='';
      try {
        raw = await command(cmd, timeout);
        if (identifying && !includeId){ item.response='[redacted by user setting]'; item.redactedByUser=true; }
        else item.response = clean(raw);
        log(`[${ecu}] ${cmd} → ${identifying&&!includeId ? '[redacted]' : (clean(raw).slice(0,90)||'(no data)')}`);
      } catch(e){ item.error=e.message; log(`[${ecu}] ${cmd} → ERROR: ${e.message}`); }
      surveyReport.results.push(item); return raw;
    };
    const chainSupport = async (ecu, svc) => {
      const ids=[]; let base=0;
      for (let b=0;b<8;b++){
        const pid = hex2(base), raw = await record(ecu, `supported-${svc}`, svc+pid);
        const bm = bitmap(payload(raw, respOf(svc)+pid), base);
        if (!bm) break;
        ids.push(...bm.ids);
        if (!bm.more) break;
        base += 32;
      }
      return ids;
    };
    try {
      status('Surveying adapter…');
      for (const c of ['ATI','AT@1','ATDP','ATDPN','ATRV']) await record('adapter','adapter',c);
      for (const ecu of ecuList($('surveyGearbox').checked)){
        status(`Surveying ${ecuName(ecu)}…`);
        try { await targetEcu(ecu); } catch(e){ log(`Could not address ${ecu}: ${e.message}`); continue; }
        const e = {name:ecuName(ecu)};
        e.service01 = (await chainSupport(ecu,'01')).map(n => '01'+hex2(n));
        e.values = {};
        for (const pid of e.service01){
          const n = parseInt(pid.slice(2),16);
          const raw = await record(ecu,'current-pid-value',pid);
          e.values[pid] = decodePid(n, payload(raw,'41'+hex2(n)));
        }
        e.readiness = e.values['0101']?.value || null;
        if (e.readiness && ecu !== engineEcu()) e.readiness.ignition = 'not reported (non-engine module)';
        await record(ecu,'freeze-frame-supported-pids','020000');
        await record(ecu,'freeze-frame-dtc','020200');
        e.service06 = (await chainSupport(ecu,'06')).map(n => hex2(n));
        e.monitorTests = [];
        for (const mid of e.service06){ const raw = await record(ecu,'monitor-test-result','06'+mid); const t = parseMode06(hexFor(raw)); if (t) e.monitorTests.push(...t.map(x => ({...x, name:MID_NAMES[x.mid]||('MID '+x.mid)}))); }
        e.service09 = (await chainSupport(ecu,'09')).map(n => hex2(n));
        const info = [[0x02,'vin',true],[0x04,'calibration-id',true],[0x06,'cvn',true],[0x08,'iupr-spark',false],[0x0A,'ecu-name',false],[0x0B,'iupr-compression-ignition',false]];
        for (const [id,label,idf] of info) if (e.service09.includes(hex2(id))) await record(ecu,`vehicle-information-${label}`,'09'+hex2(id),idf);
        e.dtcs = {};
        for (const [svc,marker,label] of DTC_SVCS){ const raw = await record(ecu,'trouble-codes',svc); e.dtcs[label] = raw ? parseDtcs(raw,marker) : null; }
        surveyReport.ecus[ecu] = e;
      }
      surveyReport.finishedAt = new Date().toISOString();
      status(`Survey complete · ${surveyReport.results.length} requests recorded.`);
      log('Capability survey complete; log ready to download');
    } catch(e){
      surveyReport.finishedAt = new Date().toISOString(); surveyReport.fatalError = e.message;
      status(`Survey stopped: ${e.message}. Partial log available.`); log(`Survey stopped: ${e.message}`);
    }
    renderSurvey(); $('download').classList.remove('hidden');
  });
}
function renderSurvey(){
  if (!surveyReport) return;
  const lines = [`Adapter: ${surveyReport.adapter.name} · ${surveyReport.addressing}`];
  for (const [ecu,e] of Object.entries(surveyReport.ecus)){
    const v = e.values || {};
    const pick = pid => v[pid]?.value != null ? `${v[pid].value}${v[pid].unit?' '+v[pid].unit:''}` : null;
    const dt = Object.entries(e.dtcs||{}).map(([k,c]) => `${k}: ${c===null?'n/a':(c.length?c.join(', '):'none')}`).join(' · ');
    const facts = [['Warm-ups since codes cleared','0130'],['Distance since codes cleared','0131'],['Time since codes cleared','014E'],['Distance with MIL on','0121']]
      .map(([n,p]) => pick(p) ? `${n}: ${pick(p)}` : null).filter(Boolean).join(' · ');
    const rd = e.readiness ? `Readiness: MIL ${e.readiness.mil?'ON':'off'}; not complete: ${e.readiness.monitors.filter(m=>m.supported&&!m.complete).map(m=>m.name).join(', ')||'none'}` : 'Readiness: not reported';
    const mt = e.monitorTests||[], fails = mt.filter(t=>!t.pass);
    const mts = mt.length ? `Monitor tests: ${mt.length-fails.length}/${mt.length} pass${fails.length?' · FAIL: '+fails.map(t=>t.name+' TID '+t.tid).join(', '):''}` : '';
    lines.push(`<b>${esc(e.name)}</b><br>${mts?esc(mts)+'<br>':''}Service 01 PIDs: ${e.service01.length} · Service 06 monitor IDs: ${e.service06.length} · Service 09 types: ${esc(e.service09.join(', ')||'none')}<br>${esc(rd)}<br>${esc(dt)}${facts?'<br>'+esc(facts):''}`);
  }
  $('surveySummary').innerHTML = lines.map(x => `<div class="code">${x.startsWith('<b>')?x:esc(x)}</div>`).join('');
}
function downloadSurvey(){
  if (!surveyReport) return;
  const blob = new Blob([JSON.stringify(surveyReport,null,2)], {type:'application/json'});
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href=url; a.download=`${activeProfile?.filePrefix || 'obd'}-survey-${new Date().toISOString().replace(/:/g,'-').slice(0,19)}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* ---------- Manufacturer data discovery (read-only) ---------- */
const disc = {found:{}, samples:[], probes:[]};   // found key: ecu|svc|id
let sweepAbort=false, watching=false;
function addFound(ecu, svc, id, hex){
  const k = `${ecu}|${svc}|${id}`;
  if (!disc.found[k]) disc.found[k] = {ecu, svc, id, hex, firstSeen:new Date().toISOString()};
  else disc.found[k].hex = hex;
}
function renderFound(){
  const keys = Object.keys(disc.found).sort();
  $('found').innerHTML = keys.length ? keys.map(k => {
    const f = disc.found[k], a = asciiOf(f.hex);
    return `<label class="code" style="display:flex;gap:10px;align-items:flex-start"><input type="checkbox" data-key="${esc(k)}" style="margin-top:4px"><span><b>${esc(ecuName(f.ecu))}</b> ${esc(f.svc)} ${esc(f.id)} · ${esc(f.hex.slice(0,40))}${f.hex.length>40?'…':''}${a?` · “${esc(a)}”`:''} <span class="na" id="w-${esc(k.replace(/\|/g,'-'))}"></span></span></label>`;
  }).join('') : '<div class="empty">Nothing found yet.</div>';
  $('dlDisc').classList.toggle('hidden', !keys.length);
}
async function probeIdentity(){
  await withBusy(async () => {
    const out = $('probeOut'); out.innerHTML = '<div class="empty">Probing…</div>';
    const ids = [['F187','Part number'],['F188','ECU software number'],['F189','Software version'],['F18A','Supplier'],['F18C','Serial number'],['F190','VIN'],['F191','Hardware number'],['F197','System name'],['F19E','ODX file']];
    const byEcu = {};
    for (const [id,label] of ids){
      let raw=''; try { raw = await command('22'+id, 4000); } catch(e){ log(`22${id} → ${e.message}`); continue; }
      log(`22${id} → ${clean(raw).slice(0,90)||'(no data)'}`);
      const pos = positives(raw,'22',id), neg = negatives(raw,'22');
      disc.probes.push({id, raw:clean(raw)});
      for (const [ecu,h] of Object.entries(pos)){ (byEcu[ecu] ||= []).push(`<span class="ok">${label}: ${esc(asciiOf(h)||h)}</span>`); addFound(ecu,'22',id,h); }
      for (const [ecu,c] of Object.entries(neg)) (byEcu[ecu] ||= []).push(`<span class="na">${label}: ${esc(NRC[c]||('NRC '+c))}</span>`);
    }
    const keys = Object.keys(byEcu).sort();
    out.innerHTML = keys.length ? keys.map(e => `<div class="code"><b>${esc(ecuName(e))}</b><br>${byEcu[e].join('<br>')}</div>`).join('')
      : '<div class="empty">No module answered any service 22 request. Broadcast service 22 is not accepted on this car or adapter.</div>';
    renderFound();
  });
}
function parseRange(){
  let v = $('swRange').value;
  if (v === 'custom') v = $('swCustom').value.trim().toUpperCase();
  const m = v.match(/^(21|22):([0-9A-F]+):([0-9A-F]+)$/i);
  if (!m) throw new Error('Range must look like 22:2200:22FF or 21:00:FF');
  const svc = m[1], w = svc==='22' ? 4 : 2, a = parseInt(m[2],16), b = parseInt(m[3],16);
  if (b < a) throw new Error('End is before start');
  if (b - a > 4095) throw new Error('Keep each sweep to 4,096 IDs or fewer');
  if (b >= 16**w) throw new Error('ID too long for this service');
  return {svc, w, a, b};
}
async function runSweep(){
  let r; try { r = parseRange(); } catch(e){ $('sweepStatus').textContent = e.message; return; }
  sweepAbort=false; $('sweepStop').classList.remove('hidden');
  await withBusy(async () => {
    const total = r.b - r.a + 1; let done=0, hits=0, deadStreak=0, anyAnswer=false;
    const t0 = Date.now();
    for (let n=r.a; n<=r.b && !sweepAbort && connected(); n++){
      const id = n.toString(16).toUpperCase().padStart(r.w,'0');
      let raw=''; try { raw = await command(r.svc+id, 2500); } catch(e){ /* timeout: treat as no answer */ }
      const pos = positives(raw, r.svc, id), neg = negatives(raw, r.svc);
      for (const [ecu,h] of Object.entries(pos)){ addFound(ecu, r.svc, id, h); hits++; log(`FOUND ${ecuName(ecu)} ${r.svc}${id} → ${h.slice(0,40)}`); }
      if (Object.keys(pos).length || Object.keys(neg).some(e => neg[e] !== '11')) anyAnswer = true;
      deadStreak = (!Object.keys(pos).length && Object.values(neg).every(c => c==='11')) ? deadStreak+1 : 0;
      if (!anyAnswer && deadStreak >= 24){ $('sweepStatus').textContent = `Stopped: no module supports service ${r.svc} on broadcast (every reply was "service not supported").`; break; }
      done++;
      if (done % 4 === 0 || n === r.b){
        const rate = done / ((Date.now()-t0)/1000);
        $('sweepStatus').textContent = `Service ${r.svc} · ${id} · ${done}/${total} · found ${hits} · ${rate.toFixed(1)}/s · about ${Math.max(0,Math.round((total-done)/rate))} s left`;
        if (hits) renderFound();
      }
    }
    if (!/^Stopped/.test($('sweepStatus').textContent)) $('sweepStatus').textContent = `${sweepAbort?'Stopped':'Finished'} · ${done}/${total} checked · ${hits} found in this sweep.`;
    renderFound();
  });
  $('sweepStop').classList.add('hidden');
}
async function runWatch(){
  const keys = [...document.querySelectorAll('#found input[type=checkbox]:checked')].map(x => x.dataset.key);
  if (!keys.length){ $('sweepStatus').textContent = 'Tick at least one found ID to watch.'; return; }
  if (busy) return;
  stopLive(); busy=true; watching=true; setButtons();
  $('watch').classList.add('hidden'); $('watchStop').classList.remove('hidden');
  const first = {};
  try {
    while (watching && connected()){
      const t = new Date().toISOString();
      for (const k of keys){
        if (!watching) break;
        const f = disc.found[k];
        let raw=''; try { raw = await command(f.svc+f.id, 2500); } catch(e){ continue; }
        const h = positives(raw, f.svc, f.id)[f.ecu]; if (h == null) continue;
        const b = (h.match(/../g)||[]).map(x=>parseInt(x,16)), A=b[0], B=b[1];
        first[k] ??= h;
        const changed = h !== first[k];
        const cand = [`A=${A}`, `A−40=${A-40}`]; if (B!==undefined){ cand.push(`AB=${A*256+B}`, `AB/10=${((A*256+B)/10).toFixed(1)}`); }
        const el = document.getElementById('w-'+k.replace(/\|/g,'-'));
        if (el) el.innerHTML = `<br><span class="${changed?'warn':'na'}">now ${esc(h.slice(0,24))} · ${esc(cand.join(' · '))}${changed?' · CHANGING':''}</span>`;
        if (disc.samples.length < 20000) disc.samples.push({t, key:k, hex:h});
      }
      await delay(800);
    }
  } finally {
    watching=false; busy=false; setButtons();
    $('watch').classList.remove('hidden'); $('watchStop').classList.add('hidden'); $('dlDisc').classList.remove('hidden');
  }
}
async function consoleSend(){
  const v = $('cin').value.replace(/\s/g,'').toUpperCase(); if (!v) return;
  const out = $('cout'), put = s => { out.textContent += (out.textContent?'\n':'') + s; out.scrollTop = out.scrollHeight; };
  if (!isAllowedRequest(v)){ put(`> ${v}\nBlocked: only read-only requests are allowed here.`); return; }
  if (busy){ put('Busy — stop the current task first.'); return; }
  try {
    const raw = await command(v, 6000); put(`> ${v}\n${clean(raw)}`);
    const d = demux(raw);
    for (const [ecu,h] of Object.entries(d)){ const a = asciiOf(h.slice(6)); put(`  ${ecuName(ecu)}: ${h}${a?`  “${a}”`:''}${h.startsWith('7F')?`  (${NRC[h.slice(4,6)]||'negative response'})`:''}`); }
    const svc = v.slice(0,2);
    if (svc==='21' || svc==='22'){ const id=v.slice(2); for (const [ecu,h] of Object.entries(positives(raw,svc,id))) addFound(ecu,svc,id,h); renderFound(); }
  } catch(e){ put(`> ${v}\n${e.message}`); }
}
function downloadDiscovery(){
  const blob = new Blob([JSON.stringify({tool:`OBD Workshop v${VERSION}`, profile: activeProfile?.id || null, createdAt:new Date().toISOString(), respondingEcus, found:Object.values(disc.found), probes:disc.probes, samples:disc.samples}, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href=url; a.download=`${activeProfile?.filePrefix || 'obd'}-discovery-${new Date().toISOString().replace(/:/g,'-').slice(0,19)}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* ---------- Shared helpers for modes ---------- */
/* ---------- Shared helpers for modes ---------- */
async function pid1(pid, ecu=null, timeout=2000){
  ecu ||= engineEcu();
  let raw=''; try { raw = await command('01'+pid, timeout); } catch(e){ return null; }
  const prev = currentEcu; currentEcu = ecu; const p = payload(raw, '41'+pid); currentEcu = prev;
  return p ? p.match(/../g).map(x=>parseInt(x,16)) : null;
}
let wakeLock=null, actx=null;
async function keepAwake(on){ try { if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); else if (!on && wakeLock){ await wakeLock.release(); wakeLock=null; } } catch(e){} }
function audioInit(){ try { actx ||= new (window.AudioContext||window.webkitAudioContext)(); actx.resume?.(); } catch(e){} }
function beep(freq=880, ms=180, times=1){
  try { if (actx) for (let i=0;i<times;i++){ const o=actx.createOscillator(), g=actx.createGain(), t=actx.currentTime+i*(ms/1000+0.1);
    o.frequency.value=freq; o.connect(g); g.connect(actx.destination); g.gain.setValueAtTime(0.3,t); g.gain.exponentialRampToValueAtTime(0.001,t+ms/1000); o.start(t); o.stop(t+ms/1000+0.02); } } catch(e){}
  try { navigator.vibrate?.(times>1 ? Array(times*2-1).fill(0).map((_,k)=>k%2?120:220) : 250); } catch(e){}
}
const fmtTime = ms => { const s=Math.floor(ms/1000); return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`; };
function download(name, text, type='application/json'){
  const url = URL.createObjectURL(new Blob([text], {type})), a = document.createElement('a');
  a.href=url; a.download=name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
const stamp = () => new Date().toISOString().replace(/:/g,'-').slice(0,19);

/* ---------- Drive dashboard (core polls and draws; the profile's dashboard says what — see core/profiles.js) ---------- */
let driving=false, trip=[], fastMode=false, shifts=[], tripColumns=[];
function tile(id, value, text, frac, level){
  const el = $(id); el.querySelector('.v span').textContent = text;
  el.querySelector('.s i').style.width = Math.max(0, Math.min(100, frac*100)) + '%';
  el.classList.toggle('warn', level==='warn'); el.classList.toggle('bad', level==='bad');
}
async function atrv(){ try { const m = clean(await command('ATRV', 2500)).match(/(\d+(?:\.\d+)?)\s*V/i); return m ? parseFloat(m[1]) : null; } catch(e){ return null; } }
async function driveStart(){
  if (busy) return;
  const D = resolveDashboard(activeProfile), tiles = D.tiles;
  stopLive(); busy=true; driving=true; setButtons(); trip=[]; tripColumns = D.csvColumns;
  $('dTitle').textContent = `${activeProfile?.short || 'Car'} · drive`;
  $('dTiles').innerHTML = tilesHtml(tiles);
  // With hideUnsupported, tiles whose PID the engine does not list as supported are hidden and not polled
  // (their trip CSV column stays, empty, so the file format never depends on the car).
  let shown = tiles;
  if (D.hideUnsupported){
    const bitmaps = {};
    for (const base of ['00','20','40'].filter(b => tiles.some(t => t.pid && parseInt(t.pid,16) > parseInt(b,16) && parseInt(t.pid,16) <= parseInt(b,16)+32)))
      bitmaps[base] = await pid1(base);
    if (Object.values(bitmaps).some(Boolean)) shown = visibleTiles(tiles, supportedPids(bitmaps));
    for (const t of tiles) $(t.id).classList.toggle('hidden', !shown.includes(t));
  }
  const early = shown.filter(t => t.pid && t.every[0] === 1), later = shown.filter(t => t.pid && t.every[0] !== 1);
  const wantBaro = shown.some(t => t.baro);
  $('dFast').classList.toggle('hidden', !D.shiftDetector);
  $('drive').classList.remove('hidden'); keepAwake(true);
  try { await document.documentElement.requestFullscreen?.(); await screen.orientation?.lock?.('landscape'); } catch(e){}
  let n=0, baro=null, mil=false, spdLast=null, spdMiss=0, voltLast=null, vals={}, lastAt=Date.now(); const t0=Date.now(), readings=makeReadings(), pid=readings.pid;
  const due = (t, fast) => n % t.every[fast ? 1 : 0] === 0;
  const readTiles = async (list, fast) => { for (const t of list) if (due(t, fast)){ readings.put(t.pid, await pid1(t.pid, t.ecu)); } };
  const detect = D.shiftDetector ? D.shiftDetector() : null; shifts=[]; $('dShifts').classList.add('hidden');
  try {
    while (driving && connected()){
      // After a pause nothing on screen is current: forget it and read everything again on this update.
      if (Date.now()-lastAt > DASH_PAUSE){ readings.clear(); spdLast=voltLast=null; vals={}; n=0; }
      lastAt = Date.now();
      const a = D.sample ? await D.sample() : null;
      const fast = fastMode && !!detect;
      if (!fast || n % 2 === 0) readings.put('0C', await pid1('0C'));
      await readTiles(early, fast);
      if (a && detect && a.turbine != null){
        // Shift rows carry the coolant and load that were on screen when the shift began.
        const sh = detect({ms:Date.now(), turbine:a.turbine, output:a.output, atf:a.atf, speed:a.speed, coolant:vals.coolant, load:vals.load});
        if (sh){ shifts.push({...sh, t:new Date(sh.start).toISOString()}); renderShifts(); }
      }
      if (a?.speed != null){ spdLast = a.speed; spdMiss = 0; }
      else { const s = await pid1('0D'); if (s){ spdLast = s[0]; spdMiss = 0; } else if (++spdMiss >= 2) spdLast = null; }
      if (a?.volts != null) voltLast = a.volts; else if (n % 5 === 0) voltLast = await atrv() ?? voltLast;
      await readTiles(later, fast);
      if (n % (fast ? 120 : 15) === 0){ const s = await pid1('01'); if (s) mil = !!(s[0] & 128);
        if (wantBaro && baro == null){ const b = await pid1('33', D.baroEcu || engineEcu()); if (b) baro = b[0]; } }
      const rpm = pid['0C'] ? Math.round((pid['0C'][0]*256+pid['0C'][1])/4) : null;
      const ctx = {pid, a, rpm, speed:spdLast, volts:voltLast, baro, limits:D.limits};
      const g = a?.gear || (D.gear ? D.gear(ctx) : null);
      const states = tiles.map(t => tileState(t, ctx));
      vals = Object.fromEntries(tiles.map((t,k) => [t.key, states[k].v]));
      $('dSpd').textContent = spdLast ?? '—';
      $('dGear').textContent = g ? g.label : '—';
      $('dRpm').textContent = rpm != null ? `${rpm} rpm` : '— rpm';
      $('dArc').setAttribute('stroke-dasharray', `${603*Math.min(1,(rpm||0)/D.rpmMax)} 804`);
      $('dArc').setAttribute('stroke', rpm>=D.rpmBands[1] ? '#ff7f79' : rpm>=D.rpmBands[0] ? '#63d7a4' : '#85bdff');
      tiles.forEach((t,k) => tile(t.id, states[k].v, states[k].text, states[k].frac, states[k].level));
      const warns = [];
      if (mil) warns.push('Check-engine light ON — run a code scan when parked');
      for (const st of states) if (st.warn) warns.push(st.warn);
      $('dWarn').classList.toggle('hidden', !warns.length); $('dWarn').textContent = warns.join(' · ');
      const row = {t:new Date().toISOString(), speed:spdLast ?? '', gear:g?.gear ?? '', rpm:rpm ?? ''};
      tiles.forEach((t,k) => { row[t.key] = states[k].csv; });
      for (const k of tripColumns) if (!(k in row)) row[k] = a?.[k] ?? '';
      trip.push(row);
      if (trip.length > 20000) trip.shift();
      $('dRec').textContent = `● REC ${fmtTime(Date.now()-t0)} · ${trip.length} rows${fast?' · FAST':''}${transport?.kind==='replay'?' · REPLAY':''}`;
      n++;
      await delay(fast ? 0 : 150);
    }
  } finally {
    driving=false; busy=false; setButtons(); keepAwake(false);
    try { if (document.fullscreenElement) await document.exitFullscreen(); } catch(e){}
    $('drive').classList.add('hidden'); log(`Drive dashboard closed · ${trip.length} rows recorded`);
  }
}
function renderShifts(){
  const el = $('dShifts'); el.classList.remove('hidden');
  const ups = shifts.filter(x => x.to === x.from + 1).slice(-6).reverse();
  const one2 = shifts.filter(x => x.from === 1 && x.to === 2);
  el.innerHTML = `<b>Shifts</b> (latest first): ` + ups.map(x => `<span style="margin-right:14px">${x.from}→${x.to} <b style="color:${x.dur>1.2?'var(--amber)':'var(--green)'}">${x.dur.toFixed(2)} s</b> · flare +${x.flare} rpm · ATF ${x.atf}°</span>`).join('')
    + (one2.length ? `<br>1→2 so far: ${one2.length} · avg ${(one2.reduce((s,x)=>s+x.dur,0)/one2.length).toFixed(2)} s` : '');
}
function saveTrip(){
  if (!trip.length) return;
  const pre = activeProfile?.filePrefix || 'obd', cols = tripColumns;
  download(`${pre}-trip-${stamp()}.csv`, [cols.join(','), ...trip.map(r => cols.map(k => r[k]).join(','))].join('\n'), 'text/csv');
  if (shifts.length){
    const sc = ['t','from','to','dur','flare','turbAtStart','atf','coolant','speed','load'];
    setTimeout(() => download(`${pre}-shifts-${stamp()}.csv`, [sc.join(','), ...shifts.map(x => sc.map(k => x[k] ?? '').join(','))].join('\n'), 'text/csv'), 800);
  }
}

/* ---------- Vehicle profiles ---------- */
const COMMON_SWEEPS = `<optgroup label="Other ranges">
<option value="22:0100:01FF">22 · 0100–01FF</option>
<option value="22:F400:F4FF">22 · F400–F4FF (OBD mirror)</option>
<option value="custom">Custom range…</option>
</optgroup>`;
function applyProfile(p){
  if (!p || busy) return;
  activeProfile?.stop?.();
  activeProfile = p;
  $('profileCards').innerHTML = p.cardsHtml || '';
  $('profileJobs').innerHTML = p.jobsHtml || '';
  $('profileOverlays').innerHTML = p.overlaysHtml || '';
  $('swRange').innerHTML = (p.sweepPresets || '') + COMMON_SWEEPS;
  $('discNote').innerHTML = p.discoveryNote || '';
  $('carName').textContent = p.name;
  $('dTiles').innerHTML = tilesHtml(resolveDashboard(p).tiles);
  p.init?.();
  setButtons();
  log(`Vehicle profile: ${p.name}`);
}
function chosenProfileId(){ try { return localStorage.getItem('obd-profile') || 'auto'; } catch(e){ return 'auto'; } }
function fillProfileSelect(){
  $('profileSel').innerHTML = `<option value="auto">Auto-detect from VIN</option>` + PROFILES.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('profileSel').value = chosenProfileId();
}
// Called by every transport once the adapter is initialised.
async function afterConnect(linkLabel){
  let note = '';
  if (chosenProfileId() === 'auto'){
    let vin = null;
    try { const prev = currentEcu; vin = vinOf(await command('0902', 6000)); currentEcu = prev; } catch(e){}
    const p = detectProfile({vin, ecus:respondingEcus.slice()});
    note = vin ? ` · identified from VIN (${vin.slice(0,3)}…)` : ' · VIN not readable, using generic profile';
    applyProfile(p);
  }
  setStatus(transport?.kind === 'replay' ? 'Replay · ready' : 'Connected · ready', true);
  $('addrMode').textContent = `${linkLabel} · ECUs answering: ${respondingEcus.map(ecuName).join(', ')}${note}`;
  log('Adapter initialised; read-only requests ready');
  setButtons();
}

/* ---------- Replay and session saving ---------- */
async function replayFromUrl(url){
  try { const r = await fetch(url); if (!r.ok) throw new Error(r.status); connectReplay(await r.json(), url.split('/').pop()); }
  catch(e){ log(`Could not load replay ${url}: ${e.message}`); }
}
// One button per recorded session listed in replays/index.json: {"replays":[{"file":"x.json","label":"…"}]}
const REPLAY_NAME = /^[\w.-]+\.json$/;
async function loadReplayList(){
  const box = $('replayList');
  try {
    const r = await fetch('replays/index.json'); if (!r.ok) throw new Error(r.status);
    const list = ((await r.json()).replays || []).filter(x => x && REPLAY_NAME.test(x.file || ''));
    box.innerHTML = list.map(x => `<button class="btn" data-replay="${esc(x.file)}">Replay ${esc(x.label || x.file)}</button>`).join('');
  } catch(e){ box.innerHTML = ''; log(`Replay list not available (${e.message}); a saved session can still be opened.`); }
}
function replayFromFile(file){
  const fr = new FileReader();
  fr.onload = () => { try { connectReplay(JSON.parse(fr.result), file.name); } catch(e){ log(`Replay file not valid JSON: ${e.message}`); } };
  fr.readAsText(file);
}
function saveSession(){
  if (!session.entries.length){ log('Nothing recorded yet — connect and read something first.'); return; }
  const note = prompt('Short note for this recording (e.g. "MINI first survey, engine running"):', '') || '';
  const rep = sessionToReplay(note);
  download(`${activeProfile?.filePrefix || 'obd'}-session-${stamp()}.json`, JSON.stringify(rep, null, 1));
  log(`Session saved for replay · ${Object.keys(rep.responses).length} distinct requests (VIN masked, serials removed)`);
}

/* ---------- Wiring ---------- */
$('connect').addEventListener('click', () => connect(false));
$('connectAll').addEventListener('click', () => connect(true));
$('disconnect').addEventListener('click', () => transport?.close());
$('connectSerial').addEventListener('click', connectSerial);
$('replayList').addEventListener('click', e => { const f = e.target?.dataset?.replay; if (f && REPLAY_NAME.test(f)) replayFromUrl('replays/' + f); });
$('replayFile').addEventListener('change', e => { const f = e.target.files[0]; if (f) replayFromFile(f); e.target.value=''; });
$('saveSession').addEventListener('click', saveSession);
$('profileSel').addEventListener('change', e => {
  try { localStorage.setItem('obd-profile', e.target.value); } catch(err){}
  if (e.target.value !== 'auto') applyProfile(profileById(e.target.value));
});
$('live').addEventListener('click', startLive);
$('stop').addEventListener('click', stopLive);
$('scan').addEventListener('click', scanCodes);
$('ready').addEventListener('click', readReadiness);
$('survey').addEventListener('click', runSurvey);
$('download').addEventListener('click', downloadSurvey);
$('probeId').addEventListener('click', probeIdentity);
$('openDrive').addEventListener('click', driveStart);
$('dExit').addEventListener('click', () => { driving = false; });
$('dSave').addEventListener('click', saveTrip);
$('dFast').addEventListener('click', () => { fastMode = !fastMode; $('dFast').textContent = `Shift focus: ${fastMode?'ON':'OFF'}`; $('dFast').classList.toggle('primary', fastMode); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && driving) keepAwake(true); });
$('sweep').addEventListener('click', runSweep);
$('sweepStop').addEventListener('click', () => { sweepAbort = true; });
$('watch').addEventListener('click', runWatch);
$('watchStop').addEventListener('click', () => { watching = false; });
$('dlDisc').addEventListener('click', downloadDiscovery);
$('csend').addEventListener('click', consoleSend);
$('cin').addEventListener('keydown', e => { if (e.key === 'Enter') consoleSend(); });

fillProfileSelect();
// Auto-detect starts on the generic profile; the car's own profile is applied once its VIN is read.
applyProfile(chosenProfileId() === 'auto' ? profileById('generic') : profileById(chosenProfileId()) || profileById('generic'));
if (!navigator.bluetooth && !('serial' in navigator)){ setStatus('Open in Chrome on Android'); $('deviceName').textContent='Chrome with Web Serial or Web Bluetooth (HTTPS) is required — or try a replay'; }
loadReplayList();
const qp = new URLSearchParams(location.search).get('replay');
if (qp && /^replays\/[\w.-]+\.json$/.test(qp)) replayFromUrl(qp);
