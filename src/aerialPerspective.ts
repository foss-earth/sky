import { ATMOSPHERE, miePhase, rayleighPhase, type Atmosphere, type Rgb } from "./atmosphere.js";
import { luminance, MOONLIT_SKY_SHARE, type SkyIllumination } from "./skyState.js";
import { DEG_TO_RAD } from "./units.js";

/**
 * Finite-segment atmospheric transfer (aerial perspective) for world geometry:
 *   eye radiance = transmittance(eye -> p) * surface radiance + inScatter(eye -> p)
 *
 * Uses the exact same physical atmosphere parameters, densities, phase functions,
 * transmittance table and multiple-scattering table as `atmosphere.ts` and `skyState.ts`,
 * so distant terrain converges continuously onto the sky dome at the horizon and
 * vanishes identically to (T = [1,1,1], S = [0,0,0]) at zero air path.
 */

const RG = ATMOSPHERE.planetRadiusMeters;
const RT = ATMOSPHERE.planetRadiusMeters + ATMOSPHERE.thicknessMeters;
const INV_RAYLEIGH_H = 1 / ATMOSPHERE.rayleighScaleHeightMeters;
const INV_MIE_H = 1 / ATMOSPHERE.mieScaleHeightMeters;

function logMean(a: number, b: number, length: number): number {
  if (a <= 0 || b <= 0) return 0.5 * (a + b) * length;
  const ratio = Math.log(b / a);
  return Math.abs(ratio) < 1e-5 ? 0.5 * (a + b) * length : ((b - a) / ratio) * length;
}

function ozoneDensity(height: number): number {
  return Math.max(0, 1 - Math.abs(height - ATMOSPHERE.ozoneCenterMeters) / ATMOSPHERE.ozoneHalfWidthMeters);
}

/** Result of finite-segment atmospheric transfer in physical units (luminance in cd/m²). */
export interface AerialPerspectiveSample {
  transmittance: Rgb;
  /** In-scattered luminance along the finite air segment, cd/m² in each band. */
  inScatterLuminance: Rgb;
}

/** Clipped finite ray segment inside the spherical atmosphere shell [RG, RT]. */
export interface ClippedAirSegment {
  /** Distance from eye where the ray enters the atmosphere shell (0 if eye is inside). */
  enter: number;
  /** Distance from eye where the segment ends inside or exits the atmosphere shell. */
  exit: number;
  /** Length of the segment inside air, m (`max(0, exit - enter)`). */
  length: number;
  /** Radius at `enter`, m. */
  rEnter: number;
  /** View zenith cosine at `enter`. */
  muEnter: number;
  /** Sun zenith cosine at `enter`. */
  muSunEnter: number;
}

/**
 * Clips the finite ray segment `[0, distanceMeters]` starting at radius `r0` along
 * zenith cosine `mu` (and Sun cosine `muSun`, scatter cosine `nu`) to the spherical
 * atmosphere `[RG, RT]`. Returns zero length when `distanceMeters <= 0` or the ray
 * never enters the atmosphere shell.
 */
export function clipSegmentToAtmosphere(
  r0: number,
  mu: number,
  muSun: number,
  nu: number,
  distanceMeters: number,
): ClippedAirSegment {
  const zero: ClippedAirSegment = { enter: 0, exit: 0, length: 0, rEnter: r0, muEnter: mu, muSunEnter: muSun };
  if (!(distanceMeters > 0) || !Number.isFinite(distanceMeters)) return zero;
  const disc = r0 * r0 * (mu * mu - 1) + RT * RT;
  if (disc <= 0) return zero;
  const sqrtDisc = Math.sqrt(disc);
  const t0 = -r0 * mu - sqrtDisc;
  const t1 = -r0 * mu + sqrtDisc;
  if (t1 <= 0) return zero;
  const enter = Math.max(0, t0);
  const exit = Math.min(distanceMeters, t1);
  if (!(exit > enter)) return zero;
  if (enter === 0) {
    return { enter: 0, exit, length: exit, rEnter: Math.max(RG, r0), muEnter: mu, muSunEnter: muSun };
  }
  const rEnter = Math.max(RG, Math.sqrt(Math.max(0, r0 * r0 + enter * enter + 2 * r0 * mu * enter)));
  const muEnter = Math.min(1, Math.max(-1, (r0 * mu + enter) / rEnter));
  const muSunEnter = Math.min(1, Math.max(-1, (r0 * muSun + enter * nu) / rEnter));
  return { enter, exit, length: exit - enter, rEnter, muEnter, muSunEnter };
}

/** Maximum distance through air along a ray from `r0` in direction `mu` (either to top of air or to ground sphere). */
export function maxAirPathLength(r0: number, mu: number): { enter: number; airLength: number } {
  const topDisc = r0 * r0 * (mu * mu - 1) + RT * RT;
  if (topDisc <= 0) return { enter: 0, airLength: 0 };
  const sqrtTop = Math.sqrt(topDisc);
  const t0 = -r0 * mu - sqrtTop;
  const t1 = -r0 * mu + sqrtTop;
  if (t1 <= 0) return { enter: 0, airLength: 0 };
  const enter = Math.max(0, t0);
  // Stop at ground sphere if ray descends into planet.
  const groundDisc = r0 * r0 * (mu * mu - 1) + RG * RG;
  let exit = t1;
  if (mu < 0 && groundDisc >= 0) {
    const tGround = -r0 * mu - Math.sqrt(groundDisc);
    if (tGround >= enter && tGround < exit) exit = tGround;
  }
  return { enter, airLength: Math.max(0, exit - enter) };
}

/**
 * Slow, deterministic CPU ray-march reference for finite-segment aerial perspective.
 * Marches `steps` (default 128) along the atmosphere-clipped finite segment `[enter, exit]`,
 * integrating Rayleigh, Mie and ozone extinction and single + multiple scattering.
 */
export function aerialPerspectiveRayReference(
  atmosphere: Atmosphere,
  illumination: Pick<SkyIllumination, "observer" | "sunElevationDeg" | "solarIlluminanceLux" | "moon" | "skyIlluminance" | "nightLuminance" | "sunDirection">,
  mu: number,
  nu: number,
  distanceMeters: number,
  steps = 128,
  moonNu?: number,
): AerialPerspectiveSample {
  const altitude = Math.max(0, illumination.observer.altitudeMeters);
  const r0 = RG + altitude;
  const muClamped = Math.min(1, Math.max(-1, mu));
  const muSun0 = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const nuClamped = Math.min(1, Math.max(-1, nu));
  const seg = clipSegmentToAtmosphere(r0, muClamped, muSun0, nuClamped, distanceMeters);
  if (!(seg.length > 0)) {
    return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };
  }

  const rayleigh = ATMOSPHERE.rayleighScattering;
  const ozone = ATMOSPHERE.ozoneAbsorption;
  const mieExtinction = atmosphere.parameters.aerosolOpticalDepth * INV_MIE_H;
  const mieScattering = mieExtinction * ATMOSPHERE.mieSingleScatteringAlbedo;
  const phaseR = rayleighPhase(nuClamped);
  const phaseM = miePhase(nuClamped);
  const scale = illumination.solarIlluminanceLux;

  const nSteps = Math.max(1, Math.round(steps));
  const tau: Rgb = [0, 0, 0];
  const scatter: Rgb = [0, 0, 0];
  const sunT: Rgb = [0, 0, 0];
  const psi: Rgb = [0, 0, 0];

  const r = seg.rEnter;
  const muStart = seg.muEnter;
  const muSunStart = seg.muSunEnter;
  const length = seg.length;

  // Include moonlit scattering when the moon is present and contributes meaningfully.
  const moon = illumination.moon;
  const sunlitSky = luminance(illumination.skyIlluminance) - (moon ? luminance(moon.skyIlluminance) : 0) - Math.PI * illumination.nightLuminance;
  const useMoon = moon !== null && moonNu !== undefined && luminance(moon.skyIlluminance) >= MOONLIT_SKY_SHARE * Math.max(0, sunlitSky);
  const muMoon0 = moon ? Math.sin(moon.elevationDeg * DEG_TO_RAD) : 0;
  const muMoonStart = moon && seg.enter > 0 && moonNu !== undefined
    ? Math.min(1, Math.max(-1, (r0 * muMoon0 + seg.enter * moonNu) / r))
    : muMoon0;
  const phaseRMoon = useMoon ? rayleighPhase(Math.min(1, Math.max(-1, moonNu!))) : 0;
  const phaseMMoon = useMoon ? miePhase(Math.min(1, Math.max(-1, moonNu!))) : 0;
  const moonT: Rgb = [0, 0, 0];
  const moonPsi: Rgb = [0, 0, 0];

  // Quadratic crowding when climbing or descending near ground captures the 1.2 km Mie layer accurately.
  const denseStart = (r - RG) < 15_000 && muStart >= -0.05;
  let from = 0;
  const hPrev = Math.max(0, r - RG);
  let dRPrev = Math.exp(-hPrev * INV_RAYLEIGH_H);
  let dMPrev = Math.exp(-hPrev * INV_MIE_H);
  let dOPrev = ozoneDensity(hPrev);

  for (let i = 1; i <= nSteps; i++) {
    const f = i / nSteps;
    const s = length * (denseStart ? f * f : f);
    const step = s - from;
    const mid = from + 0.5 * step;
    from = s;

    const rNext = Math.sqrt(Math.max(0, r * r + s * s + 2 * r * muStart * s));
    const hNext = Math.max(0, rNext - RG);
    const dRNext = Math.exp(-hNext * INV_RAYLEIGH_H);
    const dMNext = Math.exp(-hNext * INV_MIE_H);
    const dONext = ozoneDensity(hNext);

    const pathR = logMean(dRPrev, dRNext, step);
    const pathM = logMean(dMPrev, dMNext, step);
    const pathO = 0.5 * (dOPrev + dONext) * step;
    dRPrev = dRNext; dMPrev = dMNext; dOPrev = dONext;

    const rMid = Math.max(RG, Math.sqrt(Math.max(0, r * r + mid * mid + 2 * r * muStart * mid)));
    const hMid = Math.max(0, rMid - RG);
    const muSunMid = Math.min(1, Math.max(-1, (r * muSunStart + mid * nuClamped) / rMid));
    atmosphere.sunTransmittance(hMid, muSunMid, sunT);
    if (atmosphere.multipleScattering) atmosphere.multipleScattering(hMid, muSunMid, psi);
    else { psi[0] = 0; psi[1] = 0; psi[2] = 0; }

    if (useMoon && moon) {
      const muMoonMid = Math.min(1, Math.max(-1, (r * muMoonStart + mid * moonNu!) / rMid));
      atmosphere.sunTransmittance(hMid, muMoonMid, moonT);
      if (atmosphere.multipleScattering) atmosphere.multipleScattering(hMid, muMoonMid, moonPsi);
      else { moonPsi[0] = 0; moonPsi[1] = 0; moonPsi[2] = 0; }
    }

    const scatM = mieScattering * pathM;
    for (let c = 0; c < 3; c++) {
      const scatR = rayleigh[c] * pathR;
      const depth = scatR + mieExtinction * pathM + ozone[c] * pathO;
      const reaching = Math.exp(-tau[c]) * (depth > 1e-9 ? (1 - Math.exp(-depth)) / depth : 1);
      const scat = scatR + scatM;
      scatter[c] += ((scatR * phaseR + scatM * phaseM) * sunT[c] + scat * psi[c]) * reaching * scale;
      if (useMoon && moon) {
        scatter[c] += ((scatR * phaseRMoon + scatM * phaseMMoon) * moonT[c] + scat * moonPsi[c]) * reaching * moon.extraterrestrial[c];
      }
      tau[c] += depth;
    }
  }

  return {
    transmittance: [Math.exp(-tau[0]), Math.exp(-tau[1]), Math.exp(-tau[2])],
    inScatterLuminance: scatter,
  };
}

