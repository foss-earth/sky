import { ATMOSPHERE, type Atmosphere, type Rgb } from "../atmosphere.js";
import {
  groundLightAt,
  luminance,
  whiteLuminanceForEv100,
  ev100ForWhiteLuminance,
  type SkyIllumination,
  type Vec3,
} from "../skyState.js";
import { DEG_TO_RAD } from "../units.js";

/**
 * Pure photometric exposure and perceptual adaptation math.
 *
 * Implements Stages 1, 3, and 4 of `docs/docs/proposals/photometric-exposure.html`
 * plus shared constants, spatial weights, LDR invertible Naka-Rushton encoding,
 * and camera/eye preset bundles. Zero renderer or Babylon dependencies.
 */

export const EXPOSURE_PIPELINES = ["hdr-gpu", "ldr-gpu", "analytical", "legacy"] as const;
export type ExposurePipeline = (typeof EXPOSURE_PIPELINES)[number];

export const EXPOSURE_PRESET_IDS = [
  "auto",
  "human-eye",
  "digital-camera",
  "manual-camera",
  "cartographic",
  "linear",
  "custom",
] as const;
export type ExposurePresetId = (typeof EXPOSURE_PRESET_IDS)[number];
export type NamedExposurePresetId = Exclude<ExposurePresetId, "custom">;

export const TONE_OPERATORS = ["naka-rushton", "agx", "pbr-neutral", "linear"] as const;
export type ToneOperator = (typeof TONE_OPERATORS)[number];

export const METER_PATTERNS = ["fovea", "matrix", "spot", "average"] as const;
export type MeterPattern = (typeof METER_PATTERNS)[number];

export type ExposureMode = "metered" | "fixed";

export interface EvRange {
  min: number;
  max: number;
}

export interface ExposurePresetBundle {
  readonly id: NamedExposurePresetId;
  readonly label: string;
  readonly mode: ExposureMode;
  readonly toneOperator: ToneOperator;
  readonly meterPattern: MeterPattern;
  readonly adaptation: number;
  readonly adaptUpSec: number;
  readonly adaptDownSec: number;
  readonly meterRange: EvRange;
  readonly highlightHeadroom: number;
  readonly nakaExponent: number;
  readonly scotopicStrength: number;
}

/**
 * Named camera/eye presets from Section 6 of the photometric exposure specification.
 *
 * `adaptUpSec` / `adaptDownSec` are SETTLE times: the seconds a large (10-stop) change takes to finish.
 * Smaller changes finish sooner (see `stepAdaptation`). `Auto` is the default and tuned for usability;
 * the physiological lag of a real eye (a bright flash after the dark, slow dark adaptation) is opt-in
 * as `Human Eye (Realistic)`.
 */
export const EXPOSURE_PRESETS: Readonly<Record<NamedExposurePresetId, ExposurePresetBundle>> = {
  auto: {
    id: "auto",
    label: "Auto (Fast)",
    mode: "metered",
    toneOperator: "naka-rushton",
    meterPattern: "fovea",
    adaptation: 0.75,
    adaptUpSec: 0.3,
    adaptDownSec: 0.5,
    meterRange: { min: 0.5, max: 16.5 },
    highlightHeadroom: 3.8,
    nakaExponent: 0.85,
    scotopicStrength: 0.35,
  },
  "human-eye": {
    id: "human-eye",
    label: "Human Eye (Realistic)",
    mode: "metered",
    toneOperator: "naka-rushton",
    meterPattern: "fovea",
    adaptation: 0.75,
    adaptUpSec: 1.2,
    adaptDownSec: 5.0,
    meterRange: { min: 0.5, max: 16.5 },
    highlightHeadroom: 3.8,
    nakaExponent: 0.85,
    scotopicStrength: 0.35,
  },
  "digital-camera": {
    id: "digital-camera",
    label: "Digital Camera (Auto)",
    mode: "metered",
    toneOperator: "agx",
    meterPattern: "matrix",
    adaptation: 1.0,
    adaptUpSec: 0.2,
    adaptDownSec: 0.3,
    meterRange: { min: -2.0, max: 17.0 },
    highlightHeadroom: 2.8,
    nakaExponent: 0.85,
    scotopicStrength: 0,
  },
  "manual-camera": {
    id: "manual-camera",
    label: "Digital Camera (Manual)",
    mode: "fixed",
    toneOperator: "agx",
    meterPattern: "matrix",
    adaptation: 1.0,
    adaptUpSec: 0,
    adaptDownSec: 0,
    meterRange: { min: -2.0, max: 17.0 },
    highlightHeadroom: 2.8,
    nakaExponent: 0.85,
    scotopicStrength: 0,
  },
  cartographic: {
    id: "cartographic",
    label: "Cartographic / Map",
    mode: "metered",
    toneOperator: "pbr-neutral",
    meterPattern: "matrix",
    adaptation: 0.75,
    adaptUpSec: 0.25,
    adaptDownSec: 0.4,
    meterRange: { min: 1.0, max: 16.0 },
    highlightHeadroom: 3.2,
    nakaExponent: 0.85,
    scotopicStrength: 0,
  },
  linear: {
    id: "linear",
    label: "Photometric / Linear",
    mode: "metered",
    toneOperator: "linear",
    meterPattern: "average",
    adaptation: 0.75,
    adaptUpSec: 0,
    adaptDownSec: 0,
    meterRange: { min: 1.0, max: 16.0 },
    highlightHeadroom: 3.0,
    nakaExponent: 0.85,
    scotopicStrength: 0,
  },
};

