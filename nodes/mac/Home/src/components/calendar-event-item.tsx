"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { useIsPast } from "@/hooks/use-now";
import { overAt } from "@/lib/whole-days";
import { EventDetailPopover } from "./event-detail-popover";
import { useCalendarPopoverBoundary } from "./calendar-popover-context";
import {
  EventContentSlot,
  useCalendarConfig,
  useCalendarEventDraft,
  useIsEventInSelection,
} from "./calendar-provider";
import { SeriesChangeDot } from "./event-series-scope-dialog";
import {
  EVENT_OVERLAP_PERCENT,
  formatTime,
  formatTimeRange,
  getEventLabel,
  isDeclinedByViewer,
  resolveEventColorStyle,
} from "@/lib/event-utils";
import type {
  CalendarEvent,
  CalendarEventItemProps,
  EventContentProps,
  EventDetailsTriggerProps,
  EventItemPopoverProps,
  PopoverAnchorRect,
} from "./week-view-types";
import { EventContextMenu } from "./event-context-menu";

/**
 * Outline of an event the viewer declined, as Notion Calendar draws it: a
 * dashed border on the page background, without the color fill or bar
 */
export const DECLINED_EVENT_OUTLINE_CLASS =
  "border border-dashed border-muted-foreground/50";

/** Title and time of an event the viewer declined: muted and struck through */
export const DECLINED_EVENT_TEXT_CLASS =
  "text-muted-foreground line-through dark:text-muted-foreground";

/**
 * Classes that paint with an event's color. They read `--event`,
 * `--event-bg` and `--event-border`, which the event's element sets with
 * `resolveEventColorStyle()` (or `getEventColorStyle()` for a color that
 * isn't an event's), so any color name your CSS backs with variables works,
 * not only the seven that ship.
 */
export const EVENT_COLOR_CLASSES = {
  bg: "bg-event-bg",
  bgHover: "hover:bg-event-bg/70",
  border: "bg-event-border",
  borderLine: "border-event-border",
  text: "text-event",
} as const;

/**
 * Positions a block from explicit start/end times (drag and resize
 * previews), clipped to the visible hours and measured from the grid's top
 * edge (`dayStartHour`)
 */
function computeOverrideStyle(
  positionedEvent: CalendarEventItemProps["positionedEvent"],
  hourHeight: number,
  overrideStart: Date,
  overrideEnd: Date,
  dayStartHour: number,
  dayEndHour: number,
) {
  const startMinutes =
    overrideStart.getHours() * 60 + overrideStart.getMinutes();
  let endMinutes = overrideEnd.getHours() * 60 + overrideEnd.getMinutes();
  // If end is midnight and on a different day than start, treat as 1440 (end of day)
  if (endMinutes === 0 && overrideEnd.getDate() !== overrideStart.getDate()) {
    endMinutes = 1440;
  }
  const visibleStart = dayStartHour * 60;
  const visibleEnd = dayEndHour * 60;
  const topMinutes =
    Math.min(Math.max(startMinutes, visibleStart), visibleEnd) - visibleStart;
  const bottomMinutes =
    Math.min(Math.max(endMinutes, visibleStart), visibleEnd) - visibleStart;
  const topPx = (topMinutes / 60) * hourHeight;
  const heightPx = ((bottomMinutes - topMinutes) / 60) * hourHeight;

  return {
    top: `${topPx}px`,
    height: `${heightPx}px`,
    left: `${positionedEvent.left}%`,
    width: `${positionedEvent.width}%`,
    minHeight: "20px",
  };
}

const RESIZE_HOTZONE_PX = 8;
/**
 * An event drawn shorter than this only moves; its details change its end.
 * 45 minutes are 36px at the usual zoom
 */
const MIN_RESIZE_HEIGHT_PX = 37;

/**
 * The edge a press `offsetY` below the top of an event `height` tall
 * stretches, or `null` when it moves the event. The edges never take more
 * than a third of it, so moving stays the easy thing at every length and zoom
 */
function getPressedEdge(offsetY: number, height: number) {
  if (height < MIN_RESIZE_HEIGHT_PX) return null;
  const zone = Math.min(RESIZE_HOTZONE_PX, height / 6);
  if (offsetY <= zone) return "top";
  return offsetY >= height - zone ? "bottom" : null;
}

/**
 * Keyboard focus ring for events: a border on an `::after` overlay, painted
 * above the event's absolutely positioned background layers (which cover an
 * outline) and inside its box (so clipping and neighbors don't hide it).
 * Shown only for keyboard focus (`focus-visible`), never on click. The
 * event must be positioned.
 */
