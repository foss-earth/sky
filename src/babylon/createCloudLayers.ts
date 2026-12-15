import {
  Constants,
  Material,
  Matrix,
  Mesh,
  RawTexture,
  ShaderLanguage,
  ShaderMaterial,
  Texture,
  Vector3,
  Vector4,
  VertexBuffer,
  type Scene,
} from "@babylonjs/core";
import type { Rgb } from "../atmosphere.js";
import type { SkyObserver } from "../skyState.js";

/** One weather cloud deck handed to the sky runtime. */
export interface SkyCloudLayer {
  /** Base altitude in the globe's altitude frame (m). */
  readonly baseMeters: number;
  /** Top altitude in the globe's altitude frame (m). */
  readonly topMeters: number;
  /** Fractional cloud cover in [0, 1]. */
  readonly cover: number;
  /** Wind at the cloud base, north and east components (m/s). */
  readonly windNorthMps: number;
  readonly windEastMps: number;
}

/** Active cloud configuration handed to `SkyRuntime.setClouds`. */
export interface SkyClouds {
  /** Up to two cloud layers, sorted lowest first. */
  readonly layers: readonly SkyCloudLayer[];
  /** Simulation time in seconds; drives wind drift and freezes while paused. */
  readonly simTimeSec: number;
}

export interface CloudLightingFrame {
  /** Observer position and local basis in ECEF. */
  readonly observer: SkyObserver;
  /** Unit vector toward the Sun in ECEF. */
  readonly sunEcef: readonly [number, number, number];
  /** Direct sun illuminance scaled by 1 / sceneWhiteLuminance (linear, over white). */
  readonly sunLightOverWhite: Readonly<Rgb>;
  /** Diffuse sky radiance (E_sky / π) scaled by 1 / sceneWhiteLuminance (linear, over white). */
  readonly skyLightOverWhite: Readonly<Rgb>;
  /** Horizon luminance scaled by 1 / sceneWhiteLuminance (linear, over white). */
  readonly horizonOverWhite: Readonly<Rgb>;
  /** Weather fog ground extinction (1/m), 0 when fog is off. */
  readonly fogBeta: number;
  /** Output encoding mode: 0 = clamp SDR, 1 = unclamped HDR, 2 = Naka-Rushton LDR. */
  readonly outputMode: 0 | 1 | 2;
  /** Current ECEF-to-scene transform, or null if identity. */
  readonly world: Matrix | null;
}

export interface CloudLayersRenderer {
  /** Updates cloud uniforms and visibility for the current frame. Allocates nothing. */
  update(clouds: SkyClouds, frame: CloudLightingFrame): void;
  /** Hides all cloud shells (0 draw calls) without disposing GPU resources. */
  hide(): void;
  /** Disposes all meshes, materials and noise texture. */
  dispose(): void;
  /** Inspection helper for tests. */
  getLayerState(index: 0 | 1): {
    readonly enabled: boolean;
    readonly uvOffsetEast: number;
    readonly uvOffsetNorth: number;
    readonly shellRadius: number;
    readonly altFade: number;
  };
}

const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const TILE_METERS = 18_000;
const MAX_LAYERS = 2;
const NOISE_SIZE = 256;
const RADIAL_RINGS = 24;
const AZIMUTH_SEGMENTS = 48;
/** Distance over which a cloud deck fades as the camera approaches its base altitude (m). */
const ALTITUDE_FADE_BAND_METERS = 75;
/** Jump larger than this resets the incremental geodetic UV anchor (m). */
const TELEPORT_RESET_METERS = 50_000;

/**
 * Computes direct-sunlight transmittance through cloud layers above the observer.
 * Each layer dims direct sun by up to 80% (`1 - 0.8 * cover`), ramping smoothly
 * from dimmed below `baseMeters` to 1.0 above `topMeters`. Floor is 0.2.
 */
