import * as React from "react";
import { enUS } from "date-fns/locale";
import { useControllableState } from "@/hooks/use-controllable-state";
import {
  DEFAULT_EVENT_DURATION_MINUTES,
  EVENT_COLORS,
} from "@/lib/event-utils";
import { findEventOrOccurrence } from "@/lib/recurrence";
import { toDisplayEvent } from "@/lib/time-zones";
import { useCalendarPeopleState } from "../calendar-people";
import type {
  CalendarConfig,
  CalendarContextValue,
  CalendarNoticeValue,
  CalendarRenderSlots,
} from "../calendar-types";
import { resolveDayHours } from "./helpers";
import {
  DEFAULT_DAY_END_HOUR,
  DEFAULT_DAY_START_HOUR,
  DEFAULT_HOUR_CYCLE,
  DEFAULT_NUMBER_OF_DAYS,
  DEFAULT_SNAP_MINUTES,
  DEFAULT_WEEK_STARTS_ON,
  NO_CALENDARS,
  NO_CONFERENCE_PROVIDERS,
  NO_CONTACTS,
  NO_EVENTS,
  NO_LOCATION_SUGGESTIONS,
  NO_ROOMS,
  NO_TIME_ZONES,
  type CalendarEventDraftValue,
  type CalendarStateProviderProps,
  type CalendarViewSyncValue,
  type ViewSwitchSnapshot,
} from "./types";
import { useDraftActions, useDraftBuilder, useDraftCore } from "./use-calendar-draft";
import { useCalendarFeedback, useCalendarUndoRedo } from "./use-calendar-feedback";
import {
  useCalendarClipboard,
  useCalendarCopies,
  useCalendarDeletions,
  useCalendarEdits,
} from "./use-calendar-mutations";
import {
  useCalendarDateNavigation,
  useCalendarNavigationState,
  useCalendarTimeZones,
  useCalendarViewControls,
  useCalendarViewSyncActions,
} from "./use-calendar-navigation";
import {
  useCalendarSelectionActions,
  useCalendarSelectionState,
} from "./use-calendar-selection";
import {
  useSeriesMutations,
  useSeriesNeighbors,
  useSeriesPending,
  useSeriesScopeDialog,
} from "./use-calendar-series";

export function useResolvedCalendarProps(props: CalendarStateProviderProps) {
  return {
    ...props,
    defaultView: props.defaultView ?? ("week" as const),
    defaultWeekStartsOn: props.defaultWeekStartsOn ?? DEFAULT_WEEK_STARTS_ON,
    defaultNumberOfDays: props.defaultNumberOfDays ?? DEFAULT_NUMBER_OF_DAYS,
    defaultHourHeight: props.defaultHourHeight ?? null,
    snapMinutes: props.snapMinutes ?? DEFAULT_SNAP_MINUTES,
    defaultEventDuration:
      props.defaultEventDuration ?? DEFAULT_EVENT_DURATION_MINUTES,
    dayStartHour: props.dayStartHour ?? DEFAULT_DAY_START_HOUR,
    dayEndHour: props.dayEndHour ?? DEFAULT_DAY_END_HOUR,
    hourCycle: props.hourCycle ?? DEFAULT_HOUR_CYCLE,
    locale: props.locale ?? enUS,
    defaultSecondaryTimeZones: props.defaultSecondaryTimeZones ?? NO_TIME_ZONES,
    calendars: props.calendars ?? NO_CALENDARS,
    eventColors: props.eventColors ?? EVENT_COLORS,
    contacts: props.contacts ?? NO_CONTACTS,
    rooms: props.rooms ?? NO_ROOMS,
    conferenceProviders: props.conferenceProviders ?? NO_CONFERENCE_PROVIDERS,
    locationSuggestions: props.locationSuggestions ?? NO_LOCATION_SUGGESTIONS,
    loading: props.loading ?? false,
  };
}

type ResolvedProps = ReturnType<typeof useResolvedCalendarProps>;

