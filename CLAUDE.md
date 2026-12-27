# OBD Workshop — project guide for Claude

Read this first in every session. It records what has been learned the hard way.
Then read the notes for the car you are working on: `docs/vehicles/<car>/car.md` and `findings.md`.

## What this is

A **read-only** browser OBD-II diagnostic tool for Dcad's cars, served by GitHub Pages at
https://dcad-sysbay.github.io/obd-workshop/ (repo `dcad-sysbay/obd-workshop`, formerly `crv-obd`).
A generic core does standard OBD for any car; one **vehicle profile** per car adds its manufacturer data and tools.

- **Owner:** Dcad. British English. Wants clear, step-by-step instructions that say exactly where things go.
- **Client:** Chrome on an Android tablet. Web Serial over Bluetooth RFCOMM (Chrome 138+) for classic-Bluetooth
  adapters; Web Bluetooth (BLE) for BLE adapters. iPhone browsers cannot do either.
- **Adapters:** Vgate iCar Pro (ELM327 v1.5 clone, classic Bluetooth). OBDLink CX (BLE) is the planned upgrade and is
  needed for cars that require per-module addressing (BMW/MINI).
- **Cars:** see `docs/vehicles/`. `crv/` = 2015 Honda CR-V 1.6 i-DTEC (profile done). `mini-f55/` = 2021 MINI Cooper F55 1.5 petrol, 6-speed manual (profile added, standard OBD only; awaiting first survey).
- **This repo is public.** Never commit a VIN, registration, serial number or anything else that identifies a car or person.

## Non-negotiable safety rules

1. **Read-only.** Never send services that write, clear, open sessions or run routines:
   no `04`, `10`, `11`, `14`, `27`, `2E`, `2F`, `31`, `34`–`37`, `3B`, `85`, etc.
2. The allowlist (`READ_REQUEST` in `core/safety.js`) only allows: `ATI ATRV ATDP ATDPN AT@1`, `01/02/06/09` + PID,
   `03`, `07`, `0A`, `21xx`, `22xxxx`. Keep it that way. `command()` in `core/transport.js` enforces it for every
   transport (replay included) and rejects anything else before it is written; the fixed adapter settings in
   `INIT_AT` (`ATZ ATE0 ATL0 ATS0 ATH1 ATSP0 ATCAF1`) pass only while `initElm()` runs. `tests/safety.test.js` checks
   every `command('…')` literal and fails on any new dynamic `command()` call site until it is reviewed and listed.
3. Never attempt security access (seed/key), key guessing or leaked algorithms, on any make.
4. No coding/retrofit features (BimmerCode-style) — that is writing.
5. Any future "extended session" experiment must be opt-in, engine off, clearly labelled — and needs a better adapter.
6. Any new AT command for addressing (e.g. `ATSH`, `ATCRA` for BMW/MINI) must be confined to the profile that needs it,
   tested on replay first, and must never be used on the Vgate with the CR-V (it breaks replies there).

## Layout

