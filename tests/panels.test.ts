// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { createHelpTooltip, createIconButton, createChoiceGroup, checkChoice } from "@g-ai/tabs-ui/browser";
import { SKY_PARAMETERS, SKY_SECTION_TITLES } from "../src/settings.js";
import { fixedTimeValues, instantInUse } from "../src/time.js";
import { DAY_MS, HOUR_MS, solarClockMs, solarDayStartMs } from "../src/solarDay.js";
import { createDateTimePanel } from "../src/panels/dateTimePanel.js";
import { createEarthPanel } from "../src/panels/earthPanel.js";
import { createSkyPanel, describeSun, sunSummary } from "../src/panels/skyPanel.js";
import type { DialFrame, DialOptions, SkyDateTimeUiPorts, SkyPanelRefreshPort } from "../src/panels/ports.js";
afterEach(() => document.body.replaceChildren());
function pointerEvent(
  type: string,
  init: { clientX?: number; clientY?: number; pointerId?: number; bubbles?: boolean } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: init.bubbles ?? true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  if (init.pointerId !== undefined) Object.defineProperty(event, "pointerId", { value: init.pointerId });
  return event;
}
function harness(page: Document = globalThis.document) {
  const document = page;
  const settings = createSettingsRegistry({ storage: null }); settings.register(SKY_PARAMETERS); for (const [tab, section, title] of SKY_SECTION_TITLES) settings.setSectionTitle(tab, section, title);
  // The panels follow the host's clock below; the default is a set time.
  settings.set("sky.time.mode", "now");
  const dials: { options: DialOptions; frame: DialFrame | null; destroy: ReturnType<typeof vi.fn> }[] = [];
  const sectionDestroy = vi.fn(); const hostDestroy = vi.fn(); const sectionOptions: unknown[] = [];
  const ui: SkyDateTimeUiPorts = {
    createParameterSection(_settings, options) { expect(_settings).toBe(settings); sectionOptions.push(options); const element = document.createElement("div"); if (options.main) element.append(options.main); return { element, destroy: sectionDestroy }; },
    createSectionsElement(entries) { const element = document.createElement("div"); const ids = new Set<string>(); const append = (entry: typeof entries[number]) => { ids.add(entry.id); element.append(entry.element); }; for (const entry of entries) append(entry); return { element, append, has: id => ids.has(id), destroy: () => element.remove() }; },
    appendHostSections: () => ({ destroy: hostDestroy }),
    // UI's own: both build in the document they are given.
    createHelpTooltip, createIconButton, createChoiceGroup, checkChoice,
    wrapTurn: turn => turn - Math.floor(turn),
    createDial(options) { const element = document.createElement("div"); element.className = "host-dial"; element.append(options.centre); const record = { options, frame: null as DialFrame | null, destroy: vi.fn() }; dials.push(record); return { element, render: frame => { record.frame = frame; }, isDragging: () => false, destroy: record.destroy }; },
  };
  let refresh = () => {}; const stopRefresh = vi.fn(); const source: SkyPanelRefreshPort = { subscribe: listener => { refresh = listener; return stopRefresh; } };
  const now = { utcMs: Date.UTC(2026, 9, 7, 20) }; const place = { value: { latDeg: 44.977753, lonDeg: -93.265011 } };
  return { settings, ui, dials, sectionDestroy, hostDestroy, sectionOptions, source, refresh: () => refresh(), stopRefresh, now, place };
}
describe("Sky/Time injected panel lifecycle", () => {
  it("keeps pure fixed-time records compatible and falls back explicitly for invalid dates", () => {
    const h = harness(); const instant = Date.UTC(2026, 9, 7, 23, 59, 59, 700); const fixed = fixedTimeValues(instant); expect(fixed).toEqual({ "sky.time.mode": "fixed", "sky.time.date": "2026-10-08", "sky.time.utcHours": 0 }); h.settings.setMany(fixed); expect(instantInUse(h.settings, () => h.now.utcMs)).toEqual({ utcMs: Date.UTC(2026, 9, 8), following: false }); h.settings.set("sky.time.date", "invalid"); expect(instantInUse(h.settings, () => h.now.utcMs).utcMs).toBe(h.now.utcMs);
  });
  it("renders time through host dials, sets the existing home and advances from host clock refreshes", () => {
    const h = harness(); const interval = vi.spyOn(window, "setInterval"); const panel = createDateTimePanel({ document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null, placeZone: () => ({ name: "UTC", id: "UTC", offsetMinutes: 0 }) }); document.body.append(panel.element);
    expect(h.dials).toHaveLength(2); expect(h.sectionOptions[0]).toMatchObject({ tab: "time", section: "instant", panelStorage: null }); expect(interval).not.toHaveBeenCalled(); interval.mockRestore();
    h.settings.set("sky.clock.display", "solar");
    const initialText = h.dials[0].frame!.valueText; h.now.utcMs += HOUR_MS; h.refresh(); expect(h.dials[0].frame!.valueText).not.toBe(initialText);
    // Midnight is the bottom of the original noon-at-top dial.
    h.dials[0].options.onPress(0.5); expect(h.settings.get("sky.time.mode")).toBe("fixed"); const fixed = instantInUse(h.settings, () => h.now.utcMs).utcMs; const solar = solarClockMs(fixed, h.place.value.lonDeg); const sinceMidnight = solar - solarDayStartMs(solar);
    // The saved whole-second UTC value may land just before midnight.
    expect(Math.min(sinceMidnight, DAY_MS - sinceMidnight)).toBeLessThan(60_000);
    const before = fixed; h.dials[0].options.onKey("pageNext"); expect(instantInUse(h.settings, () => h.now.utcMs).utcMs).toBeGreaterThan(before + HOUR_MS - 2000);
    panel.destroy();panel.destroy(); expect(h.stopRefresh).toHaveBeenCalledOnce(); for (const dial of h.dials) expect(dial.destroy).toHaveBeenCalledOnce(); expect(h.hostDestroy).toHaveBeenCalledOnce(); expect(h.sectionDestroy).toHaveBeenCalledOnce(); expect(panel.element.isConnected).toBe(false);
    const stopped = h.settings.get("sky.time.utcHours");h.dials[0].options.onPress(0);expect(h.settings.get("sky.time.utcHours")).toBe(stopped);
  });
  it("keeps the instant and sunrise lines short, with solar time and the zones behind ? after the dials", () => {
    const h = harness(); const panel = createDateTimePanel({ document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null, placeZone: () => ({ name: "Central Daylight Time", id: "America/Chicago", offsetMinutes: -300 }) }); document.body.append(panel.element);
    const help = panel.element.querySelector(".foss-earth-date-time__dials")!.lastElementChild!; expect(help.querySelector("button")!.getAttribute("aria-label")).toBe("Explain solar time and time zones");
    expect(help.textContent).toContain("Solar time is what a sundial reads at the place shown"); expect(help.textContent).toContain("Civil time: America/Chicago, UTC−5 at the place shown");
    const lines = Array.from(panel.element.querySelectorAll(".foss-earth-date-time > .foss-earth-choices__note"), line => line.textContent);
    expect(lines).toHaveLength(2); expect(lines[0]).toMatch(/^Now: 2026-10-07 20:00 UTC · .+ at the place shown$/); expect(lines[1]).toMatch(/^Sunrise \d\d:\d\d · sunset \d\d:\d\d civil · \d+ h \d\d min daylight$/);
    panel.destroy();
  });
  it("defaults to the aircraft's civil zone, switches without changing the instant, and follows location", () => {
    const h = harness(); h.settings.setMany(fixedTimeValues(Date.parse("2026-10-25T23:10:58Z")));
    const panel = createDateTimePanel({document, settings:h.settings, getPlace:()=>h.place.value, now:()=>h.now.utcMs, ui:h.ui, refresh:h.source});
    document.body.append(panel.element);
    const field = panel.element.querySelector<HTMLInputElement>('.foss-earth-dial__field--time')!;
    expect(field.value).toBe("18:10");
    expect(panel.element.textContent).toContain("America/Chicago");
    const before = instantInUse(h.settings,()=>h.now.utcMs).utcMs;
    panel.element.querySelector<HTMLInputElement>('input[value="solar"]')!.click();
    expect(field.value).toBe("17:14");
    expect(instantInUse(h.settings,()=>h.now.utcMs).utcMs).toBe(before);
    panel.element.querySelector<HTMLInputElement>('input[value="civil"]')!.click();
    h.place.value = {latDeg:35.68,lonDeg:139.76}; h.refresh();
    expect(field.value).toBe("08:10");
    expect(panel.element.querySelector<HTMLInputElement>('.foss-earth-dial__field--date')!.value).toBe("2026-10-26");
    expect(panel.element.textContent).toContain("Asia/Tokyo");
    expect(instantInUse(h.settings,()=>h.now.utcMs).utcMs).toBe(before);
    field.value="09:30";field.dispatchEvent(new Event("change"));
    expect(instantInUse(h.settings,()=>h.now.utcMs).utcMs).toBe(Date.parse("2026-10-26T00:30:00Z"));
    panel.destroy();
  });
  it("links Sky to the host Time tab and updates the Sun line from host place/time refreshes", () => {
    const h = harness(); const open = vi.fn(); const panel = createSkyPanel({ document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null, openDateTime: open }); document.body.append(panel.element); const line = panel.element.querySelector("p")!; const initial = line.textContent;
    // "Now: Sun 12.3° up · bearing 213° [clock] [?]"
    expect(initial).toMatch(/^Now: Sun \d+\.\d° (up|down) · bearing \d+°$/); const row = line.parentElement!; expect(row.firstElementChild).toBe(line);
    const link = row.querySelector<HTMLButtonElement>('[aria-label="Open Date and time"]')!; expect(link.dataset.icon).toBe("clock"); expect(row.lastElementChild!.querySelector("button")!.getAttribute("aria-label")).toBe("Explain where the Sun is");
    expect(row.textContent).toContain(describeSun(h.settings, h.place.value, () => h.now.utcMs));
    link.click(); expect(open).toHaveBeenCalledOnce(); h.now.utcMs += 3 * HOUR_MS; h.refresh(); expect(line.textContent).not.toBe(initial); expect(h.sectionOptions).toHaveLength(4); expect(describeSun(h.settings, null, () => h.now.utcMs)).toBe("The place shown is not known yet."); expect(sunSummary(h.settings, null, () => h.now.utcMs)).toBe("Place not known yet"); panel.destroy(); expect(h.stopRefresh).toHaveBeenCalledOnce(); expect(h.sectionDestroy).toHaveBeenCalledTimes(4);
  });
  it("renders the interactive two-point star exposure curve with the physically faithful 1:1 reference line", () => {
    const h = harness();
    const panel = createSkyPanel({ document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null });
    document.body.append(panel.element);
    const curveEl = panel.element.querySelector<HTMLElement>("[data-star-exposure-curve]")!;
    expect(curveEl).not.toBeNull();
    expect(curveEl.hidden).toBe(false);
    expect(curveEl.querySelector("[data-star-curve-physical]")).not.toBeNull();
    expect(curveEl.querySelector("[data-star-curve-active]")).not.toBeNull();
    expect(curveEl.querySelectorAll("[data-star-curve-point]")).toHaveLength(2);
    expect(curveEl.querySelector("[data-star-curve-readout]")!.textContent).toContain("EV 4.0 → 0.0");
    expect(curveEl.querySelector("[data-star-curve-readout]")!.textContent).toContain("EV 16.0 → 4.0");

    // Keyboard adjustment on the bright point lowers star EV (brighter stars) and preserves handle focus.
    const brightHandle = curveEl.querySelector<SVGGElement>('[data-star-curve-point="bright"]')!;
    brightHandle.focus();
    brightHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 0, max: 3.5 });
    expect(document.activeElement).toBe(brightHandle);
    expect(curveEl.querySelector('[data-star-curve-point="bright"]')).toBe(brightHandle);
    brightHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true, bubbles: true }));
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 0, max: 3.4 });
    expect(document.activeElement).toBe(brightHandle);
    brightHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).not.toBe(brightHandle);

    // Switching to physically faithful locks active curve onto the 1:1 line; nudging a point switches back to optimized.
    h.settings.set("sky.stars.exposure", "physical");
    expect(curveEl.querySelector("[data-star-curve-active]")).toBeNull();
    expect(curveEl.querySelector("[data-star-curve-readout]")!.textContent).toContain("Physically faithful (1:1)");
    curveEl.querySelector<SVGGElement>('[data-star-curve-point="bright"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(h.settings.get("sky.stars.exposure")).toBe("optimized");

    // Reset restores the default two-point curve.
    const reset = curveEl.querySelector<HTMLButtonElement>("[data-star-curve-reset]")!;
    expect(reset.disabled).toBe(false);
    reset.click();
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 4, max: 16 });
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 0, max: 4 });

    // Hides when stars are turned off.
    h.settings.set("sky.stars.mode", "off");
    expect(curveEl.hidden).toBe(true);
    panel.destroy();
  });
  it("syncs numeric curve EV fields with settings and updates curve values without losing focus", () => {
    const h = harness();
    const panel = createSkyPanel({ document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null });
    document.body.append(panel.element);
    const curveEl = panel.element.querySelector<HTMLElement>("[data-star-exposure-curve]")!;
    const darkScene = curveEl.querySelector<HTMLInputElement>('[data-star-curve-input="dark-scene"]')!;
    const darkStar = curveEl.querySelector<HTMLInputElement>('[data-star-curve-input="dark-star"]')!;
    const brightScene = curveEl.querySelector<HTMLInputElement>('[data-star-curve-input="bright-scene"]')!;
    const brightStar = curveEl.querySelector<HTMLInputElement>('[data-star-curve-input="bright-star"]')!;

    expect([darkScene.value, darkStar.value, brightScene.value, brightStar.value]).toEqual(["4.0", "0.0", "16.0", "4.0"]);

    // External settings updates sync all unfocused inputs.
    h.settings.setMany({
      "sky.stars.curveSceneEv": { min: 2, max: 14 },
      "sky.stars.curveStarEv": { min: 1.5, max: 5 },
    });
    expect([darkScene.value, darkStar.value, brightScene.value, brightStar.value]).toEqual(["2.0", "1.5", "14.0", "5.0"]);

    // Editing a focused input snaps/clamps cleanly without recreating the element or dropping focus.
    darkStar.focus();
    darkStar.value = "2.34";
    darkStar.dispatchEvent(new Event("input", { bubbles: true }));
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 2.3, max: 5 });
    expect(document.activeElement).toBe(darkStar);
    expect(curveEl.querySelector('[data-star-curve-input="dark-star"]')).toBe(darkStar);
    expect(darkStar.value).toBe("2.34");
    darkStar.blur();
    expect(darkStar.value).toBe("2.3");

    // Monotonicity (min <= max) and clamping to [-12, 20].
    darkScene.focus();
    darkScene.value = "18";
    darkScene.dispatchEvent(new Event("change", { bubbles: true }));
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 14, max: 14 });
    expect(document.activeElement).toBe(darkScene);
    darkScene.blur();
    expect(darkScene.value).toBe("14.0");

    brightScene.focus();
    brightScene.value = "25";
    brightScene.dispatchEvent(new Event("input", { bubbles: true }));
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 14, max: 20 });
    brightScene.blur();
    expect(brightScene.value).toBe("20.0");

    // Editing any numeric field while in physical mode switches to optimized.
    h.settings.set("sky.stars.exposure", "physical");
    expect(brightStar.value).toBe("20.0");
    brightStar.focus();
    brightStar.value = "6.0";
    brightStar.dispatchEvent(new Event("input", { bubbles: true }));
    expect(h.settings.get("sky.stars.exposure")).toBe("optimized");
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 14, max: 14 });
    expect(document.activeElement).toBe(brightStar);
    panel.destroy();
  });
  it("rolls back live curve drag edits and exposure mode on Escape or pointercancel", () => {
    const h = harness();
    h.settings.set("sky.exposure.meterRange", { min: 1, max: 16 });
    const panel = createSkyPanel({ document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null });
    document.body.append(panel.element);
    const curveEl = panel.element.querySelector<HTMLElement>("[data-star-exposure-curve]")!;
    const svg = curveEl.querySelector<SVGSVGElement>("svg")!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, width: 320, height: 186, right: 320, bottom: 186, x: 0, y: 0, toJSON: () => ({}),
    });

    // Start in physical mode and drag the bright handle live, then cancel with Escape.
    h.settings.set("sky.stars.exposure", "physical");
    const brightHandle = curveEl.querySelector<SVGGElement>('[data-star-curve-point="bright"]')!;
    brightHandle.dispatchEvent(pointerEvent("pointerdown", { clientX: 304, clientY: 146, pointerId: 1 }));
    svg.dispatchEvent(pointerEvent("pointermove", { clientX: 238.5, clientY: 82, pointerId: 1 }));
    expect(h.settings.get("sky.stars.exposure")).toBe("optimized");
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 4, max: 12 });
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 4, max: 8 });

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(h.settings.get("sky.stars.exposure")).toBe("physical");
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 4, max: 16 });
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 0, max: 4 });

    // Moving the pointer after cancel does not resume dragging.
    svg.dispatchEvent(pointerEvent("pointermove", { clientX: 173, clientY: 82, pointerId: 1 }));
    expect(h.settings.get("sky.stars.exposure")).toBe("physical");

    // Drag the dark handle from optimized mode and cancel via pointercancel.
    h.settings.setMany({
      "sky.stars.exposure": "optimized",
      "sky.stars.curveSceneEv": { min: 2, max: 14 },
      "sky.stars.curveStarEv": { min: 1.5, max: 5 },
    });
    const darkHandle = curveEl.querySelector<SVGGElement>('[data-star-curve-point="dark"]')!;
    darkHandle.dispatchEvent(pointerEvent("pointerdown", { clientX: 74.75, clientY: 30, pointerId: 2 }));
    svg.dispatchEvent(pointerEvent("pointermove", { clientX: 107.5, clientY: 50, pointerId: 2 }));
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 4, max: 14 });
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 4, max: 5 });

    svg.dispatchEvent(pointerEvent("pointercancel", { pointerId: 2 }));
    expect(h.settings.get("sky.stars.exposure")).toBe("optimized");
    expect(h.settings.get("sky.stars.curveSceneEv")).toEqual({ min: 2, max: 14 });
    expect(h.settings.get("sky.stars.curveStarEv")).toEqual({ min: 1.5, max: 5 });
    panel.destroy();
  });
  it("shows a hover probe and hypothetical readout on pointermove without moving the live dot, and clears on pointerleave", () => {
    const h = harness();
    h.settings.set("sky.exposure.meterRange", { min: 1, max: 16 });
    const panel = createSkyPanel({
      document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs,
      ui: h.ui, refresh: h.source, panelStorage: null,
      getExposure: () => ({ ev100: 10, starEv100: 2.8 }),
    });
    document.body.append(panel.element);
    const curveEl = panel.element.querySelector<HTMLElement>("[data-star-exposure-curve]")!;
    const svg = curveEl.querySelector<SVGSVGElement>("svg")!;
    const readout = curveEl.querySelector<HTMLElement>("[data-star-curve-readout]")!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, width: 320, height: 186, right: 320, bottom: 186, x: 0, y: 0, toJSON: () => ({}),
    });

    const liveDotBefore = curveEl.querySelector<SVGCircleElement>("[data-star-curve-live]")!;
    const liveCx = liveDotBefore.getAttribute("cx");
    const liveCy = liveDotBefore.getAttribute("cy");
    expect(curveEl.querySelector("[data-star-curve-probe]")).toBeNull();

    // Hover at the horizontal midpoint of the plot (scene EV 8.0 → star EV 1.3, +6.7 stops).
    svg.dispatchEvent(pointerEvent("pointermove", { clientX: 173, clientY: 82 }));
    const probe = curveEl.querySelector<SVGCircleElement>("[data-star-curve-probe]");
    expect(probe).not.toBeNull();
    expect(readout.textContent).toContain("Scene EV 8.0 → Star EV 1.3 (+6.7 stops)");

    // Live operating-point dot stays untouched.
    const liveDotAfter = curveEl.querySelector<SVGCircleElement>("[data-star-curve-live]")!;
    expect(liveDotAfter.getAttribute("cx")).toBe(liveCx);
    expect(liveDotAfter.getAttribute("cy")).toBe(liveCy);

    // Leaving the SVG clears the probe and restores the default summary readout.
    svg.dispatchEvent(pointerEvent("pointerleave"));
    expect(curveEl.querySelector("[data-star-curve-probe]")).toBeNull();
    expect(readout.textContent).toContain("Dark: EV 4.0 → 0.0");
    expect(readout.textContent).toContain("Bright: EV 16.0 → 4.0");
    panel.destroy();
  });
  it("mounts the interactive street light boost curve in the Earth tab's Street lights section (not the Sky tab)", () => {
    const h = harness();
    const skyPanel = createSkyPanel({
      document, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs,
      ui: h.ui, refresh: h.source, panelStorage: null,
      getExposure: () => ({ ev100: 12, starEv100: 2.7 }),
    });
    expect(skyPanel.element.querySelector("[data-night-lights-exposure-curve]")).toBeNull();
    skyPanel.destroy();

    const panel = createEarthPanel({
      document, settings: h.settings,
      ui: h.ui, refresh: h.source, panelStorage: null,
      getExposure: () => ({ ev100: 12, nightLightsEv100: 1.8 }),
    });
    document.body.append(panel.element);
    expect(panel.element.classList.contains("foss-earth-earth-tab")).toBe(true);
    expect(h.settings.getSectionTitle("earth", "nightLights")).toBe("Street lights");
    const curveEl = panel.element.querySelector<HTMLElement>("[data-night-lights-exposure-curve]")!;
    expect(curveEl).not.toBeNull();
    expect(curveEl.hidden).toBe(false);
    expect(curveEl.querySelector("[data-night-lights-curve-live]")).not.toBeNull();

    const darkScene = curveEl.querySelector<HTMLInputElement>('[data-night-lights-curve-input="dark-scene"]')!;
    const darkLight = curveEl.querySelector<HTMLInputElement>('[data-night-lights-curve-input="dark-light"]')!;
    const brightScene = curveEl.querySelector<HTMLInputElement>('[data-night-lights-curve-input="bright-scene"]')!;
    const brightLight = curveEl.querySelector<HTMLInputElement>('[data-night-lights-curve-input="bright-light"]')!;
    expect([darkScene.value, darkLight.value, brightScene.value, brightLight.value]).toEqual(["1.0", "-2.0", "16.0", "0.0"]);

    // Switching to physical mode shows 1:1 in numeric inputs; editing switches back to optimized.
    h.settings.set("sky.nightLights.exposure", "physical");
    expect(brightLight.value).toBe("16.0");
    brightLight.value = "3.2";
    brightLight.dispatchEvent(new Event("input", { bubbles: true }));
    expect(h.settings.get("sky.nightLights.exposure")).toBe("optimized");
    expect(h.settings.get("sky.nightLights.curveLightEv")).toEqual({ min: 1, max: 3.2 });

    // Reset restores the default curve.
    curveEl.querySelector<HTMLButtonElement>("[data-night-lights-curve-reset]")!.click();
    expect(h.settings.get("sky.nightLights.curveSceneEv")).toEqual({ min: 1, max: 16 });
    expect(h.settings.get("sky.nightLights.curveLightEv")).toEqual({ min: -2, max: 0 });

    // Turning night lights off hides the widget.
    h.settings.set("sky.nightLights.mode", "off");
    expect(curveEl.hidden).toBe(true);
    panel.destroy();
  });
  it("creates controls in the supplied document while the ambient DOM factory is unavailable", () => {
    const page = document.implementation.createHTMLDocument("supplied host"), h = harness(page);
    const ambient = vi.spyOn(document, "createElement").mockImplementation(() => { throw new Error("Ambient document used"); });
    const options = { document: page, settings: h.settings, getPlace: () => h.place.value, now: () => h.now.utcMs, ui: h.ui, refresh: h.source, panelStorage: null };
    try {
      const sky = createSkyPanel(options), earth = createEarthPanel(options), time = createDateTimePanel({ ...options, placeZone: () => ({ name: "UTC", id: "UTC", offsetMinutes: 0 }) });
      expect(sky.element.ownerDocument).toBe(page); expect(earth.element.ownerDocument).toBe(page); expect(time.element.ownerDocument).toBe(page);
      expect(time.element.querySelectorAll("input").length).toBe(4);
      expect(h.sectionOptions.every(value => (value as { refresh: unknown }).refresh === h.source)).toBe(true);
      expect(h.sectionOptions.every(value => (value as { document: Document }).document === page)).toBe(true);
      sky.destroy(); earth.destroy(); time.destroy();
    } finally { ambient.mockRestore(); }
  });
  it("ignores stale shared pulses after a disposed panel element is reattached", () => {
    const h = harness();const panel = createSkyPanel({ document,settings: h.settings,getPlace: () => h.place.value,now: () => h.now.utcMs,ui: h.ui,refresh: h.source,panelStorage: null });
    const before = panel.element.querySelector("p")!.textContent;panel.destroy();document.body.append(panel.element);h.now.utcMs += 3 * HOUR_MS;h.refresh();
    expect(panel.element.querySelector("p")!.textContent).toBe(before);panel.destroy();expect(h.stopRefresh).toHaveBeenCalledOnce();expect(h.hostDestroy).toHaveBeenCalledOnce();
  });
});
