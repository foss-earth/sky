import type { BaseTexture } from "@babylonjs/core";
import type { Rgb } from "../atmosphere.js";
type Vec3 = readonly [number, number, number];

/**
 * Surface-anchored direct, sky and ground light for lit PBR terrain materials
 * (such as lit 3D Tiles), computed at zero ellipsoid height below the observer
 * so terrain brightness is invariant to camera climb while aircraft remain on
 * the scene's altitude-specific lights.
 */
/**
 * Finite-segment atmospheric transfer (aerial perspective) uniforms and static
 * 2D lookup tables bound on eligible terrain materials. Uses the exact same
 * physical atmosphere model as the sky dome, evaluated in linear light.
 */
export interface TerrainAerialPerspective {
  /** Phase-factored RGBA16F atlas. 32×448 in flight, 32×1792 at altitude, 64×768 in orbit. */
  lutTexture: BaseTexture;
  /** Observer position in scene coordinates before floating-origin subtraction, m. */
  eyePosition: Vec3;
  /** Live radius in the atmospheric model, separate from the radius baked into the LUT, m. */
  eyeRadiusMeters?: number;
  /** Unit vector radially outward from Earth centre at the observer, in scene coordinates. */
  eyeUp: Vec3;
  /** Unit vector toward the Sun in scene coordinates. */
  sunDirection: Vec3;
  /** [builtEyeRadiusMeters, builtHorizonMu, solarIlluminanceOverWhiteDivFp16, layout].
   * Layout 0 is finite, 1 is finite with denser descending samples, 2 is orbital terrain. */
  params: readonly [number, number, number, number];
}

/**
 * Haze and fog beyond the clear air the aerial perspective draws, from the
 * weather: an extinction that falls off exponentially above the ground. The
 * runtime updates it in place each frame; the engine compares it once a frame.
 */
export interface TerrainFog {
  /** The fog's colour in linear light, over white: the sky's horizon. */
  colour: Readonly<Rgb>;
  /** Observer position in scene coordinates before floating-origin subtraction, m. */
  eyePosition: Vec3;
  /** Unit vector radially outward from Earth centre at the observer, in scene coordinates. */
  eyeUp: Vec3;
  /**
   * [extinction at the ground, 1/m; 1 / scale height, 1/m; the eye's height
   * over the ground in scale heights, at least −2; 1 / (2 × the Earth's radius), 1/m].
   */
  params: readonly [number, number, number, number];
}

export interface TerrainSurfaceLighting {
  /** Unit vector in the scene towards the dominant surface light (Sun, or Moon at night). */
  directDirection: Vec3;
  /** Direct illuminance on a surface facing the light at sea level, over white, in each band. */
  directColor: Readonly<Rgb>;
  /** Diffuse sky radiance on a level surface at sea level (E_sky / π), over white, in each band. */
  skyColor: Readonly<Rgb>;
  /** Ground bounce luminance from below at sea level, over white, in each band. */
  groundColor: Readonly<Rgb>;
  /** Reciprocal of `sky.surface.albedoScale`, to convert local light factors to irradiance / π for PBR albedo. */
  localLightScale: number;
}

/**
 * The light map imagery is shown under, for one scene. Every quantity is
 * already over the luminance the exposure shows as white, and times the
 * reflectance one unit of linear imagery colour stands for, over π: a factor
 * on linear colour.
 *
 * Per point, the shader finds the Sun's and the Moon's height at each
 * pixel's place and reads their light on level ground there from the table,
 * so the planet seen from afar has its day, twilight and night where they
 * are. Otherwise the whole map is shown under `ambient` alone: the light
 * below the viewpoint, right near it and cheaper, for a low flight on a slow
 * device.
 */