export function cloudSunTransmittance(layers: readonly SkyCloudLayer[], altitudeMeters: number): number {
  let trans = 1;
  const count = Math.min(MAX_LAYERS, layers.length);
  for (let i = 0; i < count; i++) {
    const layer = layers[i]!;
    const cover = Math.min(1, Math.max(0, layer.cover));
    if (cover <= 0) continue;
    if (altitudeMeters >= layer.topMeters) continue;
    let share = 1;
    if (altitudeMeters > layer.baseMeters && layer.topMeters > layer.baseMeters) {
      share = (layer.topMeters - altitudeMeters) / (layer.topMeters - layer.baseMeters);
    }
    trans *= 1 - 0.8 * cover * share;
  }
  return Math.max(0.2, Math.min(1, trans));
}

function hash2i(x: number, y: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function smoothstep01(t: number): number {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

function periodicValueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smoothstep01(x - x0);
  const fy = smoothstep01(y - y0);
  const ix0 = ((x0 % period) + period) % period;
  const iy0 = ((y0 % period) + period) % period;
  const ix1 = (ix0 + 1) % period;
  const iy1 = (iy0 + 1) % period;
  const v00 = hash2i(ix0, iy0, seed);
  const v10 = hash2i(ix1, iy0, seed);
  const v01 = hash2i(ix0, iy1, seed);
  const v11 = hash2i(ix1, iy1, seed);
  const a = v00 + fx * (v10 - v00);
  const b = v01 + fx * (v11 - v01);
  return a + fy * (b - a);
}

function periodicWorley(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let minDistSq = 4;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const gx = cx + dx;
      const gy = cy + dy;
      const wx = ((gx % period) + period) % period;
      const wy = ((gy % period) + period) % period;
      const px = gx + hash2i(wx, wy, seed);
      const py = gy + hash2i(wx, wy, seed + 101);
      const ddx = px - x;
      const ddy = py - y;
      const d2 = ddx * ddx + ddy * ddy;
      if (d2 < minDistSq) minDistSq = d2;
    }
  }
  return Math.max(0, 1 - Math.sqrt(minDistSq));
}

/**
 * Builds a deterministic, seamlessly tileable 256×256 RGBA8 cloud noise texture:
 * R = pre-blended cumulus/stratus base shape (4-oct fBm + 2-oct Worley),
 * G = high-frequency wispy detail + Worley puffs,
 * B = precomputed dBase/du gradient (encoded in [0, 1]),
 * A = precomputed dBase/dv gradient (encoded in [0, 1]).
 * Baking the periodic gradient lets the fragment shader light clouds with 2 texture taps instead of 3.
 */
export function buildCloudNoiseData(): Uint8Array {
  const count = NOISE_SIZE * NOISE_SIZE;
  const baseGrid = new Float32Array(count);
  const detailGrid = new Float32Array(count);
  for (let py = 0; py < NOISE_SIZE; py++) {
    const v = py / NOISE_SIZE;
    for (let px = 0; px < NOISE_SIZE; px++) {
      const u = px / NOISE_SIZE;
      const fbm =
        0.50 * periodicValueNoise(u, v, 4, 11) +
        0.25 * periodicValueNoise(u, v, 8, 23) +
        0.15 * periodicValueNoise(u, v, 16, 37) +
        0.10 * periodicValueNoise(u, v, 32, 53);
      const worley =
        0.65 * periodicWorley(u, v, 8, 71) +
        0.35 * periodicWorley(u, v, 16, 97);
      const detail =
        0.52 * periodicValueNoise(u, v, 16, 131) +
        0.30 * periodicValueNoise(u, v, 32, 163) +
        0.18 * periodicValueNoise(u, v, 64, 197);
      const cell = py * NOISE_SIZE + px;
      baseGrid[cell] = Math.min(1, Math.max(0, 0.58 * fbm + 0.42 * worley));
      detailGrid[cell] = Math.min(1, Math.max(0, 0.65 * detail + 0.35 * worley));
    }
  }
  const data = new Uint8Array(count * 4);
  const mask = NOISE_SIZE - 1;
  const stride = 2;
  for (let py = 0; py < NOISE_SIZE; py++) {
    const row = py * NOISE_SIZE;
    const rowUp = ((py + stride) & mask) * NOISE_SIZE;
    const rowDn = ((py - stride) & mask) * NOISE_SIZE;
    for (let px = 0; px < NOISE_SIZE; px++) {
      const cell = row + px;
      const gx = (baseGrid[row + ((px + stride) & mask)]! - baseGrid[row + ((px - stride) & mask)]!) * 4.0;
      const gy = (baseGrid[rowUp + px]! - baseGrid[rowDn + px]!) * 4.0;
      const idx = cell * 4;
      data[idx] = Math.round(baseGrid[cell]! * 255);
      data[idx + 1] = Math.round(detailGrid[cell]! * 255);
      data[idx + 2] = Math.round(Math.min(1, Math.max(0, 0.5 + 0.5 * gx)) * 255);
      data[idx + 3] = Math.round(Math.min(1, Math.max(0, 0.5 + 0.5 * gy)) * 255);
    }
  }
  return data;
}

