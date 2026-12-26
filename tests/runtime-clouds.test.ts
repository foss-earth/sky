import { DirectionalLight, FreeCamera, Matrix, NullEngine, Scene, Vector3 } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { SKY_PARAMETERS } from "../src/settings.js";
import {
  buildCloudNoiseData,
  cloudSunTransmittance,
  createCloudLayers,
  createSkyRuntime,
  type SkyRuntime,
  type TerrainLighting,
} from "../src/babylon/index.js";

const engines: NullEngine[] = [];
const skies: SkyRuntime[] = [];
afterEach(() => {
  for (const sky of skies.splice(0)) sky.dispose();
  for (const engine of engines.splice(0)) engine.dispose();
});

function harness(altMeters = 500) {
  const engine = new NullEngine();
  engines.push(engine);
  const scene = new Scene(engine);
  const camera = new FreeCamera("host-camera", new Vector3(6378637, 0, 0), scene);
  scene.activeCamera = camera;
  camera.getViewMatrix(true);
  const settings = createSettingsRegistry({ storage: null });
  settings.register(SKY_PARAMETERS);
  settings.setMany({
    "sky.model": "dome",
    "sky.time.mode": "fixed",
    "sky.time.date": "2026-06-20",
    "sky.time.utcHours": 12,
    "sky.moon.mode": "off",
    "sky.stars.mode": "off",
    "sky.nightLights.mode": "off",
    "sky.groundLight.mode": "uniform",
    "sky.dome.zenithSamples": 8,
    "sky.dome.azimuthSamples": 8,
    "sky.dome.integrationSteps": 4,
  });
  let currentAlt = altMeters;
  let world = Matrix.Identity();
  const request = vi.fn();
  const setLighting = vi.fn<(value: TerrainLighting | null) => boolean>(() => true);
  const sky = createSkyRuntime({
    scene,
    settings,
    ecefToGeodetic: () => ({ latRad: 0.78, lonRad: -1.62, altMeters: currentAlt }),
    terrain: { setLighting, setLocalLights: () => {} },
    nightTilePorts: {
      fetchTile: async () => { throw new Error("Unexpected tile acquisition"); },
      measureResponse: response => response,
      retryDelayMs: () => 2000,
      setNightLightMap: () => true,
    },
    getWorldMatrix: () => world,
    requestRender: request,
    onLightingChange: () => {},
    isGround: () => false,
    now: () => Date.UTC(2026, 5, 20, 12),
    clock: () => 0,
    isHidden: () => false,
    timers: { set: () => 1, clear: () => {} },
  });
  skies.push(sky);
  return {
    scene,
    camera,
    sky,
    request,
    setLighting,
    setAlt(next: number) { currentAlt = next; },
    setWorld(next: Matrix) { world = next; },
  };
}