function useCalendarBaseState(p: ResolvedProps) {
  const [events, setEvents] = useControllableState({
    prop: p.events,
    defaultProp: p.defaultEvents ?? NO_EVENTS,
    onChange: p.onEventsChange,
  });
  const eventsRef = React.useRef(events);
  React.useEffect(() => {
    eventsRef.current = events;
  }, [events]);

  const tz = useCalendarTimeZones({
    timeZoneProp: p.timeZone,
    defaultTimeZone: p.defaultTimeZone,
    onTimeZoneChange: p.onTimeZoneChange,
    secondaryTimeZone: p.secondaryTimeZone,
    secondaryTimeZonesProp: p.secondaryTimeZones,
    defaultSecondaryTimeZones: p.defaultSecondaryTimeZones,
    onSecondaryTimeZonesChange: p.onSecondaryTimeZonesChange,
  });
  const people = useCalendarPeopleState({
    contacts: p.contacts,
    meetWith: p.meetWith,
    defaultMeetWith: p.defaultMeetWith,
    onMeetWithChange: p.onMeetWithChange,
    teammates: p.teammates,
    defaultTeammates: p.defaultTeammates,
    onTeammatesChange: p.onTeammatesChange,
    contactEvents: p.contactEvents,
    workingHours: p.workingHours,
  });
  const nav = useCalendarNavigationState({
    initialDate: p.initialDate,
    viewProp: p.view,
    defaultView: p.defaultView,
    onViewChange: p.onViewChange,
    dateProp: p.date,
    onDateChange: p.onDateChange,
    numberOfDaysProp: p.numberOfDays,
    defaultNumberOfDays: p.defaultNumberOfDays,
    onNumberOfDaysChange: p.onNumberOfDaysChange,
    weekStartsOnProp: p.weekStartsOn,
    defaultWeekStartsOn: p.defaultWeekStartsOn,
    onWeekStartsOnChange: p.onWeekStartsOnChange,
    hourHeightProp: p.hourHeight,
    defaultHourHeight: p.defaultHourHeight,
    onHourHeightChange: p.onHourHeightChange,
    defaultViewSettings: p.defaultViewSettings,
    locale: p.locale,
  });
  const feedback = useCalendarFeedback({
    events,
    setEvents,
    onEventCreate: p.onEventCreate,
    onEventUpdate: p.onEventUpdate,
    onEventDelete: p.onEventDelete,
  });
  const selection = useCalendarSelectionState();
  const seriesPending = useSeriesPending(eventsRef);

  return { events, setEvents, eventsRef, tz, people, nav, feedback, selection, seriesPending };
}

type BaseState = ReturnType<typeof useCalendarBaseState>;

