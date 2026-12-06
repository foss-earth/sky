import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DEG_TO_RAD } from "./units.js";
import { ATMOSPHERE, createAtmosphere, type Rgb } from "./atmosphere.js";
import { lunarEphemeris } from "./lunarPosition.js";
import { solarEphemeris, solarPosition, spaRefractionDeg } from "./solarPosition.js";
import {
  adaptEv100, adaptMeteredSkyEv100, computeSkyIllumination, createSkyDomeGeometry, drawnRefractionDeg, ev100ForIlluminance, ev100ForWhiteLuminance,
  fillSkyDome, groundLightAt, groundLightSine, groundLightTable, heightShare, horizonDipDeg, luminance, meterEv100, observerFromGeodetic, PHOTOMETRY,
  DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE, DEFAULT_STAR_EXPOSURE_CURVE, ev100ForSkyLuminance, nightLightsEv100, nightLightsExposureCurveEv100, standardAtmosphere, starEv100, starExposureCurveEv100, whiteLuminanceForEv100, type SkyObserver,
} from "./skyState.js";

const atmosphere = createAtmosphere({ aerosolOpticalDepth: 0.1, groundAlbedo: 0.2 });
const NIGHT = { nightLuminance: 2e-4 };

function observerAtGeodetic(latDeg: number, lonDeg: number, altitudeMeters: number): SkyObserver {
  // Host coordinate fixtures: equatorial points and the NREL worked example.
  const ecef: [number, number, number] = latDeg === 0
    ? [(6378137 + altitudeMeters) * Math.cos(lonDeg * DEG_TO_RAD), (6378137 + altitudeMeters) * Math.sin(lonDeg * DEG_TO_RAD), 0]
    : [-1286219.235018511, -4741071.253183921, 4057210.5694720456];
  return observerFromGeodetic(ecef, { latRad: latDeg * DEG_TO_RAD, lonRad: lonDeg * DEG_TO_RAD, altMeters: altitudeMeters });
}

