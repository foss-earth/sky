import { SUN_MAGNITUDE_AT_1_AU } from "./lunarPosition.js";
import { DELTA_T_SECONDS, solarPosition } from "./solarPosition.js";
import { STAR_CATALOGUE_TIERS, type StarCatalogueTierInfo } from "./starCatalogueTiers/manifest.js";

/**
 * The stars: the Bright Star Catalogue's positions, brightness and colour,
 * carried from J2000 to a date by proper motion and precession, and turned
 * with the Earth. Pure TypeScript, no renderer; the catalogue's 145 KB are
 * split into progressive magnitude tiers and loaded only as stars become
 * visible.
 */

export { STAR_CATALOGUE_TIERS, type StarCatalogueTierInfo };

const RAD = Math.PI / 180;
const ARCSEC = RAD / 3600;
const J2000 = 2451545;
/** Decoded hot memory per star across the 6 Float32Arrays (6 × 4 bytes). */
const CATALOGUE_BYTES_PER_STAR = 24;

export interface StarCatalogue {
  count: number;
  /** J2000 right ascension and declination, degrees. */
  raDeg: Float32Array;
  decDeg: Float32Array;
  /** V magnitude and B−V colour index. */
  vmag: Float32Array;
  colourIndex: Float32Array;
  /** Proper motion, arcseconds a year: in right ascension as cos δ × dα/dt, and in declination. */
  pmRaArcsec: Float32Array;
  pmDecArcsec: Float32Array;
}

export interface StarCatalogueTierModule {
  readonly STAR_RECORD_BYTES: number;
  readonly STAR_TIER_RECORDS: string;
}

export type StarTierLoader = (tierIndex: number) => Promise<StarCatalogueTierModule>;

export interface ProgressiveStarCatalogueStatus {
  /** Number of contiguous decoded tiers currently held in hot memory (0..totalTiers). */
  readonly loadedTiers: number;
  /** Total number of progressive catalogue tiers. */
  readonly totalTiers: number;
  /** Number of stars currently held in the assembled hot catalogue. */
  readonly loadedStars: number;
  /** Faintest V magnitude covered by currently loaded tiers, or `-Infinity` if none loaded. */
  readonly loadedMaxMagnitude: number;
  /** Highest tier count currently in flight (0 when idle). */
  readonly loadingTiers: number;
  /** Whether any tier dynamic import is currently in flight. */
  readonly loading: boolean;
  /** Hot JS typed-array bytes held for decoded catalogue data. */
  readonly hotBytes: number;
}

export interface ProgressiveStarCatalogueOptions {
  /** Custom tier module loader; defaults to code-split dynamic ESM imports. */
  loadTier?: StarTierLoader;
  /** Invoked whenever the assembled hot catalogue grows or is trimmed. */
  onChange?: (catalogue: StarCatalogue | null, status: ProgressiveStarCatalogueStatus) => void;
}

export interface ProgressiveStarCatalogue {
  /** Current assembled hot catalogue for contiguous loaded tiers, or `null` if 0 tiers loaded. */
  getCatalogue(): StarCatalogue | null;
  /** Snapshot of loaded tiers, in-flight downloads, and hot JS array bytes. */
  getStatus(): ProgressiveStarCatalogueStatus;
  /**
   * Dynamically imports only the tiers whose brightest star is `<= maxMagnitude`
   * that are not already loaded, assembling the contiguous prefix.
   */
  ensureForMagnitude(maxMagnitude: number): Promise<StarCatalogue | null>;
  /**
   * Releases decoded faint tiers whose brightest star is `> maxMagnitude` from
   * hot JS memory (and cancels/ignores any in-flight imports for them), shrinking
   * the assembled `StarCatalogue` to compact typed arrays (or `null` when 0 tiers remain).
   * Returns `true` if any hot tier or in-flight request was released.
   */
  trimToMagnitude(maxMagnitude: number): boolean;
  /** Releases all decoded hot arrays and ignores any remaining in-flight loads. */
  dispose(): void;
}

/** An empty star catalogue holding zero stars and zero hot typed-array bytes. */
export function emptyStarCatalogue(): StarCatalogue {
  return {
    count: 0,
    raDeg: new Float32Array(0),
    decDeg: new Float32Array(0),
    vmag: new Float32Array(0),
    colourIndex: new Float32Array(0),
    pmRaArcsec: new Float32Array(0),
    pmDecArcsec: new Float32Array(0),
  };
}