// ─── Candidate A: Fused zero-texture uniform model (for quantitative comparison) ───

export interface FusedAerialParams {
  r0: number;
  muSun: number;
  solarIlluminanceLux: number;
  aerosolOpticalDepth: number;
  sunTAtEye: Rgb;
  sunTAtGround: Rgb;
  msAtEye: Rgb;
  msAtGround: Rgb;
}

export function createFusedAerialParams(
  atmosphere: Atmosphere,
  illumination: Pick<SkyIllumination, "observer" | "sunElevationDeg" | "solarIlluminanceLux">,
): FusedAerialParams {
  const h0 = Math.max(0, illumination.observer.altitudeMeters);
  const muSun = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const sunTAtEye: Rgb = [0, 0, 0];
  const sunTAtGround: Rgb = [0, 0, 0];
  const msAtEye: Rgb = [0, 0, 0];
  const msAtGround: Rgb = [0, 0, 0];
  atmosphere.sunTransmittance(Math.min(ATMOSPHERE.thicknessMeters, h0), muSun, sunTAtEye);
  atmosphere.sunTransmittance(0, muSun, sunTAtGround);
  atmosphere.multipleScattering?.(Math.min(ATMOSPHERE.thicknessMeters, h0), muSun, msAtEye);
  atmosphere.multipleScattering?.(0, muSun, msAtGround);
  return {
    r0: RG + h0,
    muSun,
    solarIlluminanceLux: illumination.solarIlluminanceLux,
    aerosolOpticalDepth: atmosphere.parameters.aerosolOpticalDepth,
    sunTAtEye,
    sunTAtGround,
    msAtEye,
    msAtGround,
  };
}

/** Candidate A: 4-step fused analytic shader model using only observer/ground uniforms (zero LUT textures). */
export function sampleFusedAerialModel(params: FusedAerialParams, mu: number, nu: number, distanceMeters: number): AerialPerspectiveSample {
  const seg = clipSegmentToAtmosphere(params.r0, Math.min(1, Math.max(-1, mu)), params.muSun, Math.min(1, Math.max(-1, nu)), distanceMeters);
  if (!(seg.length > 0)) return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };
  const rayleigh = ATMOSPHERE.rayleighScattering;
  const ozone = ATMOSPHERE.ozoneAbsorption;
  const mieExt = params.aerosolOpticalDepth * INV_MIE_H;
  const mieScat = mieExt * ATMOSPHERE.mieSingleScatteringAlbedo;
  const phaseR = rayleighPhase(nu);
  const phaseM = miePhase(nu);
  const tau: Rgb = [0, 0, 0];
  const scat: Rgb = [0, 0, 0];
  const steps = 4;
  const hEye = Math.max(1, Math.min(ATMOSPHERE.thicknessMeters, params.r0 - RG));
  let from = 0;
  const hPrev = Math.max(0, seg.rEnter - RG);
  let dRPrev = Math.exp(-hPrev * INV_RAYLEIGH_H);
  let dMPrev = Math.exp(-hPrev * INV_MIE_H);
  let dOPrev = ozoneDensity(hPrev);
  for (let i = 1; i <= steps; i++) {
    const s = (seg.length * i) / steps;
    const step = s - from;
    const mid = from + 0.5 * step;
    from = s;
    const rNext = Math.sqrt(Math.max(0, seg.rEnter * seg.rEnter + s * s + 2 * seg.rEnter * seg.muEnter * s));
    const hNext = Math.max(0, rNext - RG);
    const dRNext = Math.exp(-hNext * INV_RAYLEIGH_H);
    const dMNext = Math.exp(-hNext * INV_MIE_H);
    const dONext = ozoneDensity(hNext);
    const pathR = logMean(dRPrev, dRNext, step);
    const pathM = logMean(dMPrev, dMNext, step);
    const pathO = 0.5 * (dOPrev + dONext) * step;
    dRPrev = dRNext; dMPrev = dMNext; dOPrev = dONext;
    const rMid = Math.max(RG, Math.sqrt(Math.max(0, seg.rEnter * seg.rEnter + mid * mid + 2 * seg.rEnter * seg.muEnter * mid)));
    const hMid = Math.max(0, rMid - RG);
    const tHeight = Math.min(1, hMid / hEye);
    const sm = mieScat * pathM;
    for (let c = 0; c < 3; c++) {
      const sr = rayleigh[c] * pathR;
      const depth = sr + mieExt * pathM + ozone[c] * pathO;
      const reach = Math.exp(-tau[c]) * (depth > 1e-9 ? (1 - Math.exp(-depth)) / depth : 1);
      const sunT = params.sunTAtGround[c] + (params.sunTAtEye[c] - params.sunTAtGround[c]) * tHeight;
      const psi = params.msAtGround[c] + (params.msAtEye[c] - params.msAtGround[c]) * tHeight;
      scat[c] += ((sr * phaseR + sm * phaseM) * sunT + (sr + sm) * psi) * reach * params.solarIlluminanceLux;
      tau[c] += depth;
    }
  }
  return { transmittance: [Math.exp(-tau[0]), Math.exp(-tau[1]), Math.exp(-tau[2])], inScatterLuminance: scat };
}

// ─── Candidate B: Compact spherical 3D LUT packed into 2D textures (36 KiB) ───

export const AERIAL_LUT_LAYOUT = {
  /** Rows above horizon (0..aboveRows), horizon at `aboveRows`, rows below horizon (`aboveRows..elevations-1`). */
  aboveRows: 6,
  belowRows: 9,
  elevations: 16,
  azimuths: 12,
  slices: 16,
  subStepsPerSlice: 2,
  minMaxDistanceMeters: 200_000,
  maxMaxDistanceMeters: 1_200_000,
} as const;

export interface AerialPerspectiveLut {
  elevations: number;
  azimuths: number;
  slices: number;
  /** Packed 2D atlas width = `azimuths * slices` (192), height = `elevations` (16). */
  width: number;
  height: number;
  /** Observer radius RG + max(0, altitude), m. */
  eyeRadiusMeters: number;
  /** Zenith angle of the geometric horizon from `eyeRadiusMeters`, radians. */
  horizonThetaRad: number;
  /** Physical distance represented by the final slice (`slices - 1`), m. */
  maxDistanceMeters: number;
  /**
   * Reference luminance used to normalize `inScatter` for fp16 storage, cd/m².
   * Fragment shader multiplies sampled `inScatter.rgb` by `referenceLuminance / whiteLuminance`,
   * so exposure changes never rebuild or re-upload the LUT.
   */
  referenceLuminance: number;
  /** Packed RGBA float32 (`width * height * 4`): RGB = normalized in-scatter (`L / referenceLuminance`), A = 1. */
  inScatter: Float32Array;
  /** Packed RGBA8 UNORM (`width * height * 4`): RGB = transmittance [0..255], A = 255. */
  transmittance: Uint8Array;
  /** CPU build time, ms. */
  buildMs: number;
  /** GPU texture bytes if uploaded as RGBA16F inScatter + RGBA8 transmittance. */
  gpuBytes: number;
}

