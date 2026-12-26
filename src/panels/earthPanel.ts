import type { SkyPanelUiPorts, SkyPanelRefreshPort, SkyPanelStorageOptions } from "./ports.js";
import { createNightLightsExposureCurve } from "./nightLightsExposureCurve.js";
import { EARTH_TAB } from "../settings.js";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";

export interface EarthPanelOptions extends SkyPanelStorageOptions {
  document: Document;
  ui: SkyPanelUiPorts;
  refresh: SkyPanelRefreshPort;
  /** The host owns one registry. */
  settings: SettingsRegistry;
  /** Optional live exposure reading for the street-light boost curve widget. */
  getExposure?: () => { ev100: number; nightLightsEv100: number } | null;
}

export interface EarthPanelHandle {
  element: HTMLElement;
  destroy(): void;
}

/**
 * The contents of the Earth tab: street lighting (night lights mode, exposure
 * curve, colour temperature, floor and photocell switch), followed by any
 * sections a host homes in the Earth tab.
 */
export function createEarthPanel(options: EarthPanelOptions): EarthPanelHandle {
  const { document, settings } = options;
  let disposed = false;
  const { createParameterSection, createSectionsElement, appendHostSections } = options.ui;

  const nightLightsCurve = createNightLightsExposureCurve({
    document,
    settings,
    getExposure: options.getExposure,
  });

  const own = ["nightLights"].map(section => ({
    section,
    handle: createParameterSection(settings, {
      document,
      tab: EARTH_TAB,
      section,
      refresh: options.refresh,
      panelStorage: options.panelStorage,
      main: section === "nightLights" ? nightLightsCurve.element : undefined,
    }),
  }));

  const sections = createSectionsElement(own.map(({ section, handle }) => ({
    id: `${EARTH_TAB}.${section}`,
    title: settings.getSectionTitle(EARTH_TAB, section),
    element: handle.element,
    defaultOpen: true,
  })), { document, storage: options.panelStorage });

  const hostSections = appendHostSections(
    settings,
    EARTH_TAB,
    sections,
    own.map(({ section }) => section),
    { document, refresh: options.refresh, panelStorage: options.panelStorage },
  );

  const element = document.createElement("div");
  element.className = "foss-earth-earth-tab";
  element.append(sections.element);

  const stopRefresh = options.refresh.subscribe(() => {
    if (!disposed && element.isConnected && !document.hidden && options.getExposure) {
      nightLightsCurve.refresh();
    }
  });

  return {
    element,
    destroy(): void {
      if (disposed) return;
      disposed = true;
      stopRefresh();
      nightLightsCurve.destroy();
      for (const { handle } of own) handle.destroy();
      hostSections.destroy();
      sections.destroy();
      element.remove();
    },
  };
}
