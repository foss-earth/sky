import { FreeCamera, NullEngine, PostProcess, Scene, Vector3, type Camera } from "@babylonjs/core";
import { describe, expect, it } from "vitest";
import {
  EXPOSURE_TONEMAP_POST_PROCESS_NAME,
  createExposurePass,
  type ExposurePassConfig,
} from "./createExposurePass.js";

function livePasses(camera: Camera): PostProcess[] {
  return (camera as Camera & { _postProcesses: Array<PostProcess | null> })._postProcesses.filter(
    (pass): pass is PostProcess => Boolean(pass),
  );
}

function baseConfig(overrides: Partial<ExposurePassConfig> = {}): ExposurePassConfig {
  return {
    enabled: true,
    pipeline: "hdr-gpu",
    toneOperator: "naka-rushton",
    meterPattern: "fovea",
    evBase: 12,
    evDisplay: 12,
    rendererExposureEV: 0,
    nakaExponent: 0.85,
    scotopicStrength: 0.35,
    meterHz: 3,
    meteringActive: true,
    ...overrides,
  };
}

describe("createExposurePass", () => {
  it("keeps autoClear enabled on PostProcess 0 in hdr-gpu and ldr-gpu so color and depth clear every frame", () => {
    const engine = new NullEngine();
    // Simulate WebGPU capability so hdr-gpu and ldr-gpu attach ExposureToneMap.
    Object.defineProperty(engine, "isWebGPU", { value: true, configurable: true });
    const scene = new Scene(engine);
    const camera = new FreeCamera("cam", Vector3.Zero(), scene);
    scene.activeCamera = camera;

    const exposurePass = createExposurePass({
      scene,
      engine,
      onHistogram: () => {},
    });

    try {
      exposurePass.sync(baseConfig({ pipeline: "hdr-gpu" }));
      expect(exposurePass.isActive()).toBe(true);
      expect(exposurePass.activeGpuPipeline()).toBe("hdr-gpu");
      let passes = livePasses(camera);
      expect(passes).toHaveLength(1);
      expect(passes[0]?.name).toBe(EXPOSURE_TONEMAP_POST_PROCESS_NAME);
      expect(passes[0]?.autoClear).toBe(true);

      exposurePass.sync(baseConfig({ pipeline: "ldr-gpu" }));
      expect(exposurePass.isActive()).toBe(true);
      expect(exposurePass.activeGpuPipeline()).toBe("ldr-gpu");
      passes = livePasses(camera);
      expect(passes).toHaveLength(1);
      expect(passes[0]?.name).toBe(EXPOSURE_TONEMAP_POST_PROCESS_NAME);
      expect(passes[0]?.autoClear).toBe(true);

      exposurePass.sync(baseConfig({ pipeline: "analytical" }));
      expect(exposurePass.isActive()).toBe(false);
      expect(exposurePass.activeGpuPipeline()).toBeNull();
      expect(livePasses(camera)).toHaveLength(0);

      exposurePass.sync(baseConfig({ pipeline: "legacy" }));
      expect(exposurePass.isActive()).toBe(false);
      expect(exposurePass.activeGpuPipeline()).toBeNull();
      expect(livePasses(camera)).toHaveLength(0);
    } finally {
      exposurePass.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("ignores activeCamera swaps during intermediate render-target passes", () => {
    const engine = new NullEngine();
    Object.defineProperty(engine, "isWebGPU", { value: true, configurable: true });
    const scene = new Scene(engine);
    const primary = new FreeCamera("primary", Vector3.Zero(), scene);
    const probe = new FreeCamera("sky-flare-probe-camera", Vector3.Zero(), scene);
    scene.activeCamera = primary;

    const exposurePass = createExposurePass({
      scene,
      engine,
      onHistogram: () => {},
    });

    try {
      exposurePass.sync(baseConfig({ pipeline: "hdr-gpu" }));
      expect(livePasses(primary)).toHaveLength(1);
      expect(livePasses(probe)).toHaveLength(0);

      (scene as unknown as { _intermediateRendering: boolean })._intermediateRendering = true;
      scene.activeCamera = probe;
      expect(livePasses(primary)).toHaveLength(1);
      expect(livePasses(probe)).toHaveLength(0);
      scene.activeCamera = primary;
      (scene as unknown as { _intermediateRendering: boolean })._intermediateRendering = false;
      expect(livePasses(primary)).toHaveLength(1);
      expect(livePasses(probe)).toHaveLength(0);
    } finally {
      exposurePass.dispose();
      scene.dispose();
      engine.dispose();
    }
  });
});
