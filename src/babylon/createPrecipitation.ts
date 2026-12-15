import {
  Constants,
  Material,
  Matrix,
  Mesh,
  ShaderLanguage,
  ShaderMaterial,
  Vector3,
  Vector4,
  VertexBuffer,
  type Scene,
} from "@babylonjs/core";
import type { Rgb } from "../atmosphere.js";
import type { SkyObserver } from "../skyState.js";

export type PrecipitationPhase = "none" | "rain" | "snow";

/** Active precipitation state handed to `SkyRuntime.setPrecipitation`. */
export interface SkyPrecipitation {
  /** Precipitation intensity (mm/h). <= 0 draws nothing. */
  readonly mmPerHour: number;
  /** Phase at the camera's height ("rain", "snow", or "none" above cloud base / dry). */
  readonly phase: PrecipitationPhase;
  /** Ambient wind at the camera's height, north and east components (m/s). */
  readonly windNorthMps: number;
  readonly windEastMps: number;
  /** Camera / aircraft velocity in local ENU (m/s), for velocity-tilted streaks. */
  readonly velocityNorthMps: number;
  readonly velocityEastMps: number;
  readonly velocityUpMps: number;
  /** Simulation time in seconds; freezes drops cleanly while paused. */
  readonly simTimeSec: number;
}

export interface PrecipitationLightingFrame {
  readonly observer: SkyObserver;
  /** Diffuse sky radiance (E_sky / π) scaled by 1 / sceneWhiteLuminance. */
  readonly skyLightOverWhite: Readonly<Rgb>;
  /** Direct sun illuminance scaled by 1 / sceneWhiteLuminance. */
  readonly sunLightOverWhite: Readonly<Rgb>;
  /** Output encoding mode: 0 = clamp SDR, 1 = unclamped HDR, 2 = Naka-Rushton LDR. */
  readonly outputMode: 0 | 1 | 2;
  /** Current ECEF-to-scene transform, or null if identity. */
  readonly world: Matrix | null;
}

export interface PrecipitationRenderer {
  /** Updates precipitation uniforms and active drop count. Allocates nothing. */
  update(precip: SkyPrecipitation, frame: PrecipitationLightingFrame): void;
  /** Hides precipitation mesh (0 draw calls) without disposing GPU resources. */
  hide(): void;
  /** Disposes mesh and material. */
  dispose(): void;
  /** Inspection helper for tests. */
  getState(): {
    readonly enabled: boolean;
    readonly activeDrops: number;
    readonly phase: PrecipitationPhase;
    readonly wrapPhase: readonly [number, number, number];
  };
}

export const PRECIPITATION_MAX_DROPS = 1500;
const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAIN_BOX_METERS = 24;
const SNOW_BOX_METERS = 18;
const RAIN_FALL_MPS = 8.5;
const SNOW_FALL_MPS = 1.15;
const CLEARANCE_METERS = 3.0;
const TELEPORT_RESET_METERS = 5_000;
const INV_DISPLAY_GAMMA = 1 / 2.2;
const NAKA_RUSHTON_K = 0.554784736;

/** Computes the active drop count in [0, PRECIPITATION_MAX_DROPS] from rate in mm/h. */
export function precipitationDropCount(mmPerHour: number, phase: PrecipitationPhase): number {
  if (phase === "none" || !(mmPerHour > 0)) return 0;
  const share = Math.min(1, Math.max(0.1, mmPerHour / 8));
  return Math.round(PRECIPITATION_MAX_DROPS * share);
}

function encodeDropChannel(linear: number, outputMode: 0 | 1 | 2): number {
  const lin = Math.max(0, linear);
  let encoded: number;
  if (outputMode === 2) {
    const ln = Math.pow(lin, 0.85);
    encoded = ln / (ln + NAKA_RUSHTON_K);
  } else if (outputMode === 1) {
    encoded = lin;
  } else {
    encoded = Math.min(lin, 1);
  }
  return Math.pow(Math.max(0, encoded), INV_DISPLAY_GAMMA);
}

