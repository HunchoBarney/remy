"use client";

import * as React from "react";

import { useToday } from "@/hooks/use-now";
import { getPeriodStart } from "@/lib/event-utils";
import { CalendarPeopleProvider } from "./calendar-people";
import { EventTitleFocusProvider } from "./event-title-focus-context";
import type {
  CalendarConfig,
  CalendarContextValue,
  CalendarEvent,
  CalendarNoticeValue,
  CalendarProviderProps,
  CalendarRenderSlots,
} from "./calendar-types";
import { resolveTimeZone } from "./calendar-state/helpers";
import {
  DEFAULT_CALENDAR_CONFIG,
  DEFAULT_NUMBER_OF_DAYS,
  DEFAULT_VIEW_SETTINGS,
  DEFAULT_WEEK_STARTS_ON,
  NO_EVENT_DRAFT,
  NO_NOTICE,
  NO_RENDER_SLOTS,
  NO_SELECTED_IDS,
  NO_SERIES,
  NO_SERIES_SCOPE,
  type CalendarEventActionsValue,
  type CalendarEventDraftValue,
  type CalendarSeriesScopeValue,
  type CalendarSeriesValue,
  type CalendarStateProviderProps,
  type CalendarViewSyncValue,
  type EventContentSlotProps,
} from "./calendar-state/types";
import { useCalendarProviderModel } from "./calendar-state/use-calendar-model";

const CalendarContext = React.createContext<CalendarContextValue | null>(null);
const CalendarViewSyncContext =
  React.createContext<CalendarViewSyncValue | null>(null);
const CalendarRenderSlotsContext =
  React.createContext<CalendarRenderSlots>(NO_RENDER_SLOTS);
const CalendarConfigContext = React.createContext<CalendarConfig>(
  DEFAULT_CALENDAR_CONFIG,
);
const CalendarSeriesContext =
  React.createContext<CalendarSeriesValue>(NO_SERIES);
const CalendarSeriesScopeContext =
  React.createContext<CalendarSeriesScopeValue>(NO_SERIES_SCOPE);
const CalendarEventActionsContext =
  React.createContext<CalendarEventActionsValue | null>(null);
const CalendarEventDraftContext =
  React.createContext<CalendarEventDraftValue>(NO_EVENT_DRAFT);
const CalendarSelectionContext = React.createContext<string[]>(NO_SELECTED_IDS);
const CalendarNoticeContext =
  React.createContext<CalendarNoticeValue>(NO_NOTICE);

/**
 * Owns calendar state (events, view, date, selection, view settings) and
 * navigation, and shares them with the views through `useCalendar()`.
 */
export function CalendarProvider<TEvent extends CalendarEvent = CalendarEvent>(
  props: CalendarProviderProps<TEvent>,
) {
  const today = useToday(
    resolveTimeZone(props.timeZone ?? props.defaultTimeZone),
  );
  const todayPeriodStart = today
    ? getPeriodStart(
        today,
        props.view ?? props.defaultView ?? "week",
        props.weekStartsOn ??
          props.defaultWeekStartsOn ??
          DEFAULT_WEEK_STARTS_ON,
        props.numberOfDays ??
          props.defaultNumberOfDays ??
          DEFAULT_NUMBER_OF_DAYS,
        props.defaultViewSettings?.showWeekends ??
          DEFAULT_VIEW_SETTINGS.showWeekends,
      )
    : null;
  const initialDate = props.defaultDate ?? todayPeriodStart ?? props.date;

  if (!initialDate) return null;

  const baseProps = props as CalendarProviderProps;
  return <CalendarStateProvider {...baseProps} initialDate={initialDate} />;
}

function CalendarStateProvider(props: CalendarStateProviderProps) {
  const model = useCalendarProviderModel(props);

  return (
    <CalendarContext.Provider value={model.value}>
      <CalendarViewSyncContext.Provider value={model.viewSync}>
        <CalendarRenderSlotsContext.Provider value={model.renderSlots}>
          <CalendarConfigContext.Provider value={model.config}>
            <CalendarSeriesContext.Provider value={model.series}>
              <CalendarSeriesScopeContext.Provider value={model.seriesScope}>
                <CalendarEventActionsContext.Provider value={model.eventActions}>
                  <CalendarEventDraftContext.Provider
                    value={model.eventDraftValue}
                  >
                    <CalendarNoticeContext.Provider value={model.noticeValue}>
                      <EventTitleFocusProvider
                        pendingEventId={model.pendingTitleFocusId}
                        clearPending={model.clearTitleFocus}
                      >
                        <CalendarPeopleProvider value={model.people}>
                          <CalendarSelectionContext.Provider
                            value={model.selectedEventIds}
                          >
                            {props.children}
                          </CalendarSelectionContext.Provider>
                        </CalendarPeopleProvider>
                        <div
                          role="status"
                          aria-live="polite"
                          className="sr-only"
                        >
                          {model.announcement && (
                            <span key={model.announcement.id}>
                              {model.announcement.text}
                            </span>
                          )}
                        </div>
                      </EventTitleFocusProvider>
                    </CalendarNoticeContext.Provider>
                  </CalendarEventDraftContext.Provider>
                </CalendarEventActionsContext.Provider>
              </CalendarSeriesScopeContext.Provider>
            </CalendarSeriesContext.Provider>
          </CalendarConfigContext.Provider>
        </CalendarRenderSlotsContext.Provider>
      </CalendarViewSyncContext.Provider>
    </CalendarContext.Provider>
  );
}

export function useCalendar<
  TEvent extends CalendarEvent = CalendarEvent,
>(): CalendarContextValue<TEvent> {
  const context = React.useContext(CalendarContext);
  if (!context) {
    throw new Error("useCalendar must be used within a CalendarProvider.");
  }
  return context as unknown as CalendarContextValue<TEvent>;
}

export function useCalendarConfig(): CalendarConfig {
  return React.useContext(CalendarConfigContext);
}

export function useCalendarRenderSlots(): CalendarRenderSlots {
  return React.useContext(CalendarRenderSlotsContext);
}

export function useCalendarSeries(): CalendarSeriesValue {
  return React.useContext(CalendarSeriesContext);
}

export function useCalendarSeriesScope(): CalendarSeriesScopeValue {
  return React.useContext(CalendarSeriesScopeContext);
}

export function useCalendarEventActions(): CalendarEventActionsValue | null {
  return React.useContext(CalendarEventActionsContext);
}

export function useCalendarEventDraft(): CalendarEventDraftValue {
  return React.useContext(CalendarEventDraftContext);
}

export function useIsEventInSelection(eventId: string): boolean {
  return React.useContext(CalendarSelectionContext).includes(eventId);
}

export function useCalendarNotice(): CalendarNoticeValue {
  return React.useContext(CalendarNoticeContext);
}

export function useCalendarViewSync(): CalendarViewSyncValue {
  const context = React.useContext(CalendarViewSyncContext);
  if (!context) {
    throw new Error(
      "useCalendarViewSync must be used within a CalendarProvider.",
    );
  }
  return context;
}

export function EventContentSlot({
  className,
  fallback,
  ...contentProps
}: EventContentSlotProps) {
  const { renderEventContent } = useCalendarRenderSlots();
  if (!renderEventContent) return fallback;
  return <div className={className}>{renderEventContent(contentProps)}</div>;
}