export const EVENT_FOCUS_RING_CLASS =
  "focus-visible:after:pointer-events-none focus-visible:after:absolute focus-visible:after:inset-0 focus-visible:after:rounded-[inherit] focus-visible:after:border-2 focus-visible:after:border-ring";

/** Height from which an event shows its time under its title */
const EVENT_TIME_MIN_HEIGHT = 40;

/** Height from which an event without room for its time shows two lines of title */
const EVENT_TWO_LINE_MIN_HEIGHT = 32;

/** The words of an event `height` pixels tall. A time that doesn't fit whole under the title wraps out of sight */
const getTimeGridTextClass = (height: number) =>
  cn(
    "relative flex h-full overflow-hidden pl-1",
    height < EVENT_TIME_MIN_HEIGHT
      ? "items-center"
      : "flex-col flex-wrap content-start",
  );

/** Its title: whole lines only, ending in "…" when there are more words than room */
const getTimeGridTitleProps = (height: number, className: string) => {
  const lines =
    height < EVENT_TWO_LINE_MIN_HEIGHT
      ? 1
      : height < EVENT_TIME_MIN_HEIGHT
        ? 2
        : Math.floor((height - 8) / 15);
  return {
    className: cn(
      "w-full text-small leading-tight font-medium",
      lines === 1 ? "truncate" : "line-clamp-2 break-words",
      className,
    ),
    style: lines > 1 ? { WebkitLineClamp: lines } : undefined,
  };
};

/** Its time, on one line */
const TIME_GRID_TIME_CLASS = "w-full truncate text-small leading-tight";

/**
 * Box for custom `renderEventContent` output in a time-grid block: above the
 * background layers, filling the block, inset like the default text
 */
const TIME_GRID_SLOT_CLASS = "relative h-full min-w-0 overflow-hidden pl-1";

interface EventDetailsTriggerOptions {
  /** Whether the event opens its details in a popover at all */
  showEventPopover: boolean;
  /** Whether the event's details popover is open */
  showPopover: boolean;
  /** The popover panel's id */
  detailsId: string;
}

/**
 * ARIA for an event element that opens the event's details in a popover:
 * what it opens, whether that is open now, and the panel it controls.
 */
export function getEventDetailsTriggerProps({
  showEventPopover,
  showPopover,
  detailsId,
}: EventDetailsTriggerOptions): EventDetailsTriggerProps {
  if (!showEventPopover) return {};
  return {
    "aria-haspopup": "dialog",
    "aria-expanded": showPopover,
    "aria-controls": showPopover ? detailsId : undefined,
  };
}

interface EventDetailsToggleOptions {
  /** Whether the event's details popover is open */
  showPopover: boolean;
  /** Whether the event opens its details in a popover at all */
  showEventPopover: boolean;
  close: () => void;
}

/**
 * An event opens and closes its details popover. Gives the event element the
 * popup's ARIA and keeps its click a toggle: a mouse press selects the event,
 * and so opens the details, before its click arrives, so the click closes
 * them only when they were already open at the press.
 */
function useEventDetailsToggle({
  showPopover,
  showEventPopover,
  close,
}: EventDetailsToggleOptions) {
  const detailsId = React.useId();
  /** Whether the details were open when the current press began */
  const openOnPressRef = React.useRef<boolean | null>(null);

  return {
    detailsId,
    /** For the event element, which opens the details, a dialog */
    triggerProps: getEventDetailsTriggerProps({
      showEventPopover,
      showPopover,
      detailsId,
    }),
    /** Call when a press on the event begins */
    notePress() {
      openOnPressRef.current = showPopover;
    },
    /** Call from the event's click, after it selected the event */
    closeIfToggled() {
      // A click with no press before it (assistive technology) toggles too
      const wasOpen = openOnPressRef.current ?? showPopover;
      openOnPressRef.current = null;
      if (wasOpen && showPopover) close();
    },
  };
}

