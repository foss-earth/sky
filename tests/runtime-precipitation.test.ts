import { FreeCamera, Matrix, NullEngine, Scene, Vector3 } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { SKY_PARAMETERS } from "../src/settings.js";
import {
  PRECIPITATION_MAX_DROPS,
  createPrecipitation,
  createSkyRuntime,
  precipitationDropCount,
  type SkyRuntime,
} from "../src/babylon/index.js";

const engines: NullEngine[] = [];
const skies: SkyRuntime[] = [];
afterEach(() => {
  for (const sky of skies.splice(0)) sky.dispose();
  for (const engine of engines.splice(0)) engine.dispose();
});

function harness() {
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
  const request = vi.fn();
  const sky = createSkyRuntime({
    scene,
    settings,
    ecefToGeodetic: () => ({ latRad: 0.78, lonRad: -1.62, altMeters: 500 }),
    terrain: { setLighting: () => true, setLocalLights: () => {} },
    nightTilePorts: {
      fetchTile: async () => { throw new Error("Unexpected tile acquisition"); },
      measureResponse: response => response,
      retryDelayMs: () => 2000,
      setNightLightMap: () => true,
    },
    getWorldMatrix: () => Matrix.Identity(),
    requestRender: request,
    onLightingChange: () => {},
    isGround: () => false,
    now: () => Date.UTC(2026, 5, 20, 12),
    clock: () => 0,
    isHidden: () => false,
    timers: { set: () => 1, clear: () => {} },
  });
  skies.push(sky);
  return { scene, camera, sky, request };
}

describe("Sky precipitation", () => {
  it("scales drop count with rate and stops at 0 or phase 'none'", () => {
    expect(precipitationDropCount(0, "rain")).toBe(0);
    expect(precipitationDropCount(4, "none")).toBe(0);
    expect(precipitationDropCount(0.1, "rain")).toBe(Math.round(PRECIPITATION_MAX_DROPS * 0.1));
    expect(precipitationDropCount(4, "rain")).toBe(Math.round(PRECIPITATION_MAX_DROPS * 0.5));
    expect(precipitationDropCount(8, "snow")).toBe(PRECIPITATION_MAX_DROPS);
    expect(precipitationDropCount(25, "rain")).toBe(PRECIPITATION_MAX_DROPS);
  });

  it("is off by default: creates no precipitation mesh and never asks for a frame", () => {
    const h = harness();
    h.sky.update();
    h.sky.update();
    expect(h.scene.getMeshByName("sky-precipitation")).toBeNull();
  });

  it("creates one static mesh lazily, scales subMesh.indexCount with rate, and asks for no frames", () => {
    const h = harness();
    h.sky.update();
    const framesBefore = h.request.mock.calls.length;

    h.sky.setPrecipitation({
      mmPerHour: 4,
      phase: "rain",
      windNorthMps: 5,
      windEastMps: -3,
      velocityNorthMps: 45,
      velocityEastMps: 0,
      velocityUpMps: 0,
      simTimeSec: 12,
    });
    expect(h.request).toHaveBeenCalledTimes(framesBefore);
    h.sky.update();
    expect(h.request).toHaveBeenCalledTimes(framesBefore);

    const mesh = h.scene.getMeshByName("sky-precipitation");
    expect(mesh?.isEnabled()).toBe(true);
    expect(mesh?.subMeshes[0]?.indexCount).toBe(precipitationDropCount(4, "rain") * 6);

    // Stronger snow increases indexCount in place on the same mesh.
    h.sky.setPrecipitation({
      mmPerHour: 10,
      phase: "snow",
      windNorthMps: 2,
      windEastMps: 2,
      velocityNorthMps: 30,
      velocityEastMps: 0,
      velocityUpMps: 0,
      simTimeSec: 13,
    });
    h.sky.update();
    expect(h.scene.getMeshByName("sky-precipitation")).toBe(mesh);
    expect(mesh?.subMeshes[0]?.indexCount).toBe(PRECIPITATION_MAX_DROPS * 6);

    // Turning off hides the mesh without asking for a frame.
    h.sky.setPrecipitation(null);
    expect(h.request).toHaveBeenCalledTimes(framesBefore);
    expect(mesh?.isEnabled()).toBe(false);
  });

  it("freezes when paused and stays invariant to floating-origin shifts", () => {
    const engine = new NullEngine();
    engines.push(engine);
    const scene = new Scene(engine);
    const camera = new FreeCamera("cam", new Vector3(10, 20, 30), scene);
    scene.activeCamera = camera;
    camera.getViewMatrix(true);

    const renderer = createPrecipitation(scene);
    const observer = {
      ecef: [0, 0, 6_371_500] as const,
      latDeg: 44.88,
      lonDeg: -93.22,
      altitudeMeters: 500,
      up: [0, 0, 1] as const,
      east: [1, 0, 0] as const,
      north: [0, 1, 0] as const,
    };
    const frame = {
      observer,
      skyLightOverWhite: [0.3, 0.35, 0.45] as const,
      sunLightOverWhite: [1, 1, 1] as const,
      outputMode: 0 as const,
      world: Matrix.Identity(),
    };
    const precip = {
      mmPerHour: 4,
      phase: "rain" as const,
      windNorthMps: 4,
      windEastMps: 8,
      velocityNorthMps: 40,
      velocityEastMps: 0,
      velocityUpMps: 0,
      simTimeSec: 20,
    };

    renderer.update(precip, frame);
    const atT20 = renderer.getState();
    expect(atT20.enabled).toBe(true);
    expect(atT20.activeDrops).toBe(750);

    // Paused (same simTimeSec) + floating-origin shift: wrapPhase stays identical.
    camera.position.set(-4990, 3020, -1170);
    camera.computeWorldMatrix(true);
    renderer.update(precip, { ...frame, world: Matrix.Translation(-5000, 3000, -1200) });
    const afterShift = renderer.getState();
    expect(afterShift.wrapPhase[0]).toBeCloseTo(atT20.wrapPhase[0], 9);
    expect(afterShift.wrapPhase[1]).toBeCloseTo(atT20.wrapPhase[1], 9);
    expect(afterShift.wrapPhase[2]).toBeCloseTo(atT20.wrapPhase[2], 9);

    // Advancing simTimeSec moves drops downward and with wind.
    renderer.update({ ...precip, simTimeSec: 21 }, frame);
    const atT21 = renderer.getState();
    expect(atT21.wrapPhase[2]).not.toBeCloseTo(atT20.wrapPhase[2], 3);

    renderer.dispose();
  });
});
