# CR-V findings log

Car: 2015 Honda CR-V 1.6 i-DTEC AWD, 9-speed automatic (ZF 9HP48). Newest entries first.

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
