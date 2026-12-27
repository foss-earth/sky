import { dayLengthsHours } from "../solarDay.js";
import { solarEphemeris } from "../solarPosition.js";
import { DEG_TO_RAD } from "../units.js";

/** Both rings use one continuous gradient. The transparent SVG tracks above
 * them own all input, marks and focus, even where daylight narrows to zero. */
export function createRingSurface(dial: HTMLElement): HTMLElement {
  const surface = dial.ownerDocument.createElement("div");
  surface.className = "foss-earth-date-time__surface";
  surface.setAttribute("aria-hidden", "true");
  dial.prepend(surface);
  return surface;
}

type Palette = readonly [number, number, number, number][];
const rgb = (r: number, g: number, b: number) => `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;

// Snow white at peak winter, weathered dead-leaf grey-brown, autumn brown,
// copper-ochre and birch yellow around the equinoxes, to summer foliage green.
// Use the very same day-length scale for the ribbon and its key.
const leaves: Palette = [
  [0.00, 250, 252, 255],
  [0.08, 224, 222, 216],
  [0.18, 164, 152, 138],
  [0.30, 134, 106, 80],
  [0.42, 158, 98, 46],
  [0.54, 202, 130, 40],
  [0.66, 236, 178, 48],
  [0.76, 228, 204, 62],
  [0.85, 148, 186, 56],
  [0.93, 72, 166, 60],
  [1.00, 30, 148, 68],
];
export const DAYLIGHT_GRADIENT = `linear-gradient(90deg, ${leaves.map(([t, r, g, b]) => `${rgb(r, g, b)} ${t * 100}%`).join(",")})`;

// Solar elevation in degrees, sampled from a Minneapolis sunset recorded in
// FOSS Earth's physical sky (starlit night through twilight indigo, mauve,
// rose-terracotta, fiery coral-orange and golden hour to clear Rayleigh sky blue).
const sky: Palette = [
  [-24, 9, 12, 22],
  [-16, 15, 16, 28],
  [-12, 32, 27, 46],
  [-9, 72, 58, 82],
  [-6, 128, 94, 116],
  [-3.5, 184, 118, 94],
  [-2, 218, 118, 76],
  [-0.8, 248, 136, 80],
  [0, 255, 156, 80],
  [1.8, 255, 186, 94],
  [4.5, 255, 216, 130],
  [8, 255, 234, 168],
  [13, 234, 224, 202],
  [20, 168, 196, 226],
  [32, 106, 156, 216],
  [55, 68, 124, 202],
  [90, 46, 102, 188],
];

function sample(palette: Palette, value: number): string {
  for (let i = 1; i < palette.length; i++) {
    const [hi, r, g, b] = palette[i];
    if (value > hi) continue;
    const [lo, r0, g0, b0] = palette[i - 1];
    const t = Math.max(0, (value - lo) / (hi - lo));
    return rgb(r0 + (r - r0) * t, g0 + (g - g0) * t, b0 + (b - b0) * t);
  }
  const [, r, g, b] = palette[palette.length - 1];
  return rgb(r, g, b);
}

/** Map each hue to the hour angle at which the Sun reaches its elevation.
 * The two ends meet at solar noon, including on polar days and nights. */
export function timeGradient(noonTurn: number, noonUtcMs: number, latDeg: number): string {
  const latitude = latDeg * DEG_TO_RAD;
  const declination = solarEphemeris(noonUtcMs).declinationDeg * DEG_TO_RAD;
  const offset = Math.sin(latitude) * Math.sin(declination);
  const amplitude = Math.cos(latitude) * Math.cos(declination);
  const elevation = (sine: number) => Math.asin(Math.max(-1, Math.min(1, sine))) / DEG_TO_RAD;
  const high = elevation(offset + amplitude), low = elevation(offset - amplitude);
  // Let short winter days reach blue too. When the Sun only grazes the
  // horizon keep its warm glow, even at the highest point of its arc.
  const scale = Math.min(1, Math.max(0.32, high / 32));
  const colour = (angle: number) => sample(sky, angle > 0 ? angle / scale : angle);
  const afternoon = [colour(high)], morning = [colour(high)];
  for (let i = sky.length - 1; i >= 0; i--) {
    const [stop, r, g, b] = sky[i];
    const angle = stop > 0 ? stop * scale : stop;
    if (angle >= high || angle <= low) continue;
    const cosine = (Math.sin(angle * DEG_TO_RAD) - offset) / amplitude;
    const turn = Math.acos(Math.max(-1, Math.min(1, cosine))) / (2 * Math.PI);
    afternoon.push(`${rgb(r, g, b)} ${turn.toFixed(6)}turn`);
    morning.push(`${rgb(r, g, b)} ${(1 - turn).toFixed(6)}turn`);
  }
  return `conic-gradient(from ${noonTurn}turn, ${afternoon.join(",")},${colour(low)} 0.5turn,${morning.reverse().join(",")})`;
}

// The shared dial's 140-unit viewBox puts the track 46 units from the centre.
const RADIUS = 46;
const HALF_WIDTH = 8;
const point = (angle: number, radius: number): string => {
  const x = 50 + 100 / 140 * radius * Math.sin(angle);
  const y = 50 - 100 / 140 * radius * Math.cos(angle);
  return `${x.toFixed(3)}% ${y.toFixed(3)}%`;
};

/** The brighter central ribbon occupies daylight / 24 of the track at
 * each date. Colour follows the local extremes, with a minimum span to
 * avoid exaggerating a few minutes of seasonal variation at the equator. */
export function yearSurface(year: number, latDeg: number, januaryTurn: number) {
  const hours = dayLengthsHours(year, latDeg, 144);
  const middle = (Math.min(...hours) + Math.max(...hours)) / 2;
  const min = Math.min(middle - 0.25, ...hours);
  const max = Math.max(middle + 0.25, ...hours);
  const colours: string[] = [], inner: string[] = [], outer: string[] = [];
  for (let i = 0; i <= hours.length; i++) {
    const length = hours[i % hours.length];
    const angle = (januaryTurn + i / hours.length) * 2 * Math.PI;
    const width = HALF_WIDTH * length / 24;
    outer.push(point(angle, RADIUS + width));
    inner.push(point(angle, RADIUS - width));
    colours.push(sample(leaves, (length - min) / (max - min)));
  }
  return {
    min, max,
    gradient: `conic-gradient(from ${januaryTurn}turn, ${colours.join(",")})`,
    stream: `polygon(evenodd, ${outer.join(",")},${inner.reverse().join(",")})`,
  };
}
