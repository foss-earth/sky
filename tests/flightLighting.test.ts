import { describe, expect, it } from "vitest";
import { createAtmosphere, type Rgb } from "../src/atmosphere.js";
import { createSkyEvaluationState } from "../src/skyEvaluation.js";
import { lunarEphemeris } from "../src/lunarPosition.js";
import { solarEphemeris } from "../src/solarPosition.js";
import {
  adaptMeteredSkyEv100,
  computeSkyIllumination,
  ev100ForIlluminance,
  heightShare,
  luminance,
  meterEv100,
  observerFromGeodetic,
  PHOTOMETRY,
  starEv100,
  type SkyMeterPolicy,
  type SkyObserver,
} from "../src/skyState.js";
import { starColorToValue, type StarColorPresentation } from "../src/starAtmosphere.js";
import { celestialToEcefMatrix } from "../src/stars.js";
import { DEG_TO_RAD } from "../src/units.js";

const WGS84_A = 6_378_137;
const WGS84_E2 = 0.0066943799901413165;

const atmosphere = createAtmosphere({ aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 });
const NIGHT_LUMINANCE = 2e-4;
const MINNEAPOLIS = { latDeg: 44.977753, lonDeg: -93.265011 };
const AFTERNOON_UTC_MS = Date.UTC(2026, 3, 20, 22, 31, 52);
const LOW_SUN_UTC_MS = Date.UTC(2026, 3, 21, 0, 45, 0);
const MOONLESS_NIGHT_UTC_MS = Date.UTC(2026, 3, 21, 6, 0, 0);
const FULL_MOON_NIGHT_UTC_MS = Date.UTC(2026, 9, 26, 6, 0, 0);

function observerAtGeodetic(latDeg: number, lonDeg: number, altitudeMeters: number): SkyObserver {
  const latRad = latDeg * DEG_TO_RAD;
  const lonRad = lonDeg * DEG_TO_RAD;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const ecef: [number, number, number] = [
    (n + altitudeMeters) * cosLat * Math.cos(lonRad),
    (n + altitudeMeters) * cosLat * Math.sin(lonRad),
    (n * (1 - WGS84_E2) + altitudeMeters) * sinLat,
  ];
  return observerFromGeodetic(ecef, { latRad, lonRad, altMeters: altitudeMeters });
}

function appliedEv100(
  latDeg: number,
  lonDeg: number,
  altitudeMeters: number,
  utcMs: number,
  policy: SkyMeterPolicy,
  groundMeterAltitude: { min: number; max: number } = { min: 20, max: 100 },
  adaptation = 0.75,
  range: { min: number; max: number } = { min: 1, max: 16 },
): { ev100: number; meteredEv100: number; share: number; illumination: ReturnType<typeof computeSkyIllumination> } {
  const ephemeris = solarEphemeris(utcMs);
  const lunar = lunarEphemeris(utcMs, ephemeris);
  const illumination = computeSkyIllumination(atmosphere, ephemeris, observerAtGeodetic(latDeg, lonDeg, altitudeMeters), {
    nightLuminance: NIGHT_LUMINANCE,
    lunar,
  });
  const share = heightShare(altitudeMeters, groundMeterAltitude.min * 1000, groundMeterAltitude.max * 1000);
  const meter = meterEv100(illumination, share, policy);
  const adapted = adaptMeteredSkyEv100(illumination, meter, adaptation, share);
  const ev100 = Math.min(range.max, Math.max(range.min, adapted));
  return { ev100, meteredEv100: meter.meteredEv100, share, illumination };
}

