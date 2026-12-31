import { describe, expect, it } from "vitest";
import {
  AERIAL_LUT_LAYOUT,
  aerialPerspectiveRayReference,
  aerialRayMaxAirLength,
  AERIAL_CAMERA_LUT_LAYOUT,
  buildAerialCameraLut,
  buildAerialPerspectiveLut,
  buildAerialStaticLuts,
  sampleAerialCameraLut,
  clipSegmentToAtmosphere,
  createFusedAerialParams,
  sampleAerialPerspectiveLut,
  sampleFusedAerialModel,
  sampleFusedStaticLutAerial,
} from "../src/aerialPerspective.js";
import { ATMOSPHERE, createAtmosphere, type Rgb } from "../src/atmosphere.js";
import { lunarEphemeris } from "../src/lunarPosition.js";
import { solarEphemeris } from "../src/solarPosition.js";
import {
  adaptEv100,
  computeSkyIllumination,
  heightShare,
  luminance,
  meterEv100,
  observerFromGeodetic,
  whiteLuminanceForEv100,
  type SkyIllumination,
  type SkyObserver,
} from "../src/skyState.js";
import { DEG_TO_RAD } from "../src/units.js";

const WGS84_A = 6_378_137;
const WGS84_E2 = 0.0066943799901413165;
const NIGHT_LUMINANCE = 2e-4;

const atmosphere = createAtmosphere({ aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 });

// Minneapolis scenarios matching the flight-lighting spec
const MINNEAPOLIS = { lat: 44.977753, lon: -93.265011 };
const AFTERNOON_UTC = Date.UTC(2026, 3, 20, 22, 31, 52);
const LOW_SUN_UTC = Date.UTC(2026, 3, 21, 0, 45, 0);
const MOONLESS_NIGHT_UTC = Date.UTC(2026, 3, 21, 6, 0, 0);

function observerAtGeodetic(latDeg: number, lonDeg: number, altitudeMeters: number): SkyObserver {
  const latRad = latDeg * DEG_TO_RAD;
  const lonRad = lonDeg * DEG_TO_RAD;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return observerFromGeodetic(
    [
      (n + altitudeMeters) * cosLat * Math.cos(lonRad),
      (n + altitudeMeters) * cosLat * Math.sin(lonRad),
      (n * (1 - WGS84_E2) + altitudeMeters) * sinLat,
    ],
    { latRad, lonRad, altMeters: altitudeMeters },
  );
}

function illuminationAt(utcMs: number, altitudeMeters: number): { illum: SkyIllumination; whiteLum: number } {
  const ephemeris = solarEphemeris(utcMs);
  const lunar = lunarEphemeris(utcMs, ephemeris);
  const illum = computeSkyIllumination(
    atmosphere,
    ephemeris,
    observerAtGeodetic(MINNEAPOLIS.lat, MINNEAPOLIS.lon, altitudeMeters),
    { nightLuminance: NIGHT_LUMINANCE, lunar },
  );
  const share = heightShare(altitudeMeters, 20_000, 100_000);
  const meter = meterEv100(illum, share, "terrestrial");
  const ev100 = Math.min(16, Math.max(1, adaptEv100(meter.meteredEv100, meter.zenithEv100, 0.75)));
  return { illum, whiteLum: whiteLuminanceForEv100(ev100) };
}

function nuFromMuPhi(mu: number, muSun: number, phiRad: number): number {
  const sinV = Math.sqrt(Math.max(0, 1 - mu * mu));
  const sinS = Math.sqrt(Math.max(0, 1 - muSun * muSun));
  return Math.min(1, Math.max(-1, mu * muSun + sinV * sinS * Math.cos(phiRad)));
}

/** Horizon zenith angle cosine for observer at altitudeMeters. */
function horizonMu(altitudeMeters: number): number {
  const r0 = ATMOSPHERE.planetRadiusMeters + Math.max(0, altitudeMeters);
  const sinBeta = Math.min(1, ATMOSPHERE.planetRadiusMeters / r0);
  return -Math.sqrt(Math.max(0, 1 - sinBeta * sinBeta));
}

/** Ground intersection distance along ray with zenith cosine `mu < horizonMu`. */
function groundHitDistance(altitudeMeters: number, mu: number): number {
  const RG = ATMOSPHERE.planetRadiusMeters;
  const r0 = RG + Math.max(0, altitudeMeters);
  const disc = r0 * r0 * (mu * mu - 1) + RG * RG;
  if (mu >= 0 || disc < 0) return Infinity;
  return Math.max(0, -r0 * mu - Math.sqrt(disc));
}

