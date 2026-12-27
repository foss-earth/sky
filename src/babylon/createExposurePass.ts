import {
  Camera,
  Constants,
  PostProcess,
  ShaderLanguage,
  type AbstractEngine,
  type InternalTexture,
  type Scene,
} from "@babylonjs/core";
import {
  EXPOSURE_HISTOGRAM_BINS,
  LDR_ENCODE_N,
  LDR_ENCODE_SIGMA,
  SPACE_FLOOR_CD_PER_M2,
  meterPatternIndex,
  toneOperatorIndex,
  type ExposurePipeline,
  type MeterPattern,
  type ToneOperator,
} from "../exposure/exposureModel.js";
import { whiteLuminanceForEv100 } from "../skyState.js";
import {
  EXPOSURE_HISTOGRAM_WGSL,
  EXPOSURE_TONEMAP_SHADER_NAME,
  exposureToneMapDefines,
  registerExposureShaders,
} from "./exposureShaders.js";

/** Exact PostProcess name recognized by `spatialUpscalingPostProcess.ts` so EASU attaches after it. */
export const EXPOSURE_TONEMAP_POST_PROCESS_NAME = "ExposureToneMap";

export interface ExposurePassCost {
  histogramGpuMs: number;
  readbackLatencyMs: number;
  toneMapGpuMs: number;
  rtBytes: number;
  dispatches: number;
}

export interface ExposurePassConfig {
  enabled: boolean;
  pipeline: ExposurePipeline;
  toneOperator: ToneOperator;
  meterPattern: MeterPattern;
  evBase: number;
  evDisplay: number;
  rendererExposureEV: number;
  nakaExponent: number;
  scotopicStrength: number;
  meterHz: number;
  /** When false (e.g. fixed exposure mode), PostProcess 0 still tone-maps but skips compute histogram dispatches. */
  meteringActive: boolean;
  /** Ratio `lampsScale / scale` (>= 1) for boosted optimized night lights, used to recover unboosted physical radiance in the histogram. */
  lampBoost?: number;
}

export interface ExposurePassOptions {
  scene: Scene;
  engine: AbstractEngine;
  clock?: () => number;
  /** Which cameras may receive ExposureToneMap (default: non-XR cameras). */
  accepts?: (camera: Camera) => boolean;
  /** Invoked asynchronously when a 64-bin GPU histogram readback resolves, tagged with its exact `frameEvBase`. */
  onHistogram: (bins: Uint32Array, frameEvBase: number) => void;
  /**
   * Asks the host to render one more frame. Rendering is demand-driven, so a frame whose reading was
   * skipped (throttled, or one already in flight) would otherwise never be metered: the last reading
   * would stay stale and the exposure could settle on a view the camera has already left.
   */
  requestFrame?: () => void;
}

export interface ExposurePass {
  sync(config: ExposurePassConfig): void;
  /** True when `ExposureToneMap` PostProcess 0 is currently attached and active on the camera. */
  isActive(): boolean;
  /** Effective GPU pipeline currently active (`hdr-gpu` | `ldr-gpu` | null when detached / analytical / legacy). */
  activeGpuPipeline(): "hdr-gpu" | "ldr-gpu" | null;
  getCost(): ExposurePassCost;
  /** Forces the next rendered frame to dispatch a histogram readback immediately (ignoring throttle). */
  invalidateThrottle(): void;
  suspend(): void;
  resume(): void;
  dispose(): void;
}

type CameraPasses = Camera & { _postProcesses: Array<PostProcess | null> };
type MutableRatioPass = { _options: number | { width: number; height: number } };
type WebGpuEngineInternal = AbstractEngine & { _device?: GPUDevice };
type HardwareTextureInternal = {
  underlyingResource?: GPUTexture;
  view?: GPUTextureView;
};

// Standard WebGPU bitmask constants (avoid ambient @webgpu/types global dependency).
const GPU_SHADER_STAGE_COMPUTE = 0x4;
const GPU_BUFFER_USAGE_MAP_READ = 0x0001;
const GPU_BUFFER_USAGE_COPY_SRC = 0x0004;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const GPU_MAP_MODE_READ = 0x0001;

const HISTOGRAM_BUFFER_BYTES = EXPOSURE_HISTOGRAM_BINS * 4; // 256 B
const PARAMS_BUFFER_BYTES = 32; // 8 x 4 B (aligned to 16 B)

