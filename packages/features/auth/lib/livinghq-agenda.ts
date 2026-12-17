/**
 * The agenda a LivingHQ control plane asks for, so the Office's Calendar panel and the
 * browser extension's Meetings tab show what this Calendar knows: the person's Cal.diy
 * bookings, plus the events of the calendars they connected here (Google, Outlook, …).
 *
 * The pass (audience `livinghq-calendar/agenda`) names one person of one organisation,
 * and the route hands back only that person's own agenda — titles included, because the
 * only reader is the owner, in their own office.
 *
 * Everything here is pure: the route brings the bookings and the busy times.
 */

export const AGENDA_AUDIENCE = "livinghq-calendar/agenda";

/** How far ahead an agenda may reach, and how many events it may carry. */
export const MAX_AGENDA_DAYS = 14;
export const MAX_AGENDA_EVENTS = 100;
/** Two events this close at both ends are the same meeting seen twice. */
const SAME_EVENT_MS = 2 * 60 * 1000;

export interface AgendaEvent {
  id: string;
  title: string;
  /** Epoch ms. */
  start: number;
  end: number | null;
  /** Where the meeting happens, else where to read it. */
  url: string | null;
  /** A booking made here, or an event from a calendar they connected. */
  source: "booking" | "calendar";
}

export interface BookingRow {
  uid: string;
  title: string | null;
  startTime: Date | string;
  endTime: Date | string | null;
  location: string | null;
  metadata: unknown;
}

export interface BusyRow {
  start: Date | string;
  end: Date | string | null;
  title?: string | null;
  source?: string | null;
}

const ms = (v: Date | string | null | undefined): number => {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") return Date.parse(v);
  return NaN;
};

/** Only a web link, never javascript: or data:. */
export const webUrl = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? v : null;
  } catch {
    return null;
  }
};

const clean = (v: unknown, fallback: string): string => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, 200) : fallback;
};

/** Their bookings here. The join link if there is one, else the booking's own page. */
export function shapeBookings(rows: BookingRow[], webappUrl: string, now = Date.now()): AgendaEvent[] {
  const out: AgendaEvent[] = [];
  for (const b of rows) {
    const start = ms(b.startTime);
    if (!Number.isFinite(start)) continue;
    const end = ms(b.endTime);
    const over = Number.isFinite(end) ? end <= now : start <= now;
    if (over) continue;
    const meta = b.metadata && typeof b.metadata === "object" ? (b.metadata as Record<string, unknown>) : {};
    out.push({
      id: `booking:${b.uid}`,
      title: clean(b.title, "Meeting"),
      start,
      end: Number.isFinite(end) ? end : null,
      url: webUrl(meta.videoCallUrl) ?? webUrl(b.location) ?? `${webappUrl.replace(/\/$/, "")}/booking/${b.uid}`,
      source: "booking",
    });
  }
  return out;
}

/**
 * The events of the calendars they connected. A calendar that gives no title (not every
 * provider does) still counts: the person sees that the time is taken.
 */
export function shapeBusyTimes(rows: BusyRow[], now = Date.now()): AgendaEvent[] {
  const out: AgendaEvent[] = [];
  let n = 0;
  for (const e of rows) {
    const start = ms(e.start);
    if (!Number.isFinite(start)) continue;
    const end = ms(e.end);
    const over = Number.isFinite(end) ? end <= now : start <= now;
    if (over) continue;
    out.push({
      id: `calendar:${start}:${n++}`,
      title: clean(e.title, "Busy"),
      start,
      end: Number.isFinite(end) ? end : null,
      url: null,
      source: "calendar",
    });
  }
  return out;
}

/**
 * One list, soonest first. A booking made here is usually written into the calendar the
 * person connected, so it arrives twice: the booking wins, because it carries the join
 * link. Only an event matching at BOTH ends is treated as the same meeting, so two
 * things that merely start together are both kept.
 */
export function mergeAgenda(
  bookings: AgendaEvent[],
  fromCalendars: AgendaEvent[],
  limit = MAX_AGENDA_EVENTS
): AgendaEvent[] {
  const near = (a: number | null, b: number | null) =>
    a === null || b === null ? a === b : Math.abs(a - b) <= SAME_EVENT_MS;
  const extra = fromCalendars.filter(
    (e) => !bookings.some((b) => near(b.start, e.start) && near(b.end, e.end))
  );
  return [...bookings, ...extra].sort((a, b) => a.start - b.start).slice(0, Math.max(0, limit));
}

/** Days asked for, kept inside what an agenda may reach. */
export function agendaWindow(days: unknown, now = Date.now()): { from: Date; to: Date; days: number } {
  const n = Number(days);
  const safe = Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), MAX_AGENDA_DAYS) : 1;
  return { from: new Date(now), to: new Date(now + safe * 24 * 60 * 60 * 1000), days: safe };
}