function useEventItem(
  event: CalendarEvent,
  {
    isPast: isPastProp,
    isSelected: isSelectedProp,
    dragVariant = "default",
    onClick,
    onEventChange,
    onContextMenuOpenChange,
    showEventPopover,
    onEventPopoverExpand,
    onEventPopoverClose,
  }: CalendarEventItemProps | AllDayEventItemProps,
) {
  // One of several selected events looks selected but opens no details.
  // Drag and resize copies keep their own look
  const isInSelection =
    useIsEventInSelection(event.id) && dragVariant === "default";
  const isSelected = isSelectedProp || isInSelection;
  const config = useCalendarConfig();
  const colorStyle = resolveEventColorStyle(event, config.calendars);
  /** Declined by the viewer: an outline only, struck-through text */
  const isDeclined = isDeclinedByViewer(event);
  const showsDeclined = isDeclined && !isSelected;
  // `false` on the server and during hydration, so the markup matches
  const endIsPast = useIsPast(overAt(event), config.timeZone);
  const eventIsPast = isPastProp ?? endIsPast;
  const { view, boundaryRight, headerBottom } = useCalendarPopoverBoundary();
  const isDayView = view === "day";

  /** Ref to the event button element, used to measure its viewport rect. */
  const eventRef = React.useRef<HTMLDivElement>(null);

  const showPopover = isSelectedProp && showEventPopover;
  // The event being created keeps its details in the view's own popover
  // (EventDraftPopover), which stays open while the draft is saved. This
  // element still toggles them.
  const { event: createdEvent } = useCalendarEventDraft();
  const rendersPopover = showPopover && createdEvent?.id !== event.id;
  const detailsToggle = useEventDetailsToggle({
    showPopover: showPopover ?? false,
    showEventPopover: showEventPopover ?? false,
    close: () => onEventPopoverClose?.(event.id),
  });

  const [contextMenu, setContextMenu] = React.useState<{
    x: number;
    y: number;
  } | null>(null);

  const closeContextMenu = React.useCallback(() => {
    setContextMenu(null);
    onContextMenuOpenChange?.(false);
  }, [onContextMenuOpenChange]);

  function handleClick(e: React.MouseEvent) {
    e.stopPropagation();
    onClick?.(event);
    detailsToggle.closeIfToggled();
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    onClick?.(event);
  }

  function handleContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY });
    onContextMenuOpenChange?.(true);
  }

  function renderWithPopovers(
    eventElement: React.ReactElement,
    dayViewAnchor: PopoverAnchorRect,
    align?: "start",
  ) {
    return (
      <>
        {eventElement}
        {rendersPopover && (
          <EventDetailPopover
            event={event}
            id={detailsToggle.detailsId}
            anchor={isDayView ? dayViewAnchor : eventRef}
            triggerRef={eventRef}
            onEventChange={onEventChange}
            onClose={() => onEventPopoverClose?.(event.id)}
            onExpand={onEventPopoverExpand}
            side={isDayView ? "left" : "right"}
            align={align}
            collisionPaddingTop={isDayView ? headerBottom : undefined}
          />
        )}
        {contextMenu && (
          <EventContextMenu
            event={event}
            position={contextMenu}
            onClose={closeContextMenu}
            onEventChange={onEventChange}
          />
        )}
      </>
    );
  }

  return {
    config,
    view,
    boundaryRight,
    isDayView,
    eventRef,
    showPopover,
    detailsToggle,
    isSelected,
    isDeclined,
    showsDeclined,
    eventIsPast,
    colorStyle,
    onClick: handleClick,
    onKeyDown: handleKeyDown,
    onContextMenu: handleContextMenu,
    renderWithPopovers,
  };
}

type EventItem = ReturnType<typeof useEventItem>;

function useTimeGridAnchor({ eventRef, showPopover, isDayView, boundaryRight }: EventItem) {
  /**
   * Viewport-relative top & height of the event element.
   * Used to vertically align the day-view popover anchor with the event
   * so the popover appears beside the event rather than at a fixed position.
   */
  const [anchorRect, setAnchorRect] = React.useState<{
    top: number;
    height: number;
  } | null>(null);

  // Measure the event element's viewport position when the popover opens in
  // day view. useLayoutEffect ensures the measurement happens before paint so
  // the popover anchor is positioned correctly on first frame.
  React.useLayoutEffect(() => {
    if (!showPopover || !isDayView || !eventRef.current) {
      setAnchorRect(null);
      return;
    }
    const rect = eventRef.current.getBoundingClientRect();
    setAnchorRect({ top: rect.top, height: rect.height });
  }, [showPopover, isDayView, eventRef]);

  /**
   * In day view the event spans the full grid width, so there is no room for
   * the popover beside it. Anchor it to a zero-width line at the RIGHT edge
   * of the calendar boundary, level with the event, and open it leftward
   * (side="left") — matching Notion Calendar.
   */
  return React.useMemo<PopoverAnchorRect>(
    () => ({
      getBoundingClientRect: () =>
        new DOMRect(
          boundaryRight,
          anchorRect?.top ?? 0,
          0,
          anchorRect?.height ?? 0,
        ),
    }),
    [boundaryRight, anchorRect],
  );
}

