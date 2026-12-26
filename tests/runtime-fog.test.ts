import { FreeCamera, Matrix, NullEngine, Scene, ShaderLanguage, Vector3, type Material } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { SKY_PARAMETERS } from "../src/settings.js";
import { CLEAR_AIR_VISIBILITY_METERS, createSkyRuntime, fogExtinction, type SkyRuntime, type TerrainLighting } from "../src/babylon/index.js";

const engines: NullEngine[] = []; const skies: SkyRuntime[] = [];
afterEach(() => { for (const sky of skies.splice(0)) sky.dispose(); for (const engine of engines.splice(0)) engine.dispose(); });

function harness(model: "lights" | "dome") {
  const engine = new NullEngine(); engines.push(engine);
  const scene = new Scene(engine);
  const camera = new FreeCamera("host-camera", new Vector3(6378637, 0, 0), scene);
  scene.activeCamera = camera; camera.getViewMatrix(true);
  const settings = createSettingsRegistry({ storage: null }); settings.register(SKY_PARAMETERS);
  settings.setMany({
    "sky.model": model, "sky.time.mode": "fixed", "sky.time.date": "2026-03-20", "sky.time.utcHours": 12, "sky.moon.mode": "off",
    "sky.stars.mode": "off", "sky.nightLights.mode": "off", "sky.groundLight.mode": "uniform",
    "sky.dome.zenithSamples": 8, "sky.dome.azimuthSamples": 8, "sky.dome.integrationSteps": 4,
  });
  const request = vi.fn();
  const setLighting = vi.fn<(value: TerrainLighting | null) => boolean>(() => true);
  const sky = createSkyRuntime({
    scene, settings, ecefToGeodetic: () => ({ latRad: 0, lonRad: 0, altMeters: 1500 }), terrain: { setLighting, setLocalLights: () => {} },
    nightTilePorts: { fetchTile: async () => { throw new Error("Unexpected tile acquisition"); }, measureResponse: response => response, retryDelayMs: () => 2000, setNightLightMap: () => true },
    getWorldMatrix: () => Matrix.Identity(), requestRender: request, onLightingChange: () => {}, isGround: () => false,
    now: () => Date.UTC(2026, 2, 20, 12), clock: () => 0, isHidden: () => false,
    timers: { set: () => 1, clear: () => {} },
  });
  skies.push(sky);
  const lastLighting = () => setLighting.mock.calls.at(-1)?.[0] ?? null;
  const domePlugin = () => (scene.getMaterialByName("sky-dome-material") as Material | null)?.pluginManager?.getPlugin("SkyDomeFog") ?? null;
  return { scene, camera, sky, request, setLighting, lastLighting, domePlugin };
}

