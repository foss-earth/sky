import {
  Camera, Constants, EffectRenderer, EffectWrapper, FreeCamera, Material, Matrix, Mesh,
  RawTexture, RenderTargetTexture, ShaderLanguage, ShaderMaterial, Texture, Vector3, VertexBuffer,
  type AbstractMesh, type Scene,
} from "@babylonjs/core";
import { DepthRenderer } from "@babylonjs/core/Rendering/depthRenderer.js";
import "@babylonjs/core/Rendering/depthRendererSceneComponent.js";
import { ATMOSPHERE, type Rgb } from "../atmosphere.js";
import { paniniSourceToOutputNdc } from "@foss-earth/renderer";
import { paniniDrawnProjection } from "@foss-earth/renderer/babylon";
import { cleanupAll } from "./cleanup.js";
import { readRenderTargetPixels } from "./readRenderTargetPixels.js";
import { ghostApertureIntensity, ghostOffAxisResponse, lensFlareDisplayEnergy, lensFlareStops, SUN_LENS, type LensFlareMode, type LensFlareState } from "./lensFlareModel.js";
import { DISC_SAMPLES, quadFragmentGlsl, quadFragmentWgsl, quadVertexGlsl, quadVertexWgsl, visibilityGlsl, visibilityWgsl } from "./lensFlareShaders.js";

const solarTangent = Math.tan(ATMOSPHERE.sunAngularRadius);
const solarChordRadius = 2 * Math.sin(0.5 * ATMOSPHERE.sunAngularRadius);
const probeRays = DISC_SAMPLES.map(sample => {
  const x = sample.x * solarTangent, y = sample.y * solarTangent;
  const scale = 1 / Math.hypot(x, y, 1);
  return { x: x * scale, y: y * scale, z: scale, byte: sample.index * 4 };
});

export type LensFlareOutputMode = "clamp" | "hdr" | "ldr";

export interface SunLensFlareView {
  mode: Exclude<LensFlareMode, "off">;
  direction: Vector3;
  up: Vector3;
  /** Sine of the geometric horizon's dip, negative below the observer's horizontal. */
  horizonDot: number;
  illuminance: Readonly<Rgb>;
  /** White after renderer exposure compensation (or evBase white when PostProcess 0 applies gain), cd/m². */
  white: number;
  /** Render-target output encoding: clamped SDR (default), unclamped HDR (`hdr-gpu`), or invertible LDR (`ldr-gpu`). */
  outputMode?: LensFlareOutputMode;
}

export interface SunLensFlareOptions {
  scene: Scene;
  requestRender(): void;
  clock(): number;
  timers: { set(callback: () => void, delayMs: number): number; clear(id: number): void };
}

const QUAD_CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;
const CLEAR_APERTURE = { xx: 1, xy: 0, yy: 1, energyPerArea: 1 };
let lensAtlas: { bytes: Uint8Array; means: [number, number] } | undefined;