/** Zenith angle theta in [0, π] for LUT row index `row` in [0, elevations-1]. */
export function aerialLutRowTheta(row: number, horizonThetaRad: number): number {
  const { aboveRows, belowRows } = AERIAL_LUT_LAYOUT;
  if (row <= aboveRows) {
    const t = 1 - row / aboveRows;
    return horizonThetaRad * (1 - t * t);
  }
  const t = (row - aboveRows) / belowRows;
  return horizonThetaRad + (Math.PI - horizonThetaRad) * t * t;
}

/** Exact inverse of `aerialLutRowTheta`: zenith angle theta -> fractional row index in [0, elevations-1]. */
export function aerialLutThetaToRow(thetaRad: number, horizonThetaRad: number): number {
  const { aboveRows, belowRows } = AERIAL_LUT_LAYOUT;
  const theta = Math.min(Math.PI, Math.max(0, thetaRad));
  if (theta <= horizonThetaRad) {
    const ratio = horizonThetaRad > 1e-6 ? 1 - theta / horizonThetaRad : 0;
    return aboveRows * (1 - Math.sqrt(Math.max(0, ratio)));
  }
  const span = Math.max(1e-6, Math.PI - horizonThetaRad);
  return aboveRows + belowRows * Math.sqrt(Math.max(0, (theta - horizonThetaRad) / span));
}

/** Azimuth angle phi in [0, π] for LUT column index `col` in [0, azimuths-1]. */
export function aerialLutColPhi(col: number): number {
  const t = col / (AERIAL_LUT_LAYOUT.azimuths - 1);
  return Math.PI * t * t;
}

/** Exact inverse of `aerialLutColPhi`: azimuth phi in [0, π] -> fractional column index in [0, azimuths-1]. */
export function aerialLutPhiToCol(phiRad: number): number {
  const phi = Math.min(Math.PI, Math.max(0, phiRad));
  return (AERIAL_LUT_LAYOUT.azimuths - 1) * Math.sqrt(phi / Math.PI);
}

/** Physical air-segment distance for LUT slice `k` in [0, slices-1]. */
export function aerialLutSliceDistance(slice: number, maxDistanceMeters: number): number {
  const t = slice / (AERIAL_LUT_LAYOUT.slices - 1);
  return maxDistanceMeters * t * t;
}

/** Distance scale chosen for an observer radius `r0`: spans past the geometric horizon cleanly. */
export function aerialLutMaxDistance(r0: number): number {
  const horizonDist = Math.sqrt(Math.max(0, r0 * r0 - RG * RG));
  return Math.max(
    AERIAL_LUT_LAYOUT.minMaxDistanceMeters,
    Math.min(AERIAL_LUT_LAYOUT.maxMaxDistanceMeters, horizonDist * 1.15),
  );
}

/**
 * Builds the compact 16×12×16 spherical aerial-perspective LUT (192 rays, 36 KiB GPU)
 * on the sky evaluation cadence. Independent of camera attitude, FOV, and exposure.
 */
export function buildAerialPerspectiveLut(
  atmosphere: Atmosphere,
  illumination: Pick<SkyIllumination, "observer" | "sunElevationDeg" | "sunHorizontal" | "solarIlluminanceLux" | "moon" | "skyIlluminance" | "nightLuminance" | "sunDirection">,
  clock: () => number = () => 0,
  reuse?: { inScatter: Float32Array; transmittance: Uint8Array } | null,
): AerialPerspectiveLut {
  const started = clock();
  const { elevations, azimuths, slices, subStepsPerSlice } = AERIAL_LUT_LAYOUT;
  const width = azimuths * slices;
  const height = elevations;
  const inScatter = reuse && reuse.inScatter.length === width * height * 4
    ? reuse.inScatter
    : new Float32Array(width * height * 4);
  const transmittance = reuse && reuse.transmittance.length === width * height * 4
    ? reuse.transmittance
    : new Uint8Array(width * height * 4);

  const altitude = Math.max(0, illumination.observer.altitudeMeters);
  const r0 = RG + altitude;
  const beta = Math.asin(Math.min(1, RG / r0));
  const horizonThetaRad = Math.PI - beta;
  const maxDistanceMeters = aerialLutMaxDistance(r0);

  const muSun0 = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const sinSun0 = Math.sqrt(Math.max(0, 1 - muSun0 * muSun0));
  const scale = illumination.solarIlluminanceLux;

  // Normalize stored in-scatter by a safe photometric scale so fp16 never overflows or underflows from noon to night.
  const skyLum = Math.max(luminance(illumination.skyIlluminance) / Math.PI, illumination.nightLuminance, 1e-4);
  const referenceLuminance = Math.max(skyLum, 1e-4);
  const invRef = 1 / referenceLuminance;

  const rayleigh = ATMOSPHERE.rayleighScattering;
  const ozone = ATMOSPHERE.ozoneAbsorption;
  const mieExtinction = atmosphere.parameters.aerosolOpticalDepth * INV_MIE_H;
  const mieScattering = mieExtinction * ATMOSPHERE.mieSingleScatteringAlbedo;

  // Precompute slice distances and column azimuth trig.
  const sliceDist = new Float64Array(slices);
  for (let k = 0; k < slices; k++) sliceDist[k] = aerialLutSliceDistance(k, maxDistanceMeters);
  const colCos = new Float64Array(azimuths);
  for (let c = 0; c < azimuths; c++) colCos[c] = Math.cos(aerialLutColPhi(c));

  const sunT: Rgb = [0, 0, 0];
  const psi: Rgb = [0, 0, 0];

  for (let row = 0; row < elevations; row++) {
    const theta = aerialLutRowTheta(row, horizonThetaRad);
    const mu = Math.cos(theta);
    const sinView = Math.sin(theta);
    const { enter, airLength } = maxAirPathLength(r0, mu);

    const rStart = enter > 0
      ? Math.max(RG, Math.sqrt(Math.max(0, r0 * r0 + enter * enter + 2 * r0 * mu * enter)))
      : Math.max(RG, r0);
    const muStart = enter > 0 ? Math.min(1, Math.max(-1, (r0 * mu + enter) / rStart)) : mu;

    // Precompute altitude, densities and optical depths along this row (shared across all 12 azimuth columns!).
    const totalSub = (slices - 1) * subStepsPerSlice;
    const subPathR = new Float64Array(totalSub);
    const subPathM = new Float64Array(totalSub);
    const subPathO = new Float64Array(totalSub);
    const subMid = new Float64Array(totalSub);
    const subRMid = new Float64Array(totalSub);
    const subHMid = new Float64Array(totalSub);
    const subReach0 = new Float64Array(totalSub);
    const subReach1 = new Float64Array(totalSub);
    const subReach2 = new Float64Array(totalSub);
    const sliceTr0 = new Float64Array(slices);
    const sliceTr1 = new Float64Array(slices);
    const sliceTr2 = new Float64Array(slices);
    sliceTr0[0] = 1; sliceTr1[0] = 1; sliceTr2[0] = 1;

    if (airLength > 0) {
      let from = 0;
      const hPrev = Math.max(0, rStart - RG);
      let dRPrev = Math.exp(-hPrev * INV_RAYLEIGH_H);
      let dMPrev = Math.exp(-hPrev * INV_MIE_H);
      let dOPrev = ozoneDensity(hPrev);
      let tau0 = 0, tau1 = 0, tau2 = 0;
      let subIdx = 0;
      for (let k = 1; k < slices; k++) {
        const sTarget = Math.min(sliceDist[k]!, airLength);
        const sStart = from;
        const span = Math.max(0, sTarget - sStart);
        for (let sub = 1; sub <= subStepsPerSlice; sub++) {
          const s = sStart + (span * sub) / subStepsPerSlice;
          const step = s - from;
          const mid = from + 0.5 * step;
          from = s;
          if (step > 0) {
            const rNext = Math.sqrt(Math.max(0, rStart * rStart + s * s + 2 * rStart * muStart * s));
            const hNext = Math.max(0, rNext - RG);
            const dRNext = Math.exp(-hNext * INV_RAYLEIGH_H);
            const dMNext = Math.exp(-hNext * INV_MIE_H);
            const dONext = ozoneDensity(hNext);
            const pR = logMean(dRPrev, dRNext, step);
            const pM = logMean(dMPrev, dMNext, step);
            const pO = 0.5 * (dOPrev + dONext) * step;
            dRPrev = dRNext; dMPrev = dMNext; dOPrev = dONext;
            const rMid = Math.max(RG, Math.sqrt(Math.max(0, rStart * rStart + mid * mid + 2 * rStart * muStart * mid)));
            subPathR[subIdx] = pR;
            subPathM[subIdx] = pM;
            subPathO[subIdx] = pO;
            subMid[subIdx] = mid;
            subRMid[subIdx] = rMid;
            subHMid[subIdx] = Math.max(0, rMid - RG);
            const d0 = rayleigh[0] * pR + mieExtinction * pM + ozone[0] * pO;
            const d1 = rayleigh[1] * pR + mieExtinction * pM + ozone[1] * pO;
            const d2 = rayleigh[2] * pR + mieExtinction * pM + ozone[2] * pO;
            subReach0[subIdx] = Math.exp(-tau0) * (d0 > 1e-9 ? (1 - Math.exp(-d0)) / d0 : 1);
            subReach1[subIdx] = Math.exp(-tau1) * (d1 > 1e-9 ? (1 - Math.exp(-d1)) / d1 : 1);
            subReach2[subIdx] = Math.exp(-tau2) * (d2 > 1e-9 ? (1 - Math.exp(-d2)) / d2 : 1);
            tau0 += d0; tau1 += d1; tau2 += d2;
          }
          subIdx++;
        }
        sliceTr0[k] = Math.exp(-tau0);
        sliceTr1[k] = Math.exp(-tau1);
        sliceTr2[k] = Math.exp(-tau2);
      }
    } else {
      for (let k = 1; k < slices; k++) { sliceTr0[k] = 1; sliceTr1[k] = 1; sliceTr2[k] = 1; }
    }

    for (let col = 0; col < azimuths; col++) {
      const nu = Math.min(1, Math.max(-1, mu * muSun0 + sinView * sinSun0 * colCos[col]!));
      const muSunStart = enter > 0 ? Math.min(1, Math.max(-1, (r0 * muSun0 + enter * nu) / rStart)) : muSun0;
      const phaseR = rayleighPhase(nu);
      const phaseM = miePhase(nu);
      let s0 = 0, s1 = 0, s2 = 0;

      // Slice 0: exact identity (T = [1,1,1], S = [0,0,0]).
      const writeTexel = (slice: number, rS: number, gS: number, bS: number, rT: number, gT: number, bT: number) => {
        const idx = (row * width + slice * azimuths + col) * 4;
        inScatter[idx] = rS * invRef;
        inScatter[idx + 1] = gS * invRef;
        inScatter[idx + 2] = bS * invRef;
        inScatter[idx + 3] = 1;
        transmittance[idx] = Math.round(Math.min(1, Math.max(0, rT)) * 255);
        transmittance[idx + 1] = Math.round(Math.min(1, Math.max(0, gT)) * 255);
        transmittance[idx + 2] = Math.round(Math.min(1, Math.max(0, bT)) * 255);
        transmittance[idx + 3] = 255;
      };

      writeTexel(0, 0, 0, 0, 1, 1, 1);

      let subIdx = 0;
      for (let k = 1; k < slices; k++) {
        if (airLength > 0) {
          for (let sub = 0; sub < subStepsPerSlice; sub++, subIdx++) {
            const pR = subPathR[subIdx]!;
            const pM = subPathM[subIdx]!;
            if (pR === 0 && pM === 0) continue;
            const rMid = subRMid[subIdx]!;
            const hMid = subHMid[subIdx]!;
            const muSunMid = Math.min(1, Math.max(-1, (rStart * muSunStart + subMid[subIdx]! * nu) / rMid));
            atmosphere.sunTransmittance(hMid, muSunMid, sunT);
            if (atmosphere.multipleScattering) atmosphere.multipleScattering(hMid, muSunMid, psi);
            else { psi[0] = 0; psi[1] = 0; psi[2] = 0; }
            const scatM = mieScattering * pM;
            const scatR0 = rayleigh[0] * pR;
            const scatR1 = rayleigh[1] * pR;
            const scatR2 = rayleigh[2] * pR;
            s0 += ((scatR0 * phaseR + scatM * phaseM) * sunT[0] + (scatR0 + scatM) * psi[0]) * subReach0[subIdx]! * scale;
            s1 += ((scatR1 * phaseR + scatM * phaseM) * sunT[1] + (scatR1 + scatM) * psi[1]) * subReach1[subIdx]! * scale;
            s2 += ((scatR2 * phaseR + scatM * phaseM) * sunT[2] + (scatR2 + scatM) * psi[2]) * subReach2[subIdx]! * scale;
          }
        }
        writeTexel(k, s0, s1, s2, sliceTr0[k]!, sliceTr1[k]!, sliceTr2[k]!);
      }
    }
  }

  return {
    elevations,
    azimuths,
    slices,
    width,
    height,
    eyeRadiusMeters: r0,
    horizonThetaRad,
    maxDistanceMeters,
    referenceLuminance,
    inScatter,
    transmittance,
    buildMs: clock() - started,
    // RGBA16F (8 bytes/texel) + RGBA8 (4 bytes/texel) = 12 bytes/texel = 36,864 bytes (~36 KiB).
    gpuBytes: width * height * (8 + 4),
  };
}