export interface ExposurePresetMatchInput {
  mode: ExposureMode;
  toneOperator: ToneOperator;
  meterPattern: MeterPattern;
  adaptation: number;
  adaptUpSec: number;
  adaptDownSec: number;
  meterRange: EvRange;
  highlightHeadroom: number;
  nakaExponent: number;
  scotopicStrength: number;
}

const PRESET_EPSILON = 1e-3;
const approxEqual = (a: number, b: number): boolean => Math.abs(a - b) <= PRESET_EPSILON;

/** Returns the matching named preset ID for the given parameter values, or `"custom"`. */
export function matchExposurePreset(input: ExposurePresetMatchInput): ExposurePresetId {
  for (const id of Object.keys(EXPOSURE_PRESETS) as NamedExposurePresetId[]) {
    const preset = EXPOSURE_PRESETS[id];
    if (input.mode !== preset.mode) continue;
    if (input.toneOperator !== preset.toneOperator) continue;
    if (!approxEqual(input.adaptUpSec, preset.adaptUpSec)) continue;
    if (!approxEqual(input.adaptDownSec, preset.adaptDownSec)) continue;
    if (!approxEqual(input.scotopicStrength, preset.scotopicStrength)) continue;
    if (input.toneOperator === "naka-rushton" && !approxEqual(input.nakaExponent, preset.nakaExponent)) continue;
    if (preset.mode === "metered") {
      if (input.meterPattern !== preset.meterPattern) continue;
      if (!approxEqual(input.adaptation, preset.adaptation)) continue;
      if (!approxEqual(input.meterRange.min, preset.meterRange.min)) continue;
      if (!approxEqual(input.meterRange.max, preset.meterRange.max)) continue;
      if (!approxEqual(input.highlightHeadroom, preset.highlightHeadroom)) continue;
    }
    return id;
  }
  return "custom";
}

// ─── Shared photometric constants ──────────────────────────────────────

/** Total histogram bins (bin 0 = space-floor/underflow, bins 1..62 = [-10, +10] EV, bin 63 = overflow). */
export const EXPOSURE_HISTOGRAM_BINS = 256;
/** Number of interior log2 bins spanning [HISTOGRAM_MIN_REL_EV, HISTOGRAM_MAX_REL_EV]. */
export const HISTOGRAM_INTERIOR_BINS = EXPOSURE_HISTOGRAM_BINS - 2;
/**
 * The window is asymmetric on purpose. A frame is rendered at `evBase`, and an ISO 2720 reading is
 * `log2(L_rel) + 3 + log2(white / 2^evBase)`, so [-26, +16] relative stops (254 interior bins at
 * 0.165 EV/bin) let a single reading see ~22.7 EV darker (starlight night from noon) and ~19.3 EV
 * brighter (sunlit limb from EV -2 night) in one measurement with zero clamping or rebase chains.
 */
export const HISTOGRAM_MIN_REL_EV = -26.0;
export const HISTOGRAM_MAX_REL_EV = 16.0;
export const HISTOGRAM_BIN_WIDTH_EV = (HISTOGRAM_MAX_REL_EV - HISTOGRAM_MIN_REL_EV) / HISTOGRAM_INTERIOR_BINS;

/** Luminance below which pixels are treated as empty space / airglow floor, cd/m². */
export const SPACE_FLOOR_CD_PER_M2 = 0.001;
/** Minimum weighted viewport share above the space floor before empty space is rejected. */
export const ACTIVE_SHARE_THRESHOLD = 0.03;

/** Fixed physical daylight reference (sunny noon), EV100. */
export const EV_REF = 15.0;
/** Adaptation settle deadband in EV; inside this band adaptation snaps and stops requesting frames. */
export const SETTLE_DEADBAND_EV = 0.03;
/** Threshold in EV between `evDisplay` and `evBase` before rebasing scene lighting/dome uploads. */
export const REBASE_THRESHOLD_EV = 1.5;

/** Teleport snap thresholds: >30° view rotation or >50% altitude jump. */
export const TELEPORT_ANGLE_DEG = 30;
export const TELEPORT_ALTITUDE_RATIO = 0.5;
const TELEPORT_COS_THRESHOLD = Math.cos(TELEPORT_ANGLE_DEG * DEG_TO_RAD);