/** Reads the packed records of src/starCatalogue.ts or a single tier module. */
export function decodeStarCatalogue(base64: string, recordBytes: number): StarCatalogue {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  const view = new DataView(bytes.buffer);
  const count = Math.floor(bytes.length / recordBytes);
  const catalogue: StarCatalogue = {
    count,
    raDeg: new Float32Array(count),
    decDeg: new Float32Array(count),
    vmag: new Float32Array(count),
    colourIndex: new Float32Array(count),
    pmRaArcsec: new Float32Array(count),
    pmDecArcsec: new Float32Array(count),
  };
  for (let star = 0; star < count; star++) {
    const at = star * recordBytes;
    catalogue.raDeg[star] = view.getFloat32(at, true);
    catalogue.decDeg[star] = view.getFloat32(at + 4, true);
    catalogue.vmag[star] = view.getInt16(at + 8, true) / 100;
    catalogue.colourIndex[star] = view.getInt16(at + 10, true) / 1000;
    catalogue.pmRaArcsec[star] = view.getInt16(at + 12, true) / 1000;
    catalogue.pmDecArcsec[star] = view.getInt16(at + 14, true) / 1000;
  }
  return catalogue;
}

/** Static-specifier dynamic imports so Vite/ESM code-splits each magnitude tier into its own chunk. */
function importStarTier(tierIndex: number): Promise<StarCatalogueTierModule> {
  switch (tierIndex) {
    case 0: return import("./starCatalogueTiers/tier0.js");
    case 1: return import("./starCatalogueTiers/tier1.js");
    case 2: return import("./starCatalogueTiers/tier2.js");
    default: return Promise.reject(new RangeError(`Unknown star catalogue tier: ${tierIndex}`));
  }
}

function mergeStarCatalogues(parts: readonly StarCatalogue[]): StarCatalogue {
  if (parts.length === 0) return emptyStarCatalogue();
  if (parts.length === 1) return parts[0];
  let total = 0;
  for (const part of parts) total += part.count;
  const merged: StarCatalogue = {
    count: total,
    raDeg: new Float32Array(total),
    decDeg: new Float32Array(total),
    vmag: new Float32Array(total),
    colourIndex: new Float32Array(total),
    pmRaArcsec: new Float32Array(total),
    pmDecArcsec: new Float32Array(total),
  };
  let offset = 0;
  for (const part of parts) {
    merged.raDeg.set(part.raDeg, offset);
    merged.decDeg.set(part.decDeg, offset);
    merged.vmag.set(part.vmag, offset);
    merged.colourIndex.set(part.colourIndex, offset);
    merged.pmRaArcsec.set(part.pmRaArcsec, offset);
    merged.pmDecArcsec.set(part.pmDecArcsec, offset);
    offset += part.count;
  }
  return merged;
}

/** Copies the prefix `0..count-1` into compact independent typed arrays so larger backing buffers can be GC'd. */
function sliceStarCatalogue(catalogue: StarCatalogue, count: number): StarCatalogue {
  if (count <= 0) return emptyStarCatalogue();
  if (count >= catalogue.count) return catalogue;
  return {
    count,
    raDeg: catalogue.raDeg.slice(0, count),
    decDeg: catalogue.decDeg.slice(0, count),
    vmag: catalogue.vmag.slice(0, count),
    colourIndex: catalogue.colourIndex.slice(0, count),
    pmRaArcsec: catalogue.pmRaArcsec.slice(0, count),
    pmDecArcsec: catalogue.pmDecArcsec.slice(0, count),
  };
}

/**
 * Number of progressive catalogue tiers whose brightest star is at or brighter
 * than `maxMagnitude`. Returns `0` when no star in the catalogue can show.
 */
export function requiredStarTierCount(maxMagnitude: number): number {
  if (!Number.isFinite(maxMagnitude)) return maxMagnitude === Infinity ? STAR_CATALOGUE_TIERS.length : 0;
  let needed = 0;
  for (const tier of STAR_CATALOGUE_TIERS) {
    if (tier.minMagnitude <= maxMagnitude) needed++;
    else break;
  }
  return needed;
}

