import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { starExposureCurveEv100 } from "../skyState.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const VIEW_WIDTH = 320;
const VIEW_HEIGHT = 186;
const PLOT = { left: 42, right: 304, top: 18, bottom: 146 } as const;
const EV_MIN_BOUND = -12;
const EV_MAX_BOUND = 20;
const STEP = 0.1;

type CurvePointKey = "dark" | "bright";
type CurveFieldKey = "dark-scene" | "dark-target" | "bright-scene" | "bright-target";

export interface EvRange {
  min: number;
  max: number;
}

export interface TwoPointEvCurve {
  sceneEv: EvRange;
  targetEv: EvRange;
}

interface DragSnapshot {
  exposure: "physical" | "optimized";
  sceneEv: EvRange;
  targetEv: EvRange;
}

interface DragSession {
  point: CurvePointKey;
  pointerId: number | undefined;
  snapshot: DragSnapshot;
  frozenDomain: EvRange;
}

function isRange(value: unknown): value is EvRange {
  return typeof value === "object" && value !== null
    && typeof (value as EvRange).min === "number" && Number.isFinite((value as EvRange).min)
    && typeof (value as EvRange).max === "number" && Number.isFinite((value as EvRange).max);
}

const snap = (value: number): number => {
  const clean = Math.round(Math.round(value / STEP) * STEP * 10) / 10;
  return Object.is(clean, -0) ? 0 : clean;
};
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const fmtEv = (value: number): string => (Math.abs(value) < 0.05 ? "0.0" : value.toFixed(1));
const boostText = (stops: number): string =>
  Math.abs(stops) < 0.05 ? "1:1" : `${stops > 0 ? "+" : ""}${fmtEv(stops)} EV`;

export interface ExposureCurveConfig {
  document: Document;
  settings: SettingsRegistry;
  /** Setting ID that toggles the feature off (`"off"` hides the curve). */
  modeId: string;
  /** Setting ID for `"optimized"` | `"physical"` mode. */
  exposureId: string;
  /** Setting ID for the scene-EV control-point range. */
  sceneEvId: string;
  /** Setting ID for the target-EV control-point range. */
  targetEvId: string;
  /** Default optimized two-point curve used by Reset and fallback reads. */
  defaultCurve: TwoPointEvCurve;
  /** Visual styling and dataset attribute hooks. */
  className: string;
  /** Accent color for the active curve, shaded boost fill, handles, and hover probe. */
  accentColor: string;
  /** Color of the live operating-point indicator dot. */
  liveDotColor: string;
  /** Dataset attribute names (in kebab-case, e.g. `data-star-exposure-curve`). */
  attrs: {
    root: string;
    reset: string;
    input: string;
    inputTargetSuffix: string;
    readout: string;
    point: string;
    physical: string;
    active: string;
    live: string;
    probe: string;
  };
  /** Human-readable copy for labels, ARIA, hover probe, and summary readout. */
  labels: {
    caption: string;
    svgAriaLabel: string;
    targetColumnHeader: string;
    targetAxisTitle: string;
    targetProbeName: string;
    targetAriaName: string;
    fixedReadout: string;
    physicalReadout: string;
  };
  /** Optional live exposure reading for drawing the current operating point on the curve. */
  getExposure?: () => { ev100: number; targetEv100: number } | null;
}

export interface ExposureCurveHandle {
  element: HTMLElement;
  refresh(): void;
  destroy(): void;
}

/**
 * Shared interactive two-point SVG curve editor for exposure-mapped sky features
 * (stars, street/night lights), showing the physically faithful 1:1 diagonal
 * alongside the active boost curve, persistent numeric EV fields, drag rollback
 * on Escape/pointercancel, keyboard-focusable handles, and a hover crosshair probe.
 */
