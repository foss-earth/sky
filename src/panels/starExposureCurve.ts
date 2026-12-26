import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { DEFAULT_STAR_EXPOSURE_CURVE } from "../skyState.js";
import { createExposureCurve, type ExposureCurveHandle } from "./exposureCurve.js";

export interface StarExposureCurveOptions {
  document: Document;
  settings: SettingsRegistry;
  /** Optional live exposure reading for drawing the current operating point on the curve. */
  getExposure?: () => { ev100: number; starEv100: number } | null;
}

export type StarExposureCurveHandle = ExposureCurveHandle;

/**
 * Interactive two-point SVG curve editor for star exposure, showing the
 * physically faithful 1:1 line alongside the active boost curve.
 * Dragging either handle or editing the numeric EV fields updates
 * `sky.stars.curveSceneEv` and `sky.stars.curveStarEv` live (and switches
 * to Optimized mode if currently Physically faithful).
 */
export function createStarExposureCurve(options: StarExposureCurveOptions): StarExposureCurveHandle {
  const { getExposure } = options;
  return createExposureCurve({
    document: options.document,
    settings: options.settings,
    modeId: "sky.stars.mode",
    exposureId: "sky.stars.exposure",
    sceneEvId: "sky.stars.curveSceneEv",
    targetEvId: "sky.stars.curveStarEv",
    defaultCurve: {
      sceneEv: { ...DEFAULT_STAR_EXPOSURE_CURVE.sceneEv },
      targetEv: { ...DEFAULT_STAR_EXPOSURE_CURVE.starEv },
    },
    className: "foss-earth-star-curve",
    accentColor: "#2f9d91",
    liveDotColor: "#e5a93c",
    attrs: {
      root: "data-star-exposure-curve",
      reset: "data-star-curve-reset",
      input: "data-star-curve-input",
      inputTargetSuffix: "star",
      readout: "data-star-curve-readout",
      point: "data-star-curve-point",
      physical: "data-star-curve-physical",
      active: "data-star-curve-active",
      live: "data-star-curve-live",
      probe: "data-star-curve-probe",
    },
    labels: {
      caption: "Star light boost curve",
      svgAriaLabel: "Star exposure curve compared to physically faithful 1:1 exposure",
      targetColumnHeader: "Star EV",
      targetAxisTitle: "Star EV · Brighter ↑",
      targetProbeName: "Star",
      targetAriaName: "star",
      fixedReadout: "Fixed exposure active: stars follow the fixed scene EV.",
      physicalReadout: "Physically faithful (1:1): stars match scene EV. Drag a point to switch to Optimized.",
    },
    getExposure: getExposure
      ? () => {
          const live = getExposure();
          return live ? { ev100: live.ev100, targetEv100: live.starEv100 } : null;
        }
      : undefined,
  });
}