function buildDiskGeometry(): { positions: Float32Array; indices: Uint16Array } {
  const vertexCount = 1 + RADIAL_RINGS * AZIMUTH_SEGMENTS;
  const positions = new Float32Array(vertexCount * 3);
  // Vertex 0 is the zenith/nadir center (0, 0, 0).
  let v = 1;
  for (let ring = 1; ring <= RADIAL_RINGS; ring++) {
    const r = Math.pow(ring / RADIAL_RINGS, 1.85);
    for (let seg = 0; seg < AZIMUTH_SEGMENTS; seg++) {
      const angle = (seg / AZIMUTH_SEGMENTS) * Math.PI * 2;
      positions[v * 3] = r * Math.cos(angle);
      positions[v * 3 + 1] = 0;
      positions[v * 3 + 2] = r * Math.sin(angle);
      v++;
    }
  }
  const triCount = AZIMUTH_SEGMENTS + (RADIAL_RINGS - 1) * AZIMUTH_SEGMENTS * 2;
  const indices = new Uint16Array(triCount * 3);
  let k = 0;
  for (let seg = 0; seg < AZIMUTH_SEGMENTS; seg++) {
    const next = (seg + 1) % AZIMUTH_SEGMENTS;
    indices[k++] = 0;
    indices[k++] = 1 + seg;
    indices[k++] = 1 + next;
  }
  for (let ring = 1; ring < RADIAL_RINGS; ring++) {
    const innerStart = 1 + (ring - 1) * AZIMUTH_SEGMENTS;
    const outerStart = 1 + ring * AZIMUTH_SEGMENTS;
    for (let seg = 0; seg < AZIMUTH_SEGMENTS; seg++) {
      const next = (seg + 1) % AZIMUTH_SEGMENTS;
      const i0 = innerStart + seg;
      const i1 = innerStart + next;
      const o0 = outerStart + seg;
      const o1 = outerStart + next;
      indices[k++] = i0;
      indices[k++] = o0;
      indices[k++] = o1;
      indices[k++] = i0;
      indices[k++] = o1;
      indices[k++] = i1;
    }
  }
  return { positions, indices };
}

const CLOUD_VERTEX_GLSL = `precision highp float;
attribute vec3 position;
uniform mat4 worldViewProjection;
uniform vec3 uEyePos;
uniform vec3 uEyeEast;
uniform vec3 uEyeNorth;
uniform vec3 uEyeUp;
uniform vec4 uShellParams; // x=shellRadius, y=baseMeters, z=camAltMeters, w=earthRadius
uniform vec4 uUvOffset;    // xy=uvOffset, zw=layerSeed
varying vec2 vUv;
varying vec3 vLocalOffset;
varying float vRadialFrac;
void main(void) {
  float radial = length(position.xz);
  float dist = radial * uShellParams.x;
  float layerR = uShellParams.w + uShellParams.y;
  float drop = layerR - sqrt(max(layerR * layerR - dist * dist, 1.0));
  float relUp = uShellParams.y - uShellParams.z - drop;
  vec2 localEN = position.xz * uShellParams.x;
  vec3 offset = uEyeEast * localEN.x + uEyeNorth * localEN.y + uEyeUp * relUp;
  vec3 worldPos = uEyePos + offset;
  vUv = localEN / ${TILE_METERS}.0 + uUvOffset.xy;
  vLocalOffset = offset;
  vRadialFrac = radial;
  gl_Position = worldViewProjection * vec4(worldPos, 1.0);
}`;