describe("flight lighting: terrestrial exposure metering", () => {
  it("fails altitude climb stability under legacy viewpoint metering and holds <= 0.02 EV under terrestrial metering", () => {
    const heights = [250, 550, 1250, 19_000];
    for (const [label, utcMs, minLegacyJump] of [
      ["Minneapolis afternoon", AFTERNOON_UTC_MS, 0.08],
      ["Minneapolis low Sun", LOW_SUN_UTC_MS, 0.8],
    ] as const) {
      const legacy = heights.map(h => appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, h, utcMs, "viewpoint"));
      const terrestrial = heights.map(h => appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, h, utcMs, "terrestrial"));

      // Regression guard: legacy viewpoint metering reproduces the altitude climb dimming jump.
      const legacyJump1250 = legacy[2]!.ev100 - legacy[0]!.ev100;
      expect(legacyJump1250, `${label} legacy 250->1250m`).toBeGreaterThan(minLegacyJump);

      // Terrestrial metering keeps EV strictly within 0.02 EV across 250 m -> 19,000 m at fixed (lat, lon).
      const baseEv = terrestrial[0]!.ev100;
      for (let i = 0; i < heights.length; i++) {
        expect(Math.abs(terrestrial[i]!.ev100 - baseEv), `${label} terrestrial at ${heights[i]}m`).toBeLessThanOrEqual(0.02);
        // Surface-anchored illumination and ground irradiance are also altitude-invariant.
        expect(luminance(terrestrial[i]!.illumination.groundIlluminance))
          .toBeCloseTo(luminance(terrestrial[0]!.illumination.groundIlluminance), 6);
        expect(luminance(terrestrial[i]!.illumination.surfaceSunIlluminance))
          .toBeCloseTo(luminance(terrestrial[0]!.illumination.surfaceSunIlluminance), 6);
        expect(luminance(terrestrial[i]!.illumination.surfaceSkyIlluminance))
          .toBeCloseTo(luminance(terrestrial[0]!.illumination.surfaceSkyIlluminance), 6);
      }
      // Physical observer light still brightens with altitude so aircraft & sky stay physically altitude-specific.
      expect(luminance(terrestrial[3]!.illumination.sunIlluminance))
        .toBeGreaterThan(luminance(terrestrial[0]!.illumination.sunIlluminance));
    }
  });

  it("fast lookup-based terrestrial meter agrees with direct skyIrradiance(0, mu) within 0.1 EV across daylight and civil twilight", () => {
    const elevationsDeg = [60, 25, 10, 5, 2, 0.5, 0, -2, -4, -6];
    // Bisect UTC on equinox at 0°N 0°E for each geometric Sun elevation.
    const utcFor = (targetDeg: number): number => {
      let lo = Date.UTC(2026, 2, 20, 0, 0);
      let hi = Date.UTC(2026, 2, 20, 12, 0);
      for (let i = 0; i < 48; i++) {
        const mid = (lo + hi) / 2;
        const obs = observerAtGeodetic(0, 0, 0);
        const state = computeSkyIllumination(atmosphere, solarEphemeris(mid), obs, { nightLuminance: NIGHT_LUMINANCE });
        if (state.geometricElevationDeg < targetDeg) lo = mid;
        else hi = mid;
      }
      return (lo + hi) / 2;
    };
    const directSky: Rgb = [0, 0, 0];
    const directSun: Rgb = [0, 0, 0];
    for (const deg of elevationsDeg) {
      const state = computeSkyIllumination(atmosphere, solarEphemeris(utcFor(deg)), observerAtGeodetic(0, 0, 1250), {
        nightLuminance: NIGHT_LUMINANCE,
      });
      const mu = Math.sin(state.surfaceSunElevationDeg * DEG_TO_RAD);
      atmosphere.sunTransmittance(0, mu, directSun);
      atmosphere.skyIrradiance(0, mu, directSky);
      const directLux = (luminance(directSun) + luminance(directSky)) * state.solarIlluminanceLux + Math.PI * NIGHT_LUMINANCE;
      const evFast = ev100ForIlluminance(state.terrestrialMeteredLux);
      const evDirect = ev100ForIlluminance(directLux);
      expect(Math.abs(evFast - evDirect), `Sun ${deg}°`).toBeLessThanOrEqual(0.1);
    }
  });

  it("handles high-elevation mountain airports cleanly with zero altitude drift above terrain", () => {
    const airports = [
      { name: "Denver (KDEN)", lat: 39.8561, lon: -104.6737, elevM: 1655 },
      { name: "Leadville (KLXV)", lat: 39.2203, lon: -106.3166, elevM: 3026 },
      { name: "La Paz (SLLP)", lat: -16.5133, lon: -68.1923, elevM: 4061 },
    ];
    for (const ap of airports) {
      const onField = appliedEv100(ap.lat, ap.lon, ap.elevM, AFTERNOON_UTC_MS, "terrestrial");
      const climb1000 = appliedEv100(ap.lat, ap.lon, ap.elevM + 1000, AFTERNOON_UTC_MS, "terrestrial");
      const climb5000 = appliedEv100(ap.lat, ap.lon, ap.elevM + 5000, AFTERNOON_UTC_MS, "terrestrial");
      expect(Math.abs(climb1000.ev100 - onField.ev100), `${ap.name} +1000m`).toBeLessThan(1e-6);
      expect(Math.abs(climb5000.ev100 - onField.ev100), `${ap.name} +5000m`).toBeLessThan(1e-6);
      // Compare 0 m ellipsoid reference against terrain-height incident meter at the airport.
      const terrainHeightViewpoint = appliedEv100(ap.lat, ap.lon, ap.elevM, AFTERNOON_UTC_MS, "viewpoint");
      expect(Number.isFinite(onField.ev100 - terrainHeightViewpoint.ev100)).toBe(true);
    }
  });

  it("preserves the calibrated 20-100 km orbital transition, equal-endpoint step, and 400 km orbit view", () => {
    const utcMs = LOW_SUN_UTC_MS;
    const h19 = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 19_000, utcMs, "terrestrial");
    const h20 = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 20_000, utcMs, "terrestrial");
    const h60 = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 60_000, utcMs, "terrestrial");
    const h100 = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 100_000, utcMs, "terrestrial");
    const h400 = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 400_000, utcMs, "terrestrial");

    expect(h19.share).toBe(0);
    expect(h20.share).toBe(0);
    expect(h60.share).toBeCloseTo(0.5, 9);
    expect(h100.share).toBe(1);
    expect(h400.share).toBe(1);
    // Below 20 km stays constant; 60 km lies strictly halfway in stops between 20 km and 100 km.
    expect(h20.ev100).toBeCloseTo(h19.ev100, 9);
    expect(h60.meteredEv100).toBeCloseTo((h20.meteredEv100 + h100.meteredEv100) / 2, 6);
    // Above 100 km, terrestrial and viewpoint policies match the exact orbital subject meter.
    const orbitViewpoint = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 400_000, utcMs, "viewpoint");
    expect(h400.ev100).toBeCloseTo(orbitViewpoint.ev100, 9);
    // Equal-endpoint range makes a clean step.
    const beforeStep = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 49_999, utcMs, "terrestrial", { min: 50, max: 50 });
    const atStep = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 50_000, utcMs, "terrestrial", { min: 50, max: 50 });
    expect(beforeStep.share).toBe(0);
    expect(atStep.share).toBe(1);
    expect(atStep.ev100).toBeCloseTo(h100.ev100, 9);
  });

  it("handles night, moonlight, high latitude, antimeridian, independent star EV, and worker/sync parity", () => {
    // Moonless and moonlit night stay clamped/stable across altitude.
    for (const utcMs of [MOONLESS_NIGHT_UTC_MS, FULL_MOON_NIGHT_UTC_MS]) {
      const a = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 250, utcMs, "terrestrial");
      const b = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 12_000, utcMs, "terrestrial");
      expect(Math.abs(b.ev100 - a.ev100)).toBeLessThan(1e-6);
    }
    // High latitude (80°N) and antimeridian (±180°) remain finite and altitude-invariant.
    for (const [lat, lon] of [[80, 15], [0, 180], [0, -180]] as const) {
      const low = appliedEv100(lat, lon, 250, AFTERNOON_UTC_MS, "terrestrial");
      const high = appliedEv100(lat, lon, 12_000, AFTERNOON_UTC_MS, "terrestrial");
      expect(Number.isFinite(low.ev100)).toBe(true);
      expect(Math.abs(high.ev100 - low.ev100)).toBeLessThan(1e-6);
    }
    // Altitude-independent star exposure curve works identically under terrestrial metering, masked only by bright sky luminance.
    const groundEv = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 0, AFTERNOON_UTC_MS, "terrestrial").ev100;
    const cruiseEv = appliedEv100(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 40_000, AFTERNOON_UTC_MS, "terrestrial").ev100;
    expect(starEv100(groundEv, 5000, "optimized")).toBeCloseTo(groundEv, 9);
    expect(starEv100(cruiseEv, 2e-4, "optimized")).toBeLessThan(cruiseEv);

    // Worker evaluation state matches sync evaluation bit-for-bit, including terrestrial star color scaling.
    const worker = createSkyEvaluationState({ now: () => 0 });
    try {
      const ephemeris = solarEphemeris(LOW_SUN_UTC_MS);
      const lunar = lunarEphemeris(LOW_SUN_UTC_MS, ephemeris);
      const observer = observerAtGeodetic(MINNEAPOLIS.latDeg, MINNEAPOLIS.lonDeg, 1250);
      const presentation: StarColorPresentation = {
        mode: "metered",
        ev100: 10,
        adaptation: 0.75,
        meterRange: { min: 1, max: 16 },
        groundMeterAltitude: { min: 20, max: 100 },
        meterPolicy: "terrestrial",
        sizePx: 3,
        pixelAngle: 0.001,
        imageMean: 0.5,
      };
      const syncIllum = computeSkyIllumination(atmosphere, ephemeris, observer, { nightLuminance: NIGHT_LUMINANCE, lunar });
      const { result } = worker.evaluate({
        parameters: { aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 },
        ephemeris,
        lunar,
        observer,
        nightLuminance: NIGHT_LUMINANCE,
        dome: null,
        stars: {
          generation: 1,
          catalogue: {
            directions: new Float32Array([0, 0, 1]),
            vmag: new Float32Array([0]),
            colourIndex: new Float32Array([0]),
            solarIlluminanceAt1AuLux: PHOTOMETRY.solarIlluminanceLux,
          },
          toEcef: celestialToEcefMatrix(LOW_SUN_UTC_MS),
          presentation,
        },
      });
      expect(result.illumination.terrestrialMeteredLux).toBeCloseTo(syncIllum.terrestrialMeteredLux, 9);
      expect(result.illumination.surfaceSunDirection).toEqual(syncIllum.surfaceSunDirection);
      expect(result.stars?.colors?.toValue).toBeCloseTo(starColorToValue(syncIllum, presentation), 12);
      // Confirm terrestrial policy actually changed star toValue vs viewpoint policy at 1250 m low Sun.
      expect(result.stars?.colors?.toValue).not.toBeCloseTo(
        starColorToValue(syncIllum, { ...presentation, meterPolicy: "viewpoint" }),
        2,
      );
    } finally {
      worker.dispose();
    }
  });
});