describe("aerialPerspective", () => {
  it("resolves twilight across the Atlantic without camera-centred wedges of sunlight", () => {
    const { illum } = illuminationAt(AFTERNOON_UTC, 5_788_775);
    const lut = buildAerialCameraLut(buildAerialStaticLuts(atmosphere), illum, undefined, undefined, "surface");
    expect([lut.width, lut.height, lut.gpuBytes]).toEqual([64, 768, 384 * 1024]);
    const radius = ATMOSPHERE.planetRadiusMeters;
    // Two orbits over Brazil and a tilted view, all sampled from one texture.
    for (const [altitudeMeters, sunElevationDeg] of [[5_788_775, -23.504], [5_788_634, -9.869], [4_661_665, 16.053]]) {
      const state = { ...illum, observer: { ...illum.observer, altitudeMeters }, sunElevationDeg, solarIlluminanceLux: 100_000 };
      const r = radius + altitudeMeters;
      const muSun = Math.sin(sunElevationDeg * DEG_TO_RAD);
      let samples = 0, totalError = 0, maxDark = 0;
      for (const impact of [0.35, 0.45, 0.55, 0.65, 0.8, 0.9, 0.95, 0.99, 0.997, 0.9999]) {
        const mu = -Math.sqrt(1 - (radius * impact / r) ** 2);
        const distance = groundHitDistance(altitudeMeters, mu);
        for (let k = -24; k <= 24; k++) {
          // Choose a local Sun elevation, then recover a physically visible scattering direction.
          const q = k / 100;
          const nu = (radius * q - r * muSun) / distance;
          if (Math.abs(nu - mu * muSun) > Math.sqrt((1 - mu * mu) * (1 - muSun * muSun))) continue;
          const reference = aerialPerspectiveRayReference(atmosphere, state, mu, nu, distance, 256);
          const result = sampleAerialCameraLut(lut, state, mu, nu, distance, r, true);
          const value = luminance(result.inScatterLuminance);
          totalError += Math.abs(value - luminance(reference.inScatterLuminance));
          if (q < -0.15 && impact <= 0.99) maxDark = Math.max(maxDark, value);
          samples++;
        }
      }
      expect(samples).toBeGreaterThan(300);
      expect(totalError / samples).toBeLessThan(5); // cd/m², formerly 76–98
      expect(maxDark).toBeLessThan(1);
    }
  });

  it("joins the orbital surface and limb at one tangent and ignores terrain chord errors", () => {
    const { illum } = illuminationAt(AFTERNOON_UTC, 5_800_000);
    const lut = buildAerialCameraLut(buildAerialStaticLuts(atmosphere), illum, undefined, undefined, "surface");
    const mu = lut.muH - 0.02;
    const d = groundHitDistance(illum.observer.altitudeMeters, mu);
    expect(sampleAerialCameraLut(lut, illum, mu, 0.1, d - 6_000)).toEqual(sampleAerialCameraLut(lut, illum, mu, 0.1, d + 6_000));
    const below = sampleAerialCameraLut(lut, illum, lut.muH - 1e-12, 0.1, -lut.r0 * lut.muH);
    const above = sampleAerialCameraLut(lut, illum, lut.muH + 1e-12, 0.1, -lut.r0 * lut.muH);
    expect(Math.abs(luminance(below.inScatterLuminance) / luminance(above.inScatterLuminance) - 1)).toBeLessThan(0.001);
    expect(sampleAerialCameraLut(lut, illum, 0.1, 0.1, 100_000)).toEqual({
      transmittance: [1, 1, 1], inScatterLuminance: [0, 0, 0],
    });
  });

  it("uses both finite paths at the orbital tangent", () => {
    const r0 = ATMOSPHERE.planetRadiusMeters + 8_637_000;
    const mu = horizonMu(8_637_000);
    const toSurface = aerialRayMaxAirLength(r0, mu, true);
    const toSpace = aerialRayMaxAirLength(r0, mu, false);
    expect(toSurface).toBeGreaterThan(1_000_000);
    expect(toSpace / toSurface).toBeCloseTo(2, 5);
  });

  it("keeps the same orbital limb ray when camera motion reuses a LUT", () => {
    const { illum } = illuminationAt(AFTERNOON_UTC, 8_637_000);
    // The orbital cache can reuse a LUT across this altitude change but used to move the limb haze by tens of km.
    const lut = buildAerialCameraLut(buildAerialStaticLuts(atmosphere), illum);
    const impact = ATMOSPHERE.planetRadiusMeters - 400;
    const ground = Math.sqrt(ATMOSPHERE.planetRadiusMeters ** 2 - impact ** 2);
    const lookup = (r: number, remap: boolean) => {
      const along = Math.sqrt(r ** 2 - impact ** 2);
      return sampleAerialCameraLut(lut, illum, -along / r, 0.3, along - ground, remap ? r : lut.r0);
    };
    const expected = lookup(lut.r0, true);
    expect(expected.transmittance[0]).toBeLessThan(0.1);
    const liveRadius = lut.r0 + 205_000;
    expect(Math.abs(lookup(liveRadius, false).transmittance[0] - expected.transmittance[0])).toBeGreaterThan(0.25);
    for (const r of [liveRadius, lut.r0 - 205_000]) {
      const actual = lookup(r, true);
      for (const c of [0, 1, 2]) {
        expect(actual.transmittance[c]).toBeCloseTo(expected.transmittance[c]!, 8);
        expect(actual.inScatterLuminance[c]).toBeCloseTo(expected.inScatterLuminance[c]!, 5);
      }
    }
  });

  it("vanishes identically at zero distance and above-atmosphere misses", () => {
    const { illum } = illuminationAt(AFTERNOON_UTC, 500);
    const lut = buildAerialPerspectiveLut(atmosphere, illum, () => performance.now());
    const staticLuts = buildAerialStaticLuts(atmosphere, () => performance.now());
    const fused = createFusedAerialParams(atmosphere, illum);

    for (const mu of [-0.9, -0.1, 0, 0.2, 0.8]) {
      const ref0 = aerialPerspectiveRayReference(atmosphere, illum, mu, 0.3, 0);
      const lut0 = sampleAerialPerspectiveLut(lut, mu, 0.5, 0);
      const fus0 = sampleFusedAerialModel(fused, mu, 0.3, 0);
      const st0 = sampleFusedStaticLutAerial(staticLuts, illum, mu, 0.3, 0, 6);
      expect(ref0.transmittance).toEqual([1, 1, 1]);
      expect(ref0.inScatterLuminance).toEqual([0, 0, 0]);
      expect(lut0.transmittance).toEqual([1, 1, 1]);
      expect(lut0.inScatterLuminance).toEqual([0, 0, 0]);
      expect(fus0.transmittance).toEqual([1, 1, 1]);
      expect(fus0.inScatterLuminance).toEqual([0, 0, 0]);
      expect(st0.transmittance).toEqual([1, 1, 1]);
      expect(st0.inScatterLuminance).toEqual([0, 0, 0]);
    }

    // Observer in orbit at 400 km looking above atmosphere (miss)
    const { illum: orbitIllum } = illuminationAt(AFTERNOON_UTC, 400_000);
    const orbitLut = buildAerialPerspectiveLut(atmosphere, orbitIllum);
    const missSeg = clipSegmentToAtmosphere(ATMOSPHERE.planetRadiusMeters + 400_000, 0.2, 0.5, 0.1, 100_000);
    expect(missSeg.length).toBe(0);
    const refMiss = aerialPerspectiveRayReference(atmosphere, orbitIllum, 0.2, 0.1, 100_000);
    const lutMiss = sampleAerialPerspectiveLut(orbitLut, 0.2, 0.5, 100_000);
    const stMiss = sampleFusedStaticLutAerial(staticLuts, orbitIllum, 0.2, 0.1, 100_000, 6);
    expect(refMiss.transmittance).toEqual([1, 1, 1]);
    expect(refMiss.inScatterLuminance).toEqual([0, 0, 0]);
    expect(lutMiss.transmittance).toEqual([1, 1, 1]);
    expect(lutMiss.inScatterLuminance).toEqual([0, 0, 0]);
    expect(stMiss.transmittance).toEqual([1, 1, 1]);
    expect(stMiss.inScatterLuminance).toEqual([0, 0, 0]);
  });

  it("matches the sky-dome radiance continuously at the horizon", () => {
    const { illum, whiteLum } = illuminationAt(AFTERNOON_UTC, 1_250);
    const staticLuts = buildAerialStaticLuts(atmosphere);
    const muSun = Math.sin(illum.sunElevationDeg * DEG_TO_RAD);
    const hMu = horizonMu(1_250);
    // Just above horizon so the ray goes cleanly to space through the full atmosphere
    const muAbove = hMu + 0.005;
    const phi = 60 * DEG_TO_RAD;
    const nu = nuFromMuPhi(muAbove, muSun, phi);

    const refFull = aerialPerspectiveRayReference(atmosphere, illum, muAbove, nu, 2_000_000, 128);
    const candFull = sampleFusedStaticLutAerial(staticLuts, illum, muAbove, nu, 2_000_000, 6);
    const skyRgb: Rgb = [0, 0, 0];
    atmosphere.radiance(1_250, muAbove, muSun, nu, 64, skyRgb);
    const skyLum = [
      skyRgb[0] * illum.solarIlluminanceLux,
      skyRgb[1] * illum.solarIlluminanceLux,
      skyRgb[2] * illum.solarIlluminanceLux,
    ];

    for (let c = 0; c < 3; c++) {
      expect(Math.abs(refFull.inScatterLuminance[c]! - skyLum[c]!) / whiteLum).toBeLessThan(0.01);
      expect(Math.abs(candFull.inScatterLuminance[c]! - skyLum[c]!) / whiteLum).toBeLessThan(0.03);
    }
  });

  it("benchmarks Candidates A (fused no-LUT), B (36 KiB 3D LUT), and C (14 KiB static LUT + 4/6/8-step march) against 128-step reference", () => {
    interface CaseSpec {
      name: string;
      utcMs: number;
      altitudeMeters: number;
      rays: Array<{ label: string; mu: number; distanceMeters: number; nearRunway?: boolean }>;
    }

    const cases: CaseSpec[] = [
      {
        name: "afternoon-250m",
        utcMs: AFTERNOON_UTC,
        altitudeMeters: 250,
        rays: [
          { label: "runway-200m", mu: -0.25, distanceMeters: 200, nearRunway: true },
          { label: "runway-500m", mu: -0.15, distanceMeters: 500, nearRunway: true },
          { label: "runway-1km", mu: -0.1, distanceMeters: 1_000, nearRunway: true },
          { label: "near-2km", mu: -0.08, distanceMeters: 2_000, nearRunway: true },
          { label: "oblique-5km", mu: -0.05, distanceMeters: 5_000 },
          { label: "oblique-15km", mu: -0.016, distanceMeters: 15_000 },
          { label: "horizon-45km", mu: horizonMu(250) + 0.002, distanceMeters: 45_000 },
          { label: "mountain-100km", mu: 0.035, distanceMeters: 100_000 },
        ],
      },
      {
        name: "afternoon-1250m",
        utcMs: AFTERNOON_UTC,
        altitudeMeters: 1_250,
        rays: [
          { label: "runway-2km", mu: -0.5, distanceMeters: 2_000, nearRunway: true },
          { label: "oblique-10km", mu: -0.12, distanceMeters: 10_000 },
          { label: "oblique-40km", mu: -0.032, distanceMeters: 40_000 },
          { label: "grazing-100km", mu: horizonMu(1_250) - 0.001, distanceMeters: Math.min(100_000, groundHitDistance(1_250, horizonMu(1_250) - 0.001)) },
          { label: "high-terrain-120km", mu: 0.02, distanceMeters: 120_000 },
        ],
      },
      {
        name: "afternoon-19km",
        utcMs: AFTERNOON_UTC,
        altitudeMeters: 19_000,
        rays: [
          { label: "nadir-19km", mu: -1.0, distanceMeters: 19_000 },
          { label: "oblique-40km", mu: -0.47, distanceMeters: 40_000 },
          { label: "oblique-120km", mu: -0.16, distanceMeters: 120_000 },
          { label: "grazing-300km", mu: -0.085, distanceMeters: Math.min(300_000, groundHitDistance(19_000, -0.085)) },
        ],
      },
      {
        name: "low-sun-250m",
        utcMs: LOW_SUN_UTC,
        altitudeMeters: 250,
        rays: [
          { label: "runway-200m", mu: -0.25, distanceMeters: 200, nearRunway: true },
          { label: "runway-1km", mu: -0.1, distanceMeters: 1_000, nearRunway: true },
          { label: "oblique-5km", mu: -0.05, distanceMeters: 5_000 },
          { label: "oblique-15km", mu: -0.016, distanceMeters: 15_000 },
          { label: "horizon-45km", mu: horizonMu(250) + 0.002, distanceMeters: 45_000 },
        ],
      },
      {
        name: "low-sun-1250m",
        utcMs: LOW_SUN_UTC,
        altitudeMeters: 1_250,
        rays: [
          { label: "runway-2km", mu: -0.5, distanceMeters: 2_000, nearRunway: true },
          { label: "oblique-15km", mu: -0.085, distanceMeters: 15_000 },
          { label: "oblique-40km", mu: -0.032, distanceMeters: 40_000 },
          { label: "grazing-95km", mu: horizonMu(1_250) - 0.001, distanceMeters: Math.min(95_000, groundHitDistance(1_250, horizonMu(1_250) - 0.001)) },
        ],
      },
      {
        name: "low-sun-19km",
        utcMs: LOW_SUN_UTC,
        altitudeMeters: 19_000,
        rays: [
          { label: "nadir-19km", mu: -1.0, distanceMeters: 19_000 },
          { label: "oblique-60km", mu: -0.32, distanceMeters: 60_000 },
          { label: "grazing-250km", mu: -0.095, distanceMeters: Math.min(250_000, groundHitDistance(19_000, -0.095)) },
        ],
      },
      {
        name: "orbit-400km",
        utcMs: AFTERNOON_UTC,
        altitudeMeters: 400_000,
        rays: [
          { label: "nadir-400km", mu: -1.0, distanceMeters: 400_000 },
          { label: "oblique-600km", mu: -0.75, distanceMeters: groundHitDistance(400_000, -0.75) },
          { label: "limb-1500km", mu: -0.45, distanceMeters: groundHitDistance(400_000, -0.45) },
        ],
      },
      {
        name: "moonless-night-1250m",
        utcMs: MOONLESS_NIGHT_UTC,
        altitudeMeters: 1_250,
        rays: [
          { label: "runway-1km", mu: -0.5, distanceMeters: 1_000, nearRunway: true },
          { label: "oblique-40km", mu: -0.032, distanceMeters: 40_000 },
        ],
      },
    ];

    const azimuthsDeg = [0, 15, 60, 120, 180];

    type Stats = {
      maxTErr: number;
      maxSErr: number;
      maxSErrToneMapped: number;
      maxRunwayContrastErr: number;
      worstT: string;
      worstS: string;
      worstSTm: string;
    };
    const mkStats = (): Stats => ({
      maxTErr: 0, maxSErr: 0, maxSErrToneMapped: 0, maxRunwayContrastErr: 0, worstT: "", worstS: "", worstSTm: "",
    });
    const statsA = mkStats();
    const statsB = mkStats();
    const statsC2 = mkStats();
    const statsC4 = mkStats();
    const statsC6 = mkStats();
    const statsC8 = mkStats();
    const statsD = mkStats();

    const staticLuts = buildAerialStaticLuts(atmosphere, () => performance.now());
    let lutBuildTotal = 0;
    let camLutBuildTotal = 0;
    let camLutBytes = 0;

    for (const c of cases) {
      const { illum, whiteLum } = illuminationAt(c.utcMs, c.altitudeMeters);
      const muSun = Math.sin(illum.sunElevationDeg * DEG_TO_RAD);
      const fused = createFusedAerialParams(atmosphere, illum);
      const lut = buildAerialPerspectiveLut(atmosphere, illum, () => performance.now());
      lutBuildTotal += lut.buildMs;
      const camLut = buildAerialCameraLut(staticLuts, illum, () => performance.now());
      camLutBuildTotal += camLut.buildMs;
      camLutBytes = camLut.gpuBytes;

      for (const ray of c.rays) {
        for (const azDeg of azimuthsDeg) {
          const phi = azDeg * DEG_TO_RAD;
          const nu = nuFromMuPhi(ray.mu, muSun, phi);
          const ref = aerialPerspectiveRayReference(atmosphere, illum, ray.mu, nu, ray.distanceMeters, 128);
          const candA = sampleFusedAerialModel(fused, ray.mu, nu, ray.distanceMeters);
          const candB = sampleAerialPerspectiveLut(lut, ray.mu, phi, ray.distanceMeters);
          const candC2 = sampleFusedStaticLutAerial(staticLuts, illum, ray.mu, nu, ray.distanceMeters, 2);
          const candC4 = sampleFusedStaticLutAerial(staticLuts, illum, ray.mu, nu, ray.distanceMeters, 4);
          const candC6 = sampleFusedStaticLutAerial(staticLuts, illum, ray.mu, nu, ray.distanceMeters, 6);
          const candC8 = sampleFusedStaticLutAerial(staticLuts, illum, ray.mu, nu, ray.distanceMeters, 8);
          const candD = sampleAerialCameraLut(camLut, illum, ray.mu, nu, ray.distanceMeters);

          const tag = `${c.name}/${ray.label}/az${azDeg}`;

          const record = (stats: Stats, cand: typeof ref) => {
            for (let ch = 0; ch < 3; ch++) {
              const tErr = Math.abs(cand.transmittance[ch]! - ref.transmittance[ch]!);
              if (tErr > stats.maxTErr) { stats.maxTErr = tErr; stats.worstT = `${tag}:ch${ch}(${cand.transmittance[ch]!.toFixed(3)} vs ${ref.transmittance[ch]!.toFixed(3)})`; }
              const refW = ref.inScatterLuminance[ch]! / whiteLum;
              const candW = cand.inScatterLuminance[ch]! / whiteLum;
              const sErr = Math.abs(candW - refW);
              if (sErr > stats.maxSErr) { stats.maxSErr = sErr; stats.worstS = `${tag}:ch${ch}(${candW.toFixed(4)} vs ${refW.toFixed(4)})`; }
              // Display-clamped (in [0, 1] white units; values > 1 clip to display white)
              const sErrTm = Math.abs(Math.min(1, candW) - Math.min(1, refW));
              if (sErrTm > stats.maxSErrToneMapped) { stats.maxSErrToneMapped = sErrTm; stats.worstSTm = `${tag}:ch${ch}(${candW.toFixed(4)} vs ${refW.toFixed(4)})`; }
            }
            if (ray.nearRunway) {
              const groundL = luminance(illum.groundLuminance) / Math.max(1e-6, 0.18);
              const lumDarkRef = 0.08 * groundL * luminance(ref.transmittance) + luminance(ref.inScatterLuminance);
              const lumBrightRef = 0.65 * groundL * luminance(ref.transmittance) + luminance(ref.inScatterLuminance);
              const contrastRef = (lumBrightRef - lumDarkRef) / Math.max(1e-6, lumBrightRef + lumDarkRef);
              const lumDarkC = 0.08 * groundL * luminance(cand.transmittance) + luminance(cand.inScatterLuminance);
              const lumBrightC = 0.65 * groundL * luminance(cand.transmittance) + luminance(cand.inScatterLuminance);
              const contrastC = (lumBrightC - lumDarkC) / Math.max(1e-6, lumBrightC + lumDarkC);
              const cErr = Math.abs(contrastC - contrastRef) / Math.max(1e-6, contrastRef);
              if (cErr > stats.maxRunwayContrastErr) stats.maxRunwayContrastErr = cErr;
            }
          };

          record(statsA, candA);
          record(statsB, candB);
          record(statsC2, candC2);
          record(statsC4, candC4);
          record(statsC6, candC6);
          record(statsC8, candC8);
          record(statsD, candD);
        }
      }
    }

    const fmt = (label: string, s: Stats) =>
      `[aerial-benchmark] ${label}: maxT=${s.maxTErr.toFixed(4)} (${s.worstT}), maxS_lin=${s.maxSErr.toFixed(4)} (${s.worstS}), maxS_disp=${s.maxSErrToneMapped.toFixed(4)} (${s.worstSTm}), runwayContrastErr=${(s.maxRunwayContrastErr * 100).toFixed(2)}%`;

    console.log(fmt("Cand A (fused 4-step, 0 KiB)", statsA));
    console.log(fmt(`Cand B (${AERIAL_LUT_LAYOUT.elevations}x${AERIAL_LUT_LAYOUT.azimuths}x${AERIAL_LUT_LAYOUT.slices} 3D LUT, 36 KiB, avgBuild=${(lutBuildTotal / cases.length).toFixed(2)} ms)`, statsB));
    console.log(fmt(`Cand C2 (2-seg closed-form + 22 KiB static LUT, one-time build=${staticLuts.buildMs.toFixed(2)} ms)`, statsC2));
    console.log(fmt(`Cand C4 (4-step + 22 KiB static LUT, one-time build=${staticLuts.buildMs.toFixed(2)} ms)`, statsC4));
    console.log(fmt("Cand C6 (6-step + 22 KiB static LUT)", statsC6));
    console.log(fmt("Cand C8 (8-step + 22 KiB static LUT)", statsC8));
    console.log(fmt(`Cand D (Amortized ${AERIAL_CAMERA_LUT_LAYOUT.distSlices}x${AERIAL_CAMERA_LUT_LAYOUT.muRows * (1 + 3 * AERIAL_CAMERA_LUT_LAYOUT.flightAzimuths)}/${AERIAL_CAMERA_LUT_LAYOUT.muRows * (1 + 3 * AERIAL_CAMERA_LUT_LAYOUT.orbitalAzimuths)} phase-factored LUT, last=${(camLutBytes / 1024).toFixed(0)} KiB, avgBuild=${(camLutBuildTotal / cases.length).toFixed(2)} ms, 0 per-pixel loops)`, statsD));

    // Admitted deployed path (Candidate D: Amortized 32x448 RGBA16F phase-factored LUT, 112 KiB, 0 per-pixel loops): passes ALL spec thresholds!
    expect(camLutBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(statsD.maxTErr).toBeLessThanOrEqual(0.05);
    expect(statsD.maxSErrToneMapped).toBeLessThanOrEqual(0.03);
    expect(statsD.maxRunwayContrastErr).toBeLessThan(0.05);
  });

  it("eliminates orbital night-side sunlight leakage while preserving compact low-altitude flight LUTs", () => {
    const atmosphere = createAtmosphere({ aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 });
    const staticLuts = buildAerialStaticLuts(atmosphere);
    const RG = ATMOSPHERE.planetRadiusMeters;

    // Flight altitude (<10 km) retains the compact 112 KiB 2-azimuth LUT.
    const flightIllum = illuminationAt(Date.UTC(2026, 3, 20, 22, 31, 52), 1_500).illum;
    const flightLut = buildAerialCameraLut(staticLuts, flightIllum);
    expect(flightLut.clusterEnd).toBe(false);
    expect(flightLut.height).toBe(AERIAL_CAMERA_LUT_LAYOUT.muRows * (1 + 3 * AERIAL_CAMERA_LUT_LAYOUT.flightAzimuths));
    expect(flightLut.gpuBytes).toBe(112 * 1024);

    // Full Earth night-side pose from the diagnostic repro (UTC 2026-04-20 22:31:52, sunElev = -24.333°).
    const orbitIllum = {
      ...flightIllum,
      observer: { ...flightIllum.observer, altitudeMeters: 17_853_580 },
      sunElevationDeg: -24.333,
      solarIlluminanceLux: 100_000,
    };
    const orbitLut = buildAerialCameraLut(staticLuts, orbitIllum);
    expect(orbitLut.clusterEnd).toBe(true);
    expect(orbitLut.height).toBe(AERIAL_CAMERA_LUT_LAYOUT.muRows * (1 + 3 * AERIAL_CAMERA_LUT_LAYOUT.orbitalAzimuths));
    expect(orbitLut.gpuBytes).toBe(448 * 1024);

    const r0 = RG + orbitIllum.observer.altitudeMeters;
    const muSun = Math.sin(orbitIllum.sunElevationDeg * DEG_TO_RAD);
    // Central nadir ray on the dark hemisphere: previously leaked ~1,085 cd/m² from the sunlit endpoint.
    const nadirDist = r0 - RG;
    const nadirNu = -muSun;
    const nadirLut = sampleAerialCameraLut(orbitLut, orbitIllum, -1, nadirNu, nadirDist);
    const nadirRef = aerialPerspectiveRayReference(atmosphere, orbitIllum, -1, nadirNu, nadirDist, 256);
    expect(luminance(nadirRef.inScatterLuminance)).toBeLessThan(1e-3);
    expect(luminance(nadirLut.inScatterLuminance)).toBeLessThan(1e-2);

    // Anti-solar and deep night-side rays off nadir must also remain dark, while the sunlit limb glows.
    const offMu = -0.985;
    const offDist = -r0 * offMu - Math.sqrt(Math.max(0, r0 * r0 * offMu * offMu - (r0 - RG) * (r0 + RG)));
    const darkNu = nuFromMuPhi(offMu, muSun, Math.PI);
    const darkLut = sampleAerialCameraLut(orbitLut, orbitIllum, offMu, darkNu, offDist);
    const darkRef = aerialPerspectiveRayReference(atmosphere, orbitIllum, offMu, darkNu, offDist, 256);
    expect(luminance(darkRef.inScatterLuminance)).toBeLessThan(1e-2);
    expect(luminance(darkLut.inScatterLuminance)).toBeLessThan(1.0);

    // Sunlit crescent side at the same zenith angle still carries real scattering close to the reference.
    const litMu = orbitLut.muH - 0.002;
    const litDist = -r0 * litMu - Math.sqrt(Math.max(0, r0 * r0 * litMu * litMu - (r0 - RG) * (r0 + RG)));
    const litNu = nuFromMuPhi(litMu, muSun, 0);
    const litLut = sampleAerialCameraLut(orbitLut, orbitIllum, litMu, litNu, litDist);
    const litRef = aerialPerspectiveRayReference(atmosphere, orbitIllum, litMu, litNu, litDist, 256);
    expect(luminance(litRef.inScatterLuminance)).toBeGreaterThan(100);
    expect(Math.abs(luminance(litLut.inScatterLuminance) - luminance(litRef.inScatterLuminance)) / luminance(litRef.inScatterLuminance)).toBeLessThan(0.25);
  });

  it("keeps orbital terrain haze continuous across coarse facets straddling the nominal 6,371 km sphere and across the 10 km LUT tier transition", () => {
    const atmosphere = createAtmosphere({ aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 });
    const staticLuts = buildAerialStaticLuts(atmosphere);
    const RG = ATMOSPHERE.planetRadiusMeters;

    // 1. Continuity across the 10 km tier boundary (flight 2-azimuth -> orbital 9-azimuth).
    const below10 = illuminationAt(Date.UTC(2026, 3, 20, 22, 31, 52), 9_950).illum;
    const above10 = illuminationAt(Date.UTC(2026, 3, 20, 22, 31, 52), 10_050).illum;
    const lutBelow = buildAerialCameraLut(staticLuts, below10);
    const lutAbove = buildAerialCameraLut(staticLuts, above10);
    const muSun = Math.sin(below10.sunElevationDeg * DEG_TO_RAD);
    const testMu = -0.35;
    const testNu = nuFromMuPhi(testMu, muSun, 60 * DEG_TO_RAD);
    const sBelow = sampleAerialCameraLut(lutBelow, below10, testMu, testNu, 30_000);
    const sAbove = sampleAerialCameraLut(lutAbove, above10, testMu, testNu, 30_000);
    expect(Math.abs(luminance(sAbove.inScatterLuminance) - luminance(sBelow.inScatterLuminance))).toBeLessThan(35);

    // 2. Adjacent orbital terrain samples straddling the nominal 6,371 km sphere (e.g. -6 km chord sag vs +6 km elevation)
    // must remain continuous when sampled with surfaceReceiver=true.
    const orbitIllum = {
      ...above10,
      observer: { ...above10.observer, altitudeMeters: 17_845_143 },
      sunElevationDeg: 15.124,
      solarIlluminanceLux: 100_000,
    };
    const orbitLut = buildAerialCameraLut(staticLuts, orbitIllum);
    const r0 = RG + orbitIllum.observer.altitudeMeters;
    const oMuSun = Math.sin(orbitIllum.sunElevationDeg * DEG_TO_RAD);
    const muInside = -0.97;
    const nuInside = nuFromMuPhi(muInside, oMuSun, 30 * DEG_TO_RAD);
    const tNom = -r0 * muInside - Math.sqrt(Math.max(0, r0 * r0 * muInside * muInside - (r0 - RG) * (r0 + RG)));
    const facetAbove = sampleAerialCameraLut(orbitLut, orbitIllum, muInside, nuInside, tNom - 6_000, r0, true);
    const facetBelow = sampleAerialCameraLut(orbitLut, orbitIllum, muInside, nuInside, tNom + 6_000, r0, true);
    expect(facetAbove.transmittance).toEqual(facetBelow.transmittance);
    expect(facetAbove.inScatterLuminance).toEqual(facetBelow.inScatterLuminance);

    // Continuity right across the nominal horizon muH (below-horizon ground hit vs above-horizon limb facet).
    const eps = 1e-5;
    const nuBelow = nuFromMuPhi(orbitLut.muH - eps, oMuSun, 0);
    const nuAbove = nuFromMuPhi(orbitLut.muH + eps, oMuSun, 0);
    const limbBelow = sampleAerialCameraLut(orbitLut, orbitIllum, orbitLut.muH - eps, nuBelow, -r0 * (orbitLut.muH - eps), r0, true);
    const limbAbove = sampleAerialCameraLut(orbitLut, orbitIllum, orbitLut.muH + eps, nuAbove, -r0 * (orbitLut.muH + eps), r0, true);
    expect(Math.abs(luminance(limbBelow.transmittance) - luminance(limbAbove.transmittance))).toBeLessThan(0.08);
    expect(Math.abs(luminance(limbBelow.inScatterLuminance) - luminance(limbAbove.inScatterLuminance)) / Math.max(1, luminance(limbBelow.inScatterLuminance))).toBeLessThan(0.1);
  });
});
