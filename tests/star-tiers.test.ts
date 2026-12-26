import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FreeCamera, NullEngine, Scene, Vector3 } from "@babylonjs/core";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { SKY_PARAMETERS } from "../src/settings.js";
import { HOST_MAP_PARAMETERS } from "./host-settings.js";
import { createSkyRuntime, type SkyRuntime } from "../src/babylon/createSkyRuntime.js";
import { STAR_RECORD_BYTES, STAR_RECORDS } from "../src/starCatalogue.js";
import * as tier0 from "../src/starCatalogueTiers/tier0.js";
import * as tier1 from "../src/starCatalogueTiers/tier1.js";
import * as tier2 from "../src/starCatalogueTiers/tier2.js";
import {
  STAR_CATALOGUE_TIERS, createProgressiveStarCatalogue, decodeStarCatalogue, loadStarCatalogue,
  loadStarCatalogueForMagnitude, requiredStarTierCount, type StarCatalogue, type StarCatalogueTierModule,
} from "../src/stars.js";

const TIER_MODULES: readonly StarCatalogueTierModule[] = [tier0, tier1, tier2];

function expectCataloguesBitEqual(a: StarCatalogue, b: StarCatalogue): void {
  expect(a.count).toBe(b.count);
  for (const field of ["raDeg", "decDeg", "vmag", "colourIndex", "pmRaArcsec", "pmDecArcsec"] as const) {
    const ba = Buffer.from(a[field].buffer, a[field].byteOffset, a[field].byteLength);
    const bb = Buffer.from(b[field].buffer, b[field].byteOffset, b[field].byteLength);
    expect(Buffer.compare(ba, bb)).toBe(0);
  }
}

