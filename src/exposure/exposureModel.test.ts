import { describe, expect, it } from "vitest";
import { ATMOSPHERE, createAtmosphere } from "../atmosphere.js";
import { solarEphemeris } from "../solarPosition.js";
import {
  computeSkyIllumination,
  groundLightTable,
  observerFromGeodetic,
  whiteLuminanceForEv100,
  type SkyObserver,
  type Vec3,
} from "../skyState.js";
import { DEG_TO_RAD } from "../units.js";
import {
  EV_REF,
  EXPOSURE_HISTOGRAM_BINS,
  EXPOSURE_PRESETS,
  HISTOGRAM_BIN_WIDTH_EV,
  SPACE_FLOOR_CD_PER_M2,
  adaptExposureTarget,
  adaptationSecondsForSwing,
  binIndexForRelativeLuminance,
  createAdaptationState,
  decodeLdrNakaRushton,
  encodeLdrNakaRushton,
  evaluateAnalyticalFrustumPrior,
  evaluateHistogramMeter,
  isCameraTeleport,
  matchExposurePreset,
  spatialWeight,
  stepAdaptation,
  type FrustumBasis,
} from "./exposureModel.js";

const atmosphere = createAtmosphere({ aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 });
const table = groundLightTable(atmosphere);

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function observerAtGeodetic(latDeg: number, lonDeg: number, altMeters: number): SkyObserver {
  const latRad = latDeg * DEG_TO_RAD;
  const lonRad = lonDeg * DEG_TO_RAD;
  const r = ATMOSPHERE.planetRadiusMeters + altMeters;
  const cosLat = Math.cos(latRad);
  const ecef: Vec3 = [r * cosLat * Math.cos(lonRad), r * cosLat * Math.sin(lonRad), r * Math.sin(latRad)];
  return observerFromGeodetic(ecef, { latRad, lonRad, altMeters });
}

/** Builds a camera frustum looking from `observer` along a pitch below local horizontal (0 = horizon, 90 = nadir) toward `headingDir`. */
function cameraBasis(
  observer: SkyObserver,
  headingHorizontal: Vec3,
  pitchDownDeg: number,
  fovYDeg: number = 50,
  aspect: number = 16 / 9,
): FrustumBasis {
  const horiz = normalize(headingHorizontal);
  const pitch = pitchDownDeg * DEG_TO_RAD;
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const forward = normalize([
    cosP * horiz[0] - sinP * observer.up[0],
    cosP * horiz[1] - sinP * observer.up[1],
    cosP * horiz[2] - sinP * observer.up[2],
  ]);
  const rightRaw = cross(forward, observer.up);
  const right = Math.hypot(rightRaw[0], rightRaw[1], rightRaw[2]) > 1e-6
    ? normalize(rightRaw)
    : normalize(cross(forward, horiz));
  const up = normalize(cross(right, forward));
  return {
    forwardEcef: forward,
    rightEcef: right,
    upEcef: up,
    tanHalfFovY: Math.tan((fovYDeg * 0.5) * DEG_TO_RAD),
    aspect,
  };
}

/** Finds a UTC timestamp on 2026-06-21 near lat 45, lon 0 where the surface Sun elevation matches `targetElevDeg`. */
function utcForSunElevation(latDeg: number, lonDeg: number, targetElevDeg: number, afternoon: boolean): number {
  const dayStart = Date.UTC(2026, 5, 21, afternoon ? 12 : 0, 0, 0);
  const obs = observerAtGeodetic(latDeg, lonDeg, 0);
  let bestMs = dayStart;
  let bestErr = Infinity;
  for (let m = 0; m <= 720; m += 5) {
    const ms = dayStart + m * 60_000;
    const illum = computeSkyIllumination(atmosphere, solarEphemeris(ms), obs, { nightLuminance: 0.0002 });
    const err = Math.abs(illum.sunElevationDeg - targetElevDeg);
    if (err < bestErr) {
      bestErr = err;
      bestMs = ms;
    }
  }
  for (let s = -300; s <= 300; s += 5) {
    const ms = bestMs + s * 1000;
    const illum = computeSkyIllumination(atmosphere, solarEphemeris(ms), obs, { nightLuminance: 0.0002 });
    const err = Math.abs(illum.sunElevationDeg - targetElevDeg);
    if (err < bestErr) {
      bestErr = err;
      bestMs = ms;
    }
  }
  return bestMs;
}

