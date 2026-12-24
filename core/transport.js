/* OBD Workshop — core transport: adapter links (BLE, paired Bluetooth serial, replay),
   the single command queue, ELM327 set-up and the session recorder.
   Read-only: command() refuses anything outside the allowlist in core/safety.js, for every transport (replay included). */
'use strict';
const $ = id => document.getElementById(id);
const logEl = $('log');
const log = s => { const t=new Date().toLocaleTimeString(); logEl.textContent += `\n[${t}] ${s}`; logEl.scrollTop = logEl.scrollHeight; };
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const delay = ms => new Promise(r => setTimeout(r, ms));

/* ---------- BLE serial candidates: [service, write characteristic, notify characteristic] ---------- */
const CANDIDATES = [
  // Vgate iCar Pro BLE / vLinker family (single characteristic for write + notify)
  ['e7810a71-73ae-499d-8c15-faa9aef0c3f2','bef8d6c9-9c21-4c9e-b632-bd58c1009f9f','bef8d6c9-9c21-4c9e-b632-bd58c1009f9f'],
  ['0000fff0-0000-1000-8000-00805f9b34fb','0000fff2-0000-1000-8000-00805f9b34fb','0000fff1-0000-1000-8000-00805f9b34fb'],
  ['0000ffe0-0000-1000-8000-00805f9b34fb','0000ffe1-0000-1000-8000-00805f9b34fb','0000ffe1-0000-1000-8000-00805f9b34fb'],
  ['000018f0-0000-1000-8000-00805f9b34fb','00002af1-0000-1000-8000-00805f9b34fb','00002af0-0000-1000-8000-00805f9b34fb'],
  ['6e400001-b5a3-f393-e0a9-e50e24dcca9e','6e400002-b5a3-f393-e0a9-e50e24dcca9e','6e400003-b5a3-f393-e0a9-e50e24dcca9e']
];

let device=null, server=null, tx=null, rx=null, bleInfo=null, transport=null, adapterName='OBD adapter';
let buffer='', pendingResolve=null, queue=Promise.resolve(), lastTimedOut=false;
let respondingEcus=[], lastCmdAt=0, keepAlive=null;
let initPhase=false;   // true only while initElm() sends its fixed adapter settings (INIT_AT)
const decoder = new TextDecoder();

/* ---------- Session recorder: every request and raw reply, for replay testing ---------- */
const session = {startedAt:null, entries:[]};
function recordEntry(cmd, raw){ if (session.entries.length < 30000) session.entries.push({t:Date.now(), cmd, raw}); }
// Serials and full VINs are never written into a saved session (DROP_FROM_SESSION is in core/replay.js).
function sessionToReplay(note){
  // times: ms since the first request, one per reply in the same order, so a saved session can be timed afterwards.
  const responses = {}, times = {}, t0 = session.entries[0]?.t ?? 0;
  for (const {t, cmd, raw} of session.entries){
    if (DROP_FROM_SESSION.test(cmd)) continue;
    const r = (cmd === '0902' || cmd === '22F190') ? redactVinRaw(raw) : raw;
    (responses[cmd] ||= []).push(r); (times[cmd] ||= []).push(t - t0);
  }
  for (const k of Object.keys(responses)) if (responses[k].length > 2000){ responses[k] = responses[k].slice(-2000); times[k] = times[k].slice(-2000); }
  return {format:'obd-replay/1', createdAt:new Date().toISOString(), tool:`OBD Workshop v${VERSION}`, note:note||'',
          profile: activeProfile?.id || null, adapter: adapterName, redacted:'VIN after 6 characters masked; serial-number IDs removed', responses, times};
}