function useCalendarInteractions(p: ResolvedProps, base: BaseState) {
  const { events, setEvents, eventsRef, tz, people, nav, feedback, selection, seriesPending } = base;
  const draft = useDraftCore({
    selectedEventId: selection.selectedEventId,
    displayTimeZone: tz.displayTimeZone,
    setEvents,
    eventsRef,
    onEventCreate: p.onEventCreate,
    onDraftEdit: p.onDraftEdit,
    recordHistory: feedback.recordHistory,
    announce: feedback.announce,
    hourCycle: p.hourCycle,
    locale: p.locale,
  });
  const selectionActions = useCalendarSelectionActions({
    ...selection,
    draftStateRef: draft.draftStateRef,
    settleEventDraft: draft.settleEventDraft,
    isWaitingDate: seriesPending.isWaitingDate,
    afterSeriesChange: seriesPending.afterSeriesChange,
    onEventSelect: p.onEventSelect,
    eventsRef,
    view: nav.view,
    visibleRange: nav.visibleRange,
    displayTimeZone: tz.displayTimeZone,
  });
  const draftBuilder = useDraftBuilder({
    ...draft,
    createEvent: p.createEvent,
    meetWith: people.meetWith,
    contacts: people.contacts,
    displayTimeZone: tz.displayTimeZone,
    takeDraft: p.takeDraft,
    onEventSelect: p.onEventSelect,
    announce: feedback.announce,
    hourCycle: p.hourCycle,
    locale: p.locale,
    setGroupSelection: selection.setGroupSelection,
    setSelectedEventId: selection.setSelectedEventId,
  });
  const draftActions = useDraftActions({
    ...draft,
    ...draftBuilder,
    createEvent: p.createEvent,
    meetWith: people.meetWith,
    contacts: people.contacts,
    displayTimeZone: tz.displayTimeZone,
    announce: feedback.announce,
    hourCycle: p.hourCycle,
    locale: p.locale,
    afterSeriesChange: seriesPending.afterSeriesChange,
    pendingSeriesChangeRef: seriesPending.pendingSeriesChangeRef,
    isWaitingDate: seriesPending.isWaitingDate,
    setEvents,
    eventsRef,
    onEventCreate: p.onEventCreate,
    recordHistory: feedback.recordHistory,
    selectEvent: selectionActions.selectEvent,
    setSelectedEventId: selection.setSelectedEventId,
  });
  const seriesMutations = useSeriesMutations({
    ...seriesPending,
    eventsRef,
    selectedEventId: selection.selectedEventId,
    setSelectedEventId: selection.setSelectedEventId,
    commitChanges: feedback.commitChanges,
    setHistory: feedback.setHistory,
    recordHistory: feedback.recordHistory,
    announce: feedback.announce,
    openNotice: feedback.openNotice,
    displayTimeZone: tz.displayTimeZone,
    hourCycle: p.hourCycle,
    locale: p.locale,
  });
  const seriesScope = useSeriesScopeDialog({
    ...seriesPending,
    ...seriesMutations,
    events,
    setSelectedEventId: selection.setSelectedEventId,
    setGroupSelection: selection.setGroupSelection,
    onEventSelect: p.onEventSelect,
    displayTimeZone: tz.displayTimeZone,
    hourCycle: p.hourCycle,
    locale: p.locale,
    calendars: p.calendars,
  });
  const edits = useCalendarEdits({
    eventsRef,
    displayTimeZone: tz.displayTimeZone,
    hourCycle: p.hourCycle,
    locale: p.locale,
    setEvents,
    commitChanges: feedback.commitChanges,
    onEventUpdate: p.onEventUpdate,
    recordHistory: feedback.recordHistory,
    groupStepsRef: feedback.groupStepsRef,
    announce: feedback.announce,
    draftStateRef: draft.draftStateRef,
    saveEventDraft: draft.saveEventDraft,
    ...seriesPending,
    ...seriesMutations,
    getActionGroup: selectionActions.getActionGroup,
  });
  return { draft, selectionActions, draftBuilder, draftActions, seriesMutations, seriesScope, edits };
}

type Interactions = ReturnType<typeof useCalendarInteractions>;