/**
 * Dynamically imports only the tiers whose brightest star is `<= maxMagnitude`
 * and returns an assembled `StarCatalogue` containing that prefix. Returns an
 * empty `StarCatalogue` without importing any tier when `maxMagnitude` is
 * brighter than the brightest star.
 */
export async function loadStarCatalogueForMagnitude(
  maxMagnitude: number,
  loadTier: StarTierLoader = importStarTier,
): Promise<StarCatalogue> {
  const needed = requiredStarTierCount(maxMagnitude);
  if (needed === 0) return emptyStarCatalogue();
  const modules = await Promise.all(Array.from({ length: needed }, (_, index) => loadTier(index)));
  return mergeStarCatalogues(modules.map(module => decodeStarCatalogue(module.STAR_TIER_RECORDS, module.STAR_RECORD_BYTES)));
}

/**
 * Stateful progressive star catalogue manager: fetches only magnitude tiers
 * needed for the current exposure, incrementally assembles contiguous prefixes
 * as tiers arrive, and releases decoded faint tiers from hot JS memory when
 * exposure brightens.
 */
export function createProgressiveStarCatalogue(options: ProgressiveStarCatalogueOptions = {}): ProgressiveStarCatalogue {
  const loadTier = options.loadTier ?? importStarTier;
  const tierGenerations = STAR_CATALOGUE_TIERS.map(() => 0);
  const pendingDecoded = new Map<number, StarCatalogue>();
  const inFlight = new Map<number, { generation: number; promise: Promise<void> }>();
  let loadedTiers = 0;
  let assembled: StarCatalogue | null = null;
  let disposed = false;

  function hotBytes(): number {
    let stars = assembled?.count ?? 0;
    for (const part of pendingDecoded.values()) stars += part.count;
    return stars * CATALOGUE_BYTES_PER_STAR;
  }

  function getStatus(): ProgressiveStarCatalogueStatus {
    let loadingTiers = 0;
    for (const tier of inFlight.keys()) loadingTiers = Math.max(loadingTiers, tier + 1);
    return {
      loadedTiers,
      totalTiers: STAR_CATALOGUE_TIERS.length,
      loadedStars: assembled?.count ?? 0,
      loadedMaxMagnitude: loadedTiers > 0 ? STAR_CATALOGUE_TIERS[loadedTiers - 1].maxMagnitude : -Infinity,
      loadingTiers,
      loading: inFlight.size > 0,
      hotBytes: hotBytes(),
    };
  }

  function absorbContiguous(): boolean {
    if (!pendingDecoded.has(loadedTiers)) return false;
    const parts: StarCatalogue[] = assembled ? [assembled] : [];
    while (pendingDecoded.has(loadedTiers)) {
      parts.push(pendingDecoded.get(loadedTiers)!);
      pendingDecoded.delete(loadedTiers);
      loadedTiers++;
    }
    assembled = mergeStarCatalogues(parts);
    return true;
  }

  function ensureTier(tierIndex: number): Promise<void> {
    if (tierIndex < loadedTiers || pendingDecoded.has(tierIndex)) return Promise.resolve();
    const existing = inFlight.get(tierIndex);
    if (existing) return existing.promise;
    const generation = tierGenerations[tierIndex];
    const promise = loadTier(tierIndex).then(
      module => {
        if (inFlight.get(tierIndex)?.generation === generation) inFlight.delete(tierIndex);
        if (disposed || tierGenerations[tierIndex] !== generation || tierIndex < loadedTiers) return;
        pendingDecoded.set(tierIndex, decodeStarCatalogue(module.STAR_TIER_RECORDS, module.STAR_RECORD_BYTES));
        if (absorbContiguous()) options.onChange?.(assembled, getStatus());
      },
      error => {
        if (inFlight.get(tierIndex)?.generation === generation) inFlight.delete(tierIndex);
        if (disposed || tierGenerations[tierIndex] !== generation) return;
        throw error;
      },
    );
    inFlight.set(tierIndex, { generation, promise });
    return promise;
  }

  return {
    getCatalogue: () => assembled,
    getStatus,
    async ensureForMagnitude(maxMagnitude: number): Promise<StarCatalogue | null> {
      if (disposed) return null;
      const needed = requiredStarTierCount(maxMagnitude);
      if (needed <= loadedTiers) return assembled;
      const waits: Array<Promise<void>> = [];
      for (let tier = loadedTiers; tier < needed; tier++) waits.push(ensureTier(tier));
      await Promise.all(waits);
      return disposed ? null : assembled;
    },
    trimToMagnitude(maxMagnitude: number): boolean {
      if (disposed) return false;
      const keepTiers = requiredStarTierCount(maxMagnitude);
      let released = loadedTiers > keepTiers;
      for (let tier = keepTiers; tier < STAR_CATALOGUE_TIERS.length; tier++) {
        if (inFlight.delete(tier)) {
          tierGenerations[tier]++;
          released = true;
        }
        if (pendingDecoded.delete(tier)) {
          tierGenerations[tier]++;
          released = true;
        }
      }
      if (!released) return false;
      if (loadedTiers > keepTiers) {
        for (let tier = keepTiers; tier < loadedTiers; tier++) tierGenerations[tier]++;
        if (keepTiers === 0) {
          assembled = null;
          loadedTiers = 0;
        } else {
          const keepCount = STAR_CATALOGUE_TIERS[keepTiers - 1].cumulativeCount;
          assembled = assembled ? sliceStarCatalogue(assembled, Math.min(assembled.count, keepCount)) : null;
          loadedTiers = keepTiers;
        }
        options.onChange?.(assembled, getStatus());
      }
      return true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (let tier = 0; tier < tierGenerations.length; tier++) tierGenerations[tier]++;
      inFlight.clear();
      pendingDecoded.clear();
      assembled = null;
      loadedTiers = 0;
    },
  };
}