/* ---------- Command queue (one request at a time) ---------- */
function onNotify(e){ handleData(e.target.value); }
function handleData(value){
  buffer += decoder.decode(value, {stream:true});
  if (buffer.includes('>')){ const r=buffer; buffer=''; if (pendingResolve) pendingResolve(r); }
}
function command(cmd, timeout=4500){
  // Hard read-only guard: checked on the exact string, before it can be queued or written.
  if (!(isAllowedRequest(cmd) || (initPhase && isAllowedInit(cmd)))){
    log(`Blocked: not a read-only request: ${cmd}`);
    return Promise.reject(new Error('Blocked: not a read-only request: ' + cmd));
  }
  if (!transport) return Promise.reject(new Error('Adapter is not connected'));
  const p = queue.then(async () => {
    if (lastTimedOut){ await delay(400); lastTimedOut=false; }   // let a late reply / STOPPED drain
    return new Promise((resolve,reject) => {
      let done=false;
      const finish = (fn,v) => { if(done) return; done=true; clearTimeout(timer); pendingResolve=null; fn(v); };
      const timer = setTimeout(() => { lastTimedOut=true; finish(reject, new Error(`Timeout waiting for ${cmd}`)); }, timeout);
      buffer=''; lastCmdAt=Date.now();                            // never inherit a previous reply
      pendingResolve = r => { recordEntry(cmd, r); finish(resolve, r); };
      const bytes = new TextEncoder().encode(cmd + '\r');
      Promise.resolve(transport.write(bytes)).catch(e => finish(reject, e));
    });
  });
  queue = p.catch(() => {});
  return p;
}
async function findSerial(srv){
  for (const [s,w,n] of CANDIDATES){
    try {
      const svc = await srv.getPrimaryService(s);
      const wc = await svc.getCharacteristic(w);
      const nc = n===w ? wc : await svc.getCharacteristic(n);
      return {service:svc, write:wc, notify:nc};
    } catch(e){ /* try next */ }
  }
  let services=[]; try { services = await srv.getPrimaryServices(); } catch(e){}
  for (const svc of services){
    const chars = await svc.getCharacteristics();
    const wc = chars.find(c => c.properties.write || c.properties.writeWithoutResponse);
    const nc = chars.find(c => c.properties.notify || c.properties.indicate);
    if (wc && nc) return {service:svc, write:wc, notify:nc};
  }
  return null;
}
async function connect(showAll=false){
  if (!navigator.bluetooth){ setStatus('Web Bluetooth unavailable'); log('Use Chrome on Android, served over HTTPS.'); return; }
  try {
    setStatus('Choose adapter…');
    const optionalServices = CANDIDATES.map(x=>x[0]);
    const filters = [...optionalServices.map(u => ({services:[u]})), ...['CBT','IOS-Vlink','Android-Vlink','V-LINK','vLinker','Vgate','OBD','ELM'].map(n => ({namePrefix:n}))];
    device = await navigator.bluetooth.requestDevice(showAll ? {acceptAllDevices:true, optionalServices} : {filters, optionalServices});
    $('deviceName').textContent = device.name || 'BLE OBD adapter';
    device.addEventListener('gattserverdisconnected', disconnected);
    setStatus('Connecting…');
    server = await device.gatt.connect();
    log(`Connected to ${device.name||'BLE device'}; finding serial service`);
    const found = await findSerial(server);
    if (!found) throw new Error('No BLE serial service found. Check the adapter model or firmware.');
    tx = found.write; rx = found.notify;
    const props = c => Object.keys(Object.getPrototypeOf(c.properties)).filter(k => c.properties[k] === true);
    bleInfo = {service:found.service.uuid, write:tx.uuid, notify:rx.uuid, writeProperties:props(tx), notifyProperties:props(rx)};
    log(`Serial service ${found.service.uuid}`);
    await rx.startNotifications();
    rx.addEventListener('characteristicvaluechanged', onNotify);
    adapterName = device.name || 'BLE OBD adapter';
    transport = {kind:'ble',
      write: b => tx.properties.write ? tx.writeValueWithResponse(b) : tx.writeValueWithoutResponse(b),
      close: () => device?.gatt?.disconnect(),
      isOpen: () => !!(server && server.connected)};
    setStatus('Connected · initialising', true); setButtons();
    await initElm();
    await afterConnect('BLE');
  } catch(e){
    log(`Connection error: ${e.message||e}`); setStatus('Connection failed');
    if (device?.gatt?.connected) device.gatt.disconnect();
  } finally { setButtons(); }
}
/* Classic Bluetooth (SPP/RFCOMM) via Web Serial: adapter must be paired in Android/Windows Bluetooth settings first */
async function connectSerial(){
  if (!('serial' in navigator)){ setStatus('Web Serial unavailable'); log('Web Serial needs Chrome 138+ on Android, or desktop Chrome.'); return; }
  const SPP = '00001101-0000-1000-8000-00805f9b34fb';
  try {
    setStatus('Choose paired adapter…');
    let port = null;
    try { const granted = await navigator.serial.getPorts(); if (granted.length === 1){ port = granted[0]; log('Reusing previously chosen adapter'); } } catch(e){}
    if (!port) port = await navigator.serial.requestPort({allowedBluetoothServiceClassIds:[SPP]});
    setStatus('Opening serial port…');
    await port.open({baudRate:38400});
    const info = port.getInfo ? port.getInfo() : {};
    const reader = port.readable.getReader();
    const writer = port.writable.getWriter();
    let open = true;
    transport = {kind:'serial',
      write: b => writer.write(b),
      isOpen: () => open,
      close: async () => { if (!open) return; open=false;
        try { await reader.cancel(); } catch(e){}
        try { writer.releaseLock(); } catch(e){}
        try { await port.close(); } catch(e){}
        disconnected(); }};
    (async () => {
      try { while (open){ const {value, done} = await reader.read(); if (done) break; if (value) handleData(value); } }
      catch(e){ if (open) log(`Serial read ended: ${e.message}`); }
      finally { try { reader.releaseLock(); } catch(e){} if (open){ open=false; disconnected(); } }
    })();
    adapterName = 'Paired Bluetooth serial adapter';
    bleInfo = {transport:'serial (RFCOMM/SPP)', portInfo:info};
    $('deviceName').textContent = adapterName;
    log(`Serial port open ${JSON.stringify(info)}`);
    setStatus('Connected · initialising', true); setButtons();
    await initElm();
    // Keep the RFCOMM link from idling out: harmless voltage read after 3 s of silence
    keepAlive = setInterval(() => { if (connected() && !busy && !reading && Date.now()-lastCmdAt > 3000) command('ATRV', 3000).catch(()=>{}); }, 1500);
    await afterConnect('Classic Bluetooth');
  } catch(e){
    log(`Serial connection error: ${e.message||e}. Unplug/replug the adapter and tap again.`); setStatus('Connection failed');
    if (transport) await transport.close();
  } finally { setButtons(); }
}