/** Parameters for invertible Naka-Rushton encoding in `ldr-gpu` (Path 1B-ldr) mode. */
export const LDR_ENCODE_SIGMA = 0.5;
export const LDR_ENCODE_N = 0.85;
export const LDR_INVERSE_MIN_DENOM = 0.004;

// ─── Invertible LDR Naka-Rushton helpers (Path 1B-ldr) ─────────────────

/** Forward invertible Naka-Rushton compression of linear exposure-relative radiance `L_rel >= 0` into `[0, 1)`. */
export function encodeLdrNakaRushton(
  lin: number,
  sigma: number = LDR_ENCODE_SIGMA,
  n: number = LDR_ENCODE_N,
): number {
  const x = Math.max(0, lin);
  if (x <= 0) return 0;
  const xn = x ** n;
  const sn = sigma ** n;
  return xn / (xn + sn);
}

/** Inverse Naka-Rushton decode recovering linear exposure-relative radiance from compressed `y ∈ [0, 1]`. */
export function decodeLdrNakaRushton(
  y: number,
  sigma: number = LDR_ENCODE_SIGMA,
  n: number = LDR_ENCODE_N,
): number {
  const yc = Math.min(1, Math.max(0, y));
  if (yc <= 0) return 0;
  const denom = Math.max(1 - yc, LDR_INVERSE_MIN_DENOM);
  return sigma * (yc / denom) ** (1 / n);
}

// ─── Spatial weighting (shared with WGSL Stage 2) ──────────────────────

/**
 * Integer spatial metering weight in `[0, 16]` for squared normalized device radius
 * `r2 = ndcX² + ndcY²` (center = 0, screen edge = 1, corner = 2).
 */
export function spatialWeight(pattern: MeterPattern, r2: number): number {
  switch (pattern) {
    case "fovea":
      return Math.round(1.0 + 15.0 * Math.exp(-r2 / 0.18));
    case "matrix":
      return Math.round(4.0 + 12.0 * Math.exp(-r2 / 0.65));
    case "spot":
      return r2 < 0.04 ? 16 : 0;
    case "average":
      return 8;
  }
}

/** Maps a metering pattern ID to its numeric WGSL uniform index. */
export function meterPatternIndex(pattern: MeterPattern): number {
  switch (pattern) {
    case "fovea": return 0;
    case "matrix": return 1;
    case "spot": return 2;
    case "average": return 3;
  }
}

/** Maps a tone operator ID to its numeric WGSL uniform index. */
export function toneOperatorIndex(operator: ToneOperator): number {
  switch (operator) {
    case "naka-rushton": return 0;
    case "agx": return 1;
    case "pbr-neutral": return 2;
    case "linear": return 3;
  }
}

// ─── Histogram bin indexing ────────────────────────────────────────────

/**
 * Maps an exposure-relative linear luminance `relLum = L / whiteLuminance(frameEvBase)`
 * into histogram bin `0..63`.
 *
 * Bin 0 collects taps below `spaceFloorRel` (or `<= 2^-10` when `spaceFloorRel <= 0`).
 * Active taps with `relLum >= spaceFloorRel` land in bins 1..62 (`[-10, +10] EV`) or bin 63 (`>= +10 EV`).
 */
export function binIndexForRelativeLuminance(relLum: number, spaceFloorRel: number = 0): number {
  if (!(relLum > 0)) return 0;
  if (spaceFloorRel > 0 && relLum < spaceFloorRel) return 0;
  const relEv = Math.log2(relLum);
  if (relEv <= HISTOGRAM_MIN_REL_EV) {
    return spaceFloorRel > 0 ? 1 : 0;
  }
  if (relEv >= HISTOGRAM_MAX_REL_EV) return EXPOSURE_HISTOGRAM_BINS - 1;
  const norm = (relEv - HISTOGRAM_MIN_REL_EV) / (HISTOGRAM_MAX_REL_EV - HISTOGRAM_MIN_REL_EV);
  return 1 + Math.min(HISTOGRAM_INTERIOR_BINS - 1, Math.max(0, Math.floor(norm * HISTOGRAM_INTERIOR_BINS)));
}

/** Lower and upper exposure-relative EV bounds of bin `b ∈ [0, 63]`. */
export function binBoundsRelEv(bin: number): readonly [number, number] {
  if (bin <= 0) return [HISTOGRAM_MIN_REL_EV, HISTOGRAM_MIN_REL_EV];
  if (bin >= EXPOSURE_HISTOGRAM_BINS - 1) return [HISTOGRAM_MAX_REL_EV, HISTOGRAM_MAX_REL_EV];
  const low = HISTOGRAM_MIN_REL_EV + (bin - 1) * HISTOGRAM_BIN_WIDTH_EV;
  return [low, low + HISTOGRAM_BIN_WIDTH_EV];
}