let loading: Promise<StarCatalogue> | null = null;

/** The full catalogue, decoded once; the first call fetches its tier modules. */
export function loadStarCatalogue(): Promise<StarCatalogue> {
  loading ??= loadStarCatalogueForMagnitude(Infinity).catch(error => {
    loading = null;
    throw error;
  });
  return loading;
}

/** A star's illuminance above the air, lux: its magnitude against the Sun's, at the Sun's illuminance at 1 AU. */
export function starIlluminanceLux(vmag: number, solarIlluminanceAt1AuLux: number): number {
  return solarIlluminanceAt1AuLux * 10 ** (-0.4 * (vmag - SUN_MAGNITUDE_AT_1_AU));
}

/** A star's effective temperature from its B−V colour, K (Ballesteros, EPL 97, 2012). */
export function colourTemperatureK(colourIndex: number): number {
  return 4600 * (1 / (0.92 * colourIndex + 1.7) + 1 / (0.92 * colourIndex + 0.62));
}

/** The bands' wavelengths, m: the atmosphere model's red, green and blue. */
const BANDS_M = [680e-9, 550e-9, 440e-9] as const;
/** The second radiation constant, h c / k, m K. */
const PLANCK_C2 = 1.438777e-2;

function planckBands(temperatureK: number): [number, number, number] {
  return BANDS_M.map(lambda => 1 / (lambda ** 5 * Math.expm1(PLANCK_C2 / (lambda * temperatureK)))) as [number, number, number];
}

/** The Sun's B−V, the colour the model's light is white at. */
const SUN_COLOUR_INDEX = 0.65;
const SUN_BANDS = planckBands(colourTemperatureK(SUN_COLOUR_INDEX));

/**
 * The colour of a black body at a temperature in the model's three bands,
 * relative to sunlight, which the model draws white, and scaled to keep its
 * luminance: its spectrum sampled at each band's wavelength. A lamp's
 * correlated colour temperature gives its colour this way.
 */
export function blackBodyTint(temperatureK: number): [number, number, number] {
  const bands = planckBands(temperatureK);
  const raw = [bands[0] / SUN_BANDS[0], bands[1] / SUN_BANDS[1], bands[2] / SUN_BANDS[2]];
  const luminance = 0.2126 * raw[0] + 0.7152 * raw[1] + 0.0722 * raw[2];
  return [raw[0] / luminance, raw[1] / luminance, raw[2] / luminance];
}

/** A star's colour: a black body at the star's temperature (`blackBodyTint`). */
export function starTint(colourIndex: number): [number, number, number] {
  return blackBodyTint(colourTemperatureK(colourIndex));
}