function getTimeGridLayout(
  { positionedEvent, hourHeight, overrideStart, overrideEnd, dragVariant, isResizing = false }: CalendarEventItemProps,
  { config, isSelected, eventIsPast, view }: EventItem,
) {
  const { event } = positionedEvent;
  const { dayStartHour, dayEndHour, hourCycle, locale } = config;
  const displayStart = overrideStart ?? event.start;
  const displayEnd = overrideEnd ?? event.end;

  const displayEvent: CalendarEvent =
    overrideStart && overrideEnd
      ? { ...event, start: displayStart, end: displayEnd }
      : event;

  const defaultStyle = {
    top: `${positionedEvent.top}%`,
    height: `${positionedEvent.height}%`,
    left: `${positionedEvent.left}%`,
    width: `${positionedEvent.width}%`,
    minHeight: "20px",
    zIndex: isSelected ? 20 : positionedEvent.column,
  };

  const posStyle =
    overrideStart && overrideEnd
      ? computeOverrideStyle(
          positionedEvent,
          hourHeight,
          overrideStart,
          overrideEnd,
          dayStartHour,
          dayEndHour,
        )
      : defaultStyle;

  const heightInPixels =
    overrideStart && overrideEnd
      ? Number.parseFloat(String(posStyle.height))
      : (positionedEvent.height / 100) *
        (dayEndHour - dayStartHour) *
        hourHeight;
  const isCompact = heightInPixels < EVENT_TIME_MIN_HEIGHT;
  /**
   * A resize preview drawn next to the real event (its anchor or another
   * day's segment), not an event the user can focus
   */
  const isPreview = isResizing || Boolean(overrideStart && overrideEnd);
  const timeRangeLabel = formatTimeRange(
    displayEvent.start,
    displayEvent.end,
    hourCycle,
    locale,
  );

  const contentProps: EventContentProps = {
    event: displayEvent,
    view,
    placement: "time-grid",
    isSelected: isSelected ?? false,
    isPast: eventIsPast,
    isDragging: dragVariant === "dragging",
    isResizing,
    isCompact,
    timeLabel: timeRangeLabel,
  };

  return { defaultStyle, posStyle, heightInPixels, isPreview, displayStart, displayEnd, contentProps };
}

type TimeGridLayout = ReturnType<typeof getTimeGridLayout>;

function getEventTextClasses(
  { isSelected, isDeclined, showsDeclined, eventIsPast }: EventItem,
  placement: "time-grid" | "all-day",
) {
  const styles = EVENT_COLOR_CLASSES;
  return {
    title: cn(
      isSelected
        ? "text-event-foreground dark:text-event-foreground"
        : cn(styles.text, "dark:text-event-foreground/80", eventIsPast && "opacity-60"),
      isDeclined && "line-through",
      showsDeclined && DECLINED_EVENT_TEXT_CLASS,
    ),
    time: cn(
      isSelected
        ? "text-event-foreground dark:text-event-foreground"
        : cn(
            styles.text,
            "dark:text-event-foreground dark:mix-blend-overlay",
            eventIsPast && (placement === "time-grid" ? "opacity-60 dark:opacity-100" : "opacity-60"),
          ),
      isDeclined && "line-through",
      showsDeclined && cn(DECLINED_EVENT_TEXT_CLASS, "dark:mix-blend-normal"),
    ),
  };
}

function renderTimeGridContent(
  contentProps: EventContentProps,
  height: number,
  title: string | false,
  time: string | null,
  classes: { title: string; time: string },
) {
  return (
    <EventContentSlot
      {...contentProps}
      className={TIME_GRID_SLOT_CLASS}
      fallback={
        <div className={getTimeGridTextClass(height)}>
          <span {...getTimeGridTitleProps(height, classes.title)}>
            <SeriesChangeDot eventId={contentProps.event.id} />
            {title}
          </span>
          {time !== null && (
            <span className={cn(TIME_GRID_TIME_CLASS, classes.time)}>{time}</span>
          )}
        </div>
      }
    />
  );
}