/** CPU mirror of the exact GPU shader lookup for `AerialPerspectiveLut` (for accuracy tests). */
export function sampleAerialPerspectiveLut(
  lut: AerialPerspectiveLut,
  mu: number,
  phiRad: number,
  distanceMeters: number,
): AerialPerspectiveSample {
  const muC = Math.min(1, Math.max(-1, mu));
  const seg = clipSegmentToAtmosphere(lut.eyeRadiusMeters, muC, 0, 0, distanceMeters);
  if (!(seg.length > 0)) return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };

  const rowF = aerialLutThetaToRow(Math.acos(muC), lut.horizonThetaRad);
  const colF = aerialLutPhiToCol(phiRad);
  const sAir = Math.min(seg.length, lut.maxDistanceMeters);
  const n1 = lut.slices - 1;
  const sliceF = Math.min(n1, Math.max(0, Math.sqrt(sAir / lut.maxDistanceMeters) * n1));
  const k0 = Math.min(n1 - 1, Math.floor(sliceF));
  const k1 = k0 + 1;
  const s0 = aerialLutSliceDistance(k0, lut.maxDistanceMeters);
  const s1 = aerialLutSliceDistance(k1, lut.maxDistanceMeters);
  const wSlice = s1 > s0 ? Math.min(1, Math.max(0, (sAir - s0) / (s1 - s0))) : 0;

  const r0 = Math.min(lut.elevations - 2, Math.max(0, Math.floor(rowF)));
  const r1 = r0 + 1;
  const wr = Math.min(1, Math.max(0, rowF - r0));

  const c0 = Math.min(lut.azimuths - 2, Math.max(0, Math.floor(colF)));
  const c1 = c0 + 1;
  const wc = Math.min(1, Math.max(0, colF - c0));

  const bilerp = (slice: number, buf: Float32Array | Uint8Array, scale: number, out: Rgb) => {
    const i00 = (r0 * lut.width + slice * lut.azimuths + c0) * 4;
    const i01 = (r0 * lut.width + slice * lut.azimuths + c1) * 4;
    const i10 = (r1 * lut.width + slice * lut.azimuths + c0) * 4;
    const i11 = (r1 * lut.width + slice * lut.azimuths + c1) * 4;
    for (let ch = 0; ch < 3; ch++) {
      const top = buf[i00 + ch]! * (1 - wc) + buf[i01 + ch]! * wc;
      const bot = buf[i10 + ch]! * (1 - wc) + buf[i11 + ch]! * wc;
      out[ch] = (top * (1 - wr) + bot * wr) * scale;
    }
  };

  const tA: Rgb = [1, 1, 1], tB: Rgb = [1, 1, 1];
  const sA: Rgb = [0, 0, 0], sB: Rgb = [0, 0, 0];
  bilerp(k0, lut.transmittance, 1 / 255, tA);
  bilerp(k1, lut.transmittance, 1 / 255, tB);
  bilerp(k0, lut.inScatter, lut.referenceLuminance, sA);
  bilerp(k1, lut.inScatter, lut.referenceLuminance, sB);

  return {
    transmittance: [
      tA[0] + (tB[0] - tA[0]) * wSlice,
      tA[1] + (tB[1] - tA[1]) * wSlice,
      tA[2] + (tB[2] - tA[2]) * wSlice,
    ],
    inScatterLuminance: [
      sA[0] + (sB[0] - sA[0]) * wSlice,
      sA[1] + (sB[1] - sA[1]) * wSlice,
      sA[2] + (sB[2] - sA[2]) * wSlice,
    ],
  };
}

// ─── Candidate C: Static 2D Sun-Transmittance & Multiple-Scattering LUTs (14 KiB) + Fused N-step GPU March ───

export const AERIAL_STATIC_LUT_LAYOUT = {
  sunTWidth: 64,
  sunTHeight: 32,
  msWidth: 64,
  msHeight: 32,
  atlasWidth: 64,
  atlasHeight: 64,
  /** Scale factor applied to multiple-scattering values before fp16 encoding so twilight stays in normal fp16 range. */
  msFp16Scale: 1000,
  msMinMu: -0.45,
  msMaxMu: 1.0,
  /** Fixed GPU ray-march steps for fused static-LUT aerial perspective. */
  gpuMarchSteps: 10,
} as const;

export interface AerialStaticLuts {
  aerosolOpticalDepth: number;
  groundAlbedo: number;
  sunTWidth: number;
  sunTHeight: number;
  msWidth: number;
  msHeight: number;
  atlasWidth: number;
  atlasHeight: number;
  /** RGBA16F (IEEE-754 half-float Uint16Array, sunTWidth * sunTHeight * 4 = 16 KiB). */
  sunTransmittanceHalf: Uint16Array;
  /** Float32 mirror of sunTransmittance for CPU testing and verification. */
  sunTransmittanceFloat: Float32Array;
  /** RGBA16F (IEEE-754 half-float Uint16Array, msWidth * msHeight * 4 = 16 KiB), scaled by msFp16Scale. */
  multipleScatteringHalf: Uint16Array;
  /** Float32 mirror of multipleScattering (unscaled) for CPU testing and verification. */
  multipleScatteringFloat: Float32Array;
  /** Packed RGBA16F 64×64 atlas (32 KiB): rows 0..31 hold sunTransmittance, rows 32..63 hold scaled multipleScattering. */
  atlasHalf: Uint16Array;
  buildMs: number;
  /** Total packed GPU texture bytes (64×64 RGBA16F = 32,768 bytes = 32 KiB). */
  gpuBytes: number;
}

