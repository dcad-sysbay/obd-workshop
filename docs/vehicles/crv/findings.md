# CR-V findings log

Car: 2015 Honda CR-V 1.6 i-DTEC AWD, 9-speed automatic (ZF 9HP48). Newest entries first.

## 26 Dec 2026 — first timestamped cold start (two short drives)

- Two drives of about 2.5 km, Shift focus on. ATF 8→30 °C and 20→37 °C; coolant 11→48 °C and 24→53 °C. Neither reached full temperature.
- **Cold 1→2 (ATF 9–22 °C): median 1.04 s, n=5, range 0.56–1.10 s**, re-timed with `core/shifts.js`. The 17 Dec warm drive gave 0.89 s,
  but with the older detector, so the two are not like for like. **Only a hint of cold slowness; still open.**
- Three of the five have ~0.5 s sampling gaps, so the tool itself counts only two as usable (0.56 s and 1.10 s). The two coldest took 1.04 s (9 °C) and 1.08 s (14 °C) at 56–72 % load, so light
  throttle does not explain them. At 9 °C the output shaft slowed briefly during the shift.
- No slip: flare 0 rpm on every 1→2.
- Other cold upshift medians (ATF < 25 °C, re-timed) show nothing slow: 2→3 0.72 s (n=6), 3→4 0.37 s (n=5), 4→5 0.51 s (n=4).
- Charging: median 14.1 V running on both drives. One ~20 s dip to 12.5–13.0 V at parking speed (0–4 km/h) on drive 2, then back to 14 V.
  About 12.3 V in the minute after switch-off (ignition state unknown).
- Tool faults found, fixed in v0.17: the shifts CSV logged one 1→2 as 1.97 s (really 1.10 s), because 1st read 4.57–4.60 and was dropped early;
  and the trip CSV repeated the last rpm, coolant, load and rail values after the engine stopped. In CSVs saved before v0.17, re-time shifts
  from the trip CSV and ignore engine values that never change.
- No DTC, readiness or Mode 06 data in these files.
- **Still to do:** guided low-gear shift test from cold until ATF is 40 °C or more.

## 22 Dec 2026 — cold-start gearbox session (replay file, no timestamps)

- 293 gearbox (22 3083) readings in two parts: cold (ATF 8→15 °C, max 42 km/h) and warm (ATF 50→51 °C, max 41 km/h). Warm-up between them not recorded.
- Cold 1→2 at ATF 9, 10 and 15 °C: no flare, no visible difference from two warm 1→2s at 50–51 °C. Sampling too coarse to time the shifts; sluggish cold 1→2 still open.
- Gears 1–5 matched ZF 9HP ratios. 4 of 293 replies lost or incomplete.
- **Charging low again when warm:** cold part 13.5–14.1 V (median 14.0); warm part 12.2–14.0 V (median 13.0), with 29 of 85 moving readings below 13 V.
  12.3–12.4 V crawling in 1st, ~14.0 V pulling away. Alternator can reach 14 V; charge control/battery sensor suspected, not proven. 17 Dec checks still apply.
- Not captured: DTCs, readiness, Mode 06, coolant, engine rpm.
- To do: cold start with Shift focus ON, at least 5 gentle 1→2 shifts below 20 °C ATF; save trip and shifts CSVs. (Partly done 26 Dec: see above.)

## 17 Dec 2026 — shift investigation and charging

**Trip (37 min, started warm: ATF 41 °C, coolant 48 °C), 171 shifts recorded with Shift focus mode.**

- Upshift medians: 1→2 0.89 s, 2→3 0.65 s, 3→4 0.54 s, 4→5 0.52 s (each includes up to ~0.2 s sampling slack).
- 1→2 duration vs ATF temperature 41–86 °C: **no relationship** (correlation −0.03). Lighter throttle → longer shifts (correlation −0.42); slowest 1→2s (1.3–1.4 s) were at 1–13 % load.
- Flare on 1→2 averaged ~50 rpm (no slip signature); one outlier 381 rpm.
- Downshifts 3→2 median 1.10 s (coasting, deliberately soft).
- **Still to do:** a true cold-start capture (ATF < 20–30 °C) with consistent moderate throttle. The suspected sluggish 1→2 has not yet been captured cold.
- Coolant reached 92 °C, ATF 86 °C — thermostat OK.

**Charging.** Earlier trip the same day ran at 12.0–12.7 V for most of 17 min; resting voltage 12.0 V afterwards.
Battery is one month old (owner-fitted). This afternoon's trip: median 14.2 V running, never below 13 V.
Interpretation: Honda's charge control (battery current sensor on the negative terminal) judged the battery full when it was not.
Actions: smart-charge the battery; check the sensor plug/clamp and that no earth lead bypasses the sensor; confirm battery type (EFB/AGM vs flooded) matches the original; load test (lights + blower + demister should lift to ~13.8–14.5 V).

**ATF temperature reading validated:** at a cold start ATF and coolant both read 10 °C.

## 16 Dec 2026 — first full health check

- No stored or pending DTCs in engine or gearbox; MIL off; distance with MIL on 0 km.
- All supported readiness monitors complete (fuel system, components, NOx/LNT, boost, exhaust gas sensor, DPF, EGR).
- Mode 06: **22/22 tests pass.** DPF tests read under 10 % of their limits; NOx adsorber 6,480 vs min 2,520; exhaust gas sensor ratios centred in their windows (e.g. 0.206 within 0.156–0.260).
- Gearbox ECU: 43 warm-ups / 1,556 km since codes last cleared — consistent with a reset before the car was laid up.
- IUPR (090B): 342 ignition cycles; DPF monitor completions low (3) because the car has barely run.
- Idle: ~720 rpm, rail ~307 bar, EGR commanded ~30 % with −2 % error.

## Gearbox oil (ATF) change — reference

- Fluid: **Honda ATF-Type 3.1, 08263-999-01HE (EU)** or **ZF LifeguardFluid 9, AA01.500.001** — both listed for all 9HP48 variants in ZF TE-ML 11 (edition 01.10.2026). No additives.
- Quantities: ~5 L for one drain-and-fill; ~10–12 L for three cycles (Honda's "flush" = repeated drain-and-fill).
- Level check (Honda 9-speed procedure): car level, P, engine running; wait for 32 °C; blip to 2,000 rpm ~5 s; remove level plug in the **40–46 °C** window (ideal 40 °C) with the engine running; refit when it just drips; above 46 °C refit, switch off, cool and restart. Use the page's **ATF service mode**.
- New sealing washers/plugs; reset maintenance minder from the dash afterwards.
- ZF recommends a change at 150,000 km, sooner with unknown history.

## Open questions / ideas

- Cold-start 1→2 capture (above): use the page's **Low-gear shift test** (v0.16) from a cold start.
- Decode gearbox blocks 3085/3086 (likely clutch pressures).
- Identify remaining engine 300D bytes.
- With an OBDLink adapter: passive CAN bus monitor; opt-in extended-session read (engine off).
- Trip/health history: compare each check-up with the last.