export function createExposureCurve(config: ExposureCurveConfig): ExposureCurveHandle {
  const { document, settings, modeId, exposureId, sceneEvId, targetEvId, defaultCurve, accentColor, liveDotColor, attrs, labels } = config;
  let disposed = false;

  const watchedIds = [
    modeId,
    exposureId,
    sceneEvId,
    targetEvId,
    "sky.exposure.mode",
    "sky.exposure.meterRange",
  ] as const;

  const fieldSpecs: ReadonlyArray<{ key: CurveFieldKey; attrValue: string; ariaLabel: string }> = [
    { key: "dark-scene", attrValue: "dark-scene", ariaLabel: "Dark point scene EV" },
    { key: "dark-target", attrValue: `dark-${attrs.inputTargetSuffix}`, ariaLabel: `Dark point ${labels.targetAriaName} EV` },
    { key: "bright-scene", attrValue: "bright-scene", ariaLabel: "Bright point scene EV" },
    { key: "bright-target", attrValue: `bright-${attrs.inputTargetSuffix}`, ariaLabel: `Bright point ${labels.targetAriaName} EV` },
  ];

  const el = <K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string>): SVGElementTagNameMap[K] => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  };

  const element = document.createElement("figure");
  element.className = config.className;
  element.setAttribute(attrs.root, "");
  element.style.cssText = "margin:4px 0 0;padding:8px;border:1px solid var(--border-color, rgba(128,128,128,0.35));border-radius:10px;display:grid;gap:6px";

  const header = document.createElement("div");
  header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px";
  const caption = document.createElement("figcaption");
  caption.textContent = labels.caption;
  caption.style.cssText = "font-size:12px;font-weight:600;margin:0";
  const resetButton = document.createElement("button");
  resetButton.type = "button";
  resetButton.textContent = "Reset";
  resetButton.setAttribute(attrs.reset, "");
  resetButton.style.cssText = "font:inherit;font-size:11px;padding:2px 8px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;opacity:0.8";
  header.append(caption, resetButton);

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`);
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", labels.svgAriaLabel);
  svg.style.cssText = "display:block;width:100%;max-width:480px;color:inherit;touch-action:none;user-select:none";

  // Persistent SVG layers so interactive handles keep keyboard focus across redraws.
  const plotLayer = el("g", {});
  const probeLayer = el("g", { style: "pointer-events:none" });
  const handlesLayer = el("g", {});
  svg.append(plotLayer, probeLayer, handlesLayer);

  // Paired numeric EV fields created once at mount so keyboard focus is never lost.
  const fields = document.createElement("div");
  fields.style.cssText = "display:grid;grid-template-columns:auto repeat(2,minmax(0,1fr));gap:4px 8px;align-items:center;font-size:11px";

  const makeCellLabel = (text: string, style: string): HTMLSpanElement => {
    const span = document.createElement("span");
    span.textContent = text;
    span.style.cssText = style;
    return span;
  };
  fields.append(
    makeCellLabel("", ""),
    makeCellLabel("Scene EV", "font-size:10px;opacity:0.75"),
    makeCellLabel(labels.targetColumnHeader, "font-size:10px;opacity:0.75"),
  );

  const inputs = {} as Record<CurveFieldKey, HTMLInputElement>;
  const inputCleanups: Array<() => void> = [];

  const readCurve = (): TwoPointEvCurve => {
    const sceneEv = settings.get(sceneEvId);
    const targetEv = settings.get(targetEvId);
    return {
      sceneEv: isRange(sceneEv) ? { min: sceneEv.min, max: sceneEv.max } : { ...defaultCurve.sceneEv },
      targetEv: isRange(targetEv) ? { min: targetEv.min, max: targetEv.max } : { ...defaultCurve.targetEv },
    };
  };

  const evaluateCurve = (sceneEv: number, curve: TwoPointEvCurve): number =>
    starExposureCurveEv100(sceneEv, { sceneEv: curve.sceneEv, starEv: curve.targetEv });

  const effectiveTargetRange = (curve: TwoPointEvCurve, physical: boolean): EvRange =>
    physical ? { min: curve.sceneEv.min, max: curve.sceneEv.max } : { min: curve.targetEv.min, max: curve.targetEv.max };

  const fieldValue = (key: CurveFieldKey, curve: TwoPointEvCurve, physical: boolean): number => {
    const targetEv = effectiveTargetRange(curve, physical);
    if (key === "dark-scene") return curve.sceneEv.min;
    if (key === "dark-target") return targetEv.min;
    if (key === "bright-scene") return curve.sceneEv.max;
    return targetEv.max;
  };

  const commitField = (field: CurveFieldKey, rawValue: number): void => {
    if (disposed) return;
    const physical = settings.get(exposureId) === "physical";
    const curve = readCurve();
    const baseTarget = effectiveTargetRange(curve, physical);
    const value = clamp(snap(rawValue), EV_MIN_BOUND, EV_MAX_BOUND);
    const sceneEv: EvRange = { min: curve.sceneEv.min, max: curve.sceneEv.max };
    const targetEv: EvRange = { min: baseTarget.min, max: baseTarget.max };
    if (field === "dark-scene") sceneEv.min = Math.min(value, sceneEv.max);
    else if (field === "bright-scene") sceneEv.max = Math.max(value, sceneEv.min);
    else if (field === "dark-target") targetEv.min = Math.min(value, targetEv.max);
    else targetEv.max = Math.max(value, targetEv.min);
    settings.setMany({
      [exposureId]: "optimized",
      [sceneEvId]: sceneEv,
      [targetEvId]: targetEv,
    });
  };

  for (const spec of fieldSpecs) {
    const input = document.createElement("input");
    input.type = "number";
    input.step = String(STEP);
    input.min = String(EV_MIN_BOUND);
    input.max = String(EV_MAX_BOUND);
    input.setAttribute(attrs.input, spec.attrValue);
    input.setAttribute("aria-label", spec.ariaLabel);
    input.style.cssText = "width:100%;min-width:0;box-sizing:border-box;font:inherit;font-size:11px;padding:2px 5px;border-radius:5px;border:1px solid var(--border-color, rgba(128,128,128,0.45));background:transparent;color:inherit;font-variant-numeric:tabular-nums";

    const onInputOrChange = (): void => {
      if (disposed) return;
      const raw = input.value.trim();
      if (raw === "") return;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return;
      commitField(spec.key, parsed);
    };
    const onBlur = (): void => {
      if (disposed) return;
      const physical = settings.get(exposureId) === "physical";
      input.value = fmtEv(fieldValue(spec.key, readCurve(), physical));
    };
    const onInputKeyDown = (event: KeyboardEvent): void => {
      if (disposed || event.key !== "Escape") return;
      event.preventDefault();
      input.blur();
    };
    input.addEventListener("input", onInputOrChange);
    input.addEventListener("change", onInputOrChange);
    input.addEventListener("blur", onBlur);
    input.addEventListener("keydown", onInputKeyDown);
    inputCleanups.push(() => {
      input.removeEventListener("input", onInputOrChange);
      input.removeEventListener("change", onInputOrChange);
      input.removeEventListener("blur", onBlur);
      input.removeEventListener("keydown", onInputKeyDown);
    });
    inputs[spec.key] = input;
  }

  fields.append(
    makeCellLabel("Dark", "font-weight:600;opacity:0.8"),
    inputs["dark-scene"],
    inputs["dark-target"],
    makeCellLabel("Bright", "font-weight:600;opacity:0.8"),
    inputs["bright-scene"],
    inputs["bright-target"],
  );

  const readout = document.createElement("p");
  readout.className = "foss-earth-choices__note";
  readout.setAttribute(attrs.readout, "");
  readout.style.cssText = "margin:0;font-size:11px;line-height:1.35";

  element.append(header, svg, fields, readout);

  const domainOf = (curve: TwoPointEvCurve): EvRange => {
    const meter = settings.get("sky.exposure.meterRange");
    const meterMin = isRange(meter) ? meter.min : 1;
    const meterMax = isRange(meter) ? meter.max : 16;
    const rawMin = Math.min(0, meterMin, curve.sceneEv.min, curve.targetEv.min);
    const rawMax = Math.max(16, meterMax, curve.sceneEv.max, curve.targetEv.max);
    const min = Math.floor(rawMin);
    const max = Math.max(min + 2, Math.ceil(rawMax));
    return { min, max };
  };

  const toX = (ev: number, domain: EvRange): number =>
    PLOT.left + ((ev - domain.min) / (domain.max - domain.min)) * (PLOT.right - PLOT.left);
  // Inverted Y: lower EV (brighter output) is toward the top; higher EV (dimmer) is toward the bottom.
  const toY = (ev: number, domain: EvRange): number =>
    PLOT.top + ((ev - domain.min) / (domain.max - domain.min)) * (PLOT.bottom - PLOT.top);

  let activeDomain: EvRange = { min: 0, max: 16 };
  let dragging: DragSession | null = null;
  let hoverSceneEv: number | null = null;

  const commitPoint = (point: CurvePointKey, nextSceneEv: number, nextTargetEv: number): void => {
    if (disposed) return;
    const physical = settings.get(exposureId) === "physical";
    const curve = readCurve();
    const baseTarget = effectiveTargetRange(curve, physical);
    const x = clamp(snap(nextSceneEv), EV_MIN_BOUND, EV_MAX_BOUND);
    const y = clamp(snap(nextTargetEv), EV_MIN_BOUND, EV_MAX_BOUND);
    const sceneEv = point === "dark"
      ? { min: Math.min(x, curve.sceneEv.max), max: curve.sceneEv.max }
      : { min: curve.sceneEv.min, max: Math.max(x, curve.sceneEv.min) };
    const targetEv = point === "dark"
      ? { min: Math.min(y, baseTarget.max), max: baseTarget.max }
      : { min: baseTarget.min, max: Math.max(y, baseTarget.min) };
    settings.setMany({
      [exposureId]: "optimized",
      [sceneEvId]: sceneEv,
      [targetEvId]: targetEv,
    });
  };

  const clientToSvg = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const rect = svg.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * VIEW_WIDTH,
      y: ((clientY - rect.top) / rect.height) * VIEW_HEIGHT,
    };
  };

  const clientToEv = (clientX: number, clientY: number): { sceneEv: number; targetEv: number } | null => {
    const pt = clientToSvg(clientX, clientY);
    if (!pt) return null;
    const tx = clamp((pt.x - PLOT.left) / (PLOT.right - PLOT.left), 0, 1);
    const ty = clamp((pt.y - PLOT.top) / (PLOT.bottom - PLOT.top), 0, 1);
    const span = activeDomain.max - activeDomain.min;
    return {
      sceneEv: activeDomain.min + tx * span,
      targetEv: activeDomain.min + ty * span,
    };
  };

  const clientToHoverSceneEv = (clientX: number, clientY: number): number | null => {
    const pt = clientToSvg(clientX, clientY);
    if (!pt) return null;
    if (pt.x < PLOT.left || pt.x > PLOT.right || pt.y < PLOT.top || pt.y > PLOT.bottom) return null;
    const tx = (pt.x - PLOT.left) / (PLOT.right - PLOT.left);
    return activeDomain.min + tx * (activeDomain.max - activeDomain.min);
  };

  const matchesPointer = (event: PointerEvent, session: DragSession): boolean =>
    event.pointerId === undefined || session.pointerId === undefined || event.pointerId === session.pointerId;

  const renderProbeAndReadout = (): void => {
    if (disposed) return;
    const physical = settings.get(exposureId) === "physical";
    const fixed = settings.get("sky.exposure.mode") === "fixed";
    const curve = readCurve();
    const domain = activeDomain;

    probeLayer.replaceChildren();
    if (!dragging && hoverSceneEv !== null) {
      const sceneEv = clamp(hoverSceneEv, domain.min, domain.max);
      const targetEv = physical ? sceneEv : evaluateCurve(sceneEv, curve);
      const px = toX(sceneEv, domain);
      const py = toY(clamp(targetEv, domain.min, domain.max), domain);
      probeLayer.append(
        el("line", {
          x1: String(px), y1: String(PLOT.top), x2: String(px), y2: String(PLOT.bottom),
          stroke: "currentColor", "stroke-opacity": "0.3", "stroke-width": "1", "stroke-dasharray": "2 2",
        }),
        el("circle", {
          cx: String(px), cy: String(py), r: "4.5",
          fill: "none", stroke: physical ? "currentColor" : accentColor, "stroke-width": "2",
          [attrs.probe]: "",
        }),
      );
      const boost = sceneEv - targetEv;
      const stopsText = Math.abs(boost) < 0.05
        ? "1:1"
        : `${boost > 0 ? "+" : ""}${fmtEv(boost)} stops`;
      readout.textContent = `Scene EV ${fmtEv(sceneEv)} → ${labels.targetProbeName} EV ${fmtEv(targetEv)} (${stopsText})`;
      return;
    }

    if (fixed) {
      readout.textContent = labels.fixedReadout;
    } else if (physical) {
      readout.textContent = labels.physicalReadout;
    } else {
      const darkBoost = curve.sceneEv.min - curve.targetEv.min;
      const brightBoost = curve.sceneEv.max - curve.targetEv.max;
      readout.textContent = `Dark: EV ${fmtEv(curve.sceneEv.min)} → ${fmtEv(curve.targetEv.min)} (${boostText(darkBoost)}) · Bright: EV ${fmtEv(curve.sceneEv.max)} → ${fmtEv(curve.targetEv.max)} (${boostText(brightBoost)})`;
    }
  };

  interface HandleNodes {
    group: SVGGElement;
    hit: SVGCircleElement;
    dot: SVGCircleElement;
    onPointerDown: (event: PointerEvent) => void;
    onKeyDown: (event: KeyboardEvent) => void;
  }

  const handles = {} as Record<CurvePointKey, HandleNodes>;

  const cancelDrag = (): void => {
    if (!dragging || disposed) return;
    const { point, pointerId, snapshot } = dragging;
    dragging = null;
    handles[point].group.style.cursor = "grab";
    if (typeof svg.releasePointerCapture === "function" && pointerId !== undefined) {
      try { svg.releasePointerCapture(pointerId); } catch { /* not captured */ }
    }
    settings.setMany({
      [exposureId]: snapshot.exposure,
      [sceneEvId]: { min: snapshot.sceneEv.min, max: snapshot.sceneEv.max },
      [targetEvId]: { min: snapshot.targetEv.min, max: snapshot.targetEv.max },
    });
    draw();
  };

  // Persistent control point handles created once so keyboard focus survives redraws.
  for (const key of ["dark", "bright"] as const) {
    const group = el("g", {
      [attrs.point]: key,
      role: "slider",
      tabindex: "0",
      "aria-valuemin": String(EV_MIN_BOUND),
      "aria-valuemax": String(EV_MAX_BOUND),
      style: "cursor:grab",
    });
    // Generous hit circle for touch/mouse dragging.
    const hit = el("circle", { cx: "0", cy: "0", r: "14", fill: "transparent" });
    const dot = el("circle", { cx: "0", cy: "0", r: "6", "stroke-width": "2" });
    group.append(hit, dot);

    const onPointerDown = (event: PointerEvent): void => {
      if (disposed) return;
      event.preventDefault();
      const curve = readCurve();
      const exposure = settings.get(exposureId) === "physical" ? "physical" : "optimized";
      dragging = {
        point: key,
        pointerId: event.pointerId,
        snapshot: {
          exposure,
          sceneEv: { min: curve.sceneEv.min, max: curve.sceneEv.max },
          targetEv: { min: curve.targetEv.min, max: curve.targetEv.max },
        },
        frozenDomain: { min: activeDomain.min, max: activeDomain.max },
      };
      hoverSceneEv = null;
      group.style.cursor = "grabbing";
      if (typeof svg.setPointerCapture === "function" && event.pointerId !== undefined) {
        try { svg.setPointerCapture(event.pointerId); } catch { /* synthetic event */ }
      }
      renderProbeAndReadout();
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (disposed) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (dragging) cancelDrag();
        else group.blur();
        return;
      }
      const delta = event.shiftKey ? STEP : 0.5;
      let dx = 0, dy = 0;
      if (event.key === "ArrowLeft") dx = -delta;
      else if (event.key === "ArrowRight") dx = delta;
      else if (event.key === "ArrowUp") dy = -delta; // Up = lower target EV = brighter output
      else if (event.key === "ArrowDown") dy = delta;
      else return;
      event.preventDefault();
      const physical = settings.get(exposureId) === "physical";
      const curve = readCurve();
      const curScene = key === "dark" ? curve.sceneEv.min : curve.sceneEv.max;
      const curTarget = physical
        ? curScene
        : (key === "dark" ? curve.targetEv.min : curve.targetEv.max);
      commitPoint(key, curScene + dx, curTarget + dy);
    };

    group.addEventListener("pointerdown", onPointerDown);
    group.addEventListener("keydown", onKeyDown);
    handlesLayer.append(group);
    handles[key] = { group, hit, dot, onPointerDown, onKeyDown };
  }

  const onReset = (): void => {
    if (disposed) return;
    dragging = null;
    settings.setMany({
      [exposureId]: "optimized",
      [sceneEvId]: { ...defaultCurve.sceneEv },
      [targetEvId]: { ...defaultCurve.targetEv },
    });
  };
  resetButton.addEventListener("click", onReset);

  const onPointerMove = (event: PointerEvent): void => {
    if (disposed) return;
    if (dragging) {
      if (!matchesPointer(event, dragging)) return;
      const ev = clientToEv(event.clientX, event.clientY);
      if (!ev) return;
      commitPoint(dragging.point, ev.sceneEv, ev.targetEv);
      return;
    }
    const nextHover = clientToHoverSceneEv(event.clientX, event.clientY);
    if (nextHover === hoverSceneEv) return;
    hoverSceneEv = nextHover;
    renderProbeAndReadout();
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!dragging || !matchesPointer(event, dragging)) return;
    const { point, pointerId } = dragging;
    dragging = null;
    handles[point].group.style.cursor = "grab";
    if (typeof svg.releasePointerCapture === "function" && pointerId !== undefined) {
      try { svg.releasePointerCapture(pointerId); } catch { /* not captured */ }
    }
    draw();
  };

  const onPointerCancel = (event: PointerEvent): void => {
    if (!dragging || !matchesPointer(event, dragging)) return;
    cancelDrag();
  };

  const onPointerLeave = (): void => {
    if (hoverSceneEv === null) return;
    hoverSceneEv = null;
    renderProbeAndReadout();
  };

  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (disposed || !dragging || event.key !== "Escape") return;
    event.preventDefault();
    cancelDrag();
  };

  svg.addEventListener("pointermove", onPointerMove);
  svg.addEventListener("pointerup", onPointerUp);
  svg.addEventListener("pointercancel", onPointerCancel);
  svg.addEventListener("pointerleave", onPointerLeave);
  document.addEventListener("keydown", onDocumentKeyDown);

  const draw = (): void => {
    if (disposed) return;
    const featureOff = settings.get(modeId) === "off";
    element.hidden = featureOff;
    if (featureOff) {
      hoverSceneEv = null;
      probeLayer.replaceChildren();
      return;
    }

    const physical = settings.get(exposureId) === "physical";
    const fixed = settings.get("sky.exposure.mode") === "fixed";
    const curve = readCurve();
    const domain = dragging ? dragging.frozenDomain : domainOf(curve);
    activeDomain = domain;

    const isDefault = !physical
      && Math.abs(curve.sceneEv.min - defaultCurve.sceneEv.min) < 1e-6
      && Math.abs(curve.sceneEv.max - defaultCurve.sceneEv.max) < 1e-6
      && Math.abs(curve.targetEv.min - defaultCurve.targetEv.min) < 1e-6
      && Math.abs(curve.targetEv.max - defaultCurve.targetEv.max) < 1e-6;
    resetButton.disabled = isDefault;
    resetButton.style.opacity = isDefault ? "0.4" : "0.85";
    svg.style.opacity = fixed ? "0.55" : "1";
    fields.style.opacity = fixed ? "0.55" : "1";

    plotLayer.replaceChildren();

    // Subtle background & grid.
    plotLayer.append(el("rect", {
      x: String(PLOT.left), y: String(PLOT.top),
      width: String(PLOT.right - PLOT.left), height: String(PLOT.bottom - PLOT.top),
      fill: "currentColor", "fill-opacity": "0.04", rx: "4",
    }));
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const ev = domain.min + (i / ticks) * (domain.max - domain.min);
      const px = toX(ev, domain);
      const py = toY(ev, domain);
      if (i > 0 && i < ticks) {
        plotLayer.append(el("line", {
          x1: String(px), y1: String(PLOT.top), x2: String(px), y2: String(PLOT.bottom),
          stroke: "currentColor", "stroke-opacity": "0.14", "stroke-width": "1",
        }));
        plotLayer.append(el("line", {
          x1: String(PLOT.left), y1: String(py), x2: String(PLOT.right), y2: String(py),
          stroke: "currentColor", "stroke-opacity": "0.14", "stroke-width": "1",
        }));
      }
      const xLabel = el("text", {
        x: String(px), y: String(PLOT.bottom + 13),
        "text-anchor": "middle", "font-size": "9", fill: "currentColor", opacity: "0.75",
      });
      xLabel.textContent = String(Math.round(ev));
      plotLayer.append(xLabel);
      const yLabel = el("text", {
        x: String(PLOT.left - 6), y: String(py + 3),
        "text-anchor": "end", "font-size": "9", fill: "currentColor", opacity: "0.75",
      });
      yLabel.textContent = String(Math.round(ev));
      plotLayer.append(yLabel);
    }

    // Plot frame axes.
    plotLayer.append(el("path", {
      d: `M${PLOT.left} ${PLOT.top} V${PLOT.bottom} H${PLOT.right}`,
      fill: "none", stroke: "currentColor", "stroke-opacity": "0.45", "stroke-width": "1",
    }));

    // Axis captions.
    const xAxisTitle = el("text", {
      x: String((PLOT.left + PLOT.right) / 2), y: String(VIEW_HEIGHT - 8),
      "text-anchor": "middle", "font-size": "10", fill: "currentColor", opacity: "0.85",
    });
    xAxisTitle.textContent = "Scene exposure (EV) · Night → Day";
    plotLayer.append(xAxisTitle);

    const yAxisTitle = el("text", {
      x: "12", y: String((PLOT.top + PLOT.bottom) / 2),
      "text-anchor": "middle", "font-size": "10", fill: "currentColor", opacity: "0.85",
      transform: `rotate(-90 12 ${(PLOT.top + PLOT.bottom) / 2})`,
    });
    yAxisTitle.textContent = labels.targetAxisTitle;
    plotLayer.append(yAxisTitle);

    // Physically faithful 1:1 reference line (targetEv = sceneEv).
    const physLine = el("line", {
      x1: String(toX(domain.min, domain)), y1: String(toY(domain.min, domain)),
      x2: String(toX(domain.max, domain)), y2: String(toY(domain.max, domain)),
      stroke: "currentColor", "stroke-opacity": physical ? "0.9" : "0.55",
      "stroke-width": physical ? "2.2" : "1.4", "stroke-dasharray": physical ? "" : "4 3",
      [attrs.physical]: "",
    });
    plotLayer.append(physLine);

    // Place the 1:1 label parallel and cleanly below the diagonal so it never
    // collides with the dashed line near the bottom-right corner.
    const diagDx = PLOT.right - PLOT.left;
    const diagDy = PLOT.bottom - PLOT.top;
    const diagLen = Math.hypot(diagDx, diagDy);
    const diagAngle = (Math.atan2(diagDy, diagDx) * 180) / Math.PI;
    const labelOffset = 12;
    const physLabelX = (PLOT.left + PLOT.right) / 2 - (diagDy / diagLen) * labelOffset;
    const physLabelY = (PLOT.top + PLOT.bottom) / 2 + (diagDx / diagLen) * labelOffset;
    const physLabel = el("text", {
      x: physLabelX.toFixed(1),
      y: physLabelY.toFixed(1),
      "text-anchor": "middle",
      "font-size": "9",
      fill: "currentColor",
      opacity: "0.75",
      transform: `rotate(${diagAngle.toFixed(1)} ${physLabelX.toFixed(1)} ${physLabelY.toFixed(1)})`,
    });
    physLabel.textContent = "Physically faithful (1:1)";
    plotLayer.append(physLabel);

    // Sample the curve across the visible domain.
    const sampleEv = (sceneEv: number): number =>
      physical ? sceneEv : clamp(evaluateCurve(sceneEv, curve), domain.min, domain.max);
    const xs = [domain.min, curve.sceneEv.min, curve.sceneEv.max, domain.max]
      .filter((v, i, arr) => v >= domain.min && v <= domain.max && arr.indexOf(v) === i)
      .sort((a, b) => a - b);

    if (!physical) {
      // Shaded boost area between active curve and 1:1 physical diagonal.
      const upper = xs.map(x => `${toX(x, domain).toFixed(1)},${toY(sampleEv(x), domain).toFixed(1)}`).join(" ");
      const lower = [...xs].reverse().map(x => `${toX(x, domain).toFixed(1)},${toY(x, domain).toFixed(1)}`).join(" ");
      plotLayer.append(el("polygon", {
        points: `${upper} ${lower}`,
        fill: accentColor, "fill-opacity": "0.14",
      }));

      // Active boost curve line.
      const d = xs.map((x, idx) => `${idx === 0 ? "M" : "L"}${toX(x, domain).toFixed(1)} ${toY(sampleEv(x), domain).toFixed(1)}`).join(" ");
      plotLayer.append(el("path", {
        d, fill: "none", stroke: accentColor, "stroke-width": "2.6", "stroke-linecap": "round", "stroke-linejoin": "round",
        [attrs.active]: "",
      }));
    }

    // Optional live exposure operating point.
    const live = config.getExposure?.();
    if (live && Number.isFinite(live.ev100) && Number.isFinite(live.targetEv100)) {
      const lx = toX(clamp(live.ev100, domain.min, domain.max), domain);
      const ly = toY(clamp(live.targetEv100, domain.min, domain.max), domain);
      plotLayer.append(el("circle", {
        cx: String(lx), cy: String(ly), r: "3.5",
        fill: liveDotColor, stroke: "currentColor", "stroke-width": "1",
        [attrs.live]: "",
      }));
    }

    // Update persistent control point handles in-place so focus is preserved.
    const points: Array<{ key: CurvePointKey; label: string; sceneEv: number; targetEv: number }> = [
      { key: "dark", label: "Dark point", sceneEv: curve.sceneEv.min, targetEv: physical ? curve.sceneEv.min : curve.targetEv.min },
      { key: "bright", label: "Bright point", sceneEv: curve.sceneEv.max, targetEv: physical ? curve.sceneEv.max : curve.targetEv.max },
    ];
    for (const pt of points) {
      const cx = String(toX(clamp(pt.sceneEv, domain.min, domain.max), domain));
      const cy = String(toY(clamp(pt.targetEv, domain.min, domain.max), domain));
      const handle = handles[pt.key];
      handle.group.setAttribute("aria-label", `${pt.label}: scene EV ${fmtEv(pt.sceneEv)}, ${labels.targetAriaName} EV ${fmtEv(pt.targetEv)}`);
      handle.group.setAttribute("aria-valuenow", String(pt.targetEv));
      handle.group.style.cursor = dragging?.point === pt.key ? "grabbing" : "grab";
      handle.hit.setAttribute("cx", cx);
      handle.hit.setAttribute("cy", cy);
      handle.dot.setAttribute("cx", cx);
      handle.dot.setAttribute("cy", cy);
      handle.dot.setAttribute("fill", physical ? "transparent" : accentColor);
      handle.dot.setAttribute("stroke", physical ? "currentColor" : "#ffffff");
    }

    // Sync numeric inputs without disturbing the currently focused field.
    for (const spec of fieldSpecs) {
      const input = inputs[spec.key];
      if (document.activeElement !== input) {
        const formatted = fmtEv(fieldValue(spec.key, curve, physical));
        if (input.value !== formatted) input.value = formatted;
      }
    }

    renderProbeAndReadout();
  };

  draw();
  const unsubscribe = settings.subscribe(changed => {
    if (watchedIds.some(id => changed.has(id))) draw();
  });

  return {
    element,
    refresh: draw,
    destroy(): void {
      if (disposed) return;
      disposed = true;
      dragging = null;
      hoverSceneEv = null;
      unsubscribe();
      resetButton.removeEventListener("click", onReset);
      svg.removeEventListener("pointermove", onPointerMove);
      svg.removeEventListener("pointerup", onPointerUp);
      svg.removeEventListener("pointercancel", onPointerCancel);
      svg.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("keydown", onDocumentKeyDown);
      for (const key of ["dark", "bright"] as const) {
        handles[key].group.removeEventListener("pointerdown", handles[key].onPointerDown);
        handles[key].group.removeEventListener("keydown", handles[key].onKeyDown);
      }
      for (const cleanup of inputCleanups) cleanup();
      element.remove();
    },
  };
}
