import { VertexBuffer } from "@babylonjs/core/Buffers/buffer.js";
import { Camera } from "@babylonjs/core/Cameras/camera.js";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine.js";
import { Constants } from "@babylonjs/core/Engines/constants.js";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight.js";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight.js";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture.js";
import { Texture } from "@babylonjs/core/Materials/Textures/texture.js";
import { MaterialDefines } from "@babylonjs/core/Materials/materialDefines.js";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase.js";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer.js";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color.js";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { DOME_RADIUS_METERS, SkyDomeDepth } from "./skyDepth.js";
import { createSunPaths } from "./createSunPaths.js";
import type { SkyTimeControl, SkyTimePreview } from "../time.js";
import { syncExposurePresetChange, type NightLightsExposureMode, type SkyModel, type StarExposureMode } from "../settings.js";
import { cloudSunTransmittance, createCloudLayers, type CloudLayersRenderer, type SkyClouds } from "./createCloudLayers.js";
import { createPrecipitation, type PrecipitationRenderer, type SkyPrecipitation } from "./createPrecipitation.js";
import {
  EV_REF,
  EXPOSURE_PRESET_IDS,
  SETTLE_DEADBAND_EV,
  adaptExposureTarget,
  createAdaptationState,
  encodeLdrNakaRushton,
  evaluateAnalyticalFrustumPrior,
  evaluateHistogramMeter,
  isCameraTeleport,
  stepAdaptation,
  type AdaptationState,
  type CameraPoseSample,
  type ExposurePipeline,
  type ExposurePresetId,
  type FrustumBasis,
  type HistogramMeterResult,
  type MeterPattern,
  type ToneOperator,
} from "../exposure/exposureModel.js";
import { createExposurePass, type ExposurePass, type ExposurePassCost } from "./createExposurePass.js";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { isNumberRange } from "@g-ai/tabs-ui/settings";
import { ATMOSPHERE, createAtmosphere, createAtmosphereFromTables, type Atmosphere, type Rgb } from "../atmosphere.js";
import type { SkyEvaluationRequest, SkyEvaluationResult } from "../skyEvaluation.js";
import type { StarAtmosphereResult, StarEvaluationRequest } from "../starAtmosphere.js";
import type { SkyEvaluator, SkyEvaluatorStatus } from "../skyEvaluationWorker.js";
import { lunarEphemeris, type LunarEphemeris } from "../lunarPosition.js";
import { solarEphemeris, sunDirectionFrom, type SolarEphemeris } from "../solarPosition.js";
import {
  adaptMeteredSkyEv100, computeSkyIllumination, createSkyDomeGeometry, fillSkyDome, groundLightSine, groundLightTable, heightShare, horizonDipDeg, luminance,
  DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE, DEFAULT_STAR_EXPOSURE_CURVE, meterEv100, nightLightsEv100, observerAt, parseUtcDate, PHOTOMETRY, starEv100, whiteLuminanceForEv100, type NightLightsExposureCurve, type SkyDomeGeometry, type SkyIllumination, type SkyMeterPolicy, type SkyObserver, type StarExposureCurve,
} from "../skyState.js";
import { illuminancePerRadiance, luminancePerRadiance, nightLightsVisibleAtEv100, radianceAboveFloor, type NightLightPhotometry } from "../nightLights.js";
import { blackBodyTint, celestialToEcefMatrix, createProgressiveStarCatalogue, requiredStarTierCount, starDirections, yearsFromJ2000, type Matrix3, type ProgressiveStarCatalogue, type ProgressiveStarCatalogueStatus, type StarCatalogue, type StarTierLoader } from "../stars.js";
import { createGroundLightProbe, type GroundLightProbe } from "./createGroundLightProbe.js";
import { createNightLights, type NightLights, type NightLightsOptions, type NightLightsState } from "./createNightLights.js";
import { createStarField, STAR_FADE_HEADROOM_MAG, starImageMean, starPixelAngleChanged, starsCouldShow, visibleStarMagnitudeLimit, type StarField, type StarFieldCost } from "./createStarField.js";
import { cleanupAll } from "./cleanup.js";
import { DISPLAY_GAMMA, RAD_TO_DEG } from "../units.js";
import { AERIAL_CAMERA_LUT_LAYOUT, buildAerialCameraLut, buildAerialStaticLuts, type AerialCameraLut, type AerialCameraLutScratch, type AerialStaticLuts } from "../aerialPerspective.js";
import type { SkyTerrainPorts, NightTilePorts, TerrainAerialPerspective, TerrainFog, TerrainLighting, TerrainNightLighting, TerrainSurfaceLighting } from "./ports.js";
import type { SkyEcefToGeodetic } from "../skyState.js";
import { createSunLensFlare } from "./createSunLensFlare.js";
import { sunHorizonWeight, type LensFlareState } from "./lensFlareModel.js";

/**
 * The sky in the scene: the rungs of docs/proposals/sky.md that are built.
 * Everything physical is computed on the CPU by src/sky, only when the Sun,
 * the Moon or the viewpoint has moved past `sky.update.*`, and reaches the
 * scene as two lights, the dome's mesh with a colour per vertex, the stars'
 * mesh, and the light map imagery is shown under, with the night lights'
 * tiles where the Sun has set (createNightLights.ts).
 *
 * Luminance in cd/m² becomes the scene's linear value by one division, by the
 * luminance the exposure shows as white. Lights and colours are written
 * already divided, so nothing in the scene that is not physical, such as a
 * marker or a compass, changes brightness with the hour.
 */

/** The least sine of elevation the dome's fog is found at: 0.6°, past which the Earth's curvature bounds the path. */
const SKY_FOG_LEAST_SINE = "0.01";
/** Visibility of the clear air the atmosphere model already draws, m: the weather's haze adds only what is thicker. */
export const CLEAR_AIR_VISIBILITY_METERS = 30_000;
/** Koschmieder's constant: visibility is where 5% contrast is left, at an extinction of ln(1/0.05) ≈ 3 over it. */
const KOSCHMIEDER = 3;
/** The eye's least height over the ground for the fog, in scale heights: below that the ground hides the haze anyway. */
const FOG_LEAST_HEIGHT = -2;
/** The dome's fog depth straight up when the haze is as thick at every height: fully the fog's colour. */
const FOG_DOME_DEPTH_MOST = 1e4;
/** The weather's extinction beyond the clear air's at the ground, 1/m; none for a visibility that is not a positive number. */
export function fogExtinction(visibilityMeters: number): number {
  if (!(visibilityMeters > 0)) return 0;
  return Math.max(0, KOSCHMIEDER / visibilityMeters - KOSCHMIEDER / CLEAR_AIR_VISIBILITY_METERS);
}
class SkyDomeFogDefines extends MaterialDefines {
  SKY_DOME_FOG = false;
}

/**
 * Blends the dome toward the fog's colour where the weather's haze is
 * thickest, at the horizon. The haze's optical depth straight up from the eye
 * is k = β·H·e^−a, and along a ray at elevation E it is k / sin E, held at
 * that of 0.6°, about what the Earth's curvature allows. Joins the dome's
 * material only once fog is first turned on, so a sky that never had fog has
 * no trace of it; turned off, its define is gone.
 */
class SkyDomeFog extends MaterialPluginBase {
  /** The fog's colour encoded as the dome's vertices are, and in w the depth straight up. */
  readonly value: [number, number, number, number] = [0, 0, 0, 0];
  private enabled = false;

  constructor(material: StandardMaterial) {
    super(material, "SkyDomeFog", 110, new SkyDomeFogDefines(), true, true);
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.markAllDefinesAsDirty();
  }

  override isCompatible(language: ShaderLanguage): boolean {
    return language === ShaderLanguage.GLSL || language === ShaderLanguage.WGSL;
  }

  override prepareDefines(defines: SkyDomeFogDefines): void {
    // Defines made before the plugin joined do not list this name.
    const known = Object.prototype.hasOwnProperty.call(defines, "SKY_DOME_FOG");
    defines.SKY_DOME_FOG = this.enabled;
    if (!known) defines.rebuild();
  }

  override getUniforms() {
    // The shader's own uniform, declared with its define.
    return { externalUniforms: ["skyDomeFog"] };
  }

  override bindForSubMesh(_uniformBuffer: UniformBuffer, _scene: Scene, _engine: AbstractEngine, subMesh: SubMesh): void {
    if (!this.enabled) return;
    const v = this.value;
    subMesh.effect?.setFloat4("skyDomeFog", v[0], v[1], v[2], v[3]);
  }

  override getCustomCode(shaderType: string, language = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    const wgsl = language === ShaderLanguage.WGSL;
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `#ifdef SKY_DOME_FOG
${wgsl ? "varying vSkyDomeFogDir: vec3f;" : "varying vec3 vSkyDomeFogDir;"}
#endif`,
        CUSTOM_VERTEX_MAIN_END: `#ifdef SKY_DOME_FOG
${wgsl ? "vertexOutputs.vSkyDomeFogDir = vertexInputs.position;" : "vSkyDomeFogDir = position;"}
#endif`,
      };
    }
    if (shaderType === "fragment") {
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: `#ifdef SKY_DOME_FOG
${wgsl ? "uniform skyDomeFog: vec4f;\nvarying vSkyDomeFogDir: vec3f;" : "uniform vec4 skyDomeFog;\nvarying vec3 vSkyDomeFogDir;"}
#endif`,
        CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `#ifdef SKY_DOME_FOG
${wgsl
    ? `{ let skyFogSine = max(normalize(fragmentInputs.vSkyDomeFogDir).y, ${SKY_FOG_LEAST_SINE}); let skyFogShare = 1.0 - exp(-uniforms.skyDomeFog.w / skyFogSine); color = vec4f(mix(color.rgb, uniforms.skyDomeFog.rgb, skyFogShare), color.a); }`
    : `{ float skyFogSine = max(normalize(vSkyDomeFogDir).y, ${SKY_FOG_LEAST_SINE}); float skyFogShare = 1.0 - exp(-skyDomeFog.w / skyFogSine); color.rgb = mix(color.rgb, skyDomeFog.rgb, skyFogShare); }`}
#endif`,
      };
    }
    return null;
  }
}

/** The Sun's fastest motion in the sky, degrees per second: a turn of the Earth a day. */
const SUN_DEGREES_PER_SECOND = 360 / 86_400;
/** The height the air's density is followed by the haze layer below, and by the air above, m. */
const HAZE_FOLLOWED_BELOW_METERS = 6_000;
/** The share of the recompute angle the Sun's and the Moon's places may be stale by before they are found again. */
const EPHEMERIS_SHARE = 0.25;
/** A viewpoint nearer the Earth's centre than this, m, is a camera not yet placed. */
const LEAST_VIEWPOINT_RADIUS_METERS = 1e6;
/**
 * A reading of the ground's light asks for a frame only when it differs from
 * the light shown by more than this share: a still view settles, and a change
 * smaller than this is not seen on a surface lit by it.
 */
const GROUND_READING_CHANGE = 0.02;
/** Switches' sines above and below any height of the Sun's: lamps on everywhere, and off everywhere. */
const LAMPS_ALL_ON = 2;
const LAMPS_ALL_OFF = -2;
/** Extra magnitude margin before trimming loaded faint star tiers, avoiding download thrash across minor exposure changes. */
const STAR_TIER_SHRINK_HYSTERESIS_MAG = 1.0;

export interface SkyCost {
  /** Building the atmosphere's tables, the last time its parameters changed. */
  tablesMs: number;
  tableBytes: number;
  /** The last computation of the Sun's and the sky's light, and of the dome. */
  illuminationMs: number;
  domeMs: number;
  /** Samples of the model the dome's last computation took, of them the moonlit sky's, and its vertices. */
  domeSamples: number;
  moonSamples: number;
  domeVertices: number;
  /** Times the sky has been computed since it was turned on. */
  computations: number;
}

export type GroundLightSource = "off" | "uniform" | "rendered";

/** How the night lights show: as lamps' light on the imagery, as the satellite's picture, or not at all. */
export type NightLightsMode = "off" | "light" | "picture";

export interface SkyNightLights {
  mode: Exclude<NightLightsMode, "off">;
  /** Their tiles and window: what is downloaded, kept and shown. */
  state: NightLightsState;
  /**
   * The Sun's height, degrees, at or below which daylight on level ground is
   * within `sky.nightLights.switchIlluminance`, and lamps are on: each
   * place's are on or off, never between. Null before the sky is computed.
   */
  switchSunDeg: number | null;
  /**
   * Below the viewpoint: the radiance a tile here holds, nW/(cm² sr); above
   * the floor, the lamps' light on the ground, lux, and the luminance the
   * satellite saw, cd/m², as they are when on; and whether they are, by the
   * Sun's height here. Null where no tile here holds the place.
   */
  below: { radiance: number; illuminanceLux: number; luminance: number; on: boolean } | null;
  /** True when night lights are on in settings but too dim to show at the current exposure, so downloads and hot tile memory are suspended. */
  exposureHidden?: boolean;
}

export interface SkyExposureTelemetry {
  /** Requested pipeline setting (`hdr-gpu`, `ldr-gpu`, `analytical`, or `legacy`). */
  requestedPipeline: ExposurePipeline;
  /** Effective active pipeline on this hardware and camera. */
  pipeline: ExposurePipeline;
  preset: ExposurePresetId;
  toneOperator: ToneOperator;
  meterPattern: MeterPattern;
  /** Exposure the scene lights, dome, and terrain were authored at (EV100). */
  evBase: number;
  /** Smoothly adapted display exposure applied to output (EV100). */
  evDisplay: number;
  /** Current target exposure from the active meter and adaptation curve (EV100). */
  evTarget: number;
  /** Raw scene metered EV100 before perceptual adaptation compression. */
  meteredEv100: number;
  /** Spatial-weighted trimmed key EV100. */
  keyEv100: number;
  /** Highlight-protector EV100. */
  highlightEv100: number;
  /** Stage 1 25-ray analytical frustum prior EV100 (null in legacy mode). */
  priorEv100: number | null;
  /** Share of frustum taps above the 0.001 cd/m² space floor (0..1). */
  activeShare: number;
  /** True once `|evDisplay - evTarget| <= 0.03 EV` (idle render loop sleeps cleanly). */
  settled: boolean;
  /** True when PostProcess 0 owns `renderer.exposureEV` and host should hold `scene.imageProcessingConfiguration.exposure = 1`. */
  ownsExposureCompensation: boolean;
  cost: ExposurePassCost;
}

export interface SkyEnvironment {
  model: Exclude<SkyModel, "off">;
  /** The Sun's, the Moon's and the sky's light at the viewpoint, in lux and cd/m². */
  illumination: SkyIllumination;
  /** Which body the scene's directional light carries: the brighter of the two, or none below the horizon. */
  direct: "sun" | "moon" | null;
  /** The exposure in use at ISO 100. */
  ev100: number;
  /** What the meter reads, whether or not it is followed, and what adaptation makes of it. */
  meteredEv100: number;
  adaptedEv100: number;
  /** Which low-altitude metering reference is active: camera viewpoint or zero-ellipsoid surface reference. */
  meterPolicy: SkyMeterPolicy;
  /** Reference datum height used by the terrestrial meter, m above the ellipsoid. */
  terrestrialReferenceHeightMeters: number;
  /**
   * Where the meter reads: 0 the low-altitude meter (viewpoint or terrestrial surface reference),
   * 1 the light on level ground below, by the viewpoint's height through
   * `sky.exposure.groundMeterAltitude`; between, a share of the way in stops.
   */
  meterGroundShare: number;
  /** Set when metering stopped at an end of its range: the scene is darker, or brighter, than the meter would make it. */
  exposureHeld: "dark" | "bright" | null;
  /**
   * The luminance shown as the display's white before exposure compensation,
   * cd/m². An emitter of luminance L writes L / whiteLuminance to the scene.
   */
  whiteLuminance: number;
  /** The factor on map imagery's linear value below the viewpoint, or null where it is shown as photographed. */
  surfaceFactor: Rgb | null;
  /** Where the light from the ground comes from, and its luminance, cd/m² in each band. */
  groundLight: { source: GroundLightSource; luminance: Rgb; latencyMs: number | null };
  /** The stars drawn, or null with stars off or their catalogue not here. */
  stars: StarFieldCost | null;
  /** The exposure the stars are shown at: the scene's in physically faithful mode, or mapped through the two-point star curve masked by the sky's own luminance. */
  starEv100: number;
  /** The exposure street and city lights are shown at: the scene's in physically faithful mode (or fixed exposure), or mapped through the two-point night-lights curve. */
  nightLightsEv100: number;
  /**
   * The stars' catalogue: not asked for while no star could show at the
   * exposure in use, as by day; on its way; or here. Null with stars off.
   */
  starCatalogue: "not needed" | "loading" | "loaded" | null;
  /** Progressive star catalogue tier status (loaded/loading tiers and hot JS bytes), or null when off or using a custom monolithic loader. */
  starCatalogueStatus?: ProgressiveStarCatalogueStatus | null;
  /** The night lights, or null while they are off or the imagery is not lit. */
  nightLights: SkyNightLights | null;
  /** Current lens visibility, including asynchronous GPU readback readiness. */
  lensFlare: LensFlareState;
  /** Finite-segment aerial perspective status, GPU memory and fallback reason. */
  aerialPerspective: {
    mode: "off" | "on";
    status: "off" | "ready" | "unsupported";
    reason: string | null;
    gpuBytes: number;
    buildMs: number;
  };
  /** Photometric frustum metering, temporal adaptation, and tone-mapping telemetry. */
  exposure: SkyExposureTelemetry;
  cost: SkyCost;
}

/** A light that reaches the ground, such as a landing light, in the scene's coordinates. */
export interface SkyGroundLight {
  position: Vector3;
  /** Unit vector along the beam's axis. */
  direction: Vector3;
  /** Luminous intensity on the axis, cd, in each band. */
  intensityCd: Rgb;
  /** Cosines of the beam's half-angles: full within the inner, none beyond the outer; -1 and -1 for every way. */
  cosInner: number;
  cosOuter: number;
}