```
index.html                    app shell: markup + CSS, loads the scripts below in this order
core/parsers.js               pure functions: frames, demux, payload, bitmap, parseDtcs, decodeReadiness, PIDS,
                              parseMode06, positives/negatives, asciiOf, encodeFrames, vinOf, redactVinRaw
core/safety.js                read-only allowlist: READ_REQUEST, INIT_AT, isAllowedRequest, isAllowedInit (pure)
core/replay.js                makeReplayResponder (pure): answers requests from a replay file, injectable clock,
                              reports requests the file cannot answer; DROP_FROM_SESSION (never saved, never in a replay)
core/transport.js             command() queue (refuses anything not allowed by safety.js), BLE / serial / replay transports, initElm, session recorder
core/shifts.js                automatic-gearbox shift analysis (pure): makeShiftTracker, analyseShifts, summariseShifts, judgeShift,
                              samplesFromTripCsv. Used by the CR-V's low-gear shift test
core/profiles.js              registry: registerProfile, detectProfile (by VIN), activeProfile; drive dashboard contract:
                              STD_TILES, DASH_LIMITS, resolveDashboard, tileState, tilesHtml (pure)
profiles/generic.js           any car, standard OBD only (fallback)
profiles/honda-crv-2015-diesel.js   CR-V: 22 3083/3087 decoders, gear from ZF ratios, gearbox card, ATF service mode,
                              low-gear shift test (guided cold/warm drive, result card, crv-shift-test JSON)
profiles/mini-f55-2021-b38-petrol.js MINI: standard OBD only (7E8), petrol tiles, gear estimate learned from rpm/speed
core/app.js                   standard cards, discovery, console, drive dashboard, profile switching, replay UI, wiring
replays/                      recorded sessions for offline testing (VIN masked, serials removed)
replays/index.json            lists every replay file with a label; the Replay box shows one button per entry
docs/vehicles/<car>/          car.md (facts) + findings.md (history, analyses) per car
tools/make-crv-replay.py      rebuilds replays/crv-2015-diesel.json from a survey, discovery log and trip CSV
tools/learn-gear-ratios.py    manual gearbox: km/h per 1000 rpm for each gear from trip CSVs (paste into the profile)
legacy/crv-v0.10.html         frozen single-file version that is known to work on the CR-V
tests/parsers.test.js         loads core + every profile in a sandbox and tests the pure functions and replay files
tests/safety.test.js          allowlist, fuzz over every service byte, sandboxed command() never writes a blocked request
tests/replay.test.js          responder + clock, privacy over every replays/*.json, headless run of the real app
                              (initElm, codes, readiness, drive dashboard, trip/shift CSV) against the CR-V demo replay
tests/fixtures/crv-drive-v0.17.json  CR-V drive dashboard + trip/shift CSV recorded headless on the demo replay with
                              v0.17; the CR-V profile must reproduce it exactly (uploaded CSVs are analysed in this format)
```

### Replays drive the tests

Recorded sessions are the test fixtures. `tests/replay.test.js` loads the whole app (core, every profile, `core/app.js`)
in a `vm` sandbox with a stub DOM, connects the replay transport to `replays/crv-2015-diesel.json` and runs the real
start-up, fault-code and readiness reads. Use the same `appSandbox()` to test a new card or profile against its replay.
- In replay, a request the file has no answer for is logged once (`Replay has no answer for 22F190`) and listed by
  `transport.replay.missing()`. Use `{strict:true}` in tests to make it throw instead.
- Pass `{clock}` to `makeReplayResponder` to step a `stepMs` drive exactly (see the gear-sequence test).
- Every file in `replays/` must be listed in `replays/index.json` and pass the privacy test: no VIN-shaped text unless
  masked to zeros after character 6, no request matching `DROP_FROM_SESSION`, only read-only requests.

Scripts are classic (not ES modules) and share top-level names. **Profile files must wrap everything in an IIFE**
and expose decoders via `parsers:` on the profile object, so two profiles never clash.

### Profile contract (`registerProfile({...})`)

`id`, `name`, `short` (dashboard title), `filePrefix` (download names), `vehicle` (survey text),
`match({vin, ecus})` → true for this car (use VIN make + model code only), `ecuNames`, `sweepPresets` (HTML `<optgroup>`s),
`discoveryNote`, `jobsHtml` (links in “Choose what to do”, `<a class="job" href="#cardId">`), `cardsHtml` / `overlaysHtml` (inserted into `#profileCards` / `#profileOverlays`), `buttons` (ids enabled
when connected), `init()` (wire the card buttons), `stop()`, `dashboard`, `parsers`.

`dashboard: {tiles, limits, rpmMax, rpmBands, csvExtra, baroEcu, shiftDetector, sample, gear, hideUnsupported}` (all optional; defaults in
`resolveDashboard()` in `core/profiles.js`):
- `tiles`: the drive tiles in order. A name from `STD_TILES` (`coolant`, `boost`, `volts`, `load`, `rail`, `intake`) or a
  full tile `{id, key, label, unit, pid?, every?:[normal,fast], baro?, value(ctx), text?, frac?, level?, warn?, csv?}`
  (see the comment above `STD_TILES`). Petrol tiles: `throttle`, `stft`, `ltft`, `catTemp`. Core polls each tile's standard 01 PID, draws it and adds its banner warning.
- Trip CSV columns are always `t,speed,gear,rpm`, then one per tile (`key`) in tile order, then `csvExtra` (values
  taken from `sample()`). **Never change the CR-V's tiles or columns**: the test against
  `tests/fixtures/crv-drive-v0.17.json` fails on any change, and uploaded CSVs are analysed against that format.