function hash1i(index: number, salt: number): number {
  let n = Math.imul(index + 1, 374761393) + Math.imul(salt, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function buildDropGeometry(): {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
} {
  const vertexCount = PRECIPITATION_MAX_DROPS * 4;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const indices = new Uint16Array(PRECIPITATION_MAX_DROPS * 6);
  const corners: readonly (readonly [number, number])[] = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  for (let i = 0; i < PRECIPITATION_MAX_DROPS; i++) {
    const sx = hash1i(i, 11);
    const sy = hash1i(i, 29);
    const sz = hash1i(i, 47);
    const j1 = hash1i(i, 71);
    const j2 = hash1i(i, 97);
    const j3 = hash1i(i, 131);
    const baseV = i * 4;
    for (let c = 0; c < 4; c++) {
      const v = baseV + c;
      positions[v * 3] = sx;
      positions[v * 3 + 1] = sy;
      positions[v * 3 + 2] = sz;
      normals[v * 3] = j1;
      normals[v * 3 + 1] = j2;
      normals[v * 3 + 2] = j3;
      uvs[v * 2] = corners[c]![0];
      uvs[v * 2 + 1] = corners[c]![1];
    }
    const baseI = i * 6;
    indices[baseI] = baseV;
    indices[baseI + 1] = baseV + 1;
    indices[baseI + 2] = baseV + 2;
    indices[baseI + 3] = baseV;
    indices[baseI + 4] = baseV + 2;
    indices[baseI + 5] = baseV + 3;
  }
  return { positions, normals, uvs, indices };
}

const PRECIP_VERTEX_GLSL = `precision highp float;
attribute vec3 position; // drop seed in [0, 1)^3 (east, north, up)
attribute vec3 normal;   // per-drop random jitter (size, wanderPhase, alphaVar)
attribute vec2 uv;       // quad corner (-1..1, -1..1)
uniform mat4 worldViewProjection;
uniform vec3 uEyePos;
uniform vec3 uEyeEast;
uniform vec3 uEyeNorth;
uniform vec3 uEyeUp;
uniform vec3 uWrapPhase; // CPU float64 wrapped phase in [0, 1)^3 (east, north, up)
uniform vec3 uRelVel;    // relative drop velocity in scene space (m/s)
uniform vec4 uParams;    // x=boxSize, y=isSnow(0/1), z=simTimeSec, w=clearance
varying vec2 vCorner;
varying float vFade;
void main(void) {
  vec3 relFrac = fract(position - uWrapPhase) - vec3(0.5);
  vec3 localEnu = relFrac * uParams.x;
  float isSnow = uParams.y;
  if (isSnow > 0.5) {
    float phase = uParams.z * (1.1 + 0.7 * normal.x) + normal.y * 6.2831853;
    localEnu.x += sin(phase) * 0.55;
    localEnu.y += cos(phase * 0.83) * 0.55;
  }
  vec3 worldOffset = uEyeEast * localEnu.x + uEyeNorth * localEnu.y + uEyeUp * localEnu.z;
  float dist = length(worldOffset);
  float nearFade = smoothstep(uParams.w, uParams.w + 1.5, dist);
  float farFade = 1.0 - smoothstep(uParams.x * 0.34, uParams.x * 0.49, dist);
  float fade = nearFade * farFade * (0.65 + 0.35 * normal.z);

  float speed = length(uRelVel);
  vec3 axis = speed > 0.05 ? (uRelVel / speed) : -uEyeUp;
  vec3 toEye = dist > 0.05 ? (-worldOffset / dist) : uEyeNorth;
  vec3 side = cross(axis, toEye);
  float sideLen = length(side);
  float sinAngle = sideLen;
  if (sideLen < 0.02) {
    // Flying nearly parallel to drop axis: fall back to a screen-aligned basis around toEye.
    side = cross(uEyeUp, toEye);
    sideLen = length(side);
    if (sideLen < 0.02) {
      side = cross(uEyeEast, toEye);
      sideLen = max(length(side), 1e-4);
    }
  }
  side /= sideLen;
  vec3 billUp = cross(toEye, side);

  float width = isSnow > 0.5
    ? max(0.048 * (0.72 + 0.56 * normal.x), dist * 0.0048)
    : max(0.018 * (0.75 + 0.50 * normal.x), dist * 0.0022);
  float len = isSnow > 0.5
    ? width * (1.0 + min(speed * 0.015, 0.65) * sinAngle)
    : clamp(speed * 0.022, 0.25, 2.2) * (0.75 + 0.50 * normal.x);
  vec3 quadAxis = isSnow > 0.5 ? billUp : axis;
  vCorner = uv;
  vFade = fade;
  if (fade <= 0.004) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 quadPos = uEyePos + worldOffset
    + side * (uv.x * 0.5 * width)
    + quadAxis * (uv.y * 0.5 * len);
  gl_Position = worldViewProjection * vec4(quadPos, 1.0);
}`;

const PRECIP_FRAGMENT_GLSL = `precision highp float;
uniform vec4 uColorAlpha; // rgb = pre-encoded drop sRGB color, a = baseAlpha * (isSnow ? -1 : 1)
varying vec2 vCorner;
varying float vFade;
void main(void) {
  float shape;
  if (uColorAlpha.a < 0.0) {
    float r2 = dot(vCorner, vCorner);
    if (r2 >= 1.0) discard;
    shape = smoothstep(1.0, 0.12, r2);
  } else {
    float along = max(0.0, 1.0 - vCorner.y * vCorner.y);
    float across = exp(-vCorner.x * vCorner.x * 2.4);
    shape = along * across;
  }
  float alpha = shape * vFade * abs(uColorAlpha.a);
  if (alpha <= 0.004) discard;
  gl_FragColor = vec4(uColorAlpha.rgb, clamp(alpha, 0.0, 1.0));
}`;

const PRECIP_VERTEX_WGSL = /* wgsl */ `
attribute position: vec3f;
attribute normal: vec3f;
attribute uv: vec2f;
uniform worldViewProjection: mat4x4f;
uniform uEyePos: vec3f;
uniform uEyeEast: vec3f;
uniform uEyeNorth: vec3f;
uniform uEyeUp: vec3f;
uniform uWrapPhase: vec3f;
uniform uRelVel: vec3f;
uniform uParams: vec4f;
varying vCorner: vec2f;
varying vFade: f32;
@vertex fn main(input: VertexInputs) -> FragmentInputs {
  let relFrac = fract(vertexInputs.position - uniforms.uWrapPhase) - vec3f(0.5);
  var localEnu = relFrac * uniforms.uParams.x;
  let isSnow = uniforms.uParams.y;
  if (isSnow > 0.5) {
    let phase = uniforms.uParams.z * (1.1 + 0.7 * vertexInputs.normal.x) + vertexInputs.normal.y * 6.2831853;
    localEnu.x += sin(phase) * 0.55;
    localEnu.y += cos(phase * 0.83) * 0.55;
  }
  let worldOffset = uniforms.uEyeEast * localEnu.x + uniforms.uEyeNorth * localEnu.y + uniforms.uEyeUp * localEnu.z;
  let dist = length(worldOffset);
  let nearFade = smoothstep(uniforms.uParams.w, uniforms.uParams.w + 1.5, dist);
  let farFade = 1.0 - smoothstep(uniforms.uParams.x * 0.34, uniforms.uParams.x * 0.49, dist);
  let fade = nearFade * farFade * (0.65 + 0.35 * vertexInputs.normal.z);

  let speed = length(uniforms.uRelVel);
  let axis = select(-uniforms.uEyeUp, uniforms.uRelVel / max(speed, 1e-4), speed > 0.05);
  let toEye = select(uniforms.uEyeNorth, -worldOffset / max(dist, 1e-4), dist > 0.05);
  var side = cross(axis, toEye);
  var sideLen = length(side);
  let sinAngle = sideLen;
  if (sideLen < 0.02) {
    side = cross(uniforms.uEyeUp, toEye);
    sideLen = length(side);
    if (sideLen < 0.02) {
      side = cross(uniforms.uEyeEast, toEye);
      sideLen = max(length(side), 1e-4);
    }
  }
  side /= sideLen;
  let billUp = cross(toEye, side);

  let width = select(
    max(0.018 * (0.75 + 0.50 * vertexInputs.normal.x), dist * 0.0022),
    max(0.048 * (0.72 + 0.56 * vertexInputs.normal.x), dist * 0.0048),
    isSnow > 0.5,
  );
  let len = select(
    clamp(speed * 0.022, 0.25, 2.2) * (0.75 + 0.50 * vertexInputs.normal.x),
    width * (1.0 + min(speed * 0.015, 0.65) * sinAngle),
    isSnow > 0.5,
  );
  let quadAxis = select(axis, billUp, isSnow > 0.5);
  vertexOutputs.vCorner = vertexInputs.uv;
  vertexOutputs.vFade = fade;
  if (fade <= 0.004) {
    vertexOutputs.position = vec4f(2.0, 2.0, 2.0, 1.0);
  } else {
    let quadPos = uniforms.uEyePos + worldOffset
      + side * (vertexInputs.uv.x * 0.5 * width)
      + quadAxis * (vertexInputs.uv.y * 0.5 * len);
    vertexOutputs.position = uniforms.worldViewProjection * vec4f(quadPos, 1.0);
  }
}`;

const PRECIP_FRAGMENT_WGSL = /* wgsl */ `
uniform uColorAlpha: vec4f;
varying vCorner: vec2f;
varying vFade: f32;
@fragment fn main(input: FragmentInputs) -> FragmentOutputs {
  var shape: f32;
  if (uniforms.uColorAlpha.w < 0.0) {
    let r2 = dot(input.vCorner, input.vCorner);
    if (r2 >= 1.0) { discard; }
    shape = smoothstep(1.0, 0.12, r2);
  } else {
    let along = max(0.0, 1.0 - input.vCorner.y * input.vCorner.y);
    let across = exp(-input.vCorner.x * input.vCorner.x * 2.4);
    shape = along * across;
  }
  let alpha = shape * input.vFade * abs(uniforms.uColorAlpha.w);
  if (alpha <= 0.004) { discard; }
  fragmentOutputs.color = vec4f(uniforms.uColorAlpha.xyz, clamp(alpha, 0.0, 1.0));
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
 * Lazily-created renderer for velocity-stretched rain streaks and falling snow.
 * Nothing in here is created until precipitation is enabled and active.
 */
export function createPrecipitation(scene: Scene): PrecipitationRenderer {
  const engine = scene.getEngine();
  const isWebGPU = engine.isWebGPU;
  const shaderLanguage = isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL;

  const geom = buildDropGeometry();
  const material = new ShaderMaterial("sky-precipitation-material", scene, {
    vertexSource: isWebGPU ? PRECIP_VERTEX_WGSL : PRECIP_VERTEX_GLSL,
    fragmentSource: isWebGPU ? PRECIP_FRAGMENT_WGSL : PRECIP_FRAGMENT_GLSL,
  }, {
    attributes: ["position", "normal", "uv"],
    uniforms: [
      "worldViewProjection",
      "uEyePos", "uEyeEast", "uEyeNorth", "uEyeUp",
      "uWrapPhase", "uRelVel", "uParams",
      "uColorAlpha",
    ],
    shaderLanguage,
    needAlphaBlending: true,
  });
  material.disableDepthWrite = true;
  material.backFaceCulling = false;
  material.alphaMode = Constants.ALPHA_COMBINE;
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;

  const mesh = new Mesh("sky-precipitation", scene);
  mesh.setVerticesData(VertexBuffer.PositionKind, geom.positions, false);
  mesh.setVerticesData(VertexBuffer.NormalKind, geom.normals, false);
  mesh.setVerticesData(VertexBuffer.UVKind, geom.uvs, false);
  mesh.setIndices(geom.indices, geom.positions.length / 3);
  mesh.material = material;
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.doNotSyncBoundingInfo = true;
  mesh.applyFog = false;
  mesh.renderingGroupId = 0;
  mesh.setEnabled(false);

  // Double-precision incremental ENU displacement anchor (invariant to floating-origin shifts).
  let anchorLatRad = Number.NaN;
  let anchorLonRad = Number.NaN;
  let anchorNorthM = 0;
  let anchorEastM = 0;

  const eyePos = new Vector3();
  const eyeUp = new Vector3();
  const eyeNorth = new Vector3();
  const eyeEast = new Vector3();
  const wrapPhaseVec = new Vector3();
  const relVelVec = new Vector3();
  const v4Params = new Vector4();
  const v4ColorAlpha = new Vector4();

  let enabled = false;
  let activeDrops = 0;
  let lastPhase: PrecipitationPhase = "none";
  let disposed = false;

  function transformUnit(ecef: readonly [number, number, number], world: Matrix | null, out: Vector3): void {
    if (world) Vector3.TransformNormalFromFloatsToRef(ecef[0], ecef[1], ecef[2], world, out);
    else out.set(ecef[0], ecef[1], ecef[2]);
    const len = out.length();
    if (len > 1e-12) out.scaleInPlace(1 / len);
  }

  return {
    update(precip, frame) {
      if (disposed) return;
      const eye = scene.activeCamera?.globalPosition;
      const count = precipitationDropCount(precip.mmPerHour, precip.phase);
      if (!eye || count <= 0) {
        activeDrops = 0;
        lastPhase = "none";
        if (enabled) {
          mesh.setEnabled(false);
          enabled = false;
        }
        return;
      }

      const { observer, world } = frame;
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

      const isSnow = precip.phase === "snow";
      const boxSize = isSnow ? SNOW_BOX_METERS : RAIN_BOX_METERS;
      const fallSpeed = isSnow ? SNOW_FALL_MPS : RAIN_FALL_MPS;
      const simTime = Number.isFinite(precip.simTimeSec) ? precip.simTimeSec : 0;

      // Double-precision box phase in [0, 1)^3 so drops stay anchored in world air mass as the camera moves.
      const phaseE = mod1((anchorEastM - precip.windEastMps * simTime) / boxSize);
      const phaseN = mod1((anchorNorthM - precip.windNorthMps * simTime) / boxSize);
      const phaseU = mod1((observer.altitudeMeters + fallSpeed * simTime) / boxSize);
      wrapPhaseVec.set(phaseE, phaseN, phaseU);

      // Relative velocity of drops with respect to the moving aircraft/camera, in scene space.
      const relE = precip.windEastMps - precip.velocityEastMps;
      const relN = precip.windNorthMps - precip.velocityNorthMps;
      const relU = -fallSpeed - precip.velocityUpMps;
      relVelVec.set(
        eyeEast.x * relE + eyeNorth.x * relN + eyeUp.x * relU,
        eyeEast.y * relE + eyeNorth.y * relN + eyeUp.y * relU,
        eyeEast.z * relE + eyeNorth.z * relN + eyeUp.z * relU,
      );

      // Lit by sky ambient luminance plus a small forward-scattered sun share (pre-encoded to sRGB on CPU).
      const skyGain = isSnow ? 1.35 : 1.05;
      const sunGain = (isSnow ? 0.45 : 0.40) / Math.PI;
      const r = encodeDropChannel(frame.skyLightOverWhite[0] * skyGain + frame.sunLightOverWhite[0] * sunGain, frame.outputMode);
      const g = encodeDropChannel(frame.skyLightOverWhite[1] * skyGain + frame.sunLightOverWhite[1] * sunGain, frame.outputMode);
      const b = encodeDropChannel(frame.skyLightOverWhite[2] * skyGain + frame.sunLightOverWhite[2] * sunGain, frame.outputMode);

      material.setVector3("uEyePos", eyePos);
      material.setVector3("uEyeEast", eyeEast);
      material.setVector3("uEyeNorth", eyeNorth);
      material.setVector3("uEyeUp", eyeUp);
      material.setVector3("uWrapPhase", wrapPhaseVec);
      material.setVector3("uRelVel", relVelVec);
      v4Params.set(boxSize, isSnow ? 1 : 0, simTime, CLEARANCE_METERS);
      v4ColorAlpha.set(r, g, b, isSnow ? -0.90 : 0.68);
      material.setVector4("uParams", v4Params);
      material.setVector4("uColorAlpha", v4ColorAlpha);

      // Scale rendered drop count via subMesh.indexCount with zero buffer reallocation.
      const subMesh = mesh.subMeshes?.[0];
      if (subMesh) subMesh.indexCount = count * 6;
      activeDrops = count;
      lastPhase = precip.phase;
      if (!enabled) {
        mesh.setEnabled(true);
        enabled = true;
      }
    },

    hide() {
      if (disposed) return;
      activeDrops = 0;
      lastPhase = "none";
      if (enabled) {
        mesh.setEnabled(false);
        enabled = false;
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      mesh.dispose();
      material.dispose();
    },

    getState() {
      return {
        enabled,
        activeDrops,
        phase: lastPhase,
        wrapPhase: [wrapPhaseVec.x, wrapPhaseVec.y, wrapPhaseVec.z],
      };
    },
  };
}