describe("progressive star catalogue tiers", () => {
  it("preserves exact STAR_RECORDS payload and bit-identical decoding across tiers", async () => {
    expect(STAR_RECORD_BYTES).toBe(16);
    expect(STAR_CATALOGUE_TIERS).toHaveLength(3);
    expect(STAR_CATALOGUE_TIERS.map(t => t.count)).toEqual([287, 2600, 6209]);
    expect(STAR_CATALOGUE_TIERS.at(-1)?.cumulativeCount).toBe(9096);
    expect(STAR_CATALOGUE_TIERS.reduce((sum, t) => sum + t.rawBytes, 0)).toBe(9096 * 16);
    expect(createHash("sha256").update(STAR_RECORDS).digest("hex")).toBe(
      "2227f33ea6f300b7bdd3de95d6906325d3d0fb6a6ffa0dfba09cd30f2b5df93b",
    );

    const direct = decodeStarCatalogue(STAR_RECORDS, STAR_RECORD_BYTES);
    const viaLoad = await loadStarCatalogue();
    const viaAllTiers = await loadStarCatalogueForMagnitude(Infinity);
    expectCataloguesBitEqual(viaLoad, direct);
    expectCataloguesBitEqual(viaAllTiers, direct);
  });

  it("computes requiredStarTierCount from each tier's brightest star", () => {
    expect(requiredStarTierCount(-Infinity)).toBe(0);
    expect(requiredStarTierCount(Number.NaN)).toBe(0);
    expect(requiredStarTierCount(-2)).toBe(0);
    expect(requiredStarTierCount(-1.47)).toBe(0);
    expect(requiredStarTierCount(-1.46)).toBe(1);
    expect(requiredStarTierCount(0)).toBe(1);
    expect(requiredStarTierCount(3.5)).toBe(1);
    expect(requiredStarTierCount(3.505)).toBe(1);
    expect(requiredStarTierCount(3.51)).toBe(2);
    expect(requiredStarTierCount(5.5)).toBe(2);
    expect(requiredStarTierCount(5.51)).toBe(3);
    expect(requiredStarTierCount(6.5)).toBe(3);
    expect(requiredStarTierCount(Infinity)).toBe(3);
  });

  it("loads only the required tier modules in loadStarCatalogueForMagnitude", async () => {
    const requested: number[] = [];
    const spyLoader = vi.fn(async (index: number) => {
      requested.push(index);
      return TIER_MODULES[index];
    });

    const none = await loadStarCatalogueForMagnitude(-3, spyLoader);
    expect(none.count).toBe(0);
    expect(requested).toEqual([]);

    const bright = await loadStarCatalogueForMagnitude(3.5, spyLoader);
    expect(bright.count).toBe(287);
    expect(bright.vmag[0]).toBeCloseTo(-1.46, 6);
    expect(bright.vmag[bright.count - 1]).toBeLessThanOrEqual(3.5);
    expect(requested).toEqual([0]);

    requested.length = 0;
    const medium = await loadStarCatalogueForMagnitude(5.5, spyLoader);
    expect(medium.count).toBe(2887);
    expect(medium.vmag[medium.count - 1]).toBeLessThanOrEqual(5.5);
    expect(requested).toEqual([0, 1]);

    requested.length = 0;
    const all = await loadStarCatalogueForMagnitude(6.5, spyLoader);
    expect(all.count).toBe(9096);
    expect(requested).toEqual([0, 1, 2]);
  });

  it("supports progressive loading, out-of-order tier arrival, and hot memory trimming", async () => {
    const direct = decodeStarCatalogue(STAR_RECORDS, STAR_RECORD_BYTES);
    const resolvers = new Map<number, (mod: StarCatalogueTierModule) => void>();
    const requested: number[] = [];
    const onChange = vi.fn();

    const progressive = createProgressiveStarCatalogue({
      loadTier: index => new Promise(resolve => {
        requested.push(index);
        resolvers.set(index, resolve);
      }),
      onChange,
    });

    expect(progressive.getCatalogue()).toBeNull();
    expect(progressive.getStatus()).toEqual({
      loadedTiers: 0, totalTiers: 3, loadedStars: 0, loadedMaxMagnitude: -Infinity,
      loadingTiers: 0, loading: false, hotBytes: 0,
    });

    // Daytime request loads nothing.
    expect(await progressive.ensureForMagnitude(-5)).toBeNull();
    expect(requested).toEqual([]);

    // Twilight request imports only Tier 0.
    const tier0Promise = progressive.ensureForMagnitude(2.5);
    expect(requested).toEqual([0]);
    expect(progressive.getStatus()).toMatchObject({ loadedTiers: 0, loading: true, loadingTiers: 1 });
    resolvers.get(0)!(TIER_MODULES[0]);
    const brightCat = await tier0Promise;
    expect(brightCat?.count).toBe(287);
    expect(progressive.getStatus()).toEqual({
      loadedTiers: 1, totalTiers: 3, loadedStars: 287, loadedMaxMagnitude: 3.5,
      loadingTiers: 0, loading: false, hotBytes: 287 * 24,
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Night request keeps Tier 0 and imports Tiers 1 & 2; resolve Tier 2 before Tier 1.
    const fullPromise = progressive.ensureForMagnitude(6.5);
    expect(requested).toEqual([0, 1, 2]);
    resolvers.get(2)!(TIER_MODULES[2]);
    await Promise.resolve();
    // Contiguous prefix stays at Tier 0 until Tier 1 lands.
    expect(progressive.getStatus().loadedTiers).toBe(1);
    resolvers.get(1)!(TIER_MODULES[1]);
    const fullCat = await fullPromise;
    expect(fullCat).not.toBeNull();
    expectCataloguesBitEqual(fullCat!, direct);
    expect(progressive.getStatus()).toEqual({
      loadedTiers: 3, totalTiers: 3, loadedStars: 9096, loadedMaxMagnitude: 7.96,
      loadingTiers: 0, loading: false, hotBytes: 9096 * 24,
    });

    // Brighten to twilight: trim Tiers 1 & 2 and verify compact backing ArrayBuffers (not subarray views of 9,096 stars).
    expect(progressive.trimToMagnitude(3.5)).toBe(true);
    expect(progressive.trimToMagnitude(3.5)).toBe(false);
    const trimmed = progressive.getCatalogue()!;
    expect(trimmed.count).toBe(287);
    expect(trimmed.raDeg.buffer.byteLength).toBe(287 * 4);
    expect(trimmed.vmag.buffer.byteLength).toBe(287 * 4);
    expect(progressive.getStatus()).toMatchObject({ loadedTiers: 1, loadedStars: 287, hotBytes: 287 * 24 });

    // Brighten to daylight: trim all tiers -> null catalogue, 0 hot bytes.
    expect(progressive.trimToMagnitude(-5)).toBe(true);
    expect(progressive.getCatalogue()).toBeNull();
    expect(progressive.getStatus()).toMatchObject({ loadedTiers: 0, loadedStars: 0, hotBytes: 0 });
    progressive.dispose();
  });

  it("ignores in-flight faint tiers invalidated by trimToMagnitude and retries after failures", async () => {
    const pending = new Map<number, { resolve: (m: StarCatalogueTierModule) => void; reject: (e: Error) => void }>();
    let failTier1Once = true;
    const progressive = createProgressiveStarCatalogue({
      loadTier: index => new Promise((resolve, reject) => {
        if (index === 1 && failTier1Once) {
          failTier1Once = false;
          reject(new Error("transient network error"));
          return;
        }
        pending.set(index, { resolve, reject });
      }),
    });

    // Start loading all 3 tiers; Tier 1 fails once while Tier 0 & 2 are pending.
    const firstAttempt = progressive.ensureForMagnitude(6.5);
    pending.get(0)!.resolve(TIER_MODULES[0]);
    pending.get(2)!.resolve(TIER_MODULES[2]);
    await expect(firstAttempt).rejects.toThrow("transient network error");
    // Tier 0 succeeded and is already usable; Tier 2 is parked.
    expect(progressive.getStatus().loadedTiers).toBe(1);

    // Trim to Tier 0 -> discards parked Tier 2.
    expect(progressive.trimToMagnitude(3.5)).toBe(true);
    expect(progressive.getStatus().hotBytes).toBe(287 * 24);

    // Retry loading all 3 tiers, then trim to Tier 0 while Tiers 1 & 2 are still in flight.
    const secondAttempt = progressive.ensureForMagnitude(6.5);
    expect(progressive.trimToMagnitude(3.5)).toBe(true);
    pending.get(1)!.resolve(TIER_MODULES[1]);
    pending.get(2)!.resolve(TIER_MODULES[2]);
    const settled = await secondAttempt;
    expect(settled?.count).toBe(287);
    expect(progressive.getStatus()).toMatchObject({ loadedTiers: 1, loadedStars: 287, loading: false, hotBytes: 287 * 24 });

    // Dispose ignores any subsequent resolution.
    const thirdAttempt = progressive.ensureForMagnitude(5.5);
    progressive.dispose();
    pending.get(1)!.resolve(TIER_MODULES[1]);
    expect(await thirdAttempt).toBeNull();
    expect(progressive.getCatalogue()).toBeNull();
  });
});

describe("createSkyRuntime progressive star tiering and hot-memory pruning", () => {
  const engines: NullEngine[] = [];
  const skies: SkyRuntime[] = [];
  afterEach(() => {
    while (skies.length) skies.pop()!.dispose();
    while (engines.length) engines.pop()!.dispose();
  });

  it("downloads only tiers visible at the current exposure and trims hot JS/GPU memory when exposure brightens", async () => {
    const engine = new NullEngine(); engines.push(engine);
    const scene = new Scene(engine);
    const camera = new FreeCamera("cam", new Vector3(6_378_137 + 500, 0, 0), scene);
    camera.fov = Math.PI / 3;
    scene.activeCamera = camera;
    const settings = createSettingsRegistry({ storage: null });
    settings.register([...SKY_PARAMETERS, ...HOST_MAP_PARAMETERS]);
    settings.setMany({
      "sky.model": "dome",
      "sky.time.mode": "fixed",
      "sky.time.date": "2026-06-21",
      "sky.time.utcHours": 0,
      "sky.exposure.mode": "fixed",
      "sky.exposure.ev100": 15,
      "sky.stars.mode": "catalogue",
      "sky.stars.limitingMagnitude": 6.5,
      "sky.stars.sizePx": 3,
      "sky.atmosphere.aerialPerspective": "off",
      "sky.nightLights.mode": "off",
    });

    const requestedTiers: number[] = [];
    const sky = createSkyRuntime({
      scene,
      settings,
      ecefToGeodetic: () => ({ latRad: 0, lonRad: 0, altMeters: 500 }),
      terrain: { setLighting: () => true, setLocalLights: () => {} },
      nightTilePorts: {
        fetchTile: async () => { throw new Error("Unexpected tile fetch"); },
        measureResponse: r => r,
        retryDelayMs: () => 2000,
        setNightLightMap: () => true,
      },
      getWorldMatrix: () => null,
      requestRender: () => {},
      onLightingChange: () => {},
      isGround: () => false,
      now: () => 0,
      clock: () => 0,
      isHidden: () => false,
      timers: { set: () => 0, clear: () => {} },
      loadStarTier: async index => {
        requestedTiers.push(index);
        return TIER_MODULES[index];
      },
    });
    skies.push(sky);

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    };

    // 1. Bright daylight exposure (EV 15): no star can show -> zero tiers fetched, zero hot memory.
    sky.update();
    await flush();
    sky.update();
    expect(requestedTiers).toEqual([]);
    expect(sky.getEnvironment()?.starCatalogue).toBe("not needed");
    expect(sky.getEnvironment()?.starCatalogueStatus).toMatchObject({ loadedTiers: 0, loadedStars: 0, hotBytes: 0 });
    expect(sky.getEnvironment()?.stars).toBeNull();

    // 2. Moderate exposure (EV 5): only Tier 0 bright stars can show -> fetches ONLY Tier 0, never Tiers 1 or 2.
    settings.set("sky.exposure.ev100", 5);
    sky.update();
    await flush();
    sky.update();
    expect(requestedTiers).toEqual([0]);
    expect(sky.getEnvironment()?.starCatalogue).toBe("loaded");
    expect(sky.getEnvironment()?.starCatalogueStatus).toMatchObject({ loadedTiers: 1, loadedStars: 287 });
    expect(sky.getEnvironment()?.stars?.visible).toBe(true);
    expect(sky.getEnvironment()?.stars?.stars).toBeLessThanOrEqual(287);

    // 3. Dark night exposure (EV -2): expands on demand to Tiers 1 and 2.
    settings.set("sky.exposure.ev100", -2);
    sky.update();
    await flush();
    sky.update();
    expect(requestedTiers).toEqual([0, 1, 2]);
    expect(sky.getEnvironment()?.starCatalogueStatus).toMatchObject({ loadedTiers: 3, loadedStars: 9096 });
    expect(sky.getEnvironment()?.stars?.stars).toBe(8404);

    // 4a. Exposure brightens to EV 5: hysteresis retains Tier 1 while trimming Tier 2 (6,209 faint stars) out of hot memory.
    settings.set("sky.exposure.ev100", 5);
    sky.update();
    expect(sky.getEnvironment()?.starCatalogueStatus).toMatchObject({ loadedTiers: 2, loadedStars: 2887 });
    expect(sky.getEnvironment()?.stars?.stars).toBeLessThanOrEqual(2887);

    // 4b. Exposure brightens past the Tier 1 hysteresis margin (EV 6.5): trims Tier 1 down to Tier 0 only.
    settings.set("sky.exposure.ev100", 6.5);
    sky.update();
    expect(sky.getEnvironment()?.starCatalogueStatus).toMatchObject({ loadedTiers: 1, loadedStars: 287 });
    expect(sky.getEnvironment()?.stars?.stars).toBeLessThanOrEqual(287);

    // 5. Exposure returns to bright daylight (EV 15): trims Tier 0 & releases GPU star mesh completely.
    settings.set("sky.exposure.ev100", 15);
    sky.update();
    expect(sky.getEnvironment()?.starCatalogue).toBe("not needed");
    expect(sky.getEnvironment()?.starCatalogueStatus).toMatchObject({ loadedTiers: 0, loadedStars: 0, hotBytes: 0 });
    expect(sky.getEnvironment()?.stars).toBeNull();
    expect(scene.getMeshByName("sky-stars")).toBeNull();
  });
});