function useCalendarActionsAndDerived(p: ResolvedProps, base: BaseState, ix: Interactions) {
  const { events, eventsRef, tz, nav, feedback, selection, seriesPending } = base;
  const deletions = useCalendarDeletions({
    eventsRef,
    commitChanges: feedback.commitChanges,
    recordHistory: feedback.recordHistory,
    groupStepsRef: feedback.groupStepsRef,
    announce: feedback.announce,
    openNotice: feedback.openNotice,
    draftStateRef: ix.draft.draftStateRef,
    closeEventDraft: ix.draft.closeEventDraft,
    setSelectedEventId: selection.setSelectedEventId,
    setGroupSelection: selection.setGroupSelection,
    getActionGroup: ix.selectionActions.getActionGroup,
    ...seriesPending,
    applySeriesDelete: ix.seriesMutations.applySeriesDelete,
  });
  const copies = useCalendarCopies({
    eventsRef,
    displayTimeZone: tz.displayTimeZone,
    hourCycle: p.hourCycle,
    locale: p.locale,
    commitChanges: feedback.commitChanges,
    recordHistory: feedback.recordHistory,
    groupStepsRef: feedback.groupStepsRef,
    announce: feedback.announce,
    setSelectedEventIds: ix.selectionActions.setSelectedEventIds,
    selectEvent: ix.selectionActions.selectEvent,
    getActionGroup: ix.selectionActions.getActionGroup,
  });
  const clipboard = useCalendarClipboard({
    eventsRef,
    displayTimeZone: tz.displayTimeZone,
    view: nav.view,
    visibleRange: nav.visibleRange,
    currentDate: nav.currentDate,
    announce: feedback.announce,
    openNotice: feedback.openNotice,
    getActionGroup: ix.selectionActions.getActionGroup,
    afterSeriesChange: seriesPending.afterSeriesChange,
    ...deletions,
    ...copies,
  });
  const undoRedo = useCalendarUndoRedo({
    history: feedback.history,
    setHistory: feedback.setHistory,
    eventsRef,
    commitChanges: feedback.commitChanges,
    groupStepsRef: feedback.groupStepsRef,
    pendingSeriesChangeRef: seriesPending.pendingSeriesChangeRef,
    afterSeriesChange: seriesPending.afterSeriesChange,
    setSelectedEventIds: ix.selectionActions.setSelectedEventIds,
    selectEvent: ix.selectionActions.selectEvent,
    setSelectedEventId: selection.setSelectedEventId,
    announce: feedback.announce,
    shownNotice: feedback.shownNotice,
    canUndo: feedback.canUndo,
  });

  const displayEvents = React.useMemo(
    () =>
      tz.displayTimeZone
        ? events.map((event) => toDisplayEvent(event, tz.displayTimeZone))
        : events,
    [events, tz.displayTimeZone],
  );
  const storedSelectedEvent = React.useMemo(() => {
    if (selection.selectedEventId === null) return null;
    if (ix.draft.storedDraft) return ix.draft.storedDraft;
    const pending = seriesPending.pendingSeriesChange;
    if (
      pending?.action === "update" &&
      pending.before.id === selection.selectedEventId
    ) {
      return pending.after;
    }
    return findEventOrOccurrence(events, selection.selectedEventId);
  }, [events, selection.selectedEventId, seriesPending.pendingSeriesChange, ix.draft.storedDraft]);
  const selectedEvent = React.useMemo(
    () =>
      storedSelectedEvent &&
      toDisplayEvent(storedSelectedEvent, tz.displayTimeZone),
    [storedSelectedEvent, tz.displayTimeZone],
  );

  const pendingSwitchRef = React.useRef<ViewSwitchSnapshot | null>(null);
  const dateNav = useCalendarDateNavigation({
    ...nav,
    showWeekends: nav.viewSettings.showWeekends,
    displayTimeZone: tz.displayTimeZone,
    setSelectedEventId: selection.setSelectedEventId,
    pendingSwitchRef,
  });
  const syncActions = useCalendarViewSyncActions({
    ...nav,
    showWeekends: nav.viewSettings.showWeekends,
    displayTimeZone: tz.displayTimeZone,
    viewProp: p.view,
    numberOfDaysProp: p.numberOfDays,
    dateProp: p.date,
    startsOnToday: p.date === undefined && p.defaultDate === undefined,
    initialTime: p.initialDate.getTime(),
    onVisibleRangeChange: p.onVisibleRangeChange,
    pendingSwitchRef,
  });
  const viewControls = useCalendarViewControls({
    ...nav,
    displayTimeZone: tz.displayTimeZone,
    selectedEvent,
    setSelectedEventId: selection.setSelectedEventId,
    startEventDraft: ix.draftActions.startEventDraft,
    snapMinutes: p.snapMinutes,
    defaultEventDuration: p.defaultEventDuration,
    dayStartHour: p.dayStartHour,
    dayEndHour: p.dayEndHour,
  });
  const seriesNeighbors = useSeriesNeighbors({
    events,
    storedSelectedEvent,
    selectedEvent,
    displayTimeZone: tz.displayTimeZone,
    selectEvent: ix.selectionActions.selectEvent,
    view: nav.view,
    currentDate: nav.currentDate,
    displayMonth: nav.displayMonth,
    visibleDays: nav.visibleDays,
    goToPeriodOf: dateNav.goToPeriodOf,
  });

  return {
    deletions,
    copies,
    clipboard,
    undoRedo,
    displayEvents,
    selectedEvent,
    dateNav,
    syncActions,
    viewControls,
    seriesNeighbors,
  };
}