function renderTimeGridDrag(
  { positionedEvent, hourHeight, fixedHeight, fixedWidth, cursorX, cursorY, className, dragVariant }: CalendarEventItemProps,
  { config, colorStyle }: EventItem,
  { defaultStyle, posStyle, heightInPixels, displayStart, displayEnd, contentProps }: TimeGridLayout,
) {
  const { event } = positionedEvent;
  const { hourCycle, locale } = config;
  const styles = EVENT_COLOR_CLASSES;
  const { isCompact } = contentProps;
  if (dragVariant === "placeholder") {
    return (
      <div
        aria-hidden
        className={cn(
          "absolute rounded-sm pointer-events-none border-2",
          styles.borderLine,
          className,
        )}
        style={{
          ...colorStyle,
          ...posStyle,
          left: "0%",
          width: "100%",
          zIndex: 25,
        }}
      />
    );
  }

  const isGhost = dragVariant === "ghost";
  const durationMinutes = (displayEnd.getTime() - displayStart.getTime()) / 60000;
  const heightPx = isGhost
    ? heightInPixels
    : fixedHeight ?? (durationMinutes / 60) * hourHeight;
  const useFixed = cursorX != null && cursorY != null;
  const style: React.CSSProperties = isGhost
    ? { ...colorStyle, ...defaultStyle, zIndex: 15 }
    : useFixed
      ? {
          ...colorStyle,
          position: "fixed",
          top: `${cursorY}px`,
          left: `${cursorX}px`,
          height: `${heightPx}px`,
          width: fixedWidth != null ? `${fixedWidth}px` : "200px",
          minHeight: "20px",
          zIndex: 30,
        }
      : {
          ...colorStyle,
          top: posStyle.top,
          height: `${heightPx}px`,
          left: `${positionedEvent.left}%`,
          width: `${positionedEvent.width}%`,
          minHeight: "20px",
          zIndex: 30,
        };

  const foreground = "text-event-foreground dark:text-event-foreground";
  return (
    <div
      tabIndex={isGhost ? undefined : -1}
      aria-hidden
      className={
        isGhost
          ? cn(
              "absolute rounded-sm pr-1 pl-2 pointer-events-none opacity-30 overflow-hidden",
              isCompact ? "py-0" : "py-1",
              className,
            )
          : cn(
              "absolute rounded-sm pr-1 pl-2",
              heightPx < EVENT_TIME_MIN_HEIGHT ? "py-0" : "py-1",
              "pointer-events-none cursor-grabbing",
              "overflow-hidden select-none opacity-80 shadow-lg",
              className,
            )
      }
      style={style}
    >
      <div className="absolute inset-0 rounded-sm bg-background" />
      <div className={cn("absolute inset-0 rounded-sm", styles.bg)} />
      <div
        className={cn(
          "absolute left-0 top-0 bottom-0 w-[4px] rounded-l-md dark:bg-event-foreground dark:mix-blend-overlay",
          styles.border,
        )}
      />
      {isGhost
        ? renderTimeGridContent(
            contentProps,
            heightPx,
            event.title,
            isCompact ? null : formatTimeRange(event.start, event.end, hourCycle, locale),
            {
              title: cn(styles.text, "dark:text-event-foreground/80"),
              time: cn(styles.text, "dark:text-event-foreground dark:mix-blend-overlay"),
            },
          )
        : renderTimeGridContent(
            { ...contentProps, isCompact: heightPx < EVENT_TIME_MIN_HEIGHT },
            heightPx,
            event.title,
            heightPx >= EVENT_TIME_MIN_HEIGHT ? contentProps.timeLabel : null,
            { title: foreground, time: foreground },
          )}
    </div>
  );
}

