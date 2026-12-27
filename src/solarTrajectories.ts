import { DAY_MS, solarClockMs, solarDayStartMs, utcForSolarClockMs } from "./solarDay.js";
import { solarEphemeris, sunDirectionFrom, type SolarEphemeris } from "./solarPosition.js";
import { horizonDipDeg, placeInSky, type SkyObserver, type Vec3 } from "./skyState.js";
import { civilClockMs, utcForCivilClockMs, type SkyTimePreview } from "./time.js";
import { DEG_TO_RAD } from "./units.js";

type Zone = SkyTimePreview["zoneAt"];
export interface SunTrajectories { time: Vec3[][]; date: Vec3[][] }

const STEP = 3 * DAY_MS;
const TAU = Math.PI * 2;
const interpolate = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Noon samples remove the daily rotation before interpolation. Only the
 * slow seasonal change in declination, distance and equation of time remains.
 * Restoring the rotation gives both paths without hundreds of SPA calls per frame. */
function yearTable(first: number, end: number, zone: Zone) {
  const start = first - 2 * STEP + DAY_MS / 2;
  const samples = Array.from({ length: Math.ceil((end - start) / STEP) + 3 }, (_, i) => {
    const ms = start + i * STEP;
    return { sun: solarEphemeris(ms), offset: zone?.(ms).offsetMinutes ?? 0 };
  });
  const at = (ms: number): SolarEphemeris => {
    const index = Math.floor((ms - start) / STEP);
    const a = samples[index].sun, b = samples[index + 1].sun;
    const t = (ms - a.utcMs) / STEP;
    const declinationDeg = interpolate(a.declinationDeg, b.declinationDeg, t);
    const subsolarLonDeg = interpolate(a.subsolarLonDeg, b.subsolarLonDeg, t) - 360 * ((ms - a.utcMs) / DAY_MS);
    const lon = subsolarLonDeg * DEG_TO_RAD, lat = declinationDeg * DEG_TO_RAD;
    return {
      utcMs: ms, declinationDeg, subsolarLonDeg, radiusVectorAu: interpolate(a.radiusVectorAu, b.radiusVectorAu, t),
      distanceMeters: interpolate(a.distanceMeters, b.distanceMeters, t),
      sunEcef: [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)],
    };
  };
  const civilUtc = (clock: number): number => {
    const i = Math.round((clock - start) / STEP);
    const offset = samples[i].offset;
    // Only days near an offset transition need the fold/gap resolver.
    if (samples[i - 1].offset !== offset || samples[i + 1].offset !== offset) return utcForCivilClockMs(clock, zone!);
    return clock - offset * 60_000;
  };
  return { first, end, zone, at, civilUtc };
}

/** Clip to the curved Earth's horizon, keeping partial segments up to the limb.
 * A civil clock change splits the annual track instead of drawing a false chord. */
function visiblePaths(samples: SolarEphemeris[], observer: SkyObserver): Vec3[][] {
  const paths: Vec3[][] = [];
  const dip = horizonDipDeg(observer.altitudeMeters);
  let previous: Vec3 | undefined;
  let previousHeight = 0;
  let path: Vec3[] = [];
  for (const sample of samples) {
    const point = placeInSky(sunDirectionFrom(sample, ...observer.ecef), observer);
    const direction = point.direction;
    const height = point.elevationDeg + dip;
    if (previous && previous[0] * direction[0] + previous[1] * direction[1] + previous[2] * direction[2] < Math.cos(4 * DEG_TO_RAD)) {
      previous = undefined;
      path = [];
    }
    if (previous && (previousHeight < 0) !== (height < 0)) {
      const share = previousHeight / (previousHeight - height);
      const crossing = previous.map((v, i) => interpolate(v, direction[i], share)) as Vec3;
      const length = Math.hypot(...crossing);
      path.push([crossing[0] / length, crossing[1] / length, crossing[2] / length]);
    }
    if (height >= 0) path.push(direction);
    if (path.length === 2) paths.push(path);
    if (height < 0) path = [];
    previous = direction;
    previousHeight = height;
  }
  return paths;
}

/** Keep one year's solar table for an adjustment. Civil time follows local
 * daylight saving. At a fixed solar hour the year traces one meridian twice,
 * so draw it once from the December to the June solstice to preserve dashes. */
export function createSolarTrajectories() {
  let table: ReturnType<typeof yearTable> | undefined;
  return (utcMs: number, observer: SkyObserver, zone: Zone): SunTrajectories => {
    const clock = zone ? civilClockMs(utcMs, zone) : solarClockMs(utcMs, observer.lonDeg);
    const day = solarDayStartMs(clock);
    if (!table || clock < table.first || clock >= table.end || table.zone !== zone) {
      const first = new Date(day);
      first.setUTCMonth(0, 1);
      const end = new Date(first);
      end.setUTCFullYear(first.getUTCFullYear() + 1);
      table = yearTable(first.getTime(), end.getTime(), zone);
    }
    const midnight = (ms: number) => zone ? table!.civilUtc(ms) : utcForSolarClockMs(ms, observer.lonDeg);
    const start = midnight(day), finish = midnight(day + DAY_MS);
    const daily: SolarEphemeris[] = [];
    const annual: SolarEphemeris[] = [];
    for (let i = 0; i <= 192; i++) daily.push(table.at(interpolate(start, finish, i / 192)));
    if (zone) {
      for (let date = table.first; date < table.end; date += STEP) {
        annual.push(table.at(table.civilUtc(date + (clock - day))));
      }
      annual.push(table.at(table.civilUtc(table.end + (clock - day))));
    } else {
      // The common hour angle fixes longitude on the celestial sphere.
      const longitude = observer.lonDeg * DEG_TO_RAD + (0.5 - (clock - day) / DAY_MS) * TAU;
      const sample = table.at(utcMs);
      const tilt = 23.44 * DEG_TO_RAD;
      for (let i = 0; i <= 64; i++) {
        const lat = interpolate(-tilt, tilt, i / 64);
        annual.push({ ...sample, sunEcef: [Math.cos(lat) * Math.cos(longitude), Math.cos(lat) * Math.sin(longitude), Math.sin(lat)] });
      }
    }
    return { time: visiblePaths(daily, observer), date: visiblePaths(annual, observer) };
  };
}