const CLOUD_FRAGMENT_GLSL = `precision highp float;
uniform sampler2D cloudNoise;
uniform vec3 uSunDir;
uniform vec3 uSunLight;
uniform vec3 uSkyLight;
uniform vec3 uHorizonColor;
uniform vec4 uCloudParams; // x=cover, y=altFade, z=isAbove, w=hazeRate
uniform vec4 uSunHoriz;    // xy=sunHorizUv, z=outputMode, w=layerSeedOffset
varying vec2 vUv;
varying vec3 vLocalOffset;
varying float vRadialFrac;
void main(void) {
  float cover = uCloudParams.x;
  float altFade = uCloudParams.y;
  if (cover <= 0.001 || altFade <= 0.001) discard;
  float edgeFade = 1.0 - smoothstep(0.70, 0.98, vRadialFrac);
  if (edgeFade <= 0.001) discard;

  vec4 n0 = texture2D(cloudNoise, vUv);
  vec2 uvDetail = vUv * 2.17 + vec2(0.37, 0.71) + vec2(uSunHoriz.w, -uSunHoriz.w * 0.63);
  vec4 n1 = texture2D(cloudNoise, uvDetail);
  float shape = n0.r * 0.70 + n1.g * 0.30;
  float threshold = mix(0.84, 0.16, cover);
  float softness = mix(0.16, 0.26, 1.0 - cover);
  float density = smoothstep(threshold - softness, threshold + softness, shape);
  if (density <= 0.004) discard;

  vec2 grad = n0.ba * 2.0 - vec2(1.0);
  float sunDelta = clamp(-dot(grad, uSunHoriz.xy) * 1.15 + 0.54, 0.0, 1.0);
  float isAbove = uCloudParams.z;
  float dist = length(vLocalOffset);
  vec3 viewDir = vLocalOffset / max(dist, 1.0);
  float sunCos = max(dot(viewDir, uSunDir), 0.0);
  float s2 = sunCos * sunCos;
  float s4 = s2 * s2;
  float silverLining = (s4 * s4) * (1.0 - 0.65 * density) * (1.0 - 0.5 * isAbove);

  float directBelow = mix(0.12, 0.54, sunDelta * (1.0 - 0.50 * density));
  float directAbove = mix(0.38, 1.05, sunDelta);
  float directWeight = mix(directBelow, directAbove, isAbove);
  float skyWeight = mix(mix(0.42, 0.88, 1.0 - 0.45 * density), mix(0.68, 1.0, sunDelta), isAbove);
  vec3 cloudRad = uSkyLight * skyWeight + uSunLight * (directWeight + silverLining * 1.35);

  float hazeMix = clamp(1.0 - exp(-dist * uCloudParams.w), 0.0, 0.92);
  vec3 lin = max(mix(cloudRad, uHorizonColor, hazeMix), vec3(0.0));
  vec3 encoded;
  if (uSunHoriz.z > 1.5) {
    vec3 ln = pow(lin, vec3(0.85));
    encoded = ln / (ln + vec3(0.554784736));
  } else if (uSunHoriz.z > 0.5) {
    encoded = lin;
  } else {
    encoded = min(lin, vec3(1.0));
  }
  vec3 srgb = pow(max(encoded, vec3(0.0)), vec3(1.0 / 2.2));
  float alpha = clamp(density * mix(0.82, 0.96, cover) * edgeFade * altFade, 0.0, 1.0);
  gl_FragColor = vec4(srgb, alpha);
}`;