describe("exposureModel", () => {
  describe("presets and matching", () => {
    it("round-trips every named preset cleanly and falls back to custom on edits", () => {
      for (const preset of Object.values(EXPOSURE_PRESETS)) {
        expect(matchExposurePreset(preset)).toBe(preset.id);
      }
      expect(
        matchExposurePreset({
          ...EXPOSURE_PRESETS["human-eye"],
          highlightHeadroom: 2.1,
        }),
      ).toBe("custom");
    });
  });

  describe("spatial weighting and invertible LDR Naka-Rushton", () => {
    it("matches the exact WGSL spatial weight formulas", () => {
      expect(spatialWeight("fovea", 0)).toBe(16);
      expect(spatialWeight("fovea", 1)).toBe(1);
      expect(spatialWeight("matrix", 0)).toBe(16);
      expect(spatialWeight("matrix", 2)).toBe(5);
      expect(spatialWeight("spot", 0.01)).toBe(16);
      expect(spatialWeight("spot", 0.05)).toBe(0);
      expect(spatialWeight("average", 0.7)).toBe(8);
    });

    it("recovers linear exposure-relative luminance across ~6+ stops above white through 8-bit sRGB", () => {
      for (const lin of [0.005, 0.05, 0.18, 0.5, 1.0, 4.0, 16.0, 40.0]) {
        const encoded = encodeLdrNakaRushton(lin);
        const srgb8 = Math.round(Math.min(1, Math.max(0, encoded ** (1 / 2.2))) * 255) / 255;
        const y = srgb8 ** 2.2;
        const decoded = decodeLdrNakaRushton(y);
        const errStops = Math.abs(Math.log2(decoded / lin));
        expect(errStops).toBeLessThan(0.25);
      }
    });
  });

  describe("Stage 3: histogram meter evaluator", () => {
    it("T5 (Deep Space): rejects 85% space black and exposes 15% sunlit Earth near EV 14-15", () => {
      const frameEvBase = 14.0;
      const white = whiteLuminanceForEv100(frameEvBase);
      const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
      const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);

      // 85% empty space at 0.0002 cd/m² -> bin 0
      const spaceBin = binIndexForRelativeLuminance(0.0002 / white, spaceFloorRel);
      expect(spaceBin).toBe(0);
      bins[spaceBin] += 8500;

      // 15% sunlit Earth at ~3500 cd/m² (typical sunlit continent/clouds)
      const earthBin = binIndexForRelativeLuminance(3500 / white, spaceFloorRel);
      bins[earthBin] += 1500;

      const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
      expect(res.activeShare).toBeCloseTo(0.15, 2);
      expect(res.meteredEv100).toBeGreaterThan(14.0);
      expect(res.meteredEv100).toBeLessThan(15.5);
    });

    it("T6 (Noon + Sun corner): trims tiny 2% solar disc spike and keeps sunny-16 ground", () => {
      const frameEvBase = 15.0;
      const white = whiteLuminanceForEv100(frameEvBase);
      const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
      const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);

      // 98% sunlit noon ground at 4000 cd/m² -> EV_key ≈ 14.97
      bins[binIndexForRelativeLuminance(4000 / white, spaceFloorRel)] += 9800;
      // 2% extreme solar disc at 1e8 cd/m² -> overflow bin
      bins[binIndexForRelativeLuminance(1e8 / white, spaceFloorRel)] += 200;

      const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
      expect(res.keyEv100).toBeGreaterThan(14.5);
      expect(res.keyEv100).toBeLessThan(15.4);
      expect(res.meteredEv100).toBeLessThan(15.5);
    });

    it("reconstructs absolute EV identically regardless of frameEvBase (zero readback pumping)", () => {
      const targetLum = 120; // cd/m² -> EV_key = log2(120) + 3 = 9.907
      const results: number[] = [];
      for (const frameEvBase of [6.0, 9.5, 13.0]) {
        const white = whiteLuminanceForEv100(frameEvBase);
        const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
        const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
        bins[binIndexForRelativeLuminance(targetLum / white, spaceFloorRel)] = 1000;
        const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
        results.push(res.meteredEv100);
      }
      expect(Math.max(...results) - Math.min(...results)).toBeLessThan(0.35);
      expect(results[1]).toBeCloseTo(Math.log2(targetLum) + 3.0, 0);
    });
  });

  describe("histogram window across large exposure swings", () => {
    it("meters a bright scene correctly in one reading from a night-adapted frame (+13 EV over)", () => {
      const frameEvBase = 1.5;
      const white = whiteLuminanceForEv100(frameEvBase);
      const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
      const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
      const lum = 2 ** (15 - 3); // EV100 15 ground
      bins[binIndexForRelativeLuminance(lum / white, spaceFloorRel)] = 1000;
      const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
      expect(res.keyEv100).toBeGreaterThan(14.5);
      expect(res.keyEv100).toBeLessThan(15.5);
    });

    it("meters a dark scene correctly in one reading from a daylight-adapted frame (-13 EV under)", () => {
      const frameEvBase = 15;
      const white = whiteLuminanceForEv100(frameEvBase);
      const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
      const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
      const lum = 2 ** (2 - 3); // EV100 2 night scene
      bins[binIndexForRelativeLuminance(lum / white, spaceFloorRel)] = 1000;
      const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
      expect(res.keyEv100).toBeGreaterThan(1.5);
      expect(res.keyEv100).toBeLessThan(2.5);
    });

    it("meters deep moonless night (-6 EV) in one reading from a daylight-adapted frame (evBase 15)", () => {
      const frameEvBase = 15;
      const white = whiteLuminanceForEv100(frameEvBase);
      const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
      const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
      const lum = 2 ** (-6 - 3); // 0.00195 cd/m² (just above space floor, -23.7 stops below white(15))
      bins[binIndexForRelativeLuminance(lum / white, spaceFloorRel)] = 1000;
      const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
      expect(res.keyEv100).toBeGreaterThan(-6.25);
      expect(res.keyEv100).toBeLessThan(-5.75);
    });

    it("meters a bright orbital limb (+17 EV) in one reading from a deep-night frame (evBase -2)", () => {
      const frameEvBase = -2;
      const white = whiteLuminanceForEv100(frameEvBase);
      const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;
      const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
      const lum = 2 ** (17 - 3); // 16384 cd/m² (+16.3 stops above white(-2))
      bins[binIndexForRelativeLuminance(lum / white, spaceFloorRel)] = 1000;
      const res = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: 3.8 });
      expect(res.keyEv100).toBeGreaterThan(16.0);
      expect(res.keyEv100).toBeLessThan(17.5);
    });

    it("recovers identical physical luminance after lamp-share alpha encode/decode across lampBoost 1..65536", () => {
      const phys = 0.002; // unboosted moonlit terrain cd/m²
      const lamp = 0.004; // true physical city radiance cd/m²
      const trueTotal = phys + lamp;
      for (const lampBoost of [1, 2, 16, 1024, 65536]) {
        const rendered = phys + lamp * lampBoost;
        const lampShare = (lamp * lampBoost) / rendered;
        // Exact shader encoding (alpha ∈ [0.6, 1.0]) and WGSL histogram decode
        const alpha = 1.0 - 0.4 * lampShare;
        expect(alpha).toBeGreaterThanOrEqual(0.5999);
        expect(alpha).toBeLessThanOrEqual(1.0);
        const decodedShare = Math.min(1, Math.max(0, (1 - alpha) * 2.5));
        const recovered = lampBoost > 1.001 && alpha < 0.999
          ? rendered * ((1 - decodedShare) + decodedShare / lampBoost)
          : rendered;
        expect(recovered).toBeCloseTo(trueTotal, 8);
      }
    });

    it("keeps the mid-range resolution under a quarter stop per bin", () => {
      expect(HISTOGRAM_BIN_WIDTH_EV).toBeLessThan(0.25);
    });
  });

  describe("Stage 4: perceptual adaptation controller", () => {
    it("applies Stevens slope below EV_REF=15 and 1:1 above EV_REF", () => {
      const range = EXPOSURE_PRESETS["human-eye"].meterRange;
      expect(adaptExposureTarget(15, 0.75, range)).toBeCloseTo(15, 5);
      expect(adaptExposureTarget(16, 0.75, range)).toBeCloseTo(16, 5);
      expect(adaptExposureTarget(7, 0.75, range)).toBeCloseTo(EV_REF - 0.75 * (EV_REF - 7), 5);
      expect(adaptExposureTarget(-10, 0.75, range)).toBe(range.min);
    });

    it("T8: smoothly converges with asymmetric settle times and settles cleanly inside 0.03 EV deadband", () => {
      const timing = { settleUpSec: 0.3, settleDownSec: 0.5 };
      let state = createAdaptationState(6.0);
      let step = stepAdaptation(state, { evTarget: 6.0, dtSec: 0, ...timing });
      state = step.state;
      expect(state.settled).toBe(true);
      expect(state.evDisplay).toBe(6.0);

      // Pan to bright sunlit limb at EV 12.0 -> a 6-stop brighten finishes inside the 10-stop settle time.
      let frames = 0;
      let rebasedCount = 0;
      while (frames < 300) {
        step = stepAdaptation(state, { evTarget: 12.0, dtSec: 1 / 60, ...timing });
        state = step.state;
        if (step.rebased) rebasedCount++;
        frames++;
        if (state.settled) break;
      }
      expect(state.settled).toBe(true);
      expect(state.evDisplay).toBe(12.0);
      expect(state.evBase).toBe(12.0);
      expect(frames / 60).toBeLessThan(0.3);
      expect(frames).toBeGreaterThan(6);
      expect(rebasedCount).toBeLessThan(10);
    });

    describe("settle-time model (exponential with a linear floor)", () => {
      /** Runs the controller to a constant target and returns when it first came within `within` EV, and when it settled. */
      function run(from: number, to: number, settleSec: number, fps = 60) {
        let state = createAdaptationState(from);
        state = { ...stepAdaptation(state, { evTarget: from, dtSec: 0, settleUpSec: settleSec, settleDownSec: settleSec }).state, settled: false };
        const dt = 1 / fps;
        let t = 0;
        let within1: number | null = null;
        let previous = state.evDisplay;
        let monotonic = true;
        let overshoot = 0;
        while (t < 30 && !state.settled) {
          state = stepAdaptation(state, { evTarget: to, dtSec: dt, settleUpSec: settleSec, settleDownSec: settleSec }).state;
          t += dt;
          if (to > from ? state.evDisplay < previous - 1e-9 : state.evDisplay > previous + 1e-9) monotonic = false;
          overshoot = Math.max(overshoot, to > from ? state.evDisplay - to : to - state.evDisplay);
          if (within1 === null && Math.abs(state.evDisplay - to) <= 1) within1 = t;
          previous = state.evDisplay;
        }
        return { settledAt: t, within1: within1 ?? t, monotonic, overshoot, final: state.evDisplay };
      }

      it("finishes a full 10-stop change in about the settle time, in both directions, with no exponential tail", () => {
        for (const settle of [0.3, 0.5, 1.2, 5]) {
          for (const [from, to] of [[2, 12], [14, 4]] as const) {
            const result = run(from, to, settle);
            expect(result.settledAt).toBeGreaterThan(settle * 0.85);
            expect(result.settledAt).toBeLessThan(settle * 1.1);
            expect(result.final).toBe(to);
          }
        }
      });

      it("is within one stop of a 10-stop change well before it settles", () => {
        const result = run(14, 4, 5);
        expect(result.within1).toBeLessThan(5 * 0.8);
      });

      it("finishes small changes sooner, matching the model's own prediction", () => {
        for (const swing of [0.5, 1, 3, 6, 10]) {
          const result = run(8, 8 + swing, 1);
          const predicted = adaptationSecondsForSwing(swing, 1);
          expect(Math.abs(result.settledAt - predicted)).toBeLessThan(0.08);
        }
        expect(run(8, 9, 1).settledAt).toBeLessThan(run(8, 18, 1).settledAt);
      });

      it("never overshoots or reverses, and is frame-rate independent", () => {
        for (const fps of [20, 30, 60, 144]) {
          const result = run(3, 13, 0.8, fps);
          expect(result.monotonic).toBe(true);
          expect(result.overshoot).toBeLessThanOrEqual(0);
          expect(Math.abs(result.settledAt - run(3, 13, 0.8, 60).settledAt)).toBeLessThan(0.12);
        }
      });

      it("snaps on a zero settle time (camera manual / linear presets)", () => {
        const state = createAdaptationState(5);
        const stepped = stepAdaptation({ ...state, initialized: true }, { evTarget: 12, dtSec: 1 / 60, settleUpSec: 0, settleDownSec: 0 });
        expect(stepped.state.evDisplay).toBe(12);
        expect(stepped.state.settled).toBe(true);
      });
    });

    describe("following a target that arrives in readings", () => {
      /**
       * A camera pans across the terminator so the true exposure ramps 14 -> 2 over `panSec`; the meter
       * reports it at `meterHz` after `latencySec`. Returns what the eye does: the lag behind the truth
       * once the pan ends, and how stair-stepped the motion is (the largest per-frame change, and how often
       * the display stalls while still far from the truth).
       */
      function follow(meterHz: number, settleSec: number, panSec = 1.5) {
        const fps = 60;
        const dt = 1 / fps;
        const truth = (t: number) => 14 - 12 * Math.min(1, t / panSec);
        let state = createAdaptationState(14);
        state = stepAdaptation(state, { evTarget: 14, dtSec: 0, settleUpSec: settleSec, settleDownSec: settleSec }).state;
        let target = 14;
        let nextReading = 0;
        const readings: Array<{ at: number; value: number }> = [];
        let lagAtPanEnd = 0;
        let maxJump = 0;
        let stallFrames = 0;
        let previous = state.evDisplay;
        for (let t = 0; t < panSec + 3; t += dt) {
          if (t >= nextReading) {
            readings.push({ at: t + 0.02, value: truth(t) });
            nextReading += 1 / meterHz;
          }
          while (readings.length && readings[0].at <= t) target = readings.shift()!.value;
          state = stepAdaptation(state, { evTarget: target, dtSec: dt, settleUpSec: settleSec, settleDownSec: settleSec }).state;
          maxJump = Math.max(maxJump, Math.abs(state.evDisplay - previous));
          if (Math.abs(state.evDisplay - previous) < 0.004 && Math.abs(state.evDisplay - truth(t)) > 0.5) stallFrames += 1;
          previous = state.evDisplay;
          if (Math.abs(t - panSec) < dt / 2) lagAtPanEnd = state.evDisplay - truth(t);
        }
        return { lagAtPanEnd, maxJump, stallSeconds: stallFrames * dt, final: state.evDisplay };
      }

      it("tracks a pan across the terminator more smoothly the faster it is metered", () => {
        const slow = follow(3, 0.5);
        const fast = follow(15, 0.5);
        expect(fast.final).toBeCloseTo(2, 1);
        expect(slow.final).toBeCloseTo(2, 1);
        expect(fast.stallSeconds).toBeLessThan(slow.stallSeconds + 1e-9);
        expect(fast.maxJump).toBeLessThan(slow.maxJump);
        expect(fast.lagAtPanEnd).toBeLessThan(slow.lagAtPanEnd);
        expect(fast.lagAtPanEnd).toBeLessThan(2.5);
      });

      it("the default preset is not stuck bright after turning from the sun into the dark", () => {
        const result = follow(15, EXPOSURE_PRESETS.auto.adaptDownSec);
        expect(result.lagAtPanEnd).toBeLessThan(2.5);
        expect(result.final).toBeCloseTo(2, 1);
      });

      it("the realistic eye preset keeps its lag", () => {
        const result = follow(15, EXPOSURE_PRESETS["human-eye"].adaptDownSec, 0.5);
        expect(result.lagAtPanEnd).toBeGreaterThan(5);
      });

      it("brakes cleanly without overshoot when the metered target reverses mid-transition", () => {
        let state = createAdaptationState(14);
        state = stepAdaptation(state, { evTarget: 14, dtSec: 0, settleUpSec: 0.3, settleDownSec: 0.5 }).state;
        // Ramp downward for 0.15s to build significant negative velocity
        for (let i = 0; i < 9; i++) {
          state = stepAdaptation(state, { evTarget: 2, dtSec: 1 / 60, settleUpSec: 0.3, settleDownSec: 0.5 }).state;
        }
        expect(state.evVelocity ?? 0).toBeLessThan(-5);
        const turnTarget = state.evDisplay + 0.5;
        let minEvAfterTurn = state.evDisplay;
        let maxEvAfterTurn = state.evDisplay;
        for (let i = 0; i < 60 && !state.settled; i++) {
          state = stepAdaptation(state, { evTarget: turnTarget, dtSec: 1 / 60, settleUpSec: 0.3, settleDownSec: 0.5 }).state;
          minEvAfterTurn = Math.min(minEvAfterTurn, state.evDisplay);
          maxEvAfterTurn = Math.max(maxEvAfterTurn, state.evDisplay);
        }
        expect(minEvAfterTurn).toBeGreaterThanOrEqual(turnTarget - 0.5 - 1e-9);
        expect(maxEvAfterTurn).toBeLessThanOrEqual(turnTarget + 1e-9);
        expect(state.settled).toBe(true);
        expect(state.evDisplay).toBe(turnTarget);
      });
    });

    it("detects teleports (>30° angular or >50% altitude jump) and snaps immediately", () => {
      const prev = { forwardEcef: [1, 0, 0] as Vec3, altitudeMeters: 1000 };
      expect(isCameraTeleport(prev, { forwardEcef: [0.99, 0.14, 0], altitudeMeters: 1100 })).toBe(false);
      expect(isCameraTeleport(prev, { forwardEcef: [0.5, 0.866, 0], altitudeMeters: 1000 })).toBe(true);
      expect(isCameraTeleport(prev, { forwardEcef: [1, 0, 0], altitudeMeters: 2500 })).toBe(true);

      const state = { initialized: true, evBase: 5, evDisplay: 5, evTarget: 5, settled: true };
      const snapped = stepAdaptation(state, {
        evTarget: 14.5,
        dtSec: 1 / 60,
        settleUpSec: 0.3,
        settleDownSec: 0.5,
        instantSnap: true,
      });
      expect(snapped.state.evDisplay).toBe(14.5);
      expect(snapped.state.evBase).toBe(14.5);
      expect(snapped.state.settled).toBe(true);
    });
  });

  describe("Stage 1: canonical ground-to-orbit analytical frustum scenarios", () => {
    const preset = EXPOSURE_PRESETS["human-eye"];
    const twilightMs = utcForSunElevation(45, 0, -3.4, true);
    // Orbital sunrise: subpoint in astronomical twilight/night (~-18° Sun) so Sun is right on the 20.3° depressed limb at 424 km.
    const orbitalSunriseMs = utcForSunElevation(0, 0, -18.5, false);
    const noonMs = utcForSunElevation(45, 0, 60, true);

    it("T1 -> T2 (Shot 1 at 1.7 km vs Shot 2 at 24 km looking down at twilight): eliminates the 5.3-stop dark cliff", () => {
      const obs1 = observerAtGeodetic(45, 0, 1_700);
      const obs2 = observerAtGeodetic(45, 0, 24_000);
      const ephem = solarEphemeris(twilightMs);
      const illum1 = computeSkyIllumination(atmosphere, ephem, obs1, { nightLuminance: 0.0002 });
      const illum2 = computeSkyIllumination(atmosphere, ephem, obs2, { nightLuminance: 0.0002 });

      // Confirm Shot 2 viewpoint really is in bright sunlight while ground is in twilight.
      expect(illum2.meteredLux).toBeGreaterThan(5_000);
      expect(illum1.surfaceSunElevationDeg).toBeCloseTo(-3.4, 0);

      const prior1 = evaluateAnalyticalFrustumPrior({
        atmosphere,
        illumination: illum1,
        groundLightTable: table,
        frustum: cameraBasis(obs1, obs1.north, 55),
        meterPattern: preset.meterPattern,
        highlightHeadroom: preset.highlightHeadroom,
      });
      const prior2 = evaluateAnalyticalFrustumPrior({
        atmosphere,
        illumination: illum2,
        groundLightTable: table,
        frustum: cameraBasis(obs2, obs2.north, 55),
        meterPattern: preset.meterPattern,
        highlightHeadroom: preset.highlightHeadroom,
      });

      const ev1 = adaptExposureTarget(prior1.meteredEv100, preset.adaptation, preset.meterRange);
      const ev2 = adaptExposureTarget(prior2.meteredEv100, preset.adaptation, preset.meterRange);
      // Pass criterion T2: ground brightness stays within ±0.7 EV of T1.
      expect(Math.abs(ev2 - ev1)).toBeLessThan(0.7);
    });

    it("T3 (Shot 5, 887 km nadir straight down at twilight): meters twilight ground without phantom off-screen limb darkening", () => {
      const obs = observerAtGeodetic(45, 0, 887_000);
      const illum = computeSkyIllumination(atmosphere, solarEphemeris(twilightMs), obs, { nightLuminance: 0.0002 });
      const prior = evaluateAnalyticalFrustumPrior({
        atmosphere,
        illumination: illum,
        groundLightTable: table,
        frustum: cameraBasis(obs, obs.north, 87),
        meterPattern: preset.meterPattern,
        highlightHeadroom: preset.highlightHeadroom,
      });
      const ev = adaptExposureTarget(prior.meteredEv100, preset.adaptation, preset.meterRange);
      expect(ev).toBeLessThan(12.0);
      expect(ev).toBeGreaterThan(4.0);
    });

    it("T4 (Shot 6, 424 km looking directly at sunrise limb over night/twilight): tightens EV into ~8.5-11 instead of blowing out at EV 3", () => {
      const obs = observerAtGeodetic(0, 0, 424_000);
      const illum = computeSkyIllumination(atmosphere, solarEphemeris(orbitalSunriseMs), obs, { nightLuminance: 0.0002 });
      const prior = evaluateAnalyticalFrustumPrior({
        atmosphere,
        illumination: illum,
        groundLightTable: table,
        // Horizon dip at 424 km is ~20.3°; pitch 22° centers the grazing sunrise limb over dark twilight ground.
        frustum: cameraBasis(obs, illum.sunHorizontal, 22),
        meterPattern: preset.meterPattern,
        highlightHeadroom: preset.highlightHeadroom,
      });
      const ev = adaptExposureTarget(prior.meteredEv100, preset.adaptation, preset.meterRange);
      expect(ev).toBeGreaterThan(7.5);
      expect(ev).toBeLessThan(12.5);
    });

    it("T5 (Deep Space 20,000 km looking at sunlit Earth surrounded by black space): exposes Earth cleanly near EV 14-15", () => {
      const obs = observerAtGeodetic(45, 0, 20_000_000);
      const illum = computeSkyIllumination(atmosphere, solarEphemeris(noonMs), obs, { nightLuminance: 0.0002 });
      const prior = evaluateAnalyticalFrustumPrior({
        atmosphere,
        illumination: illum,
        groundLightTable: table,
        frustum: cameraBasis(obs, obs.north, 90, 60, 16 / 9),
        meterPattern: preset.meterPattern,
        highlightHeadroom: preset.highlightHeadroom,
      });
      expect(prior.activeShare).toBeGreaterThan(0.05);
      expect(prior.activeShare).toBeLessThan(0.6);
      const ev = adaptExposureTarget(prior.meteredEv100, preset.adaptation, preset.meterRange);
      expect(ev).toBeGreaterThan(13.5);
      expect(ev).toBeLessThan(16.0);
    });
  });
});
