import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { getUsersCredentialsIncludeServiceAccountKey } from "@calcom/app-store/delegationCredential";
import {
  AGENDA_AUDIENCE,
  agendaWindow,
  mergeAgenda,
  shapeBookings,
  shapeBusyTimes,
  type BusyRow,
} from "@calcom/features/auth/lib/livinghq-agenda";
import { LivingHQPassError, verifyPass } from "@calcom/features/auth/lib/livinghq";
import { getBusyCalendarTimes } from "@calcom/features/calendars/lib/CalendarManager";
import { WEBAPP_URL } from "@calcom/lib/constants";
import logger from "@calcom/lib/logger";
import prisma from "@calcom/prisma";

const log = logger.getSubLogger({ prefix: ["livinghq/agenda"] });

/**
 * A LivingHQ control plane asking for one of its people's agenda, to show in that
 * person's own Office Calendar panel and browser extension: their bookings here plus
 * the calendars they connected here. Read-only, and only for a person this server
 * still has in that organisation.
 */
export async function POST(req: NextRequest) {
  let body: { token?: unknown; days?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  let claims;
  try {
    claims = verifyPass(String(body.token ?? ""), AGENDA_AUDIENCE);
  } catch (err) {
    const reason = err instanceof LivingHQPassError ? err.message : "invalid pass";
    return NextResponse.json({ error: "unauthorized", message: reason }, { status: 401 });
  }

  const user = await prisma.user.findFirst({
    where: { email: { equals: claims.email, mode: "insensitive" } },
    select: { id: true, email: true, username: true, locked: true },
  });
  // Only for a person this server still has in this organisation: never another org's.
  const membership = user
    ? await prisma.livingHQMembership.count({
        where: { server: claims.server.id, orgId: claims.org.id, userId: user.id, removedAt: null },
      })
    : 0;
  if (!user || !membership) {
    return NextResponse.json({ connected: false, events: [], reason: "not_a_member" }, { status: 404 });
  }

  const { from, to } = agendaWindow(body.days);
  const bookingRows = await prisma.booking.findMany({
    where: { userId: user.id, status: "ACCEPTED", endTime: { gte: from }, startTime: { lte: to } },
    select: { uid: true, title: true, startTime: true, endTime: true, location: true, metadata: true },
    orderBy: { startTime: "asc" },
    take: 100,
  });
  const bookings = shapeBookings(bookingRows, WEBAPP_URL, from.getTime());

  // The calendars they connected. Losing these must never cost them their bookings,
  // so a provider that is down only drops its own events.
  let fromCalendars: ReturnType<typeof shapeBusyTimes> = [];
  let calendars = 0;
  try {
    const selectedCalendars = await prisma.selectedCalendar.findMany({
      where: { userId: user.id, eventTypeId: null },
    });
    calendars = selectedCalendars.length;
    if (calendars) {
      const credentials = await getUsersCredentialsIncludeServiceAccountKey(user);
      const busy = await getBusyCalendarTimes(
        credentials,
        from.toISOString(),
        to.toISOString(),
        selectedCalendars,
        // "overlay": the owner is the only reader, so titles come too.
        "overlay"
      );
      if (busy.success) fromCalendars = shapeBusyTimes(busy.data as BusyRow[], from.getTime());
      else log.warn("could not read the connected calendars", { userId: user.id });
    }
  } catch (err) {
    log.warn("could not read the connected calendars", { userId: user.id, err });
  }

  return NextResponse.json({
    connected: true,
    bookingUrl: user.username ? `${WEBAPP_URL.replace(/\/$/, "")}/${user.username}` : null,
    calendars,
    events: mergeAgenda(bookings, fromCalendars),
  });
}