/** Row-major 3 × 3. */
export type Matrix3 = [number, number, number, number, number, number, number, number, number];

const multiply = (a: Matrix3, b: Matrix3): Matrix3 => [
  a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
  a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
  a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
];
/** A frame turned by an angle about its z axis: the coordinates of a fixed vector in the turned frame. */
const turnZ = (angle: number): Matrix3 => [Math.cos(angle), Math.sin(angle), 0, -Math.sin(angle), Math.cos(angle), 0, 0, 0, 1];
const turnY = (angle: number): Matrix3 => [Math.cos(angle), 0, -Math.sin(angle), 0, 1, 0, Math.sin(angle), 0, Math.cos(angle)];

/**
 * Precession from the mean equator and equinox of J2000 to those of a date,
 * by the IAU 1976 angles (Lieske 1977; Meeus 21.3), for a Julian ephemeris
 * day. Within an arcsecond for a few centuries either side of 2000.
 */
export function precessionMatrix(julianEphemerisDay: number): Matrix3 {
  const t = (julianEphemerisDay - J2000) / 36525;
  const zeta = (2306.2181 * t + 0.30188 * t * t + 0.017998 * t ** 3) * ARCSEC;
  const z = (2306.2181 * t + 1.09468 * t * t + 0.018203 * t ** 3) * ARCSEC;
  const theta = (2004.3109 * t - 0.42665 * t * t - 0.041833 * t ** 3) * ARCSEC;
  return multiply(turnZ(-z), multiply(turnY(theta), turnZ(-zeta)));
}

/**
 * Takes directions in the J2000 equatorial frame to Earth-centred,
 * Earth-fixed ones at an instant: precession to the date, then the Earth's
 * turn by Greenwich apparent sidereal time. Nutation's own shift of the
 * stars, under 20″, is left out.
 */
export function celestialToEcefMatrix(utcMs: number, deltaTSeconds: number = DELTA_T_SECONDS): Matrix3 {
  const sun = solarPosition({ utcMs, latDeg: 0, lonDeg: 0, deltaTSeconds });
  return multiply(turnZ(sun.greenwichSiderealDeg * RAD), precessionMatrix(sun.julianDay + deltaTSeconds / 86400));
}

export function applyMatrix3(matrix: Matrix3, x: number, y: number, z: number): [number, number, number] {
  return [
    matrix[0] * x + matrix[1] * y + matrix[2] * z,
    matrix[3] * x + matrix[4] * y + matrix[5] * z,
    matrix[6] * x + matrix[7] * y + matrix[8] * z,
  ];
}

/** A star's J2000-frame right ascension and declination at a time from J2000, degrees, its proper motion applied. */
export function starPlaceDeg(catalogue: StarCatalogue, star: number, yearsFromJ2000: number): [number, number] {
  const dec = catalogue.decDeg[star] + (catalogue.pmDecArcsec[star] * yearsFromJ2000) / 3600;
  const cosine = Math.max(1e-6, Math.cos(catalogue.decDeg[star] * RAD));
  const ra = catalogue.raDeg[star] + (catalogue.pmRaArcsec[star] * yearsFromJ2000) / 3600 / cosine;
  return [ra, Math.max(-90, Math.min(90, dec))];
}

/** Unit vectors in the J2000 equatorial frame, three floats a star, for the stars up to a magnitude, which come first. */
export function starDirections(catalogue: StarCatalogue, yearsFromJ2000: number, limitingMagnitude: number): Float32Array {
  let count = 0;
  while (count < catalogue.count && catalogue.vmag[count] <= limitingMagnitude) count++;
  const directions = new Float32Array(count * 3);
  for (let star = 0; star < count; star++) {
    const [ra, dec] = starPlaceDeg(catalogue, star, yearsFromJ2000);
    const cosDec = Math.cos(dec * RAD);
    directions[star * 3] = cosDec * Math.cos(ra * RAD);
    directions[star * 3 + 1] = cosDec * Math.sin(ra * RAD);
    directions[star * 3 + 2] = Math.sin(dec * RAD);
  }
  return directions;
}

/** Years from J2000 at an instant: what proper motion is applied for. */
export function yearsFromJ2000(utcMs: number): number {
  return (utcMs / 86_400_000 + 2440587.5 - J2000) / 365.25;
}
