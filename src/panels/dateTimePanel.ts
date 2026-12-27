import { createRingSurface, DAYLIGHT_GRADIENT, timeGradient, yearSurface } from "./solarRings.js";
import { createCommandedDial } from "./commandedDial.js";
import { placeClockZone } from "./placeClock.js";
import { parseUtcDate } from "../skyState.js";
import { TIME_TAB } from "../settings.js";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import {
  DAY_MS, HOUR_MS, seasonInstants, solarClockMs, solarDay, solarDayStartMs, utcForSolarClockMs,
  type Season, type SolarDay,
} from "../solarDay.js";
import type { SkyDateTimeUiPorts, SkyPanelRefreshPort, SkyPanelStorageOptions, DialArc, DialKey, DialMark, DialTick } from "./ports.js";
import { civilClockMs, utcForCivilClockMs, TIME_PARAMETER_IDS, isoDate, clockTime, fixedTimeValues, instantInUse, describePlace, utcOffsetText, type ClockZone, type SkyTimeControl, type SkyTimePreview } from "../time.js";
export { TIME_PARAMETER_IDS, isoDate, clockTime, fixedTimeValues, instantInUse, describePlace, deviceClockZone, utcOffsetText, zoneByLongitudeMinutes, solarMinuteMs, type ClockZone } from "../time.js";

export interface DateTimePanelOptions extends SkyPanelStorageOptions {
  document: Document;
  ui: SkyDateTimeUiPorts;
  refresh: SkyPanelRefreshPort;
  /** The host owns one registry. */
  settings: SettingsRegistry;
  /**
   * The place the time is read at, as a sundial there would: the runtime's
   * `sky.getEnvironment()?.illumination.observer`, or the view's place while
   * the sky model is off. Null while it is not known.
   */
  getPlace(): { latDeg: number; lonDeg: number } | null;
  /** When present, the rings preview the live sky and save once per adjustment. */
  sky?: SkyTimeControl;
  /** Host UTC clock, ms since 1970. */
  now: () => number;
  /** Geographic clock lookup. Defaults to an offline IANA lookup at getPlace(). */
  placeZone?: (place: Place | null, utcMs: number) => ClockZone | null;
}

export interface DateTimePanelHandle {
  element: HTMLElement;
  destroy(): void;
}

type Place = { latDeg: number; lonDeg: number };
const pad = (value: number, width: number): string => String(Math.abs(value)).padStart(width, "0");

/** A second and a minute, ms, and the mean Gregorian year, days. */
const TIME = { secondMs: 1000, minuteMs: 60_000, yearDays: 365.2425 } as const;
/** Mean June solstice at the top, one full turn per calendar year. */
const TOP_OF_YEAR = 171.25 / 365.2425;
const TRACK: readonly DialArc[] = [{ from: 0, to: 1, colour: "transparent" }];
const DISPLAY_IDS = ["sky.clock.display", "sky.clock.timeColour", "sky.clock.yearColour", "sky.clock.daylightStream"];
const SEASON_NAMES: Readonly<Record<Season, readonly [string, string]>> = {
  march: ["Mar equinox", "The March equinox"],
  june: ["Jun solstice", "The June solstice"],
  september: ["Sep equinox", "The September equinox"],
  december: ["Dec solstice", "The December solstice"],
};

function yearStartMs(year: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  return date.getTime();
}

/** The same day of another month, or that month's last day where it is shorter. */
function addMonths(dayStart: number, months: number): number {
  const date = new Date(dayStart);
  const index = date.getUTCMonth() + months;
  const year = date.getUTCFullYear() + Math.floor(index / 12);
  const month = index - Math.floor(index / 12) * 12;
  const last = new Date(0);
  last.setUTCFullYear(year, month + 1, 0);
  const target = new Date(0);
  target.setUTCFullYear(year, month, Math.min(date.getUTCDate(), last.getUTCDate()));
  return target.getTime();
}