const CLOUD_VERTEX_WGSL = /* wgsl */ `
attribute position: vec3f;
uniform worldViewProjection: mat4x4f;
uniform uEyePos: vec3f;
uniform uEyeEast: vec3f;
uniform uEyeNorth: vec3f;
uniform uEyeUp: vec3f;
uniform uShellParams: vec4f;
uniform uUvOffset: vec4f;
varying vUv: vec2f;
varying vLocalOffset: vec3f;
varying vRadialFrac: f32;
@vertex fn main(input: VertexInputs) -> FragmentInputs {
  let radial = length(vertexInputs.position.xz);
  let dist = radial * uniforms.uShellParams.x;
  let layerR = uniforms.uShellParams.w + uniforms.uShellParams.y;
  let drop = layerR - sqrt(max(layerR * layerR - dist * dist, 1.0));
  let relUp = uniforms.uShellParams.y - uniforms.uShellParams.z - drop;
  let localEN = vertexInputs.position.xz * uniforms.uShellParams.x;
  let offset = uniforms.uEyeEast * localEN.x + uniforms.uEyeNorth * localEN.y + uniforms.uEyeUp * relUp;
  let worldPos = uniforms.uEyePos + offset;
  vertexOutputs.vUv = localEN / ${TILE_METERS}.0 + uniforms.uUvOffset.xy;
  vertexOutputs.vLocalOffset = offset;
  vertexOutputs.vRadialFrac = radial;
  vertexOutputs.position = uniforms.worldViewProjection * vec4f(worldPos, 1.0);
}`;

const CLOUD_FRAGMENT_WGSL = /* wgsl */ `
var cloudNoiseSampler: sampler;
var cloudNoise: texture_2d<f32>;
uniform uSunDir: vec3f;
uniform uSunLight: vec3f;
uniform uSkyLight: vec3f;
uniform uHorizonColor: vec3f;
uniform uCloudParams: vec4f;
uniform uSunHoriz: vec4f;
varying vUv: vec2f;
varying vLocalOffset: vec3f;
varying vRadialFrac: f32;
@fragment fn main(input: FragmentInputs) -> FragmentOutputs {
  let cover = uniforms.uCloudParams.x;
  let altFade = uniforms.uCloudParams.y;
  let edgeFade = 1.0 - smoothstep(0.70, 0.98, input.vRadialFrac);
  let n0 = textureSample(cloudNoise, cloudNoiseSampler, input.vUv);
  let uvDetail = input.vUv * 2.17 + vec2f(0.37, 0.71) + vec2f(uniforms.uSunHoriz.w, -uniforms.uSunHoriz.w * 0.63);
  let n1 = textureSample(cloudNoise, cloudNoiseSampler, uvDetail);
  if (cover <= 0.001 || altFade <= 0.001 || edgeFade <= 0.001) { discard; }

  let shape = n0.r * 0.70 + n1.g * 0.30;
  let threshold = mix(0.84, 0.16, cover);
  let softness = mix(0.16, 0.26, 1.0 - cover);
  let density = smoothstep(threshold - softness, threshold + softness, shape);
  if (density <= 0.004) { discard; }

  let grad = n0.ba * 2.0 - vec2f(1.0);
  let sunDelta = clamp(-dot(grad, uniforms.uSunHoriz.xy) * 1.15 + 0.54, 0.0, 1.0);
  let isAbove = uniforms.uCloudParams.z;
  let dist = length(input.vLocalOffset);
  let viewDir = input.vLocalOffset / max(dist, 1.0);
  let sunCos = max(dot(viewDir, uniforms.uSunDir), 0.0);
  let s2 = sunCos * sunCos;
  let s4 = s2 * s2;
  let silverLining = (s4 * s4) * (1.0 - 0.65 * density) * (1.0 - 0.5 * isAbove);

  let directBelow = mix(0.12, 0.54, sunDelta * (1.0 - 0.50 * density));
  let directAbove = mix(0.38, 1.05, sunDelta);
  let directWeight = mix(directBelow, directAbove, isAbove);
  let skyWeight = mix(mix(0.42, 0.88, 1.0 - 0.45 * density), mix(0.68, 1.0, sunDelta), isAbove);
  let cloudRad = uniforms.uSkyLight * skyWeight + uniforms.uSunLight * (directWeight + silverLining * 1.35);

  let hazeMix = clamp(1.0 - exp(-dist * uniforms.uCloudParams.w), 0.0, 0.92);
  let lin = max(mix(cloudRad, uniforms.uHorizonColor, hazeMix), vec3f(0.0));
  var encoded: vec3f;
  if (uniforms.uSunHoriz.z > 1.5) {
    let ln = pow(lin, vec3f(0.85));
    encoded = ln / (ln + vec3f(0.554784736));
  } else if (uniforms.uSunHoriz.z > 0.5) {
    encoded = lin;
  } else {
    encoded = min(lin, vec3f(1.0));
  }
  let srgb = pow(max(encoded, vec3f(0.0)), vec3f(1.0 / 2.2));
  let alpha = clamp(density * mix(0.82, 0.96, cover) * edgeFade * altFade, 0.0, 1.0);
  fragmentOutputs.color = vec4f(srgb, alpha);
}`;