type ExtraState = ReturnType<typeof useCalendarActionsAndDerived>;

function useCalendarSecondaryContexts(
  p: ResolvedProps,
  base: BaseState,
  ix: Interactions,
  extra: ExtraState,
) {
  const { tz, nav, feedback, selection } = base;
  const drawnEvents = React.useMemo(
    () =>
      ix.draft.activeDraft && ix.draft.isDraftAnEvent
        ? [...extra.displayEvents, ix.draft.activeDraft]
        : extra.displayEvents,
    [extra.displayEvents, ix.draft.activeDraft, ix.draft.isDraftAnEvent],
  );
  const viewSync = React.useMemo<CalendarViewSyncValue>(
    () => ({
      reportView: extra.syncActions.reportView,
      reportVisibleDays: nav.setVisibleDays,
      reportDisplayMonth: nav.setDisplayMonth,
      closeEventPopover: ix.draftActions.closeEventPopover,
      reportPasteTarget: extra.clipboard.reportPasteTarget,
      drawEventDraft: ix.draftActions.drawEventDraft,
      drawnEvents,
      reportHourHeight: extra.viewControls.reportHourHeight,
    }),
    [
      extra.syncActions.reportView,
      extra.viewControls.reportHourHeight,
      extra.clipboard.reportPasteTarget,
      nav.setVisibleDays,
      nav.setDisplayMonth,
      ix.draftActions.closeEventPopover,
      ix.draftActions.drawEventDraft,
      drawnEvents,
    ],
  );

  const createdEvent =
    ix.draft.draftOriginId !== null &&
    ix.draft.draftOriginId === selection.selectedEventId
      ? extra.selectedEvent
      : null;
  const isDrawingDraft = ix.draft.activeDraftState?.isDrawing ?? false;
  const eventDraftValue = React.useMemo<CalendarEventDraftValue>(
    () => ({
      event: createdEvent,
      isDraft: ix.draft.activeDraft !== null,
      isTinted: ix.draft.activeDraft !== null && !ix.draft.isDraftAnEvent,
      isDrawing: isDrawingDraft,
      updateEvent: ix.edits.editEvent,
      updateEventDraft: ix.draftActions.updateEventDraft,
      closePopover: ix.draftActions.closeEventPopover,
      discard: ix.draftBuilder.discardEventDraft,
    }),
    [
      createdEvent,
      ix.draft.activeDraft,
      ix.draft.isDraftAnEvent,
      isDrawingDraft,
      ix.edits.editEvent,
      ix.draftActions.updateEventDraft,
      ix.draftActions.closeEventPopover,
      ix.draftBuilder.discardEventDraft,
    ],
  );

  const noticeValue = React.useMemo<CalendarNoticeValue>(
    () => ({
      notice: extra.undoRedo.notice,
      showNotice: feedback.showNotice,
      dismissNotice: feedback.dismissNotice,
    }),
    [extra.undoRedo.notice, feedback.showNotice, feedback.dismissNotice],
  );
  const renderSlots = React.useMemo<CalendarRenderSlots>(
    () => ({
      renderEventContent: p.renderEventContent,
      renderEventDetails: p.renderEventDetails,
    }),
    [p.renderEventContent, p.renderEventDetails],
  );
  const config = React.useMemo<CalendarConfig>(
    () => ({
      snapMinutes: Math.max(1, Math.round(p.snapMinutes)),
      defaultEventDuration: Math.max(1, Math.round(p.defaultEventDuration)),
      ...resolveDayHours(p.dayStartHour, p.dayEndHour),
      hourCycle: p.hourCycle,
      locale: p.locale,
      secondaryTimeZone: tz.knownSecondaryTimeZones[0],
      secondaryTimeZones: tz.knownSecondaryTimeZones,
      timeZone: tz.displayTimeZone,
      weekStartsOn: nav.weekStartsOn,
      calendars: p.calendars,
      eventColors: p.eventColors,
      contacts: p.contacts,
      rooms: p.rooms,
      conferenceProviders: p.conferenceProviders,
      locationSuggestions: p.locationSuggestions,
    }),
    [p, tz.knownSecondaryTimeZones, tz.displayTimeZone, nav.weekStartsOn],
  );

  return { viewSync, renderSlots, config, eventDraftValue, noticeValue };
}