/** What the dials show, from the parameters, the clock and the place. */
interface View {
  place: Place;
  known: boolean;
  following: boolean;
  /** Clock fields in the selected display, to the minute, and the actual instant. */
  clockMs: number;
  utcMs: number;
  dayStart: number;
  year: number;
  yearStart: number;
  daysInYear: number;
  day: SolarDay;
}

function button(document: Document, label: string, title: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "foss-earth-choice foss-earth-parameter__action foss-earth-dial__button";
  element.textContent = label;
  element.title = title;
  return element;
}

function field(document: Document, label: string, className: string): HTMLInputElement {
  const element = document.createElement("input");
  element.type = "text";
  element.className = `foss-earth-dial__field ${className}`;
  element.autocomplete = "off";
  element.spellcheck = false;
  element.setAttribute("aria-label", label);
  return element;
}

function line(document: Document): HTMLParagraphElement {
  const element = document.createElement("p");
  element.className = "foss-earth-choices__note";
  return element;
}

/**
 * The contents of the Date and time tab: the instant the Sun is placed for,
 * on two dials in Civil or Solar time at the place shown. The time dial is
 * one day, 12:00 at the top and 00:00 at the bottom, its ring shaded
 * by night, each twilight and day, with sunrise, noon, sunset and midnight
 * marked; the date dial is one year, the June solstice at the top, shaded by
 * how long the days are, with the equinoxes and solstices marked. Now follows
 * the device's clock; anything else sets a time. Any section a host's
 * parameters are homed in follows.
 */
