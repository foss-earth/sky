import { Color3, Constants, Material, MaterialPluginBase, Matrix, Mesh, Quaternion, RawTexture, ShaderLanguage, StandardMaterial, Texture, Vector3, VertexBuffer, type Scene } from "@babylonjs/core";
import type { Atmosphere, Rgb } from "../atmosphere.js";
import type { SkyObserver } from "../skyState.js";
import type { StarAtmosphereResult } from "../starAtmosphere.js";
import { starDirections, starIlluminanceLux, starTint, type Matrix3, type StarCatalogue } from "../stars.js";
import { DISPLAY_GAMMA } from "../units.js";
import { cleanupAll } from "./cleanup.js";

/** Pin stars to the far plane using the scene's own projection, avoiding `ignoreCameraMaxZ` mid-draw projection rebuilds. */
class StarFieldDepth extends MaterialPluginBase {
  constructor(material: StandardMaterial) {
    super(material, "StarFieldDepth", 100, undefined, true, true);
  }

  override isCompatible(language: ShaderLanguage): boolean {
    return language === ShaderLanguage.GLSL || language === ShaderLanguage.WGSL;
  }

  override getCustomCode(shaderType: string, language = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "vertex") return null;
    const position = language === ShaderLanguage.WGSL ? "vertexOutputs.position" : "gl_Position";
    return { CUSTOM_VERTEX_MAIN_END: `
      #ifdef USE_REVERSE_DEPTHBUFFER
        #ifdef IS_NDC_HALF_ZRANGE
          ${position}.z = 0.0;
        #else
          ${position}.z = -${position}.w;
        #endif
      #else
        ${position}.z = ${position}.w;
      #endif
    ` };
  }
}

/** The stars' radius, m: the dome's, past every far plane. */
const STAR_RADIUS_METERS = 1e10;
/** The texture each star's light is spread over: a Gaussian across a square, sides in texels and its width in half-sides. */
const STAR_IMAGE = { texels: 32, sigma: 0.4 } as const;
/**
 * A star's square is redrawn for a new field of view or render height only
 * when a pixel's angle has changed by more than this share: nothing seen
 * changes for less.
 */
const PIXEL_ANGLE_TOLERANCE = 0.01;
/**
 * The field is drawn only while its brightest star reaches this share of the
 * display's white: below it, after encoding, no star is a step above black.
 */
const VISIBLE_SHARE = 1 / 1024;
/**
 * No star gives more light than this in any band: Sirius, the catalogue's
 * brightest at V −1.46, with twice its light allowed for a star's colour, more
 * than any star's tint gives a band. For asking whether any star could show
 * before the catalogue is loaded.
 */
const BRIGHTEST_STAR = { magnitude: -1.46, tintHeadroom: 2 } as const;
/**
 * Faint-star fade headroom below `visibleStarMagnitudeLimit`, magnitudes.
 * Because `VISIBLE_SHARE = 1/1024` encodes to `(1/1024)^(1/2.2) ≈ 11/255` in
 * 8-bit colour, keeping 2 magnitudes of fade headroom (~4.7/255) avoids abrupt
 * pop-in as exposure ramps while still pruning >95% of faint stars in bright
 * twilight and releasing 100% of buffers once `!starsCouldShow(view)`.
 */
export const STAR_FADE_HEADROOM_MAG = 2;
/** Quantization step for active hot-buffer magnitude limits, magnitudes. */
const MAGNITUDE_QUANTUM = 0.5;
/** Extra brightening beyond one quantum before shrinking hot buffers, magnitudes. */
const SHRINK_HYSTERESIS_MAG = 0.5;
/** GPU vertex + index buffer bytes per active star quad (pos 48 + col 64 + uv 32 + idx 24). */
export const STAR_GPU_BYTES_PER_STAR = (12 + 16 + 8 + 6) * 4;

export interface StarFieldView {
  catalogue: StarCatalogue;
  /** J2000 directions to the Earth's axes at the instant shown. */
  toEcef: Matrix3;
  /** Years from J2000, for proper motion. */
  years: number;
  observer: SkyObserver;
  atmosphere: Atmosphere;
  /** Samples for exactly this catalogue selection, matrix, observer and atmosphere; absent uses the synchronous reference. */
  atmosphereBatch?: StarAtmosphereResult | null;
  /** The Sun's illuminance above the air at 1 AU, lux: the scale of magnitudes. */
  solarIlluminanceAt1AuLux: number;
  /** One over the white luminance: what a luminance is multiplied by to reach the scene. */
  scale: number;
  /** Takes a direction in the Earth's axes into the scene's, normalized. Omit to build ECEF vertices and orient the mesh with `orient(world)`. */
  toScene?: (x: number, y: number, z: number) => Vector3;
  limitingMagnitude: number;
  /** A star's square, px across. */
  sizePx: number;
  /** The angle a pixel spans at the view's centre, radians. */
  pixelAngle: number;
}

