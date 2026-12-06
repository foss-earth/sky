import { DEG_TO_RAD, RAD_TO_DEG } from "./units.js";
import { ATMOSPHERE, radianceFanOf, radianceFanRowsOf, type Atmosphere, type Rgb } from "./atmosphere.js";
import { MOONLIGHT_TINT, moonIlluminanceLux, moonViewFrom, type LunarEphemeris, type MoonView } from "./lunarPosition.js";
import type { NightLightsExposureMode, StarExposureMode } from "./settings.js";
import { refractionFormulaDeg, SPA_REFRACTION_CUTOFF_DEG, sunDirectionFrom, type SolarEphemeris } from "./solarPosition.js";

/**
 * The light of the Sun and the sky at one place and instant, in photometric
 * units: illuminance in lux, luminance in cd/m². This is where the atmosphere
 * model's ratios get their scale, and where display exposure is defined.
 * docs/proposals/sky.md states each unit and how it reaches the renderer.
 */

export const PHOTOMETRY = {
  /**
   * The Sun's illuminance above the atmosphere at 1 AU, lux: the reference
   * luminous solar constant of Darula, Kittler and Gueymard (Solar Energy 79,
   * 2005). Published values run from 127,500 (IES) to 133,800 (CIE 85): ±2.5%.
   */
  solarIlluminanceLux: 133_334,
  /** Luminance of linear red, green and blue with sRGB's primaries (ITU-R BT.709). */
  luminanceWeights: [0.2126, 0.7152, 0.0722],
  /**
   * Saturation-based exposure at ISO 100 (ISO 12232): a luminance of
   * `saturation * 2^EV` cd/m² is the display's white.
   */
  saturation: 1.2,
  /** An incident-light meter's calibration at ISO 100 (ISO 2720, C = 250): EV = log2(lux * this). */
  incidentMeter: 0.4,
} as const;

/** The standard atmosphere's sea-level state and lapse (ISO 2533), for refraction at the observer's height. */
const STANDARD_ATMOSPHERE = {
  seaLevelPressureMbar: 1013.25,
  seaLevelTemperatureK: 288.15,
  lapseKPerMeter: 0.0065,
  tropopauseMeters: 11_000,
  tropopausePressureMbar: 226.32,
  tropopauseTemperatureK: 216.65,
  /** The scale height of the isothermal layer above the tropopause, m. */
  stratosphereScaleMeters: 6341.62,
  pressureExponent: 5.25588,
  zeroCelsiusK: 273.15,
} as const;

/**
 * Below the horizon the report's refraction stops at once, which would make
 * the Sun jump by more than its own width. Drawing needs it continuous: from
 * its last value, where the disc's top meets the horizon, it fades to nothing
 * by this elevation. A device for continuity, not a model of refraction.
 */
const REFRACTION_FADE_TO_DEG = -6;

export function luminance(rgb: Readonly<Rgb>): number {
  const w = PHOTOMETRY.luminanceWeights;
  return w[0] * rgb[0] + w[1] * rgb[1] + w[2] * rgb[2];
}

/** The luminance, in cd/m², that an exposure at ISO 100 shows as the display's white. */
export function whiteLuminanceForEv100(ev100: number): number {
  return PHOTOMETRY.saturation * 2 ** ev100;
}

/** The exposure at ISO 100 that shows this luminance, in cd/m², as the display's white. */
export function ev100ForWhiteLuminance(whiteLuminance: number): number {
  return Math.log2(whiteLuminance / PHOTOMETRY.saturation);
}

/** What an incident-light meter reads for an illuminance in lux, as an exposure at ISO 100. */
export function ev100ForIlluminance(lux: number): number {
  return Math.log2(Math.max(lux, 1e-12) * PHOTOMETRY.incidentMeter);
}

/**
 * The exposure for a metered reading when exposure follows the light down
 * from a high Sun's only part of the way: `adaptation` stops of exposure for
 * each stop of light. One follows the meter all of the way, as a camera does,
 * and dusk shows as bright as noon; less leaves dusk and night darker than
 * day, as eyes see them. A reading above the high Sun's is followed whole.
 */
export function adaptEv100(meteredEv100: number, zenithEv100: number, adaptation: number): number {
  const share = Math.min(1, Math.max(0, adaptation));
  return meteredEv100 >= zenithEv100 ? meteredEv100 : zenithEv100 - share * (zenithEv100 - meteredEv100);
}

/** Two-point curve mapping scene exposure (EV100) to star exposure (EV100). */
export interface StarExposureCurve {
  /** Scene EV of the dark-end and bright-end control points (`min <= max`). */
  sceneEv: { min: number; max: number };
  /** Star EV at the dark-end and bright-end control points (`min <= max`). Lower EV makes stars brighter. */
  starEv: { min: number; max: number };
}

/** Default optimized two-point star curve: EV 0 at dark twilight/night (scene EV 4), lifted to EV 4 in bright sunlight (scene EV 16). */
export const DEFAULT_STAR_EXPOSURE_CURVE: StarExposureCurve = {
  sceneEv: { min: 4, max: 16 },
  starEv: { min: 0, max: 4 },
};

/**
 * Reflected-light exposure of the sky background itself (ISO 2720, K = 12.5: EV = log2(8 L)),
 * from its mean luminance in cd/m². Where the sky is dark (night, deep twilight, space), this
 * falls well below the star curve; in a bright daytime sky, it naturally masks boosted stars
 * without any altitude rule.
 */
export function ev100ForSkyLuminance(skyLuminanceCdPerM2: number): number {
  return Math.log2(Math.max(skyLuminanceCdPerM2, 1e-12) * 8);
}

/**
 * Evaluates the two-point star exposure curve for a scene exposure, without sky-background masking.
 * Between `sceneEv.min` and `sceneEv.max`, star exposure interpolates linearly in EV between
 * `starEv.min` and `starEv.max`. Outside that span it continues with slope 1 (parallel to the
 * physically faithful 1:1 line), so placing both points on `starEv = sceneEv` is exact 1:1 everywhere.
 */
export function starExposureCurveEv100(
  sceneEv100: number,
  curve: StarExposureCurve = DEFAULT_STAR_EXPOSURE_CURVE,
): number {
  const ordered = curve.sceneEv.min <= curve.sceneEv.max;
  const x0 = ordered ? curve.sceneEv.min : curve.sceneEv.max;
  const x1 = ordered ? curve.sceneEv.max : curve.sceneEv.min;
  const y0 = ordered ? curve.starEv.min : curve.starEv.max;
  const y1 = ordered ? curve.starEv.max : curve.starEv.min;
  if (sceneEv100 <= x0) return y0 + (sceneEv100 - x0);
  if (sceneEv100 >= x1) return y1 + (sceneEv100 - x1);
  if (x1 <= x0) return y1;
  return y0 + ((sceneEv100 - x0) / (x1 - x0)) * (y1 - y0);
}

/**
 * The exposure the stars are shown at, independent of observer altitude.
 * In `"physical"` mode, stars always share `sceneEv100`.
 * In `"optimized"` mode, stars follow the two-point `curve`, masked by the sky's own
 * reflected-light EV when a bright daytime sky sits behind them.
 */
export function starEv100(
  sceneEv100: number,
  skyLuminanceCdPerM2: number,
  mode: StarExposureMode = "optimized",
  curve: StarExposureCurve = DEFAULT_STAR_EXPOSURE_CURVE,
): number {
  if (mode === "physical") return sceneEv100;
  const target = starExposureCurveEv100(sceneEv100, curve);
  if (target >= sceneEv100) return target;
  const skyFloor = Math.min(sceneEv100, ev100ForSkyLuminance(skyLuminanceCdPerM2));
  return Math.max(target, skyFloor);
}

/** Two-point curve mapping scene exposure (EV100) to night-lights (street lighting) exposure (EV100). */
export interface NightLightsExposureCurve {
  /** Scene EV of the dark-end and bright-end control points (`min <= max`). */
  sceneEv: { min: number; max: number };
  /** Lamp EV at the dark-end and bright-end control points (`min <= max`). Lower EV makes street lights brighter. */
  lightEv: { min: number; max: number };
}

/** Default optimized two-point night-lights curve: EV -2 at midnight ground exposure (scene EV 1), lifted to EV 0 in full sunlight (scene EV 16). */
export const DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE: NightLightsExposureCurve = {
  sceneEv: { min: 1, max: 16 },
  lightEv: { min: -2, max: 0 },
};