describe("Sky fog", () => {
  it("takes only the haze thicker than the clear air the atmosphere draws", () => {
    expect(fogExtinction(CLEAR_AIR_VISIBILITY_METERS)).toBe(0);
    expect(fogExtinction(80_000)).toBe(0);
    expect(fogExtinction(Number.NaN)).toBe(0);
    expect(fogExtinction(0)).toBe(0);
    expect(fogExtinction(Infinity)).toBe(0);
    expect(fogExtinction(5_000)).toBeCloseTo(3 / 5_000 - 3 / CLEAR_AIR_VISIBILITY_METERS, 12);
  });

  it("is off by default: no fog in the terrain's light and no plugin on the dome", () => {
    const h = harness("dome");
    h.sky.update();
    h.sky.update();
    expect(h.setLighting).toHaveBeenCalled();
    for (const [value] of h.setLighting.mock.calls) expect(value?.fog ?? null).toBeNull();
    expect(h.scene.getMaterialByName("sky-dome-material")).not.toBeNull();
    expect(h.domePlugin()).toBeNull();
  });

  it("turns on and off at the next frame without asking for one, and follows the eye and new values in place", () => {
    const h = harness("dome");
    h.sky.update();
    const frames = h.request.mock.calls.length;
    h.sky.setFog({ visibilityMeters: 5_000, scaleHeightMeters: 800, groundMeters: 300 });
    expect(h.request).toHaveBeenCalledTimes(frames);
    h.sky.update();
    const fog = h.lastLighting()?.fog;
    expect(fog).toBeTruthy();
    expect(fog!.params[0]).toBeCloseTo(fogExtinction(5_000), 12);
    expect(fog!.params[1]).toBeCloseTo(1 / 800, 12);
    expect(fog!.params[2]).toBeCloseTo((1500 - 300) / 800, 9);
    expect(fog!.params[3]).toBeCloseTo(1 / (2 * 6_360_000), 6);
    expect(Math.min(...fog!.colour)).toBeGreaterThan(0);
    expect(fog!.eyePosition.map(v => v + 0)).toEqual([6378637, 0, 0]);
    const plugin = h.domePlugin() as unknown as { value: number[] } | null;
    expect(plugin).not.toBeNull();
    // The dome's depth straight up: β·H·e^−a.
    expect(plugin!.value[3]).toBeCloseTo(fogExtinction(5_000) * 800 * Math.exp(-(1500 - 300) / 800), 9);

    // A new value is the same object's uniforms, at once, and asks for no frame.
    const calls = h.setLighting.mock.calls.length;
    h.sky.setFog({ visibilityMeters: 2_000, scaleHeightMeters: 800, groundMeters: 300 });
    expect(fog!.params[0]).toBeCloseTo(fogExtinction(2_000), 12);
    expect(h.request).toHaveBeenCalledTimes(frames);
    h.camera.position.set(6378637, 100, 0);
    h.camera.computeWorldMatrix(true);
    h.sky.update();
    expect(fog!.eyePosition.map(v => v + 0)).toEqual([6378637, 100, 0]);
    expect(h.setLighting.mock.calls.length).toBe(calls);

    // Inside a cloud the haze is as thick at every height: the dome is all fog.
    h.sky.setFog({ visibilityMeters: 150, scaleHeightMeters: Infinity, groundMeters: 300 });
    expect(fog!.params[1]).toBe(0);
    expect(fog!.params[2]).toBe(0);
    expect(plugin!.value[3]).toBe(1e4);

    h.sky.setFog(null);
    expect(h.request).toHaveBeenCalledTimes(frames);
    h.sky.update();
    expect(h.lastLighting()?.fog ?? null).toBeNull();
    const defines = { SKY_DOME_FOG: true, rebuild: () => {} };
    (h.domePlugin() as unknown as { prepareDefines(d: unknown): void }).prepareDefines(defines);
    expect(defines.SKY_DOME_FOG).toBe(false);
    // SkyDomeFog blends per-fragment in both GLSL and WGSL to avoid vertex-ring banding at the horizon.
    const code = h.domePlugin() as unknown as { getCustomCode(stage: string, lang?: ShaderLanguage): Record<string, string> | null };
    expect(code.getCustomCode("vertex", ShaderLanguage.GLSL)?.CUSTOM_VERTEX_MAIN_END).toContain("vSkyDomeFogDir");
    expect(code.getCustomCode("fragment", ShaderLanguage.GLSL)?.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("skyDomeFog");
    expect(code.getCustomCode("vertex", ShaderLanguage.WGSL)?.CUSTOM_VERTEX_MAIN_END).toContain("vSkyDomeFogDir");
    expect(code.getCustomCode("fragment", ShaderLanguage.WGSL)?.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("skyDomeFog");
  });

  it("works without a dome, from the sky's mean radiance", () => {
    const h = harness("lights");
    h.sky.setFog({ visibilityMeters: 3_000, scaleHeightMeters: 1_000, groundMeters: 0 });
    h.sky.update();
    const fog = h.lastLighting()?.fog;
    expect(fog).toBeTruthy();
    expect(Math.min(...fog!.colour)).toBeGreaterThan(0);
    expect(h.domePlugin()).toBeNull();
  });
});