/** Photometry inputs needed to compute star visibility without a catalogue. */
export type StarVisibilityView = Pick<StarFieldView, "solarIlluminanceAt1AuLux" | "scale" | "sizePx" | "pixelAngle">;

export interface StarFieldCost {
  /** Active stars currently held in hot CPU/GPU buffers. */
  stars: number;
  /** The last time positions or colours were computed, ms. */
  updateMs: number;
  /** Whether the brightest star shows: the field is drawn only then. */
  visible: boolean;
  /** Where the heading-independent atmosphere samples were evaluated. */
  atmosphere?: "page" | "worker";
  /** Stars currently present in the supplied catalogue. */
  loadedStars?: number;
  /** Hot GPU vertex and index buffer bytes currently allocated for the star mesh. */
  gpuBytes?: number;
  /** Effective magnitude cutoff currently held in hot buffers, or `-Infinity` when released. */
  effectiveMagnitudeLimit?: number;
}

export interface StarField {
  update(view: StarFieldView): StarFieldCost;
  /** Orients the star mesh to the world's linear rotation/reflection without rebuilding or uploading vertex buffers. */
  orient(world: Matrix | null): void;
  /** Scales rendered star brightness on the GPU via emissiveColor without rebuilding or uploading vertex buffers. */
  setExposureScale(scaleRatio: number): void;
  dispose(): void;
}

let builtImage: { data: Uint8Array; mean: number } | null = null;

/** A Gaussian on the texture, display-encoded as the standard material holds colour, and its mean over the square. Built once. */
function starImage(): { data: Uint8Array; mean: number } {
  if (builtImage) return builtImage;
  const { texels, sigma } = STAR_IMAGE;
  const data = new Uint8Array(texels * texels * 4);
  let sum = 0;
  for (let row = 0; row < texels; row++) {
    for (let column = 0; column < texels; column++) {
      const u = ((column + 0.5) / texels) * 2 - 1;
      const v = ((row + 0.5) / texels) * 2 - 1;
      const value = Math.exp(-(u * u + v * v) / (2 * sigma * sigma));
      const encoded = Math.round(value ** (1 / DISPLAY_GAMMA) * 255);
      sum += (encoded / 255) ** DISPLAY_GAMMA;
      const at = (row * texels + column) * 4;
      data[at] = encoded; data[at + 1] = encoded; data[at + 2] = encoded; data[at + 3] = 255;
    }
  }
  builtImage = { data, mean: sum / (texels * texels) };
  return builtImage;
}

/** Exact mean of the display-encoded Gaussian, shared with worker colour requests. */
export function starImageMean(): number { return starImage().mean; }

/**
 * The faintest visual magnitude that could reach `VISIBLE_SHARE` at this
 * exposure and star size, with no atmospheric extinction and `tintHeadroom`
 * allowed for a star's colour. Returns `-Infinity` when `solidAngle <= 0`,
 * `scale <= 0`, or `solarIlluminanceAt1AuLux <= 0`.
 */
export function visibleStarMagnitudeLimit(view: StarVisibilityView): number {
  const solidAngle = (view.sizePx * view.pixelAngle) ** 2;
  if (!(solidAngle > 0) || !(view.scale > 0) || !(view.solarIlluminanceAt1AuLux > 0)) return -Infinity;
  const light = starIlluminanceLux(BRIGHTEST_STAR.magnitude, view.solarIlluminanceAt1AuLux) * BRIGHTEST_STAR.tintHeadroom;
  const ratio = (light * view.scale) / (VISIBLE_SHARE * solidAngle * starImage().mean);
  if (!(ratio > 0)) return -Infinity;
  return BRIGHTEST_STAR.magnitude + 2.5 * Math.log10(ratio);
}

/**
 * Whether any star could show at an exposure and a star size: the brightest
 * there is, with no air in its way, against the least share of white that is
 * drawn. It needs no catalogue, so by day, when none can, none is loaded.
 */
