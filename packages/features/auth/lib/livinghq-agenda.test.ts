import { describe, expect, it } from "vitest";

import {
  agendaWindow,
  MAX_AGENDA_DAYS,
  mergeAgenda,
  shapeBookings,
  shapeBusyTimes,
  webUrl,
} from "./livinghq-agenda";

const NOW = Date.parse("2026-12-17T10:00:00.000Z");
const at = (mins: number) => new Date(NOW + mins * 60_000);
const WEB = "https://calendar.livinghq.org";

const booking = (over: Record<string, unknown> = {}) => ({
  uid: "bk1",
  title: "Design review",
  startTime: at(30),
  endTime: at(60),
  location: null,
  metadata: null,
  ...over,
});

describe("bookings made in Calendar", () => {
  it("carries the join link when there is one", () => {
    const [e] = shapeBookings([booking({ metadata: { videoCallUrl: "https://meet.example/abc" } })], WEB, NOW);
    expect(e).toMatchObject({
      id: "booking:bk1",
      title: "Design review",
      start: at(30).getTime(),
      end: at(60).getTime(),
      url: "https://meet.example/abc",
      source: "booking",
    });
  });

  it("falls back to the location, then to the booking's own page", () => {
    expect(shapeBookings([booking({ location: "https://zoom.example/9" })], WEB, NOW)[0]!.url).toBe("https://zoom.example/9");
    expect(shapeBookings([booking()], WEB, NOW)[0]!.url).toBe("https://calendar.livinghq.org/booking/bk1");
    // "In person" and the like are not links
    expect(shapeBookings([booking({ location: "Meeting room 2" })], WEB, NOW)[0]!.url).toBe(
      "https://calendar.livinghq.org/booking/bk1"
    );
  });

  it("leaves out what is already over, and keeps one running now", () => {
    const done = booking({ uid: "old", startTime: at(-120), endTime: at(-60) });
    const running = booking({ uid: "now", startTime: at(-10), endTime: at(20) });
    expect(shapeBookings([done, running], WEB, NOW).map((e) => e.id)).toEqual(["booking:now"]);
  });

  it("skips a malformed start and names an untitled booking", () => {
    const out = shapeBookings([booking({ startTime: "not a date" }), booking({ uid: "b2", title: "  " })], WEB, NOW);
    expect(out.map((e) => [e.id, e.title])).toEqual([["booking:b2", "Meeting"]]);
  });
});

describe("events from the calendars they connected", () => {
  it("keeps the title when the provider gives one", () => {
    const [e] = shapeBusyTimes([{ start: at(90), end: at(120), title: "1:1 with Asha" }], NOW);
    expect(e).toMatchObject({ title: "1:1 with Asha", url: null, source: "calendar" });
  });

  it("a provider that gives no title still shows the time as taken", () => {
    expect(shapeBusyTimes([{ start: at(90), end: at(120) }], NOW)[0]!.title).toBe("Busy");
  });

  it("gives each event its own id, even two at the same minute", () => {
    const out = shapeBusyTimes(
      [
        { start: at(90), end: at(120) },
        { start: at(90), end: at(150) },
      ],
      NOW
    );
    expect(new Set(out.map((e) => e.id)).size).toBe(2);
  });

  it("leaves out what is already over", () => {
    expect(shapeBusyTimes([{ start: at(-90), end: at(-60) }], NOW)).toEqual([]);
  });
});

describe("one list for the office panel and the extension", () => {
  const mine = shapeBookings([booking()], WEB, NOW);

  it("drops the copy a booking left in the connected calendar, keeping the join link", () => {
    const echo = shapeBusyTimes([{ start: at(30), end: at(60), title: "Design review" }], NOW);
    const out = mergeAgenda(mine, echo);
    expect(out).toHaveLength(1);
    expect(out[0]!.source).toBe("booking");
  });

  it("still drops it when the calendar wrote a different title or is a minute off", () => {
    const echo = shapeBusyTimes([{ start: at(31), end: at(60), title: "15 min meeting between A and B" }], NOW);
    expect(mergeAgenda(mine, echo)).toHaveLength(1);
  });

  it("keeps two meetings that only start together", () => {
    const other = shapeBusyTimes([{ start: at(30), end: at(90), title: "All hands" }], NOW);
    expect(mergeAgenda(mine, other)).toHaveLength(2);
  });

  it("puts the soonest first and caps the list", () => {
    const later = shapeBusyTimes([{ start: at(300), title: "Later", end: at(330) }], NOW);
    const sooner = shapeBusyTimes([{ start: at(5), title: "Sooner", end: at(15) }], NOW);
    expect(mergeAgenda(mine, [...later, ...sooner]).map((e) => e.title)).toEqual([
      "Sooner",
      "Design review",
      "Later",
    ]);
    expect(mergeAgenda(mine, [...later, ...sooner], 2)).toHaveLength(2);
  });
});

describe("how far ahead an agenda may reach", () => {
  it("is one day unless asked, and never past the limit", () => {
    expect(agendaWindow(undefined, NOW).days).toBe(1);
    expect(agendaWindow(7, NOW).days).toBe(7);
    expect(agendaWindow(365, NOW).days).toBe(MAX_AGENDA_DAYS);
    expect(agendaWindow("nonsense", NOW).days).toBe(1);
    expect(agendaWindow(-3, NOW).days).toBe(1);
  });

  it("starts now and ends that many days later", () => {
    const w = agendaWindow(2, NOW);
    expect(w.from.getTime()).toBe(NOW);
    expect(w.to.getTime()).toBe(NOW + 2 * 24 * 60 * 60 * 1000);
  });
});

describe("links", () => {
  it("takes http and https only", () => {
    expect(webUrl("https://ok.example")).toBe("https://ok.example");
    expect(webUrl("javascript:alert(1)")).toBeNull();
    expect(webUrl("data:text/html,x")).toBeNull();
    expect(webUrl(null)).toBeNull();
  });
});