export function useCalendarProviderModel(rawProps: CalendarStateProviderProps) {
  const p = useResolvedCalendarProps(rawProps);
  const base = useCalendarBaseState(p);
  const ix = useCalendarInteractions(p, base);
  const extra = useCalendarActionsAndDerived(p, base, ix);
  const { tz, people, nav, feedback, selection } = base;

  const value = React.useMemo<CalendarContextValue>(
    () => ({
      events: extra.displayEvents,
      view: nav.view,
      currentDate: nav.currentDate,
      weekStartsOn: nav.weekStartsOn,
      numberOfDays: nav.numberOfDays,
      hourHeight: nav.hourHeight,
      viewSettings: nav.viewSettings,
      visibleDays: nav.visibleDays,
      displayMonth: nav.displayMonth,
      visibleRange: nav.visibleRange,
      loading: p.loading,
      selectedEventId: selection.selectedEventId,
      selectedEventIds: selection.selectedEventIds,
      selectedEvent: extra.selectedEvent,
      previousInSeries: extra.seriesNeighbors.previousInSeries,
      nextInSeries: extra.seriesNeighbors.nextInSeries,
      showSeriesOccurrence: extra.seriesNeighbors.showSeriesOccurrence,
      timeZones: tz.timeZones,
      changeTimeZones: tz.changeTimeZones,
      travelTimeZone: tz.travelTimeZone,
      travelToTimeZone: tz.travelToTimeZone,
      highlightedDate: nav.highlightedDate,
      monthName: nav.monthName,
      year: nav.year,
      weekNumber: nav.weekNumber,
      ...extra.dateNav,
      setNumberOfDays: extra.syncActions.changeNumberOfDays,
      showDay: extra.syncActions.showDay,
      ...ix.selectionActions,
      eventDraft: ix.draft.activeDraft,
      startEventDraft: ix.draftActions.startEventDraft,
      updateEventDraft: ix.draftActions.updateEventDraft,
      addEventFromRange: ix.draftActions.addEventFromRange,
      ...ix.edits,
      setWeekStartsOn: extra.viewControls.changeWeekStartsOn,
      zoomHoursIn: extra.viewControls.zoomHoursIn,
      zoomHoursOut: extra.viewControls.zoomHoursOut,
      resetHourHeight: extra.viewControls.resetHourHeight,
      toggleWeekends: extra.viewControls.toggleWeekends,
      toggleDeclinedEvents: extra.viewControls.toggleDeclinedEvents,
      toggleWeekNumbers: extra.viewControls.toggleWeekNumbers,
      addEventAtNextSlot: extra.viewControls.addEventAtNextSlot,
      deleteEvent: extra.deletions.deleteEvent,
      duplicateEvent: extra.copies.duplicateEvent,
      copyEvent: extra.clipboard.copyEvent,
      cutEvent: extra.clipboard.cutEvent,
      pasteEvent: extra.clipboard.pasteEvent,
      undo: extra.undoRedo.undo,
      redo: extra.undoRedo.redo,
      canUndo: feedback.canUndo,
      canRedo: feedback.canRedo,
    }),
    [extra, nav, p.loading, selection, tz, ix, feedback.canUndo, feedback.canRedo],
  );

  const secondary = useCalendarSecondaryContexts(p, base, ix, extra);

  return {
    value,
    ...secondary,
    series: extra.seriesNeighbors.series,
    seriesScope: ix.seriesScope,
    eventActions: extra.clipboard.eventActions,
    pendingTitleFocusId: ix.draft.pendingTitleFocusId,
    clearTitleFocus: ix.draft.clearTitleFocus,
    people,
    selectedEventIds: selection.selectedEventIds,
    announcement: feedback.announcement,
  };
}