/** Center exposure-relative EV of bin `b ∈ [0, 63]`. */
export function binCenterRelEv(bin: number): number {
  if (bin <= 0) return HISTOGRAM_MIN_REL_EV;
  if (bin >= EXPOSURE_HISTOGRAM_BINS - 1) return HISTOGRAM_MAX_REL_EV;
  return HISTOGRAM_MIN_REL_EV + (bin - 0.5) * HISTOGRAM_BIN_WIDTH_EV;
}

// ─── Stage 3: Histogram metering evaluator ─────────────────────────────

export interface HistogramMeterConfig {
  /** Stops of highlight headroom reserved below display white for P92 highlights (e.g. 3.8 for Human Eye). */
  highlightHeadroom: number;
  /** Space-black floor in cd/m² (default 0.001). */
  spaceFloorCdPerM2?: number;
  /** Minimum weighted active fraction required to reject empty space (default 0.03). */
  activeShareThreshold?: number;
}

export interface HistogramMeterResult {
  meteredEv100: number;
  keyEv100: number;
  highlightEv100: number;
  activeShare: number;
  totalWeight: number;
}

/**
 * Evaluates a 64-bin weighted log2 exposure-relative luminance histogram tagged with
 * `frameEvBase` into reflected-light EV100 readings (Stage 3).
 */
export function evaluateHistogramMeter(
  bins: ArrayLike<number>,
  frameEvBase: number,
  config: HistogramMeterConfig,
): HistogramMeterResult {
  const spaceFloor = config.spaceFloorCdPerM2 ?? SPACE_FLOOR_CD_PER_M2;
  const activeThreshold = config.activeShareThreshold ?? ACTIVE_SHARE_THRESHOLD;
  const logWhite = Math.log2(whiteLuminanceForEv100(frameEvBase));
  const logSpaceFloor = Math.log2(Math.max(spaceFloor, 1e-12));
  const lastBin = EXPOSURE_HISTOGRAM_BINS - 1;
  const logMin = logWhite + HISTOGRAM_MIN_REL_EV;
  const logMax = logWhite + HISTOGRAM_MAX_REL_EV;
  const subFloorLog = logMin < logSpaceFloor ? logMin : logSpaceFloor;
  const binW = HISTOGRAM_BIN_WIDTH_EV;

  let totalWeight = 0;
  let activeWeight = 0;
  let firstActiveBin = EXPOSURE_HISTOGRAM_BINS;

  const w0Raw = bins[0];
  if (w0Raw > 0) totalWeight += w0Raw;

  for (let b = 1; b < lastBin; b++) {
    const wRaw = bins[b];
    const w = wRaw > 0 ? wRaw : 0;
    const relLow = HISTOGRAM_MIN_REL_EV + (b - 1) * binW;
    const logLow = logWhite + relLow;
    const logHigh = logWhite + (relLow + binW);
    if (0.5 * (logLow + logHigh) >= logSpaceFloor) {
      if (b < firstActiveBin) firstActiveBin = b;
      activeWeight += w;
    }
    totalWeight += w;
  }

  const wLastRaw = bins[lastBin];
  const wLast = wLastRaw > 0 ? wLastRaw : 0;
  totalWeight += wLast;
  if (logMax >= logSpaceFloor) {
    if (lastBin < firstActiveBin) firstActiveBin = lastBin;
    activeWeight += wLast;
  }

  if (!(totalWeight > 0)) {
    return {
      meteredEv100: frameEvBase,
      keyEv100: frameEvBase,
      highlightEv100: frameEvBase,
      activeShare: 0,
      totalWeight: 0,
    };
  }

  const activeShare = activeWeight / totalWeight;
  const useActiveOnly = activeShare >= activeThreshold && activeWeight > 0;
  const domainWeight = useActiveOnly ? activeWeight : totalWeight;

  // Weighted mean over percentile [10%, 95%] of the selected domain, with exact fractional bin slicing.
  const lowCut = 0.10 * domainWeight;
  const highCut = 0.95 * domainWeight;
  const p92Cut = 0.92 * domainWeight;

  let cumulative = 0;
  let keySum = 0;
  let keyWeight = 0;
  let logLHi = logMax;
  let foundP92 = false;

  const startBin = useActiveOnly ? firstActiveBin : 0;
  for (let b = startBin; b < EXPOSURE_HISTOGRAM_BINS; b++) {
    const wRaw = bins[b];
    if (!(wRaw > 0)) continue;
    const w = wRaw;
    const next = cumulative + w;
    let logLow: number;
    let logSpan: number;
    if (b === 0) {
      logLow = subFloorLog;
      logSpan = 0;
    } else if (b === lastBin) {
      logLow = logMax;
      logSpan = 0;
    } else {
      const relLow = HISTOGRAM_MIN_REL_EV + (b - 1) * binW;
      logLow = logWhite + relLow;
      logSpan = (logWhite + (relLow + binW)) - logLow;
    }

    // Overlap with [lowCut, highCut]
    const overlapStart = cumulative > lowCut ? cumulative : lowCut;
    const overlapEnd = next < highCut ? next : highCut;
    if (overlapEnd > overlapStart) {
      const invW = 1 / w;
      const f0 = (overlapStart - cumulative) * invW;
      const f1 = (overlapEnd - cumulative) * invW;
      const midLog = logLow + 0.5 * (f0 + f1) * logSpan;
      const sliceW = overlapEnd - overlapStart;
      keySum += midLog * sliceW;
      keyWeight += sliceW;
    }

    // Smooth 92nd percentile
    if (!foundP92 && next >= p92Cut) {
      const rawF = (p92Cut - cumulative) / w;
      const f = rawF < 0 ? 0 : rawF > 1 ? 1 : rawF;
      logLHi = logLow + f * logSpan;
      foundP92 = true;
    }

    cumulative = next;
  }

  const logLKey = keyWeight > 0 ? keySum / keyWeight : logLHi;
  // ISO 2720 reflected-light meter: EV100 = log2(L * 100 / K) with K = 12.5 => log2(L) + 3.0.
  const keyEv100 = logLKey + 3.0;
  const highlightEv100 = logLHi + 3.0 - config.highlightHeadroom;
  const meteredEv100 = Math.max(keyEv100, highlightEv100);

  return {
    meteredEv100,
    keyEv100,
    highlightEv100,
    activeShare,
    totalWeight,
  };
}