export interface SkyRuntime extends SkyTimeControl {
  /** Brings the sky up to date for the frame about to be drawn. Does nothing while nothing has moved. */
  update(): void;
  /** The sky as last computed, or null while the model is off or no viewpoint is known. */
  getEnvironment(): SkyEnvironment | null;
  /** Called after each computation and when the model is turned off. Returns a function that stops it. */
  subscribe(listener: (environment: SkyEnvironment | null) => void): () => void;
  /** Whether the sky's lights light the scene, in place of the runtime's fill lights. */
  isLighting(): boolean;
  /** True when PostProcess 0 (`ExposureToneMap`) applies `renderer.exposureEV`, so the host should hold `scene.imageProcessingConfiguration.exposure = 1`. */
  ownsExposureCompensation(): boolean;
  /** Lights the ground is lit by besides the sky, such as an aircraft's landing lights, at most four. Call it as they move. */
  setGroundLights(lights: readonly SkyGroundLight[]): void;
  /** Where the light from the ground is measured from, in the scene, such as an aircraft; the camera when null. */
  setGroundLightReceiver(receiver: (() => Vector3 | null) | null): void;
  /** The night lights as they are now, tiles arriving included, or null while they are off or the imagery is not lit. */
  getNightLights(): SkyNightLights | null;
  /** Where the model is evaluated: by the evaluator, or on the page, with why an evaluator was retired. */
  getEvaluation(): SkyEvaluation;
  /**
   * The weather's haze and fog, or null for none, the default: then the
   * terrain's and the dome's shaders have no trace of it. Turning it on or off
   * recompiles them at the next frame; a new value is uniforms. Asks for no frame.
   */
  setFog(fog: SkyFog | null): void;
  /**
   * Weather cloud decks (up to two curved layers), or null for none (the default).
   * Off, no mesh, material or noise texture is created. Never asks for a frame.
   */
  setClouds(clouds: SkyClouds | null): void;
  /**
   * Weather precipitation (rain streaks or falling snow around the eye), or null for none (the default).
   * Off, no mesh or material is created. Never asks for a frame.
   */
  setPrecipitation(precip: SkyPrecipitation | null): void;
  dispose(): void;
}

/** The weather's haze and fog: thickest at the ground, thinning exponentially above it. */
export interface SkyFog {
  /** Visibility at the ground, m. Not a positive number, the air is as clear as the atmosphere draws it. */
  visibilityMeters: number;
  /** The haze's scale height above the ground, m; Infinity for air as thick at every height, as inside a cloud. */
  scaleHeightMeters: number;
  /** The ground's height above the ellipsoid, m. */
  groundMeters: number;
}

export interface SkyEvaluation {
  placement: "page" | "worker";
  /** Why the evaluator stopped being used; null while it is, or when there was none. */
  retired: string | null;
  /** The evaluator's own account, the last one when it was retired. */
  evaluator: SkyEvaluatorStatus | null;
}

export interface SkyTimers {
  set(callback: () => void, delayMs: number): number;
  clear(id: number): void;
}

export interface SkyRuntimeOptions {
  /** Host world coordinate conversion; required, never loaded from engine by Sky. */
  ecefToGeodetic: SkyEcefToGeodetic;
  terrain: SkyTerrainPorts;
  /** Required if built-in night tile acquisition is used; host owns cache/retry/measurement. */
  nightTilePorts: NightTilePorts;
  scene: Scene;
  settings: SettingsRegistry;
  /** Takes Earth-centred, Earth-fixed metres into the scene; null where the scene's own axes are those. */
  getWorldMatrix(): Matrix | null;
  requestRender(): void;
  /** Called when the sky's lights start or stop lighting the scene. */
  onLightingChange(active: boolean): void;
  /** Called when `ExposureToneMap` starts or stops owning `renderer.exposureEV`. */
  onExposureCompensationOwnershipChange?: (owned: boolean) => void;
  /** The host identifies ground meshes rendered by the light-from-ground probe. */
  isGround(mesh: AbstractMesh): boolean;
  /** Host UTC clock, in ms since 1970. */
  now: () => number;
  /** Host cost clock, in ms. */
  clock: () => number;
  timers: SkyTimers;
  isHidden: () => boolean;
  /** Stars' catalogue; progressive tier imports are used when omitted. */
  loadStars?: () => Promise<StarCatalogue>;
  /** Progressive star catalogue tier loader (ignored if `loadStars` is supplied). */
  loadStarTier?: StarTierLoader;
  /** The ground probe, replaceable for tests. */
  createGroundProbe?: typeof createGroundLightProbe;
  /** Called with each chunk of a night light tile's bytes as it arrives, for the download meter. */
  onDownloadBytes?: (bytes: number) => void;
  /** The night lights' tiles, replaceable for tests. */
  createNightLights?: (options: NightLightsOptions) => NightLights;
  /**
   * Evaluates the model away from the page, such as in a worker: the
   * atmosphere's tables, the light and the dome arrive a frame or more after
   * they are asked for. The runtime owns and disposes it; any failure retires
   * it, and the page evaluates within the frame as it does without one.
   */
  evaluator?: SkyEvaluator | null;
  /** Keeps the original on-page star sampling available when comparing worker placement. */
  starAtmosphere?: "page" | "worker";
}

/** Settings whose change needs the model evaluated again, and those that only change how it is shown. */
const EVALUATED_IDS = [
  "sky.model", "sky.time.mode", "sky.time.date", "sky.time.utcHours", "sky.atmosphere.aerosolOpticalDepth",
  "sky.atmosphere.groundAlbedo", "sky.night.luminance", "sky.dome.zenithSamples", "sky.dome.azimuthSamples",
  "sky.dome.integrationSteps", "sky.moon.mode",
  "sky.stars.atmosphere",
] as const;
const PRESENTED_IDS = [
  "sky.exposure.preset", "sky.exposure.pipeline", "sky.exposure.toneOperator", "sky.exposure.meterPattern",
  "sky.exposure.mode", "sky.exposure.meterPolicy", "sky.exposure.meterRange", "sky.exposure.ev100",
  "sky.exposure.adaptation", "sky.exposure.adaptUpSec", "sky.exposure.adaptDownSec", "sky.exposure.highlightHeadroom",
  "sky.exposure.nakaExponent", "sky.exposure.scotopicStrength", "sky.exposure.meterHz", "sky.exposure.groundMeterAltitude", "sky.surface.lighting",
  "sky.surface.albedoScale", "renderer.exposureEV", "sky.stars.mode", "sky.stars.exposure", "sky.stars.limitingMagnitude", "sky.stars.sizePx",
  "sky.stars.curveSceneEv", "sky.stars.curveStarEv", "sky.groundLight.mode", "sky.nightLights.mode", "sky.nightLights.exposure", "sky.nightLights.curveSceneEv", "sky.nightLights.curveLightEv", "sky.nightLights.colourTemperature",
  "sky.nightLights.floor", "sky.nightLights.radiancePerEmittance", "sky.nightLights.groundReflectance",
  "sky.nightLights.switchIlluminance", "sky.exposure.lensFlare", "sky.atmosphere.aerialPerspective",
] as const;
/** Settings the night lights' tiles follow at the next frame: which are downloaded, kept and shown. */
const NIGHT_LOADING_IDS = [
  "sky.nightLights.date", "sky.nightLights.satellite", "sky.nightLights.maxZoom", "sky.nightLights.windowTiles",
  "sky.nightLights.memory", "sky.nightLights.sunBelow", "map.imagery.concurrentRequests",
] as const;

/** Display-encodes a linear value as Babylon's materials do. */
function encode(linear: number): number {
  return Math.min(1, Math.max(0, linear)) ** (1 / DISPLAY_GAMMA);
}

const localDirection = (direction: readonly number[], observer: SkyObserver): [number, number, number] => [
  direction[0] * observer.east[0] + direction[1] * observer.east[1] + direction[2] * observer.east[2],
  direction[0] * observer.north[0] + direction[1] * observer.north[1] + direction[2] * observer.north[2],
  direction[0] * observer.up[0] + direction[1] * observer.up[1] + direction[2] * observer.up[2],
];
const angleDeg = (a: readonly number[], b: readonly number[]): number =>
  Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * (180 / Math.PI);