const _f32Buf = new Float32Array(1);
const _u32Buf = new Uint32Array(_f32Buf.buffer);

/** IEEE-754 float32 -> float16 (uint16) encoder for portable WebGPU + WebGL2 RGBA16F RawTexture uploads. */
export function float32ToFloat16(value: number): number {
  if (!Number.isFinite(value)) return value > 0 ? 0x7c00 : value < 0 ? 0xfc00 : 0x7e00;
  _f32Buf[0] = value;
  const bits = _u32Buf[0]!;
  const sign = (bits >>> 16) & 0x8000;
  const exp = ((bits >>> 23) & 0xff) - 127 + 15;
  let mant = (bits >>> 13) & 0x03ff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x0400) >>> (1 - exp);
    return sign | mant;
  }
  if (exp >= 31) return sign | 0x7bff; // clamp to max finite fp16 (65504)
  return sign | (exp << 10) | mant;
}

/**
 * Builds the static 2D atmosphere tables (14 KiB total GPU memory) once per atmosphere
 * parameter set. Independent of observer position, altitude, attitude, time, and exposure.
 */
export function buildAerialStaticLuts(
  atmosphere: Atmosphere,
  clock: () => number = () => 0,
): AerialStaticLuts {
  const started = clock();
  const { sunTWidth, sunTHeight, msWidth, msHeight, msFp16Scale, msMinMu, msMaxMu } = AERIAL_STATIC_LUT_LAYOUT;
  const sunTransmittanceHalf = new Uint16Array(sunTWidth * sunTHeight * 4);
  const sunTransmittanceFloat = new Float32Array(sunTWidth * sunTHeight * 4);
  const multipleScatteringHalf = new Uint16Array(msWidth * msHeight * 4);
  const multipleScatteringFloat = new Float32Array(msWidth * msHeight * 4);
  const tmp: Rgb = [0, 0, 0];

  // 1. Sun transmittance table: v = sqrt(h / THICKNESS), u = sqrt((muSun - muMin) / (1 - muMin))
  for (let row = 0; row < sunTHeight; row++) {
    const v = row / (sunTHeight - 1);
    const h = ATMOSPHERE.thicknessMeters * v * v;
    const r = RG + h;
    const sinH = Math.min(1, RG / r);
    const muMin = -Math.sqrt(Math.max(0, 1 - sinH * sinH)) - 0.01;
    for (let col = 0; col < sunTWidth; col++) {
      const u = col / (sunTWidth - 1);
      const muSun = Math.min(1, Math.max(-1, muMin + (1 - muMin) * u * u));
      atmosphere.sunTransmittance(h, muSun, tmp);
      const idx = (row * sunTWidth + col) * 4;
      sunTransmittanceFloat[idx] = tmp[0];
      sunTransmittanceFloat[idx + 1] = tmp[1];
      sunTransmittanceFloat[idx + 2] = tmp[2];
      sunTransmittanceFloat[idx + 3] = 1;
      sunTransmittanceHalf[idx] = float32ToFloat16(tmp[0]);
      sunTransmittanceHalf[idx + 1] = float32ToFloat16(tmp[1]);
      sunTransmittanceHalf[idx + 2] = float32ToFloat16(tmp[2]);
      sunTransmittanceHalf[idx + 3] = float32ToFloat16(1);
    }
  }

  // 2. Multiple-scattering table: v = sqrt(h / THICKNESS), u = sqrt((muSun - msMinMu) / (msMaxMu - msMinMu))
  const msSpan = msMaxMu - msMinMu;
  for (let row = 0; row < msHeight; row++) {
    const v = row / (msHeight - 1);
    const h = ATMOSPHERE.thicknessMeters * v * v;
    for (let col = 0; col < msWidth; col++) {
      const u = col / (msWidth - 1);
      const muSun = Math.min(1, Math.max(-1, msMinMu + msSpan * u * u));
      if (atmosphere.multipleScattering) atmosphere.multipleScattering(h, muSun, tmp);
      else { tmp[0] = 0; tmp[1] = 0; tmp[2] = 0; }
      const idx = (row * msWidth + col) * 4;
      multipleScatteringFloat[idx] = tmp[0];
      multipleScatteringFloat[idx + 1] = tmp[1];
      multipleScatteringFloat[idx + 2] = tmp[2];
      multipleScatteringFloat[idx + 3] = 1;
      multipleScatteringHalf[idx] = float32ToFloat16(tmp[0] * msFp16Scale);
      multipleScatteringHalf[idx + 1] = float32ToFloat16(tmp[1] * msFp16Scale);
      multipleScatteringHalf[idx + 2] = float32ToFloat16(tmp[2] * msFp16Scale);
      multipleScatteringHalf[idx + 3] = float32ToFloat16(1);
    }
  }

  const atlasWidth = AERIAL_STATIC_LUT_LAYOUT.atlasWidth;
  const atlasHeight = AERIAL_STATIC_LUT_LAYOUT.atlasHeight;
  const atlasHalf = new Uint16Array(atlasWidth * atlasHeight * 4);
  atlasHalf.set(sunTransmittanceHalf, 0);
  atlasHalf.set(multipleScatteringHalf, sunTransmittanceHalf.length);

  return {
    aerosolOpticalDepth: atmosphere.parameters.aerosolOpticalDepth,
    groundAlbedo: atmosphere.parameters.groundAlbedo,
    sunTWidth,
    sunTHeight,
    msWidth,
    msHeight,
    atlasWidth,
    atlasHeight,
    sunTransmittanceHalf,
    sunTransmittanceFloat,
    multipleScatteringHalf,
    multipleScatteringFloat,
    atlasHalf,
    buildMs: clock() - started,
    gpuBytes: atlasWidth * atlasHeight * 8,
  };
}

function sampleTable2D(
  buf: Uint8Array | Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
  scale: number,
  out: Rgb,
): void {
  const fx = Math.min(width - 1, Math.max(0, u * (width - 1)));
  const fy = Math.min(height - 1, Math.max(0, v * (height - 1)));
  const x0 = Math.min(width - 2, Math.floor(fx));
  const y0 = Math.min(height - 2, Math.floor(fy));
  const wx = fx - x0;
  const wy = fy - y0;
  const i00 = (y0 * width + x0) * 4;
  const i01 = (y0 * width + x0 + 1) * 4;
  const i10 = ((y0 + 1) * width + x0) * 4;
  const i11 = ((y0 + 1) * width + x0 + 1) * 4;
  for (let c = 0; c < 3; c++) {
    const top = buf[i00 + c]! * (1 - wx) + buf[i01 + c]! * wx;
    const bot = buf[i10 + c]! * (1 - wx) + buf[i11 + c]! * wx;
    out[c] = (top * (1 - wy) + bot * wy) * scale;
  }
}

/**
 * Candidate C: CPU mirror of the exact GPU shader — N-step finite-segment march
 * reading the static 14 KiB sunTransmittance & multipleScattering 2D LUTs.
 */
function expSlabMean(e0: number, e1: number, h0: number, h1: number, invH: number): number {
  const dh = (h1 - h0) * invH;
  return Math.abs(dh) < 1e-4 ? 0.5 * (e0 + e1) : (e0 - e1) / dh;
}