export function CalendarEventItem(props: CalendarEventItemProps) {
  const { positionedEvent, dragVariant = "default", onDragPointerDown, onResizePointerDown, className } = props;
  const { event, segmentPosition = "full" } = positionedEvent;
  const item = useEventItem(event, props);
  const dayViewAnchor = useTimeGridAnchor(item);
  const layout = getTimeGridLayout(props, item);
  if (dragVariant !== "default") return renderTimeGridDrag(props, item, layout);

  const { eventRef, detailsToggle, isSelected, isDeclined, showsDeclined, colorStyle, eventIsPast } = item;
  const { hourCycle, locale } = item.config;
  const { isPreview, contentProps, heightInPixels, posStyle } = layout;
  const { isCompact } = contentProps;
  const styles = EVENT_COLOR_CLASSES;
  const hasTopRounding =
    segmentPosition === "start" || segmentPosition === "full";
  const hasBottomRounding =
    segmentPosition === "end" || segmentPosition === "full";

  /** The edge a press here stretches: only one this piece of the event ends at */
  function getResizeEdge(e: React.MouseEvent<HTMLElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const edge = getPressedEdge(e.clientY - rect.top, rect.height);
    if (edge === "top") return hasTopRounding ? edge : null;
    return hasBottomRounding ? edge : null;
  }

  function handleMouseMove(e: React.MouseEvent<HTMLElement>) {
    if (getResizeEdge(e)) {
      e.currentTarget.style.setProperty("--cursor", "row-resize");
      return;
    }
    e.currentTarget.style.removeProperty("--cursor");
  }

  function handlePointerDown(e: React.PointerEvent<HTMLElement>) {
    e.stopPropagation();
    detailsToggle.notePress();

    const edge = getResizeEdge(e);
    if (edge) {
      onResizePointerDown?.(e, event, edge);
      return;
    }

    onDragPointerDown?.(e, event);
  }

  // An untitled event shows its time in the title's place, as in Notion
  // Calendar: the start alone on a short block
  const title = event.title.trim() !== ""
    ? event.title
    : isCompact && formatTime(contentProps.event.start, hourCycle, locale);
  const eventElement = (
    <div
      ref={eventRef}
      role="button"
      tabIndex={isPreview ? -1 : 0}
      aria-hidden={isPreview || undefined}
      aria-label={getEventLabel(event, hourCycle, locale)}
      aria-pressed={isSelected ?? false}
      {...(!isPreview && detailsToggle.triggerProps)}
      data-event-id={isPreview ? undefined : event.id}
      onPointerDown={handlePointerDown}
      onMouseMove={handleMouseMove}
      onClick={item.onClick}
      onKeyDown={item.onKeyDown}
      onContextMenu={item.onContextMenu}
      className={cn(
        "absolute pr-1 pl-2",
        isCompact ? "py-0" : "py-1",
        hasTopRounding && "rounded-t-md",
        hasBottomRounding && "rounded-b-md",
        "cursor-default hover:z-10 focus:outline-none",
        EVENT_FOCUS_RING_CLASS,
        "overflow-hidden select-none",
        showsDeclined && DECLINED_EVENT_OUTLINE_CLASS,
        isSelected && "z-20",
        className,
      )}
      style={{
        ...colorStyle,
        ...posStyle,
        // Its words stop where the next event is drawn over it
        ...(positionedEvent.column < positionedEvent.totalColumns - 1 && {
          paddingRight: `${EVENT_OVERLAP_PERCENT}%`,
        }),
        zIndex: isSelected ? 20 : positionedEvent.column,
      }}
    >
      {/* Solid background layer to prevent transparency bleed-through */}
      <div
        className={cn(
          "absolute inset-0 bg-background",
          hasTopRounding && "rounded-t-md",
          hasBottomRounding && "rounded-b-md",
        )}
      />

      {/* Colored background layer - uses border color when selected, none when declined */}
      {!showsDeclined && (
        <div
          className={cn(
            "absolute inset-0",
            hasTopRounding && "rounded-t-md",
            hasBottomRounding && "rounded-b-md",
            isSelected ? styles.border : styles.bg,
            eventIsPast && !isSelected && "opacity-60",
          )}
        />
      )}

      {/* Left border - hidden when selected (merges with bg) or declined */}
      {!isSelected && !isDeclined && (
        <div
          className={cn(
            "absolute left-0 top-0 bottom-0 w-[4px] dark:bg-event-foreground dark:mix-blend-overlay",
            hasTopRounding && "rounded-tl-md",
            hasBottomRounding && "rounded-bl-md",
            styles.border,
            eventIsPast && "opacity-60",
          )}
        />
      )}
      {renderTimeGridContent(
        contentProps,
        heightInPixels,
        title,
        isCompact ? null : contentProps.timeLabel,
        getEventTextClasses(item, "time-grid"),
      )}
    </div>
  );

  return item.renderWithPopovers(eventElement, dayViewAnchor);
}

/** Drag visual variant for all-day events */
export type AllDayDragVariant = "ghost" | "placeholder" | "dragging";

export interface AllDayEventItemProps extends EventItemPopoverProps {
  event: CalendarEvent;
  /** Overrides whether the event renders as past (defaults to `useIsPast`) */
  isPast?: boolean;
  isSelected?: boolean;
  onClick?: (event: CalendarEvent) => void;
  className?: string;
  /** For multi-day events: position info */
  spanStart?: boolean;
  spanEnd?: boolean;
  /** Pointerdown handler to initiate horizontal resize or drag */
  onResizePointerDown?: (
    e: React.PointerEvent<HTMLElement>,
    event: CalendarEvent,
    edge: "left" | "right" | "move",
  ) => void;
  /** Callback when an event is changed (e.g. color change from context menu) */
  onEventChange?: (event: CalendarEvent) => void;
  /** Callback when context menu open state changes */
  onContextMenuOpenChange?: (open: boolean) => void;
  /**
   * Percentage of the event's width that is hidden off-screen to the left.
   * Used in day view to offset the title into the visible area so multi-day
   * events always show their title \u2014 \u201csticky title\u201d effect.
   */
  titleOffsetPercent?: number;
  /** Visual variant during drag operations */
  dragVariant?: AllDayDragVariant;
  /** Whether the event's edges are being dragged (passed to `renderEventContent`) */
  isResizing?: boolean;
}