function passesOf(camera: Camera): Array<PostProcess | null> {
  return (camera as CameraPasses)._postProcesses;
}

function isXrCamera(camera: Camera): boolean {
  return camera.isRigCamera || camera.cameraRigMode !== Camera.RIG_MODE_NONE;
}

function setPassRatio(pass: PostProcess, ratio: number): void {
  const target = pass as unknown as MutableRatioPass;
  if (typeof target._options === "number" && Math.abs(target._options - ratio) <= 1e-4) return;
  target._options = ratio;
  pass.markTextureDirty();
}

function readEasuRatio(camera: Camera): number {
  const list = passesOf(camera);
  for (const pass of list) {
    if (pass && (pass.name === "EASU" || pass.name === "TemporalUpscale")) {
      const opts = (pass as unknown as MutableRatioPass)._options;
      if (typeof opts === "number" && Number.isFinite(opts) && opts > 0) return opts;
    }
  }
  return 1;
}

function gpuDeviceOf(engine: AbstractEngine): GPUDevice | null {
  if (!engine.isWebGPU) return null;
  const device = (engine as WebGpuEngineInternal)._device;
  return device && typeof device.createComputePipeline === "function" ? device : null;
}

function gpuTextureOf(internal: InternalTexture | null | undefined): { texture: GPUTexture; view: GPUTextureView | null } | null {
  const hw = internal?._hardwareTexture as HardwareTextureInternal | null | undefined;
  if (!hw?.underlyingResource) return null;
  return { texture: hw.underlyingResource, view: hw.view ?? null };
}

/**
 * Manages Stage 5 (`ExposureToneMap` at `camera._postProcesses[0]`, strictly before EASU/RCAS/Panini)
 * and Stage 2 (in-place WebGPU 64-bin compute histogram + double-buffered 256 B `mapAsync` readback).
 *
 * Strictly zero extra render targets when disabled or in `analytical` / `legacy` modes,
 * and zero GPU dispatches when idle (demand-driven rendering).
 */