export function sampleFusedStaticLutAerial(
  luts: AerialStaticLuts,
  illumination: Pick<SkyIllumination, "observer" | "sunElevationDeg" | "solarIlluminanceLux">,
  mu: number,
  nu: number,
  distanceMeters: number,
  steps = 2,
): AerialPerspectiveSample {
  const r0 = RG + Math.max(0, illumination.observer.altitudeMeters);
  const muC = Math.min(1, Math.max(-1, mu));
  const muSun0 = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const nuC = Math.min(1, Math.max(-1, nu));
  const seg = clipSegmentToAtmosphere(r0, muC, muSun0, nuC, distanceMeters);
  if (!(seg.length > 0)) return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };

  const rayleigh = ATMOSPHERE.rayleighScattering;
  const ozone = ATMOSPHERE.ozoneAbsorption;
  const mieExt = luts.aerosolOpticalDepth * INV_MIE_H;
  const mieScat = mieExt * ATMOSPHERE.mieSingleScatteringAlbedo;
  const phaseR = rayleighPhase(nuC);
  const phaseM = miePhase(nuC);
  const scale = illumination.solarIlluminanceLux;
  const invThickness = 1 / ATMOSPHERE.thicknessMeters;
  const msMin = AERIAL_STATIC_LUT_LAYOUT.msMinMu;
  const invMsSpan = 1 / (AERIAL_STATIC_LUT_LAYOUT.msMaxMu - msMin);

  const r = seg.rEnter;
  const hStart = Math.max(0, r - RG);
  const muS = seg.muEnter;
  const muSunS = seg.muSunEnter;
  const len = seg.length;
  const descending = len * (2 * r * muS + len) < 0;

  const T: Rgb = [1, 1, 1];
  const scat: Rgb = [0, 0, 0];
  const sunT: Rgb = [0, 0, 0];
  const psi: Rgb = [0, 0, 0];

  let sPrev = 0;
  let hPrev = hStart;
  let ePrevR = Math.exp(-hStart * INV_RAYLEIGH_H);
  let ePrevM = Math.exp(-hStart * INV_MIE_H);

  for (let i = 1; i <= steps; i++) {
    let s: number;
    if (steps === 2) {
      s = i === 1 ? len * (descending ? 0.56 : 0.44) : len;
    } else {
      const f = i / steps;
      const g = descending ? 1 - f : f;
      const g2 = g * g;
      s = len * (descending ? 1 - g2 : g2);
    }
    const step = s - sPrev;
    const mid = sPrev + 0.5 * step;

    const dMidR2 = mid * (2 * r * muS + mid);
    const rMid = Math.sqrt(Math.max(r * r + dMidR2, RG * RG));
    const hMid = Math.max(0, hStart + dMidR2 / (rMid + r));

    const dEndR2 = s * (2 * r * muS + s);
    const rEnd = Math.sqrt(Math.max(r * r + dEndR2, RG * RG));
    const hEnd = Math.max(0, hStart + dEndR2 / (rEnd + r));

    const eMidR = Math.exp(-hMid * INV_RAYLEIGH_H);
    const eMidM = Math.exp(-hMid * INV_MIE_H);
    const eEndR = Math.exp(-hEnd * INV_RAYLEIGH_H);
    const eEndM = Math.exp(-hEnd * INV_MIE_H);

    const pathR = 0.5 * (expSlabMean(ePrevR, eMidR, hPrev, hMid, INV_RAYLEIGH_H) + expSlabMean(eMidR, eEndR, hMid, hEnd, INV_RAYLEIGH_H)) * step;
    const pathM = 0.5 * (expSlabMean(ePrevM, eMidM, hPrev, hMid, INV_MIE_H) + expSlabMean(eMidM, eEndM, hMid, hEnd, INV_MIE_H)) * step;
    const pathO = ozoneDensity(hMid) * step;

    sPrev = s;
    hPrev = hEnd;
    ePrevR = eEndR;
    ePrevM = eEndM;

    const muSunMid = Math.min(1, Math.max(-1, (r * muSunS + mid * nuC) / rMid));
    const vH = Math.sqrt(Math.min(1, hMid * invThickness));
    const sinH = Math.min(1, RG / rMid);
    const horizon = -Math.sqrt(Math.max(0, 1 - sinH * sinH));
    const directShadowCosine = horizon - sinH * ATMOSPHERE.sunAngularRadius;
    if (muSunMid > directShadowCosine) {
      const muMin = horizon - 0.01;
      const uSun = Math.sqrt(Math.min(1, Math.max(0, (muSunMid - muMin) / (1 - muMin))));
      sampleTable2D(luts.sunTransmittanceFloat, luts.sunTWidth, luts.sunTHeight, uSun, vH, 1, sunT);
    } else {
      sunT[0] = 0; sunT[1] = 0; sunT[2] = 0;
    }

    if (muSunMid > msMin) {
      const uMs = Math.sqrt(Math.min(1, Math.max(0, (muSunMid - msMin) * invMsSpan)));
      sampleTable2D(luts.multipleScatteringFloat, luts.msWidth, luts.msHeight, uMs, vH, 1, psi);
    } else {
      psi[0] = 0; psi[1] = 0; psi[2] = 0;
    }

    const sm = mieScat * pathM;
    for (let c = 0; c < 3; c++) {
      const sr = rayleigh[c] * pathR;
      const depth = sr + mieExt * pathM + ozone[c] * pathO;
      const stepT = Math.exp(-depth);
      const reach = T[c] * (depth > 1e-6 ? (1 - stepT) / depth : 1);
      scat[c] += ((sr * phaseR + sm * phaseM) * sunT[c] + (sr + sm) * psi[c]) * reach * scale;
      T[c] *= stepT;
    }
  }

  return { transmittance: T, inScatterLuminance: scat };
}

/**
 * Phase-factored aerial transfer uses one transmittance band and three groups
 * of physical Sun-relative azimuth samples. The view ray and Sun can only have
 * scattering cosines in [μ μs − sinθ sinθs, μ μs + sinθ sinθs].
 * In orbit a terrain ray always ends at the reference sphere or its tangent.
 * Use the distance axis for the Sun elevation there. This keeps the terminator
 * aligned across all rows, at the same seven texture fetches per fragment.
 */
export const AERIAL_CAMERA_LUT_LAYOUT = {
  distSlices: 32,
  muRows: 64,
  halfMuRows: 32,
  flightAzimuths: 2,
  orbitalAzimuths: 9,
  fp16Scale: 1000,
  /** Above this height use the finer angular grid and cluster descending distances near terrain. */
  clusterEndAltitudeMeters: 10_000,
  /** Above this height the finer angular interpolation has its full weight. */
  fullOrbitalAzimuthAltitudeMeters: 30_000,
  /** End of the distance-to-reference-sphere blend in the terrain shader. */
  surfaceAltitudeMeters: 300_000,
  surfaceSunColumns: 64,
  surfaceRows: 48,
  surfaceTangentRow: 31,
  surfaceDirections: 5,
} as const;