/**
 * Evaluates the two-point night-lights exposure curve for a scene exposure.
 * Between `sceneEv.min` and `sceneEv.max`, lamp exposure interpolates linearly in EV between
 * `lightEv.min` and `lightEv.max`. Outside that span it continues with slope 1 (parallel to the
 * physically faithful 1:1 line), so placing both points on `lightEv = sceneEv` is exact 1:1 everywhere.
 */
export function nightLightsExposureCurveEv100(
  sceneEv100: number,
  curve: NightLightsExposureCurve = DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE,
): number {
  return starExposureCurveEv100(sceneEv100, { sceneEv: curve.sceneEv, starEv: curve.lightEv });
}

/**
 * The exposure street and city lights are shown at, independent of observer altitude.
 * In `"physical"` mode, night lights always share `sceneEv100`.
 * In `"optimized"` mode, they follow the two-point `curve`; each place on Earth is already
 * switched on/off locally by its solar photocell threshold (`sky.nightLights.switchIlluminance`).
 */
export function nightLightsEv100(
  sceneEv100: number,
  mode: NightLightsExposureMode = "optimized",
  curve: NightLightsExposureCurve = DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE,
): number {
  if (mode === "physical") return sceneEv100;
  return nightLightsExposureCurveEv100(sceneEv100, curve);
}

/**
 * How far a change made between two heights has gone at a height: none below
 * the lower, all of it above the upper, in a straight line between. Two equal
 * heights make a step at that height.
 */
export function heightShare(altitudeMeters: number, fromMeters: number, toMeters: number): number {
  return toMeters > fromMeters
    ? Math.min(1, Math.max(0, (altitudeMeters - fromMeters) / (toMeters - fromMeters)))
    : altitudeMeters >= toMeters ? 1 : 0;
}

/**
 * What the meter reads, as exposures at ISO 100, and what it would read with
 * the Sun overhead, which adaptation starts from. Near the ground it reads the
 * light at the viewpoint, which is the light on the scene. High above it, that
 * is no longer so: the viewpoint stays in sunlight until the Sun is as far
 * below the ground's horizon as the horizon dips, 20° at 400 km, long after the
 * lamps below have come on. There the meter reads the light on level ground
 * below instead. In space the ground reading widens to the visible disk.
 * `groundShare` moves the reading between the low-altitude and ground meters,
 * in stops.
 */
/** Where low-altitude metered exposure reads: the viewpoint itself (legacy/globe default) or the zero-ellipsoid terrestrial surface reference below it. */
export type SkyMeterPolicy = "viewpoint" | "terrestrial";

export function meterEv100(
  illumination: Pick<SkyIllumination, "meteredLux" | "zenithMeteredLux" | "groundIlluminance" | "zenithGroundLux">
    & Partial<Pick<SkyIllumination, "terrestrialMeteredLux" | "zenithTerrestrialMeteredLux"
      | "visibleGroundMeteredLux" | "zenithVisibleGroundMeteredLux">>,
  groundShare: number,
  policy: SkyMeterPolicy = "viewpoint",
): { meteredEv100: number; zenithEv100: number } {
  const useTerrestrial = policy === "terrestrial"
    && illumination.terrestrialMeteredLux !== undefined
    && illumination.zenithTerrestrialMeteredLux !== undefined;
  const low = ev100ForIlluminance(useTerrestrial ? illumination.terrestrialMeteredLux! : illumination.meteredLux);
  const lowZenith = ev100ForIlluminance(useTerrestrial ? illumination.zenithTerrestrialMeteredLux! : illumination.zenithMeteredLux);
  if (!(groundShare > 0)) return { meteredEv100: low, zenithEv100: lowZenith };
  const ground = ev100ForIlluminance(illumination.visibleGroundMeteredLux ?? luminance(illumination.groundIlluminance));
  const groundZenith = ev100ForIlluminance(illumination.zenithVisibleGroundMeteredLux ?? illumination.zenithGroundLux);
  if (groundShare >= 1) return { meteredEv100: ground, zenithEv100: groundZenith };
  return {
    meteredEv100: low + groundShare * (ground - low),
    zenithEv100: lowZenith + groundShare * (groundZenith - lowZenith),
  };
}

/** Keep headroom for the illuminated limb when the visible disk is mostly night. */
export function adaptMeteredSkyEv100(
  illumination: Pick<SkyIllumination, "observer" | "orbitalLimbLuminance">,
  meter: ReturnType<typeof meterEv100>,
  adaptation: number,
  groundShare: number,
): number {
  const adapted = adaptEv100(meter.meteredEv100, meter.zenithEv100, adaptation);
  const limb = illumination.orbitalLimbLuminance;
  if (!(groundShare > 0) || limb === undefined || limb <= 0) return adapted;
  const share = Math.min(1, groundShare) * orbitalMeterShare(illumination.observer.altitudeMeters);
  // Leave room for the brighter ends of the color channels and for light
  // returned by the terrain in front of the atmosphere.
  const limbEv100 = ev100ForWhiteLuminance(limb / 0.75);
  return adapted + share * Math.max(0, limbEv100 - adapted);
}

/** How far the horizon lies below the level seen from a height, degrees: none at the ground, 20° from 400 km. */
export function horizonDipDeg(altitudeMeters: number): number {
  return Math.acos(ATMOSPHERE.planetRadiusMeters / (ATMOSPHERE.planetRadiusMeters + Math.max(0, altitudeMeters))) * RAD_TO_DEG;
}

/** Pressure in millibars and temperature in °C at a height, in the standard atmosphere. */
export function standardAtmosphere(altitudeMeters: number): { pressureMbar: number; temperatureC: number } {
  const a = STANDARD_ATMOSPHERE;
  const h = Math.max(0, altitudeMeters);
  if (h <= a.tropopauseMeters) {
    const temperature = a.seaLevelTemperatureK - a.lapseKPerMeter * h;
    return { pressureMbar: a.seaLevelPressureMbar * (temperature / a.seaLevelTemperatureK) ** a.pressureExponent, temperatureC: temperature - a.zeroCelsiusK };
  }
  return {
    pressureMbar: a.tropopausePressureMbar * Math.exp(-(h - a.tropopauseMeters) / a.stratosphereScaleMeters),
    temperatureC: a.tropopauseTemperatureK - a.zeroCelsiusK,
  };
}

/** How far refraction lifts the Sun for drawing, in degrees: the report's correction, made continuous below the horizon. */
export function drawnRefractionDeg(elevationDeg: number, altitudeMeters: number): number {
  const { pressureMbar, temperatureC } = standardAtmosphere(altitudeMeters);
  if (elevationDeg >= SPA_REFRACTION_CUTOFF_DEG) return refractionFormulaDeg(elevationDeg, pressureMbar, temperatureC);
  const fade = (elevationDeg - REFRACTION_FADE_TO_DEG) / (SPA_REFRACTION_CUTOFF_DEG - REFRACTION_FADE_TO_DEG);
  return fade <= 0 ? 0 : refractionFormulaDeg(SPA_REFRACTION_CUTOFF_DEG, pressureMbar, temperatureC) * fade;
}

/** A date written as year-month-day, as ms of UTC at its midnight, or null if it is not one. */
export function parseUtcDate(text: string): number | null {
  const match = /^\s*(-?\d{1,6})-(\d{1,2})-(\d{1,2})\s*$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.getTime();
}

export type Vec3 = [number, number, number];

export interface SkyObserver {
  /** Earth-centred, Earth-fixed metres. */
  ecef: Vec3;
  latDeg: number;
  lonDeg: number;
  /** Height above the ellipsoid, m. */
  altitudeMeters: number;
  /** The ellipsoid's normal there: straight up. */
  up: Vec3;
  east: Vec3;
  north: Vec3;
}

/** Host-owned ECEF conversion; Sky never imports engine coordinates. */
export interface SkyGeodeticPlace { latRad: number; lonRad: number; altMeters: number }
export type SkyEcefToGeodetic = (x: number, y: number, z: number) => SkyGeodeticPlace;
export function observerAt(x: number, y: number, z: number, fromEcef: SkyEcefToGeodetic): SkyObserver {
  return observerFromGeodetic([x, y, z], fromEcef(x, y, z));
}
/** The ellipsoid's local basis, for a place already converted by the host. */
export function observerFromGeodetic(ecef: Vec3, place: SkyGeodeticPlace): SkyObserver {
  const { latRad, lonRad, altMeters } = place;
  const cosLat = Math.cos(latRad), sinLat = Math.sin(latRad), cosLon = Math.cos(lonRad), sinLon = Math.sin(lonRad);
  return {
    ecef: [...ecef], latDeg: latRad * RAD_TO_DEG, lonDeg: lonRad * RAD_TO_DEG, altitudeMeters: altMeters,
    up: [cosLat * cosLon, cosLat * sinLon, sinLat], east: [-sinLon, cosLon, 0], north: [-sinLat * cosLon, -sinLat * sinLon, cosLat],
  };
}