export function createExposurePass(options: ExposurePassOptions): ExposurePass {
  registerExposureShaders();
  const { scene, engine, onHistogram } = options;
  const clock = options.clock ?? (() => performance.now());

  let disposed = false;
  let suspended = false;
  let camera: Camera | null = null;
  let pass: PostProcess | null = null;
  let passPipeline: "hdr-gpu" | "ldr-gpu" | null = null;
  let passDefines = "";
  let generation = 0;

  const config: ExposurePassConfig = {
    enabled: false,
    pipeline: "hdr-gpu",
    toneOperator: "naka-rushton",
    meterPattern: "fovea",
    evBase: 12,
    evDisplay: 12,
    rendererExposureEV: 0,
    nakaExponent: 0.85,
    scotopicStrength: 0.35,
    meterHz: 3,
    meteringActive: false,
    lampBoost: 1,
  };

  // Compute histogram WebGPU resources (lazily created for current GPUDevice)
  let computeDevice: GPUDevice | null = null;
  let computePipeline: GPUComputePipeline | null = null;
  let bindGroupLayout: GPUBindGroupLayout | null = null;
  let globalBinsBuffer: GPUBuffer | null = null;
  let paramsBuffer: GPUBuffer | null = null;
  let stagingBuffers: [GPUBuffer, GPUBuffer] | null = null;
  let stagingSlot = 0;
  let inFlight = false;
  let lastDispatchMs = -Infinity;
  /** A frame wanted a reading while one was in flight; take another as soon as it lands. */
  let pendingMeter = false;
  let trailingTimer: ReturnType<typeof setTimeout> | null = null;
  const paramsU32 = new Uint32Array(8);
  const paramsF32 = new Float32Array(paramsU32.buffer);
  const readbackBins = new Uint32Array(EXPOSURE_HISTOGRAM_BINS);
  // Keyed per GPUTexture so temporal ping-ponging between TemporalInputA/B avoids recreating bind groups.
  let cachedBindGroups = new WeakMap<GPUTexture, { view: GPUTextureView; bindGroup: GPUBindGroup }>();
  const NAKA_ANCHOR_SCALE = 0.79 / 0.21;
  let cachedGain = 1;
  let cachedOpIdx = toneOperatorIndex(config.toneOperator);
  let cachedDisplayWhite = whiteLuminanceForEv100(config.evDisplay);
  let cachedSigmaPowN = Math.pow(0.18, config.nakaExponent) * NAKA_ANCHOR_SCALE;

  // Per-frame capture recorded inside PostProcess.onApply
  let renderedThisFrame = false;
  let renderedEvBase = 12;
  let renderedLampBoost = 1;
  let renderedTexture: InternalTexture | null = null;
  let renderedWidth = 0;
  let renderedHeight = 0;

  // Instrumentation
  const cost: ExposurePassCost = {
    histogramGpuMs: 0,
    readbackLatencyMs: 0,
    toneMapGpuMs: 0,
    rtBytes: 0,
    dispatches: 0,
  };

  const accepted = (candidate: Camera | null): candidate is Camera =>
    candidate !== null && !isXrCamera(candidate) && (options.accepts?.(candidate) ?? true);

  const attachedTo = (target: Camera | null): boolean =>
    target !== null && pass !== null && passesOf(target).includes(pass);

  function clearTrailing(): void {
    if (trailingTimer !== null) clearTimeout(trailingTimer);
    trailingTimer = null;
    pendingMeter = false;
  }

  /** Takes the reading a throttled frame skipped, once the throttle allows, by rendering one more frame. */
  function scheduleTrailingMeter(waitMs: number): void {
    if (trailingTimer !== null || !options.requestFrame) return;
    const scheduledAfter = lastDispatchMs;
    trailingTimer = setTimeout(() => {
      trailingTimer = null;
      if (disposed || suspended || lastDispatchMs > scheduledAfter) return;
      options.requestFrame?.();
    }, Math.max(1, Math.ceil(waitMs)) + 2);
  }

  function destroyComputeResources(): void {
    generation++;
    inFlight = false;
    clearTrailing();
    globalBinsBuffer?.destroy();
    paramsBuffer?.destroy();
    if (stagingBuffers) {
      stagingBuffers[0].destroy();
      stagingBuffers[1].destroy();
    }
    globalBinsBuffer = null;
    paramsBuffer = null;
    stagingBuffers = null;
    computePipeline = null;
    bindGroupLayout = null;
    computeDevice = null;
    cachedBindGroups = new WeakMap();
    renderedThisFrame = false;
    renderedTexture = null;
  }

  function ensureComputeResources(): boolean {
    const device = gpuDeviceOf(engine);
    if (!device) return false;
    if (computeDevice === device && computePipeline && globalBinsBuffer && paramsBuffer && stagingBuffers) {
      return true;
    }
    destroyComputeResources();
    try {
      const module = device.createShaderModule({
        label: "foss-earth-exposure-histogram",
        code: EXPOSURE_HISTOGRAM_WGSL,
      });
      bindGroupLayout = device.createBindGroupLayout({
        label: "foss-earth-exposure-histogram-bgl",
        entries: [
          { binding: 0, visibility: GPU_SHADER_STAGE_COMPUTE, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPU_SHADER_STAGE_COMPUTE, buffer: { type: "storage" } },
          { binding: 2, visibility: GPU_SHADER_STAGE_COMPUTE, buffer: { type: "uniform" } },
        ],
      });
      computePipeline = device.createComputePipeline({
        label: "foss-earth-exposure-histogram-pipeline",
        layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
        compute: { module, entryPoint: "main" },
      });
      globalBinsBuffer = device.createBuffer({
        label: "foss-earth-exposure-histogram-bins",
        size: HISTOGRAM_BUFFER_BYTES,
        mappedAtCreation: false,
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC | GPU_BUFFER_USAGE_COPY_DST,
      });
      paramsBuffer = device.createBuffer({
        label: "foss-earth-exposure-histogram-params",
        size: PARAMS_BUFFER_BYTES,
        mappedAtCreation: false,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      });
      stagingBuffers = [
        device.createBuffer({
          label: "foss-earth-exposure-histogram-readback-0",
          size: HISTOGRAM_BUFFER_BYTES,
          mappedAtCreation: false,
          usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST,
        }),
        device.createBuffer({
          label: "foss-earth-exposure-histogram-readback-1",
          size: HISTOGRAM_BUFFER_BYTES,
          mappedAtCreation: false,
          usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST,
        }),
      ];
      computeDevice = device;
      stagingSlot = 0;
      return true;
    } catch {
      destroyComputeResources();
      return false;
    }
  }

  function detachPass(): void {
    if (!camera || !pass) return;
    const list = passesOf(camera);
    const index = list.indexOf(pass);
    camera.detachPostProcess(pass);
    if (index !== -1 && list[index] === null) list.splice(index, 1);
  }

  function destroyPass(): void {
    if (!pass) return;
    generation++;
    detachPass();
    pass.dispose(camera ?? undefined);
    pass = null;
    passPipeline = null;
    passDefines = "";
    renderedThisFrame = false;
    renderedTexture = null;
    cost.rtBytes = 0;
  }

  function createToneMapPass(targetPipeline: "hdr-gpu" | "ldr-gpu", initialDefines: string): PostProcess {
    const textureType =
      targetPipeline === "hdr-gpu"
        ? Constants.TEXTURETYPE_HALF_FLOAT
        : Constants.TEXTURETYPE_UNSIGNED_BYTE;
    const decodeMode = targetPipeline === "ldr-gpu" ? 1 : 0;
    const bytesPerPixel = targetPipeline === "hdr-gpu" ? 8 : 4;
    const created = new PostProcess(
      EXPOSURE_TONEMAP_POST_PROCESS_NAME,
      EXPOSURE_TONEMAP_SHADER_NAME,
      {
        uniforms: ["exposureGain", "toneParams", "photometryParams"],
        defines: engine.isWebGPU ? initialDefines : undefined,
        size: 1,
        samplingMode: Constants.TEXTURE_NEAREST_SAMPLINGMODE,
        engine,
        textureType,
        shaderLanguage: engine.isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL,
        blockCompilation: false,
      },
    );
    // Keep autoClear = true (Babylon default): as PostProcess 0, ExposureToneMap's
    // input RT receives the 3D scene directly and must clear color, depth, and stencil
    // each frame (disabling it leaves WebGPU loadOp="load" and causes frame smearing).
    created.onApply = effect => {
      effect.setFloat("exposureGain", cachedGain);
      effect.setFloat4("toneParams", cachedOpIdx, config.nakaExponent, config.scotopicStrength, decodeMode);
      effect.setFloat4("photometryParams", cachedDisplayWhite, LDR_ENCODE_SIGMA, 1 / LDR_ENCODE_N, cachedSigmaPowN);

      renderedThisFrame = true;
      renderedEvBase = config.evBase;
      renderedLampBoost = Math.max(1, config.lampBoost ?? 1);
      // A temporal chain rotates the first pass's target to retain previous
      // hardware depth. Meter the target Babylon actually bound this frame.
      const forced = (created as unknown as { _forcedOutputTexture?: { texture: InternalTexture | null } })._forcedOutputTexture;
      renderedTexture = (forced ?? created.inputTexture)?.texture ?? null;
      renderedWidth = Math.max(created.width, 0);
      renderedHeight = Math.max(created.height, 0);
      cost.rtBytes = renderedWidth * renderedHeight * bytesPerPixel;
    };
    return created;
  }

  function wantedGpuPipeline(): "hdr-gpu" | "ldr-gpu" | null {
    if (!config.enabled || !engine.isWebGPU) return null;
    if (config.pipeline === "hdr-gpu" || config.pipeline === "ldr-gpu") return config.pipeline;
    return null;
  }

  function ensureIndexZero(target: Camera, targetPass: PostProcess): void {
    const list = passesOf(target);
    const currentIndex = list.indexOf(targetPass);
    if (currentIndex === 0) return;
    if (currentIndex !== -1) {
      target.detachPostProcess(targetPass);
      if (list[currentIndex] === null) list.splice(currentIndex, 1);
    }
    target.attachPostProcess(targetPass, 0);
  }

  // The auxiliary compass camera shares the main framebuffer. Moving this
  // pass to it would detach the primary depth history twice per presentation.
  const primaryCamera = (): Camera | null => scene.activeCameras?.[0] ?? scene.activeCamera;

  function reconcile(): void {
    if (disposed || suspended) return;
    const nextCamera = primaryCamera();
    if (camera !== nextCamera) {
      detachPass();
      camera = nextCamera;
    }

    const wanted = wantedGpuPipeline();
    if (!wanted || !accepted(camera)) {
      destroyPass();
      if (!wanted) destroyComputeResources();
      return;
    }

    if (pass && passPipeline !== wanted) {
      destroyPass();
    }

    const desiredDefines = engine.isWebGPU
      ? exposureToneMapDefines(wanted, config.toneOperator, config.scotopicStrength)
      : "";
    if (!pass) {
      pass = createToneMapPass(wanted, desiredDefines);
      passPipeline = wanted;
      passDefines = desiredDefines;
    } else if (engine.isWebGPU && passDefines !== desiredDefines) {
      pass.updateEffect(desiredDefines);
      passDefines = desiredDefines;
    }

    const ratio = readEasuRatio(camera);
    setPassRatio(pass, ratio);
    ensureIndexZero(camera, pass);
    if (cost.rtBytes === 0 && engine.getRenderWidth() > 0 && engine.getRenderHeight() > 0) {
      const w = Math.max(1, Math.round(engine.getRenderWidth() * ratio));
      const h = Math.max(1, Math.round(engine.getRenderHeight() * ratio));
      cost.rtBytes = w * h * (wanted === "hdr-gpu" ? 8 : 4);
    }
  }

  function dispatchHistogramIfDue(): void {
    if (!renderedThisFrame) return;
    renderedThisFrame = false;

    if (disposed || suspended || !pass || !passPipeline || !config.meteringActive) return;
    if (inFlight) {
      pendingMeter = true;
      return;
    }

    const nowMs = clock();
    const minIntervalMs = 1000 / Math.max(0.5, config.meterHz);
    if (nowMs - lastDispatchMs < minIntervalMs) {
      scheduleTrailingMeter(minIntervalMs - (nowMs - lastDispatchMs));
      return;
    }

    const gpuTex = gpuTextureOf(renderedTexture);
    if (!gpuTex) return;
    if (!ensureComputeResources()) return;
    if (!computeDevice || !computePipeline || !bindGroupLayout || !globalBinsBuffer || !paramsBuffer || !stagingBuffers) {
      return;
    }

    // Ensure the source texture supports TEXTURE_BINDING (Babylon PostProcess input textures do).
    if ((gpuTex.texture.usage & GPU_TEXTURE_USAGE_TEXTURE_BINDING) === 0) return;

    const staging = stagingBuffers[stagingSlot];
    stagingSlot = 1 - stagingSlot;

    const frameEvBase = renderedEvBase;
    const white = whiteLuminanceForEv100(frameEvBase);
    paramsU32[0] = meterPatternIndex(config.meterPattern);
    paramsU32[1] = passPipeline === "ldr-gpu" ? 1 : 0;
    paramsF32[2] = SPACE_FLOOR_CD_PER_M2 / Math.max(white, 1e-12);
    paramsF32[3] = LDR_ENCODE_SIGMA;
    paramsF32[4] = 1 / LDR_ENCODE_N;
    paramsF32[5] = renderedLampBoost;
    paramsF32[6] = renderedLampBoost > 1.001 ? 1 / renderedLampBoost : 1;
    paramsF32[7] = 0;

    const submitStartMs = clock();
    try {
      computeDevice.queue.writeBuffer(paramsBuffer, 0, paramsU32);
      const explicitView = gpuTex.view;
      const cached = cachedBindGroups.get(gpuTex.texture);
      let bindGroup = cached && (explicitView === null || cached.view === explicitView) ? cached.bindGroup : null;
      if (!bindGroup) {
        const view = explicitView ?? gpuTex.texture.createView();
        bindGroup = computeDevice.createBindGroup({
          label: "foss-earth-exposure-histogram-bg",
          layout: bindGroupLayout,
          entries: [
            { binding: 0, resource: view },
            { binding: 1, resource: { buffer: globalBinsBuffer } },
            { binding: 2, resource: { buffer: paramsBuffer } },
          ],
        });
        cachedBindGroups.set(gpuTex.texture, { view, bindGroup });
      }
      const encoder = computeDevice.createCommandEncoder({
        label: "foss-earth-exposure-histogram-enc",
      });
      encoder.clearBuffer(globalBinsBuffer, 0, HISTOGRAM_BUFFER_BYTES);
      const computePass = encoder.beginComputePass({
        label: "foss-earth-exposure-histogram-pass",
      });
      computePass.setPipeline(computePipeline);
      computePass.setBindGroup(0, bindGroup);
      computePass.dispatchWorkgroups(4, 4, 1);
      computePass.end();
      encoder.copyBufferToBuffer(globalBinsBuffer, 0, staging, 0, HISTOGRAM_BUFFER_BYTES);
      computeDevice.queue.submit([encoder.finish()]);
    } catch {
      return;
    }

    cost.histogramGpuMs = Math.max(0, clock() - submitStartMs);
    cost.dispatches++;
    lastDispatchMs = nowMs;
    inFlight = true;
    const capturedGeneration = generation;

    staging.mapAsync(GPU_MAP_MODE_READ).then(
      () => {
        try {
          const mapped = staging.getMappedRange();
          readbackBins.set(new Uint32Array(mapped));
          staging.unmap();
          inFlight = false;
          cost.readbackLatencyMs = Math.max(0, clock() - submitStartMs);
          if (!disposed && !suspended && config.meteringActive) {
            if (capturedGeneration === generation) onHistogram(readbackBins, frameEvBase);
            if (pendingMeter) {
              pendingMeter = false;
              options.requestFrame?.();
            }
          }
        } catch {
          inFlight = false;
        }
      },
      () => {
        inFlight = false;
      },
    );
  }

  const cameraObserver = scene.onActiveCameraChanged.add(() => {
    if (scene._isInIntermediateRendering()) return;
    reconcile();
  });
  const resizeObserver = engine.onResizeObservable.add(() => pass?.markTextureDirty());
  const endFrameObserver = engine.onEndFrameObservable.add(() => dispatchHistogramIfDue());

  return {
    sync(next) {
      if (disposed) return;
      if (config.meteringActive && !next.meteringActive) {
        // A readback from before a time adjustment must not become the
        // exposure for the newly selected sky when metering resumes.
        generation++;
        clearTrailing();
        lastDispatchMs = -Infinity;
      }
      const structuralChanged =
        config.enabled !== next.enabled
        || config.pipeline !== next.pipeline
        || config.toneOperator !== next.toneOperator
        || (config.scotopicStrength > 0.001) !== (next.scotopicStrength > 0.001)
        || camera !== primaryCamera()
        || (pass !== null && (!camera || passesOf(camera)[0] !== pass));
      config.enabled = next.enabled;
      config.pipeline = next.pipeline;
      config.toneOperator = next.toneOperator;
      config.meterPattern = next.meterPattern;
      config.evBase = next.evBase;
      config.evDisplay = next.evDisplay;
      config.rendererExposureEV = next.rendererExposureEV;
      config.nakaExponent = next.nakaExponent;
      config.scotopicStrength = next.scotopicStrength;
      config.meterHz = next.meterHz;
      config.meteringActive = next.meteringActive;
      config.lampBoost = next.lampBoost;
      cachedGain = 2 ** (config.evBase - config.evDisplay + config.rendererExposureEV);
      cachedOpIdx = toneOperatorIndex(config.toneOperator);
      cachedDisplayWhite = whiteLuminanceForEv100(config.evDisplay);
      cachedSigmaPowN = Math.pow(0.18, config.nakaExponent) * NAKA_ANCHOR_SCALE;
      if (structuralChanged || (next.enabled && !pass && engine.isWebGPU && (next.pipeline === "hdr-gpu" || next.pipeline === "ldr-gpu"))) {
        reconcile();
      } else if (pass && camera) {
        const ratio = readEasuRatio(camera);
        setPassRatio(pass, ratio);
      }
    },
    isActive: () => pass !== null && attachedTo(camera),
    activeGpuPipeline: () => (pass !== null && attachedTo(camera) ? passPipeline : null),
    getCost: () => ({ ...cost }),
    invalidateThrottle() {
      lastDispatchMs = -Infinity;
    },
    suspend() {
      suspended = true;
      destroyPass();
      destroyComputeResources();
    },
    resume() {
      if (disposed) return;
      suspended = false;
      reconcile();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      suspended = true;
      scene.onActiveCameraChanged.remove(cameraObserver);
      engine.onResizeObservable.remove(resizeObserver);
      engine.onEndFrameObservable.remove(endFrameObserver);
      destroyPass();
      destroyComputeResources();
    },
  };
}