function unitInterval(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function angularHalfWidth(mu: number, muSun: number): number {
  return Math.sqrt(Math.max(0, (1 - mu * mu) * (1 - muSun * muSun)));
}

interface CameraLutStep {
  mid: number;
  inverseRadius: number;
  heightCoordinate: number;
  minSunCosine: number;
  inverseSunSpan: number;
  directShadowCosine: number;
  mie: number;
  rayleigh: Rgb;
  reaching: Rgb;
}

/** Keep the two buffers and the optical paths together. Altitude or
 * aerosol changes invalidate the paths. A moving Sun only changes the light
 * sources sampled along them. */
export interface AerialCameraLutScratch {
  halfData?: Uint16Array;
  floatData?: Float32Array;
  rays?: {
    altitudeMeters: number;
    aerosolOpticalDepth: number;
    halfData: Uint16Array;
    floatData: Float32Array;
    steps: CameraLutStep[][];
  };
}

export interface AerialCameraLut {
  readonly width: number;
  readonly height: number;
  readonly altitudeMeters: number;
  readonly r0: number;
  readonly muH: number;
  readonly sunElevationDeg: number;
  readonly clusterEnd: boolean;
  /** Surface tables are independent of the original observer and Sun. */
  readonly orbitalSurface?: boolean;
  /** RGBA16F atlas, 112/448 KiB for finite paths or 384 KiB for orbital terrain. */
  readonly halfData: Uint16Array;
  /** Float32 mirror for deterministic CPU sampling and reference tests. */
  readonly floatData: Float32Array;
  readonly buildMs: number;
  readonly gpuBytes: number;
}

export function aerialRayMaxAirLength(
  r0: number,
  mu: number,
  groundRay = mu <= -Math.sqrt(Math.max(0, 1 - (RG / r0) ** 2)),
): number {
  const seg = clipSegmentToAtmosphere(r0, mu, 0, 0, 1e9);
  if (!(seg.length > 0)) return 0;
  const gDiff = (r0 - RG) * (r0 + RG);
  if (groundRay) {
    const gDisc = Math.max(0, r0 * r0 * mu * mu - gDiff);
    const tGround = gDiff / Math.max(-r0 * mu + Math.sqrt(gDisc), 1);
    return Math.min(seg.length, Math.max(0, tGround - seg.enter));
  }
  return seg.length;
}

function cameraLutRowToMu(row: number, muH: number): number {
  const half = AERIAL_CAMERA_LUT_LAYOUT.halfMuRows;
  if (row < half) {
    const t = 1 - row / (half - 1);
    return muH - t * t * (muH + 1);
  }
  const t = (row - half) / (half - 1);
  return muH + t * t * (1 - muH);
}

/** From the top of the atmosphere to sea level, or to the nearest point
 * above the limb. Both sides share the exact same grazing path at row 31.
 * Distances along this ray are measured relative to its endpoint. */
function orbitalSurfacePath(row: number) {
  const { surfaceTangentRow: tangent, surfaceRows } = AERIAL_CAMERA_LUT_LAYOUT;
  const along = RG * Math.max(0, 1 - row / tangent) ** 2;
  const radius = RG + ATMOSPHERE.thicknessMeters * (Math.max(0, row - tangent) / (surfaceRows - 1 - tangent)) ** 2;
  const entry = Math.sqrt((RT - radius) * (RT + radius) + along * along);
  const length = entry - along;
  return { radius, length, rEnter: RT, muEnter: -entry / RT, enter: -length };
}

/** Inverse of 0.5 + 0.6 q / (0.2 + |q|), dense near sunset and sunrise. */
function surfaceSunCosine(column: number): number {
  const s = (column / (AERIAL_CAMERA_LUT_LAYOUT.surfaceSunColumns - 1) - 0.5) / 0.6;
  return 0.2 * s / (1 - Math.abs(s));
}

export function buildAerialCameraLut(
  staticLuts: AerialStaticLuts,
  illumination: Pick<SkyIllumination, "observer" | "sunElevationDeg">,
  clock: () => number = () => performance.now(),
  reuse?: AerialCameraLutScratch,
  receiver: "finite" | "surface" = "finite",
): AerialCameraLut {
  const started = clock();
  const NDIST = AERIAL_CAMERA_LUT_LAYOUT.distSlices;
  const FP16 = AERIAL_CAMERA_LUT_LAYOUT.fp16Scale;
  const altitudeMeters = Math.max(0, illumination.observer.altitudeMeters);
  const orbitalSurface = receiver === "surface" && altitudeMeters >= AERIAL_CAMERA_LUT_LAYOUT.surfaceAltitudeMeters;
  const width = orbitalSurface ? AERIAL_CAMERA_LUT_LAYOUT.surfaceSunColumns : NDIST;
  const NMU = orbitalSurface ? AERIAL_CAMERA_LUT_LAYOUT.surfaceRows : AERIAL_CAMERA_LUT_LAYOUT.muRows;
  const r0 = RG + altitudeMeters;
  const muH = -Math.sqrt(Math.max(0, 1 - (RG / r0) * (RG / r0)));
  const muSun0 = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const clusterEnd = altitudeMeters > AERIAL_CAMERA_LUT_LAYOUT.clusterEndAltitudeMeters;
  const azimuths = orbitalSurface ? AERIAL_CAMERA_LUT_LAYOUT.surfaceDirections
    : clusterEnd ? AERIAL_CAMERA_LUT_LAYOUT.orbitalAzimuths : AERIAL_CAMERA_LUT_LAYOUT.flightAzimuths;
  const lastAzimuth = azimuths - 1;
  const height = NMU * (1 + 3 * azimuths);
  const texels = width * height;
  const halfData = reuse?.halfData && reuse.halfData.length === texels * 4 ? reuse.halfData : new Uint16Array(texels * 4);
  const floatData = reuse?.floatData && reuse.floatData.length === texels * 4 ? reuse.floatData : new Float32Array(texels * 4);
  const refinement = unitInterval((altitudeMeters - AERIAL_CAMERA_LUT_LAYOUT.clusterEndAltitudeMeters)
    / (AERIAL_CAMERA_LUT_LAYOUT.fullOrbitalAzimuthAltitudeMeters - AERIAL_CAMERA_LUT_LAYOUT.clusterEndAltitudeMeters));
  const azimuthBlend = refinement * refinement * (3 - 2 * refinement);

  const rayleigh = ATMOSPHERE.rayleighScattering;
  const ozone = ATMOSPHERE.ozoneAbsorption;
  const mieExt = staticLuts.aerosolOpticalDepth * INV_MIE_H;
  const mieScat = mieExt * ATMOSPHERE.mieSingleScatteringAlbedo;
  const invThickness = 1 / ATMOSPHERE.thicknessMeters;
  const msMin = AERIAL_STATIC_LUT_LAYOUT.msMinMu;
  const invMsSpan = 1 / (AERIAL_STATIC_LUT_LAYOUT.msMaxMu - msMin);

  const sunT: Rgb = [0, 0, 0];
  const psi: Rgb = [0, 0, 0];
  const oneHalf = float32ToFloat16(1);
  const createSteps = (): CameraLutStep[] => Array.from({ length: NDIST - 1 }, () => ({
    mid: 0, inverseRadius: 0, heightCoordinate: 0, minSunCosine: 0, inverseSunSpan: 0,
    directShadowCosine: 0, mie: 0, rayleigh: [0, 0, 0], reaching: [0, 0, 0],
  }));

  const rays = orbitalSurface ? undefined : reuse?.rays;
  const pathsCurrent = rays?.altitudeMeters === altitudeMeters && rays.aerosolOpticalDepth === staticLuts.aerosolOpticalDepth
    && rays.halfData === halfData && rays.floatData === floatData;
  const rows = rays?.steps ?? [];
  const singleRow = reuse && !orbitalSurface ? null : createSteps();

  const writeTexel = (band: number, row: number, col: number, r: number, g: number, b: number): void => {
    const idx = ((band * NMU + row) * width + col) * 4;
    floatData[idx] = r;
    floatData[idx + 1] = g;
    floatData[idx + 2] = b;
    floatData[idx + 3] = 1;
    halfData[idx] = float32ToFloat16(r);
    halfData[idx + 1] = float32ToFloat16(g);
    halfData[idx + 2] = float32ToFloat16(b);
    halfData[idx + 3] = oneHalf;
  };

  const writeAccumulated = (band: number, azimuth: number, row: number, col: number, rgb: Rgb): void => {
    if (azimuthBlend < 1 && azimuth > 0 && azimuth < lastAzimuth) {
      // At the resolution transition the interior samples start on the exact
      // endpoint interpolation and approach the physically integrated samples.
      const first = ((band * NMU + row) * width + col) * 4;
      const last = first + lastAzimuth * NMU * width * 4;
      const fraction = azimuth / lastAzimuth;
      const blend = (c: number): number =>
        azimuthBlend * rgb[c]! * FP16
          + (1 - azimuthBlend) * (floatData[first + c]! * (1 - fraction) + floatData[last + c]! * fraction);
      writeTexel(band + azimuth, row, col, blend(0), blend(1), blend(2));
    } else {
      writeTexel(band + azimuth, row, col, rgb[0] * FP16, rgb[1] * FP16, rgb[2] * FP16);
    }
  };

  const transmittance: Rgb = [1, 1, 1];
  const accumRayleigh: Rgb = [0, 0, 0], accumMie: Rgb = [0, 0, 0], accumMultiple: Rgb = [0, 0, 0];
  for (let imu = 0; imu < NMU; imu++) {
    const surface = orbitalSurface ? orbitalSurfacePath(imu) : null;
    const mu = surface ? surface.muEnter : cameraLutRowToMu(imu, muH);
    // The two tangent rows share a direction but cover different finite segments.
    const groundRay = imu < AERIAL_CAMERA_LUT_LAYOUT.halfMuRows;
    const maxLen = surface?.length ?? aerialRayMaxAirLength(r0, mu, groundRay);
    if (!(maxLen > 0)) {
      for (let col = 0; col < width; col++) {
        writeTexel(0, imu, col, 1, 1, 1);
        for (let band = 1; band < 1 + 3 * azimuths; band++) writeTexel(band, imu, col, 0, 0, 0);
      }
      continue;
    }

    const steps = singleRow ?? (rows[imu] ??= createSteps());
    if (!pathsCurrent) {
      const seg = surface ?? clipSegmentToAtmosphere(r0, mu, 0, 0, 1e9);
      const r = seg.rEnter;
      const hStart = Math.max(0, r - RG);
      const muStart = seg.muEnter;
      const isDesc = orbitalSurface || (clusterEnd && groundRay);

      // Extinction along a zenith ray is identical at every azimuth. Compute the
      // geometry, density and reaching light once, then only integrate each source.
      transmittance.fill(1);
      if (!surface) writeTexel(0, imu, 0, 1, 1, 1);
      let previous = 0;
      for (let id = 1; id < NDIST; id++) {
        const f = id / (NDIST - 1);
        const s = maxLen * (isDesc ? 1 - (1 - f) * (1 - f) : f);
        const length = s - previous;
        const mid = previous + 0.5 * length;
        previous = s;

        const deltaR2 = mid * (2 * r * muStart + mid);
        const rMid = Math.sqrt(Math.max(r * r + deltaR2, RG * RG));
        const hMid = Math.max(0, hStart + deltaR2 / (rMid + r));
        const pathR = Math.exp(-hMid * INV_RAYLEIGH_H) * length;
        const pathM = Math.exp(-hMid * INV_MIE_H) * length;
        const pathO = ozoneDensity(hMid) * length;
        const sinH = Math.min(1, RG / rMid);
        const horizon = -Math.sqrt(Math.max(0, 1 - sinH * sinH));

        const step = steps[id - 1]!;
        step.mid = seg.enter + mid;
        step.inverseRadius = 1 / rMid;
        step.heightCoordinate = Math.sqrt(Math.min(1, hMid * invThickness));
        step.minSunCosine = horizon - 0.01;
        step.inverseSunSpan = 1 / (1 - step.minSunCosine);
        step.directShadowCosine = horizon - sinH * ATMOSPHERE.sunAngularRadius;
        step.mie = mieScat * pathM;
        for (let c = 0; c < 3; c++) {
          const scatter = rayleigh[c]! * pathR;
          const depth = scatter + mieExt * pathM + ozone[c]! * pathO;
          const passing = Math.exp(-depth);
          step.rayleigh[c] = scatter;
          step.reaching[c] = transmittance[c]! * (depth > 1e-6 ? (1 - passing) / depth : 1);
          transmittance[c] *= passing;
        }
        if (!surface) writeTexel(0, imu, id, ...transmittance);
      }
      if (surface) {
        for (let col = 0; col < width; col++) writeTexel(0, imu, col, ...transmittance);
      }
    }

    const integrate = (azimuth: number, nu: number, sunProjection: number, column: number): void => {
      accumRayleigh.fill(0); accumMie.fill(0); accumMultiple.fill(0);
      if (!surface) {
        writeTexel(1 + azimuth, imu, 0, 0, 0, 0);
        writeTexel(1 + azimuths + azimuth, imu, 0, 0, 0, 0);
        writeTexel(1 + 2 * azimuths + azimuth, imu, 0, 0, 0, 0);
      }
      for (let id = 1; id < NDIST; id++) {
        const step = steps[id - 1]!;
        const muSunMid = (sunProjection + step.mid * nu) * step.inverseRadius;
        // Enforce full planet shadow analytically before interpolating the solar table.
        if (muSunMid <= step.directShadowCosine) sunT.fill(0);
        else {
          const uSun = Math.sqrt(unitInterval((muSunMid - step.minSunCosine) * step.inverseSunSpan));
          sampleTable2D(staticLuts.sunTransmittanceFloat, staticLuts.sunTWidth, staticLuts.sunTHeight, uSun, step.heightCoordinate, 1, sunT);
        }
        const uMs = Math.sqrt(unitInterval((muSunMid - msMin) * invMsSpan));
        sampleTable2D(staticLuts.multipleScatteringFloat, staticLuts.msWidth, staticLuts.msHeight, uMs, step.heightCoordinate, 1, psi);
        for (let c = 0; c < 3; c++) {
          const reaching = step.reaching[c]!;
          const scattering = step.rayleigh[c]!;
          accumRayleigh[c] += scattering * sunT[c]! * reaching;
          accumMie[c] += step.mie * sunT[c]! * reaching;
          accumMultiple[c] += (scattering + step.mie) * psi[c]! * reaching;
        }
        if (surface && id !== NDIST - 1) continue;
        const col = surface ? column : id;
        writeAccumulated(1, azimuth, imu, col, accumRayleigh);
        writeAccumulated(1 + azimuths, azimuth, imu, col, accumMie);
        writeAccumulated(1 + 2 * azimuths, azimuth, imu, col, accumMultiple);
      }
    };
    for (let pass = 0; pass < azimuths; pass++) {
      if (surface) {
        const nu = 2 * pass / lastAzimuth - 1;
        for (let col = 0; col < width; col++) {
          integrate(pass, nu, surface.radius * surfaceSunCosine(col), col);
        }
      } else {
        // Store both endpoints before refining the intermediate samples.
        const azimuth = pass === 0 ? 0 : pass === 1 ? lastAzimuth : pass - 1;
        const nu = mu * muSun0 + angularHalfWidth(mu, muSun0) * (2 * azimuth / lastAzimuth - 1);
        integrate(azimuth, nu, r0 * muSun0, 0);
      }
    }
  }

  if (reuse && !orbitalSurface && !pathsCurrent) {
    reuse.rays = { altitudeMeters, aerosolOpticalDepth: staticLuts.aerosolOpticalDepth, halfData, floatData, steps: rows };
  }
  return {
    width,
    height,
    orbitalSurface,
    altitudeMeters,
    r0,
    muH,
    sunElevationDeg: illumination.sunElevationDeg,
    clusterEnd,
    halfData,
    floatData,
    buildMs: clock() - started,
    gpuBytes: texels * 8,
  };
}

/** CPU mirror of the zero-loop GPU shader lookup for the amortized phase-factored aerial LUT. */
export function sampleAerialCameraLut(
  lut: AerialCameraLut,
  illumination: Pick<SkyIllumination, "solarIlluminanceLux"> & Partial<Pick<SkyIllumination, "sunElevationDeg">>,
  mu: number,
  nu: number,
  distanceMeters: number,
  liveRadiusMeters = lut.r0,
  surfaceReceiver = false,
): AerialPerspectiveSample {
  let muC = Math.min(1, Math.max(-1, mu));
  const nuC = Math.min(1, Math.max(-1, nu));
  const muSun = Math.sin((illumination.sunElevationDeg ?? lut.sunElevationDeg) * DEG_TO_RAD);
  if (lut.orbitalSurface) {
    const impact = liveRadiusMeters * Math.sqrt((1 - muC) * (1 + muC));
    if (distanceMeters <= 1e-3 || muC >= 0 || impact >= RT) {
      return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };
    }
    const along = Math.sqrt(Math.max(0, (RG - impact) * (RG + impact)));
    const q = (liveRadiusMeters * (muSun - muC * nuC) - along * nuC) / Math.max(RG, impact);
    const col = unitInterval(0.5 + 0.6 * q / (0.2 + Math.abs(q))) * (lut.width - 1);
    const { surfaceTangentRow: tangent, surfaceRows, surfaceDirections } = AERIAL_CAMERA_LUT_LAYOUT;
    const row = tangent * (1 - Math.sqrt(along / RG))
      + (surfaceRows - 1 - tangent) * Math.sqrt(Math.max(0, impact - RG) / ATMOSPHERE.thicknessMeters);
    return readAerialBands(lut, illumination, nuC, col, row, 0.5 + 0.5 * nuC, surfaceDirections, surfaceRows, 0, surfaceRows - 1);
  }
  const width = angularHalfWidth(muC, muSun);
  const azimuthFraction = unitInterval(0.5 + 0.5 * (nuC - muC * muSun) / Math.max(width, 1e-6));
  const orbit = unitInterval((liveRadiusMeters - RT) / 200_000);
  const orbitBlend = surfaceReceiver ? orbit * orbit * (3 - 2 * orbit) : 0;
  if (lut.r0 >= RT && liveRadiusMeters >= RT && liveRadiusMeters !== lut.r0) {
    // Sliding the start along a vacuum ray changes neither its segment through the air nor its endpoint.
    const impactSq = (1 - muC) * (1 + muC) * liveRadiusMeters ** 2;
    if (muC >= 0 || impactSq >= RT * RT) return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };
    const liveAlong = liveRadiusMeters * muC;
    muC = -Math.sqrt(Math.max(0, 1 - impactSq / (lut.r0 * lut.r0)));
    distanceMeters += liveAlong - lut.r0 * muC;
  }
  const seg = clipSegmentToAtmosphere(lut.r0, muC, 0, 0, distanceMeters);
  if (!(seg.length > 0) && orbitBlend === 0) return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };
  const maxLen = aerialRayMaxAirLength(lut.r0, muC);
  if (!(maxLen > 1e-3)) return { transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0] };

  const NDIST = AERIAL_CAMERA_LUT_LAYOUT.distSlices;
  const NMU = AERIAL_CAMERA_LUT_LAYOUT.muRows;
  const HALF = AERIAL_CAMERA_LUT_LAYOUT.halfMuRows;
  const isBelow = muC <= lut.muH;
  const tMu = isBelow
    ? 1 - Math.sqrt(Math.min(1, Math.max(0, (lut.muH - muC) / Math.max(1e-6, lut.muH + 1))))
    : Math.sqrt(Math.min(1, Math.max(0, (muC - lut.muH) / Math.max(1e-6, 1 - lut.muH))));
  const rowF = isBelow ? tMu * (HALF - 1) : HALF + tMu * (HALF - 1);
  const minRow = isBelow ? 0 : HALF;
  const maxRow = isBelow ? HALF - 1 : NMU - 1;
  const isDesc = lut.clusterEnd && isBelow;
  // Orbit sees a continuous reference surface independent of chord-depth
  // errors on the visible coarse terrain tiles, while nearer flight uses real depth.
  const frac = unitInterval((seg.length / maxLen) * (1 - orbitBlend) + (isBelow ? 1 : 0.5) * orbitBlend);
  const uDist = isDesc ? 1 - Math.sqrt(Math.max(0, 1 - frac)) : frac;
  const colF = uDist * (NDIST - 1);
  const azimuths = lut.clusterEnd ? AERIAL_CAMERA_LUT_LAYOUT.orbitalAzimuths : AERIAL_CAMERA_LUT_LAYOUT.flightAzimuths;
  return readAerialBands(lut, illumination, nuC, colF, rowF, azimuthFraction, azimuths, NMU, minRow, maxRow);
}

