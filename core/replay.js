/* OBD Workshop — replay responder. Pure: no DOM, no timers, no state outside the responder it returns.
   A replay file (format obd-replay/1) maps each request to the raw replies recorded for it:
     {format, createdAt, note, profile, stepMs?, responses: {'0100': ['18DAF110064100…'], …}, times?: {'0100': [ms, …], …}}
   (times: when each reply came, ms since the first request; for analysis only, playback ignores it)
   makeReplayResponder(rep) returns cmd => reply. connectReplay() in core/transport.js wraps it as a pretend
   adapter, and tests/replay.test.js drives it headless, so recorded sessions can test the tool without the car.

   Replies cycle through the recorded list in order. With rep.stepMs, lists of more than one reply are played
   against the clock instead (reply index = elapsed / stepMs), so live values move like the recorded drive.
   Pass {clock} to control time in tests. Requests the file has no answer for are collected in missing()
   and reported once each through onMissing, rather than silently becoming NO DATA. */
'use strict';
// Serials and full VINs are never written into a saved session, and must never appear in a replay file.
const DROP_FROM_SESSION = /^(22F18C|223087|22F18A)$/;
const REPLAY_IDENTITY = 'ELM327 v1.5 (replay)';

function makeReplayResponder(rep, {strict = false, clock = () => Date.now(), onMissing = null} = {}){
  if (!rep || typeof rep.responses !== 'object' || !rep.responses) throw new Error('Replay file not recognised');
  const idx = {}, missing = new Set(), t0 = clock();
  const respond = cmd => {
    if (cmd === 'ATZ' || cmd === 'ATI') return REPLAY_IDENTITY;     // always say it is a replay, never a real adapter
    const list = rep.responses[cmd];
    if (!list || !list.length){
      const setting = typeof INIT_AT !== 'undefined' && INIT_AT.includes(cmd);   // adapter settings are not recorded
      if (!setting && !missing.has(cmd)){
        missing.add(cmd);
        if (onMissing) onMissing(cmd);
      }
      if (strict && !setting) throw new Error(`Replay has no answer for ${cmd}`);
      return /^AT/.test(cmd) ? 'OK' : 'NO DATA';
    }
    let i;
    if (rep.stepMs > 0 && list.length > 1) i = Math.floor(Math.max(0, clock() - t0) / rep.stepMs) % list.length;
    else { i = idx[cmd] || 0; idx[cmd] = (i + 1) % list.length; }
    return list[i];
  };
  respond.missing = () => [...missing].sort();
  return respond;
}