/* Replay: a pretend adapter that answers from a recorded session (core/replay.js). Clearly labelled; never a live car.
   Returns the initialisation promise so tests can wait for it. */
function connectReplay(rep, label, opts={}){
  let answer;
  try { answer = makeReplayResponder(rep, {...opts, onMissing: cmd => log(`Replay has no answer for ${cmd}`)}); }
  catch(e){ log(e.message); return Promise.resolve(); }
  let open = true;
  transport = {kind:'replay', replay:answer,
    write: b => { const cmd = new TextDecoder().decode(b).trim();
      setTimeout(() => { if (open) handleData(new TextEncoder().encode(String(answer(cmd)).replace(/>\s*$/,'') + '\r\r>')); }, 20); },
    isOpen: () => open,
    close: () => { if (!open) return; open = false; disconnected(); }};
  adapterName = `Replay: ${label}`; bleInfo = {transport:'replay', file:label, recorded:rep.createdAt||null};
  $('deviceName').textContent = adapterName;
  log(`Replay started from ${label}${rep.note ? ' — ' + rep.note : ''}. Nothing is being sent to a car.`);
  setStatus('Replay · initialising', true); setButtons();
  return initElm().then(() => afterConnect('Replay (recorded session, not a live car)'))
    .catch(e => { log(`Replay error: ${e.message}`); setStatus('Replay failed'); transport?.close(); })
    .finally(setButtons);
}

function disconnected(){
  if (keepAlive){ clearInterval(keepAlive); keepAlive=null; }
  stopLive(); transport=null; server=null; tx=null; rx=null; currentEcu=null; busy=false; queue=Promise.resolve(); buffer='';
  setButtons(); setStatus('Disconnected'); $('addrMode').textContent='';
  for (const id of ['rpm','temp','volt']) $(id).textContent='—';
  for (const id of ['rpmNote','tempNote','voltNote']) $(id).textContent='Not connected';
  log('Adapter disconnected');
}

/* ---------- ELM327 set-up: default broadcast, headers on, replies split by CAN source ---------- */
async function initElm(){
  const steps = [['ATZ',7000],['ATE0'],['ATL0'],['ATS0'],['ATH1'],['ATSP0'],['ATCAF1']];
  initPhase = true;
  try {
    for (const [c,t] of steps){
      const r = await command(c, t||3000);
      log(`${c} → ${clean(r).slice(0,80)}`);
      if (/\?/.test(r)) throw new Error(`Adapter rejected ${c}`);
    }
  } finally { initPhase = false; }
  respondingEcus=[]; currentEcu=null;
  const r = await command('0100', 15000);              // first request triggers the protocol search
  const d = demux(r);
  respondingEcus = Object.keys(d).filter(k => d[k].startsWith('4100')).sort();
  if (!respondingEcus.length) throw new Error(`No ECU answered 0100 (${clean(r).slice(0,60)||'empty'}) — is the ignition on?`);
  currentEcu = engineEcu();
  log(`ECUs answering: ${respondingEcus.map(ecuName).join(', ')}`);
  try { log(`Protocol: ${clean(await command('ATDP'))}`); } catch(e){}
}
async function targetEcu(id){ currentEcu = id; }       // requests are broadcast; this selects whose reply to read
// Engine ECU: 29-bit source 10 (Honda and others) or 11-bit 7E8 (most petrol cars), else the first that answered.
const engineEcu = () => respondingEcus.includes('10') ? '10' : respondingEcus.includes('7E8') ? '7E8' : respondingEcus[0];
const GENERIC_ECUS = {'10':'Engine ECU (CAN ID 10)','7E8':'Engine ECU (7E8)','7E9':'Gearbox ECU (7E9)','7EA':'Module 7EA','7EB':'Module 7EB'};
const ecuName = id => (activeProfile?.ecuNames || {})[id] || GENERIC_ECUS[id] || `ECU ${id}`;
const ecuList = (withOthers=true) => withOthers ? respondingEcus.slice() : [engineEcu()];