const ALL_DAY_RESIZE_HOTZONE_PX = 6;

/**
 * Box for custom `renderEventContent` output in an all-day bar: above the
 * background layers, filling the bar (`pl-1` is added beside the left accent)
 */
const ALL_DAY_SLOT_CLASS =
  "relative flex h-full min-w-0 flex-1 items-center overflow-hidden";

function renderAllDayDrag(
  { spanStart = true, spanEnd = true, className, dragVariant, event }: AllDayEventItemProps,
  colorStyle: React.CSSProperties,
  contentProps: EventContentProps,
  slotClassName: string,
) {
  const styles = EVENT_COLOR_CLASSES;
  // Placeholder: border-only outline at target position
  if (dragVariant === "placeholder") {
    return (
      <div
        aria-hidden
        className={cn(
          "relative h-6 pointer-events-none border-2 rounded-sm",
          styles.borderLine,
          className,
        )}
        style={colorStyle}
      />
    );
  }

  const content = (
    <EventContentSlot
      {...contentProps}
      className={slotClassName}
      fallback={
        <span
          className={cn(
            "relative min-w-0 truncate font-medium text-small leading-tight",
            (dragVariant === "dragging" || spanStart) && "pl-1",
            styles.text,
            "dark:text-event-foreground/80",
          )}
        >
          <SeriesChangeDot eventId={event.id} />
          {event.title}
        </span>
      }
    />
  );

  if (dragVariant === "ghost") {
    const rounding = cn(spanStart && "rounded-l-md", spanEnd && "rounded-r-md");
    return (
      <div
        aria-hidden
        className={cn(
          "relative h-6 px-2 py-0.5 pointer-events-none opacity-30",
          "overflow-hidden select-none flex items-center gap-1",
          rounding,
          className,
        )}
        style={colorStyle}
      >
        <div className={cn("absolute inset-0 bg-background", rounding)} />
        <div className={cn("absolute inset-0", styles.bg, rounding)} />
        {spanStart && (
          <div
            className={cn(
              "absolute left-0 top-0 bottom-0 w-[4px] dark:bg-event-foreground dark:mix-blend-overlay",
              "rounded-l-md",
              styles.border,
            )}
          />
        )}
        {content}
      </div>
    );
  }

  return (
    <div
      aria-hidden
      className={cn(
        "h-6 px-2 py-0.5 pointer-events-none cursor-grabbing",
        "overflow-hidden select-none flex items-center gap-1",
        "rounded-sm opacity-80 shadow-lg",
        className,
      )}
      style={colorStyle}
    >
      <div className="absolute inset-0 rounded-sm bg-background" />
      <div className={cn("absolute inset-0 rounded-sm", styles.bg)} />
      <div
        className={cn(
          "absolute left-0 top-0 bottom-0 w-[4px] rounded-l-md dark:bg-event-foreground dark:mix-blend-overlay",
          styles.border,
        )}
      />
      {content}
    </div>
  );
}

function getAllDayPointerHandlers(
  { event, spanStart = true, spanEnd = true, onResizePointerDown }: AllDayEventItemProps,
  notePress: () => void,
) {
  function getEdge(e: React.MouseEvent<HTMLElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    if (spanStart && offsetX <= ALL_DAY_RESIZE_HOTZONE_PX) return "left";
    if (spanEnd && offsetX >= rect.width - ALL_DAY_RESIZE_HOTZONE_PX) return "right";
    return "move";
  }

  return {
    onMouseMove(e: React.MouseEvent<HTMLElement>) {
      if (getEdge(e) !== "move") {
        e.currentTarget.style.setProperty("--cursor", "col-resize");
        return;
      }
      e.currentTarget.style.removeProperty("--cursor");
    },
    onPointerDown(e: React.PointerEvent<HTMLElement>) {
      notePress();
      if (!onResizePointerDown) return;
      const edge = getEdge(e);
      e.stopPropagation();
      onResizePointerDown(e, event, edge);
    },
  };
}

function renderAllDayContent(
  contentProps: EventContentProps,
  item: EventItem,
  spanStart: boolean,
  slotClassName: string,
  hasStartTime: boolean,
) {
  const { event, timeLabel } = contentProps;
  const classes = getEventTextClasses(item, "all-day");
  return (
    <EventContentSlot
      {...contentProps}
      className={slotClassName}
      fallback={
        <>
          <span
            className={cn(
              "relative min-w-0 truncate font-medium text-small leading-tight",
              spanStart && "pl-1",
              classes.title,
            )}
          >
            <SeriesChangeDot eventId={event.id} />
            {event.title}
          </span>
          {hasStartTime && (
            <span className={cn("relative text-small leading-tight whitespace-nowrap shrink-0", classes.time)}>
              {timeLabel}
            </span>
          )}
        </>
      }
    />
  );
}