function readAerialBands(
  lut: AerialCameraLut, illumination: Pick<SkyIllumination, "solarIlluminanceLux">, nuC: number,
  colF: number, rowF: number, azimuthFraction: number, azimuths: number, NMU: number, minRow: number, maxRow: number,
): AerialPerspectiveSample {
  const NDIST = lut.width;
  const y0 = Math.min(maxRow, Math.max(minRow, Math.floor(rowF)));
  const y1 = Math.min(maxRow, y0 + 1);
  const wy = rowF - y0;
  const x0 = Math.min(NDIST - 2, Math.max(0, Math.floor(colF)));
  const x1 = x0 + 1;
  const wx = colF - x0;

  const readBand = (band: number, out: Rgb): void => {
    const base = band * NMU;
    const i00 = ((base + y0) * NDIST + x0) * 4;
    const i01 = ((base + y0) * NDIST + x1) * 4;
    const i10 = ((base + y1) * NDIST + x0) * 4;
    const i11 = ((base + y1) * NDIST + x1) * 4;
    const d = lut.floatData;
    for (let c = 0; c < 3; c++) {
      const top = d[i00 + c]! * (1 - wx) + d[i01 + c]! * wx;
      const bot = d[i10 + c]! * (1 - wx) + d[i11 + c]! * wx;
      out[c] = top * (1 - wy) + bot * wy;
    }
  };

  const T: Rgb = [1, 1, 1];
  const rNeg: Rgb = [0, 0, 0], rPos: Rgb = [0, 0, 0];
  const mNeg: Rgb = [0, 0, 0], mPos: Rgb = [0, 0, 0];
  const msNeg: Rgb = [0, 0, 0], msPos: Rgb = [0, 0, 0];
  const azimuth = azimuthFraction * (azimuths - 1);
  const lo = Math.min(azimuths - 2, Math.floor(azimuth));
  const hi = lo + 1;
  const weight = azimuth - lo;
  readBand(0, T);
  readBand(1 + lo, rNeg); readBand(1 + hi, rPos);
  readBand(1 + azimuths + lo, mNeg); readBand(1 + azimuths + hi, mPos);
  readBand(1 + 2 * azimuths + lo, msNeg); readBand(1 + 2 * azimuths + hi, msPos);

  const pR = rayleighPhase(nuC);
  const pM = miePhase(nuC);
  const scale = illumination.solarIlluminanceLux / AERIAL_CAMERA_LUT_LAYOUT.fp16Scale;
  const S: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const rVal = rNeg[c]! * (1 - weight) + rPos[c]! * weight;
    const mVal = mNeg[c]! * (1 - weight) + mPos[c]! * weight;
    const msVal = msNeg[c]! * (1 - weight) + msPos[c]! * weight;
    S[c] = Math.max(0, (rVal * pR + mVal * pM + msVal) * scale);
  }
  return { transmittance: T, inScatterLuminance: S };
}