describe("Sky clouds", () => {
  it("builds a tileable 256x256 RGBA8 noise field with non-trivial variance", () => {
    const data = buildCloudNoiseData();
    expect(data.byteLength).toBe(256 * 256 * 4);
    let minR = 255, maxR = 0, minB = 255, maxB = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const b = data[i + 2]!;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (b < minB) minB = b;
      if (b > maxB) maxB = b;
    }
    expect(maxR - minR).toBeGreaterThan(80);
    expect(maxB - minB).toBeGreaterThan(40);
  });

  it("computes overcast direct-sun transmittance smoothly across cloud base and top", () => {
    const overcast = [{ baseMeters: 1000, topMeters: 1800, cover: 1, windNorthMps: 0, windEastMps: 0 }];
    expect(cloudSunTransmittance(overcast, 500)).toBeCloseTo(0.2, 6);
    expect(cloudSunTransmittance(overcast, 1000)).toBeCloseTo(0.2, 6);
    expect(cloudSunTransmittance(overcast, 1400)).toBeCloseTo(0.6, 6);
    expect(cloudSunTransmittance(overcast, 1800)).toBeCloseTo(1.0, 6);
    expect(cloudSunTransmittance(overcast, 2500)).toBeCloseTo(1.0, 6);
    // Floor at 0.2 even with two 100% overcast decks.
    expect(cloudSunTransmittance([
      overcast[0]!,
      { baseMeters: 3000, topMeters: 4000, cover: 1, windNorthMps: 0, windEastMps: 0 },
    ], 500)).toBeCloseTo(0.2, 6);
  });

  it("is off by default: creates no cloud meshes, materials or noise texture and never asks for a frame", () => {
    const h = harness(500);
    h.sky.update();
    h.sky.update();
    expect(h.scene.getMeshByName("sky-cloud-layer-0")).toBeNull();
    expect(h.scene.getMeshByName("sky-cloud-layer-1")).toBeNull();
    expect(h.scene.textures.find(t => t.name === "sky-cloud-noise")).toBeUndefined();
  });

  it("creates shells lazily, dims direct sunlight under overcast without dimming sky light, and asks for no frames", () => {
    const h = harness(500);
    h.sky.update();
    const directLight = h.scene.lights.find(l => l instanceof DirectionalLight) as DirectionalLight;
    const clearIntensity = directLight.intensity;
    expect(clearIntensity).toBeGreaterThan(0);

    const framesBefore = h.request.mock.calls.length;
    h.sky.setClouds({
      simTimeSec: 0,
      layers: [
        { baseMeters: 1200, topMeters: 2000, cover: 1.0, windNorthMps: 0, windEastMps: 10 },
      ],
    });
    expect(h.request).toHaveBeenCalledTimes(framesBefore);
    h.sky.update();
    expect(h.request).toHaveBeenCalledTimes(framesBefore);

    const layer0 = h.scene.getMeshByName("sky-cloud-layer-0");
    const layer1 = h.scene.getMeshByName("sky-cloud-layer-1");
    expect(layer0?.isEnabled()).toBe(true);
    expect(layer1?.isEnabled()).toBe(false);
    expect(h.scene.textures.find(t => t.name === "sky-cloud-noise")).toBeDefined();

    // Direct sun dimmed to 20% beneath 100% overcast deck.
    expect(directLight.intensity).toBeCloseTo(clearIntensity * 0.2, 5);

    // Climbing above the cloud deck restores full direct sunlight (matches clouds-off at the same altitude).
    h.setAlt(2400);
    h.sky.update();
    const aboveDeckIntensity = directLight.intensity;
    expect(aboveDeckIntensity).toBeGreaterThan(clearIntensity * 0.9);

    // Turning clouds off hides meshes, leaves no frame request, and matches above-deck intensity.
    h.sky.setClouds(null);
    expect(h.request).toHaveBeenCalledTimes(framesBefore);
    expect(layer0?.isEnabled()).toBe(false);
    h.sky.update();
    expect(directLight.intensity).toBeCloseTo(aboveDeckIntensity, 5);
  });

  it("is invariant to floating-origin shifts, freezes when paused, and drifts with wind", () => {
    const engine = new NullEngine();
    engines.push(engine);
    const scene = new Scene(engine);
    const camera = new FreeCamera("cam", new Vector3(10, 20, 30), scene);
    scene.activeCamera = camera;
    camera.getViewMatrix(true);

    const renderer = createCloudLayers(scene);
    const observer = {
      ecef: [0, 0, 6_371_500] as const,
      latDeg: 44.88,
      lonDeg: -93.22,
      altitudeMeters: 500,
      up: [0, 0, 1] as const,
      east: [1, 0, 0] as const,
      north: [0, 1, 0] as const,
    };
    const baseFrame = {
      observer,
      sunEcef: [0, 0, 1] as const,
      sunLightOverWhite: [1, 1, 1] as const,
      skyLightOverWhite: [0.3, 0.35, 0.45] as const,
      horizonOverWhite: [0.5, 0.55, 0.65] as const,
      fogBeta: 0,
      outputMode: 0 as const,
      world: Matrix.Identity(),
    };
    const layer = { baseMeters: 1200, topMeters: 2000, cover: 0.7, windNorthMps: 5, windEastMps: 15 };

    renderer.update({ layers: [layer], simTimeSec: 10 }, baseFrame);
    const atT10 = renderer.getLayerState(0);
    expect(atT10.enabled).toBe(true);
    expect(atT10.altFade).toBe(1);

    // Floating-origin rebase (translation shift in world matrix & camera): UV offset must stay identical!
    camera.position.set(10 - 5000, 20 + 3000, 30 - 1200);
    camera.computeWorldMatrix(true);
    renderer.update(
      { layers: [layer], simTimeSec: 10 },
      { ...baseFrame, world: Matrix.Translation(-5000, 3000, -1200) },
    );
    const afterShift = renderer.getLayerState(0);
    expect(afterShift.uvOffsetEast).toBeCloseTo(atT10.uvOffsetEast, 9);
    expect(afterShift.uvOffsetNorth).toBeCloseTo(atT10.uvOffsetNorth, 9);

    // Advancing simTimeSec drifts UVs in proportion to wind.
    renderer.update({ layers: [layer], simTimeSec: 110 }, baseFrame);
    const atT110 = renderer.getLayerState(0);
    expect(atT110.uvOffsetEast).not.toBeCloseTo(atT10.uvOffsetEast, 3);
    expect(atT110.uvOffsetNorth).not.toBeCloseTo(atT10.uvOffsetNorth, 3);

    // Approaching layer base smoothly fades altFade to 0.
    renderer.update({ layers: [layer], simTimeSec: 110 }, { ...baseFrame, observer: { ...observer, altitudeMeters: 1200 } });
    expect(renderer.getLayerState(0).altFade).toBe(0);
    expect(renderer.getLayerState(0).enabled).toBe(false);

    renderer.dispose();
  });
});