// ─── Stage 4: Perceptual adaptation controller ─────────────────────────

/**
 * Applies Stevens' power-law perceptual compression below `EV_REF = 15.0`
 * (and 1:1 above `EV_REF` so super-bright scenes never clip), then clamps to `meterRange`.
 */
export function adaptExposureTarget(
  meteredEv100: number,
  adaptation: number,
  meterRange: EvRange,
): number {
  const alpha = Math.min(1, Math.max(0, adaptation));
  const adapted = meteredEv100 >= EV_REF ? meteredEv100 : EV_REF - alpha * (EV_REF - meteredEv100);
  const low = Math.min(meterRange.min, meterRange.max);
  const high = Math.max(meterRange.min, meterRange.max);
  return Math.min(high, Math.max(low, adapted));
}

export interface CameraPoseSample {
  /** Unit forward direction in ECEF. */
  forwardEcef: Vec3;
  /** Observer altitude in meters. */
  altitudeMeters: number;
}

/**
 * Returns true when the camera underwent a large discontinuous jump
 * (>30° angular jump or >50% altitude jump) that should snap adaptation immediately.
 */
export function isCameraTeleport(
  previous: CameraPoseSample | null,
  current: CameraPoseSample,
): boolean {
  if (!previous) return true;
  const fDot =
    previous.forwardEcef[0] * current.forwardEcef[0] +
    previous.forwardEcef[1] * current.forwardEcef[1] +
    previous.forwardEcef[2] * current.forwardEcef[2];
  if (fDot < TELEPORT_COS_THRESHOLD) return true;
  const prevAlt = Math.max(0, previous.altitudeMeters);
  const nextAlt = Math.max(0, current.altitudeMeters);
  const denom = Math.max(prevAlt, 50);
  if (Math.abs(nextAlt - prevAlt) / denom > TELEPORT_ALTITUDE_RATIO) return true;
  return false;
}

export interface AdaptationState {
  initialized: boolean;
  evBase: number;
  evDisplay: number;
  evTarget: number;
  /** Current display adaptation rate in EV/s (critically-damped continuity across histogram ticks). */
  evVelocity?: number;
  settled: boolean;
}

/** The size of the change, in stops, that a settle time describes. */
export const ADAPT_REFERENCE_SWING_EV = 10;
/** The change, in stops, below which adaptation finishes at a steady linear tail speed. */
export const ADAPT_LINEAR_FLOOR_EV = 0.25;

/** Solves `(1 + u) * exp(-u) = ratio` for `u > 0` (exact critically-damped step decay). */
function solveCriticallyDampedU(ratio: number): number {
  const target = Math.min(0.999999, Math.max(1e-9, ratio));
  let u = Math.max(0.5, -Math.log(target));
  for (let i = 0; i < 20; i++) {
    const e = Math.exp(-u);
    const f = (1 + u) * e - target;
    const df = -u * e;
    u = Math.max(1e-6, u - f / df);
  }
  return u;
}

const ADAPT_CRIT_FLOOR_U = solveCriticallyDampedU(ADAPT_LINEAR_FLOOR_EV / ADAPT_REFERENCE_SWING_EV);
const ADAPT_CRIT_TAIL_U = (1 + ADAPT_CRIT_FLOOR_U) / ADAPT_CRIT_FLOOR_U;
const ADAPT_CRIT_SPEED_FACTOR = ADAPT_CRIT_FLOOR_U / (1 + ADAPT_CRIT_FLOOR_U);
/** Dimensionless `omega * settleSec` for a 10-stop critically-damped step + continuous linear tail. */
export const ADAPT_SETTLE_PER_TAU = ADAPT_CRIT_FLOOR_U + ADAPT_CRIT_TAIL_U;

