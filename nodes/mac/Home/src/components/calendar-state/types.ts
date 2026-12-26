import type * as React from "react";
import { enUS } from "date-fns/locale";
import {
  DEFAULT_EVENT_DURATION_MINUTES,
  EVENT_COLORS,
} from "@/lib/event-utils";
import type {
  CalendarConfig,
  CalendarEvent,
  CalendarInfo,
  CalendarNotice,
  CalendarNoticeValue,
  CalendarProviderProps,
  CalendarRenderSlots,
  ConferenceProviderOption,
  DetailedCalendarEvent,
  EventContact,
  EventContentProps,
  EventDrawPhase,
  EventHistoryEntry,
  EventPasteTarget,
  EventRoom,
  HourCycle,
  LocationSuggestion,
  NewEventRange,
  SeriesOccurrence,
  SeriesScopeAnswer,
  SeriesScopeQuestion,
  ViewSettings,
  ViewType,
  WeekStartsOn,
} from "../calendar-types";

/** Title of a new event when no `createEvent` factory is given */
export const DEFAULT_NEW_EVENT_TITLE = "";
/** How long the day opened by `showDay` stays highlighted, in milliseconds */
export const HIGHLIGHT_DURATION_MS = 2000;
/** Days the week view shows when `numberOfDays` is not set */
export const DEFAULT_NUMBER_OF_DAYS = 7;
/** Minute step drag, resize and new events snap to when `snapMinutes` is not set */
export const DEFAULT_SNAP_MINUTES = 15;
/** First hour the time grid shows when `dayStartHour` is not set (midnight) */
export const DEFAULT_DAY_START_HOUR = 0;
/** Hour the time grid ends at when `dayEndHour` is not set (next midnight) */
export const DEFAULT_DAY_END_HOUR = 24;
/** Clock style when `hourCycle` is not set */
export const DEFAULT_HOUR_CYCLE: HourCycle = 12;
/** Week start when neither `weekStartsOn` nor `defaultWeekStartsOn` is set (Sunday) */
export const DEFAULT_WEEK_STARTS_ON: WeekStartsOn = 0;
/** Days from a week's first day to its middle, which a new week start keeps on screen */
export const WEEK_MIDDLE_OFFSET = 3;
/** Hour height zooming starts from when no time grid has reported its own yet */
export const FALLBACK_HOUR_HEIGHT = 48;
/** Pointer travel (px) after which a press on a selected event is a drag */
export const SELECTION_DRAG_THRESHOLD_PX = 4;

export const NO_CALENDARS: CalendarInfo[] = [];
export const NO_CONTACTS: EventContact[] = [];
export const NO_ROOMS: EventRoom[] = [];
export const NO_CONFERENCE_PROVIDERS: ConferenceProviderOption[] = [];
export const NO_LOCATION_SUGGESTIONS: LocationSuggestion[] = [];
export const NO_TIME_ZONES: string[] = [];
export const NO_EVENTS: CalendarEvent[] = [];
export const NO_SELECTED_IDS: string[] = [];
export const NO_RENDER_SLOTS: CalendarRenderSlots = {};

export const DEFAULT_CALENDAR_CONFIG: CalendarConfig = {
  snapMinutes: DEFAULT_SNAP_MINUTES,
  defaultEventDuration: DEFAULT_EVENT_DURATION_MINUTES,
  dayStartHour: DEFAULT_DAY_START_HOUR,
  dayEndHour: DEFAULT_DAY_END_HOUR,
  hourCycle: DEFAULT_HOUR_CYCLE,
  locale: enUS,
  secondaryTimeZones: NO_TIME_ZONES,
  calendars: NO_CALENDARS,
  eventColors: EVENT_COLORS,
  contacts: NO_CONTACTS,
  rooms: NO_ROOMS,
  conferenceProviders: NO_CONFERENCE_PROVIDERS,
  locationSuggestions: NO_LOCATION_SUGGESTIONS,
};

export const DEFAULT_VIEW_SETTINGS: ViewSettings = {
  showWeekends: true,
  showDeclinedEvents: true,
  showWeekNumbers: false,
};

export interface ReportedView {
  view: ViewType;
  numberOfDays?: number;
}