export function createSkyRuntime(options: SkyRuntimeOptions): SkyRuntime {
  const { scene, settings } = options;
  const now = options.now;
  const clock = options.clock;
  const timers = options.timers;
  const isHidden = options.isHidden;
  const number = (id: string): number => settings.get<number>(id);
  const readNumber = (id: string, fallback: number): number => (settings.has(id) ? settings.get<number>(id) : fallback);
  const requestedPipeline = (): ExposurePipeline => {
    if (!settings.has("sky.exposure.pipeline")) return "legacy";
    const value = settings.get("sky.exposure.pipeline");
    return value === "hdr-gpu" || value === "ldr-gpu" || value === "analytical" || value === "legacy" ? value : "hdr-gpu";
  };
  const exposurePreset = (): ExposurePresetId => {
    if (!settings.has("sky.exposure.preset")) return "auto";
    const value = settings.get("sky.exposure.preset");
    return (EXPOSURE_PRESET_IDS as readonly string[]).includes(value as string) ? (value as ExposurePresetId) : "auto";
  };
  const toneOperator = (): ToneOperator => {
    if (!settings.has("sky.exposure.toneOperator")) return "naka-rushton";
    const value = settings.get("sky.exposure.toneOperator");
    return value === "naka-rushton" || value === "agx" || value === "pbr-neutral" || value === "linear" ? value : "naka-rushton";
  };
  const meterPattern = (): MeterPattern => {
    if (!settings.has("sky.exposure.meterPattern")) return "fovea";
    const value = settings.get("sky.exposure.meterPattern");
    return value === "fovea" || value === "matrix" || value === "spot" || value === "average" ? value : "fovea";
  };
  const meterRangeValue = (): { min: number; max: number } => {
    const range = settings.has("sky.exposure.meterRange") ? settings.get("sky.exposure.meterRange") : null;
    return isNumberRange(range) ? { min: range.min, max: range.max } : { min: 0.5, max: 16.5 };
  };
  const model = (): SkyModel => {
    const value = settings.get("sky.model");
    return value === "lights" || value === "dome" ? value : "off";
  };
  const moonMode = (): "off" | "light" | "sky" => {
    const value = settings.get("sky.moon.mode");
    return value === "off" || value === "light" ? value : "sky";
  };
  const groundLightMode = (): GroundLightSource => {
    const value = settings.get("sky.groundLight.mode");
    return value === "off" || value === "rendered" ? value : "uniform";
  };
  const nightLightsMode = (): NightLightsMode => {
    const value = settings.get("sky.nightLights.mode");
    return value === "off" || value === "picture" ? value : "light";
  };
  const meterPolicy = (): SkyMeterPolicy => (settings.get("sky.exposure.meterPolicy") === "terrestrial" ? "terrestrial" : "viewpoint");
  const starExposureMode = (): StarExposureMode => (settings.get("sky.stars.exposure") === "physical" ? "physical" : "optimized");
  const starCurve = (): StarExposureCurve => {
    const sceneEv = settings.get("sky.stars.curveSceneEv");
    const starEv = settings.get("sky.stars.curveStarEv");
    return {
      sceneEv: isNumberRange(sceneEv) ? { ...sceneEv } : { ...DEFAULT_STAR_EXPOSURE_CURVE.sceneEv },
      starEv: isNumberRange(starEv) ? { ...starEv } : { ...DEFAULT_STAR_EXPOSURE_CURVE.starEv },
    };
  };
  const nightLightsExposureMode = (): NightLightsExposureMode => (settings.get("sky.nightLights.exposure") === "physical" ? "physical" : "optimized");
  const nightLightsCurve = (): NightLightsExposureCurve => {
    const sceneEv = settings.get("sky.nightLights.curveSceneEv");
    const lightEv = settings.get("sky.nightLights.curveLightEv");
    return {
      sceneEv: isNumberRange(sceneEv) ? { ...sceneEv } : { ...DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE.sceneEv },
      lightEv: isNumberRange(lightEv) ? { ...lightEv } : { ...DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE.lightEv },
    };
  };
  const nightPhotometry = (): NightLightPhotometry => ({
    radiancePerEmittance: number("sky.nightLights.radiancePerEmittance"),
    groundReflectance: number("sky.nightLights.groundReflectance"),
    floor: number("sky.nightLights.floor"),
  });

  const listeners = new Set<(environment: SkyEnvironment | null) => void>();
  let environment: SkyEnvironment | null = null;
  let timePreview: SkyTimePreview | null = null;
  let sunPaths: ReturnType<typeof createSunPaths> | null = null;
  // Keep the final, possibly still in-flight, result on the direct exposure
  // path until it has actually replaced the previous sky.
  let pendingTime: number | null = null;
  let lensFlare: ReturnType<typeof createSunLensFlare> | null = null;
  const offFlare: LensFlareState = { mode: "off", status: "ready", sources: [], settled: true };
  let lighting = false;
  let evaluate = true;
  let present = false;
  let disposed = false;

  let atmosphere: Atmosphere | null = null;
  let atmosphereKey = "";
  let aerialGpu: {
    key: string;
    staticLuts: AerialStaticLuts;
    cameraLut: AerialCameraLut;
    lutTexture: RawTexture;
    reuseFlight: AerialCameraLutScratch;
    reuseOrbit: AerialCameraLutScratch;
    gpuBytes: number;
    buildMs: number;
  } | null = null;
  const aerialDirection = new Vector3();
  let activeTerrainAerial: (TerrainAerialPerspective & {
    eyeRadiusMeters: number;
    eyePosition: [number, number, number];
    eyeUp: [number, number, number];
    sunDirection: [number, number, number];
    params: [number, number, number, number];
  }) | null = null;
  /** The weather's fog as the host set it, and the terrain's, which each frame updates in place; null while it is off. */
  let fogInput: SkyFog | null = null;
  let activeTerrainFog: (TerrainFog & {
    colour: [number, number, number];
    eyePosition: [number, number, number];
    eyeUp: [number, number, number];
    params: [number, number, number, number];
  }) | null = null;
  /** The viewpoint's height above the ellipsoid at the last frame, m, so a new fog value applies before the next. */
  let fogAltitudeMeters = 0;
  let domeFog: SkyDomeFog | null = null;
  const fogLuminance: [number, number, number] = [0, 0, 0];
  let cloudsInput: SkyClouds | null = null;
  let cloudLayers: CloudLayersRenderer | null = null;
  let appliedSunTransmittance = 1;
  let precipInput: SkyPrecipitation | null = null;
  let precipitation: PrecipitationRenderer | null = null;
  const weatherSunLight: [number, number, number] = [0, 0, 0];
  const weatherSkyLight: [number, number, number] = [0, 0, 0];
  const weatherHorizon: [number, number, number] = [0, 0, 0];
  let groundTable: Float32Array | null = null;
  let ephemeris: SolarEphemeris | null = null;
  let lunar: LunarEphemeris | null = null;
  let illumination: SkyIllumination | null = null;
  /** The Sun's and the Moon's directions in the viewpoint's east, north and up when last computed, the air's density measure there, and the horizon's dip. */
  let lastSunLocal: [number, number, number] | null = null;
  let lastMoonLocal: [number, number, number] | null = null;
  let lastDensity = 0;
  let lastDipDeg = 0;
  let presentedObserver: SkyObserver | null = null;
  let presentedDipDeg = 0;
  const cost: SkyCost = { tablesMs: 0, tableBytes: 0, illuminationMs: 0, domeMs: 0, domeSamples: 0, moonSamples: 0, domeVertices: 0, computations: 0 };
  // Away from the page: one request outstanding, the latest one waiting behind it.
  let evaluator: SkyEvaluator | null = options.evaluator ?? null;
  let evaluatorFailure: string | null = null;
  let retiredStatus: SkyEvaluatorStatus | null = null;
  let evaluating = false;
  let evaluationAbort: AbortController | null = null;
  let waiting: SkyEvaluationRequest | null = null;
  /** Counts turning off, so a result asked for before it is not shown after it. */
  let generation = 0;

  let directLight: DirectionalLight | null = null;
  let skyLight: HemisphericLight | null = null;
  /** `writtenScale`: the scale the mesh's vertices were last written at; null until written and once the geometry is filled again. */
  let dome: { mesh: Mesh; material: StandardMaterial; geometry: SkyDomeGeometry; positions: Float32Array; colors: Float32Array; key: string; writtenScale: number | null; writtenMode: "linear" | "ldr" | null; positionsDirty: boolean } | null = null;
  /** The background the scene had, kept while the sky's own colour is shown, and the one the sky set. */
  let backgroundBefore: Color4 | null = null;
  let backgroundSet: Color4 | null = null;
  /** The sky's mean luminance over the white luminance: the background's linear value before compensation. */
  let backgroundLinear: Rgb = [0, 0, 0];
  let timer: number | null = null;
  const fromScene = new Matrix();
  const presetSyncGuard = { syncing: false };

  const EMPTY_EXPOSURE_COST: ExposurePassCost = { histogramGpuMs: 0, readbackLatencyMs: 0, toneMapGpuMs: 0, rtBytes: 0, dispatches: 0 };
  let exposurePass: ExposurePass | null = null;
  let lastOwnsExposureComp = false;
  let adaptationState: AdaptationState | null = null;
  let lastAdaptationAtMs = -Infinity;
  let lastCameraPose: CameraPoseSample | null = null;
  let lastPriorPose: CameraPoseSample | null = null;
  let lastPriorKey = "";
  let latestPriorReading: HistogramMeterResult | null = null;
  let latestGpuReading: (HistogramMeterResult & { frameEvBase: number; pattern: MeterPattern; headroom: number; poseEpoch: number }) | null = null;
  let poseEpoch = 0;
  let snapExposureNext = false;
  let sceneWhiteLuminance = 1;
  let sceneLampBoost = 1;
  let lastEffectivePipeline: ExposurePipeline | null = null;
  let lastStarsEv100: number | null = null;
  let lastStarsEvBase: number | null = null;
  let lastStarBaseKey = "";
  let lastStarBaseKeyNoScale = "";
  let lastStarScale = 0;
  let lastStarObserver: SkyObserver | null = null;
  let lastStarObserverUp: [number, number, number] | null = null;
  let lastStarDipDeg = 0;
  let lastStarAltitude = -1;
  let lastStarBatchUsed = false;
  let lastLampsEv100: number | null = null;
  let lastTerrainLighting: TerrainLighting | null = null;
  let lastTerrainScale = 1;
  let lastLampSwitchSine = LAMPS_ALL_ON;
  let activeExposureTelemetry: SkyExposureTelemetry | null = null;
  let activeExposureHeld: "dark" | "bright" | null = null;
  let activeAdaptedEv100 = 15;
  let activeMeteredEv100 = 15;

  const camForwardLocal = new Vector3();
  const camRightLocal = new Vector3(1, 0, 0);
  const camUpLocal = new Vector3(0, 1, 0);
  const camForwardScene = new Vector3();
  const camRightScene = new Vector3();
  const camUpScene = new Vector3();
  const camForwardEcef = new Vector3();
  const camRightEcef = new Vector3();
  const camUpEcef = new Vector3();
  const camPosEcef = new Vector3();
  const frustumForwardTuple: [number, number, number] = [0, 0, 1];
  const frustumRightTuple: [number, number, number] = [1, 0, 0];
  const frustumUpTuple: [number, number, number] = [0, 1, 0];
  const frustumScratch: { frustum: FrustumBasis; pose: CameraPoseSample } = {
    frustum: { forwardEcef: frustumForwardTuple, rightEcef: frustumRightTuple, upEcef: frustumUpTuple, tanHalfFovY: 0.4, aspect: 1 },
    pose: { forwardEcef: frustumForwardTuple, altitudeMeters: 0 },
  };
  let lastWorldValid = false;
  let lastWorldNull = true;
  const lastWorldM = new Float32Array(16);
  const orientLightVec = new Vector3();
  const orientCenterVec = new Vector3();
  const orientSunVec = new Vector3();
  const orientMoonVec = new Vector3();
  let lastDirectBodyEcef: readonly [number, number, number] | null = null;
  let lastSurfDirectEcef: readonly [number, number, number] | null = null;

  const engineForLoss = scene.getEngine();
  const contextLostObserver = engineForLoss.onContextLostObservable.add(() => {
    exposurePass?.suspend();
  });
  const contextRestoredObserver = engineForLoss.onContextRestoredObservable.add(() => {
    exposurePass?.resume();
    snapExposureNext = true;
    present = true;
    if (!disposed) options.requestRender();
  });

  function setOwnsExposureCompensation(owned: boolean): void {
    if (lastOwnsExposureComp === owned) return;
    lastOwnsExposureComp = owned;
    options.onExposureCompensationOwnershipChange?.(owned);
  }

  function disposeExposurePass(): void {
    const previous = exposurePass;
    exposurePass = null;
    previous?.dispose();
    setOwnsExposureCompensation(false);
  }

  /** A reading drawn at an exposure this far from the current scene exposure is re-taken. */
  const STALE_BASE_EV = 0.1;

  function handleHistogramReadback(bins: Uint32Array, frameEvBase: number): void {
    if (disposed || pendingTime !== null || model() === "off") return;
    const req = requestedPipeline();
    if (req === "legacy" || req === "analytical") return;
    const pattern = meterPattern();
    const headroom = readNumber("sky.exposure.highlightHeadroom", 3.8);
    const reading = evaluateHistogramMeter(bins, frameEvBase, { highlightHeadroom: headroom });
    // Opaque UI can cover the entire spot meter (or the entire viewport).
    // Keep the previous reading until the next sample sees the world again.
    // A real dark sky still has weight in bin zero.
    if (reading.totalWeight === 0) return;
    latestGpuReading = { ...reading, frameEvBase, pattern, headroom, poseEpoch };
    if (settings.get("sky.exposure.mode") !== "fixed") {
      const targetEv = adaptExposureTarget(reading.meteredEv100, readNumber("sky.exposure.adaptation", 0.75), meterRangeValue());
      if (!adaptationState || Math.abs(targetEv - adaptationState.evDisplay) > SETTLE_DEADBAND_EV) {
        if (adaptationState) {
          adaptationState.evTarget = targetEv;
          adaptationState.settled = false;
        }
        options.requestRender();
      } else if (adaptationState && Math.abs(frameEvBase - adaptationState.evBase) > STALE_BASE_EV) {
        // The scene was rebased since this frame was drawn: measure it again at its new exposure.
        options.requestRender();
      }
    }
  }

  const exposureSyncScratch = {
    enabled: false,
    pipeline: "hdr-gpu" as ExposurePipeline,
    toneOperator: "naka-rushton" as ReturnType<typeof toneOperator>,
    meterPattern: "fovea" as MeterPattern,
    evBase: 12,
    evDisplay: 12,
    rendererExposureEV: 0,
    nakaExponent: 0.85,
    scotopicStrength: 0.35,
    meterHz: 15,
    meteringActive: false,
    lampBoost: 1,
  };

  function ensureExposurePass(active: boolean): ExposurePipeline {
    const req = requestedPipeline();
    const wantsGpu = active && (req === "hdr-gpu" || req === "ldr-gpu");
    if (wantsGpu && !exposurePass) {
      exposurePass = createExposurePass({
        scene,
        engine: scene.getEngine(),
        clock,
        onHistogram: handleHistogramReadback,
        requestFrame: () => {
          if (!disposed) options.requestRender();
        },
      });
    }
    if (!active) return req;
    if (req === "legacy") return "legacy";
    if (req === "analytical") return "analytical";
    if (exposurePass && exposurePass.activeGpuPipeline() === req) return req;
    return syncExposurePass(active, adaptationState?.evBase ?? 12, adaptationState?.evDisplay ?? 12);
  }

  function syncExposurePass(active: boolean, evBase: number, evDisplay: number): ExposurePipeline {
    const req = requestedPipeline();
    const wantsGpu = active && (req === "hdr-gpu" || req === "ldr-gpu");
    if (wantsGpu && !exposurePass) {
      exposurePass = createExposurePass({
        scene,
        engine: scene.getEngine(),
        clock,
        onHistogram: handleHistogramReadback,
        requestFrame: () => {
          if (!disposed) options.requestRender();
        },
      });
    }
    if (exposurePass) {
      exposureSyncScratch.enabled = wantsGpu;
      exposureSyncScratch.pipeline = req;
      exposureSyncScratch.toneOperator = toneOperator();
      exposureSyncScratch.meterPattern = meterPattern();
      exposureSyncScratch.evBase = evBase;
      exposureSyncScratch.evDisplay = evDisplay;
      exposureSyncScratch.rendererExposureEV = number("renderer.exposureEV");
      exposureSyncScratch.nakaExponent = readNumber("sky.exposure.nakaExponent", 0.85);
      exposureSyncScratch.scotopicStrength = readNumber("sky.exposure.scotopicStrength", 0.35);
      exposureSyncScratch.meterHz = readNumber("sky.exposure.meterHz", 15);
      exposureSyncScratch.meteringActive = wantsGpu && pendingTime === null && settings.get("sky.exposure.mode") !== "fixed";
      exposureSyncScratch.lampBoost = sceneLampBoost;
      exposurePass.sync(exposureSyncScratch);
    }
    const effective: ExposurePipeline = !active
      ? req
      : req === "legacy"
        ? "legacy"
        : req === "analytical"
          ? "analytical"
          : exposurePass?.activeGpuPipeline() ?? "analytical";
    setOwnsExposureCompensation(active && (effective === "hdr-gpu" || effective === "ldr-gpu"));
    return effective;
  }

  function cameraFrustum(world: Matrix | null, altitudeMeters: number): { frustum: FrustumBasis; pose: CameraPoseSample } | null {
    const camera = scene.activeCamera;
    if (!camera) return null;
    camera.getViewMatrix();
    const camWorld = camera.getWorldMatrix();
    camForwardLocal.set(0, 0, scene.useRightHandedSystem ? -1 : 1);
    Vector3.TransformNormalToRef(camForwardLocal, camWorld, camForwardScene);
    Vector3.TransformNormalToRef(camRightLocal, camWorld, camRightScene);
    Vector3.TransformNormalToRef(camUpLocal, camWorld, camUpScene);
    if (world) {
      world.invertToRef(fromScene);
      Vector3.TransformCoordinatesToRef(camera.globalPosition, fromScene, camPosEcef);
      Vector3.TransformNormalToRef(camForwardScene, fromScene, camForwardEcef);
      Vector3.TransformNormalToRef(camRightScene, fromScene, camRightEcef);
      Vector3.TransformNormalToRef(camUpScene, fromScene, camUpEcef);
    } else {
      camPosEcef.copyFrom(camera.globalPosition);
      camForwardEcef.copyFrom(camForwardScene);
      camRightEcef.copyFrom(camRightScene);
      camUpEcef.copyFrom(camUpScene);
    }
    if (!Number.isFinite(camPosEcef.x) || !Number.isFinite(camPosEcef.y) || !Number.isFinite(camPosEcef.z)
      || !Number.isFinite(camForwardEcef.x) || !Number.isFinite(camForwardEcef.y) || !Number.isFinite(camForwardEcef.z)) return null;
    if (camPosEcef.length() < LEAST_VIEWPOINT_RADIUS_METERS) return null;
    camForwardEcef.normalize();
    camRightEcef.normalize();
    camUpEcef.normalize();
    const eng = scene.getEngine();
    const rw = Math.max(1, eng.getRenderWidth() * (camera.viewport?.width || 1));
    const rh = Math.max(1, eng.getRenderHeight() * (camera.viewport?.height || 1));
    const aspect = rw / rh;
    const fov = Number.isFinite(camera.fov) && camera.fov > 0 ? camera.fov : 0.8;
    const halfTan = Math.tan(fov * 0.5);
    const tanHalfFovY = camera.fovMode === Camera.FOVMODE_HORIZONTAL_FIXED ? halfTan / aspect : halfTan;
    frustumForwardTuple[0] = camForwardEcef.x; frustumForwardTuple[1] = camForwardEcef.y; frustumForwardTuple[2] = camForwardEcef.z;
    frustumRightTuple[0] = camRightEcef.x; frustumRightTuple[1] = camRightEcef.y; frustumRightTuple[2] = camRightEcef.z;
    frustumUpTuple[0] = camUpEcef.x; frustumUpTuple[1] = camUpEcef.y; frustumUpTuple[2] = camUpEcef.z;
    frustumScratch.frustum.tanHalfFovY = tanHalfFovY;
    frustumScratch.frustum.aspect = aspect;
    frustumScratch.pose.altitudeMeters = altitudeMeters;
    return frustumScratch;
  }

  let catalogue: StarCatalogue | null = null;
  let catalogueLoading = false;
  let inShowStars = false;
  /** What the last look at the stars found of their catalogue. */
  let catalogueState: SkyEnvironment["starCatalogue"] = null;
  const progressiveCatalogue: ProgressiveStarCatalogue | null = options.loadStars
    ? null
    : createProgressiveStarCatalogue({
        loadTier: options.loadStarTier,
        onChange(nextCatalogue) {
          if (disposed) return;
          catalogue = nextCatalogue;
          starKey = "";
          if (!nextCatalogue) {
            starInputs = null;
            starSamples = null;
          }
          if (!inShowStars) {
            if (nextCatalogue && evaluator && (options.starAtmosphere ?? settings.get("sky.stars.atmosphere")) !== "page") evaluate = true;
            present = true;
            options.requestRender();
          }
        },
      });
  let stars: StarField | null = null;
  let starCost: StarFieldCost | null = null;
  let starPixelAngle = 0;
  let starKey = "";
  /** The stars' turn into the Earth's axes at the instant they were last drawn for. */
  let starTurn: { utcMs: number; toEcef: Matrix3 } | null = null;
  let starInputGeneration = 0;
  let retainedStarGeneration: number | null = null;
  let starInputs: { catalogue: StarCatalogue; generation: number; years: number; magnitude: number; directions: Float32Array; vmag: Float32Array; colourIndex: Float32Array } | null = null;
  let starSamples: { generation: number; illumination: SkyIllumination; result: StarAtmosphereResult } | null = null;

  let probe: GroundLightProbe | null = null;
  /** The last reading of the light from the ground: its luminance, cd/m², and how long it took. */
  let groundReading: { luminance: Rgb; latencyMs: number } | null = null;
  let lastProbeAt = -Infinity;
  /** The white luminance the reading on its way was rendered at: one reading is in flight at a time. */
  let probeWhite = 1;
  let receiver: (() => Vector3 | null) | null = null;
  let groundLights: readonly SkyGroundLight[] = [];

  let nightLights: NightLights | null = null;
  /** The place below the viewpoint the night lights were last looked up at. */
  let nightPlace: SkyObserver | null = null;
  let nightLightsVisible = false;
  let nightLightsExposureHidden = false;
  const EMPTY_NIGHT_LIGHTS_STATE: NightLightsState = {
    window: null, pending: null, needed: 0, here: 0, loading: 0, failed: 0,
    memoryBytes: 0, gpuBytes: 0, downloadedBytes: 0, error: null,
  };
  /** The lamps' switch as a sine of the Sun's height, and what it was found from. */
  let lampSwitch: { table: Float32Array; solarLux: number; lux: number; sine: number } | null = null;

  const stopTimer = (): void => {
    const previous = timer;
    timer = null;
    if (previous !== null) timers.clear(previous);
  };
  /** With the clock running, one frame is asked for each time the Sun has moved the recompute angle. */
  const scheduleClock = (): void => {
    if (timer !== null || disposed || timePreview || model() === "off" || settings.get("sky.time.mode") !== "now" || isHidden()) return;
    const seconds = number("sky.update.sunAngle") / SUN_DEGREES_PER_SECOND;
    timer = timers.set(() => {
      timer = null;
      // A hidden page draws nothing; its return draws a frame, which starts the clock again.
      if (disposed || isHidden()) return;
      evaluate = true;
      options.requestRender();
    }, seconds * 1000);
  };

  function instant(): number {
    if (timePreview) return timePreview.utcMs;
    if (settings.get("sky.time.mode") !== "fixed") {
      settings.setNote("sky.time.date", null);
      return now();
    }
    const day = parseUtcDate(String(settings.get("sky.time.date")));
    if (day === null) {
      settings.setNote("sky.time.date", "Not a date: write it as year-month-day, such as 2026-06-21. The clock's time is used meanwhile.");
      return now();
    }
    settings.setNote("sky.time.date", null);
    return day + number("sky.time.utcHours") * 3_600_000;
  }

  /** A point of the scene as an observer on the Earth, or null where it is no place on it. */
  function observerAtScene(position: Vector3, world = options.getWorldMatrix()): SkyObserver | null {
    const ecef = world ? Vector3.TransformCoordinates(position, world.invertToRef(fromScene)) : position;
    if (![ecef.x, ecef.y, ecef.z].every(Number.isFinite) || ecef.length() < LEAST_VIEWPOINT_RADIUS_METERS) return null;
    return observerAt(ecef.x, ecef.y, ecef.z, options.ecefToGeodetic);
  }

  function viewpoint(world: Matrix | null): SkyObserver | null {
    const camera = scene.activeCamera;
    if (!camera) return null;
    // Navigation may have moved the camera since Babylon last resolved globalPosition.
    camera.getViewMatrix();
    return observerAtScene(camera.globalPosition, world);
  }

  /** Whether a world matrix's linear part is a rigid rotation/reflection with uniform scale (eligible for GPU mesh orient). */
  function isRigidWorld(matrix: Matrix | null): boolean {
    if (!matrix) return true;
    const m = matrix.m;
    const lx = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
    const ly = m[4] * m[4] + m[5] * m[5] + m[6] * m[6];
    const lz = m[8] * m[8] + m[9] * m[9] + m[10] * m[10];
    if (lx === 0) return false;
    const tol = lx * 1e-6;
    if (Math.abs(ly - lx) > tol || Math.abs(lz - lx) > tol) return false;
    const dxy = m[0] * m[4] + m[1] * m[5] + m[2] * m[6];
    const dyz = m[4] * m[8] + m[5] * m[9] + m[6] * m[10];
    const dzx = m[8] * m[0] + m[9] * m[1] + m[10] * m[2];
    return Math.abs(dxy) <= tol && Math.abs(dyz) <= tol && Math.abs(dzx) <= tol;
  }

    /** Takes a direction of the Earth's axes into the scene's, normalized: the world matrix may turn, scale or mirror them. */
  function toScene(x: number, y: number, z: number): Vector3 {
    const world = options.getWorldMatrix();
    const vector = new Vector3(x, y, z);
    return (world ? Vector3.TransformNormal(vector, world) : vector).normalize();
  }

  /** A measure of the air's density at a height that changes by about one for each e-fold, up to the top of the air: above it there is none to thin. */
  const densityMeasure = (altitudeMeters: number): number => {
    const h = Math.min(ATMOSPHERE.thicknessMeters, Math.max(0, altitudeMeters));
    return h < HAZE_FOLLOWED_BELOW_METERS
      ? h / ATMOSPHERE.mieScaleHeightMeters
      : HAZE_FOLLOWED_BELOW_METERS / ATMOSPHERE.mieScaleHeightMeters + (h - HAZE_FOLLOWED_BELOW_METERS) / ATMOSPHERE.rayleighScaleHeightMeters;
  };

  function ensureLights(): void {
    if (directLight && skyLight) return;
    // The Sun's light, or the Moon's when it is the brighter: one light, so the night costs no more than the day.
    directLight = new DirectionalLight("sky-sun", new Vector3(0, -1, 0), scene);
    skyLight = new HemisphericLight("sky-light", new Vector3(0, 1, 0), scene);
    // A sky has no single highlight; the Sun's or the Moon's is the directional light's.
    skyLight.specular = Color3.Black();
    directLight.intensity = 0;
    skyLight.intensity = 0;
  }

  function disposeDome(): void {
    const previous = dome;
    dome = null;
    // The material's disposal takes its plugins with it.
    domeFog = null;
    if (previous) cleanupAll("Sky dome cleanup failed.", [
      () => previous.mesh.dispose(),
      () => previous.material.dispose(),
    ]);
  }

  function ensureDome(): NonNullable<typeof dome> {
    const layout = {
      zenithSamples: number("sky.dome.zenithSamples"),
      azimuthSamples: number("sky.dome.azimuthSamples"),
      integrationSteps: number("sky.dome.integrationSteps"),
    };
    const key = `${layout.zenithSamples}/${layout.azimuthSamples}`;
    if (dome && dome.key === key) {
      dome.geometry.layout.integrationSteps = Math.max(2, Math.round(layout.integrationSteps));
      return dome;
    }
    disposeDome();
    const geometry = createSkyDomeGeometry(layout);
    const positions = new Float32Array(geometry.vertexCount * 3);
    const colors = new Float32Array(geometry.vertexCount * 4).fill(1);
    // The plainest material there is, as the map's own imagery uses: unlit, its
    // colour the vertex's, with no texture and no light in its shader.
    const material = new StandardMaterial("sky-dome-material", scene);
    material.disableLighting = true;
    material.emissiveColor = Color3.White();
    material.specularColor = Color3.Black();
    material.backFaceCulling = false;
    material.disableDepthWrite = true;
    material.fogEnabled = false;
    new SkyDomeDepth(material);
    if (fogInput) domeFog = new SkyDomeFog(material);
    const mesh = new Mesh("sky-dome", scene);
    mesh.setVerticesData(VertexBuffer.PositionKind, positions, true);
    mesh.setVerticesData(VertexBuffer.ColorKind, colors, true, 4);
    mesh.setIndices(geometry.indices, geometry.vertexCount);
    mesh.hasVertexAlpha = false;
    mesh.material = material;
    // Centred on whichever camera draws it, behind everything, and never culled or picked.
    mesh.infiniteDistance = true;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.doNotSyncBoundingInfo = true;
    mesh.isPickable = false;
    mesh.applyFog = false;
    mesh.rotationQuaternion = Quaternion.Identity();
    dome = { mesh, material, geometry, positions, colors, key, writtenScale: null, writtenMode: null, positionsDirty: true };
    return dome;
  }

  const domeUp = new Vector3(), domeForward = new Vector3(), domeSide = new Vector3(), domeLevel = new Vector3();
  const domeThird = new Vector3(), domeRotation = new Matrix();
  function orientDome(observer: SkyObserver, sun: readonly [number, number, number], world: Matrix | null): void {
    if (!dome) return;
    domeUp.set(...observer.up);
    domeForward.set(...sun);
    Vector3.CrossToRef(domeForward, domeUp, domeThird);
    if (domeThird.lengthSquared() < 1e-18) {
      domeForward.set(...observer.north);
      Vector3.CrossToRef(domeForward, domeUp, domeThird);
    }
    if (world) {
      Vector3.TransformNormalToRef(domeUp, world, domeUp);
      Vector3.TransformNormalToRef(domeForward, world, domeForward);
      Vector3.TransformNormalToRef(domeThird, world, domeThird);
    }
    domeUp.normalize();
    Vector3.CrossToRef(domeForward, domeUp, domeSide).normalize();
    Vector3.CrossToRef(domeUp, domeSide, domeLevel).normalize();
    Matrix.FromXYZAxesToRef(domeLevel, domeUp, domeSide, domeRotation);
    Quaternion.FromRotationMatrixToRef(domeRotation, dome.mesh.rotationQuaternion!);
    // Keep the Moon's side on a mirrored world's corresponding side of the dome.
    dome.mesh.scaling.z = Vector3.Dot(domeThird, domeSide) < 0 ? -1 : 1;
  }

  function disposeStars(): void {
    const previous = stars;
    stars = null;
    starCost = null;
    starPixelAngle = 0;
    starKey = "";
    starSamples = null;
    starInputs = null;
    previous?.dispose();
  }

  function disposeProbe(): void {
    const previous = probe;
    probe = null;
    groundReading = null;
    lastProbeAt = -Infinity;
    previous?.dispose();
  }

  function disposeNightLights(): void {
    const previous = nightLights;
    nightLights = null;
    nightPlace = null;
    nightLightsVisible = false;
    nightLightsExposureHidden = false;
    previous?.dispose();
  }

  function disposeAerialGpu(): void {
    activeTerrainAerial = null;
    if (!aerialGpu) return;
    const prev = aerialGpu;
    aerialGpu = null;
    cleanupAll("Aerial perspective texture disposal failed.", [
      () => prev.lutTexture.dispose(),
    ]);
  }

  function resolveAerialPerspective(
    state: SkyIllumination,
    scale: number,
  ): { aerial: TerrainAerialPerspective | null; status: SkyEnvironment["aerialPerspective"] } {
    const mode = settings.get("sky.atmosphere.aerialPerspective") === "on" ? "on" : "off";
    if (mode === "off") {
      disposeAerialGpu();
      return { aerial: null, status: { mode: "off", status: "off", reason: null, gpuBytes: 0, buildMs: 0 } };
    }
    const engine = scene.getEngine() as { isWebGPU?: boolean; webGLVersion?: number };
    if (!engine.isWebGPU && "webGLVersion" in engine && Number(engine.webGLVersion) < 2) {
      disposeAerialGpu();
      return {
        aerial: null,
        status: { mode: "on", status: "unsupported", reason: "Requires WebGPU or WebGL 2 (WebGL 1 fallback)", gpuBytes: 0, buildMs: 0 },
      };
    }
    if (scene.activeCamera && scene.activeCamera.cameraRigMode !== 0) {
      disposeAerialGpu();
      return {
        aerial: null,
        status: { mode: "on", status: "unsupported", reason: "Disabled for XR / stereo camera rig", gpuBytes: 0, buildMs: 0 },
      };
    }
    if (!atmosphere) {
      return {
        aerial: null,
        status: { mode: "on", status: "off", reason: "Waiting for atmosphere tables", gpuBytes: 0, buildMs: 0 },
      };
    }
    const altMeters = Math.max(0, state.observer.altitudeMeters);
    const clusterEnd = altMeters > AERIAL_CAMERA_LUT_LAYOUT.clusterEndAltitudeMeters;
    const orbitalSurface = altMeters >= AERIAL_CAMERA_LUT_LAYOUT.surfaceAltitudeMeters;
    const atmosphereChanged = !aerialGpu || aerialGpu.key !== atmosphereKey;
    const staticLuts = atmosphereChanged ? buildAerialStaticLuts(atmosphere, clock) : aerialGpu!.staticLuts;
    const prevLut = aerialGpu?.cameraLut ?? null;
    const bothVacuum = prevLut !== null && prevLut.altitudeMeters > ATMOSPHERE.thicknessMeters && altMeters > ATMOSPHERE.thicknessMeters;
    const altThreshold = prevLut ? Math.max(50, 0.02 * Math.max(altMeters, prevLut.altitudeMeters)) : 0;
    const cameraLutStale = atmosphereChanged
      || !prevLut
      || prevLut.clusterEnd !== clusterEnd
      || Boolean(prevLut.orbitalSurface) !== orbitalSurface
      || (!orbitalSurface && (
        Math.abs(state.sunElevationDeg - prevLut.sunElevationDeg) > 0.25
        || (!bothVacuum && Math.abs(altMeters - prevLut.altitudeMeters) > altThreshold)
      ));
    if (cameraLutStale) {
      const reuseFlight = aerialGpu?.reuseFlight ?? {};
      const reuseOrbit = aerialGpu?.reuseOrbit ?? {};
      const reuse = orbitalSurface ? undefined : clusterEnd ? reuseOrbit : reuseFlight;
      const cameraLut = buildAerialCameraLut(staticLuts, state, clock, reuse, "surface");
      if (reuse) {
        reuse.halfData = cameraLut.halfData;
        reuse.floatData = cameraLut.floatData;
      }
      const buildMs = (atmosphereChanged ? staticLuts.buildMs : 0) + cameraLut.buildMs;
      if (aerialGpu && aerialGpu.cameraLut.height === cameraLut.height && aerialGpu.cameraLut.width === cameraLut.width) {
        aerialGpu.lutTexture.update(cameraLut.halfData);
        aerialGpu.key = atmosphereKey;
        aerialGpu.staticLuts = staticLuts;
        aerialGpu.cameraLut = cameraLut;
        aerialGpu.gpuBytes = cameraLut.gpuBytes;
        aerialGpu.buildMs = buildMs;
      } else {
        const previousTexture = aerialGpu?.lutTexture ?? null;
        const lutTexture = RawTexture.CreateRGBATexture(
          cameraLut.halfData,
          cameraLut.width,
          cameraLut.height,
          scene,
          false,
          false,
          Texture.BILINEAR_SAMPLINGMODE,
          Constants.TEXTURETYPE_HALF_FLOAT,
        );
        lutTexture.name = "skyAerialPerspectiveLut";
        lutTexture.wrapU = Texture.CLAMP_ADDRESSMODE;
        lutTexture.wrapV = Texture.CLAMP_ADDRESSMODE;
        // Packed LUT bands jump discontinuously across azimuth/horizon boundaries;
        // Babylon's default anisotropy (4) would smear taps across adjacent bands in WebGL.
        lutTexture.anisotropicFilteringLevel = 1;
        aerialGpu = {
          key: atmosphereKey,
          staticLuts,
          cameraLut,
          lutTexture,
          reuseFlight,
          reuseOrbit,
          gpuBytes: cameraLut.gpuBytes,
          buildMs,
        };
        if (previousTexture) {
          cleanupAll("Aerial perspective texture disposal failed.", [() => previousTexture.dispose()]);
        }
      }
    }
    const lut = aerialGpu!.cameraLut;
    const liveRadius = ATMOSPHERE.planetRadiusMeters + altMeters;
    const params: [number, number, number, number] = [
      lut.r0,
      lut.muH,
      (state.solarIlluminanceLux * scale) / AERIAL_CAMERA_LUT_LAYOUT.fp16Scale,
      lut.orbitalSurface ? 2 : lut.clusterEnd ? 1 : 0,
    ];
    activeTerrainAerial = {
      lutTexture: aerialGpu!.lutTexture,
      eyePosition: [0, 0, 0],
      eyeRadiusMeters: liveRadius,
      eyeUp: [0, 0, 0],
      sunDirection: [0, 0, 0],
      params,
    };
    return {
      aerial: activeTerrainAerial,
      status: {
        mode: "on",
        status: "ready",
        reason: null,
        gpuBytes: aerialGpu!.gpuBytes,
        buildMs: aerialGpu!.buildMs,
      },
    };
  }

  function disposeClouds(): void {
    const prev = cloudLayers;
    cloudLayers = null;
    appliedSunTransmittance = 1;
    prev?.dispose();
  }
  function disposePrecipitation(): void {
    const prev = precipitation;
    precipitation = null;
    prev?.dispose();
  }
  function disposeLensFlare(): void {
    const previous = lensFlare;
    lensFlare = null;
    previous?.dispose();
  }

  function updateLensFlare(kind: SkyModel): void {
    const mode = settings.get("sky.exposure.lensFlare");
    if (kind !== "dome" || !illumination || !environment || (mode !== "glare" && mode !== "flare")) {
      disposeLensFlare();
      if (environment) environment.lensFlare = offFlare;
      return;
    }
    const engine = scene.getEngine();
    if (!engine.isWebGPU && ("webGLVersion" in engine && Number(engine.webGLVersion) < 2)) {
      environment.lensFlare = { mode, status: "unsupported", settled: true, sources: [], reason: "Lens flare needs WebGL 2 or WebGPU." };
      return;
    }
    lensFlare ??= createSunLensFlare({ scene, requestRender: options.requestRender, clock, timers });
    const sunSine = Math.sin(illumination.sunElevationDeg / RAD_TO_DEG);
    const horizonWeight = sunHorizonWeight(illumination.observer.altitudeMeters, sunSine);
    // Attenuate direct solar glare through overcast cloud decks and fog optical depth along the sun ray.
    const cloudFlare = Math.max(0, (appliedSunTransmittance - 0.2) / 0.8);
    const fogTrans = activeTerrainFog && domeFog && domeFog.value[3] > 0
      ? Math.exp(-domeFog.value[3] / Math.max(sunSine, Number(SKY_FOG_LEAST_SINE)))
      : 1;
    const flareFactor = horizonWeight > 0 ? (cloudFlare * cloudFlare * fogTrans) / horizonWeight : 0;
    const effPipe = environment.exposure.pipeline;
    const flareOutputMode = effPipe === "hdr-gpu" ? "hdr" : effPipe === "ldr-gpu" ? "ldr" : "clamp";
    lensFlare.update({
      mode, direction: toScene(...illumination.sunDirection), up: toScene(...illumination.observer.up),
      horizonDot: -Math.sin(horizonDipDeg(illumination.observer.altitudeMeters) / RAD_TO_DEG),
      illuminance: [
        illumination.sunIlluminance[0] * flareFactor,
        illumination.sunIlluminance[1] * flareFactor,
        illumination.sunIlluminance[2] * flareFactor,
      ],
      white: lastOwnsExposureComp ? sceneWhiteLuminance : sceneWhiteLuminance / 2 ** number("renderer.exposureEV"),
      outputMode: flareOutputMode,
    });
    environment.lensFlare = lensFlare.getState();
  }

  /**
   * The sine of the Sun's height at or below which lamps are on: where the
   * table, as the terrain's shader reads it, puts their switch's daylight on
   * level ground, as a photocell's level. Null before the sky is computed.
   */
  function lampSwitchSine(): number | null {
    if (!groundTable || !illumination) return null;
    const lux = number("sky.nightLights.switchIlluminance");
    const solarLux = illumination.solarIlluminanceLux;
    if (!lampSwitch || lampSwitch.table !== groundTable || lampSwitch.solarLux !== solarLux || lampSwitch.lux !== lux) {
      lampSwitch = { table: groundTable, solarLux, lux, sine: groundLightSine(groundTable, solarLux, lux) };
    }
    return lampSwitch.sine;
  }

  /** Whether a place's lamps are on: the Sun's height there, from the Earth's centre as the shader finds it, at most their switch's. */
  function lampsOnAt(place: SkyObserver): boolean {
    const sine = lampSwitchSine();
    if (sine === null || !illumination) return false;
    const [x, y, z] = place.ecef;
    const sun = illumination.surfaceSunDirection;
    return (x * sun[0] + y * sun[1] + z * sun[2]) / Math.hypot(x, y, z) <= sine;
  }

  /** The lamps below the viewpoint: the radiance a tile here holds, above the floor their light and the luminance the satellite saw, and whether they are on. */
  function nightBelow(): SkyNightLights["below"] {
    const radiance = nightLights && nightPlace ? nightLights.radianceAt(nightPlace.latDeg, nightPlace.lonDeg) : null;
    if (radiance === null || !nightPlace) return null;
    const photometry = nightPhotometry();
    const above = radianceAboveFloor(radiance, photometry);
    return { radiance, illuminanceLux: above * illuminancePerRadiance(photometry), luminance: above * luminancePerRadiance(photometry), on: lampsOnAt(nightPlace) };
  }

  /** The night lights as they are now: their tiles, their switch, and the lamps below the viewpoint. */
  function readNightLights(): SkyNightLights | null {
    if (disposed) return null;
    const mode = nightLightsMode();
    if (mode === "off" || settings.get("sky.surface.lighting") === "photograph") return null;
    const sine = lampSwitchSine();
    const switchSunDeg = sine === null ? null : Math.asin(sine) * RAD_TO_DEG;
    if (nightLightsExposureHidden) {
      return { mode, state: nightLights?.getState() ?? EMPTY_NIGHT_LIGHTS_STATE, switchSunDeg, below: null, exposureHidden: true };
    }
    if (!nightLights) return null;
    return { mode, state: nightLights.getState(), switchSunDeg, below: nightBelow(), exposureHidden: false };
  }

  /**
   * Keeps the night lights' tiles for the viewpoint while lit imagery shows
   * them. The lamps below light surfaces from beneath as the ground does: a
   * change there, or their switching, shows the sky again.
   */
  function resolveSceneExposure(state: SkyIllumination) {
    const activeMeterPolicy = meterPolicy();
    const meterGroundShare = groundMeterShare(state.observer.altitudeMeters);
    const meter = meterEv100(state, meterGroundShare, activeMeterPolicy);
    const { meteredEv100 } = meter;
    const { ev100, exposureHeld, adaptedEv100 } = exposure(state, meter, meterGroundShare);
    return { activeMeterPolicy, meterGroundShare, meteredEv100, ev100, exposureHeld, adaptedEv100 };
  }

  function nightLightsExposure(ev100: number): number {
    if (settings.get("sky.exposure.mode") === "fixed") return ev100;
    return nightLightsEv100(ev100, nightLightsExposureMode(), nightLightsCurve());
  }

  function updateNightLights(observer: SkyObserver, sun: readonly [number, number, number]): void {
    const mode = nightLightsMode();
    if (mode === "off" || settings.get("sky.surface.lighting") === "photograph") {
      if (nightLights || nightLightsExposureHidden) {
        disposeNightLights();
        present = true;
      }
      return;
    }
    if (illumination) {
      const ev100 = adaptationState ? adaptationState.evDisplay : resolveSceneExposure(illumination).ev100;
      const lampsEv100 = nightLightsExposure(ev100);
      const visible = nightLightsVisibleAtEv100(mode, nightPhotometry(), number("sky.surface.albedoScale"), lampsEv100, nightLightsVisible);
      if (!visible) {
        const changed = nightLightsVisible || !nightLightsExposureHidden;
        nightLightsVisible = false;
        nightLightsExposureHidden = true;
        nightPlace = observer;
        if (nightLights) nightLights.update({ latDeg: observer.latDeg, lonDeg: observer.lonDeg, altitudeMeters: observer.altitudeMeters, sun, visible: false });
        if (changed) present = true;
        return;
      }
      if (nightLightsExposureHidden) present = true;
      nightLightsVisible = true;
      nightLightsExposureHidden = false;
    } else if (!nightLights) {
      // Wait for the first sky illumination sample so we know the scene exposure before downloading tiles.
      return;
    }
    nightLights ??= (options.createNightLights ?? createNightLights)({
      ...options.nightTilePorts,
      scene,
      settings,
      requestRender: () => { if (!disposed) options.requestRender(); },
      onDownloadBytes: options.onDownloadBytes,
      now: clock,
      timers,
    });
    nightLights.update({ latDeg: observer.latDeg, lonDeg: observer.lonDeg, altitudeMeters: observer.altitudeMeters, sun, visible: true });
    nightPlace = observer;
    const shown = environment?.nightLights?.below ?? null;
    const below = nightBelow();
    if ((shown === null) !== (below === null) || (shown !== null && below !== null && (shown.on !== below.on
      || Math.abs(below.luminance - shown.luminance) > GROUND_READING_CHANGE * Math.max(below.luminance, shown.luminance)))) present = true;
  }

  /** Takes the sky out of the scene. Inside a frame's preparation that frame shows it; outside one, a frame is asked for. */
  function turnOff(inFrame: boolean): void {
    const wasOn = lighting || environment !== null;
    const wasLighting = lighting;
    const previousDirect = directLight;
    const previousSky = skyLight;
    const previousPaths = sunPaths;
    sunPaths = null;
    const previousBackground = backgroundBefore;
    const ownedBackground = backgroundSet;
    directLight = null;
    skyLight = null;
    lighting = false;
    environment = null;
    pendingTime = null;
    illumination = null;
    lastSunLocal = null;
    lastMoonLocal = null;
    presentedObserver = null;
    adaptationState = null;
    lastAdaptationAtMs = -Infinity;
    lastCameraPose = null;
    lastPriorPose = null;
    lastPriorKey = "";
    latestPriorReading = null;
    latestGpuReading = null;
    lastEffectivePipeline = null;
    lastStarsEv100 = null;
    lastStarsEvBase = null;
    lastStarBaseKey = "";
    lastStarBaseKeyNoScale = "";
    lastStarScale = 0;
    lastStarObserver = null;
    lastStarObserverUp = null;
    lastStarDipDeg = 0;
    lastStarAltitude = -1;
    lastStarBatchUsed = false;
    lastLampsEv100 = null;
    lastTerrainLighting = null;
    lastTerrainScale = 1;
    sceneLampBoost = 1;
    activeExposureTelemetry = null;
    cost.computations = 0;
    generation += 1;
    evaluationAbort?.abort(new DOMException("Sky generation retired.", "AbortError"));
    waiting = null;
    backgroundSet = null;
    backgroundBefore = null;
    let surfaceChanged = false;
    cleanupAll("Sky shutdown failed.", [
      stopTimer,
      () => previousDirect?.dispose(),
      () => previousSky?.dispose(),
      () => previousPaths?.dispose(),
      disposeDome,
      disposeStars,
      () => {
        if (progressiveCatalogue) {
          progressiveCatalogue.trimToMagnitude(-Infinity);
          catalogue = null;
          catalogueState = null;
        }
      },
      disposeProbe,
      disposeNightLights,
      disposeLensFlare,
      disposeClouds,
      disposePrecipitation,
      disposeAerialGpu,
      disposeExposurePass,
      () => {
        if (ownedBackground && scene.clearColor === ownedBackground && previousBackground) scene.clearColor = previousBackground;
      },
      () => { surfaceChanged = options.terrain.setLighting(null); },
      () => { if (wasLighting) options.onLightingChange(false); },
      () => {
        if (wasOn || surfaceChanged) cleanupAll("Sky shutdown listeners failed.", [...listeners].map(listener => () => listener(null)));
      },
      () => { if ((wasOn || surfaceChanged) && !inFrame) options.requestRender(); },
    ]);
  }

  /**
   * The exposure the settings give for a metered reading. Below the light of a
   * high Sun, exposure follows the meter by `sky.exposure.adaptation` stops a
   * stop: all of the way as a camera does, or part of it, so that dusk and
   * night stay darker than day as eyes see them.
   */
  function exposure(state: SkyIllumination, meter: ReturnType<typeof meterEv100>, groundShare: number): Pick<SkyEnvironment, "ev100" | "exposureHeld" | "adaptedEv100"> {
    if (settings.get("sky.exposure.mode") === "fixed") return { ev100: number("sky.exposure.ev100"), exposureHeld: null, adaptedEv100: meter.meteredEv100 };
    const adaptedEv100 = adaptMeteredSkyEv100(state, meter, number("sky.exposure.adaptation"), groundShare);
    const range = settings.get("sky.exposure.meterRange");
    if (!isNumberRange(range)) return { ev100: adaptedEv100, exposureHeld: null, adaptedEv100 };
    if (adaptedEv100 < range.min) return { ev100: range.min, exposureHeld: "dark", adaptedEv100 };
    if (adaptedEv100 > range.max) return { ev100: range.max, exposureHeld: "bright", adaptedEv100 };
    return { ev100: adaptedEv100, exposureHeld: null, adaptedEv100 };
  }

  function applyBackground(): void {
    // Someone else set a background meanwhile, such as a map switch: that is the one to return to.
    if (!backgroundSet || scene.clearColor !== backgroundSet) backgroundBefore = scene.clearColor;
    const activeGpu = exposurePass?.activeGpuPipeline() ?? null;
    if (activeGpu === "hdr-gpu") {
      backgroundSet = new Color4(
        Math.max(0, backgroundLinear[0]) ** (1 / DISPLAY_GAMMA),
        Math.max(0, backgroundLinear[1]) ** (1 / DISPLAY_GAMMA),
        Math.max(0, backgroundLinear[2]) ** (1 / DISPLAY_GAMMA),
        1,
      );
    } else if (activeGpu === "ldr-gpu") {
      backgroundSet = new Color4(
        encodeLdrNakaRushton(backgroundLinear[0]) ** (1 / DISPLAY_GAMMA),
        encodeLdrNakaRushton(backgroundLinear[1]) ** (1 / DISPLAY_GAMMA),
        encodeLdrNakaRushton(backgroundLinear[2]) ** (1 / DISPLAY_GAMMA),
        1,
      );
    } else {
      const compensation = 2 ** number("renderer.exposureEV");
      backgroundSet = new Color4(
        encode(backgroundLinear[0] * compensation),
        encode(backgroundLinear[1] * compensation),
        encode(backgroundLinear[2] * compensation),
        1,
      );
    }
    scene.clearColor = backgroundSet;
  }

  /** How much of the meter's reading is the ground's below, by the viewpoint's height: `sky.exposure.groundMeterAltitude`. */
  function groundMeterShare(altitudeMeters: number): number {
    const heights = settings.get("sky.exposure.groundMeterAltitude");
    return isNumberRange(heights) ? heightShare(altitudeMeters, heights.min * 1000, heights.max * 1000) : 0;
  }

  /**
   * The exposure the stars are shown at: the scene's in fixed or physically
   * faithful mode, or mapped through the altitude-independent two-point star
   * curve masked by the sky's own reflected-light luminance.
   */
  function starExposure(state: SkyIllumination, ev100: number): number {
    if (settings.get("sky.exposure.mode") === "fixed") return ev100;
    const skyLuminance = luminance(state.skyIlluminance) / Math.PI;
    return starEv100(ev100, skyLuminance, starExposureMode(), starCurve());
  }

  /** The reflectance one unit of imagery's linear colour stands for, over π, over white: a factor per lux. */
  const imageryReflect = (scale: number): number => (number("sky.surface.albedoScale") / Math.PI) * scale;

  /**
   * The night lights' part of the terrain light, per nW/(cm² sr) above the
   * floor in the lamps' colour: their light on the ground as a factor on
   * imagery, or the luminance the satellite saw as a linear value; and
   * where they are switched on.
   */
  function nightLighting(mode: Exclude<NightLightsMode, "off">, reflect: number, scale: number, tint: Rgb, switchSine: number): TerrainNightLighting {
    const photometry = nightPhotometry();
    const light = mode === "light" ? illuminancePerRadiance(photometry) * reflect : 0;
    const picture = mode === "picture" ? luminancePerRadiance(photometry) * scale : 0;
    const axis = (x: number, y: number, z: number): [number, number, number] => {
      const direction = toScene(x, y, z);
      return [direction.x, direction.y, direction.z];
    };
    return {
      axes: [axis(1, 0, 0), axis(0, 1, 0), axis(0, 0, 1)],
      light: [tint[0] * light, tint[1] * light, tint[2] * light],
      picture: [tint[0] * picture, tint[1] * picture, tint[2] * picture],
      floor: photometry.floor,
      switchSine,
    };
  }

  function applyGroundLights(scale: number): void {
    const reflect = imageryReflect(scale);
    options.terrain.setLocalLights( groundLights.map(light => ({
      position: [light.position.x, light.position.y, light.position.z],
      direction: [light.direction.x, light.direction.y, light.direction.z],
      cosInner: light.cosInner,
      cosOuter: light.cosOuter,
      factor: [light.intensityCd[0] * reflect, light.intensityCd[1] * reflect, light.intensityCd[2] * reflect],
    })));
  }

  /** Writes the computed light to the scene at the exposure in use. Cheap: nothing of the model is evaluated. */
  function show(kind: Exclude<SkyModel, "off">): void {
    const state = illumination;
    if (!state || !directLight || !skyLight) return;
    const effectivePipeline = lastEffectivePipeline ?? requestedPipeline();
    const isLegacy = effectivePipeline === "legacy" || !adaptationState;
    const legacy = isLegacy ? resolveSceneExposure(state) : null;
    const activeMeterPolicy = legacy ? legacy.activeMeterPolicy : meterPolicy();
    const meterGroundShare = legacy ? legacy.meterGroundShare : groundMeterShare(state.observer.altitudeMeters);
    const evBase = legacy ? legacy.ev100 : adaptationState!.evBase;
    const evDisplay = legacy ? legacy.ev100 : adaptationState!.evDisplay;
    const evTarget = legacy ? legacy.ev100 : adaptationState!.evTarget;
    const meteredEv100 = legacy ? legacy.meteredEv100 : activeMeteredEv100;
    const adaptedEv100 = legacy ? legacy.adaptedEv100 : activeAdaptedEv100;
    const exposureHeld = legacy ? legacy.exposureHeld : activeExposureHeld;
    const ev100 = evDisplay;
    const lampsEv100 = nightLightsExposure(evDisplay);
    // Night lights are authored into the scene RT which PostProcess 0 scales by 2^(evBase - evDisplay),
    // so in GPU pipelines compensate by (evBase - evDisplay) to keep night-lights at exact lampsEv100!
    const sceneLampsEv100 = lastOwnsExposureComp ? lampsEv100 + (evBase - evDisplay) : lampsEv100;
    const lampsScale = 1 / whiteLuminanceForEv100(sceneLampsEv100);
    const whiteLuminance = whiteLuminanceForEv100(evDisplay);
    sceneWhiteLuminance = whiteLuminanceForEv100(evBase);
    const scale = 1 / sceneWhiteLuminance;

    const up = toScene(...state.observer.up);
    const sun = toScene(...state.sunDirection);

    // A surface facing the Sun, or the Moon when it gives more: L = ρ E / π, which Babylon's PBR materials compute from an intensity of E.
    const moon = state.moon;
    const sunLight = luminance(state.sunIlluminance);
    const moonLight = moon ? luminance(moon.directIlluminance) : 0;
    const direct = moon && moonLight > sunLight ? "moon" : sunLight > 0 ? "sun" : null;
    lastDirectBodyEcef = direct === "moon" && moon ? moon.direction : state.sunDirection;
    const body = direct === "moon" && moon ? { illuminance: moon.directIlluminance, direction: toScene(...moon.direction) } : { illuminance: state.sunIlluminance, direction: sun };
    const peak = Math.max(body.illuminance[0], body.illuminance[1], body.illuminance[2]);
    directLight.direction.copyFrom(body.direction).scaleInPlace(-1);
    directLight.diffuse.set(peak > 0 ? body.illuminance[0] / peak : 1, peak > 0 ? body.illuminance[1] / peak : 1, peak > 0 ? body.illuminance[2] / peak : 1);
    directLight.specular.copyFrom(directLight.diffuse);
    const sunTrans = cloudsInput ? cloudSunTransmittance(cloudsInput.layers, state.observer.altitudeMeters) : 1;
    appliedSunTransmittance = sunTrans;
    const directCloudScale = direct === "sun" ? sunTrans : 1;
    directLight.intensity = peak * scale * directCloudScale;

    // A hemispheric light's colour is the radiance a white surface facing it returns: E / π for the sky, and the ground's own luminance from below.
    skyLight.direction.copyFrom(up);
    skyLight.diffuse.set((state.skyIlluminance[0] / Math.PI) * scale, (state.skyIlluminance[1] / Math.PI) * scale, (state.skyIlluminance[2] / Math.PI) * scale);
    const groundSource = groundLightMode();
    const night = readNightLights();
    const lampTint = blackBodyTint(number("sky.nightLights.colourTemperature"));
    const lampsActive = night !== null && !night.exposureHidden;
    // Uniform ground sends up, besides the sky's light, the lamps' below as the satellite saw them while they are on; a rendered reading sees them drawn.
    const lamps = lampsActive && night?.below?.on ? night.below.luminance : 0;
    const ground: Rgb = groundSource === "off" ? [0, 0, 0]
      : groundSource === "rendered" && groundReading ? groundReading.luminance
        : [state.groundLuminance[0] + lamps * lampTint[0], state.groundLuminance[1] + lamps * lampTint[1], state.groundLuminance[2] + lamps * lampTint[2]];
    const groundDisplay: Rgb = groundSource === "uniform"
      ? [
          state.groundLuminance[0] * scale + lamps * lampTint[0] * lampsScale,
          state.groundLuminance[1] * scale + lamps * lampTint[1] * lampsScale,
          state.groundLuminance[2] * scale + lamps * lampTint[2] * lampsScale,
        ]
      : [ground[0] * scale, ground[1] * scale, ground[2] * scale];
    skyLight.groundColor.set(groundDisplay[0], groundDisplay[1], groundDisplay[2]);
    skyLight.intensity = 1;

    const aerialResolved = resolveAerialPerspective(state, scale);
    // Map imagery: by the Sun's and the Moon's height at each pixel's place, by the light below the viewpoint, or as photographed.
    let surfaceFactor: Rgb | null = null;
    const surface = settings.get("sky.surface.lighting");
    const world = options.getWorldMatrix();
    presentFog(state, scale, kind, effectivePipeline === "ldr-gpu", world);
    const isGpuPipeline = effectivePipeline === "hdr-gpu" || effectivePipeline === "ldr-gpu";
    let nextLampBoost = 1;
    if (surface !== "photograph" && groundTable) {
      const reflect = imageryReflect(scale);
      surfaceFactor = [state.groundIlluminance[0] * reflect, state.groundIlluminance[1] * reflect, state.groundIlluminance[2] * reflect];
      const perPoint = surface !== "viewpoint";
      const centre = world ? Vector3.TransformCoordinates(Vector3.Zero(), world) : Vector3.Zero();
      const surfaceSun = toScene(...state.surfaceSunDirection);
      const surfaceMoon = state.surfaceMoonDirection ? toScene(...state.surfaceMoonDirection) : surfaceSun;
      const nightLight = Math.PI * state.nightLuminance * reflect;
      // Per point each place's lamps follow the Sun there; one factor for all has them all as they are below the viewpoint.
      const switchSine = perPoint ? lampSwitchSine() ?? LAMPS_ALL_ON : lampsOnAt(nightPlace ?? state.observer) ? LAMPS_ALL_ON : LAMPS_ALL_OFF;
      // Surface-anchored lighting for lit PBR terrain materials: derived at zero ellipsoid height so terrain brightness is invariant to camera climb.
      const surfSunLum = luminance(state.surfaceSunIlluminance);
      const surfMoonLum = state.surfaceMoonDirectIlluminance ? luminance(state.surfaceMoonDirectIlluminance) : 0;
      const useSurfMoon = Boolean(state.surfaceMoonDirectIlluminance && surfMoonLum > surfSunLum);
      lastSurfDirectEcef = useSurfMoon && state.surfaceMoonDirection ? state.surfaceMoonDirection : state.surfaceSunDirection;
      const surfDirectBody = useSurfMoon
        ? { illuminance: state.surfaceMoonDirectIlluminance!, direction: surfaceMoon }
        : { illuminance: state.surfaceSunIlluminance, direction: surfaceSun };
      const albedoScale = number("sky.surface.albedoScale");
      const surfaceLit: TerrainSurfaceLighting = {
        directDirection: [surfDirectBody.direction.x, surfDirectBody.direction.y, surfDirectBody.direction.z],
        directColor: [
          surfDirectBody.illuminance[0] * scale * (useSurfMoon ? 1 : sunTrans),
          surfDirectBody.illuminance[1] * scale * (useSurfMoon ? 1 : sunTrans),
          surfDirectBody.illuminance[2] * scale * (useSurfMoon ? 1 : sunTrans),
        ],
        skyColor: [(state.surfaceSkyIlluminance[0] / Math.PI) * scale, (state.surfaceSkyIlluminance[1] / Math.PI) * scale, (state.surfaceSkyIlluminance[2] / Math.PI) * scale],
        groundColor: groundDisplay,
        localLightScale: albedoScale > 0 ? 1 / albedoScale : 1,
      };
      const encodeLampShareAlpha = isGpuPipeline && lampsActive;
      if (encodeLampShareAlpha && scale > 0) nextLampBoost = Math.max(1, lampsScale / scale);
      const terrain: TerrainLighting = {
        perPoint,
        centre: [centre.x, centre.y, centre.z],
        sunDirection: [surfaceSun.x, surfaceSun.y, surfaceSun.z],
        moonDirection: [surfaceMoon.x, surfaceMoon.y, surfaceMoon.z],
        sunScale: [state.solarIlluminanceLux * reflect * sunTrans, state.solarIlluminanceLux * reflect * sunTrans, state.solarIlluminanceLux * reflect * sunTrans],
        moonScale: moon ? [moon.extraterrestrial[0] * reflect, moon.extraterrestrial[1] * reflect, moon.extraterrestrial[2] * reflect] : [0, 0, 0],
        ambient: perPoint ? [nightLight, nightLight, nightLight] : surfaceFactor,
        table: groundTable,
        night: lampsActive ? nightLighting(night.mode, imageryReflect(lampsScale), lampsScale, lampTint, switchSine) : null,
        surfaceLit,
        aerial: aerialResolved.aerial,
        fog: activeTerrainFog,
        ldrEncode: effectivePipeline === "ldr-gpu",
        hdrUnclamped: effectivePipeline === "hdr-gpu",
        encodeLampShareAlpha,
      };
      lastTerrainLighting = terrain;
      lastTerrainScale = scale;
      lastLampSwitchSine = switchSine;
      lastLampsEv100 = evDisplay;
      options.terrain.setLighting(terrain);
    } else {
      activeTerrainAerial = null;
      lastTerrainLighting = null;
      lastLampsEv100 = null;
      options.terrain.setLighting(null);
    }
    if (Math.abs(nextLampBoost - sceneLampBoost) > 1e-4) {
      sceneLampBoost = nextLampBoost;
      if (!isLegacy && exposurePass) syncExposurePass(true, evBase, evDisplay);
    } else {
      sceneLampBoost = nextLampBoost;
    }
    applyGroundLights(scale);

    if (kind === "dome" && dome) {
      const { geometry, positions, colors, mesh } = dome;
      const desiredMode: "linear" | "ldr" = effectivePipeline === "ldr-gpu" ? "ldr" : "linear";
      // The vertices are the geometry's at this scale and encoding mode. A sky shown again for a turned world
      // without an exposure rebase skips re-uploading identical vertex data.
      if (!Object.is(dome.writtenScale, scale) || dome.writtenMode !== desiredMode) {
        const lums = geometry.luminances;
        const invGamma = 1 / DISPLAY_GAMMA;
        const vertexCount = geometry.vertexCount;
        let prevL0 = Number.NaN, prevL1 = Number.NaN, prevL2 = Number.NaN;
        let prevC0 = 0, prevC1 = 0, prevC2 = 0;
        const rows = geometry.rows, cols = geometry.columns;
        const symmetricGrid = rows * cols === vertexCount && (cols & 1) === 0;
        const halfCols = cols >> 1;
        const encodeChannel = desiredMode === "ldr"
          ? (l: number) => (l > 0 ? encodeLdrNakaRushton(l * scale) ** invGamma : 0)
          : (l: number) => (l > 0 ? (l * scale) ** invGamma : 0);
        if (symmetricGrid) {
          for (let row = 0; row < rows; row++) {
            const rowBase = row * cols;
            for (let col = 0; col <= halfCols; col++) {
              const v = rowBase + col;
              const lAt = v * 3, cAt = v * 4;
              const l0 = lums[lAt], l1 = lums[lAt + 1], l2 = lums[lAt + 2];
              if (l0 !== prevL0 || l1 !== prevL1 || l2 !== prevL2) {
                prevL0 = l0; prevL1 = l1; prevL2 = l2;
                if (l0 === l1 && l1 === l2) {
                  prevC0 = prevC1 = prevC2 = encodeChannel(l0);
                } else {
                  prevC0 = encodeChannel(l0);
                  prevC1 = encodeChannel(l1);
                  prevC2 = encodeChannel(l2);
                }
              }
              colors[cAt] = prevC0; colors[cAt + 1] = prevC1; colors[cAt + 2] = prevC2;
              if (col > 0 && col < halfCols) {
                const mv = rowBase + cols - col;
                const mlAt = mv * 3, mcAt = mv * 4;
                const ml0 = lums[mlAt], ml1 = lums[mlAt + 1], ml2 = lums[mlAt + 2];
                if (ml0 === l0 && ml1 === l1 && ml2 === l2) {
                  colors[mcAt] = prevC0; colors[mcAt + 1] = prevC1; colors[mcAt + 2] = prevC2;
                } else if (ml0 === ml1 && ml1 === ml2) {
                  const mc = encodeChannel(ml0);
                  colors[mcAt] = mc; colors[mcAt + 1] = mc; colors[mcAt + 2] = mc;
                } else {
                  colors[mcAt] = encodeChannel(ml0);
                  colors[mcAt + 1] = encodeChannel(ml1);
                  colors[mcAt + 2] = encodeChannel(ml2);
                }
              }
            }
          }
        } else {
          for (let vertex = 0, lAt = 0, cAt = 0; vertex < vertexCount; vertex++, lAt += 3, cAt += 4) {
            const l0 = lums[lAt], l1 = lums[lAt + 1], l2 = lums[lAt + 2];
            if (l0 !== prevL0 || l1 !== prevL1 || l2 !== prevL2) {
              prevL0 = l0; prevL1 = l1; prevL2 = l2;
              if (l0 === l1 && l1 === l2) {
                prevC0 = prevC1 = prevC2 = encodeChannel(l0);
              } else {
                prevC0 = encodeChannel(l0);
                prevC1 = encodeChannel(l1);
                prevC2 = encodeChannel(l2);
              }
            }
            colors[cAt] = prevC0; colors[cAt + 1] = prevC1; colors[cAt + 2] = prevC2;
          }
        }
        if (dome.positionsDirty) {
          for (let index = 0; index < positions.length; index++) positions[index] = geometry.directions[index] * DOME_RADIUS_METERS;
          mesh.updateVerticesData(VertexBuffer.PositionKind, positions, false, false);
          dome.positionsDirty = false;
        }
        mesh.updateVerticesData(VertexBuffer.ColorKind, colors, false, false);
        dome.writtenScale = scale;
        dome.writtenMode = desiredMode;
      }
    }

    const starsEv100 = starExposure(state, evDisplay);
    const sceneStarsEv100 = lastOwnsExposureComp ? starsEv100 + (evBase - evDisplay) : starsEv100;
    lastStarsEv100 = evDisplay;
    lastStarsEvBase = evBase;
    showStars(state, 1 / whiteLuminanceForEv100(sceneStarsEv100));

    backgroundLinear = [(state.skyIlluminance[0] / Math.PI) * scale, (state.skyIlluminance[1] / Math.PI) * scale, (state.skyIlluminance[2] / Math.PI) * scale];
    applyBackground();

    environment = {
      model: kind,
      illumination: state,
      direct,
      ev100,
      meteredEv100,
      adaptedEv100,
      meterPolicy: activeMeterPolicy,
      terrestrialReferenceHeightMeters: state.terrestrialReferenceHeightMeters,
      meterGroundShare,
      exposureHeld,
      whiteLuminance,
      surfaceFactor,
      groundLight: { source: groundSource, luminance: ground, latencyMs: groundSource === "rendered" ? groundReading?.latencyMs ?? null : null },
      stars: starCost,
      starEv100: starsEv100,
      nightLightsEv100: lampsEv100,
      starCatalogue: catalogueState,
      starCatalogueStatus: progressiveCatalogue && catalogueState !== null ? progressiveCatalogue.getStatus() : null,
      nightLights: night,
      lensFlare: lensFlare?.getState() ?? offFlare,
      aerialPerspective: aerialResolved.status,
      exposure: activeExposureTelemetry ?? {
        requestedPipeline: requestedPipeline(),
        pipeline: effectivePipeline,
        preset: exposurePreset(),
        toneOperator: toneOperator(),
        meterPattern: meterPattern(),
        evBase,
        evDisplay,
        evTarget,
        meteredEv100,
        keyEv100: meteredEv100,
        highlightEv100: meteredEv100,
        priorEv100: latestPriorReading?.meteredEv100 ?? null,
        activeShare: 1,
        settled: isLegacy ? true : (adaptationState?.settled ?? true),
        ownsExposureCompensation: lastOwnsExposureComp,
        cost: exposurePass?.getCost() ?? { ...EMPTY_EXPOSURE_COST },
      },
      cost: { ...cost },
    };
    for (const listener of [...listeners]) listener(environment);
  }

  /** The angle a pixel spans at the view's centre, radians. */
  function pixelAngle(): number {
    const camera = scene.activeCamera;
    // In the camera's viewport, which can be part of the canvas.
    const height = camera ? Math.floor(scene.getEngine().getRenderHeight() * camera.viewport.height) : 0;
    return camera && height > 0 ? (2 * Math.tan(camera.fov / 2)) / height : 0;
  }

  /** Angular drift tolerance above the atmosphere before refreshing limb star transmittance. */
  function starOrbitAngleLimit(altitudeMeters: number): number {
    return altitudeMeters >= 500_000 ? 5.0 : 1.5;
  }

  /** Skips worker star-atmosphere work on sub-degree orbital updates when star colours will not be re-uploaded. */
  function shouldRequestStarAtmosphere(observer: SkyObserver, dipDeg: number, utcMs: number): boolean {
    if (!stars || !lastStarObserverUp || !lastStarBatchUsed) return true;
    if (observer.altitudeMeters < ATMOSPHERE.thicknessMeters || lastStarAltitude < ATMOSPHERE.thicknessMeters) return true;
    if (illumination && illumination.utcMs !== utcMs) return true;
    const angleLimit = starOrbitAngleLimit(Math.min(observer.altitudeMeters, lastStarAltitude));
    if (angleDeg(observer.up, lastStarObserverUp) >= angleLimit || Math.abs(dipDeg - lastStarDipDeg) >= 0.5) return true;
    return false;
  }

  /** Retains the catalogue's J2000 directions; heading never enters a worker request. */
  function starAtmosphereRequest(utcMs: number): StarEvaluationRequest | null {
    if (!catalogue || settings.get("sky.stars.mode") === "off" || model() !== "dome" || (options.starAtmosphere ?? settings.get("sky.stars.atmosphere")) === "page") return null;
    const years = Math.round(yearsFromJ2000(utcMs)), magnitude = number("sky.stars.limitingMagnitude");
    if (!starInputs || starInputs.catalogue !== catalogue || starInputs.years !== years || starInputs.magnitude !== magnitude) {
      const directions = starDirections(catalogue, years, magnitude), count = directions.length / 3;
      starInputs = { catalogue, generation: ++starInputGeneration, years, magnitude, directions,
        vmag: catalogue.vmag.slice(0, count), colourIndex: catalogue.colourIndex.slice(0, count) };
    }
    const meterRange = settings.get("sky.exposure.meterRange");
    const groundMeterAltitude = settings.get("sky.exposure.groundMeterAltitude");
    const useGpuStarEv = lastOwnsExposureComp && adaptationState !== null && illumination !== null;
    let requestMode: "fixed" | "metered" = settings.get("sky.exposure.mode") === "fixed" ? "fixed" : "metered";
    let requestEv100 = number("sky.exposure.ev100");
    if (useGpuStarEv) {
      const evDisplay = adaptationState!.evDisplay;
      const evBase = adaptationState!.evBase;
      const effectiveStarsEvDisplay = lastStarsEv100 !== null
        && lastStarsEvBase === evBase
        && Math.abs(evDisplay - lastStarsEv100) <= 0.15
        && !(adaptationState!.settled && Math.abs(evDisplay - lastStarsEv100) > 0.01)
        ? lastStarsEv100
        : evDisplay;
      requestMode = "fixed";
      requestEv100 = starExposure(illumination!, effectiveStarsEvDisplay) + (evBase - effectiveStarsEvDisplay);
    }
    return { generation: starInputs.generation, toEcef: celestialToEcefMatrix(utcMs),
      catalogue: retainedStarGeneration === starInputs.generation ? undefined : { directions: starInputs.directions, vmag: starInputs.vmag,
        colourIndex: starInputs.colourIndex, solarIlluminanceAt1AuLux: PHOTOMETRY.solarIlluminanceLux },
      presentation: { mode: requestMode, ev100: requestEv100, adaptation: number("sky.exposure.adaptation"),
        meterRange: isNumberRange(meterRange) ? { ...meterRange } : null,
        starExposure: starExposureMode(),
        starCurve: starCurve(),
        groundMeterAltitude: isNumberRange(groundMeterAltitude) ? { ...groundMeterAltitude } : null,
        meterPolicy: meterPolicy(),
        sizePx: number("sky.stars.sizePx"), pixelAngle: pixelAngle(), imageMean: starImageMean() } };
  }

  /** The stars' turn into the Earth's axes at an instant. Drawn again at the same instant, for a turned world, they keep it. */
  function starToEcef(utcMs: number): Matrix3 {
    if (!starTurn || starTurn.utcMs !== utcMs) starTurn = { utcMs, toEcef: celestialToEcefMatrix(utcMs) };
    return starTurn.toEcef;
  }

  /** Draws the stars against their own white: `scale` is one over it. */
  function showStars(state: SkyIllumination, scale: number): void {
    if (model() !== "dome" || settings.get("sky.stars.mode") === "off") {
      disposeStars();
      if (progressiveCatalogue) {
        inShowStars = true;
        try { progressiveCatalogue.trimToMagnitude(-Infinity); } finally { inShowStars = false; }
        catalogue = null;
      }
      catalogueState = null;
      return;
    }
    const angle = pixelAngle();
    const limitingMagnitude = number("sky.stars.limitingMagnitude");
    const sizePx = number("sky.stars.sizePx");
    const visibilityView = { solarIlluminanceAt1AuLux: PHOTOMETRY.solarIlluminanceLux, scale, sizePx, pixelAngle: angle };
    const visibleLimit = visibleStarMagnitudeLimit(visibilityView);
    const canShow = starsCouldShow(visibilityView) && requiredStarTierCount(limitingMagnitude) > 0;
    if (progressiveCatalogue) {
      inShowStars = true;
      try {
        if (!canShow) {
          // No star can reach visibility at this exposure: drop hot CPU/GPU star memory and cancel pending faint tier imports.
          progressiveCatalogue.trimToMagnitude(-Infinity);
          catalogue = null;
          disposeStars();
          catalogueState = "not needed";
          return;
        }
        const desiredMagnitude = Math.min(limitingMagnitude, visibleLimit + STAR_FADE_HEADROOM_MAG);
        void progressiveCatalogue.ensureForMagnitude(desiredMagnitude).catch(() => { /* Retryable on next frame. */ });
        const trimCeiling = Math.min(limitingMagnitude, desiredMagnitude + STAR_TIER_SHRINK_HYSTERESIS_MAG);
        progressiveCatalogue.trimToMagnitude(trimCeiling);
        catalogue = progressiveCatalogue.getCatalogue();
      } finally {
        inShowStars = false;
      }
      if (!catalogue) {
        catalogueState = progressiveCatalogue.getStatus().loading ? "loading" : "not needed";
        return;
      }
      catalogueState = "loaded";
    } else if (!catalogue) {
      // Custom monolithic loader path (tests/benchmarks): fetched once a star could show.
      const wanted = catalogueLoading || canShow;
      catalogueState = wanted ? "loading" : "not needed";
      if (wanted && !catalogueLoading) {
        catalogueLoading = true;
        options.loadStars!().then(loaded => {
          if (disposed) return;
          catalogue = loaded;
          if (evaluator && (options.starAtmosphere ?? settings.get("sky.stars.atmosphere")) !== "page") evaluate = true;
          present = true;
          options.requestRender();
        }, () => { if (!disposed) catalogueLoading = false; });
      }
      return;
    } else {
      catalogueState = "loaded";
    }
    if (!atmosphere) return;
    const world = options.getWorldMatrix();
    const rigid = isRigidWorld(world);
    const nonRigidKey = rigid || !world ? "" : `|${world.m[0]},${world.m[1]},${world.m[2]},${world.m[4]},${world.m[5]},${world.m[6]},${world.m[8]},${world.m[9]},${world.m[10]}`;
    // Drawn again only when the sky, the exposure, the loaded catalogue prefix, or the view has changed.
    // Rigid world rotations are applied on the GPU via `stars.orient(world)` without rebuilding or uploading vertex buffers.
    // Above the atmosphere, the opaque globe occludes stars behind Earth in the depth buffer; only stars grazing the thin
    // atmospheric limb change transmittance as `observer.up` turns, so skip full 538 KB buffer re-uploads for sub-degree orbital drift.
    const hasBatch = starSamples?.illumination === state;
    const baseKeyNoScale = `${state.utcMs}|${atmosphereKey}|${angle}|${limitingMagnitude}|${sizePx}|${catalogue.count}|${options.starAtmosphere ?? settings.get("sky.stars.atmosphere")}${nonRigidKey}`;
    const baseKey = `${baseKeyNoScale}|${scale}`;
    const key = `${baseKey}|${state.observer.ecef[0]},${state.observer.ecef[1]},${state.observer.ecef[2]}|${hasBatch}`;
    if (stars && key === starKey) {
      stars.orient(rigid ? world : null);
      return;
    }
    const obsAlt = state.observer.altitudeMeters;
    const obsDip = horizonDipDeg(obsAlt);
    const angleLimit = starOrbitAngleLimit(Math.min(obsAlt, lastStarAltitude));
    const orbitalDriftSmall = Boolean(
      stars
      && lastStarObserver !== null
      && lastStarObserverUp !== null
      && obsAlt >= ATMOSPHERE.thicknessMeters
      && lastStarAltitude >= ATMOSPHERE.thicknessMeters
      && angleDeg(state.observer.up, lastStarObserverUp) < angleLimit
      && Math.abs(obsDip - lastStarDipDeg) < 0.5,
    );
    const sameObserverOrSmallOrbit = Boolean(
      stars
      && lastStarObserver !== null
      && (lastStarObserver === state.observer || orbitalDriftSmall),
    );
    if (baseKey === lastStarBaseKey && orbitalDriftSmall && (!hasBatch || lastStarBatchUsed)) {
      stars!.orient(rigid ? world : null);
      return;
    }
    // In GPU exposure pipelines, scale star brightness smoothly at 60 FPS via material.emissiveColor
    // between major exposure shifts (avoiding 538 KB ColorKind buffer rebuilds & uploads on every EV step).
    if (
      lastOwnsExposureComp
      && lastEffectivePipeline !== "legacy"
      && sameObserverOrSmallOrbit
      && baseKeyNoScale === lastStarBaseKeyNoScale
      && lastStarScale > 0
      && (!hasBatch || lastStarBatchUsed)
    ) {
      const ratio = scale / lastStarScale;
      if (ratio >= 0.25 && ratio <= 1.4) {
        stars!.setExposureScale(ratio);
        stars!.orient(rigid ? world : null);
        return;
      }
    }
    const reuseOrbitalTrans = !hasBatch && orbitalDriftSmall;
    starKey = key;
    lastStarBaseKey = baseKey;
    lastStarBaseKeyNoScale = baseKeyNoScale;
    lastStarScale = scale;
    if (!reuseOrbitalTrans) {
      lastStarObserver = state.observer;
      lastStarObserverUp = [state.observer.up[0], state.observer.up[1], state.observer.up[2]];
      lastStarDipDeg = obsDip;
      lastStarAltitude = obsAlt;
      lastStarBatchUsed = hasBatch;
    }
    stars ??= createStarField(scene, { clock: options.clock });
    starPixelAngle = angle;
    const years = yearsFromJ2000(state.utcMs);
    const currentStarBatch = (options.starAtmosphere ?? settings.get("sky.stars.atmosphere")) !== "page"
      && starSamples?.illumination === state && starInputs?.catalogue === catalogue
      && starInputs.years === Math.round(years) && starInputs.magnitude === limitingMagnitude
      && starSamples.generation === starInputs.generation ? starSamples.result : null;
    const nonRigidToScene = rigid ? undefined : (x: number, y: number, z: number) =>
      Vector3.TransformNormalFromFloatsToRef(x, y, z, world!, orientLightVec).normalize();
    starCost = stars.update({
      catalogue,
      toEcef: starToEcef(state.utcMs),
      years,
      observer: reuseOrbitalTrans ? lastStarObserver! : state.observer,
      atmosphere,
      atmosphereBatch: currentStarBatch,
      solarIlluminanceAt1AuLux: PHOTOMETRY.solarIlluminanceLux,
      scale,
      toScene: nonRigidToScene,
      limitingMagnitude,
      sizePx,
      pixelAngle: starPixelAngle,
    });
    stars.orient(rigid ? world : null);
  }

  /** Renders the ground below the receiver for the light it sends up, when a reading is due. */
  function measureGroundLight(): void {
    if (groundLightMode() !== "rendered" || !environment) {
      if (probe) disposeProbe();
      return;
    }
    const intervalMs = number("sky.groundLight.probeInterval") * 1000;
    const at = clock();
    if (at - lastProbeAt < intervalMs) return;
    const position = receiver?.() ?? scene.activeCamera?.globalPosition ?? null;
    if (!position) return;
    const place = observerAtScene(position);
    if (!place) return;
    probe ??= (options.createGroundProbe ?? createGroundLightProbe)({
      scene,
      clock,
      isSeen: mesh => mesh === dome?.mesh || options.isGround(mesh),
      onReading: reading => {
        if (disposed) return;
        const next: Rgb = [reading.rgb[0] * probeWhite, reading.rgb[1] * probeWhite, reading.rgb[2] * probeWhite];
        const shown = environment?.groundLight.luminance ?? null;
        groundReading = { luminance: next, latencyMs: reading.latencyMs };
        const change = shown ? Math.abs(luminance(next) - luminance(shown)) / Math.max(1e-12, luminance(shown)) : 1;
        if (change > GROUND_READING_CHANGE && !disposed) {
          present = true;
          options.requestRender();
        }
      },
    });
    const white = sceneWhiteLuminance;
    if (probe.request(position, toScene(...place.up), {
      sizePx: number("sky.groundLight.probeSize"),
      fieldOfViewDeg: number("sky.groundLight.probeFieldOfView"),
    }, lastOwnsExposureComp ? 1 : 2 ** number("renderer.exposureEV"))) {
      lastProbeAt = at;
      probeWhite = white;
    }
  }

  function prepareIllumination(kind: Exclude<SkyModel, "off">, observer: SkyObserver): [number, number, number] {
    const utcMs = instant();
    const angle = number("sky.update.sunAngle");
    const withMoon = moonMode() !== "off";
    // The normal clock can accumulate sub-threshold motion. A commanded
    // minute must never be lost to that threshold, even with a coarse step.
    const fixed = timePreview !== null || settings.get("sky.time.mode") === "fixed";
    if (fixed && ephemeris?.utcMs !== utcMs) evaluate = true;
    if (!ephemeris || (fixed && evaluate) || Math.abs(utcMs - ephemeris.utcMs) > ((angle * EPHEMERIS_SHARE) / SUN_DEGREES_PER_SECOND) * 1000) {
      ephemeris = solarEphemeris(utcMs);
      lunar = withMoon ? lunarEphemeris(utcMs, ephemeris) : null;
    } else if (withMoon && !lunar) {
      lunar = lunarEphemeris(ephemeris.utcMs, ephemeris);
    }
    // Has the Sun or the Moon moved in this viewpoint's sky, by the clock or by travel, or the air thinned?
    const sunEcef = sunDirectionFrom(ephemeris, observer.ecef[0], observer.ecef[1], observer.ecef[2]);
    const sunLocal = localDirection(sunEcef, observer);
    const moonLocal = withMoon && lunar
      ? localDirection((() => {
        const [mx, my, mz] = lunar.moonEcefMeters;
        const d = [mx - observer.ecef[0], my - observer.ecef[1], mz - observer.ecef[2]];
        const length = Math.hypot(d[0], d[1], d[2]);
        return [d[0] / length, d[1] / length, d[2] / length];
      })(), observer)
      : null;
    const density = densityMeasure(observer.altitudeMeters);
    // Above the air, height changes only where the horizon is, which the dome's rows follow: its dip is watched there
    // as the Sun's place is. Within the air the density's step is finer than that at its default, and the user's to coarsen.
    const dipDeg = horizonDipDeg(observer.altitudeMeters);
    const dipMoved = observer.altitudeMeters > ATMOSPHERE.thicknessMeters ? Math.abs(dipDeg - lastDipDeg) : 0;
    if (!evaluate && lastSunLocal) {
      const moved = Math.max(angleDeg(sunLocal, lastSunLocal), moonLocal && lastMoonLocal ? angleDeg(moonLocal, lastMoonLocal) : 0, dipMoved);
      if (moved > angle || Math.abs(density - lastDensity) > number("sky.update.densityChange")) evaluate = true;
    }
    // A discrete orbital jump must present the new limb in the same frame as the globe.
    // The worker still handles ordinary motion. A jump can overtake its outstanding reply.
    const orbitJump = evaluator && presentedObserver
      && Math.max(observer.altitudeMeters, presentedObserver.altitudeMeters) >= ATMOSPHERE.thicknessMeters
      && (Math.abs(dipDeg - presentedDipDeg) > 5 || angleDeg(observer.up, presentedObserver.up) > 12);
    presentedObserver = observer;
    presentedDipDeg = dipDeg;
    if (orbitJump) {
      generation += 1;
      waiting = null;
      evaluationAbort?.abort(new DOMException("Orbital viewpoint jumped.", "AbortError"));
      evaluate = true;
    }
    if (evaluator && !orbitJump) {
      // Until the first result arrives the page shows no sky light; nothing is computed here.
      if (evaluate || (!illumination && !evaluating && !waiting)) {
        waiting = {
          parameters: { aerosolOpticalDepth: number("sky.atmosphere.aerosolOpticalDepth"), groundAlbedo: number("sky.atmosphere.groundAlbedo") },
          ephemeris, lunar: withMoon ? lunar : null, observer, nightLuminance: number("sky.night.luminance"),
          dome: kind === "dome" ? {
            layout: { zenithSamples: number("sky.dome.zenithSamples"), azimuthSamples: number("sky.dome.azimuthSamples"), integrationSteps: number("sky.dome.integrationSteps") },
            moonlitSky: moonMode() === "sky",
          } : null,
          stars: kind === "dome" && shouldRequestStarAtmosphere(observer, dipDeg, ephemeris.utcMs) ? starAtmosphereRequest(ephemeris.utcMs) : null,
        };
        // Later motion is measured from what was asked for, as from what the page computes.
        lastSunLocal = sunLocal;
        lastMoonLocal = moonLocal;
        lastDensity = density;
        lastDipDeg = dipDeg;
        evaluate = false;
        sendEvaluation();
      }
    } else if (evaluate || !illumination) {
      const key = `${number("sky.atmosphere.aerosolOpticalDepth")}/${number("sky.atmosphere.groundAlbedo")}`;
      if (!atmosphere || key !== atmosphereKey) {
        atmosphere = createAtmosphere({
          aerosolOpticalDepth: number("sky.atmosphere.aerosolOpticalDepth"),
          groundAlbedo: number("sky.atmosphere.groundAlbedo"),
        }, clock);
        atmosphereKey = key;
        groundTable = groundLightTable(atmosphere);
        cost.tablesMs = atmosphere.build.buildMs;
        cost.tableBytes = atmosphere.build.tableBytes + groundTable.byteLength;
      }
      const lit = clock();
      illumination = computeSkyIllumination(atmosphere, ephemeris, observer, { nightLuminance: number("sky.night.luminance"), lunar: withMoon ? lunar : null });
      const sampled = clock();
      cost.illuminationMs = sampled - lit;
      ensureLights();
      if (kind === "dome") {
        const target = ensureDome();
        fillSkyDome(target.geometry, atmosphere, illumination, { moonlitSky: moonMode() === "sky" });
        target.writtenScale = null;
        target.positionsDirty = true;
        cost.domeMs = clock() - sampled;
        cost.domeSamples = target.geometry.evaluations;
        cost.moonSamples = target.geometry.moonEvaluations;
        cost.domeVertices = target.geometry.vertexCount;
      } else {
        disposeDome();
        cost.domeMs = 0;
        cost.domeSamples = 0;
        cost.moonSamples = 0;
        cost.domeVertices = 0;
      }
      cost.computations += 1;
      lastSunLocal = sunLocal;
      lastMoonLocal = moonLocal;
      lastDensity = density;
      lastDipDeg = dipDeg;
      evaluate = false;
      present = true;
    }
    return sunEcef;
  }

  function setTimePreview(next: SkyTimePreview | null): void {
    if (disposed || (!next && !timePreview)) return;
    const previous = timePreview;
    timePreview = next;
    const kind = model();
    if (kind === "off") return;
    if (!next) {
      const target = instant();
      pendingTime = settings.get("sky.time.mode") === "fixed" && environment?.illumination.utcMs !== target ? target : null;
      if (target !== ephemeris?.utcMs) evaluate = true;
    } else {
      if (!previous) stopTimer();
      if (next.utcMs !== ephemeris?.utcMs) {
        pendingTime = next.utcMs;
        // Give the worker the interval *before* the next frame. Its single
        // waiting slot coalesces further input while a job is outstanding.
        // Page evaluation and all presentation remain frame-owned.
        if (evaluator && presentedObserver) prepareIllumination(kind, presentedObserver);
        else evaluate = true;
      } else if (next.active === previous?.active) return;
    }
    options.requestRender();
  }

  function update(): void {
    if (disposed) return;
    const kind = model();
    if (kind === "off") {
      if (lighting || environment || directLight) turnOff(true);
      evaluate = true;
      return;
    }
    const world = options.getWorldMatrix();
    const observer = viewpoint(world);
    if (!observer) return;
    const sunEcef = prepareIllumination(kind, observer);
    const adjustingTime = pendingTime !== null;
    const timeChanged = adjustingTime && illumination?.utcMs !== environment?.illumination.utcMs;
    if (!timePreview && illumination?.utcMs === pendingTime) pendingTime = null;
    // Stage 1-4 photometric exposure pipeline (or Legacy A/B bypass).
    let needsExposureRender = false;
    if (illumination) {
      const reqPipe = requestedPipeline();
      const effectivePipe = ensureExposurePass(true);
      const pipeChanged = lastEffectivePipeline !== effectivePipe;
      lastEffectivePipeline = effectivePipe;

      if (effectivePipe === "legacy") {
        if (exposurePass) syncExposurePass(true, 12, 12);
        else setOwnsExposureCompensation(false);
        if (pipeChanged) {
          adaptationState = null;
          latestGpuReading = null;
          latestPriorReading = null;
          activeExposureTelemetry = null;
          present = true;
        }
        const leg = resolveSceneExposure(illumination);
        activeMeteredEv100 = leg.meteredEv100;
        activeAdaptedEv100 = leg.adaptedEv100;
        activeExposureHeld = leg.exposureHeld;
        activeExposureTelemetry = {
          requestedPipeline: reqPipe,
          pipeline: "legacy",
          preset: exposurePreset(),
          toneOperator: "linear",
          meterPattern: meterPattern(),
          evBase: leg.ev100,
          evDisplay: leg.ev100,
          evTarget: leg.ev100,
          meteredEv100: leg.meteredEv100,
          keyEv100: leg.meteredEv100,
          highlightEv100: leg.meteredEv100,
          priorEv100: null,
          activeShare: 1,
          settled: true,
          ownsExposureCompensation: false,
          cost: { ...EMPTY_EXPOSURE_COST },
        };
      } else {
        const frustumInfo = cameraFrustum(world, observer.altitudeMeters);
        // Twilight changes by many stops over a few dial steps. Meter this
        // instant immediately, never a histogram of an earlier time of day.
        const teleported = !adaptationState
          || timeChanged
          || pipeChanged
          || snapExposureNext
          || (frustumInfo !== null && isCameraTeleport(lastCameraPose, frustumInfo.pose));
        if (teleported) {
          poseEpoch += 1;
          latestGpuReading = null;
          exposurePass?.invalidateThrottle();
        }
        const poseMoved = !lastPriorPose
          || !frustumInfo
          || (lastPriorPose.forwardEcef[0] * frustumInfo.pose.forwardEcef[0]
            + lastPriorPose.forwardEcef[1] * frustumInfo.pose.forwardEcef[1]
            + lastPriorPose.forwardEcef[2] * frustumInfo.pose.forwardEcef[2]) < 0.9998
          || Math.abs(lastPriorPose.altitudeMeters - frustumInfo.pose.altitudeMeters) > Math.max(50, lastPriorPose.altitudeMeters * 0.02);
        const pattern = meterPattern();
        const headroom = readNumber("sky.exposure.highlightHeadroom", 3.8);
        const priorKey = `${illumination.utcMs}|${pattern}|${headroom.toFixed(2)}|${atmosphereKey}`;
        if (atmosphere && groundTable && frustumInfo
          && (!latestPriorReading || teleported || priorKey !== lastPriorKey || (effectivePipe === "analytical" && poseMoved))) {
          latestPriorReading = evaluateAnalyticalFrustumPrior({
            atmosphere,
            groundLightTable: groundTable,
            illumination,
            frustum: frustumInfo.frustum,
            meterPattern: pattern,
            highlightHeadroom: headroom,
          });
          lastPriorPose = {
            forwardEcef: [frustumInfo.pose.forwardEcef[0], frustumInfo.pose.forwardEcef[1], frustumInfo.pose.forwardEcef[2]],
            altitudeMeters: frustumInfo.pose.altitudeMeters,
          };
          lastPriorKey = priorKey;
        }
        if (frustumInfo) {
          if (!lastCameraPose) {
            lastCameraPose = {
              forwardEcef: [frustumInfo.pose.forwardEcef[0], frustumInfo.pose.forwardEcef[1], frustumInfo.pose.forwardEcef[2]],
              altitudeMeters: frustumInfo.pose.altitudeMeters,
            };
          } else {
            const dst = lastCameraPose.forwardEcef as [number, number, number];
            dst[0] = frustumInfo.pose.forwardEcef[0];
            dst[1] = frustumInfo.pose.forwardEcef[1];
            dst[2] = frustumInfo.pose.forwardEcef[2];
            lastCameraPose.altitudeMeters = frustumInfo.pose.altitudeMeters;
          }
        }

        const useGpu = !adjustingTime && (effectivePipe === "hdr-gpu" || effectivePipe === "ldr-gpu")
          && latestGpuReading !== null
          && latestGpuReading.poseEpoch === poseEpoch
          && latestGpuReading.pattern === pattern
          && Math.abs(latestGpuReading.headroom - headroom) < 1e-4;
        const activeReading: HistogramMeterResult = useGpu
          ? latestGpuReading!
          : latestPriorReading ?? (() => {
              const legEv = resolveSceneExposure(illumination).meteredEv100;
              return { meteredEv100: legEv, keyEv100: legEv, highlightEv100: legEv, activeShare: 1, totalWeight: 1 };
            })();

        const isFixed = settings.get("sky.exposure.mode") === "fixed";
        let evTarget: number;
        if (isFixed) {
          evTarget = number("sky.exposure.ev100");
          activeMeteredEv100 = activeReading.meteredEv100;
          activeAdaptedEv100 = activeReading.meteredEv100;
          activeExposureHeld = null;
        } else {
          const alpha = Math.min(1, Math.max(0, readNumber("sky.exposure.adaptation", 0.75)));
          const range = meterRangeValue();
          const low = Math.min(range.min, range.max);
          const high = Math.max(range.min, range.max);
          const rawAdapted = activeReading.meteredEv100 >= EV_REF
            ? activeReading.meteredEv100
            : EV_REF - alpha * (EV_REF - activeReading.meteredEv100);
          evTarget = adaptExposureTarget(activeReading.meteredEv100, alpha, range);
          activeMeteredEv100 = activeReading.meteredEv100;
          activeAdaptedEv100 = rawAdapted;
          activeExposureHeld = rawAdapted < low ? "dark" : rawAdapted > high ? "bright" : null;
        }

        const nowMs = clock();
        const rawDtSec = lastAdaptationAtMs > -Infinity ? Math.max(0, (nowMs - lastAdaptationAtMs) / 1000) : 0;
        lastAdaptationAtMs = nowMs;
        if (!adaptationState) adaptationState = createAdaptationState(evTarget);
        const wasSettled = adaptationState.settled;
        // Waking from idle demand-driven rendering can span seconds; launch smoothly with a single 60 Hz step.
        const dtSec = wasSettled || rawDtSec > 0.1 ? Math.min(1 / 60, rawDtSec) : Math.min(0.05, rawDtSec);
        const prevEvDisplay = adaptationState.evDisplay;
        const step = stepAdaptation(adaptationState, {
          evTarget,
          dtSec,
          settleUpSec: readNumber("sky.exposure.adaptUpSec", 0.3),
          settleDownSec: readNumber("sky.exposure.adaptDownSec", 0.5),
          instantSnap: teleported || isFixed,
          syncBaseImmediate: effectivePipe === "analytical",
        });
        adaptationState = step.state;
        snapExposureNext = false;

        if (effectivePipe === "analytical") {
          adaptationState.evBase = adaptationState.evDisplay;
          if (Math.abs(adaptationState.evDisplay - prevEvDisplay) > 1e-4 || pipeChanged || teleported) {
            present = true;
          }
        } else if (step.rebased || pipeChanged || teleported) {
          present = true;
        }

        syncExposurePass(true, adaptationState.evBase, adaptationState.evDisplay);

        activeExposureTelemetry = {
          requestedPipeline: reqPipe,
          pipeline: effectivePipe,
          preset: exposurePreset(),
          toneOperator: toneOperator(),
          meterPattern: pattern,
          evBase: adaptationState.evBase,
          evDisplay: adaptationState.evDisplay,
          evTarget: adaptationState.evTarget,
          meteredEv100: activeMeteredEv100,
          keyEv100: activeReading.keyEv100,
          highlightEv100: activeReading.highlightEv100,
          priorEv100: latestPriorReading?.meteredEv100 ?? null,
          activeShare: activeReading.activeShare,
          settled: adaptationState.settled,
          ownsExposureCompensation: lastOwnsExposureComp,
          cost: exposurePass?.getCost() ?? { ...EMPTY_EXPOSURE_COST },
        };

        // Fast 60 fps display adaptation path without re-uploading dome or terrain uniforms.
        if (!present && environment && Math.abs(adaptationState.evDisplay - prevEvDisplay) > 1e-4) {
          environment.ev100 = adaptationState.evDisplay;
          environment.whiteLuminance = whiteLuminanceForEv100(adaptationState.evDisplay);
          environment.meteredEv100 = activeMeteredEv100;
          environment.adaptedEv100 = activeAdaptedEv100;
          environment.exposureHeld = activeExposureHeld;
          environment.exposure = activeExposureTelemetry;
          {
            const starsEv100 = starExposure(illumination, adaptationState.evDisplay);
            const sceneStarsEv100 = lastOwnsExposureComp ? starsEv100 + (adaptationState.evBase - adaptationState.evDisplay) : starsEv100;
            lastStarsEv100 = adaptationState.evDisplay;
            lastStarsEvBase = adaptationState.evBase;
            environment.starEv100 = starsEv100;
            showStars(illumination, 1 / whiteLuminanceForEv100(sceneStarsEv100));
          }
          // Keep boosted night-lights compensated against evBase - evDisplay between rebases so cities never sawtooth.
          if (lastTerrainLighting?.night && (lastLampsEv100 === null || Math.abs(adaptationState.evDisplay - lastLampsEv100) > 0.05 || adaptationState.settled)) {
            const night = readNightLights();
            if (night !== null && !night.exposureHidden) {
              const lampsEv100 = nightLightsExposure(adaptationState.evDisplay);
              const sceneLampsEv100 = lastOwnsExposureComp ? lampsEv100 + (adaptationState.evBase - adaptationState.evDisplay) : lampsEv100;
              const lampsScale = 1 / whiteLuminanceForEv100(sceneLampsEv100);
              const lampTint = blackBodyTint(number("sky.nightLights.colourTemperature"));
              lastTerrainLighting = {
                ...lastTerrainLighting,
                night: nightLighting(night.mode, imageryReflect(lampsScale), lampsScale, lampTint, lastLampSwitchSine),
              };
              options.terrain.setLighting(lastTerrainLighting);
              lastLampsEv100 = adaptationState.evDisplay;
              environment.nightLightsEv100 = lampsEv100;
              const nextBoost = lastTerrainLighting.encodeLampShareAlpha && lastTerrainScale > 0
                ? Math.max(1, lampsScale / lastTerrainScale)
                : 1;
              if (Math.abs(nextBoost - sceneLampBoost) > 1e-4) {
                sceneLampBoost = nextBoost;
                syncExposurePass(true, adaptationState.evBase, adaptationState.evDisplay);
              }
            }
          }
          for (const listener of [...listeners]) listener(environment);
        } else if (!present && environment) {
          environment.exposure = activeExposureTelemetry;
        }

        if (!adaptationState.settled) needsExposureRender = true;
      }
    }
    // A new field of view or render height changes the stars' squares.
    if (stars && starPixelAngleChanged(starPixelAngle, pixelAngle())) present = true;
    let worldChanged = !lastWorldValid || (world === null) !== lastWorldNull;
    if (!worldChanged && world) {
      const m = world.m;
      for (let i = 0; i < 16; i++) {
        if (m[i] !== lastWorldM[i]) { worldChanged = true; break; }
      }
    }
    if (worldChanged) {
      lastWorldValid = true;
      lastWorldNull = world === null;
      if (world) lastWorldM.set(world.m);
      if (stars && !isRigidWorld(world)) present = true;
    }
    // While the worker catches up, keep the azimuth and elevation on the
    // same instant as the dome radiance and the actual marker.
    const shownSun = adjustingTime && illumination ? illumination.sunDirection : sunEcef;
    updateNightLights(observer, shownSun);
    if (present) {
      present = false;
      show(kind);
    } else {
      if (worldChanged && illumination && directLight && skyLight) {
        // Lightweight world-turn re-orientation of lights and terrain vectors without re-running show()/showStars().
        const dirEcef = lastDirectBodyEcef ?? illumination.sunDirection;
        if (world) Vector3.TransformNormalFromFloatsToRef(dirEcef[0], dirEcef[1], dirEcef[2], world, orientLightVec).normalize();
        else orientLightVec.set(dirEcef[0], dirEcef[1], dirEcef[2]).normalize();
        directLight.direction.set(-orientLightVec.x, -orientLightVec.y, -orientLightVec.z);

        const upEcef = illumination.observer.up;
        if (world) Vector3.TransformNormalFromFloatsToRef(upEcef[0], upEcef[1], upEcef[2], world, orientLightVec).normalize();
        else orientLightVec.set(upEcef[0], upEcef[1], upEcef[2]).normalize();
        skyLight.direction.copyFrom(orientLightVec);

        if (lastTerrainLighting) {
          if (world) Vector3.TransformCoordinatesFromFloatsToRef(0, 0, 0, world, orientCenterVec);
          else orientCenterVec.set(0, 0, 0);
          const sSun = illumination.surfaceSunDirection;
          if (world) Vector3.TransformNormalFromFloatsToRef(sSun[0], sSun[1], sSun[2], world, orientSunVec).normalize();
          else orientSunVec.set(sSun[0], sSun[1], sSun[2]).normalize();
          const sMoon = illumination.surfaceMoonDirection;
          if (sMoon) {
            if (world) Vector3.TransformNormalFromFloatsToRef(sMoon[0], sMoon[1], sMoon[2], world, orientMoonVec).normalize();
            else orientMoonVec.set(sMoon[0], sMoon[1], sMoon[2]).normalize();
          } else {
            orientMoonVec.copyFrom(orientSunVec);
          }
          const sDir = lastSurfDirectEcef ?? sSun;
          if (world) Vector3.TransformNormalFromFloatsToRef(sDir[0], sDir[1], sDir[2], world, orientLightVec).normalize();
          else orientLightVec.set(sDir[0], sDir[1], sDir[2]).normalize();
          lastTerrainLighting = {
            ...lastTerrainLighting,
            centre: [orientCenterVec.x, orientCenterVec.y, orientCenterVec.z],
            sunDirection: [orientSunVec.x, orientSunVec.y, orientSunVec.z],
            moonDirection: [orientMoonVec.x, orientMoonVec.y, orientMoonVec.z],
            surfaceLit: lastTerrainLighting.surfaceLit
              ? { ...lastTerrainLighting.surfaceLit, directDirection: [orientLightVec.x, orientLightVec.y, orientLightVec.z] }
              : undefined,
          };
          options.terrain.setLighting(lastTerrainLighting);
        }
      }
      if (backgroundSet && scene.clearColor !== backgroundSet) {
        // A map switch set its own background: the sky's goes back over it.
        applyBackground();
      }
    }
    // Keep the dome and star field aligned with the current camera and floating world
    // on the GPU without rebuilding or uploading vertex buffers.
    orientDome(observer, shownSun, world);
    if (kind === "dome" && timePreview && illumination && pixelAngle() > 0) {
      sunPaths ??= createSunPaths(scene);
      sunPaths.update(illumination, timePreview, pixelAngle(), world, worldChanged);
    } else sunPaths?.hide();
    stars?.orient(isRigidWorld(world) ? world : null);
    const aerialSun = observer.altitudeMeters >= ATMOSPHERE.thicknessMeters ? shownSun : illumination?.sunDirection ?? shownSun;
    updateAerialView(observer, aerialSun, world);
    updateFogView(observer, world);
    updateWeatherEffects(observer, aerialSun, world, kind);
    if (!lighting && illumination) {
      lighting = true;
      options.onLightingChange(true);
    }
    measureGroundLight();
    updateLensFlare(kind);
    scheduleClock();
    if (needsExposureRender) options.requestRender();
  }

  function updateAerialView(observer: SkyObserver, sunEcef: readonly [number, number, number], world: Matrix | null): void {
    const aerial = activeTerrainAerial;
    const eye = scene.activeCamera?.globalPosition;
    if (!aerial || !eye) return;
    // The rendered camera owns the entire ray. The worker's sample only owns the LUT.
    aerial.eyePosition[0] = eye.x;
    aerial.eyePosition[1] = eye.y;
    aerial.eyePosition[2] = eye.z;
    aerial.eyeRadiusMeters = ATMOSPHERE.planetRadiusMeters + Math.max(0, observer.altitudeMeters);
    writeAerialDirection(aerial.eyeUp, observer.up, world);
    writeAerialDirection(aerial.sunDirection, sunEcef, world);
  }

  /**
   * The fog's colour and the dome's blend, when the sky is shown: the mean of
   * the dome's lowest row at or above the Earth's horizon, or without a dome
   * the sky's mean radiance. Without fog, takes it off the dome.
   */
  function presentFog(state: SkyIllumination, scale: number, kind: Exclude<SkyModel, "off">, ldr: boolean, world: Matrix | null): void {
    const input = fogInput;
    if (!input) {
      activeTerrainFog = null;
      domeFog?.setEnabled(false);
      return;
    }
    horizonLuminance(state, kind === "dome" ? dome?.geometry ?? null : null, fogLuminance);
    if (!activeTerrainFog) {
      const eye = scene.activeCamera?.globalPosition;
      activeTerrainFog = { colour: [0, 0, 0], eyePosition: [eye?.x ?? 0, eye?.y ?? 0, eye?.z ?? 0], eyeUp: [0, 0, 1], params: [0, 0, 0, 0] };
      writeAerialDirection(activeTerrainFog.eyeUp, state.observer.up, world);
      fogAltitudeMeters = state.observer.altitudeMeters;
    }
    const colour = activeTerrainFog.colour;
    for (let band = 0; band < 3; band++) colour[band] = fogLuminance[band]! * scale;
    if (kind === "dome" && dome) {
      domeFog ??= new SkyDomeFog(dome.material);
      domeFog.setEnabled(true);
      // Encoded as the dome's vertices are, so the blend meets the terrain's fog at the horizon.
      const invGamma = 1 / DISPLAY_GAMMA;
      for (let band = 0; band < 3; band++) {
        const l = fogLuminance[band]! * scale;
        domeFog.value[band] = l > 0 ? (ldr ? encodeLdrNakaRushton(l) : l) ** invGamma : 0;
      }
    } else {
      domeFog?.setEnabled(false);
    }
    writeFogParams(activeTerrainFog, input, fogAltitudeMeters);
  }

  function horizonLuminance(state: SkyIllumination, geometry: SkyDomeGeometry | null, out: [number, number, number]): void {
    if (geometry) {
      const { rows, columns, directions, luminances } = geometry;
      const horizonMu = -Math.sin(horizonDipDeg(state.observer.altitudeMeters) / RAD_TO_DEG);
      let best = -1, bestMu = Infinity;
      for (let row = 0; row < rows; row++) {
        const mu = directions[row * columns * 3 + 1]!;
        if (mu >= horizonMu && mu < bestMu) { bestMu = mu; best = row; }
      }
      if (best >= 0) {
        let r = 0, g = 0, b = 0;
        for (let at = best * columns * 3, end = at + columns * 3; at < end; at += 3) {
          r += luminances[at]!; g += luminances[at + 1]!; b += luminances[at + 2]!;
        }
        if (r + g + b > 0) {
          out[0] = r / columns; out[1] = g / columns; out[2] = b / columns;
          return;
        }
      }
    }
    out[0] = state.skyIlluminance[0] / Math.PI;
    out[1] = state.skyIlluminance[1] / Math.PI;
    out[2] = state.skyIlluminance[2] / Math.PI;
  }

  /** The fog's extinction, scale and the eye's height over the ground, and the dome's depth straight up. Allocates nothing. */
  function writeFogParams(fog: NonNullable<typeof activeTerrainFog>, input: SkyFog, altitudeMeters: number): void {
    const beta = fogExtinction(input.visibilityMeters);
    const height = input.scaleHeightMeters;
    const inverseHeight = height > 0 && Number.isFinite(height) ? 1 / height : 0;
    const above = altitudeMeters - input.groundMeters;
    const a = inverseHeight > 0 && Number.isFinite(above) ? Math.max(FOG_LEAST_HEIGHT, above * inverseHeight) : 0;
    fog.params[0] = beta;
    fog.params[1] = inverseHeight;
    fog.params[2] = a;
    fog.params[3] = 1 / (2 * ATMOSPHERE.planetRadiusMeters);
    if (domeFog) domeFog.value[3] = beta <= 0 ? 0 : inverseHeight > 0 ? Math.min(FOG_DOME_DEPTH_MOST, (beta * Math.exp(-a)) / inverseHeight) : FOG_DOME_DEPTH_MOST;
  }

  /** Each frame with fog: the rendered camera, its up, and its height over the ground. */
  function updateFogView(observer: SkyObserver, world: Matrix | null): void {
    const fog = activeTerrainFog;
    const input = fogInput;
    const eye = scene.activeCamera?.globalPosition;
    if (!fog || !input || !eye) return;
    fog.eyePosition[0] = eye.x;
    fog.eyePosition[1] = eye.y;
    fog.eyePosition[2] = eye.z;
    writeAerialDirection(fog.eyeUp, observer.up, world);
    fogAltitudeMeters = observer.altitudeMeters;
    writeFogParams(fog, input, fogAltitudeMeters);
  }

  function updateWeatherEffects(
    observer: SkyObserver,
    sunEcef: readonly [number, number, number],
    world: Matrix | null,
    kind: Exclude<SkyModel, "off">,
  ): void {
    const hasClouds = cloudsInput !== null && cloudsInput.layers.length > 0;
    const hasPrecip = precipInput !== null && precipInput.phase !== "none" && precipInput.mmPerHour > 0;
    if (!hasClouds && !cloudLayers && !hasPrecip && !precipitation) return;

    const state = illumination;
    if (hasClouds && state) {
      const nextTrans = cloudSunTransmittance(cloudsInput!.layers, observer.altitudeMeters);
      if (Math.abs(nextTrans - appliedSunTransmittance) > 0.01 && directLight && skyLight) {
        show(kind);
      }
    } else if (!hasClouds && Math.abs(1 - appliedSunTransmittance) > 0.01 && state && directLight && skyLight) {
      show(kind);
    }

    if (!state) {
      cloudLayers?.hide();
      precipitation?.hide();
      return;
    }

    const scale = sceneWhiteLuminance > 0 ? 1 / sceneWhiteLuminance : 1;
    const effPipe = lastEffectivePipeline ?? requestedPipeline();
    const outputMode: 0 | 1 | 2 = effPipe === "hdr-gpu" ? 1 : effPipe === "ldr-gpu" ? 2 : 0;
    weatherSunLight[0] = state.sunIlluminance[0] * scale;
    weatherSunLight[1] = state.sunIlluminance[1] * scale;
    weatherSunLight[2] = state.sunIlluminance[2] * scale;
    weatherSkyLight[0] = (state.skyIlluminance[0] / Math.PI) * scale;
    weatherSkyLight[1] = (state.skyIlluminance[1] / Math.PI) * scale;
    weatherSkyLight[2] = (state.skyIlluminance[2] / Math.PI) * scale;

    if (hasClouds) {
      if (!activeTerrainFog) horizonLuminance(state, kind === "dome" ? dome?.geometry ?? null : null, fogLuminance);
      weatherHorizon[0] = fogLuminance[0] * scale;
      weatherHorizon[1] = fogLuminance[1] * scale;
      weatherHorizon[2] = fogLuminance[2] * scale;
      cloudLayers ??= createCloudLayers(scene);
      cloudLayers.update(cloudsInput!, {
        observer,
        sunEcef,
        sunLightOverWhite: weatherSunLight,
        skyLightOverWhite: weatherSkyLight,
        horizonOverWhite: weatherHorizon,
        fogBeta: activeTerrainFog ? activeTerrainFog.params[0] : 0,
        outputMode,
        world,
      });
    } else {
      cloudLayers?.hide();
    }

    if (hasPrecip) {
      precipitation ??= createPrecipitation(scene);
      precipitation.update(precipInput!, {
        observer,
        skyLightOverWhite: weatherSkyLight,
        sunLightOverWhite: weatherSunLight,
        outputMode,
        world,
      });
    } else {
      precipitation?.hide();
    }
  }

  function writeAerialDirection(out: [number, number, number], from: readonly [number, number, number], world: Matrix | null): void {
    if (world) Vector3.TransformNormalFromFloatsToRef(...from, world, aerialDirection).normalize();
    else aerialDirection.set(...from);
    out[0] = aerialDirection.x;
    out[1] = aerialDirection.y;
    out[2] = aerialDirection.z;
  }

  /** Sends the waiting request once nothing is outstanding. */
  function sendEvaluation(): void {
    if (!evaluator || evaluating || !waiting) return;
    const request = waiting;
    const sentIn = generation;
    const used = evaluator;
    waiting = null;
    evaluating = true;
    const abort = new AbortController(); evaluationAbort = abort;
    used.evaluate(request, { signal: abort.signal, isCurrent: () => !disposed && used === evaluator && sentIn === generation && model() !== "off" }).then(result => {
      if (evaluationAbort === abort) evaluationAbort = null;
      evaluating = false;
      if (disposed || used !== evaluator) return;
      if (request.stars && "generation" in request.stars && result.stars?.generation === request.stars.generation) retainedStarGeneration = request.stars.generation;
      if (sentIn === generation && model() !== "off") applyEvaluation(request, result);
      sendEvaluation();
    }, (error: unknown) => {
      if (evaluationAbort === abort) evaluationAbort = null;
      evaluating = false;
      if (disposed || used !== evaluator) return;
      if (abort.signal.aborted) { sendEvaluation(); return; }
      // Retired: the page evaluates from the next frame, as without an evaluator.
      retiredStatus = used.status();
      evaluatorFailure = retiredStatus.failure ?? (error instanceof Error ? error.message : String(error));
      evaluator = null;
      retainedStarGeneration = null;
      waiting = null;
      try { used.dispose(); } catch { /* Already retired. */ }
      evaluate = true;
      options.requestRender();
    });
  }

  /** Shows what the evaluator computed as the page would have computed it. */
  function applyEvaluation(request: SkyEvaluationRequest, result: SkyEvaluationResult): void {
    if (result.tables && result.groundTable) {
      atmosphere = createAtmosphereFromTables(result.tables, clock);
      atmosphereKey = `${request.parameters.aerosolOpticalDepth}/${request.parameters.groundAlbedo}`;
      groundTable = result.groundTable;
      cost.tablesMs = result.timing.tablesMs;
      cost.tableBytes = result.timing.tableBytes;
    }
    illumination = result.illumination;
    starSamples = request.stars && "generation" in request.stars && result.stars?.generation === request.stars.generation
      ? { generation: request.stars.generation, illumination, result: result.stars } : null;
    cost.illuminationMs = result.timing.illuminationMs;
    ensureLights();
    const kind = model();
    if (kind === "dome") {
      const target = ensureDome();
      const filled = result.dome;
      if (filled && filled.vertexCount === target.geometry.vertexCount && filled.rows === target.geometry.rows && filled.columns === target.geometry.columns) {
        if (!target.positionsDirty) {
          const prevDirs = target.geometry.directions;
          const nextDirs = filled.directions;
          for (let i = 0; i < nextDirs.length; i++) {
            if (prevDirs[i] !== nextDirs[i]) {
              target.positionsDirty = true;
              break;
            }
          }
        }
        if (target.positionsDirty) target.geometry.directions.set(filled.directions);
        target.geometry.luminances.set(filled.luminances);
        target.writtenScale = null;
        target.geometry.evaluations = filled.evaluations;
        target.geometry.moonEvaluations = filled.moonEvaluations;
        cost.domeMs = result.timing.domeMs;
        cost.domeSamples = filled.evaluations;
        cost.moonSamples = filled.moonEvaluations;
        cost.domeVertices = filled.vertexCount;
      } else evaluate = true;
    } else {
      disposeDome();
      cost.domeMs = 0;
      cost.domeSamples = 0;
      cost.moonSamples = 0;
      cost.domeVertices = 0;
    }
    cost.computations += 1;
    present = true;
    options.requestRender();
  }

  const stopWatching = settings.subscribe(changed => {
    if (disposed) return;
    syncExposurePresetChange(settings, changed, presetSyncGuard);
    let wanted = false;
    for (const id of EVALUATED_IDS) if (changed.has(id)) {
      // Saving the last preview already being evaluated needs no second job.
      if (id.startsWith("sky.time.")) {
        if (timePreview) continue;
        pendingTime = null;
      }
      evaluate = true;
      wanted = true;
    }
    for (const id of PRESENTED_IDS) if (changed.has(id)) { present = true; wanted = true; }
    for (const id of NIGHT_LOADING_IDS) if (changed.has(id) && nightLights) wanted = true;
    if (changed.has("sky.time.mode") || changed.has("sky.update.sunAngle") || changed.has("sky.model")) stopTimer();
    if (changed.has("sky.moon.mode")) lunar = null;
    if (changed.has("sky.exposure.pipeline") || changed.has("sky.exposure.preset")) {
      snapExposureNext = true;
      latestGpuReading = null;
      exposurePass?.invalidateThrottle();
    }
    if (changed.has("sky.exposure.meterPattern") || changed.has("sky.exposure.highlightHeadroom")) {
      latestGpuReading = null;
      exposurePass?.invalidateThrottle();
    }
    // With the model off, only turning it on is seen; the frame asked for does the work.
    if (wanted && (model() !== "off" || lighting || environment)) options.requestRender();
  });

  return {
    update,
    setTimePreview,
    getPresentedUtcMs: () => environment?.illumination.utcMs ?? null,
    getEnvironment: () => environment && ({
      ...environment,
      lensFlare: lensFlare?.getState() ?? environment.lensFlare,
      exposure: { ...environment.exposure, cost: exposurePass?.getCost() ?? environment.exposure.cost },
    }),
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isLighting: () => lighting,
    ownsExposureCompensation: () => lastOwnsExposureComp,
    setGroundLights(lights) {
      if (disposed) return;
      groundLights = lights.slice(0, 4);
      if (environment) applyGroundLights(1 / sceneWhiteLuminance);
      else options.terrain.setLocalLights( []);
    },
    setGroundLightReceiver(next) {
      if (disposed) return;
      receiver = next;
    },
    getNightLights: readNightLights,
    setFog(next) {
      if (disposed) return;
      if (!next) {
        if (!fogInput) return;
        fogInput = null;
        // Shown at the next frame, which this does not ask for.
        present = true;
        return;
      }
      if (fogInput) {
        fogInput.visibilityMeters = next.visibilityMeters;
        fogInput.scaleHeightMeters = next.scaleHeightMeters;
        fogInput.groundMeters = next.groundMeters;
        if (activeTerrainFog) writeFogParams(activeTerrainFog, fogInput, fogAltitudeMeters);
        return;
      }
      fogInput = { visibilityMeters: next.visibilityMeters, scaleHeightMeters: next.scaleHeightMeters, groundMeters: next.groundMeters };
      present = true;
    },
    setClouds(next) {
      if (disposed) return;
      if (!next) {
        if (!cloudsInput) return;
        cloudsInput = null;
        cloudLayers?.hide();
        if (Math.abs(1 - appliedSunTransmittance) > 0.01) present = true;
        return;
      }
      cloudsInput = next;
      const alt = illumination?.observer.altitudeMeters ?? fogAltitudeMeters;
      if (Math.abs(cloudSunTransmittance(next.layers, alt) - appliedSunTransmittance) > 0.01) present = true;
    },
    setPrecipitation(next) {
      if (disposed) return;
      if (!next || next.phase === "none" || !(next.mmPerHour > 0)) {
        precipInput = null;
        precipitation?.hide();
        return;
      }
      precipInput = next;
    },
    getEvaluation: () => ({
      placement: evaluator ? "worker" : "page",
      retired: evaluatorFailure,
      evaluator: evaluator?.status() ?? retiredStatus,
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      receiver = null;
      groundLights = [];
      atmosphere = null;
      groundTable = null;
      ephemeris = null;
      lunar = null;
      catalogue = null;
      catalogueLoading = false;
      catalogueState = null;
      const usedEvaluator = evaluator;
      evaluator = null;
      waiting = null;
      cleanupAll("Sky runtime disposal failed.", [
        () => progressiveCatalogue?.dispose(),
        () => usedEvaluator?.dispose(),
        () => turnOff(false),
        stopWatching,
        () => { engineForLoss.onContextLostObservable.remove(contextLostObserver); },
        () => { engineForLoss.onContextRestoredObservable.remove(contextRestoredObserver); },
        () => { listeners.clear(); },
        () => options.terrain.setLocalLights([]),
        () => settings.setNote("sky.time.date", null),
      ]);
    },
  };
}