/** An instant at which the Sun stands at a geometric elevation over 0°N 0°E, found by bisection on a morning. */
function instantForElevation(elevationDeg: number): number {
  let low = Date.UTC(2026, 2, 20, 0, 0);
  let high = Date.UTC(2026, 2, 20, 12, 0);
  for (let i = 0; i < 50; i++) {
    const middle = (low + high) / 2;
    if (solarPosition({ utcMs: middle, latDeg: 0, lonDeg: 0 }).elevationDeg < elevationDeg) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

function illuminationAt(elevationDeg: number, altitudeMeters = 0) {
  const utcMs = instantForElevation(elevationDeg);
  return computeSkyIllumination(atmosphere, solarEphemeris(utcMs), observerAtGeodetic(0, 0, altitudeMeters), NIGHT);
}

describe("exposure", () => {
  it("follows the photographic standards: a sunny day meters near EV 15, and white is 1.2 × 2^EV cd/m²", () => {
    expect(ev100ForIlluminance(100_000)).toBeCloseTo(Math.log2(40_000), 12);
    expect(ev100ForIlluminance(100_000)).toBeGreaterThan(15);
    expect(whiteLuminanceForEv100(15)).toBeCloseTo(39_321.6, 6);
    expect(ev100ForWhiteLuminance(whiteLuminanceForEv100(-3.25))).toBeCloseTo(-3.25, 12);
    // The reference emitters used before exposure was calibrated: white at 1,000 cd/m².
    expect(ev100ForWhiteLuminance(1000)).toBeCloseTo(9.7027, 4);
  });

  it("follows the light down from a high Sun's by the adaptation's share of each stop", () => {
    // A camera follows all of it; eyes, part; none holds the high Sun's exposure.
    expect(adaptEv100(8, 16, 1)).toBe(8);
    expect(adaptEv100(8, 16, 0.75)).toBe(10);
    expect(adaptEv100(8, 16, 0)).toBe(16);
    // Light two stops under exposure's own: a surface shows a quarter as bright at 0.75 as at 1.
    expect(2 ** (adaptEv100(8, 16, 1) - adaptEv100(8, 16, 0.75))).toBe(0.25);
    // Brighter than a high Sun's, as above snow or cloud, is followed whole; a share out of range is held to it.
    expect(adaptEv100(17, 16, 0.5)).toBe(17);
    expect(adaptEv100(8, 16, 3)).toBe(8);
    expect(adaptEv100(8, 16, -1)).toBe(16);
  });

  it("maps star exposure through an altitude-independent two-point curve masked by sky luminance", () => {
    const darkSky = 2e-4;
    // Default curve: (4, 0) -> (16, 4), continuing 1:1 outside the span.
    expect(starExposureCurveEv100(4, DEFAULT_STAR_EXPOSURE_CURVE)).toBe(0);
    expect(starExposureCurveEv100(16, DEFAULT_STAR_EXPOSURE_CURVE)).toBe(4);
    expect(starExposureCurveEv100(10, DEFAULT_STAR_EXPOSURE_CURVE)).toBeCloseTo(2, 9);
    expect(starExposureCurveEv100(1, DEFAULT_STAR_EXPOSURE_CURVE)).toBe(-3);
    expect(starExposureCurveEv100(18, DEFAULT_STAR_EXPOSURE_CURVE)).toBe(6);
    // Placing both points on starEv = sceneEv reproduces the exact 1:1 physically faithful line everywhere.
    const identity = { sceneEv: { min: 4, max: 12 }, starEv: { min: 4, max: 12 } };
    for (const ev of [-2, 1, 4, 8, 12, 16]) expect(starExposureCurveEv100(ev, identity)).toBeCloseTo(ev, 9);
    // Against a dark sky (space or night), optimized mode follows the curve and brightens as scene EV drops.
    const day = starEv100(15, darkSky, "optimized");
    const twilight = starEv100(8, darkSky, "optimized");
    const night = starEv100(1, darkSky, "optimized");
    expect(day).toBeCloseTo(11 / 3, 9);
    expect(day).toBeGreaterThan(twilight);
    expect(twilight).toBeGreaterThan(night);
    expect(night).toBe(-3);
    // A bright daytime blue sky naturally masks boosted stars without any altitude parameter.
    expect(ev100ForSkyLuminance(5000)).toBeGreaterThan(15);
    expect(starEv100(15, 5000, "optimized")).toBe(15);
    expect(starEv100(15, 200, "optimized")).toBeCloseTo(ev100ForSkyLuminance(200), 9);
    // Physically faithful mode always keeps the scene's exposure regardless of sky darkness or curve.
    expect(starEv100(15, darkSky, "physical")).toBe(15);
    expect(starEv100(1, darkSky, "physical")).toBe(1);
    // Custom curves can boost night stars or dim stars below physical.
    expect(starEv100(1, darkSky, "optimized", { sceneEv: { min: 1, max: 16 }, starEv: { min: -1, max: 2 } })).toBe(-1);
    expect(starEv100(1, darkSky, "optimized", { sceneEv: { min: 1, max: 16 }, starEv: { min: 3, max: 16 } })).toBe(3);
  });

  it("maps street/night-lights exposure along a two-point curve and falls back to 1:1 in physical mode", () => {
    // Default curve: (1, -2) -> (16, 0), continuing 1:1 outside the span.
    expect(nightLightsExposureCurveEv100(1, DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE)).toBe(-2);
    expect(nightLightsExposureCurveEv100(16, DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE)).toBe(0);
    expect(nightLightsExposureCurveEv100(8.5, DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE)).toBeCloseTo(-1, 9);
    expect(nightLightsExposureCurveEv100(-1, DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE)).toBe(-4);
    expect(nightLightsExposureCurveEv100(18, DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE)).toBe(2);
    // Placing both points on lightEv = sceneEv reproduces exact 1:1 everywhere.
    const identity = { sceneEv: { min: 1, max: 16 }, lightEv: { min: 1, max: 16 } };
    for (const ev of [-2, 1, 8, 16, 18]) expect(nightLightsExposureCurveEv100(ev, identity)).toBeCloseTo(ev, 9);
    // Optimized mode boosts bright-scene night-side city lights while brightening smoothly into night.
    const day = nightLightsEv100(15, "optimized");
    const dusk = nightLightsEv100(8, "optimized");
    const night = nightLightsEv100(1, "optimized");
    expect(day).toBeGreaterThan(dusk);
    expect(dusk).toBeGreaterThan(night);
    expect(night).toBe(-2);
    // Physical mode always matches scene EV 1:1.
    expect(nightLightsEv100(15, "physical")).toBe(15);
    expect(nightLightsEv100(1, "physical")).toBe(1);
  });

  it("moves a change made with height in a straight line between two heights, or steps at one", () => {
    expect(heightShare(10_000, 20_000, 100_000)).toBe(0);
    expect(heightShare(60_000, 20_000, 100_000)).toBe(0.5);
    expect(heightShare(400_000, 20_000, 100_000)).toBe(1);
    expect(heightShare(-50, 0, 80_000)).toBe(0);
    expect(heightShare(99_999, 100_000, 100_000)).toBe(0);
    expect(heightShare(100_000, 100_000, 100_000)).toBe(1);
  });

  it("dips the horizon by the viewpoint's height", () => {
    expect(horizonDipDeg(0)).toBe(0);
    expect(horizonDipDeg(-20)).toBe(0);
    // √(2 h / R) radians near the ground: 1.0° from a kilometre up.
    expect(horizonDipDeg(1000)).toBeCloseTo(Math.sqrt(2000 / ATMOSPHERE.planetRadiusMeters) / DEG_TO_RAD, 3);
    expect(horizonDipDeg(400_000)).toBeCloseTo(19.8, 1);
    // From far off the planet is a small disc: the horizon nears straight down.
    expect(horizonDipDeg(20_000_000)).toBeCloseTo(76.0, 1);
  });
});

describe("refraction for drawing", () => {
  it("is the standard atmosphere's at the observer's height", () => {
    expect(standardAtmosphere(0).pressureMbar).toBe(1013.25);
    expect(standardAtmosphere(0).temperatureC).toBeCloseTo(15, 9);
    const tropopause = standardAtmosphere(11_000);
    expect(tropopause.pressureMbar).toBeCloseTo(226.32, 1);
    expect(tropopause.temperatureC).toBeCloseTo(-56.5, 6);
    expect(standardAtmosphere(20_000).pressureMbar).toBeCloseTo(54.7, 0);
    expect(drawnRefractionDeg(10, 0)).toBeCloseTo(spaRefractionDeg(10, 1013.25, 15), 12);
    expect(drawnRefractionDeg(10, 10_000)).toBeLessThan(drawnRefractionDeg(10, 0) * 0.4);
  });

  it("has no step where the report's ends, and is gone by six degrees down", () => {
    const above = drawnRefractionDeg(-0.8333, 0);
    const below = drawnRefractionDeg(-0.8334, 0);
    expect(above).toBeGreaterThan(0.5);
    expect(Math.abs(above - below)).toBeLessThan(1e-3);
    expect(drawnRefractionDeg(-3.4, 0)).toBeGreaterThan(0);
    expect(drawnRefractionDeg(-6, 0)).toBe(0);
    expect(drawnRefractionDeg(-30, 0)).toBe(0);
  });
});

describe("sky illumination", () => {
  it("puts the Sun where the solar position report's example does", () => {
    const utcMs = Date.UTC(2003, 9, 17, 19, 30, 30);
    const state = computeSkyIllumination(atmosphere, solarEphemeris(utcMs, 67), observerAtGeodetic(39.742476, -105.1786, 1830.14), NIGHT);
    // The report's zenith angle is for 820 mbar and 11 °C; the standard atmosphere at that height differs by 0.0003°.
    expect(90 - state.sunElevationDeg).toBeCloseTo(50.11162, 2);
    expect(state.sunAzimuthDeg).toBeCloseTo(194.34024, 3);
    expect(Math.hypot(...state.sunDirection)).toBeCloseTo(1, 12);
    const up = state.observer.up;
    expect(Math.asin(state.sunDirection[0] * up[0] + state.sunDirection[1] * up[1] + state.sunDirection[2] * up[2]) / DEG_TO_RAD).toBeCloseTo(state.sunElevationDeg, 9);
  });

  it("gives a clear day's light: about 100,000 lux from a high Sun and a sixth of that from the sky", () => {
    const noon = illuminationAt(75);
    expect(noon.sunElevationDeg).toBeCloseTo(75, 1);
    const direct = luminance(noon.sunIlluminance);
    const sky = luminance(noon.skyIlluminance);
    expect(direct).toBeGreaterThan(95_000);
    expect(direct).toBeLessThan(115_000);
    expect(sky).toBeGreaterThan(10_000);
    expect(sky).toBeLessThan(22_000);
    expect(noon.meteredLux).toBeCloseTo(direct + sky, 6);
    // The Sun is nearer in March than at its mean distance.
    expect(noon.solarIlluminanceLux).toBeGreaterThan(133_334);
    // Ground of albedo 0.2: L = ρ E / π.
    expect(noon.groundLuminance[1]).toBeCloseTo((0.2 * noon.groundIlluminance[1]) / Math.PI, 9);
    expect(luminance(noon.groundIlluminance)).toBeGreaterThan(100_000);
  });

  it("falls through twilight to the night sky, within a factor of three of the published illuminances", () => {
    // American Meteorological Society, Glossary of Meteorology: level illuminance of about 3.5 to 2 lux at the end of
    // civil twilight (Sun 6° down), 0.008 lux at the end of nautical (12°), and 0.0006 lux at the end of astronomical (18°).
    const level = (elevation: number): number => luminance(illuminationAt(elevation).groundIlluminance);
    const civil = level(-6);
    const nautical = level(-12);
    const astronomical = level(-18);
    expect(civil).toBeGreaterThan(2 / 3);
    expect(civil).toBeLessThan(3.5 * 3);
    expect(nautical).toBeGreaterThan(0.008 / 3);
    expect(nautical).toBeLessThan(0.008 * 3);
    expect(astronomical).toBeGreaterThan(6e-4 / 3);
    expect(astronomical).toBeLessThan(6e-4 * 3);
    let previous = Infinity;
    for (let elevation = 20; elevation >= -20; elevation -= 2) {
      const lux = level(elevation);
      expect(lux, `Sun at ${elevation}°`).toBeLessThan(previous);
      previous = lux;
    }
  });

  it("leaves only the night sky's own light once the Sun is far down", () => {
    const night = illuminationAt(-40);
    expect(luminance(night.sunIlluminance)).toBe(0);
    for (const band of night.skyIlluminance) expect(band).toBeCloseTo(Math.PI * 2e-4, 9);
    expect(night.meteredLux).toBeCloseTo(Math.PI * 2e-4, 9);
    const dark = computeSkyIllumination(atmosphere, solarEphemeris(night.utcMs), night.observer, { nightLuminance: 0 });
    expect(dark.meteredLux).toBe(0);
  });

  it("is brighter in the Sun and darker under the sky at altitude", () => {
    const low = illuminationAt(20);
    const high = illuminationAt(20, 11_000);
    expect(luminance(high.sunIlluminance)).toBeGreaterThan(luminance(low.sunIlluminance));
    expect(luminance(high.skyIlluminance)).toBeLessThan(luminance(low.skyIlluminance));
    // The ground below is lit the same wherever the observer is above it.
    expect(luminance(high.groundIlluminance) / luminance(low.groundIlluminance)).toBeCloseTo(1, 2);
  });

  it("meters the visible globe from high above, including daylight beyond a dark subpoint", () => {
    // 400 km up with the Sun 13° below the horizon of the ground beneath: the horizon dips 20° there, so the
    // viewpoint is in full sunlight while the ground below is in nautical twilight, its lamps long since on.
    const orbit = illuminationAt(-13, 400_000);
    expect(orbit.meteredLux).toBeGreaterThan(100_000);
    expect(luminance(orbit.groundIlluminance)).toBeLessThan(0.1);
    const viewpoint = meterEv100(orbit, 0), ground = meterEv100(orbit, 1), half = meterEv100(orbit, 0.5);
    expect(viewpoint).toEqual({ meteredEv100: ev100ForIlluminance(orbit.meteredLux), zenithEv100: ev100ForIlluminance(orbit.zenithMeteredLux) });
    expect(orbit.visibleGroundMeteredLux).toBeGreaterThan(100 * luminance(orbit.groundIlluminance));
    expect(ground).toEqual({
      meteredEv100: ev100ForIlluminance(orbit.visibleGroundMeteredLux!),
      zenithEv100: ev100ForIlluminance(orbit.zenithVisibleGroundMeteredLux!),
    });
    expect(half.meteredEv100).toBeCloseTo((viewpoint.meteredEv100 + ground.meteredEv100) / 2, 12);
    expect(half.zenithEv100).toBeCloseTo((viewpoint.zenithEv100 + ground.zenithEv100) / 2, 12);
    expect(viewpoint.meteredEv100 - ground.meteredEv100).toBeGreaterThan(5);
    expect(adaptEv100(viewpoint.meteredEv100, viewpoint.zenithEv100, 0.75)).toBeGreaterThan(15);
    expect(adaptEv100(ground.meteredEv100, ground.zenithEv100, 0.75)).toBeGreaterThan(1);
    // A globe with no daylight in view still exposes for night.
    const night = meterEv100(illuminationAt(-45, 400_000), 1);
    expect(adaptEv100(night.meteredEv100, night.zenithEv100, 0.75)).toBeLessThan(1);
    expect(orbit.zenithGroundLux).toBeGreaterThan(100_000);
    // A share out of range is held to it.
    expect(meterEv100(orbit, -1)).toEqual(viewpoint);
    expect(meterEv100(orbit, 2)).toEqual(ground);
  });

  it("limits exposure change around an orbital terminator without changing the physical ground light", () => {
    const altitude = 8_000_000;
    const dusk = illuminationAt(-4, altitude);
    const dawn = illuminationAt(4, altitude);
    const pointStops = Math.log2(luminance(dawn.groundIlluminance) / luminance(dusk.groundIlluminance));
    const diskStops = meterEv100(dawn, 1).meteredEv100 - meterEv100(dusk, 1).meteredEv100;
    expect(pointStops).toBeGreaterThan(4);
    expect(diskStops).toBeGreaterThan(0);
    expect(diskStops).toBeLessThan(1);
  });

  it("preserves orbital limb detail when most of the visible disk has darkened", () => {
    // Full Earth at the nightward end of the fixed-UTC reproduction.
    const utcMs = Date.UTC(2026, 3, 20, 22, 31, 52);
    const observer = observerFromGeodetic([16_890_780, -5_529_898, 16_456_452], {
      latRad: 42.84786 * DEG_TO_RAD, lonRad: -18.16918 * DEG_TO_RAD, altMeters: 17_853_580,
    });
    const orbit = computeSkyIllumination(atmosphere, solarEphemeris(utcMs), observer, NIGHT);
    const meter = meterEv100(orbit, 1);
    const unprotected = adaptEv100(meter.meteredEv100, meter.zenithEv100, 0.75);
    const applied = adaptMeteredSkyEv100(orbit, meter, 0.75, 1);
    const dome = createSkyDomeGeometry({ zenithSamples: 32, azimuthSamples: 32, integrationSteps: 16 });
    fillSkyDome(dome, atmosphere, orbit);
    // Ground-backed and atmospheric dome colors share the exposure. Exclude
    // the separately drawn Sun and Moon, which can saturate intentionally.
    const peak = Math.max(...dome.luminances.subarray(0, dome.rows * dome.columns * 3));
    expect(unprotected).toBeCloseTo(12.03, 1);
    expect(applied).toBeCloseTo(13.86, 1);
    expect(peak / whiteLuminanceForEv100(unprotected)).toBeGreaterThan(1);
    expect(peak / whiteLuminanceForEv100(applied)).toBeLessThan(0.9);

    for (const [elevation, altitude] of [[2, 10_000], [2, ATMOSPHERE.thicknessMeters], [-60, 400_000]]) {
      const state = illuminationAt(elevation, altitude);
      const reading = meterEv100(state, 1);
      expect(adaptMeteredSkyEv100(state, reading, 0.75, 1)).toBe(adaptEv100(reading.meteredEv100, reading.zenithEv100, 0.75));
    }
  });

  it("widens the meter continuously above the atmosphere and leaves low readings untouched", () => {
    const boundary = ATMOSPHERE.thicknessMeters;
    expect(illuminationAt(2, boundary).visibleGroundMeteredLux).toBeUndefined();
    for (const height of [boundary, 2 * boundary]) {
      const before = meterEv100(illuminationAt(2, height - 1), 1);
      const after = meterEv100(illuminationAt(2, height + 1), 1);
      expect(Math.abs(after.meteredEv100 - before.meteredEv100)).toBeLessThan(0.001);
      expect(Math.abs(after.zenithEv100 - before.zenithEv100)).toBeLessThan(0.001);
    }
  });

  it("does not depend on which way the Earth's axes point: the same Sun over any meridian", () => {
    const utcMs = instantForElevation(30);
    const shifted = utcMs - (90 / 360) * 86_164_090.5;
    const here = computeSkyIllumination(atmosphere, solarEphemeris(utcMs), observerAtGeodetic(0, 0, 500), NIGHT);
    const there = computeSkyIllumination(atmosphere, solarEphemeris(shifted), observerAtGeodetic(0, 90, 500), NIGHT);
    // A quarter turn of the Earth earlier, a quarter of the way round: the Sun's own motion in six hours is all that differs.
    expect(there.sunElevationDeg).toBeCloseTo(here.sunElevationDeg, 0);
    expect(luminance(there.sunIlluminance) / luminance(here.sunIlluminance)).toBeCloseTo(1, 1);
  });
});

describe("light on level ground", () => {
  it("finds the Sun's height at which the table puts a daylight on level ground, as a photocell's level", () => {
    const table = groundLightTable(atmosphere);
    const solar = PHOTOMETRY.solarIlluminanceLux;
    const lux = (mu: number): number => luminance(groundLightAt(table, mu)) * solar;
    for (const level of [1, 16, 35, 100, 1000, 50_000]) {
      const mu = groundLightSine(table, solar, level);
      expect(lux(mu) / level, `${level} lx`).toBeCloseTo(1, 9);
      // Less just below it and more just above: the light grows with the Sun's height.
      expect(lux(mu - 1e-6)).toBeLessThan(level);
      expect(lux(mu + 1e-6)).toBeGreaterThan(level);
    }
    // A North American photocell's 16 lx is twilight with the Sun 5° down in this clear air, 35 lx about 4.3°.
    expect(Math.asin(groundLightSine(table, solar, 16)) / DEG_TO_RAD).toBeCloseTo(-5, 0);
    expect(Math.asin(groundLightSine(table, solar, 35)) / DEG_TO_RAD).toBeCloseTo(-4.3, 0);
    // More than the Sun overhead gives is never reached; none, only below the table's fade.
    expect(groundLightSine(table, solar, 1e9)).toBe(1);
    expect(groundLightSine(table, solar, 0)).toBeCloseTo(Math.sin(-20 * DEG_TO_RAD), 12);
  });
});

describe("sky dome", () => {
  const layout = { zenithSamples: 24, azimuthSamples: 16, integrationSteps: 16 };

  it("has one grid of triangles, the Sun's disc and the Moon's, sized by its layout", () => {
    const dome = createSkyDomeGeometry(layout);
    expect(dome.columns).toBe(32);
    expect(dome.rows).toBe(24 + 1 + 9);
    // The Moon's disc: a centre and six rings of 24, a fan and five bands of triangles.
    const sunStart = dome.rows * dome.columns;
    const sunIndicesStart = (dome.rows - 1) * dome.columns * 6;
    expect(dome.moonDiscStart).toBe(sunStart + 20);
    expect(dome.vertexCount).toBe(sunStart + 20 + 1 + 6 * 24);
    expect(dome.indices.length).toBe(sunIndicesStart + 18 * 3 + 24 * (1 + 2 * 5) * 3);
    const sunTriangles = Array.from({ length: 18 }, (_, i) => [sunStart, sunStart + i + 1, sunStart + i + 2]).flat();
    expect([...dome.indices.subarray(sunIndicesStart, sunIndicesStart + sunTriangles.length)]).toEqual(sunTriangles);
    expect(Math.max(...dome.indices)).toBe(dome.vertexCount - 1);
    expect(createSkyDomeGeometry({ zenithSamples: 1, azimuthSamples: 1, integrationSteps: 0 }).layout).toEqual({ zenithSamples: 4, azimuthSamples: 4, integrationSteps: 2 });
  });

  it("samples the model's sky in every direction, mirrored about the Sun", () => {
    const dome = createSkyDomeGeometry(layout);
    const state = illuminationAt(35);
    fillSkyDome(dome, atmosphere, state);
    expect(dome.evaluations).toBe(dome.rows * (dome.columns / 2 + 1) + 1);
    const out: Rgb = [0, 0, 0];
    const muSun = Math.sin(state.sunElevationDeg * DEG_TO_RAD);
    for (let vertex = 0; vertex < dome.vertexCount; vertex++) {
      const [x, y, z] = dome.directions.subarray(vertex * 3, vertex * 3 + 3);
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 5);
      for (let c = 0; c < 3; c++) expect(Number.isFinite(dome.luminances[vertex * 3 + c])).toBe(true);
    }
    // The first row is the zenith: the model's own value there, plus the night sky.
    atmosphere.radiance(0, 1, muSun, muSun, 16, out);
    expect(dome.directions[1]).toBeCloseTo(1, 6);
    expect(dome.luminances[1]).toBeCloseTo(out[1] * state.solarIlluminanceLux + 2e-4, 0);
    // Left of the Sun looks like right of it.
    const row = 12;
    for (let column = 1; column < dome.columns / 2; column++) {
      const a = (row * dome.columns + column) * 3;
      const b = (row * dome.columns + dome.columns - column) * 3;
      expect(dome.luminances[b]).toBe(dome.luminances[a]);
      expect(dome.directions[b + 2]).toBe(-dome.directions[a + 2]);
      expect(dome.directions[b]).toBe(dome.directions[a]);
    }
    // One row lies on the horizon, where the rows are closest together.
    const elevations = Array.from({ length: dome.rows }, (_, index) => Math.asin(dome.directions[index * dome.columns * 3 + 1]) / DEG_TO_RAD);
    expect(elevations.some(elevation => Math.abs(elevation) < 1e-3)).toBe(true);
    const nearHorizon = elevations.filter(elevation => elevation > 0 && elevation < 5).length;
    const nearZenith = elevations.filter(elevation => elevation > 85).length;
    expect(nearHorizon).toBeGreaterThan(nearZenith);
  });

  it("draws the Sun as a disc of its own size and luminance, where the Sun is", () => {
    const dome = createSkyDomeGeometry(layout);
    const state = illuminationAt(35);
    fillSkyDome(dome, atmosphere, state);
    const start = dome.rows * dome.columns * 3;
    const elevation = state.sunElevationDeg * DEG_TO_RAD;
    const direction = [Math.cos(elevation), Math.sin(elevation), 0];
    const disc: Rgb = [dome.luminances[start], dome.luminances[start + 1], dome.luminances[start + 2]];
    for (let rim = 0; rim < 20; rim++) {
      const at = start + rim * 3;
      const edge = dome.directions.subarray(at, at + 3);
      const cosine = direction[0] * edge[0] + direction[1] * edge[1] + direction[2] * edge[2];
      expect(Math.acos(Math.min(1, cosine))).toBeCloseTo(ATMOSPHERE.sunAngularRadius, 4);
      expect([...dome.luminances.subarray(at, at + 3)]).toEqual(disc);
    }
    // About 1.5 billion cd/m² through a clear sky: its illuminance over the solid angle it fills.
    const solidAngle = Math.PI * ATMOSPHERE.sunAngularRadius ** 2;
    expect(luminance(disc)).toBeGreaterThan(luminance(state.sunIlluminance) / solidAngle);
    expect(luminance(disc)).toBeGreaterThan(1e9);
    expect(luminance(disc)).toBeLessThan(2e9);
  });

  it("puts its closest rows on the horizon the observer sees from a height, and shows black above the air", () => {
    const dome = createSkyDomeGeometry(layout);
    const state = illuminationAt(35, 400_000);
    fillSkyDome(dome, atmosphere, state);
    const dip = Math.acos(ATMOSPHERE.planetRadiusMeters / (ATMOSPHERE.planetRadiusMeters + 400_000)) / DEG_TO_RAD;
    const elevations = Array.from({ length: dome.rows }, (_, index) => Math.asin(dome.directions[index * dome.columns * 3 + 1]) / DEG_TO_RAD);
    expect(elevations.some(elevation => Math.abs(elevation + dip) < 1e-3)).toBe(true);
    // Overhead there is no air: only the night sky's luminance.
    expect(dome.luminances[1]).toBeCloseTo(2e-4, 9);
  });
});

describe("sky dome, a row at a time", () => {
  // Minneapolis at 600 m: by day, at dusk with the Moon up, and at night under a full Moon.
  const latDeg = 44.977753, lonDeg = -93.265011, altitude = 600;
  const s = Math.sin(latDeg * DEG_TO_RAD), n = 6378137 / Math.sqrt(1 - 0.00669437999014 * s * s);
  const observer = observerFromGeodetic([
    (n + altitude) * Math.cos(latDeg * DEG_TO_RAD) * Math.cos(lonDeg * DEG_TO_RAD),
    (n + altitude) * Math.cos(latDeg * DEG_TO_RAD) * Math.sin(lonDeg * DEG_TO_RAD),
    (n * (1 - 0.00669437999014) + altitude) * s,
  ], { latRad: latDeg * DEG_TO_RAD, lonRad: lonDeg * DEG_TO_RAD, altMeters: altitude });
  const illuminationOn = (iso: string, through = atmosphere) => {
    const utcMs = Date.parse(iso), sun = solarEphemeris(utcMs);
    return computeSkyIllumination(through, sun, observer, { nightLuminance: 2e-4, lunar: lunarEphemeris(utcMs, sun) });
  };
  const digest = (dome: ReturnType<typeof createSkyDomeGeometry>, state: ReturnType<typeof illuminationOn>) => {
    // Restore the removed Sun centre for comparison with the archived byte layout.
    const disc = dome.rows * dome.columns * 3;
    const archivedBytes = (values: Float32Array, centre: ArrayLike<number>): Uint8Array => {
      const archived = new Float32Array(values.length + 3);
      archived.set(values.subarray(0, disc));
      archived.set(centre, disc);
      archived.set(values.subarray(disc), disc + 3);
      return new Uint8Array(archived.buffer);
    };
    const up = Math.sin(state.sunElevationDeg * DEG_TO_RAD);
    return createHash("sha256")
      .update(archivedBytes(dome.directions, [Math.sqrt(Math.max(0, 1 - up * up)), up, 0]))
      .update(archivedBytes(dome.luminances, dome.luminances.subarray(disc, disc + 3)))
      .update(new Uint8Array(new Float64Array([...state.skyIlluminance, ...state.sunIlluminance, ...(state.moon?.skyIlluminance ?? [])]).buffer))
      .digest("hex");
  };
  // What the code gave when it marched every vertex's ray on its own.
  const PINNED: [string, string, number, number][] = [
    ["2026-10-25T18:00:00Z", "af25badecc5a6e01d35d588fc26cf5ecbddabc6222e3d9cedbbf149396e816ed", 580, 0],
    ["2026-10-26T00:00:00Z", "1d38f0d99e60ceaf6c7db0810dcd69062feab4cb7eebca95e378276229cedc3e", 1669, 1088],
    ["2026-10-26T06:00:00Z", "e55f9163b39852294334d93bce7362b90dc874de28d905d9b4c169f18f34f5d9", 1669, 1088],
  ];

  it("gives the bits that sampling each vertex on its own gave", () => {
    const dome = createSkyDomeGeometry({ zenithSamples: 24, azimuthSamples: 16, integrationSteps: 16 });
    for (const [iso, expected, evaluations, moonEvaluations] of PINNED) {
      const state = illuminationOn(iso);
      fillSkyDome(dome, atmosphere, state);
      expect([digest(dome, state), dome.evaluations, dome.moonEvaluations], iso).toEqual([expected, evaluations, moonEvaluations]);
    }
  });

  it("gives the same from an atmosphere it has no fan for, sampled ray by ray", () => {
    const copy = { ...atmosphere };
    const dome = createSkyDomeGeometry({ zenithSamples: 24, azimuthSamples: 16, integrationSteps: 16 });
    for (const [iso, expected] of PINNED) {
      const state = illuminationOn(iso, copy);
      fillSkyDome(dome, copy, state);
      expect(digest(dome, state), iso).toBe(expected);
    }
  });

  it("marches only the Sun's and the Moon's discs ray by ray from an atmosphere createAtmosphere made", () => {
    const dome = createSkyDomeGeometry({ zenithSamples: 24, azimuthSamples: 16, integrationSteps: 16 });
    const state = illuminationOn(PINNED[2][0]);
    const rays = vi.spyOn(atmosphere, "radiance");
    try {
      fillSkyDome(dome, atmosphere, state);
      // The Sun's disc, and the sky behind the Moon's lit by the Sun and by the Moon.
      expect(rays).toHaveBeenCalledTimes(3);
    } finally {
      rays.mockRestore();
    }
  });
});