export interface ViewSwitchSnapshot {
  view: ViewType;
  numberOfDays: number;
  date: Date;
}

export interface LeftForMonth {
  month: Date;
  date: Date;
  layout?: string;
}

export interface AdoptedViewDateOptions {
  currentDate: Date;
  view: ViewType;
  numberOfDays: number;
  weekStartsOn: WeekStartsOn;
  pendingSwitch: ViewSwitchSnapshot | null;
  isOnStartingToday: boolean;
  showWeekends: boolean;
  now: Date;
}

export interface HeaderDates {
  headerDate: Date;
  headerMonth?: Date;
}

export interface CalendarViewSyncValue {
  reportView: (reported: ReportedView) => void;
  reportVisibleDays: (days: Date[]) => void;
  reportDisplayMonth: (month: Date) => void;
  closeEventPopover: (eventId: string) => void;
  reportPasteTarget: (target: EventPasteTarget) => void;
  drawEventDraft: (range: NewEventRange, phase: EventDrawPhase) => void;
  drawnEvents: CalendarEvent[];
  reportHourHeight: (hourHeight: number) => void;
}

export interface CalendarEventDraftValue {
  event: CalendarEvent | null;
  isDraft: boolean;
  isTinted: boolean;
  isDrawing: boolean;
  updateEvent: (event: CalendarEvent) => void;
  updateEventDraft: (event: CalendarEvent) => void;
  closePopover: (eventId: string) => void;
  discard: () => void;
}

export interface CalendarSeriesValue {
  eventId: string | null;
  previousInSeries: SeriesOccurrence | null;
  nextInSeries: SeriesOccurrence | null;
  showSeriesOccurrence: (occurrence: SeriesOccurrence) => void;
}

export interface CalendarEventActionsValue {
  cutEvent: (eventId: string) => void;
  copyEvent: (eventId: string) => void;
  duplicateEvent: (eventId: string) => void;
  deleteEvent: (eventId: string) => void;
  hasCopiedEvent: boolean;
}

export interface EventContentSlotProps extends EventContentProps {
  className: string;
  fallback: React.ReactNode;
}

export interface EventDraftState {
  event: CalendarEvent;
  base: CalendarEvent;
  isEvent: boolean;
  isDrawing: boolean;
}

export interface Announcement {
  id: number;
  text: string;
}

export interface ShownNotice {
  notice: CalendarNotice;
  step: EventHistoryEntry | null;
}

export interface SelectionPress {
  eventId: string;
  modifier: boolean;
  inGroup: boolean;
  handled: boolean;
  startX: number;
  startY: number;
  dragged: boolean;
}

export interface PendingSeriesChange {
  action: "update" | "delete";
  before: DetailedCalendarEvent;
  after: DetailedCalendarEvent;
  isAsking: boolean;
  onLeave: (() => void) | null;
}

export interface CalendarSeriesScopeValue {
  question: SeriesScopeQuestion | null;
  answer: (answer: SeriesScopeAnswer) => void;
  registerDialog: () => () => void;
  pendingEventId: string | null;
  previewEvents: <TEvent extends CalendarEvent>(drawn: TEvent[]) => TEvent[];
  editEvent: (
    event: CalendarEvent,
    apply: (event: CalendarEvent) => void,
  ) => void;
}

export type CalendarStateProviderProps = CalendarProviderProps & {
  initialDate: Date;
};

export const NO_SERIES: CalendarSeriesValue = {
  eventId: null,
  previousInSeries: null,
  nextInSeries: null,
  showSeriesOccurrence: () => {},
};

export const NO_SERIES_SCOPE: CalendarSeriesScopeValue = {
  question: null,
  answer: () => {},
  registerDialog: () => () => {},
  pendingEventId: null,
  previewEvents: (drawn) => drawn,
  editEvent: (event, apply) => apply(event),
};

export const NO_EVENT_DRAFT: CalendarEventDraftValue = {
  event: null,
  isDraft: false,
  isTinted: false,
  isDrawing: false,
  updateEvent: () => {},
  updateEventDraft: () => {},
  closePopover: () => {},
  discard: () => {},
};

export const NO_NOTICE: CalendarNoticeValue = {
  notice: null,
  showNotice: () => {},
  dismissNotice: () => {},
};