/** The time constant `1 / omega` that makes a full 10-stop change take `settleSec` to finish. */
export function adaptationTauForSettle(settleSec: number): number {
  return Math.max(0, settleSec) / ADAPT_SETTLE_PER_TAU;
}

/** Seconds a change of `swingEv` stops takes to finish at a given settle time (the model's own prediction). */
export function adaptationSecondsForSwing(swingEv: number, settleSec: number): number {
  const tau = adaptationTauForSettle(settleSec);
  const swing = Math.abs(swingEv);
  if (tau <= 0 || swing <= 0) return 0;
  const omega = 1 / tau;
  const vFloor = omega * ADAPT_LINEAR_FLOOR_EV * ADAPT_CRIT_SPEED_FACTOR;
  if (swing <= ADAPT_LINEAR_FLOOR_EV) return swing / vFloor;
  const u = solveCriticallyDampedU(ADAPT_LINEAR_FLOOR_EV / swing);
  return (u + ADAPT_CRIT_TAIL_U) / omega;
}

export interface AdaptationStepInput {
  evTarget: number;
  dtSec: number;
  /** Seconds a 10-stop brightening takes to finish (0 snaps). */
  settleUpSec: number;
  /** Seconds a 10-stop darkening takes to finish (0 snaps). */
  settleDownSec: number;
  instantSnap?: boolean;
  /** When true (e.g. analytical mode with no PostProcess 0), keep `evBase === evDisplay` every frame. */
  syncBaseImmediate?: boolean;
  deadbandEv?: number;
  rebaseThresholdEv?: number;
}

export interface AdaptationStepResult {
  state: AdaptationState;
  /** True when `evBase` changed on this step and scene lighting/dome should be rebased. */
  rebased: boolean;
}

export function createAdaptationState(initialEv100: number = EV_REF): AdaptationState {
  return {
    initialized: false,
    evBase: initialEv100,
    evDisplay: initialEv100,
    evTarget: initialEv100,
    evVelocity: 0,
    settled: true,
  };
}

/**
 * Advances the asymmetric critically-damped temporal adaptation controller by `dtSec` (Stage 4).
 *
 * Uses the exact closed-form critically-damped spring with a zero-overshoot velocity brake
 * (when the target flips behind the current travel direction) and a C1-continuous linear tail
 * below `ADAPT_LINEAR_FLOOR_EV` so every transition finishes in finite time with zero overshoot,
 * zero oscillation, and smooth velocity across discrete 15 Hz histogram updates.
 */
export function stepAdaptation(
  prev: AdaptationState,
  input: AdaptationStepInput,
): AdaptationStepResult {
  const deadband = input.deadbandEv ?? SETTLE_DEADBAND_EV;
  const rebaseThreshold = input.rebaseThresholdEv ?? REBASE_THRESHOLD_EV;
  const evTarget = input.evTarget;

  if (!prev.initialized || input.instantSnap) {
    return {
      state: {
        initialized: true,
        evBase: evTarget,
        evDisplay: evTarget,
        evTarget,
        evVelocity: 0,
        settled: true,
      },
      rebased: true,
    };
  }

  const delta = evTarget - prev.evDisplay;
  const settleSec = delta > 0 ? input.settleUpSec : input.settleDownSec;
  const tau = adaptationTauForSettle(settleSec);

  let evDisplay: number;
  let evVelocity: number;
  let settled: boolean;

  if (tau <= 0 || Math.abs(delta) < deadband) {
    evDisplay = evTarget;
    evVelocity = 0;
    settled = true;
  } else {
    const dt = Math.max(0, input.dtSec);
    const mag = Math.abs(delta);
    const omega = 1 / tau;
    const vFloor = omega * ADAPT_LINEAR_FLOOR_EV * ADAPT_CRIT_SPEED_FACTOR;
    // Brake velocity to zero if the target flipped behind our travel direction (guarantees zero overshoot).
    const prevVel = prev.evVelocity ?? 0;
    const v0 = prevVel * delta < 0 ? 0 : prevVel;
    const e0 = prev.evDisplay - evTarget;
    const k = Math.exp(-omega * dt);
    const c = v0 + omega * e0;
    const eNew = (e0 + c * dt) * k;
    const vNew = (v0 - omega * c * dt) * k;
    const stepLin = vFloor * dt;

    if (mag <= ADAPT_LINEAR_FLOOR_EV) {
      const move = Math.min(mag, stepLin);
      evDisplay = prev.evDisplay + Math.sign(delta) * move;
      evVelocity = Math.sign(delta) * vFloor;
    } else {
      // Clamp to target in case extreme initial velocity would cross it.
      if (eNew * e0 <= 0) {
        evDisplay = evTarget;
        evVelocity = 0;
      } else {
        evDisplay = evTarget + eNew;
        evVelocity = vNew;
      }
    }

    if (Math.abs(evTarget - evDisplay) < deadband) {
      evDisplay = evTarget;
      evVelocity = 0;
      settled = true;
    } else {
      settled = false;
    }
  }

  const baseDrift = Math.abs(evDisplay - prev.evBase);
  const shouldRebase =
    Boolean(input.syncBaseImmediate) ||
    baseDrift > rebaseThreshold ||
    (!prev.settled && settled && baseDrift > 1e-4);

  const evBase = shouldRebase ? evDisplay : prev.evBase;

  return {
    state: {
      initialized: true,
      evBase,
      evDisplay,
      evTarget,
      evVelocity,
      settled,
    },
    rebased: shouldRebase,
  };
}