/** Deterministic, energy-normalized glare/starburst and ghost images, in one atlas. */
function lensImage(): NonNullable<typeof lensAtlas> {
  if (lensAtlas) return lensAtlas;
  const n = SUN_LENS.imageSize, bytes = new Uint8Array(n * n * 8);
  const means: [number, number] = [0, 0];
  for (let image = 0; image < 2; image++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const u = 2 * (x + 0.5) / n - 1, v = 2 * (y + 0.5) / n - 1;
    let value: number;
    if (image === 0) {
      const r = Math.hypot(u, v), edge = Math.max(0, 1 - r * r) ** 2;
      const core = Math.exp(-r * r / (2 * SUN_LENS.coreWidth ** 2));
      const halo = 0.04 / (1 + (r / SUN_LENS.haloWidth) ** 2) ** 1.5;
      let rays = 0;
      for (let blade = 0; blade < SUN_LENS.blades / 2; blade++) {
        const a = blade * 2 * Math.PI / SUN_LENS.blades;
        const along = u * Math.cos(a) + v * Math.sin(a), across = -u * Math.sin(a) + v * Math.cos(a);
        rays += Math.exp(-0.5 * (across / SUN_LENS.rayWidth) ** 2) / (1 + (along / 0.15) ** 2);
      }
      value = (core + halo + 0.12 * rays) * edge;
    } else {
      value = ghostApertureIntensity(u, v);
    }
    // Three base-255 digits preserve faint wings without 8-bit contour bands.
    // Decoding is linear, so ordinary bilinear filtering remains correct.
    const encoded = Math.round(Math.min(1, value) * 255 ** 3);
    means[image] += encoded / 255 ** 3 / (n * n);
    const at = (y * n * 2 + image * n + x) * 4;
    bytes[at] = Math.floor(encoded / 255 ** 2);
    bytes[at + 1] = Math.floor(encoded / 255) % 255;
    bytes[at + 2] = encoded % 255;
    bytes[at + 3] = 255;
  }
  lensAtlas = { bytes, means };
  return lensAtlas;
}

/**
 * A small depth image aimed at the Sun, reduced to a visible sample count,
 * then one screen-blended (or additive in HDR) mesh. No full-screen copy or post-process chain.
 * Created only for an enabled setting, disposed when it is switched off.
 */