export function AllDayEventItem(props: AllDayEventItemProps) {
  const {
    event, className, spanStart = true, spanEnd = true, titleOffsetPercent = 0, dragVariant, isResizing = false,
  } = props;
  const item = useEventItem(event, props);
  const {
    view, eventRef, detailsToggle, isSelected, eventIsPast, isDeclined, showsDeclined, colorStyle, boundaryRight,
  } = item;
  const { hourCycle, locale } = item.config;
  const styles = EVENT_COLOR_CLASSES;
  /**
   * In day view, all-day events span the full width. Anchor the popover to
   * the calendar boundary's right edge (a zero-width line the height of the
   * viewport) so it always appears at the visible right edge — even when the
   * event wrapper extends into off-screen buffer days.
   */
  const dayViewAnchor = React.useMemo<PopoverAnchorRect>(
    () => ({
      getBoundingClientRect: () =>
        new DOMRect(boundaryRight, 0, 0, window.innerHeight),
    }),
    [boundaryRight],
  );

  // Check if event has a specific start time (not midnight)
  const hasStartTime =
    event.start.getHours() !== 0 || event.start.getMinutes() !== 0;
  // "8:45 AM" / "4 PM", or "08:45" / "16:00" on a 24-hour clock
  const startTimeLabel = hasStartTime
    ? formatTime(event.start, hourCycle, locale)
    : "";

  const contentProps: EventContentProps = {
    event,
    view,
    placement: "all-day",
    isSelected: isSelected ?? false,
    isPast: eventIsPast,
    isDragging: dragVariant === "dragging",
    isResizing,
    isCompact: true,
    timeLabel: startTimeLabel,
  };
  const slotClassName = cn(ALL_DAY_SLOT_CLASS, spanStart && "pl-1");

  if (dragVariant) return renderAllDayDrag(props, colorStyle, contentProps, slotClassName);

  const eventElement = (
    <div
      ref={eventRef}
      role="button"
      tabIndex={0}
      aria-label={getEventLabel(event, hourCycle, locale)}
      aria-pressed={isSelected ?? false}
      {...detailsToggle.triggerProps}
      data-event-id={event.id}
      onClick={item.onClick}
      onKeyDown={item.onKeyDown}
      onContextMenu={item.onContextMenu}
      {...getAllDayPointerHandlers(props, detailsToggle.notePress)}
      className={cn(
        "relative h-6 px-2 py-0.5 cursor-default",
        "hover:z-10 focus:outline-none",
        EVENT_FOCUS_RING_CLASS,
        "overflow-hidden select-none flex items-center gap-1",
        spanStart && "rounded-l-md",
        spanEnd && "rounded-r-md",
        showsDeclined && DECLINED_EVENT_OUTLINE_CLASS,
        showsDeclined && !spanStart && "border-l-0",
        showsDeclined && !spanEnd && "border-r-0",
        isSelected && "z-20",
        className,
      )}
      style={
        titleOffsetPercent > 0
          ? { ...colorStyle, paddingLeft: `${titleOffsetPercent}%` }
          : colorStyle
      }
    >
      {/* Solid background layer to prevent transparency bleed-through */}
      <div
        className={cn(
          "absolute inset-0 bg-background",
          spanStart && "rounded-l-md",
          spanEnd && "rounded-r-md",
        )}
      />

      {/* Colored background layer - uses border color when selected, none when declined */}
      {!showsDeclined && (
        <div
          className={cn(
            "absolute inset-0",
            isSelected ? styles.border : styles.bg,
            spanStart && "rounded-l-md",
            spanEnd && "rounded-r-md",
            eventIsPast && !isSelected && "opacity-60",
          )}
        />
      )}

      {/* Left border - hidden when selected (merges with bg) or declined */}
      {spanStart && !isSelected && !isDeclined && (
        <div
          className={cn(
            "absolute left-0 top-0 bottom-0 w-[4px] dark:bg-event-foreground dark:mix-blend-overlay",
            spanStart && "rounded-l-md",
            styles.border,
            eventIsPast && "opacity-60",
          )}
        />
      )}
      {renderAllDayContent(contentProps, item, spanStart, slotClassName, hasStartTime)}
    </div>
  );

  return item.renderWithPopovers(eventElement, dayViewAnchor, "start");
}
