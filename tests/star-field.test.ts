import { createHash } from "node:crypto";
import { FreeCamera, Matrix, NullEngine, Quaternion, Scene, Vector3, VertexBuffer, type Mesh } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { Atmosphere, Rgb } from "../src/atmosphere.js";
import { SKY_PARAMETERS } from "../src/settings.js";
import { observerAt, PHOTOMETRY } from "../src/skyState.js";
import { celestialToEcefMatrix, loadStarCatalogue, loadStarCatalogueForMagnitude, starIlluminanceLux, type StarCatalogue } from "../src/stars.js";
import {
  createSkyRuntime, createStarField, STAR_GPU_BYTES_PER_STAR, starImageMean, starsCouldShow, visibleStarMagnitudeLimit,
  type SkyRuntime, type StarFieldView,
} from "../src/babylon/index.js";

const engines: NullEngine[] = []; const skies: SkyRuntime[] = [];
afterEach(() => { for (const sky of skies.splice(0)) sky.dispose(); for (const engine of engines.splice(0)) engine.dispose(); });

/** The runtime's star field over 0°N 0°E at midnight, in a world turned, stretched and mirrored from the Earth's axes. */
async function starsAt(utcHours: number, worldMatrix: Matrix | null) {
  const engine = new NullEngine(); engines.push(engine); const scene = new Scene(engine);
  const camera = new FreeCamera("host-camera", new Vector3(6378637, 0, 0), scene); scene.activeCamera = camera; camera.getViewMatrix(true);
  const settings = createSettingsRegistry({ storage: null }); settings.register(SKY_PARAMETERS);
  settings.setMany({ "sky.exposure.pipeline": "legacy", "sky.exposure.meterRange": { min: 1, max: 16 }, "sky.model": "dome", "sky.dome.zenithSamples": 8, "sky.dome.azimuthSamples": 8, "sky.dome.integrationSteps": 4, "sky.time.mode": "fixed", "sky.time.date": "2026-03-20", "sky.time.utcHours": utcHours, "sky.moon.mode": "off", "sky.stars.mode": "catalogue", "sky.stars.exposure": "physical", "sky.nightLights.mode": "off", "sky.groundLight.mode": "uniform" });
  let requested = 0;
  const sky = createSkyRuntime({ scene, settings, ecefToGeodetic: () => ({ latRad: 0, lonRad: 0, altMeters: 500 }), terrain: { setLighting: () => true, setLocalLights: () => {} }, nightTilePorts: { fetchTile: async () => { throw new Error("Unexpected tile acquisition"); }, measureResponse: response => response, retryDelayMs: () => 2000, setNightLightMap: () => true }, getWorldMatrix: () => worldMatrix, requestRender: () => { requested++; }, onLightingChange: () => {}, isGround: () => false, now: () => 0, clock: () => 0, isHidden: () => false, timers: { set: () => 0, clear: () => {} }, loadStars: loadStarCatalogue }); skies.push(sky);
  sky.update();
  await loadStarCatalogue();
  await Promise.resolve();
  expect(requested).toBeGreaterThan(0);
  sky.update();
  const mesh = scene.getMeshByName("sky-stars") as Mesh;
  const hash = createHash("sha256");
  for (const kind of [VertexBuffer.PositionKind, VertexBuffer.ColorKind, VertexBuffer.UVKind]) hash.update(new Uint8Array(mesh.getVerticesData(kind, false, true)!.buffer));
  hash.update(new Uint8Array(Uint32Array.from(mesh.getIndices(false, true)!).buffer));
  return { digest: hash.digest("hex"), enabled: mesh.isEnabled(false), stars: sky.getEnvironment()?.stars?.stars ?? null };
}

/** The whole catalogue over 0°N 0°E, seen through air that dims nothing, counting what is worked out for each star. */
function starSky(catalogue: StarCatalogue) {
  const work = { scene: 0, air: 0 };
  const atmosphere = { sunTransmittance(_altitude: number, _mu: number, out: Rgb) { work.air++; out[0] = 1; out[1] = 1; out[2] = 1; return out; } } as unknown as Atmosphere;
  const observer = observerAt(6378637, 0, 0, () => ({ latRad: 0, lonRad: 0, altMeters: 500 })), toEcef = celestialToEcefMatrix(Date.UTC(2026, 2, 20));
  const toScene = (x: number, y: number, z: number) => { work.scene++; return new Vector3(x, y, z); };
  const view = (scale: number, limitingMagnitude = 99): StarFieldView => ({
    catalogue, toEcef, years: 26, observer, atmosphere, solarIlluminanceAt1AuLux: PHOTOMETRY.solarIlluminanceLux,
    scale, toScene, limitingMagnitude, sizePx: 3, pixelAngle: (2 * Math.tan(0.4)) / 915,
  });
  // The least exposure at which a star could show, and the most at which none could.
  let below = 0, least = 1;
  while (!starsCouldShow(view(least))) least *= 2;
  for (let middle = (below + least) / 2; middle !== below && middle !== least; middle = (below + least) / 2) {
    if (starsCouldShow(view(middle))) least = middle; else below = middle;
  }
  return { work, view, below, least };
}