export function createDateTimePanel(options: DateTimePanelOptions): DateTimePanelHandle {
  const document = options.document;
  let disposed = false;
  const settings = options.settings;
  const now = options.now;
  const { createParameterSection, createSectionsElement, appendHostSections, createHelpTooltip } = options.ui;
  const placeZone = options.placeZone ?? placeClockZone;
  const zoneAt = (place: Place | null, utcMs: number): ClockZone =>
    placeZone(place, utcMs) ?? { id: "UTC", name: "UTC (location unavailable)", offsetMinutes: 0 };
  const { wrapTurn, createChoiceGroup, checkChoice } = options.ui;
  /** The time dial: midnight at the bottom and noon at the top, the morning on the left. */
  const timeTurn = (hours: number): number => wrapTurn(hours / 24 + 0.5);
  const hoursAtTurn = (turn: number): number => wrapTurn(turn - 0.5) * 24;
  /** The date dial: the mean June solstice at the top, the year running clockwise. */
  const dateTurn = (yearFraction: number): number => wrapTurn(yearFraction - TOP_OF_YEAR);
  const yearFractionAtTurn = (turn: number): number => wrapTurn(turn + TOP_OF_YEAR);
  const wholeMinute = (ms: number): number => Math.round(ms / TIME.minuteMs) * TIME.minuteMs;

  const HOUR_TICKS: readonly DialTick[] = Array.from({ length: 24 }, (_, hour) => ({ turn: timeTurn(hour), major: hour % 6 === 0 }));

  let daysKey = "";
  let dayCache: SolarDay | null = null;
  const solarDayAt = (dayStart: number, place: Place): SolarDay => {
    const key = `${dayStart}|${place.latDeg.toFixed(2)}|${place.lonDeg.toFixed(2)}`;
    if (key !== daysKey || !dayCache) {
      daysKey = key;
      dayCache = solarDay(dayStart, place);
    }
    return dayCache;
  };
  const seasons = new Map<number, Record<Season, number>>();
  const seasonsOf = (year: number): Record<Season, number> => {
    let found = seasons.get(year);
    if (!found) {
      found = seasonInstants(year);
      seasons.set(year, found);
    }
    return found;
  };
  let yearKey = "";
  let monthTicks: DialTick[] = [];

  type Ring = SkyTimePreview["active"];
  let adjustment: { active: Ring; origin: View; keyboard: boolean; utcMs: number | null; zoneAt: SkyTimePreview["zoneAt"] } | null = null;
  const instant = () => adjustment?.utcMs != null ? { utcMs: adjustment.utcMs, following: false } : instantInUse(settings, now);
  const view = (known = options.getPlace(), { utcMs, following } = instant()): View => {
    const place = known ?? { latDeg: 0, lonDeg: 0 };
    const clockMs = displayMinute(utcMs, place);
    const dayStart = solarDayStartMs(clockMs);
    const year = new Date(dayStart).getUTCFullYear();
    const yearStart = yearStartMs(year);
    const daysInYear = Math.round((yearStartMs(year + 1) - yearStart) / DAY_MS);
    return { place, known: known !== null, following, clockMs, utcMs, dayStart, year, yearStart, daysInYear, day: solarDayAt(solar() ? dayStart : solarDayStartMs(solarClockMs(utcMs, place.lonDeg)), place) };
  };
  const timeOfDay = (current: View): number => current.clockMs - current.dayStart;
  const solar = (): boolean => settings.get("sky.clock.display") === "solar";
  const clockLabel = (): string => solar() ? "solar time" : "civil time";
  function toClock(utcMs: number, place: Place): number { return solar() ? solarClockMs(utcMs, place.lonDeg) : civilClockMs(utcMs, ms => zoneAt(place, ms)); }
  function fromClock(clockMs: number, place: Place): number { return solar() ? utcForSolarClockMs(clockMs, place.lonDeg) : utcForCivilClockMs(clockMs, ms => zoneAt(place, ms)); }
  const displayMinute = (utcMs: number, place: Place): number => solar() ? wholeMinute(toClock(utcMs, place)) : Math.floor(toClock(utcMs, place) / TIME.minuteMs) * TIME.minuteMs;
  const locked = () => TIME_PARAMETER_IDS.some(id => settings.inspect(id).provenance === "host");
  // High-rate mice can deliver many positions between paints. Feed them to
  // the sky immediately but only lay out the latest readout once per frame.
  const win = document.defaultView;
  let paint: number | null = null;
  const requestPaint = (): void => {
    if (paint !== null) return;
    if (!win?.requestAnimationFrame) { render(); return; }
    paint = win.requestAnimationFrame(() => {
      paint = null;
      render();
    });
  };
  const begin = (active: Ring, keyboard = false): View => {
    if (adjustment?.active === active && adjustment.keyboard === keyboard) return view();
    finish();
    const origin = view();
    const zone = solar() ? null : (ms: number) => zoneAt(origin.known ? origin.place : null, ms);
    adjustment = { active, origin, keyboard, utcMs: null, zoneAt: zone };
    options.sky?.setTimePreview({ active, utcMs: origin.utcMs, zoneAt: zone });
    return origin;
  };
  const setClock = (clockMs: number, place: Place): void => {
    if (disposed) return;
    const utcMs = Math.round(fromClock(clockMs, place) / TIME.secondMs) * TIME.secondMs;
    if (adjustment && options.sky) {
      if (utcMs === adjustment.utcMs) return;
      adjustment.utcMs = utcMs;
      options.sky.setTimePreview({ active: adjustment.active, utcMs, zoneAt: adjustment.zoneAt });
      requestPaint();
    } else settings.setMany(fixedTimeValues(utcMs));
  };
  function finish(active?: Ring): void {
    if (!adjustment || (active && active !== adjustment.active)) return;
    const { utcMs } = adjustment;
    adjustment = null;
    if (paint !== null) win?.cancelAnimationFrame(paint);
    paint = null;
    if (utcMs !== null && !locked()) settings.setMany(fixedTimeValues(utcMs));
    options.sky?.setTimePreview(null);
    render();
  }
  const endKey = (): void => { if (adjustment?.keyboard) finish(); };
  const endInput = (): void => finish();
  const endHidden = (): void => { if (document.hidden) finish(); };
  const solarHourOnClock = (hours: number, current: View): number => {
    if (solar()) return hours;
    const instant = utcForSolarClockMs(current.day.startMs + hours * HOUR_MS, current.place.lonDeg);
    const clock = toClock(instant, current.place);
    return (clock - solarDayStartMs(clock)) / HOUR_MS;
  };

  // One readout and two independent sliders. A press anchors travel at the
  // newly selected tick. Moving the pointer can then cross day and year ends.
  const timeField = field(document, "Time, as hours and minutes", "foss-earth-dial__field--time");
  timeField.inputMode = "numeric";
  const dateField = field(document, "Date, as year-month-day", "foss-earth-dial__field--date");
  const nowButton = button(document, "Now", "Follow this device's clock, so the Sun moves as the day goes.");
  const todayButton = button(document, "Today", "Set today's date at the place shown, keeping the time of day.");
  const readout = document.createElement("div");
  readout.className = "foss-earth-dial__readout";
  readout.append(timeField, dateField);
  const startDrag = (active: Ring): void => {
    const current = begin(active);
    if (adjustment) adjustment.origin = current;
  };
  const timeDial = createCommandedDial(options.ui, {
    ariaLabel: "Time of day",
    valueMax: 24 * 60 - 1,
    centre: document.createElement("div"),
    onPress: turn => {
      const current = options.sky ? begin("time") : view();
      setClock(wholeMinute(current.dayStart + hoursAtTurn(turn) * HOUR_MS), current.place);
    },
    onDragStart: () => startDrag("time"),
    onDrag: travel => {
      if (adjustment?.active !== "time") return;
      const { origin } = adjustment;
      setClock(wholeMinute(origin.clockMs + travel * DAY_MS), origin.place);
    },
    onDragEnd: () => finish("time"),
    onKey: (key: DialKey) => {
      const current = options.sky ? begin("time", true) : view();
      const target = key === "start" ? current.dayStart
        : key === "end" ? current.dayStart + DAY_MS - TIME.minuteMs
          : current.clockMs + { next: TIME.minuteMs, previous: -TIME.minuteMs, pageNext: HOUR_MS, pagePrevious: -HOUR_MS }[key];
      setClock(target, current.place);
    },
    onMark: id => {
      const current = view();
      const sun = current.day.parts.sun;
      const hours = id === "noon" ? 12 : id === "midnight" ? 0 : id === "sunrise" ? sun.rise : id === "sunset" ? sun.set : null;
      if (hours !== null) setClock(wholeMinute(current.dayStart + solarHourOnClock(hours, current) * HOUR_MS), current.place);
    },
  });

  const dateDial = createCommandedDial(options.ui, {
    ariaLabel: "Day of the year",
    valueMax: 365,
    centre: readout,
    onPress: turn => {
      const current = options.sky ? begin("date") : view();
      const day = Math.min(current.daysInYear - 1, Math.floor(yearFractionAtTurn(turn) * current.daysInYear));
      setClock(current.yearStart + day * DAY_MS + timeOfDay(current), current.place);
    },
    onDragStart: () => startDrag("date"),
    onDrag: travel => {
      if (adjustment?.active !== "date") return;
      const { origin } = adjustment;
      setClock(origin.clockMs + Math.round(travel * TIME.yearDays) * DAY_MS, origin.place);
    },
    onDragEnd: () => finish("date"),
    onKey: (key: DialKey) => {
      const current = options.sky ? begin("date", true) : view();
      const time = timeOfDay(current);
      const target = key === "next" ? current.clockMs + DAY_MS
        : key === "previous" ? current.clockMs - DAY_MS
          : key === "pageNext" ? addMonths(current.dayStart, 1) + time
            : key === "pagePrevious" ? addMonths(current.dayStart, -1) + time
              : key === "start" ? current.yearStart + time
                : current.yearStart + (current.daysInYear - 1) * DAY_MS + time;
      setClock(target, current.place);
    },
    onMark: id => {
      const current = view();
      const instant = seasonsOf(current.year)[id as Season];
      if (instant === undefined) return;
      setClock(solarDayStartMs(toClock(instant, current.place)) + timeOfDay(current), current.place);
    },
  });

  // What the dials read and which zone each clock keeps, behind the ? after them.
  const placeLine = document.createElement("p");
  const zoneLine = document.createElement("p");
  const explanation = document.createElement("div");
  const guide = document.createElement("p");
  guide.textContent = "The outer ring follows the day from midnight blue through the colours of sunrise and sunset to sky blue at noon. The inner ring runs from winter white through dry leaf browns and golds to summer green. The bright ribbon shows daylight as a fraction of 24 hours. Use the arrow keys for one minute or one day, and Page Up or Page Down for an hour or a month."
    + (options.sky ? " The gold handles show your selection. While the sky catches up, a white bar marks the time in view. The solid path follows the ring you turn and the dashed path follows the other ring." : "");
  explanation.append(guide, placeLine, zoneLine);
  const help = createHelpTooltip({ label: "Explain solar time and time zones", content: explanation });
  const dials = document.createElement("div");
  dials.className = "foss-earth-choices foss-earth-date-time__dials";
  const timeSurface = createRingSurface(timeDial.element);
  const dateSurface = createRingSurface(dateDial.element);
  timeDial.element.classList.add("foss-earth-date-time__time");
  dateDial.element.classList.add("foss-earth-date-time__year");
  dials.append(timeDial.element, dateDial.element, nowButton, todayButton, help.element);
  const legend = document.createElement("div");
  legend.className = "foss-earth-date-time__daylight";
  const minimum = document.createElement("span");
  const maximum = document.createElement("span");
  const gradient = document.createElement("span");
  gradient.style.background = DAYLIGHT_GRADIENT;
  legend.append("Daylight", minimum, gradient, maximum);
  dials.addEventListener("keyup", endKey);
  dials.addEventListener("focusout", endKey);
  dials.addEventListener("lostpointercapture", endInput);
  document.defaultView?.addEventListener("blur", endInput);
  document.addEventListener("visibilitychange", endHidden);
  const instantLine = line(document);
  const sunLine = line(document);
  const main = document.createElement("div");
  main.className = "foss-earth-date-time";
  const clockGroup = createChoiceGroup("sky-clock-display", "Clock", [{ id:"civil", label:"Civil" }, { id:"solar", label:"Solar" }], document, {
    help: "Civil uses the time zone at the place shown, including daylight saving time. Solar reads a sundial at the place shown. Switching keeps the same instant and lighting.",
  });
  const clockZone = document.createElement("span");
  clockZone.className = "foss-earth-choice-group__status";
  clockGroup.insertBefore(clockZone, clockGroup.lastElementChild);
  const onClockChange = (event: Event): void => {
    const input = event.target as HTMLInputElement;
    if (input.matches('input[type="radio"]') && input.checked) settings.set("sky.clock.display", input.value);
  };
  clockGroup.addEventListener("change", onClockChange);
  main.append(clockGroup, dials, legend, instantLine, sunLine);

  const onNow = (): void => { if (!disposed) settings.set("sky.time.mode", "now"); };
  const onToday = (): void => {
    const current = view();
    if (current.following) return;
    setClock(solarDayStartMs(toClock(now(), current.place)) + timeOfDay(current), current.place);
  };
  const showTime = (): void => { timeField.value = clockTime(timeOfDay(view()) / HOUR_MS); };
  const showDate = (): void => { dateField.value = isoDate(view().dayStart); };
  /** A typed time or date, which then reads as the dial does; one that cannot be read puts back what was there. */
  const onTimeField = (): void => {
    const match = /^\s*(\d{1,2})(?::?(\d{2}))?\s*$/.exec(timeField.value);
    const hours = match ? Number(match[1]) : NaN;
    const minutes = match?.[2] ? Number(match[2]) : 0;
    if (hours < 24 && minutes < 60) {
      const current = view();
      setClock(current.dayStart + hours * HOUR_MS + minutes * TIME.minuteMs, current.place);
    }
    showTime();
  };
  const onDateField = (): void => {
    const day = parseUtcDate(dateField.value);
    if (day !== null) {
      const current = view();
      setClock(day + timeOfDay(current), current.place);
    }
    showDate();
  };
  const onFieldKey = (event: KeyboardEvent): void => {
    const isTime = event.target === timeField;
    if (event.key === "Enter") {
      if (isTime) onTimeField(); else onDateField();
    } else if (event.key === "Escape") {
      if (isTime) showTime(); else showDate();
      (event.target as HTMLInputElement).blur();
    } else return;
    event.preventDefault();
  };
  nowButton.addEventListener("click", onNow);
  todayButton.addEventListener("click", onToday);
  timeField.addEventListener("change", onTimeField);
  dateField.addEventListener("change", onDateField);
  timeField.addEventListener("keydown", onFieldKey);
  dateField.addEventListener("keydown", onFieldKey);

  const timeMarks = (current: View): DialMark[] => {
    const sun = current.day.parts.sun;
    const marks: DialMark[] = [
      { id: "noon", label: "Noon", turn: timeTurn(solarHourOnClock(12, current)), title: "Noon, 12:00 solar time: the Sun at its highest." },
      { id: "midnight", label: "Midnight", turn: timeTurn(solarHourOnClock(0, current)), title: "Midnight, 00:00 solar time: the Sun at its lowest." },
    ];
    if (sun.rise !== null) marks.push({ id: "sunrise", label: "Sunrise", turn: timeTurn(solarHourOnClock(sun.rise, current)), title: `Sunrise, ${clockTime(sun.rise)} solar time.` });
    if (sun.set !== null) marks.push({ id: "sunset", label: "Sunset", turn: timeTurn(solarHourOnClock(sun.set, current)), title: `Sunset, ${clockTime(sun.set)} solar time.` });
    return marks;
  };
  /** The year's ring, shaded by the day's length at the latitude, and a tick where each month starts. */
  const yearFace = (current: View): void => {
    const key = `${current.year}|${current.place.latDeg.toFixed(1)}`;
    if (key === yearKey) return;
    yearKey = key;
    const surface = yearSurface(current.year, current.place.latDeg, dateTurn(0));
    minimum.textContent = `${+surface.min.toFixed(1)} h`;
    maximum.textContent = `${+surface.max.toFixed(1)} h`;
    dateSurface.style.setProperty("--ring-gradient", surface.gradient);
    dateSurface.style.setProperty("--daylight-stream", surface.stream);
    monthTicks = Array.from({ length: 12 }, (_, month) => {
      const start = new Date(0);
      start.setUTCFullYear(current.year, month, 1);
      return { turn: dateTurn((start.getTime() - current.yearStart) / DAY_MS / current.daysInYear), major: month === 0 };
    });
  };
  const yearFraction = (current: View, solarMs: number): number => (solarMs - current.yearStart) / DAY_MS / current.daysInYear;

  let shown = "";
  let shownDate = "";
  let faceDay: SolarDay | undefined;
  let faceClock = "";
  let marks: DialMark[] = [];
  let localFormatter: Intl.DateTimeFormat | undefined;
  let formatterZone: string | undefined;
  let lastCommand: View | undefined;
  let lastCommandKey = "";
  function render(): void {
    if (disposed) return;
    const known = options.getPlace();
    const command = instant();
    const disabled = locked();
    const isSolar = solar();
    const clock = isSolar ? "solar" : "civil";
    const actual = options.sky?.getPresentedUtcMs() ?? null;
    const commandKey = [known?.latDeg.toFixed(3), known?.lonDeg.toFixed(3), clock, command.following, Math.floor(command.utcMs / TIME.secondMs)].join("|");
    const timeColour = settings.get("sky.clock.timeColour") === true;
    const yearColour = settings.get("sky.clock.yearColour") === true;
    const stream = settings.get("sky.clock.daylightStream") === true;
    const key = [commandKey, disabled, Math.floor(now() / TIME.minuteMs), actual, timeColour, yearColour, stream].join("|");
    if (key === shown) return;
    shown = key;
    timeSurface.classList.toggle("is-plain", !timeColour);
    dateSurface.classList.toggle("is-plain", !yearColour);
    dateSurface.classList.toggle("is-stream", stream);
    legend.hidden = !yearColour;
    // A worker completion usually moves just the actual marker. Keep the
    // clock conversion, day model and scale out of that path.
    if (lastCommandKey !== commandKey || !lastCommand) {
      lastCommandKey = commandKey;
      lastCommand = view(known, command);
    }
    const current = lastCommand;
    const hours = timeOfDay(current) / HOUR_MS;
    const date = isoDate(current.dayStart);
    const actualClock = actual === null || current.following || Math.abs(actual - current.utcMs) < TIME.secondMs
      ? current.clockMs : displayMinute(actual, current.place);
    const actualDay = solarDayStartMs(actualClock);
    const actualHours = (actualClock - actualDay) / HOUR_MS;
    const actualDate = isoDate(actualDay);
    const zoneName = zoneAt(known, current.utcMs);
    const faceKey = `${clock}|${zoneName.id ?? zoneName.name}|${zoneName.offsetMinutes}`;
    if (faceDay !== current.day || faceClock !== faceKey) {
      faceDay = current.day;
      faceClock = faceKey;
      marks = timeMarks(current);
      const noon = utcForSolarClockMs(current.day.startMs + 12 * HOUR_MS, current.place.lonDeg);
      timeSurface.style.setProperty("--ring-gradient", timeGradient(marks[0].turn, noon, current.place.latDeg));
      const sun = current.day.parts.sun;
      const daylight = sun.rise === null || sun.set === null ? 0 : Math.round((sun.set - sun.rise) * 60);
      sunLine.textContent = sun.always === "above" ? "The Sun stays above the horizon all day."
        : sun.always === "below" ? "The Sun stays below the horizon all day."
          : `Sunrise ${clockTime(solarHourOnClock(sun.rise!, current))} · sunset ${clockTime(solarHourOnClock(sun.set!, current))} ${clock} · ${Math.floor(daylight / 60)} h ${pad(daylight % 60, 2)} min daylight`;
      checkChoice(clockGroup, "sky-clock-display", clock);
      clockZone.textContent = isSolar ? "At the place shown" : `${current.known ? zoneName.id ?? zoneName.name : "UTC · location unavailable"} · ${utcOffsetText(zoneName.offsetMinutes)}`;
      timeField.setAttribute("aria-label", `Time, as hours and minutes, in ${clockLabel()}`);
      zoneLine.textContent = current.known
        ? `Civil time: ${zoneName.id ?? zoneName.name}, ${utcOffsetText(zoneName.offsetMinutes)} at the place shown, including daylight saving time. Geographic zone boundaries are approximate.`
        : "The place shown is not known yet. Civil time temporarily reads UTC.";
      placeLine.textContent = current.known
        ? `Solar time is what a sundial reads at the place shown, ${describePlace(current.place)}. The Sun is highest at 12:00. Turning past midnight or the year's end carries on into the next day or year.`
        : "The place shown is not known yet, so the dials read a sundial at 0° N, 0° E.";
    }
    timeDial.render({
      turn: timeTurn(hours),
      valueNow: Math.round(hours * 60),
      valueText: `${clockTime(hours)} ${clockLabel()} on ${date}`,
      arcs: TRACK, ticks: HOUR_TICKS, marks, disabled,
      inUse: { turn: timeTurn(actualHours), valueText: `${clockTime(actualHours)} ${clockLabel()} on ${actualDate}` },
    });
    yearFace(current);
    const dateKey = [date, actualDay, disabled, yearKey, faceKey].join("|");
    if (dateKey !== shownDate) {
      shownDate = dateKey;
      const seasonsNow = seasonsOf(current.year);
      const actualYear = new Date(actualDay).getUTCFullYear();
      const actualStart = yearStartMs(actualYear);
      dateDial.render({
        turn: dateTurn(yearFraction(current, current.dayStart + DAY_MS / 2)),
        valueNow: Math.round((current.dayStart - current.yearStart) / DAY_MS),
        valueText: date,
        arcs: TRACK,
        ticks: monthTicks,
        marks: (Object.keys(SEASON_NAMES) as Season[]).map(season => {
          const instant = seasonsNow[season];
          const utc = Math.round(instant / TIME.minuteMs) * TIME.minuteMs;
          return {
            id: season,
            label: SEASON_NAMES[season][0],
            turn: dateTurn(yearFraction(current, toClock(instant, current.place))),
            title: `${SEASON_NAMES[season][1]}, ${isoDate(utc)} ${clockTime((utc - solarDayStartMs(utc)) / HOUR_MS)} UTC.`,
          };
        }),
        inUse: { turn: dateTurn((actualDay + DAY_MS / 2 - actualStart) / (yearStartMs(actualYear + 1) - actualStart)), valueText: actualDate },
        disabled,
      });
      if (document.activeElement !== dateField) dateField.value = date;
    }

    if (document.activeElement !== timeField) timeField.value = clockTime(hours);
    for (const element of [timeField, dateField, nowButton, todayButton]) {
      if (element.disabled !== disabled) element.disabled = disabled;
    }
    nowButton.setAttribute("aria-pressed", String(current.following));
    todayButton.setAttribute("aria-pressed", String(current.following || solarDayStartMs(displayMinute(now(), current.place)) === current.dayStart));
    const utcMs = current.utcMs;
    const utcRounded = Math.floor(utcMs / TIME.minuteMs) * TIME.minuteMs;
    const utc = `${isoDate(utcRounded)} ${clockTime((utcRounded - solarDayStartMs(utcRounded)) / HOUR_MS)} UTC`;
    const timeZone = zoneName.id ?? "UTC";
    if (!localFormatter || timeZone !== formatterZone) {
      formatterZone = timeZone;
      localFormatter = new Intl.DateTimeFormat(undefined, { timeZone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
    }
    instantLine.textContent = actualClock !== current.clockMs
      ? `Set time: ${date} ${clockTime(hours)} · Actual: ${actualDay !== current.dayStart ? actualDate + " " : ""}${clockTime(actualHours)}`
      : `${current.following ? "Now" : "Set time"}: ${utc} · ${localFormatter.format(utcMs)} at the place shown`;
  }

  const section = createParameterSection(settings, { document, tab: TIME_TAB, section: "instant", main, covers: [...TIME_PARAMETER_IDS, "sky.clock.display"], refresh: options.refresh, panelStorage: options.panelStorage });
  const sections = createSectionsElement([], { document, storage: options.panelStorage });
  const hostSections = appendHostSections(settings, TIME_TAB, sections, ["instant"], { document, refresh: options.refresh, panelStorage: options.panelStorage });
  const element = document.createElement("div");
  element.className = "foss-earth-date-time-tab";
  element.append(section.element, sections.element);

  render();
  const unsubscribe = settings.subscribe(changed => {
    if (DISPLAY_IDS.some(id => changed.has(id)) || TIME_PARAMETER_IDS.some(id => changed.has(id))) render();
  });
  // The clock and the place shown move without the registry knowing: look again while the tab is on screen.
  const stopRefresh = options.refresh.subscribe(() => {
    if (!element.isConnected || document.hidden) finish();
    else if (paint === null) render();
  });

  return {
    element,
    destroy(): void {
      if (disposed) return;
      finish();
      disposed = true;
      dials.removeEventListener("keyup", endKey);
      dials.removeEventListener("focusout", endKey);
      dials.removeEventListener("lostpointercapture", endInput);
      document.defaultView?.removeEventListener("blur", endInput);
      document.removeEventListener("visibilitychange", endHidden);
      stopRefresh();
      unsubscribe();
      nowButton.removeEventListener("click", onNow);
      todayButton.removeEventListener("click", onToday);
      timeField.removeEventListener("change", onTimeField);
      dateField.removeEventListener("change", onDateField);
      timeField.removeEventListener("keydown", onFieldKey);
      dateField.removeEventListener("keydown", onFieldKey);
      timeDial.destroy();
      dateDial.destroy();
      clockGroup.removeEventListener("change", onClockChange);
      help.destroy();
      section.destroy();
      hostSections.destroy();
      sections.destroy();
      element.remove();
    },
  };
}