- Engine readings go through `makeReadings()`: one lost reply keeps the last value, two drop that PID, three in a row across all
  PIDs (engine off) drop them all, and so does a pause of over 10 s. Dropped readings show `—` and are empty in the trip CSV.
- `limits` overrides `DASH_LIMITS` (coolant warn 102 / bad 108 °C, charging low < 12.8 V with engine running, over 15.0 V).
  `rpmMax` (default 5000) scales the rpm arc; `rpmBands` (default `[2500, 4000]`) colour it green and red.
- `sample: async () => ({speed, gear:{gear,label}, volts, …})` supplies manufacturer readings each update; missing speed
  and voltage fall back to 010D and ATRV. `shiftDetector` (CR-V) enables shift focus mode and the shifts CSV.
- `gear(ctx)` → `{gear, label}` or null: used when `sample()` gives no gear (MINI: `gearFromRatios()` in core/parsers.js).
- `hideUnsupported: true` reads the engine's 0100/0120/0140 support bitmaps at drive start and hides (and stops polling)
  tiles whose PID is not supported. Their CSV columns stay, empty. Off for the CR-V (its request sequence is fixed).

### Low-gear shift test (CR-V)

- Polls `22 3083` almost exclusively, because the gap between replies limits shift timing. One other PID (49 pedal, 04 load,
  05 coolant) per five readings, never during a shift. Both shaft speeds come from one block, so each ratio is exact.
- `dur` has the same definition as the shifts CSV and findings.md (last sample in old gear → first in new). `min`–`dur`
  brackets the truth; `slide` is the interpolated 10–90 % ratio change; `flare` is slip above the old gear's ratio.
- Since v0.17 the drive dashboard's shifts CSV uses the same tracker. Shifts CSVs from before v0.17 can misread the start of a shift
  and count ordinary acceleration as flare: analyse the trip CSV instead (Low-gear shift test → Analyse a drive you already saved).
- The tracker needs to see a new gear twice, so with Shift focus off (about 0.5 s per reading) a shift just before a stop can be missed.
- `WARM_SHIFTS` limits: 1→2 is measured (17 Dec 2026); the other slow limits are scaled estimates until 8 warm shifts are
  in the browser's own history (`crv-shift-history`, real drives only).
- File `crv-shift-test/1`: `fields` names the columns of `samples`; `shifts` and `slips` are the results. Upload this for analysis.
- Saved sessions now have `times` (ms per reply, same order as `responses`), so they can be timed as well.

### Page wording

Every job is a card with numbered steps (`<ol class="steps">`), its button inside the step that uses it, and the last step says
where the file goes. Developer tools live under “Advanced”.

With "Auto-detect" the page starts on the generic profile and switches once the VIN is read.

### Adding a vehicle

1. Connect with the **generic** profile; run survey, codes, readiness and the identification probe; tap
   **Save session for replay**. Put the file in `replays/`, add it to `replays/index.json` with a label, and run
   `node tests/replay.test.js` (it fails on a full VIN, a serial block or an unlisted file).
2. Create `docs/vehicles/<car>/car.md` and `findings.md`.
3. Copy `profiles/generic.js` to `profiles/<make>-<model>-<year>-<fuel>.js`, add a `match()` and the
   `<script>` tag in `index.html` (before `core/app.js`).
4. Discover manufacturer data (sweep/watch), decode it as pure functions, add tests with real replies.
5. Test on replay (`?replay=replays/<file>.json`) before using it on the car.

## Working rules

- After any change: `node tests/parsers.test.js && node tests/safety.test.js && node tests/replay.test.js` and `for f in core/*.js profiles/*.js; do node --check $f; done`.
- For UI changes, also load the page with the CR-V demo replay
  (`python3 -m http.server` then `/?replay=replays/crv-2015-diesel.json`) and check there are no console errors.
- Bump the version in three places: header text `Personal diagnostic prototype · vX` and `<title>` in `index.html`,
  and `const VERSION` in `core/app.js`.
- Commit with a clear message and push to `main`; GitHub Pages redeploys in about a minute.
- Never add a feature that sends a non-whitelisted request. When in doubt, ask Dcad.
- When something new is learned about a car, update `docs/vehicles/<car>/findings.md` (and `car.md` for settled facts).