describe("star field", () => {
  // What the field held when each star's squares were worked out with Babylon's vectors, one allocated for each step.
  it("draws each star's square and colour as before, in the Earth's axes and in a world turned, stretched and mirrored", async () => {
    const turned = Matrix.Compose(new Vector3(-2, 0.5, 3), Quaternion.RotationYawPitchRoll(-0.7, 0.4, 0.1), new Vector3(5, 6, 7));
    expect(await starsAt(0, null)).toEqual({ digest: "f59197c49a8e0130e6528358ab01fc4342f9f49c2dede0eeb865559cbf85666f", enabled: true, stars: 8404 });
    expect(await starsAt(0, turned)).toEqual({ digest: "3190131463372cbc98b5ab86dc384f2d4a849827eb69e3d8c58220abc62ce41c", enabled: true, stars: 8404 });
  });

  it("computes exact visibleStarMagnitudeLimit consistent with starsCouldShow and photometry", async () => {
    const sky = starSky(await loadStarCatalogue());
    expect(visibleStarMagnitudeLimit({ ...sky.view(0) })).toBe(-Infinity);
    expect(visibleStarMagnitudeLimit({ ...sky.view(-1) })).toBe(-Infinity);
    expect(visibleStarMagnitudeLimit({ ...sky.view(Number.NaN) })).toBe(-Infinity);
    expect(visibleStarMagnitudeLimit({ ...sky.view(1), sizePx: 0 })).toBe(-Infinity);
    expect(visibleStarMagnitudeLimit({ ...sky.view(1), pixelAngle: 0 })).toBe(-Infinity);
    expect(visibleStarMagnitudeLimit({ ...sky.view(1), solarIlluminanceAt1AuLux: 0 })).toBe(-Infinity);

    // Exact consistency at the Sirius threshold (-1.46).
    expect(visibleStarMagnitudeLimit(sky.view(sky.below))).toBeLessThan(-1.46);
    expect(starsCouldShow(sky.view(sky.below))).toBe(false);
    expect(visibleStarMagnitudeLimit(sky.view(sky.least))).toBeGreaterThanOrEqual(-1.46);
    expect(visibleStarMagnitudeLimit(sky.view(sky.least))).toBeCloseTo(-1.46, 12);
    expect(starsCouldShow(sky.view(sky.least))).toBe(true);

    // Round-trip photometry: a star at the limit reaches VISIBLE_SHARE = 1/1024 with tintHeadroom = 2.
    const sample = sky.view(sky.least * 100);
    const limit = visibleStarMagnitudeLimit(sample);
    expect(limit).toBeCloseTo(-1.46 + 5, 12);
    const solidAngle = (sample.sizePx * sample.pixelAngle) ** 2;
    const peakLinear = (starIlluminanceLux(limit, sample.solarIlluminanceAt1AuLux) * 2 * sample.scale) / (solidAngle * starImageMean());
    expect(peakLinear).toBeCloseTo(1 / 1024, 12);
    // 10× wider star square spreads light over 100× solid angle -> 5 magnitudes brighter cutoff.
    expect(visibleStarMagnitudeLimit({ ...sample, sizePx: sample.sizePx * 10 })).toBeCloseTo(limit - 5, 12);
  });

  it("releases buffers and works nothing out when none could show, and prunes faint stars at the least exposure where one could", async () => {
    const sky = starSky(await loadStarCatalogue());
    const engine = new NullEngine(); engines.push(engine); const scene = new Scene(engine);
    const field = createStarField(scene, { clock: () => 0 });
    const mesh = scene.getMeshByName("sky-stars") as Mesh;
    expect(mesh.ignoreCameraMaxZ).toBe(false);

    expect(field.update(sky.view(sky.below))).toEqual({
      stars: 0, updateMs: 0, visible: false, loadedStars: 9096, gpuBytes: 0, effectiveMagnitudeLimit: -Infinity,
    });
    expect(sky.work).toEqual({ scene: 0, air: 0 });
    expect(mesh.isEnabled(false)).toBe(false);
    expect(mesh.getVerticesData(VertexBuffer.PositionKind)).toBeNull();

    // At the least exposure where a star could show, only the brightest prefix is evaluated and none reaches VISIBLE_SHARE.
    const atLeast = field.update(sky.view(sky.least));
    expect(atLeast.visible).toBe(false);
    expect(atLeast.atmosphere).toBe("page");
    expect(atLeast.stars).toBeGreaterThan(0);
    expect(atLeast.stars).toBeLessThan(100);
    expect(atLeast.gpuBytes).toBe(atLeast.stars * STAR_GPU_BYTES_PER_STAR);
    expect(sky.work).toEqual({ scene: atLeast.stars, air: atLeast.stars });
    field.dispose();
  });

  it("releases GPU buffers during daytime exposures and draws identically when darkness returns", async () => {
    const sky = starSky(await loadStarCatalogue()), night = sky.least * 1000;
    const engine = new NullEngine(); engines.push(engine);
    const [skipped, fresh] = [new Scene(engine), new Scene(engine)].map(scene => ({ scene, field: createStarField(scene, { clock: () => 0 }) }));
    const drawn = (scene: Scene) => {
      const mesh = scene.getMeshByName("sky-stars") as Mesh;
    expect(mesh.ignoreCameraMaxZ).toBe(false);
      return {
        enabled: mesh.isEnabled(false),
        positions: mesh.getVerticesData(VertexBuffer.PositionKind) ? Array.from(mesh.getVerticesData(VertexBuffer.PositionKind)!) : null,
        colors: mesh.getVerticesData(VertexBuffer.ColorKind) ? Array.from(mesh.getVerticesData(VertexBuffer.ColorKind)!) : null,
      };
    };

    const nightCost = skipped.field.update(sky.view(night));
    expect(nightCost.visible).toBe(true);
    expect(nightCost.stars).toBe(9096);
    expect(nightCost.gpuBytes).toBe(9096 * STAR_GPU_BYTES_PER_STAR);

    const dayCost = skipped.field.update(sky.view(sky.below));
    expect(dayCost).toMatchObject({ stars: 0, visible: false, gpuBytes: 0, effectiveMagnitudeLimit: -Infinity });
    expect(drawn(skipped.scene)).toEqual({ enabled: false, positions: null, colors: null });

    expect(skipped.field.update(sky.view(night)).visible).toBe(true);
    expect(fresh.field.update(sky.view(night)).visible).toBe(true);
    expect(drawn(skipped.scene)).toEqual(drawn(fresh.scene));
    for (const { field } of [skipped, fresh]) field.dispose();
  });

  it("shrinks hot GPU buffers as exposure brightens, avoids churn on small exposure ramps, and expands when tiers arrive", async () => {
    const full = await loadStarCatalogue();
    const tier0 = await loadStarCatalogueForMagnitude(3.5);
    const sky = starSky(full);
    const engine = new NullEngine(); engines.push(engine); const scene = new Scene(engine);
    const field = createStarField(scene, { clock: () => 0 });
    const mesh = scene.getMeshByName("sky-stars") as Mesh;
    expect(mesh.ignoreCameraMaxZ).toBe(false);

    // Dark night: full 8,404 stars up to limitingMagnitude 6.5.
    const scaleForLimit = (targetVisibleMag: number) => sky.least * 10 ** (0.4 * (targetVisibleMag - (-1.46)));
    const darkCost = field.update(sky.view(scaleForLimit(7.0), 6.5));
    expect(darkCost.stars).toBe(8404);
    expect(darkCost.gpuBytes).toBe(8404 * STAR_GPU_BYTES_PER_STAR);
    expect(mesh.getTotalVertices()).toBe(8404 * 4);

    // Brighten to twilight (visibleLimit = 1.3 -> effective ~3.5 -> 287 stars): GPU buffers shrink >95%.
    const twilightCost = field.update(sky.view(scaleForLimit(1.3), 6.5));
    expect(twilightCost.stars).toBe(287);
    expect(twilightCost.gpuBytes).toBe(287 * STAR_GPU_BYTES_PER_STAR);
    expect(mesh.getTotalVertices()).toBe(287 * 4);

    // Oscillating smoothly within the hysteresis band around visibleLimit 1.3 -> 0.9 -> 1.4 does not reallocate GPU buffers.
    const setVertices = vi.spyOn(mesh, "setVerticesData");
    field.update(sky.view(scaleForLimit(0.95), 6.5));
    field.update(sky.view(scaleForLimit(1.35), 6.5));
    field.update(sky.view(scaleForLimit(0.85), 6.5));
    expect(setVertices).not.toHaveBeenCalled();

    // Brighten past the hysteresis threshold (visibleLimit = 0.4 -> desired 2.4 -> 2.5): shrinks cleanly.
    const brighterCost = field.update(sky.view(scaleForLimit(0.4), 6.5));
    expect(brighterCost.stars).toBeLessThan(120);
    expect(brighterCost.gpuBytes).toBe(brighterCost.stars * STAR_GPU_BYTES_PER_STAR);
    expect(setVertices).toHaveBeenCalled();
    setVertices.mockRestore();

    // Starting with Tier 0 at night draws 287 stars, then upgrading to full catalogue immediately expands to 8,404.
    const tier0Cost = field.update({ ...sky.view(scaleForLimit(7.0), 6.5), catalogue: tier0 });
    expect(tier0Cost.stars).toBe(287);
    expect(tier0Cost.loadedStars).toBe(287);
    const expandedCost = field.update(sky.view(scaleForLimit(7.0), 6.5));
    expect(expandedCost.stars).toBe(8404);
    expect(expandedCost.loadedStars).toBe(9096);
    field.dispose();
  });
});