// ─── Stage 1: Analytical 25-ray frustum prior ──────────────────────────

/** 5×5 stratified NDC coordinates in [-0.85, +0.85]². */
export const PRIOR_NDC_GRID = [-0.85, -0.425, 0, 0.425, 0.85] as const;

export interface FrustumBasis {
  /** Unit forward direction of the camera in ECEF. */
  forwardEcef: Vec3;
  /** Unit right direction of the camera in ECEF. */
  rightEcef: Vec3;
  /** Unit up direction of the camera in ECEF. */
  upEcef: Vec3;
  /** `tan(fovY / 2)`. */
  tanHalfFovY: number;
  /** Viewport width / height. */
  aspect: number;
}

export interface AnalyticalFrustumPriorInput {
  atmosphere: Atmosphere;
  illumination: SkyIllumination;
  groundLightTable: Float32Array;
  frustum: FrustumBasis;
  meterPattern: MeterPattern;
  highlightHeadroom: number;
  /** Integration steps along atmospheric paths (default 8). */
  integrationSteps?: number;
  /** Optional custom ray direction generator overriding the pinhole basis. */
  rayDirectionAtNdc?: (ndcX: number, ndcY: number) => Vec3;
}

export interface AnalyticalFrustumPriorResult extends HistogramMeterResult {
  /** Reference EV base used to bin the 25 analytical rays. */
  frameEvBase: number;
  /** Populated 64-bin weighted histogram (for inspection/tests). */
  bins: Uint32Array;
}