function mod1(value: number): number {
  const m = value % 1;
  return m < 0 ? m + 1 : m;
}

function wrapDeltaLon(dLon: number): number {
  if (dLon > Math.PI) return dLon - 2 * Math.PI;
  if (dLon < -Math.PI) return dLon + 2 * Math.PI;
  return dLon;
}

/**
 * Lazily-created renderer for up to two curved weather cloud decks.
 * Nothing in here is created until clouds are turned on with at least one layer.
 */
export function createCloudLayers(scene: Scene): CloudLayersRenderer {
  const engine = scene.getEngine();
  const isWebGPU = engine.isWebGPU;
  const shaderLanguage = isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL;

  const noiseBytes = buildCloudNoiseData();
  const noiseTexture = RawTexture.CreateRGBATexture(
    noiseBytes,
    NOISE_SIZE,
    NOISE_SIZE,
    scene,
    true,
    false,
    Texture.LINEAR_LINEAR_MIPNEAREST,
  );
  noiseTexture.name = "sky-cloud-noise";
  noiseTexture.wrapU = Texture.WRAP_ADDRESSMODE;
  noiseTexture.wrapV = Texture.WRAP_ADDRESSMODE;

  const disk = buildDiskGeometry();
  const uniforms = [
    "worldViewProjection",
    "uEyePos", "uEyeEast", "uEyeNorth", "uEyeUp",
    "uShellParams", "uUvOffset",
    "uSunDir", "uSunLight", "uSkyLight", "uHorizonColor",
    "uCloudParams", "uSunHoriz",
  ];

  interface LayerSlot {
    mesh: Mesh;
    material: ShaderMaterial;
    enabled: boolean;
    uvOffsetEast: number;
    uvOffsetNorth: number;
    shellRadius: number;
    altFade: number;
  }

  const slots: [LayerSlot, LayerSlot] = [0, 1].map((index) => {
    const material = new ShaderMaterial(`sky-cloud-material-${index}`, scene, {
      vertexSource: isWebGPU ? CLOUD_VERTEX_WGSL : CLOUD_VERTEX_GLSL,
      fragmentSource: isWebGPU ? CLOUD_FRAGMENT_WGSL : CLOUD_FRAGMENT_GLSL,
    }, {
      attributes: ["position"],
      uniforms,
      samplers: ["cloudNoise"],
      shaderLanguage,
      needAlphaBlending: true,
    });
    material.setTexture("cloudNoise", noiseTexture);
    material.disableDepthWrite = true;
    material.backFaceCulling = false;
    material.alphaMode = Constants.ALPHA_COMBINE;
    material.transparencyMode = Material.MATERIAL_ALPHABLEND;

    const mesh = new Mesh(`sky-cloud-layer-${index}`, scene);
    mesh.setVerticesData(VertexBuffer.PositionKind, disk.positions, false);
    mesh.setIndices(disk.indices, disk.positions.length / 3);
    mesh.material = material;
    mesh.isPickable = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.doNotSyncBoundingInfo = true;
    mesh.applyFog = false;
    mesh.renderingGroupId = 0;
    mesh.setEnabled(false);
    return {
      mesh,
      material,
      enabled: false,
      uvOffsetEast: 0,
      uvOffsetNorth: 0,
      shellRadius: 0,
      altFade: 0,
    };
  }) as [LayerSlot, LayerSlot];

  // Persistent double-precision geodetic UV anchor (invariant to floating-origin shifts).
  let anchorLatRad = Number.NaN;
  let anchorLonRad = Number.NaN;
  let anchorNorthM = 0;
  let anchorEastM = 0;

  // Reusable scratch vectors (zero per-frame allocations).
  const eyePos = new Vector3();
  const eyeUp = new Vector3();
  const eyeNorth = new Vector3();
  const eyeEast = new Vector3();
  const sunDir = new Vector3();
  const sunLight = new Vector3();
  const skyLight = new Vector3();
  const horizonColor = new Vector3();
  const v4Shell = new Vector4();
  const v4Uv = new Vector4();
  const v4Cloud = new Vector4();
  const v4SunHoriz = new Vector4();

  let disposed = false;

  function transformUnit(ecef: readonly [number, number, number], world: Matrix | null, out: Vector3): void {
    if (world) Vector3.TransformNormalFromFloatsToRef(ecef[0], ecef[1], ecef[2], world, out);
    else out.set(ecef[0], ecef[1], ecef[2]);
    const len = out.length();
    if (len > 1e-12) out.scaleInPlace(1 / len);
  }

  return {
    update(clouds, frame) {
      if (disposed) return;
      const camera = scene.activeCamera;
      const eye = camera?.globalPosition;
      const layers = clouds.layers;
      if (!eye || layers.length === 0) {
        for (const slot of slots) {
          if (slot.enabled) {
            slot.mesh.setEnabled(false);
            slot.enabled = false;
          }
        }
        return;
      }

      const { observer, sunEcef, world } = frame;
      // Update float64 geodetic UV anchor incrementally (no float32 jitter, no floating-origin jumps).
      const latRad = observer.latDeg * DEG_TO_RAD;
      const lonRad = observer.lonDeg * DEG_TO_RAD;
      if (!Number.isFinite(anchorLatRad) || !Number.isFinite(anchorLonRad)) {
        anchorLatRad = latRad;
        anchorLonRad = lonRad;
        anchorNorthM = 0;
        anchorEastM = 0;
      } else {
        const dLat = latRad - anchorLatRad;
        const dLon = wrapDeltaLon(lonRad - anchorLonRad);
        const midLat = 0.5 * (latRad + anchorLatRad);
        const stepN = dLat * EARTH_RADIUS_METERS;
        const stepE = dLon * EARTH_RADIUS_METERS * Math.cos(midLat);
        if (Math.hypot(stepN, stepE) > TELEPORT_RESET_METERS) {
          anchorNorthM = 0;
          anchorEastM = 0;
        } else {
          anchorNorthM += stepN;
          anchorEastM += stepE;
        }
        anchorLatRad = latRad;
        anchorLonRad = lonRad;
      }

      eyePos.copyFrom(eye);
      transformUnit(observer.up, world, eyeUp);
      transformUnit(observer.north, world, eyeNorth);
      transformUnit(observer.east, world, eyeEast);

      transformUnit(sunEcef, world, sunDir);
      const sunHorizEast = sunEcef[0] * observer.east[0] + sunEcef[1] * observer.east[1] + sunEcef[2] * observer.east[2];
      const sunHorizNorth = sunEcef[0] * observer.north[0] + sunEcef[1] * observer.north[1] + sunEcef[2] * observer.north[2];
      const sunHorizLen = Math.hypot(sunHorizEast, sunHorizNorth);
      const sunUvE = sunHorizLen > 1e-4 ? sunHorizEast / sunHorizLen : 1;
      const sunUvN = sunHorizLen > 1e-4 ? sunHorizNorth / sunHorizLen : 0;

      // Cloud scattering luminance (diffuse albedo ~0.88/π for direct sunlight + sky bounce).
      const directToRad = 0.85 / Math.PI;
      sunLight.set(
        frame.sunLightOverWhite[0] * directToRad,
        frame.sunLightOverWhite[1] * directToRad,
        frame.sunLightOverWhite[2] * directToRad,
      );
      skyLight.set(
        frame.skyLightOverWhite[0] * 0.92,
        frame.skyLightOverWhite[1] * 0.92,
        frame.skyLightOverWhite[2] * 0.92,
      );
      horizonColor.set(
        frame.horizonOverWhite[0],
        frame.horizonOverWhite[1],
        frame.horizonOverWhite[2],
      );

      const camAlt = observer.altitudeMeters;
      const hCam = Math.max(0, camAlt);
      const simTime = Number.isFinite(clouds.simTimeSec) ? clouds.simTimeSec : 0;
      const hazeRate = Math.max(1 / 120_000, frame.fogBeta * 0.65);

      for (let i = 0; i < MAX_LAYERS; i++) {
        const slot = slots[i]!;
        const layer = i < layers.length ? layers[i]! : null;
        const cover = layer ? Math.min(1, Math.max(0, layer.cover)) : 0;
        if (!layer || cover <= 0.01) {
          if (slot.enabled) {
            slot.mesh.setEnabled(false);
            slot.enabled = false;
          }
          continue;
        }
        const hLayer = Math.max(100, layer.baseMeters);
        const horizonDist = Math.sqrt(2 * EARTH_RADIUS_METERS * hCam) + Math.sqrt(2 * EARTH_RADIUS_METERS * hLayer);
        const shellRadius = Math.min(140_000, Math.max(35_000, horizonDist * 1.15));
        const altDiff = Math.abs(camAlt - layer.baseMeters);
        const altFade = smoothstep01(altDiff / ALTITUDE_FADE_BAND_METERS);
        const isAbove = smoothstep01((camAlt - layer.baseMeters + 60) / 120);
        const uvOffsetEast = mod1((anchorEastM - layer.windEastMps * simTime) / TILE_METERS);
        const uvOffsetNorth = mod1((anchorNorthM - layer.windNorthMps * simTime) / TILE_METERS);

        slot.uvOffsetEast = uvOffsetEast;
        slot.uvOffsetNorth = uvOffsetNorth;
        slot.shellRadius = shellRadius;
        slot.altFade = altFade;

        if (altFade <= 0.001) {
          if (slot.enabled) {
            slot.mesh.setEnabled(false);
            slot.enabled = false;
          }
          continue;
        }

        const mat = slot.material;
        mat.setVector3("uEyePos", eyePos);
        mat.setVector3("uEyeEast", eyeEast);
        mat.setVector3("uEyeNorth", eyeNorth);
        mat.setVector3("uEyeUp", eyeUp);
        v4Shell.set(shellRadius, layer.baseMeters, camAlt, EARTH_RADIUS_METERS);
        v4Uv.set(uvOffsetEast, uvOffsetNorth, i * 0.41, i * 0.29);
        mat.setVector4("uShellParams", v4Shell);
        mat.setVector4("uUvOffset", v4Uv);
        mat.setVector3("uSunDir", sunDir);
        mat.setVector3("uSunLight", sunLight);
        mat.setVector3("uSkyLight", skyLight);
        mat.setVector3("uHorizonColor", horizonColor);
        v4Cloud.set(cover, altFade, isAbove, hazeRate);
        v4SunHoriz.set(sunUvE, sunUvN, frame.outputMode, i * 0.53);
        mat.setVector4("uCloudParams", v4Cloud);
        mat.setVector4("uSunHoriz", v4SunHoriz);

        if (!slot.enabled) {
          slot.mesh.setEnabled(true);
          slot.enabled = true;
        }
      }
    },

    hide() {
      if (disposed) return;
      for (const slot of slots) {
        if (slot.enabled) {
          slot.mesh.setEnabled(false);
          slot.enabled = false;
        }
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const slot of slots) {
        slot.mesh.dispose();
        slot.material.dispose();
      }
      noiseTexture.dispose();
    },

    getLayerState(index) {
      const slot = slots[index];
      return {
        enabled: slot.enabled,
        uvOffsetEast: slot.uvOffsetEast,
        uvOffsetNorth: slot.uvOffsetNorth,
        shellRadius: slot.shellRadius,
        altFade: slot.altFade,
      };
    },
  };
}
