import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE } from "../skyState.js";
import { createExposureCurve, type ExposureCurveHandle } from "./exposureCurve.js";

export interface NightLightsExposureCurveOptions {
  document: Document;
  settings: SettingsRegistry;
  /** Optional live exposure reading for drawing the current operating point on the curve. */
  getExposure?: () => { ev100: number; nightLightsEv100: number } | null;
}

export type NightLightsExposureCurveHandle = ExposureCurveHandle;

/**
 * Interactive two-point SVG curve editor for street/city night-lights exposure,
 * showing the physically faithful 1:1 line alongside the active boost curve.
 * Dragging either handle or editing the numeric EV fields updates
 * `sky.nightLights.curveSceneEv` and `sky.nightLights.curveLightEv` live (and
 * switches to Optimized mode if currently Physically faithful).
 */
export function createNightLightsExposureCurve(options: NightLightsExposureCurveOptions): NightLightsExposureCurveHandle {
  const { getExposure } = options;
  return createExposureCurve({
    document: options.document,
    settings: options.settings,
    modeId: "sky.nightLights.mode",
    exposureId: "sky.nightLights.exposure",
    sceneEvId: "sky.nightLights.curveSceneEv",
    targetEvId: "sky.nightLights.curveLightEv",
    defaultCurve: {
      sceneEv: { ...DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE.sceneEv },
      targetEv: { ...DEFAULT_NIGHT_LIGHTS_EXPOSURE_CURVE.lightEv },
    },
    className: "foss-earth-night-lights-curve",
    accentColor: "#e09b3d",
    liveDotColor: "#2f9d91",
    attrs: {
      root: "data-night-lights-exposure-curve",
      reset: "data-night-lights-curve-reset",
      input: "data-night-lights-curve-input",
      inputTargetSuffix: "light",
      readout: "data-night-lights-curve-readout",
      point: "data-night-lights-curve-point",
      physical: "data-night-lights-curve-physical",
      active: "data-night-lights-curve-active",
      live: "data-night-lights-curve-live",
      probe: "data-night-lights-curve-probe",
    },
    labels: {
      caption: "Street light boost curve",
      svgAriaLabel: "Night lights exposure curve compared to physically faithful 1:1 exposure",
      targetColumnHeader: "Lamp EV",
      targetAxisTitle: "Lamp EV · Brighter ↑",
      targetProbeName: "Lamp",
      targetAriaName: "lamp",
      fixedReadout: "Fixed exposure active: night lights follow the fixed scene EV.",
      physicalReadout: "Physically faithful (1:1): night lights match scene EV. Drag a point to switch to Optimized.",
    },
    getExposure: getExposure
      ? () => {
          const live = getExposure();
          return live ? { ev100: live.ev100, targetEv100: live.nightLightsEv100 } : null;
        }
      : undefined,
  });
}