export interface TerrainLighting {
  perPoint: boolean;
  /** The Earth's centre in the scene's coordinates, m: a pixel's up is its direction from here. */
  centre: Vec3;
  /** Unit vectors in the scene towards the Sun and the Moon at the surface reference. */
  sunDirection: Vec3;
  moonDirection: Vec3;
  /** Multiplies the table for the Sun: its illuminance above the air in each band, over white, × reflectance / π. */
  sunScale: Readonly<Rgb>;
  /** The same for the Moon; zero where it is not modelled. */
  moonScale: Readonly<Rgb>;
  /** Added everywhere: the night sky's light on the ground, or, when not per point, the whole factor. */
  ambient: Readonly<Rgb>;
  /**
   * The natural logarithm of the light on level ground at sea level, the
   * body's own and the sky's, per unit of its illuminance above the air and
   * over `groundLightWeight` of its height: four floats a sample (red,
   * green, blue and one unused), at `groundLightTableElevationDeg` of each
   * index (src/sky/skyState.ts).
   */
  table: Float32Array;
  /** The night lights, read from the map `setTerrainNightLightMap` sets; none when null or absent. */
  night?: TerrainNightLighting | null;
  /** Surface-anchored lighting for lit PBR terrain materials; absent leaves lit PBR on scene lights. */
  surfaceLit?: TerrainSurfaceLighting | null;
  /** Finite-segment aerial perspective for terrain; absent or null disables distance haze. */
  aerial?: TerrainAerialPerspective | null;
  /** Haze and fog from the weather (`SkyRuntime.setFog`); absent or null leaves the shader without it. */
  fog?: TerrainFog | null;
  /** When true (`ldr-gpu` Path 1B-ldr), encode linear output via invertible Naka-Rushton into 8-bit sRGB. */
  ldrEncode?: boolean;
  /** When true (`hdr-gpu` Path 1A), preserve unclipped display-encoded HDR RGB (> 1.0) on PBR terrain materials past Babylon's `applyImageProcessing` saturate clamp. */
  hdrUnclamped?: boolean;
  /** When true (GPU exposure pipelines with boosted night lights), encode lamp luminance share in output alpha [0.6, 1.0] so the histogram recovers unboosted physical radiance. */
  encodeLampShareAlpha?: boolean;
}

/**
 * How the radiance a satellite saw at a pixel's place, above a floor, shows
 * there (src/sky/nightLights.ts): as lamps' light on the imagery, added to
 * the factor, or as the satellite's own picture, added to the colour.
 */
export interface TerrainNightLighting {
  /** Unit vectors in the scene along the Earth's x, y and z axes, which place a pixel on the map. */
  axes: readonly [Vec3, Vec3, Vec3];
  /** Added to the factor on linear colour per nW/(cm² sr): the lamps' illuminance per unit, over white, × reflectance / π, in each band. */
  light: Readonly<Rgb>;
  /** Added to the linear colour per nW/(cm² sr): the luminance the satellite saw per unit, over white, in each band. */
  picture: Readonly<Rgb>;
  /** Radiance taken as no lamp's, nW/(cm² sr). */
  floor: number;
  /**
   * The sine of the Sun's height at or below which lamps are on, as a
   * photocell switches them where daylight has fallen to its level: each
   * place's lamps are on or off, never between. Above 1 they are on
   * everywhere, and below -1 nowhere.
   */
  switchSine: number;
}

/**
 * The night lights' map: radiance in a texture that wraps, holding a square
 * of `tiles` × `tiles` Web Mercator tiles of one zoom from column `x` and row
 * `y`, tile (x, y) in slot (x mod tiles, y mod tiles); red and green hold the
 * high and low bytes of radiance in `NIGHT_RADIANCE_UNITS`.
 */
export interface TerrainNightLightMap {
  texture: BaseTexture;
  zoom: number;
  x: number;
  y: number;
  tiles: number;
}

/** A light that reaches the ground, such as a landing light: a beam with a soft edge, or every way when both cosines are -1. */
export interface TerrainLocalLight {
  /** In the scene's coordinates, m. */
  position: Vec3;
  /** Unit vector along the beam's axis, in the scene. */
  direction: Vec3;
  /** Full intensity within the inner half-angle, none beyond the outer: their cosines. */
  cosInner: number;
  cosOuter: number;
  /** Intensity on the axis in each band, cd, over white, × reflectance / π: a factor on linear colour at one metre. */
  factor: Readonly<Rgb>;
}

/** The host engine implements these against its one terrain/material authority. */
export interface SkyTerrainPorts {
  setLighting(value: TerrainLighting | null): boolean;
  setLocalLights(value: readonly TerrainLocalLight[]): void;
}
export interface NightTilePorts {
  fetchTile(url: string, init: RequestInit): Promise<Response>;
  measureResponse(response: Response, onBytes: (bytes: number) => void): Response;
  retryDelayMs(failures: number, range: { min: number; max: number }): number;
  setNightLightMap(value: TerrainNightLightMap | null): boolean;
}