export function createSunLensFlare(options: SunLensFlareOptions) {
  const { scene } = options, engine = scene.getEngine(), size = SUN_LENS.probeSize;
  const shaderLanguage = engine.isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL;
  const camera = new FreeCamera("sky-flare-probe-camera", Vector3.Zero(), scene, false);
  camera.inputs.clear();
  camera.fov = 2 * ATMOSPHERE.sunAngularRadius;
  camera.fovMode = Camera.FOVMODE_VERTICAL_FIXED;
  // Explicit square projection: the main canvas is often a wide strip.
  const projection = scene.useRightHandedSystem
    ? Matrix.PerspectiveFovRH(camera.fov, 1, 0.01, 1e9, engine.isNDCHalfZRange)
    : Matrix.PerspectiveFovLH(camera.fov, 1, 0.01, 1e9, engine.isNDCHalfZRange);
  camera.freezeProjectionMatrix(projection);

  const target = new RenderTargetTexture("sky-flare-depth", size, scene, {
    generateMipMaps: false, type: Constants.TEXTURETYPE_UNSIGNED_BYTE, samplingMode: Texture.NEAREST_SAMPLINGMODE,
  });
  const depth = new DepthRenderer(scene, Constants.TEXTURETYPE_UNSIGNED_BYTE, camera, false, Texture.NEAREST_SAMPLINGMODE, false, "sky-flare-depth", target);
  // Own the target explicitly, rather than registering a second scene depth renderer.
  target.renderList = [];
  target.refreshRate = RenderTargetTexture.REFRESHRATE_RENDER_ONCE;
  target.renderParticles = false;
  target.renderSprites = false;
  target.useCameraPostProcesses = false;
  const maskBytes = new Uint8Array(size * size * 4);
  const mask = RawTexture.CreateRGBATexture(maskBytes, size, size, scene, false, false, Texture.NEAREST_SAMPLINGMODE);
  const visibility = new RenderTargetTexture("sky-flare-visibility", 1, scene, {
    generateMipMaps: false, generateDepthBuffer: false, type: Constants.TEXTURETYPE_UNSIGNED_BYTE, samplingMode: Texture.NEAREST_SAMPLINGMODE,
  });
  const reduce = new EffectWrapper({
    engine, name: "sky-flare-visibility", fragmentShader: engine.isWebGPU ? visibilityWgsl : visibilityGlsl,
    shaderLanguage, samplerNames: ["depthSampler", "maskSampler"],
  });
  const effectRenderer = new EffectRenderer(engine);
  reduce.onApplyObservable.add(() => {
    reduce.effect.setTexture("depthSampler", target);
    reduce.effect.setTexture("maskSampler", mask);
  });

  const image = lensImage();
  const atlas = RawTexture.CreateRGBATexture(image.bytes, SUN_LENS.imageSize * 2, SUN_LENS.imageSize, scene, false, false, Texture.BILINEAR_SAMPLINGMODE);
  atlas.wrapU = atlas.wrapV = Texture.CLAMP_ADDRESSMODE;
  const material = new ShaderMaterial("sky-flare-material", scene, {
    vertexSource: engine.isWebGPU ? quadVertexWgsl : quadVertexGlsl,
    fragmentSource: engine.isWebGPU ? quadFragmentWgsl : quadFragmentGlsl,
  }, { attributes: ["position", "uv", "color"], uniforms: ["ready", "clearVisibility", "outputMode"], samplers: ["imageSampler", "visibilitySampler"], shaderLanguage, needAlphaBlending: true });
  material.setTexture("imageSampler", atlas);
  material.setTexture("visibilitySampler", visibility);
  material.setFloat("ready", 0);
  material.setFloat("outputMode", 0);
  material.disableDepthWrite = true;
  material.depthFunction = Constants.ALWAYS;
  material.backFaceCulling = false;
  material.alphaMode = Constants.ALPHA_SCREENMODE;
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;
  const mesh = new Mesh("sky-sun-lens-flare", scene);
  mesh.material = material;
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.doNotSyncBoundingInfo = true;
  // Render after the world (group 0) and sprites (group 1) without clearing depth;
  // group 3 is reserved for the device-location marker which explicitly clears depth.
  scene.setRenderingAutoClearDepthStencil(2, false, false, false);
  mesh.renderingGroupId = 2;
  mesh.setEnabled(false);

  let view: SunLensFlareView | null = null, disposed = false;
  let state: LensFlareState = { mode: "glare", status: "pending", settled: false, sources: [] };
  let generation = 0, reading = false;
  let timer: number | null = null, waitingSince = 0;
  let pending = false, ready = false;
  let probing = false, maskNeedsUpload = false, maskIsFull = false;
  const readback = new Uint8Array(4);
  let checkingResources = false;
  const right = new Vector3(), up = new Vector3(), direction = new Vector3();
  const cameraInverse = new Matrix(), viewProjection = new Matrix(), savedProjection = new Matrix();
  const positions = new Float32Array(5 * 12), colors = new Float32Array(5 * 12), uvs = new Float32Array(5 * 8);
  const indices: number[] = [];
  const inset = 0.5 / SUN_LENS.imageSize;
  for (let i = 0; i < 5; i++) {
    const a = i * 4;
    indices.push(a, a + 1, a + 2, a, a + 2, a + 3);
    const imageIndex = i === 0 ? 0 : 1;
    // Half-texel inset keeps the two atlas images from bleeding together.
    QUAD_CORNERS.forEach(([s, t], corner) => {
      const at = (a + corner) * 2;
      uvs[at] = (imageIndex + (s > 0 ? 1 - inset : inset)) / 2;
      uvs[at + 1] = t > 0 ? 1 - inset : inset;
    });
  }
  mesh.setVerticesData(VertexBuffer.PositionKind, positions, true);
  mesh.setVerticesData(VertexBuffer.ColorKind, colors, true, 3);
  mesh.setVerticesData(VertexBuffer.UVKind, uvs);
  mesh.setIndices(indices);

  function cancelWait(): void {
    if (timer !== null) options.timers.clear(timer);
    timer = null;
  }

  function fail(reason: string): void {
    pending = false; ready = false;
    material.setFloat("ready", 0);
    state = { ...state, settled: true, status: "error", reason };
    cancelWait();
  }

  function resourcesReady(): boolean {
    checkingResources = true;
    const internal = scene as unknown as { _intermediateRendering?: boolean };
    const wasIntermediate = internal._intermediateRendering;
    const active = scene.activeCamera;
    let hasSavedProjection = false;
    let savedUpdateFlag = -1;
    if (probing && active) {
      const projectionMatrix = active.getProjectionMatrix();
      savedProjection.copyFrom(projectionMatrix);
      savedUpdateFlag = projectionMatrix.updateFlag;
      hasSavedProjection = true;
    }
    if (probing) internal._intermediateRendering = true;
    try { return mesh.isReady(true) && (!probing || (reduce.isReady() && target.isReadyForRendering())); }
    finally {
      if (probing) internal._intermediateRendering = wasIntermediate;
      checkingResources = false;
      if (hasSavedProjection && active && scene.activeCamera === active) {
        const current = active.getProjectionMatrix();
        if (current.updateFlag !== savedUpdateFlag) {
          current.copyFrom(savedProjection);
          scene.setTransformMatrix(active.getViewMatrix(), current);
        }
      }
    }
  }

  // Compilation is polled without drawing, with bounded backoff and a finite
  // failure state. No recurring timer remains once the material is ready.
  function waitReady(delay = 16): void {
    if (disposed || timer !== null) return;
    timer = options.timers.set(() => {
      timer = null;
      if (disposed || !pending) return;
      if (resourcesReady()) { options.requestRender(); return; }
      if (options.clock() - waitingSince > 10_000) { fail("Lens flare shaders did not become ready within 10 seconds."); return; }
      waitReady(Math.min(250, delay * 2));
    }, delay);
  }

  const nextOccluders: AbstractMesh[] = [];
  let lastOccluders: AbstractMesh[] = [];
  let hasUploadedQuads = false;
  const lastPositions = new Float32Array(positions.length);
  const lastColors = new Float32Array(colors.length);

  function setProbing(enabled: boolean): void {
    if (probing === enabled) return;
    probing = enabled;
    if (enabled) scene.customRenderTargets.push(target);
    else {
      const index = scene.customRenderTargets.indexOf(target);
      if (index >= 0) scene.customRenderTargets.splice(index, 1);
      if (lastOccluders.length > 0) {
        lastOccluders = [];
        target.renderList = [];
      }
    }
  }

  function occluders(active: Camera): AbstractMesh[] {
    nextOccluders.length = 0;
    const meshes = scene.meshes;
    const activeMask = active.layerMask;
    for (let i = 0; i < meshes.length; i += 1) {
      const m = meshes[i]!;
      if (m === mesh || !m.isVisible || m.visibility <= 0 || m.infiniteDistance || !m.isEnabled(false)
        || (m.layerMask & activeMask) === 0 || !m.material || m.material.disableDepthWrite
        || !m.isEnabled() || m.material.needAlphaBlendingForMesh(m)) continue;
      // Animated vertices, instances and custom bounds can extend outside a mesh's static box.
      if (m.skeleton || m.morphTargetManager || m.bakedVertexAnimationManager || m.hasInstances || m.hasThinInstances
        || m.isAnInstance || m.billboardMode || m.alwaysSelectAsActiveMesh || m.doNotSyncBoundingInfo
        || (m instanceof Mesh && m.hasLODLevels)) {
        nextOccluders.push(m);
        continue;
      }
      // The scene has not advanced its render ID yet. A moved mesh can still
      // claim that ID from the previous draw even though its transform changed.
      m.computeWorldMatrix(!m.isSynchronized());
      if (camera.isInFrustum(m.getBoundingInfo().boundingBox)) nextOccluders.push(m);
    }
    return nextOccluders;
  }

  function publish(source: LensFlareState["sources"][number], irradiance: Readonly<Rgb>, white: number, count: number): void {
    const fraction = count / DISC_SAMPLES.length;
    pending = false;
    state = { mode: state.mode, status: "ready", settled: true, sources: [{
      ...source, visibleFraction: fraction, stopsOverWhite: lensFlareStops(irradiance, white, fraction),
    }] };
  }

  function prepare(): void {
    if (disposed || !view) return;
    generation++;
    const active = scene.activeCamera;
    state.mode = view.mode;
    const outputMode = view.outputMode ?? "clamp";
    material.setFloat("outputMode", outputMode === "hdr" ? 1 : outputMode === "ldr" ? 2 : 0);
    // Screen blend (`src + dst*(1-src)`) turns negative when HDR values exceed 1.0; use additive in HDR.
    material.alphaMode = outputMode === "hdr" ? Constants.ALPHA_ADD : Constants.ALPHA_SCREENMODE;
    const xr = active && (active.isRigCamera || active.cameraRigMode !== Camera.RIG_MODE_NONE);
    if (!active || xr) {
      setProbing(false);
      mesh.setEnabled(false); pending = false; cancelWait();
      state = { mode: view.mode, status: xr ? "xr" : "ready", settled: true, sources: [] };
      return;
    }
    const eye = active.globalPosition;
    camera.position.copyFrom(eye);
    const viewMatrix = active.getViewMatrix();
    const projectionMatrix = active.getProjectionMatrix();
    viewMatrix.multiplyToRef(projectionMatrix, viewProjection);
    const m = viewProjection.m, axis = view.direction;
    const { x, y, z } = axis;
    const horizontal = x * m[0] + y * m[4] + z * m[8];
    const vertical = x * m[1] + y * m[5] + z * m[9];
    const w = x * m[3] + y * m[7] + z * m[11];
    const handedness = scene.useRightHandedSystem ? -1 : 1;
    const v = viewMatrix.m;
    const front = handedness * (x * v[2] + y * v[6] + z * v[10]) > 0;
    const sun = { x: horizontal / w, y: vertical / w, front };
    // Where the picture shows the sun: elsewhere under Panini. The flare is drawn there; the optics follow the true ray.
    const panini = front ? paniniDrawnProjection(active) : null;
    const shownAt = panini ? paniniSourceToOutputNdc(sun.x, sun.y, panini) : null;
    const shown = shownAt ? { x: shownAt[0], y: shownAt[1] } : sun;
    const width = engine.getRenderWidth(), height = engine.getRenderHeight();
    const viewport = active.viewport.toGlobal(width, height);
    const pixel = sun.front ? { x: viewport.x + (shown.x + 1) * viewport.width / 2, y: height - viewport.y - (shown.y + 1) * viewport.height / 2 } : null;
    const aboveHorizon = Vector3.Dot(axis, view.up) - view.horizonDot;
    // Conservative bounds for the whole disc against the four viewport planes.
    // A unit ray on the disc is at most solarChordRadius away from its center.
    const horizontalSpan = solarChordRadius * Math.hypot(m[0], m[4], m[8]);
    const verticalSpan = solarChordRadius * Math.hypot(m[1], m[5], m[9]);
    const wSpan = solarChordRadius * Math.hypot(m[3], m[7], m[11]);
    const fullyFramed = front && w - wSpan > 0
      && Math.abs(horizontal) + horizontalSpan <= w - wSpan
      && Math.abs(vertical) + verticalSpan <= w - wSpan;
    const outsideFrame = w + wSpan <= 0
      || Math.abs(horizontal) - horizontalSpan > w + wSpan
      || Math.abs(vertical) - verticalSpan > w + wSpan;

    let possible = 0;
    if (!outsideFrame && aboveHorizon >= -solarChordRadius) {
      // Stable probe axes: roll/heading of the viewing camera cannot change the quadrature.
      Vector3.CrossToRef(axis, Math.abs(axis.y) < 0.9 ? Vector3.UpReadOnly : Vector3.RightReadOnly, right);
      right.normalize();
      Vector3.CrossToRef(right, axis, up);
      up.normalize();
      camera.upVector.copyFrom(up);
      // Use the view's near/far, including reverse-depth and backend conventions.
      camera.minZ = active.minZ;
      camera.maxZ = active.maxZ;
      const matrix = scene.useRightHandedSystem
        ? Matrix.PerspectiveFovRH(camera.fov, 1, camera.minZ, camera.maxZ, engine.isNDCHalfZRange, 0, engine.useReverseDepthBuffer)
        : Matrix.PerspectiveFovLH(camera.fov, 1, camera.minZ, camera.maxZ, engine.isNDCHalfZRange, 0, engine.useReverseDepthBuffer);
      camera.freezeProjectionMatrix(matrix);
      camera.setTarget(eye.add(axis.scale(10_000)));
      camera.getViewMatrix(true).invertToRef(cameraInverse);

      if (fullyFramed && aboveHorizon >= solarChordRadius) {
        possible = probeRays.length;
        if (!maskIsFull) {
          for (const ray of probeRays) maskBytes[ray.byte] = 255;
          maskNeedsUpload = maskIsFull = true;
        }
      } else {
        maskIsFull = false;
        for (const ray of probeRays) {
          Vector3.TransformNormalFromFloatsToRef(ray.x, ray.y, handedness * ray.z, cameraInverse, direction);
          const { x: dx, y: dy, z: dz } = direction;
          const clipW = dx * m[3] + dy * m[7] + dz * m[11];
          const contributes = Vector3.Dot(direction, view.up) >= view.horizonDot && (fullyFramed || (clipW > 0
            && Math.abs(dx * m[0] + dy * m[4] + dz * m[8]) <= clipW
            && Math.abs(dx * m[1] + dy * m[5] + dz * m[9]) <= clipW));
          const value = contributes ? 255 : 0;
          if (contributes) possible++;
          if (maskBytes[ray.byte] !== value) {
            maskBytes[ray.byte] = value;
            maskNeedsUpload = true;
          }
        }
      }
    }
    // Every requested frame may change skinning, morphs or vertex data without
    // moving a node. Read that frame's GPU result, rather than trying to infer
    // whether arbitrary host geometry changed from a transform cache.
    if (!pending) waitingSince = options.clock();
    state = { mode: view.mode, status: "pending", settled: false, sources: [{ id: "sun", pixel, visibleFraction: 0, stopsOverWhite: null }] };
    if (!possible) {
      setProbing(false);
      pending = false; ready = false; mesh.setEnabled(false); cancelWait();
      state = { mode: view.mode, status: "ready", settled: true, sources: [{ id: "sun", pixel, visibleFraction: 0, stopsOverWhite: null }] };
      return;
    }
    const list = occluders(active);
    setProbing(list.length > 0);
    material.setFloat("clearVisibility", probing ? -1 : possible / DISC_SAMPLES.length);
    if (probing) {
      if (maskNeedsUpload) {
        mask.update(maskBytes);
        maskNeedsUpload = false;
      }
      let listChanged = list.length !== lastOccluders.length;
      if (!listChanged) {
        for (let i = 0; i < list.length; i += 1) {
          if (list[i] !== lastOccluders[i]) { listChanged = true; break; }
        }
      }
      if (listChanged) {
        lastOccluders = list.slice();
        target.renderList = lastOccluders;
      }
      target.resetRefreshCounter();
    }
    pending = true;
    mesh.setEnabled(true);
    const energy = lensFlareDisplayEnergy(view.illuminance, view.white);
    const tanY = 1 / projectionMatrix.m[5], tanX = 1 / projectionMatrix.m[0];
    const drawGhosts = view.mode === "flare";
    const ghostAperture = ghostOffAxisResponse(sun.x * tanX, sun.y * tanY);
    const quad = (index: number, x: number, y: number, halfAngle: number, share: number, tint: readonly number[], imageIndex: number): void => {
      const tangent = Math.tan(halfAngle), halfX = tangent / tanX, halfY = tangent / tanY;
      const { xx, xy, yy, energyPerArea } = imageIndex === 0 ? CLEAR_APERTURE : ghostAperture;
      const scale = share * energyPerArea / (4 * tangent ** 2 * image.means[imageIndex]);
      const red = energy[0] * scale * tint[0], green = energy[1] * scale * tint[1], blue = energy[2] * scale * tint[2];
      QUAD_CORNERS.forEach(([s, t], corner) => {
        const at = (index * 4 + corner) * 3;
        positions[at] = x + (xx * s + xy * t) * halfX;
        positions[at + 1] = y + (xy * s + yy * t) * halfY;
        colors[at] = red; colors[at + 1] = green; colors[at + 2] = blue;
      });
    };
    quad(0, shown.x, shown.y, SUN_LENS.glareHalfAngle, SUN_LENS.glareShare, [1, 1, 1], 0);
    SUN_LENS.ghosts.forEach((g, i) => quad(i + 1, shown.x * (1 - g.spacing), shown.y * (1 - g.spacing), g.radius * Math.PI / 180,
      drawGhosts ? g.share : 0, g.tint, 1));
    let posChanged = !hasUploadedQuads;
    let colChanged = !hasUploadedQuads;
    if (!posChanged) {
      for (let i = 0; i < positions.length; i += 1) {
        if (positions[i] !== lastPositions[i]) { posChanged = true; break; }
      }
    }
    if (!colChanged) {
      for (let i = 0; i < colors.length; i += 1) {
        if (colors[i] !== lastColors[i]) { colChanged = true; break; }
      }
    }
    if (posChanged) {
      lastPositions.set(positions);
      mesh.updateVerticesData(VertexBuffer.PositionKind, positions, false, false);
    }
    if (colChanged) {
      lastColors.set(colors);
      mesh.updateVerticesData(VertexBuffer.ColorKind, colors, false, false);
    }
    hasUploadedQuads = true;
    ready = resourcesReady();
    material.setFloat("ready", ready ? 1 : 0);
    if (!ready) waitReady();
    else if (!probing) publish(state.sources[0], view.illuminance, view.white, possible);
  }

  target.onAfterUnbindObservable.add(() => {
    if (disposed || checkingResources || !probing || !pending || !view || !ready) return;
    // WebGPU has ended the depth render pass here. The one-pixel result is
    // consumed by the screen mesh later in this same frame, without a CPU wait.
    effectRenderer.render(reduce, visibility);
    if (reading) return;
    reading = true;
    const captured = generation, source = state.sources[0], irradiance = [...view.illuminance] as Rgb, white = view.white;
    const result = readRenderTargetPixels(visibility, readback);
    if (!result) { reading = false; fail("Lens flare visibility readback is unavailable."); return; }
    result.then(pixels => {
      reading = false;
      if (disposed) return;
      if (!pixels) { fail("Lens flare visibility readback returned no pixels."); return; }
      const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      if (captured !== generation) { if (pending) options.requestRender(); return; }
      publish(source, irradiance, white, bytes[0] + 256 * bytes[1]);
      // The picture already used this visibility. Publishing the readback does
      // not ask for a redundant frame, and a still capture can now proceed.
    }, () => { reading = false; if (!disposed) fail("Lens flare visibility readback failed."); });
  });
  const observer = scene.onBeforeRenderObservable.add(prepare);
  return {
    update(next: SunLensFlareView): void { view = next; },
    getState: (): LensFlareState => state,
    dispose(): void {
      if (disposed) return;
      disposed = true; pending = false; view = null;
      cleanupAll("Sun lens flare cleanup failed.", [
        cancelWait, () => { scene.onBeforeRenderObservable.remove(observer); },
        () => { const i = scene.customRenderTargets.indexOf(target); if (i >= 0) scene.customRenderTargets.splice(i, 1); },
        () => mesh.dispose(), () => material.dispose(), () => atlas.dispose(), () => mask.dispose(),
        () => depth.dispose(), () => target.dispose(), () => visibility.dispose(), () => reduce.dispose(), () => effectRenderer.dispose(), () => camera.dispose(),
      ]);
    },
  };
}