export function starsCouldShow(view: StarVisibilityView): boolean {
  return visibleStarMagnitudeLimit(view) >= BRIGHTEST_STAR.magnitude;
}

/**
 * Resolves the active hot-buffer magnitude cutoff from `limitingMagnitude` and
 * `visibleStarMagnitudeLimit`, quantized in 0.5 mag steps with shrink hysteresis
 * so smooth exposure ramps do not churn GPU buffer allocations every frame.
 */
function resolveActiveLimit(userLimit: number, visibleLimit: number, currentLimit: number): number {
  if (!(visibleLimit >= BRIGHTEST_STAR.magnitude) || !(userLimit >= BRIGHTEST_STAR.magnitude)) {
    return -Infinity;
  }
  const desired = Math.min(userLimit, visibleLimit + STAR_FADE_HEADROOM_MAG);
  const quantized = desired >= userLimit
    ? userLimit
    : Math.min(userLimit, Math.ceil(desired / MAGNITUDE_QUANTUM) * MAGNITUDE_QUANTUM);
  if (!Number.isFinite(currentLimit)) return quantized;
  if (currentLimit > userLimit || quantized > currentLimit) return quantized;
  if (currentLimit - desired >= MAGNITUDE_QUANTUM + SHRINK_HYSTERESIS_MAG) return quantized;
  return currentLimit;
}

function sameMatrix3(a: Matrix3 | null, b: Matrix3): boolean {
  return Boolean(
    a
    && Object.is(a[0], b[0]) && Object.is(a[1], b[1]) && Object.is(a[2], b[2])
    && Object.is(a[3], b[3]) && Object.is(a[4], b[4]) && Object.is(a[5], b[5])
    && Object.is(a[6], b[6]) && Object.is(a[7], b[7]) && Object.is(a[8], b[8]),
  );
}

/**
 * The stars of the catalogue as one mesh of small squares, each the star's
 * light spread over the square's solid angle, dimmed and coloured by the air
 * on its line of sight, and added to the sky behind it. Unlit, as the dome
 * is: no shader of its own. Positions follow the sky's turning and the
 * field of view; colours follow the light and the exposure.
 */