const dot3 = (a: Readonly<Vec3>, b: Readonly<Vec3>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function rayDirectionFromBasis(basis: FrustumBasis, ndcX: number, ndcY: number): Vec3 {
  const sx = ndcX * basis.aspect * basis.tanHalfFovY;
  const sy = ndcY * basis.tanHalfFovY;
  const x = basis.forwardEcef[0] + sx * basis.rightEcef[0] + sy * basis.upEcef[0];
  const y = basis.forwardEcef[1] + sx * basis.rightEcef[1] + sy * basis.upEcef[1];
  const z = basis.forwardEcef[2] + sx * basis.rightEcef[2] + sy * basis.upEcef[2];
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/**
 * Evaluates Stage 1: casts a 5×5 stratified ray grid in NDC `[-0.85, 0.85]²` through
 * the active camera frustum, intersects Earth (`R = ATMOSPHERE.planetRadiusMeters`) or
 * samples sky/limb/space radiance along each ray, and deposits into the shared 64-bin
 * weighted histogram consumed by Stage 3.
 */
export function evaluateAnalyticalFrustumPrior(
  input: AnalyticalFrustumPriorInput,
): AnalyticalFrustumPriorResult {
  const { atmosphere, illumination, groundLightTable: table, frustum, meterPattern } = input;
  const steps = Math.max(4, Math.round(input.integrationSteps ?? 8));
  const rg = ATMOSPHERE.planetRadiusMeters;
  const altitude = Math.max(0, illumination.observer.altitudeMeters);
  const r0 = rg + altitude;
  const up = illumination.observer.up;
  const sunDir = illumination.sunDirection;
  const muSun = Math.min(1, Math.max(-1, dot3(up, sunDir)));
  const solarLux = illumination.solarIlluminanceLux;
  const albedo = atmosphere.parameters.groundAlbedo;
  const albedoOverPi = albedo / Math.PI;
  const nightLum = Math.max(0, illumination.nightLuminance);
  const moon = illumination.moon;
  const moonDir = moon ? moon.direction : null;
  const muMoon = moonDir ? Math.min(1, Math.max(-1, dot3(up, moonDir))) : 0;

  const rayLums = new Float64Array(25);
  const rayWeights = new Uint32Array(25);
  const scratch: Rgb = [0, 0, 0];
  const groundRgb: Rgb = [0, 0, 0];
  let rayCount = 0;
  let maxLum = 0;

  for (let row = 0; row < PRIOR_NDC_GRID.length; row++) {
    const ndcY = PRIOR_NDC_GRID[row];
    for (let col = 0; col < PRIOR_NDC_GRID.length; col++) {
      const ndcX = PRIOR_NDC_GRID[col];
      const weight = spatialWeight(meterPattern, ndcX * ndcX + ndcY * ndcY);
      if (weight <= 0) continue;

      const dir = input.rayDirectionAtNdc
        ? input.rayDirectionAtNdc(ndcX, ndcY)
        : rayDirectionFromBasis(frustum, ndcX, ndcY);

      const mu = Math.min(1, Math.max(-1, dot3(dir, up)));
      const nu = Math.min(1, Math.max(-1, dot3(dir, sunDir)));
      const groundDisc = r0 * r0 * (mu * mu - 1) + rg * rg;
      const hitsGround = mu < 0 && groundDisc >= 0;

      let lum: number;
      if (hitsGround) {
        const hitDist = Math.max(0, -r0 * mu - Math.sqrt(groundDisc));
        const groundMuSun = Math.min(1, Math.max(-1, (r0 * muSun + hitDist * nu) / rg));

        if (hitDist < 1000 && altitude < 1000) {
          // Very short ground path: transmittance ≈ 1, airlight ≈ 0 -> O(1) groundLightTable lookup.
          groundLightAt(table, groundMuSun, groundRgb);
          let r = groundRgb[0] * solarLux;
          let g = groundRgb[1] * solarLux;
          let b = groundRgb[2] * solarLux;
          if (moon && moonDir) {
            const nuMoon = Math.min(1, Math.max(-1, dot3(dir, moonDir)));
            const groundMuMoon = Math.min(1, Math.max(-1, (r0 * muMoon + hitDist * nuMoon) / rg));
            groundLightAt(table, groundMuMoon, groundRgb);
            r += groundRgb[0] * moon.extraterrestrial[0];
            g += groundRgb[1] * moon.extraterrestrial[1];
            b += groundRgb[2] * moon.extraterrestrial[2];
          }
          const nightLux = Math.PI * nightLum;
          r = (r + nightLux) * albedoOverPi;
          g = (g + nightLux) * albedoOverPi;
          b = (b + nightLux) * albedoOverPi;
          lum = luminance([r, g, b]);
        } else {
          // Finite-path transmittance + airlight + sunlit ground reflectance from atmosphere model.
          atmosphere.radiance(altitude, mu, muSun, nu, steps, scratch);
          let r = scratch[0] * solarLux + nightLum * albedo;
          let g = scratch[1] * solarLux + nightLum * albedo;
          let b = scratch[2] * solarLux + nightLum * albedo;
          if (moon && moonDir) {
            const nuMoon = Math.min(1, Math.max(-1, dot3(dir, moonDir)));
            const groundMuMoon = Math.min(1, Math.max(-1, (r0 * muMoon + hitDist * nuMoon) / rg));
            groundLightAt(table, groundMuMoon, groundRgb);
            r += groundRgb[0] * moon.extraterrestrial[0] * albedoOverPi;
            g += groundRgb[1] * moon.extraterrestrial[1] * albedoOverPi;
            b += groundRgb[2] * moon.extraterrestrial[2] * albedoOverPi;
          }
          lum = luminance([r, g, b]);
        }
      } else {
        // Sky, sunlit limb, or empty space.
        atmosphere.radiance(altitude, mu, muSun, nu, steps, scratch);
        let r = scratch[0] * solarLux + nightLum;
        let g = scratch[1] * solarLux + nightLum;
        let b = scratch[2] * solarLux + nightLum;
        if (moon && moonDir) {
          const nuMoon = Math.min(1, Math.max(-1, dot3(dir, moonDir)));
          atmosphere.radiance(altitude, mu, muMoon, nuMoon, Math.max(4, steps >> 1), groundRgb);
          r += groundRgb[0] * moon.extraterrestrial[0];
          g += groundRgb[1] * moon.extraterrestrial[1];
          b += groundRgb[2] * moon.extraterrestrial[2];
        }
        lum = luminance([r, g, b]);
      }

      const safeLum = Math.max(0, Number.isFinite(lum) ? lum : 0);
      rayLums[rayCount] = safeLum;
      rayWeights[rayCount] = weight;
      if (safeLum > maxLum) maxLum = safeLum;
      rayCount++;
    }
  }

  // Pick a frameEvBase so the brightest ray sits around +2 EV inside the histogram window.
  const frameEvBase =
    maxLum > 0
      ? Math.min(22, Math.max(-14, ev100ForWhiteLuminance(maxLum) - 2))
      : 0;
  const white = whiteLuminanceForEv100(frameEvBase);
  const spaceFloorRel = SPACE_FLOOR_CD_PER_M2 / white;

  const bins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
  for (let i = 0; i < rayCount; i++) {
    const bin = binIndexForRelativeLuminance(rayLums[i] / white, spaceFloorRel);
    bins[bin] += rayWeights[i];
  }

  const meter = evaluateHistogramMeter(bins, frameEvBase, {
    highlightHeadroom: input.highlightHeadroom,
  });

  return {
    ...meter,
    frameEvBase,
    bins,
  };
}