const dot = (a: Readonly<Vec3>, b: Readonly<Vec3>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Where a body is drawn from an observer: lifted by refraction, keeping its bearing. */
export interface SkyPlacement {
  /** Unit vector to the body as drawn, Earth-centred and Earth-fixed. */
  direction: Vec3;
  /** Its bearing along the ground, a unit vector; the observer's north when it is overhead. */
  horizontal: Vec3;
  /** Elevation as drawn, and without refraction, degrees. */
  elevationDeg: number;
  geometricElevationDeg: number;
  /** Degrees east of north. */
  azimuthDeg: number;
}

/** Places a body seen along a straight line from the observer as it is drawn. */
export function placeInSky(geometric: Readonly<Vec3>, observer: SkyObserver): SkyPlacement {
  const sine = Math.min(1, Math.max(-1, dot(geometric, observer.up)));
  const geometricElevationDeg = Math.asin(sine) * RAD_TO_DEG;
  const elevationDeg = geometricElevationDeg + drawnRefractionDeg(geometricElevationDeg, observer.altitudeMeters);
  let horizontal: Vec3 = [geometric[0] - sine * observer.up[0], geometric[1] - sine * observer.up[1], geometric[2] - sine * observer.up[2]];
  const horizontalLength = Math.hypot(horizontal[0], horizontal[1], horizontal[2]);
  horizontal = horizontalLength > 1e-9
    ? [horizontal[0] / horizontalLength, horizontal[1] / horizontalLength, horizontal[2] / horizontalLength]
    : [...observer.north];
  const elevation = elevationDeg * DEG_TO_RAD;
  const cosine = Math.cos(elevation);
  const mu = Math.sin(elevation);
  return {
    direction: [cosine * horizontal[0] + mu * observer.up[0], cosine * horizontal[1] + mu * observer.up[1], cosine * horizontal[2] + mu * observer.up[2]],
    horizontal,
    elevationDeg,
    geometricElevationDeg,
    azimuthDeg: (Math.atan2(dot(horizontal, observer.east), dot(horizontal, observer.north)) * RAD_TO_DEG + 360) % 360,
  };
}

/** The Moon at the observer: where it is, its phase, and its light. */
export interface SkyMoon extends SkyPlacement {
  view: MoonView;
  /** Its illuminance above the air at the observer's distance from it, lux, before its colour. */
  illuminanceLux: number;
  /** Its light above the air in each band: moonlight is redder than sunlight. */
  extraterrestrial: Rgb;
  /** On a surface facing the Moon at the observer, lux in each band. */
  directIlluminance: Rgb;
  /** The moonlit sky's light on a level surface at the observer, lux in each band; part of the sky's. */
  skyIlluminance: Rgb;
}

export interface SkyIllumination {
  utcMs: number;
  observer: SkyObserver;
  /** Unit vector to the Sun as drawn, Earth-centred and Earth-fixed: lifted by refraction. */
  sunDirection: Vec3;
  /** The Sun's bearing along the ground, a unit vector; the observer's north when the Sun is overhead. */
  sunHorizontal: Vec3;
  /** The Sun's elevation as drawn, and without refraction, degrees. */
  sunElevationDeg: number;
  geometricElevationDeg: number;
  /** Degrees east of north. */
  sunAzimuthDeg: number;
  /** The Sun's illuminance above the atmosphere at its distance today, lux. */
  solarIlluminanceLux: number;
  /** On a surface facing the Sun at the observer, lux in each band; their luminance is the illuminance in lux. */
  sunIlluminance: Rgb;
  /** The Moon, or null where it is not modelled. */
  moon: SkyMoon | null;
  /** The sky's light on a level surface at the observer, lux in each band: the sunlit and moonlit sky's, and the night sky's. */
  skyIlluminance: Rgb;
  /** The Sun's, the Moon's and the sky's light on level ground at sea level below the observer. */
  groundIlluminance: Rgb;
  /** The luminance of ground of the atmosphere's albedo under that light, cd/m² in each band. */
  groundLuminance: Rgb;
  /** What the exposure meter reads at the viewpoint: surfaces facing the Sun and the Moon, plus the sky's light on a level one, lux. High above the ground it reads the ground below instead (`meterEv100`). */
  meteredLux: number;
  /** What the meter would read here with the Sun overhead: the light exposure adapts down from. */
  zenithMeteredLux: number;
  /** The Sun's and the sky's light on level ground at sea level with the Sun overhead, lux: the same for a reading on the ground below. */
  zenithGroundLux: number;
  /** Apparent-disk mean ground illuminance as seen from an orbital viewpoint, in lux. */
  visibleGroundMeteredLux?: number;
  /** Equivalent disk reading with the Sun directly overhead the subpoint. */
  zenithVisibleGroundMeteredLux?: number;
  /** A bright color-channel luminance on the orbital limb, cd/m². */
  orbitalLimbLuminance?: number;
  /** Unit vector to the Sun as refracted at the zero-ellipsoid surface directly below the observer, ECEF. */
  surfaceSunDirection: Vec3;
  /** Geometric unit vector to the Sun from the zero-ellipsoid surface directly below the observer, ECEF. */
  surfaceSunGeometricDirection: Vec3;
  /** The Sun's refracted elevation at the zero-ellipsoid surface directly below the observer, degrees. */
  surfaceSunElevationDeg: number;
  /** Direct sunlight on a surface facing the Sun at zero ellipsoid height below the observer, lux in each band. */
  surfaceSunIlluminance: Rgb;
  /** Diffuse sky light on a level surface at zero ellipsoid height below the observer (sunlit, moonlit and night sky), lux in each band. */
  surfaceSkyIlluminance: Rgb;
  /** Unit vector to the Moon as refracted at the zero-ellipsoid surface directly below the observer, or null when not modelled. */
  surfaceMoonDirection: Vec3 | null;
  /** Direct moonlight on a surface facing the Moon at zero ellipsoid height below the observer, lux in each band, or null. */
  surfaceMoonDirectIlluminance: Rgb | null;
  /** Incident meter reading at zero ellipsoid height below the observer (direct sun/moon + level diffuse sky), lux. */
  terrestrialMeteredLux: number;
  /** What the terrestrial incident meter reads at zero ellipsoid height with the Sun overhead, lux. */
  zenithTerrestrialMeteredLux: number;
  /** Reference datum height used by the terrestrial meter, m above the WGS84 ellipsoid (0). */
  terrestrialReferenceHeightMeters: number;
  /** The night sky's own luminance, added above the horizon, cd/m². */
  nightLuminance: number;
}

export interface SkyIlluminationOptions {
  /** A uniform luminance for the night sky: starlight and airglow, cd/m². */
  nightLuminance: number;
  /** The Moon's place at the same instant, or null to leave it out. */
  lunar?: LunarEphemeris | null;
}

/** The light of a body above the air, in each band, reaching level ground at sea level under it: its own and the sky's, per unit. */
function groundLightPerUnit(atmosphere: Atmosphere, mu: number, out: Rgb, sky: Rgb = [0, 0, 0]): Rgb {
  atmosphere.sunTransmittance(0, mu, out);
  atmosphere.groundSkyIrradiance(mu, sky);
  const direct = Math.max(0, mu);
  for (let band = 0; band < 3; band++) out[band] = out[band] * direct + sky[band];
  return out;
}

// Three-point Gauss–Legendre quadrature in normalized disk area (squared impact radius).
const DISK_RINGS = [
  { impact: Math.sqrt(0.5 - Math.sqrt(0.15)), weight: 5 / 18 },
  { impact: Math.SQRT1_2, weight: 4 / 9 },
  { impact: Math.sqrt(0.5 + Math.sqrt(0.15)), weight: 5 / 18 },
] as const;

// Cosines of eight equal azimuths around the axis to the body, with duplicate samples combined.
const DISK_AZIMUTHS = [
  { cosine: 1, weight: 1 }, { cosine: Math.SQRT1_2, weight: 2 }, { cosine: 0, weight: 2 },
  { cosine: -Math.SQRT1_2, weight: 2 }, { cosine: -1, weight: 1 },
] as const;

interface GroundMeterMoon {
  direction: Vec3;
  irradiance: Rgb;
}

function orbitalMeterShare(altitudeMeters: number): number {
  return smoothstep(ATMOSPHERE.thicknessMeters, 2 * ATMOSPHERE.thicknessMeters, altitudeMeters);
}

function orbitalLimbLuminance(atmosphere: Atmosphere, altitudeMeters: number, muSun: number, solarLux: number, scratch: Rgb): number {
  const radius = ATMOSPHERE.planetRadiusMeters;
  const apparentRadius = radius / (radius + altitudeMeters);
  // Sample 45 degrees around the limb from the Sun-facing tangent, leaving
  // a localized forward-scattering glow out of the main exposure reading.
  // Stay just to the sky side so rounding cannot pick a ground ray.
  const mu = -Math.sqrt(1 - apparentRadius ** 2) + 1e-8;
  const nu = mu * muSun + Math.SQRT1_2 * Math.sqrt((1 - mu ** 2) * (1 - muSun ** 2));
  atmosphere.radiance(altitudeMeters, mu, muSun, nu, 16, scratch);
  return Math.max(scratch[0], scratch[1], scratch[2]) * solarLux;
}

/** Mean light on the apparent disk of a spherical Earth, weighted by projected area. */
function visibleGroundMeter(
  atmosphere: Atmosphere,
  observer: SkyObserver,
  sunDirection: Vec3,
  solarLux: number,
  moon: GroundMeterMoon | null,
  nightLux: number,
): { lux: number; zenithLux: number } {
  const radius = ATMOSPHERE.planetRadiusMeters;
  const apparentRadius = radius / (radius + observer.altitudeMeters);
  const muSun = Math.min(1, Math.max(-1, dot(observer.up, sunDirection)));
  const sideSun = Math.sqrt(Math.max(0, 1 - muSun * muSun));
  const muMoon = moon ? Math.min(1, Math.max(-1, dot(observer.up, moon.direction))) : 0;
  const sideMoon = moon ? Math.sqrt(Math.max(0, 1 - muMoon * muMoon)) : 0;
  const light: Rgb = [0, 0, 0];
  const diffuse: Rgb = [0, 0, 0];
  const lunarIrradiance = moon?.irradiance;
  let lux = nightLux;
  let zenithLux = 0;

  for (const { impact, weight } of DISK_RINGS) {
    // Subtract the view ray's angle at the eye from its angle at the spherical receiver.
    const capAngle = Math.asin(impact) - Math.asin(impact * apparentRadius);
    const up = Math.cos(capAngle);
    const sideways = Math.sin(capAngle);
    zenithLux += weight * solarLux * luminance(groundLightPerUnit(atmosphere, up, light, diffuse));
    const azimuthWeight = weight / 8;
    for (const { cosine, weight: count } of DISK_AZIMUTHS) {
      const sunMu = up * muSun + sideways * sideSun * cosine;
      let sample = solarLux * luminance(groundLightPerUnit(atmosphere, sunMu, light, diffuse));
      if (lunarIrradiance) {
        const moonMu = up * muMoon + sideways * sideMoon * cosine;
        groundLightPerUnit(atmosphere, moonMu, light, diffuse);
        for (let band = 0; band < 3; band++) light[band] *= lunarIrradiance[band];
        sample += luminance(light);
      }
      lux += azimuthWeight * count * sample;
    }
  }
  return { lux, zenithLux };
}

export function computeSkyIllumination(atmosphere: Atmosphere, ephemeris: SolarEphemeris, observer: SkyObserver, options: SkyIlluminationOptions): SkyIllumination {
  const sun = placeInSky(sunDirectionFrom(ephemeris, observer.ecef[0], observer.ecef[1], observer.ecef[2]), observer);
  const muSun = Math.sin(sun.elevationDeg * DEG_TO_RAD);
  const solarIlluminanceLux = PHOTOMETRY.solarIlluminanceLux / (ephemeris.radiusVectorAu * ephemeris.radiusVectorAu);
  const night = Math.max(0, options.nightLuminance);
  const scratch: Rgb = [0, 0, 0];
  const altitude = Math.max(0, observer.altitudeMeters);
  atmosphere.sunTransmittance(altitude, muSun, scratch);
  const sunIlluminance: Rgb = [scratch[0] * solarIlluminanceLux, scratch[1] * solarIlluminanceLux, scratch[2] * solarIlluminanceLux];
  atmosphere.skyIrradiance(altitude, muSun, scratch);
  // A uniform sky of luminance L lights a level surface with π L.
  const nightLux = Math.PI * night;
  const skyIlluminance: Rgb = [scratch[0] * solarIlluminanceLux + nightLux, scratch[1] * solarIlluminanceLux + nightLux, scratch[2] * solarIlluminanceLux + nightLux];
  // Surface reference at zero ellipsoid height directly below the observer: invariant to camera altitude.
  const surfaceObserver: SkyObserver = observer.altitudeMeters === 0 ? observer : {
    ...observer,
    ecef: [
      observer.ecef[0] - observer.altitudeMeters * observer.up[0],
      observer.ecef[1] - observer.altitudeMeters * observer.up[1],
      observer.ecef[2] - observer.altitudeMeters * observer.up[2],
    ],
    altitudeMeters: 0,
  };
  const surfaceSunGeometricDirection = sunDirectionFrom(ephemeris, surfaceObserver.ecef[0], surfaceObserver.ecef[1], surfaceObserver.ecef[2]);
  const surfaceSun = placeInSky(surfaceSunGeometricDirection, surfaceObserver);
  const surfaceMuSun = Math.sin(surfaceSun.elevationDeg * DEG_TO_RAD);
  atmosphere.sunTransmittance(0, surfaceMuSun, scratch);
  const surfaceSunIlluminance: Rgb = [scratch[0] * solarIlluminanceLux, scratch[1] * solarIlluminanceLux, scratch[2] * solarIlluminanceLux];
  atmosphere.groundSkyIrradiance(surfaceMuSun, scratch);
  const surfaceSkyIlluminance: Rgb = [scratch[0] * solarIlluminanceLux + nightLux, scratch[1] * solarIlluminanceLux + nightLux, scratch[2] * solarIlluminanceLux + nightLux];
  const surfaceDirectScale = Math.max(0, surfaceMuSun);
  const groundIlluminance: Rgb = [
    surfaceSunIlluminance[0] * surfaceDirectScale + surfaceSkyIlluminance[0],
    surfaceSunIlluminance[1] * surfaceDirectScale + surfaceSkyIlluminance[1],
    surfaceSunIlluminance[2] * surfaceDirectScale + surfaceSkyIlluminance[2],
  ];

  const diskShare = orbitalMeterShare(altitude);
  let orbitalMoon: GroundMeterMoon | null = null;
  // The Moon lights the Earth as a dim, redder Sun: its light passes the same air.
  let moon: SkyMoon | null = null;
  let surfaceMoonDirection: Vec3 | null = null;
  let surfaceMoonDirectIlluminance: Rgb | null = null;
  if (options.lunar) {
    const view = moonViewFrom(options.lunar, observer.ecef[0], observer.ecef[1], observer.ecef[2]);
    const placement = placeInSky(view.direction, observer);
    const muMoon = Math.sin(placement.elevationDeg * DEG_TO_RAD);
    // Sunlight reaches the Moon from the Sun's distance, which is the Earth's within a fraction of a percent.
    const illuminanceLux = moonIlluminanceLux(view, PHOTOMETRY.solarIlluminanceLux) / (ephemeris.radiusVectorAu * ephemeris.radiusVectorAu);
    const extraterrestrial: Rgb = [illuminanceLux * MOONLIGHT_TINT[0], illuminanceLux * MOONLIGHT_TINT[1], illuminanceLux * MOONLIGHT_TINT[2]];
    const directIlluminance: Rgb = [0, 0, 0];
    const moonSky: Rgb = [0, 0, 0];
    atmosphere.sunTransmittance(altitude, muMoon, scratch);
    for (let band = 0; band < 3; band++) directIlluminance[band] = scratch[band] * extraterrestrial[band];
    atmosphere.skyIrradiance(altitude, muMoon, scratch);
    for (let band = 0; band < 3; band++) moonSky[band] = scratch[band] * extraterrestrial[band];

    const surfaceMoonView = observer.altitudeMeters === 0 ? view : moonViewFrom(options.lunar, surfaceObserver.ecef[0], surfaceObserver.ecef[1], surfaceObserver.ecef[2]);
    const surfaceMoonPlacement = observer.altitudeMeters === 0 ? placement : placeInSky(surfaceMoonView.direction, surfaceObserver);
    const surfaceMuMoon = Math.sin(surfaceMoonPlacement.elevationDeg * DEG_TO_RAD);
    const surfaceMoonLux = observer.altitudeMeters === 0
      ? illuminanceLux
      : moonIlluminanceLux(surfaceMoonView, PHOTOMETRY.solarIlluminanceLux) / (ephemeris.radiusVectorAu * ephemeris.radiusVectorAu);
    const surfaceMoonExtra: Rgb = [surfaceMoonLux * MOONLIGHT_TINT[0], surfaceMoonLux * MOONLIGHT_TINT[1], surfaceMoonLux * MOONLIGHT_TINT[2]];
    if (diskShare > 0) orbitalMoon = { direction: surfaceMoonView.direction, irradiance: surfaceMoonExtra };
    surfaceMoonDirection = surfaceMoonPlacement.direction;
    surfaceMoonDirectIlluminance = [0, 0, 0];
    atmosphere.sunTransmittance(0, surfaceMuMoon, scratch);
    for (let band = 0; band < 3; band++) surfaceMoonDirectIlluminance[band] = scratch[band] * surfaceMoonExtra[band];
    atmosphere.groundSkyIrradiance(surfaceMuMoon, scratch);
    const surfaceMoonDirectScale = Math.max(0, surfaceMuMoon);
    for (let band = 0; band < 3; band++) {
      const surfaceMoonSkyBand = scratch[band] * surfaceMoonExtra[band];
      skyIlluminance[band] += moonSky[band];
      surfaceSkyIlluminance[band] += surfaceMoonSkyBand;
      groundIlluminance[band] += surfaceMoonDirectIlluminance[band] * surfaceMoonDirectScale + surfaceMoonSkyBand;
    }
    moon = { ...placement, view, illuminanceLux, extraterrestrial, directIlluminance, skyIlluminance: moonSky };
  }

  atmosphere.sunTransmittance(altitude, 1, scratch);
  const zenithDirect = luminance(scratch);
  atmosphere.skyIrradiance(altitude, 1, scratch);
  const zenithMeteredLux = (zenithDirect + luminance(scratch)) * solarIlluminanceLux;
  const zenithGroundLux = luminance(groundLightPerUnit(atmosphere, 1, scratch)) * solarIlluminanceLux;
  const zenithTerrestrialMeteredLux = zenithGroundLux;
  const disk = diskShare > 0 ? visibleGroundMeter(atmosphere, observer, surfaceSunGeometricDirection, solarIlluminanceLux, orbitalMoon, nightLux) : null;
  const terrestrialMeteredLux = luminance(surfaceSunIlluminance) + luminance(surfaceSkyIlluminance)
    + (surfaceMoonDirectIlluminance ? luminance(surfaceMoonDirectIlluminance) : 0);
  const reflect = atmosphere.parameters.groundAlbedo / Math.PI;
  return {
    utcMs: ephemeris.utcMs,
    observer,
    sunDirection: sun.direction,
    sunHorizontal: sun.horizontal,
    sunElevationDeg: sun.elevationDeg,
    geometricElevationDeg: sun.geometricElevationDeg,
    sunAzimuthDeg: sun.azimuthDeg,
    solarIlluminanceLux,
    sunIlluminance,
    moon,
    skyIlluminance,
    groundIlluminance,
    groundLuminance: [groundIlluminance[0] * reflect, groundIlluminance[1] * reflect, groundIlluminance[2] * reflect],
    meteredLux: luminance(sunIlluminance) + luminance(skyIlluminance) + (moon ? luminance(moon.directIlluminance) : 0),
    zenithMeteredLux,
    zenithGroundLux,
    ...(disk && {
      visibleGroundMeteredLux: luminance(groundIlluminance) * (1 - diskShare) + disk.lux * diskShare,
      zenithVisibleGroundMeteredLux: zenithGroundLux + (disk.zenithLux - zenithGroundLux) * diskShare,
      orbitalLimbLuminance: orbitalLimbLuminance(atmosphere, altitude, muSun, solarIlluminanceLux, scratch),
    }),
    surfaceSunDirection: surfaceSun.direction,
    surfaceSunGeometricDirection,
    surfaceSunElevationDeg: surfaceSun.elevationDeg,
    surfaceSunIlluminance,
    surfaceSkyIlluminance,
    surfaceMoonDirection,
    surfaceMoonDirectIlluminance,
    terrestrialMeteredLux,
    zenithTerrestrialMeteredLux,
    terrestrialReferenceHeightMeters: 0,
    nightLuminance: night,
  };
}

// ─── Light on level ground, by the height of the Sun or the Moon ───────

/**
 * Where the table of light on level ground is sampled, by the height of the
 * Sun or the Moon in degrees: every 1.5° through twilight and the low Sun,
 * where the light changes by orders of magnitude, then every 13° to the
 * zenith. Below the first sample the light fades to none over `fadeDeg`.
 * A terrain shader reads it for each pixel's own Sun and Moon.
 */
export const GROUND_LIGHT_TABLE = {
  fromDeg: -18,
  fineToDeg: 12,
  fineStepDeg: 1.5,
  coarseStepDeg: 13,
  fadeDeg: 2,
} as const;

const GROUND_FINE_INTERVALS = (GROUND_LIGHT_TABLE.fineToDeg - GROUND_LIGHT_TABLE.fromDeg) / GROUND_LIGHT_TABLE.fineStepDeg;
/** Samples in the table: 27. */
export const GROUND_LIGHT_SAMPLES = GROUND_FINE_INTERVALS + (90 - GROUND_LIGHT_TABLE.fineToDeg) / GROUND_LIGHT_TABLE.coarseStepDeg + 1;
/** Where no light arrives, the table's logarithm is held at that of this. */
const GROUND_LIGHT_FLOOR = 1e-30;
/** The sine of the height the table's wide steps start at: the least the light is held over. */
export const GROUND_LIGHT_LEAST_SINE = Math.sin(GROUND_LIGHT_TABLE.fineToDeg * DEG_TO_RAD);

/** The elevation, in degrees, of a sample of the table. */
export function groundLightTableElevationDeg(index: number): number {
  const t = GROUND_LIGHT_TABLE;
  return index <= GROUND_FINE_INTERVALS ? t.fromDeg + index * t.fineStepDeg : t.fineToDeg + (index - GROUND_FINE_INTERVALS) * t.coarseStepDeg;
}

/**
 * What the table holds its light over, for a body at height `mu` (the sine
 * of its elevation): that sine, above the table's fine steps. There most of
 * the light is the body's own on a level surface, which goes as the sine;
 * with it divided out, what is left changes slowly with height, and the
 * table's wide steps follow it within a few percent where they would leave
 * the light itself a tenth out. Constant below, where the fine steps are.
 */
export function groundLightWeight(mu: number): number {
  return Math.max(mu, GROUND_LIGHT_LEAST_SINE);
}

/**
 * The table: the natural logarithm of a body's light on level ground at sea
 * level, its own and the sky's, per unit of its illuminance above the air
 * and over `groundLightWeight` of its height, four floats a sample (red,
 * green, blue and one unused). It depends only on the atmosphere, so it is
 * built when the atmosphere is.
 */
export function groundLightTable(atmosphere: Atmosphere): Float32Array {
  const table = new Float32Array(GROUND_LIGHT_SAMPLES * 4);
  const light: Rgb = [0, 0, 0];
  for (let index = 0; index < GROUND_LIGHT_SAMPLES; index++) {
    const mu = Math.sin(groundLightTableElevationDeg(index) * DEG_TO_RAD);
    groundLightPerUnit(atmosphere, mu, light);
    for (let band = 0; band < 3; band++) table[index * 4 + band] = Math.log(Math.max(GROUND_LIGHT_FLOOR, light[band] / groundLightWeight(mu)));
  }
  return table;
}

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/** The table's light for a body at height `mu` (the sine of its elevation), per unit of its illuminance above the air: what a terrain shader computes. */
export function groundLightAt(table: Float32Array, mu: number, out: Rgb = [0, 0, 0]): Rgb {
  const t = GROUND_LIGHT_TABLE;
  const e = Math.asin(Math.min(1, Math.max(-1, mu))) * RAD_TO_DEG;
  const raw = e <= t.fineToDeg ? (e - t.fromDeg) / t.fineStepDeg : GROUND_FINE_INTERVALS + (e - t.fineToDeg) / t.coarseStepDeg;
  const x = Math.min(GROUND_LIGHT_SAMPLES - 1, Math.max(0, raw));
  const base = Math.min(GROUND_LIGHT_SAMPLES - 2, Math.floor(x));
  const f = Math.min(1, x - base);
  const scale = smoothstep(t.fromDeg - t.fadeDeg, t.fromDeg, e) * groundLightWeight(mu);
  for (let band = 0; band < 3; band++) out[band] = Math.exp(table[base * 4 + band] * (1 - f) + table[(base + 1) * 4 + band] * f) * scale;
  return out;
}

/**
 * The height, as the sine of its elevation, at which a body of illuminance
 * `illuminanceAboveAirLux` above the air puts `lux` on level ground by the
 * table: its own light and the sky's, as a terrain shader reads it. The light
 * grows with the height, so halving finds it. 1 where even overhead it puts
 * less, and the foot of the table's fade where `lux` is none.
 */
export function groundLightSine(table: Float32Array, illuminanceAboveAirLux: number, lux: number): number {
  const light: Rgb = [0, 0, 0];
  const at = (mu: number): number => luminance(groundLightAt(table, mu, light)) * illuminanceAboveAirLux;
  let low = Math.sin((GROUND_LIGHT_TABLE.fromDeg - GROUND_LIGHT_TABLE.fadeDeg) * DEG_TO_RAD);
  let high = 1;
  if (at(high) <= lux) return high;
  if (at(low) >= lux) return low;
  // Fifty halvings leave less than 10^-15 of a sine between them.
  for (let step = 0; step < 50; step++) {
    const middle = (low + high) / 2;
    if (at(middle) < lux) low = middle;
    else high = middle;
  }
  return high;
}

// ─── The sky dome ──────────────────────────────────────────────────────

/** Rows added around the Sun's height, as offsets in degrees, so its glow is not left to the horizon's rows. */
const SUN_ROW_OFFSETS_DEG = [-12, -6, -3, -1.2, 0, 1.2, 3, 6, 12] as const;
/** Vertices around the Sun's disc. */
const SUN_DISC_SEGMENTS = 20;
/**
 * The Moon's disc: rings and segments of vertices, each coloured by the
 * light its part of the Moon reflects, so the phase's terminator falls
 * between vertices a sixth of the radius apart.
 */
const MOON_DISC = { rings: 6, segments: 24 } as const;
const MOON_DISC_VERTICES = 1 + MOON_DISC.rings * MOON_DISC.segments;
/** Samples across the Moon's disc for its mean brightness, by radius and by angle. */
const MOON_MEAN_SAMPLES = { radii: 16, angles: 48 } as const;
/**
 * The moonlit sky is drawn when its light on a level surface is at least
 * this share of the sunlit sky's: below it, adding it changes no colour by
 * more than a percent, and its samples would be spent for nothing.
 */
export const MOONLIT_SKY_SHARE = 0.01;

export interface SkyDomeLayout {
  /** Rows of samples from the zenith to the nadir, besides those around the Sun. */
  zenithSamples: number;
  /** Columns of samples from the Sun's bearing round to the opposite one; the other side mirrors them. */
  azimuthSamples: number;
  /** Steps of the integration along each sample's line of sight. */
  integrationSteps: number;
}

export interface SkyDomeGeometry {
  layout: SkyDomeLayout;
  /** Rows in all, the Sun's included. */
  rows: number;
  /** Columns round the whole circle. */
  columns: number;
  vertexCount: number;
  /** The first of the Moon's disc's vertices. */
  moonDiscStart: number;
  /**
   * Unit directions, three per vertex, in the dome's axes: +X towards the
   * Sun's bearing, +Y up, and +Z their cross product, X × Y, in the Earth's
   * axes (to the right of the Sun seen from above).
   */
  directions: Float32Array;
  /** Luminance in cd/m², three per vertex. */
  luminances: Float32Array;
  indices: Uint32Array;
  /** Samples of the model the last fill evaluated, and of those the moonlit sky's. */
  evaluations: number;
  moonEvaluations: number;
}

export function createSkyDomeGeometry(layout: SkyDomeLayout): SkyDomeGeometry {
  const zenithSamples = Math.max(4, Math.round(layout.zenithSamples));
  const azimuthSamples = Math.max(4, Math.round(layout.azimuthSamples));
  const rows = zenithSamples + 1 + SUN_ROW_OFFSETS_DEG.length;
  const columns = azimuthSamples * 2;
  const gridVertices = rows * columns;
  const moonDiscStart = gridVertices + SUN_DISC_SEGMENTS;
  const vertexCount = moonDiscStart + MOON_DISC_VERTICES;
  const sunTriangles = SUN_DISC_SEGMENTS - 2;
  const moonTriangles = MOON_DISC.segments * (1 + 2 * (MOON_DISC.rings - 1));
  const indices = new Uint32Array((rows - 1) * columns * 6 + (sunTriangles + moonTriangles) * 3);
  let at = 0;
  for (let row = 0; row < rows - 1; row++) {
    for (let column = 0; column < columns; column++) {
      const a = row * columns + column;
      const b = row * columns + ((column + 1) % columns);
      const c = a + columns;
      const d = b + columns;
      indices[at++] = a; indices[at++] = c; indices[at++] = b;
      indices[at++] = b; indices[at++] = c; indices[at++] = d;
    }
  }
  // The Sun's uniform disc can use a rim vertex as the fan's root.
  for (let segment = 1; segment <= sunTriangles; segment++) {
    indices[at++] = gridVertices;
    indices[at++] = gridVertices + segment;
    indices[at++] = gridVertices + segment + 1;
  }
  // Draw the Moon after the Sun, with interior rings for the lunar phase.
  const ring = (index: number, segment: number): number => moonDiscStart + 1 + (index - 1) * MOON_DISC.segments + (segment % MOON_DISC.segments);
  for (let segment = 0; segment < MOON_DISC.segments; segment++) {
    indices[at++] = moonDiscStart;
    indices[at++] = ring(1, segment);
    indices[at++] = ring(1, segment + 1);
    for (let index = 1; index < MOON_DISC.rings; index++) {
      indices[at++] = ring(index, segment); indices[at++] = ring(index + 1, segment); indices[at++] = ring(index, segment + 1);
      indices[at++] = ring(index, segment + 1); indices[at++] = ring(index + 1, segment); indices[at++] = ring(index + 1, segment + 1);
    }
  }
  return {
    layout: { zenithSamples, azimuthSamples, integrationSteps: Math.max(2, Math.round(layout.integrationSteps)) },
    rows,
    columns,
    vertexCount,
    moonDiscStart,
    directions: new Float32Array(vertexCount * 3),
    luminances: new Float32Array(vertexCount * 3),
    indices,
    evaluations: 0,
    moonEvaluations: 0,
  };
}

/** A direction of the Earth's axes in the dome's: X the Sun's bearing, Y up, Z = X × Y. */
export function toDomeAxes(illumination: Pick<SkyIllumination, "sunHorizontal" | "observer">, v: Readonly<Vec3>): Vec3 {
  const x = illumination.sunHorizontal, y = illumination.observer.up;
  const z: Vec3 = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  return [dot(v, x), dot(v, y), dot(v, z)];
}

/** Lommel-Seeliger reflection, the Moon's: bright to its limb, dark beyond the terminator. */
function lunarReflection(cosIncidence: number, cosEmergence: number): number {
  const i = Math.max(0, cosIncidence);
  return i <= 0 ? 0 : i / (i + Math.max(0, cosEmergence));
}

export interface SkyDomeFillOptions {
  /** Whether the moonlit sky is drawn when it is bright enough to matter. */
  moonlitSky: boolean;
}

// One row of the dome at a time: where its columns look, and what they see.
let rowCapacity = 0;
let rowCos = new Float64Array(0);
let rowSin = new Float64Array(0);
let rowNus = new Float64Array(0);
let rowSamples = new Float64Array(0);
function reserveRow(count: number): void {
  if (count <= rowCapacity) return;
  rowCapacity = count;
  rowCos = new Float64Array(count);
  rowSin = new Float64Array(count);
  rowNus = new Float64Array(count);
  rowSamples = new Float64Array(count * 3);
}

// Every row at once, for a kernel that fans rows together: their directions, then what they see.
let batchCapacity = 0;
let batchRows = 0;
let batchMus = new Float64Array(0);
let batchCounts = new Uint32Array(0);
let batchNus = new Float64Array(0);
let batchSamples = new Float64Array(0);
function reserveBatch(rows: number, count: number): void {
  if (rows > batchRows) {
    batchRows = rows;
    batchMus = new Float64Array(rows);
    batchCounts = new Uint32Array(rows);
  }
  if (count > batchCapacity) {
    batchCapacity = count;
    batchNus = new Float64Array(count);
    batchSamples = new Float64Array(count * 3);
  }
}

/**
 * Samples the sky for a dome: where each vertex looks, and the luminance
 * there. Rows crowd towards the horizon as seen from the observer's height,
 * where the sky changes fastest, and around the Sun's height; columns crowd
 * towards the Sun's bearing. One side of the Sun is evaluated and mirrored.
 * The moonlit sky, when drawn, has no such symmetry and is evaluated at every
 * vertex; the Moon's disc shows its phase.
 */
export function fillSkyDome(dome: SkyDomeGeometry, atmosphere: Atmosphere, illumination: SkyIllumination, options: SkyDomeFillOptions = { moonlitSky: true }): void {
  const { rows, columns } = dome;
  const half = columns / 2;
  const altitude = Math.max(0, illumination.observer.altitudeMeters);
  const radius = ATMOSPHERE.planetRadiusMeters + altitude;
  // The horizon's zenith angle: a right angle at the ground, more from a height.
  const beta = Math.asin(Math.min(1, ATMOSPHERE.planetRadiusMeters / radius));
  const horizon = Math.PI - beta;
  const muSun = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const sinSun = Math.sqrt(Math.max(0, 1 - muSun * muSun));
  const sunZenith = Math.acos(Math.min(1, Math.max(-1, muSun)));
  const scale = illumination.solarIlluminanceLux;
  const night = illumination.nightLuminance;
  const albedo = atmosphere.parameters.groundAlbedo;

  // Row angles: three quarters of the horizon's rows above it, a quarter below.
  const horizonRows = rows - SUN_ROW_OFFSETS_DEG.length;
  const above = Math.max(2, Math.round((horizonRows - 1) * 0.75));
  const below = horizonRows - 1 - above;
  const angles: number[] = [];
  for (let i = 0; i <= above; i++) {
    const t = 1 - i / above;
    angles.push(horizon * (1 - t * t));
  }
  for (let i = 1; i <= below; i++) {
    const t = i / below;
    angles.push(horizon + beta * t * t);
  }
  for (const offset of SUN_ROW_OFFSETS_DEG) angles.push(Math.min(Math.PI, Math.max(0, sunZenith + offset * DEG_TO_RAD)));
  angles.sort((a, b) => a - b);

  const sample: Rgb = [0, 0, 0];
  const steps = dome.layout.integrationSteps;
  // Each row is one line of sight: the atmosphere's fan marches it once for all its columns.
  const fan = radianceFanOf(atmosphere);
  const sampled = (mu: number, muLight: number, count: number) => {
    if (fan) fan(altitude, mu, muLight, rowNus, count, steps, rowSamples);
    else {
      for (let k = 0; k < count; k++) {
        atmosphere.radiance(altitude, mu, muLight, rowNus[k], steps, sample);
        rowSamples[k * 3] = sample[0]; rowSamples[k * 3 + 1] = sample[1]; rowSamples[k * 3 + 2] = sample[2];
      }
    }
  };
  const columnCount = half >= 0 ? Math.floor(half) + 1 : 0;
  reserveRow(Math.max(columnCount, columns));
  // A kernel that fans rows together gets every row's directions at once, the
  // same values a row at a time would give it; the rows are then laid out in
  // the same order from its results.
  const rowsFan = radianceFanRowsOf(atmosphere);
  if (rowsFan) reserveBatch(rows, rows * Math.max(columnCount, columns));
  for (let column = 0; column <= half; column++) {
    // Columns crowd towards the Sun's bearing, where haze glows.
    const t = column / half;
    const phi = Math.PI * t * t;
    rowCos[column] = Math.cos(phi);
    rowSin[column] = Math.sin(phi);
  }
  let evaluations = 0;
  let sunlitBatch = false;
  if (rowsFan) {
    for (let row = 0; row < rows; row++) {
      const theta = angles[row];
      const mu = Math.cos(theta);
      const sinView = Math.sin(theta);
      const offset = row * columnCount;
      batchMus[row] = mu;
      batchCounts[row] = columnCount;
      for (let column = 0; column <= half; column++) batchNus[offset + column] = mu * muSun + sinView * sinSun * rowCos[column];
    }
    sunlitBatch = rowsFan(altitude, muSun, rows, batchMus, batchCounts, batchNus, steps, batchSamples);
  }
  for (let row = 0; row < rows; row++) {
    const theta = angles[row];
    const mu = Math.cos(theta);
    const sinView = Math.sin(theta);
    const aboveHorizon = theta <= horizon;
    let samples = rowSamples, first = 0;
    if (sunlitBatch) { samples = batchSamples; first = row * columnCount * 3; }
    else {
      for (let column = 0; column <= half; column++) rowNus[column] = mu * muSun + sinView * sinSun * rowCos[column];
      sampled(mu, muSun, columnCount);
    }
    evaluations += columnCount;
    const extra = aboveHorizon ? night : night * albedo;
    for (let column = 0; column <= half; column++) {
      const x = sinView * rowCos[column];
      const z = sinView * rowSin[column];
      const at = first + column * 3;
      const s0 = samples[at], s1 = samples[at + 1], s2 = samples[at + 2];
      let index = (row * columns + column) * 3;
      dome.directions[index] = x;
      dome.directions[index + 1] = mu;
      dome.directions[index + 2] = z;
      dome.luminances[index] = s0 * scale + extra;
      dome.luminances[index + 1] = s1 * scale + extra;
      dome.luminances[index + 2] = s2 * scale + extra;
      if (column === 0 || column === half) continue;
      index = (row * columns + columns - column) * 3;
      dome.directions[index] = x;
      dome.directions[index + 1] = mu;
      dome.directions[index + 2] = -z;
      dome.luminances[index] = s0 * scale + extra;
      dome.luminances[index + 1] = s1 * scale + extra;
      dome.luminances[index + 2] = s2 * scale + extra;
    }
  }

  // The moonlit sky: the same model lit by the Moon, where it is bright enough to show.
  const moon = illumination.moon;
  const sunlitSky = luminance(illumination.skyIlluminance) - (moon ? luminance(moon.skyIlluminance) : 0) - Math.PI * night;
  const moonlit = moon !== null && options.moonlitSky && luminance(moon.skyIlluminance) >= MOONLIT_SKY_SHARE * Math.max(0, sunlitSky);
  let moonEvaluations = 0;
  const moonAxes = moon ? toDomeAxes(illumination, moon.direction) : null;
  const muMoon = moon ? Math.sin(moon.elevationDeg * DEG_TO_RAD) : 0;
  // A dome of whole rows and columns is lit a row at a time; any other, a vertex at a time.
  if (moonlit && moon && moonAxes && Number.isInteger(rows) && Number.isInteger(columns)) {
    let moonlitBatch = false;
    if (rowsFan) {
      for (let row = 0, at = 0; row < rows; row++) {
        const base = row * columns;
        const dy = dome.directions[base * 3 + 1];
        let count = 0;
        for (let column = 0; column < columns; column++) {
          const index = (base + column) * 3;
          if (dome.directions[index + 1] === dy) batchNus[at + count++] = dome.directions[index] * moonAxes[0] + dy * moonAxes[1] + dome.directions[index + 2] * moonAxes[2];
        }
        batchMus[row] = dy;
        batchCounts[row] = count;
        at += count;
      }
      moonlitBatch = rowsFan(altitude, muMoon, rows, batchMus, batchCounts, batchNus, steps, batchSamples);
    }
    for (let row = 0, first = 0; row < rows; row++) {
      // A row's vertices share its line of sight's height (the same float32 mu);
      // any that does not is sampled on its own.
      const base = row * columns;
      const dy = dome.directions[base * 3 + 1];
      let samples = rowSamples, k = 0;
      if (moonlitBatch) { samples = batchSamples; k = first; first += batchCounts[row]; }
      else {
        let count = 0;
        for (let column = 0; column < columns; column++) {
          const index = (base + column) * 3;
          if (dome.directions[index + 1] === dy) rowNus[count++] = dome.directions[index] * moonAxes[0] + dy * moonAxes[1] + dome.directions[index + 2] * moonAxes[2];
        }
        sampled(dy, muMoon, count);
      }
      for (let column = 0; column < columns; column++) {
        const index = (base + column) * 3;
        const dx = dome.directions[index], vy = dome.directions[index + 1], dz = dome.directions[index + 2];
        let s0, s1, s2;
        if (vy === dy) {
          s0 = samples[k * 3]; s1 = samples[k * 3 + 1]; s2 = samples[k * 3 + 2];
          k++;
        } else {
          atmosphere.radiance(altitude, vy, muMoon, dx * moonAxes[0] + vy * moonAxes[1] + dz * moonAxes[2], steps, sample);
          s0 = sample[0]; s1 = sample[1]; s2 = sample[2];
        }
        moonEvaluations++;
        dome.luminances[index] += s0 * moon.extraterrestrial[0];
        dome.luminances[index + 1] += s1 * moon.extraterrestrial[1];
        dome.luminances[index + 2] += s2 * moon.extraterrestrial[2];
      }
    }
  } else if (moonlit && moon && moonAxes) {
    for (let vertex = 0; vertex < rows * columns; vertex++) {
      const index = vertex * 3;
      const dx = dome.directions[index], dy = dome.directions[index + 1], dz = dome.directions[index + 2];
      atmosphere.radiance(altitude, dy, muMoon, dx * moonAxes[0] + dy * moonAxes[1] + dz * moonAxes[2], steps, sample);
      moonEvaluations++;
      dome.luminances[index] += sample[0] * moon.extraterrestrial[0];
      dome.luminances[index + 1] += sample[1] * moon.extraterrestrial[1];
      dome.luminances[index + 2] += sample[2] * moon.extraterrestrial[2];
    }
  }

  // The Sun's disc: its own luminance over the sky behind it. Its light is
  // spread evenly over the disc; a disc partly below the horizon is dimmer, not cut.
  const discStart = rows * columns;
  const solidAngle = Math.PI * ATMOSPHERE.sunAngularRadius * ATMOSPHERE.sunAngularRadius;
  atmosphere.radiance(altitude, muSun, muSun, 1, steps, sample);
  evaluations++;
  const disc: Rgb = [
    illumination.sunIlluminance[0] / solidAngle + sample[0] * scale,
    illumination.sunIlluminance[1] / solidAngle + sample[1] * scale,
    illumination.sunIlluminance[2] / solidAngle + sample[2] * scale,
  ];
  const tangent = Math.tan(ATMOSPHERE.sunAngularRadius);
  for (let vertex = 0; vertex < SUN_DISC_SEGMENTS; vertex++) {
    const around = (vertex / SUN_DISC_SEGMENTS) * 2 * Math.PI;
    // Offset sideways and up the meridian from (sinSun, muSun, 0).
    const side = Math.sin(around) * tangent;
    const lift = Math.cos(around) * tangent;
    const x = sinSun + lift * -muSun;
    const y = muSun + lift * sinSun;
    const length = Math.hypot(x, y, side);
    const index = (discStart + vertex) * 3;
    dome.directions[index] = x / length; dome.directions[index + 1] = y / length; dome.directions[index + 2] = side / length;
    dome.luminances[index] = disc[0]; dome.luminances[index + 1] = disc[1]; dome.luminances[index + 2] = disc[2];
  }

  fillMoonDisc(dome, atmosphere, illumination, moonlit, steps, () => { evaluations++; });
  dome.evaluations = evaluations + moonEvaluations;
  dome.moonEvaluations = moonEvaluations;
}

/**
 * The Moon's disc, each vertex the light its part of the Moon sends towards
 * the observer, by Lommel-Seeliger reflection of the Sun's light from that
 * part's slope, scaled so the disc's light is the Moon's direct light here;
 * over the sky's light in front of it. Its dark part shows that sky alone,
 * and hides the stars behind it. Without a Moon the disc is folded to a point.
 */
function fillMoonDisc(dome: SkyDomeGeometry, atmosphere: Atmosphere, illumination: SkyIllumination, moonlit: boolean, steps: number, evaluated: () => void): void {
  const start = dome.moonDiscStart;
  const moon = illumination.moon;
  if (!moon) {
    for (let vertex = 0; vertex < MOON_DISC_VERTICES; vertex++) {
      const index = (start + vertex) * 3;
      dome.directions[index] = 0; dome.directions[index + 1] = -1; dome.directions[index + 2] = 0;
      dome.luminances[index] = 0; dome.luminances[index + 1] = 0; dome.luminances[index + 2] = 0;
    }
    return;
  }
  const altitude = Math.max(0, illumination.observer.altitudeMeters);
  const m = toDomeAxes(illumination, moon.direction);
  const sun = toDomeAxes(illumination, moon.view.sunFromMoon);
  // Two directions across the line of sight, and the one back to the observer.
  let a: Vec3 = [-m[2], 0, m[0]];
  const length = Math.hypot(a[0], a[1], a[2]);
  a = length > 1e-6 ? [a[0] / length, a[1] / length, a[2] / length] : [1, 0, 0];
  const b: Vec3 = [m[1] * a[2] - m[2] * a[1], m[2] * a[0] - m[0] * a[2], m[0] * a[1] - m[1] * a[0]];
  const facing: Vec3 = [-m[0], -m[1], -m[2]];
  const sa = dot(sun, a), sb = dot(sun, b), sc = dot(sun, facing);
  const reflection = (u: number, v: number): number => {
    const c = Math.sqrt(Math.max(0, 1 - u * u - v * v));
    return lunarReflection(u * sa + v * sb + c * sc, c);
  };
  // The disc's mean reflection, by area, for the scale that makes its light the Moon's.
  let sum = 0, weight = 0;
  for (let i = 0; i < MOON_MEAN_SAMPLES.radii; i++) {
    const r = (i + 0.5) / MOON_MEAN_SAMPLES.radii;
    for (let j = 0; j < MOON_MEAN_SAMPLES.angles; j++) {
      const angle = ((j + 0.5) / MOON_MEAN_SAMPLES.angles) * 2 * Math.PI;
      sum += r * reflection(r * Math.cos(angle), r * Math.sin(angle));
      weight += r;
    }
  }
  const mean = sum / weight;
  const solidAngle = Math.PI * moon.view.angularRadius * moon.view.angularRadius;
  const peak: Rgb = mean > 1e-9
    ? [moon.directIlluminance[0] / (solidAngle * mean), moon.directIlluminance[1] / (solidAngle * mean), moon.directIlluminance[2] / (solidAngle * mean)]
    : [0, 0, 0];
  // The sky in front of the Moon: sunlit, and moonlit when that is drawn.
  const behind: Rgb = [0, 0, 0];
  const sample: Rgb = [0, 0, 0];
  const muSun = Math.sin(illumination.sunElevationDeg * DEG_TO_RAD);
  const muMoon = m[1];
  const sunAxes = toDomeAxes(illumination, illumination.sunDirection);
  atmosphere.radiance(altitude, muMoon, muSun, dot(m, sunAxes), steps, sample);
  evaluated();
  for (let band = 0; band < 3; band++) behind[band] = sample[band] * illumination.solarIlluminanceLux + illumination.nightLuminance;
  if (moonlit) {
    atmosphere.radiance(altitude, muMoon, muMoon, 1, steps, sample);
    evaluated();
    for (let band = 0; band < 3; band++) behind[band] += sample[band] * moon.extraterrestrial[band];
  }
  const tangent = Math.tan(moon.view.angularRadius);
  for (let vertex = 0; vertex < MOON_DISC_VERTICES; vertex++) {
    let u = 0, v = 0;
    if (vertex > 0) {
      const ringIndex = Math.floor((vertex - 1) / MOON_DISC.segments) + 1;
      const angle = (((vertex - 1) % MOON_DISC.segments) / MOON_DISC.segments) * 2 * Math.PI;
      const r = ringIndex / MOON_DISC.rings;
      u = r * Math.cos(angle);
      v = r * Math.sin(angle);
    }
    let x = m[0] + tangent * (u * a[0] + v * b[0]);
    let y = m[1] + tangent * (u * a[1] + v * b[1]);
    let z = m[2] + tangent * (u * a[2] + v * b[2]);
    const norm = Math.hypot(x, y, z);
    x /= norm; y /= norm; z /= norm;
    const index = (start + vertex) * 3;
    dome.directions[index] = x; dome.directions[index + 1] = y; dome.directions[index + 2] = z;
    const reflected = reflection(u, v);
    for (let band = 0; band < 3; band++) dome.luminances[index + band] = peak[band] * reflected + behind[band];
  }
}