export function createStarField(scene: Scene, options: { clock(): number }): StarField {
  const image = starImage();
  const texture = RawTexture.CreateRGBATexture(image.data, STAR_IMAGE.texels, STAR_IMAGE.texels, scene, false, false, Texture.BILINEAR_SAMPLINGMODE);
  texture.wrapU = Texture.CLAMP_ADDRESSMODE;
  texture.wrapV = Texture.CLAMP_ADDRESSMODE;
  const material = new StandardMaterial("sky-stars-material", scene);
  // Unlit, the standard material shows its emissive colour times the texture and the vertex's colour: white, as the dome's.
  material.disableLighting = true;
  material.diffuseTexture = texture;
  material.emissiveColor = Color3.White();
  material.specularColor = Color3.Black();
  material.backFaceCulling = false;
  material.disableDepthWrite = true;
  material.fogEnabled = false;
  // Light added to what is behind it. The framebuffer holds display-encoded colour, where a plain sum would
  // overstate light on a bright background; a screen blend, a + b - a b, is the sum on a dark one and stays
  // within a few percent of the linear sum's encoding on a bright one.
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;
  material.alphaMode = Constants.ALPHA_SCREENMODE;
  new StarFieldDepth(material);
  const mesh = new Mesh("sky-stars", scene);
  mesh.material = material;
  mesh.infiniteDistance = true;
  mesh.ignoreCameraMaxZ = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.doNotSyncBoundingInfo = true;
  mesh.isPickable = false;
  mesh.applyFog = false;
  mesh.hasVertexAlpha = false;
  mesh.rotationQuaternion = Quaternion.Identity();
  mesh.setEnabled(false);

  let directions: Float32Array | null = null;
  let directionsCatalogue: StarCatalogue | null = null;
  let directionsKey = "";
  let activeLimit = -Infinity;
  let positions = new Float32Array(0);
  let colors = new Float32Array(0);
  let built = 0;
  let disposed = false;
  // What does not change for a star while its catalogue and the Sun's light do not: its tint, and its light above the air.
  let lightOf: { catalogue: StarCatalogue; solarIlluminanceAt1AuLux: number; stars: number } | null = null;
  let tints = new Float64Array(0);
  let lux = new Float64Array(0);
  // Cached ECEF star directions for a fixed (directions, toEcef) pair so orbital updates skip 9,096 matrix-vector multiplies.
  let cachedEcef: Float64Array | null = null;
  let cachedEcefDirections: Float32Array | null = null;
  let cachedEcefM: Matrix3 | null = null;
  // Cached per-star transmittance and peak linear luminance backing `colors`, enabling incremental limb-only color updates.
  let cachedTrans = new Float64Array(0);
  let cachedStarPeak = new Float64Array(0);
  let cachedTransState: {
    atmosphere: Atmosphere;
    directions: Float32Array;
    toEcef: Matrix3;
    altitude: number;
    up0: number;
    up1: number;
    up2: number;
  } | null = null;
  let cachedColorBase: {
    directions: Float32Array;
    catalogue: StarCatalogue;
    solarIlluminanceAt1AuLux: number;
    toValue: number;
  } | null = null;
  let uploadedPositions = false;
  let uploadedColors = false;
  const transmittance: Rgb = [0, 0, 0];
  let colorState: { inputs: number[]; atmosphere: Atmosphere; catalogue: StarCatalogue; directions: Float32Array; batch: StarAtmosphereResult | null; brightest: number } | null = null;
  let positionState: { directions: Float32Array; batchEcef: Float64Array | null; half: number; toEcef: Matrix3 } | null = null;
  const orientX = new Vector3();
  const orientY = new Vector3();
  const orientZ = new Vector3();
  const orientOrthoZ = new Vector3();
  const orientRot = new Matrix();

  function releaseBuffers(): void {
    mesh.setEnabled(false);
    if (built > 0) {
      mesh.geometry?.dispose();
      built = 0;
    }
    activeLimit = -Infinity;
    directions = null;
    directionsCatalogue = null;
    directionsKey = "";
    positions = new Float32Array(0);
    colors = new Float32Array(0);
    tints = new Float64Array(0);
    lux = new Float64Array(0);
    cachedEcef = null;
    cachedEcefDirections = null;
    cachedEcefM = null;
    cachedTrans = new Float64Array(0);
    cachedStarPeak = new Float64Array(0);
    cachedTransState = null;
    cachedColorBase = null;
    uploadedPositions = false;
    uploadedColors = false;
    lightOf = null;
    colorState = null;
    positionState = null;
  }

  function build(count: number): void {
    if (count === 0) {
      releaseBuffers();
      return;
    }
    if (built > 0) mesh.geometry?.dispose();
    positions = new Float32Array(count * 12);
    colors = new Float32Array(count * 16);
    cachedTrans = new Float64Array(count * 3).fill(Number.NaN);
    cachedStarPeak = new Float64Array(count);
    cachedTransState = null;
    cachedColorBase = null;
    uploadedPositions = false;
    uploadedColors = false;
    const uvs = new Float32Array(count * 8);
    const indices = new Uint32Array(count * 6);
    for (let star = 0; star < count; star++) {
      const uv = star * 8;
      uvs[uv + 2] = 1; uvs[uv + 4] = 1; uvs[uv + 5] = 1; uvs[uv + 7] = 1;
      const at = star * 4, index = star * 6;
      indices[index] = at; indices[index + 1] = at + 1; indices[index + 2] = at + 2;
      indices[index + 3] = at; indices[index + 4] = at + 2; indices[index + 5] = at + 3;
      const cAt = star * 16;
      colors[cAt + 3] = 1; colors[cAt + 7] = 1; colors[cAt + 11] = 1; colors[cAt + 15] = 1;
    }
    positionState = null;
    colorState = null;
    mesh.setVerticesData(VertexBuffer.PositionKind, positions, true);
    mesh.setVerticesData(VertexBuffer.ColorKind, colors, true, 4);
    mesh.setVerticesData(VertexBuffer.UVKind, uvs, false);
    mesh.setIndices(indices, count * 4);
    built = count;
  }

  return {
    update(view) {
      if (disposed) return { stars: 0, updateMs: 0, visible: false, loadedStars: 0, gpuBytes: 0, effectiveMagnitudeLimit: -Infinity };
      const started = options.clock();
      const visibleLimit = visibleStarMagnitudeLimit(view);
      const nextLimit = resolveActiveLimit(view.limitingMagnitude, visibleLimit, activeLimit);
      // No star can reach the share drawn at this exposure, whatever the air: release hot CPU/GPU
      // buffers and disable the mesh rather than holding thousands of quads in memory by day.
      if (!Number.isFinite(nextLimit)) {
        releaseBuffers();
        return {
          stars: 0,
          updateMs: options.clock() - started,
          visible: false,
          loadedStars: view.catalogue.count,
          gpuBytes: 0,
          effectiveMagnitudeLimit: -Infinity,
        };
      }
      activeLimit = nextLimit;
      const years = Math.round(view.years);
      const key = `${activeLimit}/${years}`;
      if (!directions || directionsCatalogue !== view.catalogue || key !== directionsKey) {
        directions = starDirections(view.catalogue, years, activeLimit);
        directionsCatalogue = view.catalogue;
        directionsKey = key;
      }
      const count = directions.length / 3;
      if (count === 0) {
        releaseBuffers();
        return {
          stars: 0,
          updateMs: options.clock() - started,
          visible: false,
          loadedStars: view.catalogue.count,
          gpuBytes: 0,
          effectiveMagnitudeLimit: -Infinity,
        };
      }
      if (count !== built) build(count);
      const half = (view.sizePx / 2) * view.pixelAngle;
      const solidAngle = (2 * half) ** 2;
      const toValue = view.scale / (solidAngle * image.mean);
      const batch = view.atmosphereBatch ?? null;
      const batchEcef = batch && batch.ecef.length >= directions.length && batch.ecef.length % 3 === 0 ? batch.ecef : null;
      const workerColors = batch?.colors && batch.colors.rgb.length >= directions.length && batch.colors.rgb.length % 3 === 0
        && Object.is(batch.colors.toValue, toValue) ? batch.colors : null;
      const workerTransmittance = batchEcef && batch && batch.transmittance.length >= directions.length && batch.transmittance.length % 3 === 0;
      const evaluated = workerColors || workerTransmittance ? "worker" : "page";
      const up = view.observer.up;
      const altitude = Math.max(0, view.observer.altitudeMeters);
      const { catalogue, solarIlluminanceAt1AuLux } = view;
      if (!lightOf || lightOf.catalogue !== catalogue || !Object.is(lightOf.solarIlluminanceAt1AuLux, solarIlluminanceAt1AuLux) || lightOf.stars !== count) {
        if (lightOf && lightOf.catalogue === catalogue && Object.is(lightOf.solarIlluminanceAt1AuLux, solarIlluminanceAt1AuLux) && lightOf.stars > count) {
          tints = tints.slice(0, count * 3);
          lux = lux.slice(0, count);
        } else {
          const previous = lightOf && lightOf.catalogue === catalogue && Object.is(lightOf.solarIlluminanceAt1AuLux, solarIlluminanceAt1AuLux) ? lightOf.stars : 0;
          const nextTints = new Float64Array(count * 3);
          const nextLux = new Float64Array(count);
          if (previous > 0) {
            nextTints.set(tints.subarray(0, previous * 3));
            nextLux.set(lux.subarray(0, previous));
          }
          for (let star = previous; star < count; star++) {
            const tint = starTint(catalogue.colourIndex[star]);
            nextTints[star * 3] = tint[0]; nextTints[star * 3 + 1] = tint[1]; nextTints[star * 3 + 2] = tint[2];
            nextLux[star] = starIlluminanceLux(catalogue.vmag[star], solarIlluminanceAt1AuLux);
          }
          tints = nextTints;
          lux = nextLux;
        }
        lightOf = { catalogue, solarIlluminanceAt1AuLux, stars: count };
      }
      const m = view.toEcef;
      const toScene = view.toScene;
      const colorInputs = [altitude, ...up, ...m, toValue, solarIlluminanceAt1AuLux];
      const reuseColors = Boolean(colorState && colorState.atmosphere === view.atmosphere && colorState.catalogue === catalogue
        && colorState.directions === directions && colorState.batch === batch && colorInputs.every((value, index) => Object.is(value, colorState!.inputs[index])));
      const reusePositions = Boolean(
        !toScene
        && positionState
        && positionState.directions === directions
        && positionState.batchEcef === batchEcef
        && Object.is(positionState.half, half)
        && sameMatrix3(positionState.toEcef, m),
      );
      let brightest = reuseColors ? colorState!.brightest : workerColors ? workerColors.brightest : 0;
      const invGamma = 1 / DISPLAY_GAMMA;
      const up0 = up[0], up1 = up[1], up2 = up[2];
      const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7], m8 = m[8];
      let colorsDirty = false;

      if (!reusePositions || !reuseColors) {
        // Resolve ECEF star directions once per (directions, toEcef) pair when no worker batch provides them.
        let ecefSource = batchEcef;
        if (!ecefSource && (!reusePositions || !workerColors)) {
          if (!cachedEcef || cachedEcefDirections !== directions || !sameMatrix3(cachedEcefM, m)) {
            if (!cachedEcef || cachedEcef.length !== directions.length) cachedEcef = new Float64Array(directions.length);
            for (let s3 = 0; s3 < directions.length; s3 += 3) {
              const sx = directions[s3], sy = directions[s3 + 1], sz = directions[s3 + 2];
              cachedEcef[s3] = m0 * sx + m1 * sy + m2 * sz;
              cachedEcef[s3 + 1] = m3 * sx + m4 * sy + m5 * sz;
              cachedEcef[s3 + 2] = m6 * sx + m7 * sy + m8 * sz;
            }
            cachedEcefDirections = directions;
            cachedEcefM = [...m] as Matrix3;
          }
          ecefSource = cachedEcef;
        }

        if (!reusePositions) {
          const src = ecefSource!;
          // Babylon's Vector3.Cross, normalize and scaleInPlace, written out with their operations in their order.
          for (let star = 0; star < count; star++) {
            const s3 = star * 3;
            const x = src[s3], y = src[s3 + 1], z = src[s3 + 2];
            let dx: number, dy: number, dz: number;
            if (toScene) {
              const d = toScene(x, y, z);
              dx = d.x; dy = d.y; dz = d.z;
            } else {
              const dLen = Math.sqrt(x * x + y * y + z * z);
              if (dLen === 0 || dLen === 1.0) {
                dx = x; dy = y; dz = z;
              } else {
                const inv = 1.0 / dLen;
                dx = x * inv; dy = y * inv; dz = z * inv;
              }
            }
            // Two directions across the line of sight, for the square's corners: e1 = d × (up, or right near the poles), normalized, and e2 = d × e1.
            const across = Math.abs(dy) < 0.9;
            const rx = across ? 0 : 1, ry = across ? 1 : 0, rz = 0;
            let ax = dy * rz - dz * ry, ay = dz * rx - dx * rz, az = dx * ry - dy * rx;
            const length = Math.sqrt(ax * ax + ay * ay + az * az);
            if (!(length === 0 || length === 1.0)) {
              const inverse = 1.0 / length;
              ax *= inverse; ay *= inverse; az *= inverse;
            }
            let bx = dy * az - dz * ay, by = dz * ax - dx * az, bz = dx * ay - dy * ax;
            ax *= half; ay *= half; az *= half;
            bx *= half; by *= half; bz *= half;
            const p0 = star * 12;
            positions[p0]     = (dx - ax - bx) * STAR_RADIUS_METERS;
            positions[p0 + 1] = (dy - ay - by) * STAR_RADIUS_METERS;
            positions[p0 + 2] = (dz - az - bz) * STAR_RADIUS_METERS;
            positions[p0 + 3] = (dx + ax - bx) * STAR_RADIUS_METERS;
            positions[p0 + 4] = (dy + ay - by) * STAR_RADIUS_METERS;
            positions[p0 + 5] = (dz + az - bz) * STAR_RADIUS_METERS;
            positions[p0 + 6] = (dx + ax + bx) * STAR_RADIUS_METERS;
            positions[p0 + 7] = (dy + ay + by) * STAR_RADIUS_METERS;
            positions[p0 + 8] = (dz + az + bz) * STAR_RADIUS_METERS;
            positions[p0 + 9] = (dx - ax + bx) * STAR_RADIUS_METERS;
            positions[p0 + 10] = (dy - ay + by) * STAR_RADIUS_METERS;
            positions[p0 + 11] = (dz - az + bz) * STAR_RADIUS_METERS;
          }
          uploadedPositions = false;
        }

        if (!reuseColors) {
          if (workerColors) {
            const rgb = workerColors.rgb;
            if (!uploadedColors) colorsDirty = true;
            for (let star = 0; star < count; star++) {
              const s3 = star * 3, cAt = star * 16;
              const c0 = rgb[s3], c1 = rgb[s3 + 1], c2 = rgb[s3 + 2];
              if (!colorsDirty && (colors[cAt] !== c0 || colors[cAt + 1] !== c1 || colors[cAt + 2] !== c2)) {
                colorsDirty = true;
              }
              colors[cAt] = c0; colors[cAt + 1] = c1; colors[cAt + 2] = c2;
              colors[cAt + 4] = c0; colors[cAt + 5] = c1; colors[cAt + 6] = c2;
              colors[cAt + 8] = c0; colors[cAt + 9] = c1; colors[cAt + 10] = c2;
              colors[cAt + 12] = c0; colors[cAt + 13] = c1; colors[cAt + 14] = c2;
            }
            if (batch && workerTransmittance) {
              cachedTrans.set(batch.transmittance.subarray(0, count * 3));
              cachedTransState = { atmosphere: view.atmosphere, directions, toEcef: [...m] as Matrix3, altitude, up0, up1, up2 };
            } else {
              cachedTransState = null;
            }
            cachedColorBase = null;
          } else {
            const src = ecefSource!;
            const reuseTrans = Boolean(
              !workerTransmittance
              && !batch
              && !toScene
              && cachedTransState
              && cachedTransState.atmosphere === view.atmosphere
              && cachedTransState.directions === directions
              && Object.is(cachedTransState.altitude, altitude)
              && Object.is(cachedTransState.up0, up0)
              && Object.is(cachedTransState.up1, up1)
              && Object.is(cachedTransState.up2, up2)
              && sameMatrix3(cachedTransState.toEcef, m),
            );
            const canDiff = Boolean(
              cachedColorBase
              && cachedColorBase.directions === directions
              && cachedColorBase.catalogue === catalogue
              && Object.is(cachedColorBase.solarIlluminanceAt1AuLux, solarIlluminanceAt1AuLux)
              && Object.is(cachedColorBase.toValue, toValue),
            );
            if (!canDiff) colorsDirty = true;
            for (let star = 0; star < count; star++) {
              const s3 = star * 3;
              let t0: number, t1: number, t2: number;
              // Its light through the air: none below the horizon.
              if (batch && workerTransmittance) {
                t0 = batch.transmittance[s3];
                t1 = batch.transmittance[s3 + 1];
                t2 = batch.transmittance[s3 + 2];
              } else if (reuseTrans) {
                t0 = cachedTrans[s3];
                t1 = cachedTrans[s3 + 1];
                t2 = cachedTrans[s3 + 2];
              } else {
                const x = src[s3], y = src[s3 + 1], z = src[s3 + 2];
                view.atmosphere.sunTransmittance(altitude, x * up0 + y * up1 + z * up2, transmittance);
                t0 = transmittance[0]; t1 = transmittance[1]; t2 = transmittance[2];
              }
              if (canDiff && t0 === cachedTrans[s3] && t1 === cachedTrans[s3 + 1] && t2 === cachedTrans[s3 + 2]) {
                const peak = cachedStarPeak[star];
                if (peak > brightest) brightest = peak;
                continue;
              }
              if (!reuseTrans) {
                cachedTrans[s3] = t0; cachedTrans[s3 + 1] = t1; cachedTrans[s3 + 2] = t2;
              }
              colorsDirty = true;
              const cAt = star * 16;
              if (t0 === 0 && t1 === 0 && t2 === 0) {
                cachedStarPeak[star] = 0;
                if (colors[cAt] !== 0 || colors[cAt + 1] !== 0 || colors[cAt + 2] !== 0) {
                  colors[cAt] = 0; colors[cAt + 1] = 0; colors[cAt + 2] = 0;
                  colors[cAt + 4] = 0; colors[cAt + 5] = 0; colors[cAt + 6] = 0;
                  colors[cAt + 8] = 0; colors[cAt + 9] = 0; colors[cAt + 10] = 0;
                  colors[cAt + 12] = 0; colors[cAt + 13] = 0; colors[cAt + 14] = 0;
                }
                continue;
              }
              const light = lux[star] * toValue;
              const v0 = light * tints[s3] * t0;
              const v1 = light * tints[s3 + 1] * t1;
              const v2 = light * tints[s3 + 2] * t2;
              const peak = v0 >= v1 ? (v0 >= v2 ? v0 : v2) : (v1 >= v2 ? v1 : v2);
              cachedStarPeak[star] = peak;
              if (peak > brightest) brightest = peak;
              const c0 = v0 > 0 ? v0 ** invGamma : 0;
              const c1 = v1 > 0 ? v1 ** invGamma : 0;
              const c2 = v2 > 0 ? v2 ** invGamma : 0;
              colors[cAt] = c0; colors[cAt + 1] = c1; colors[cAt + 2] = c2;
              colors[cAt + 4] = c0; colors[cAt + 5] = c1; colors[cAt + 6] = c2;
              colors[cAt + 8] = c0; colors[cAt + 9] = c1; colors[cAt + 10] = c2;
              colors[cAt + 12] = c0; colors[cAt + 13] = c1; colors[cAt + 14] = c2;
            }
            if (!reuseTrans) {
              cachedTransState = { atmosphere: view.atmosphere, directions, toEcef: [...m] as Matrix3, altitude, up0, up1, up2 };
            }
            cachedColorBase = { directions, catalogue, solarIlluminanceAt1AuLux, toValue };
          }
          if (colorsDirty) uploadedColors = false;
        }
      }
      if (!reusePositions) {
        positionState = toScene ? null : { directions, batchEcef, half, toEcef: [...m] as Matrix3 };
      }
      if (!reuseColors) colorState = { inputs: colorInputs, atmosphere: view.atmosphere, catalogue, directions, batch, brightest };
      if (material.emissiveColor.r !== 1 || material.emissiveColor.g !== 1 || material.emissiveColor.b !== 1) {
        material.emissiveColor.set(1, 1, 1);
      }
      const visible = brightest >= VISIBLE_SHARE;
      if (visible) {
        if (!uploadedPositions) {
          mesh.updateVerticesData(VertexBuffer.PositionKind, positions, false, false);
          uploadedPositions = true;
        }
        if (!uploadedColors) {
          mesh.updateVerticesData(VertexBuffer.ColorKind, colors, false, false);
          uploadedColors = true;
        }
      }
      mesh.setEnabled(visible);
      return {
        stars: count,
        updateMs: options.clock() - started,
        visible,
        atmosphere: evaluated,
        loadedStars: view.catalogue.count,
        gpuBytes: built * STAR_GPU_BYTES_PER_STAR,
        effectiveMagnitudeLimit: activeLimit,
      };
    },
    setExposureScale(scaleRatio) {
      if (disposed) return;
      const g = scaleRatio > 0 ? scaleRatio ** (1 / DISPLAY_GAMMA) : 0;
      if (material.emissiveColor.r !== g || material.emissiveColor.g !== g || material.emissiveColor.b !== g) {
        material.emissiveColor.set(g, g, g);
      }
      const visible = colorState ? colorState.brightest * scaleRatio >= VISIBLE_SHARE : false;
      mesh.setEnabled(visible);
    },
    orient(world) {
      if (disposed) return;
      if (!mesh.rotationQuaternion) mesh.rotationQuaternion = Quaternion.Identity();
      if (!world) {
        mesh.rotationQuaternion.set(0, 0, 0, 1);
        mesh.scaling.set(1, 1, 1);
        return;
      }
      Vector3.TransformNormalFromFloatsToRef(1, 0, 0, world, orientX).normalize();
      Vector3.TransformNormalFromFloatsToRef(0, 1, 0, world, orientY).normalize();
      Vector3.TransformNormalFromFloatsToRef(0, 0, 1, world, orientZ).normalize();
      Vector3.CrossToRef(orientX, orientY, orientOrthoZ).normalize();
      Vector3.CrossToRef(orientOrthoZ, orientX, orientY).normalize();
      Matrix.FromXYZAxesToRef(orientX, orientY, orientOrthoZ, orientRot);
      Quaternion.FromRotationMatrixToRef(orientRot, mesh.rotationQuaternion);
      mesh.scaling.set(1, 1, Vector3.Dot(orientZ, orientOrthoZ) < 0 ? -1 : 1);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      directions = null;
      directionsCatalogue = null;
      directionsKey = "";
      activeLimit = -Infinity;
      built = 0;
      lightOf = null;
      colorState = null;
      cachedEcef = null;
      cachedEcefDirections = null;
      cachedEcefM = null;
      cachedTrans = new Float64Array(0);
      cachedStarPeak = new Float64Array(0);
      cachedColorBase = null;
      uploadedPositions = false;
      uploadedColors = false;
      tints = new Float64Array(0);
      lux = new Float64Array(0);
      positions = new Float32Array(0);
      colors = new Float32Array(0);
      cleanupAll("Sky star field disposal failed.", [
        () => mesh.dispose(),
        () => material.dispose(),
        () => texture.dispose(),
      ]);
    },
  };
}

/** Whether a new pixel angle changes the stars' squares enough to redraw them. */
export function starPixelAngleChanged(previous: number, next: number): boolean {
  return previous === 0 || Math.abs(next - previous) > PIXEL_ANGLE_TOLERANCE * previous;
}
