import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  consoleCalendarUrl,
  serverForWorkspace,
  WORKSPACE_COOKIE,
  WORKSPACE_KEY,
} from "@calcom/features/auth/lib/livinghq";
import { WEBAPP_URL } from "@calcom/lib/constants";

/**
 * "Continue with LivingHQ" on the login page: ?workspace=<organisation key>. Finds the
 * LivingHQ server that hosts it and sends the person to its console's /calendar page,
 * which signs them in there (if they are not already) and comes back with a pass.
 * The workspace is remembered so the field is filled in next time.
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const workspace = (url.searchParams.get("workspace") ?? "").trim().toLowerCase();
  const back = (error: string) => NextResponse.redirect(`${WEBAPP_URL}/auth/login?livinghq_error=${error}`, 303);
  if (!WORKSPACE_KEY.test(workspace)) return back("workspace");
  const server = await serverForWorkspace(workspace);
  if (!server) return back("workspace");
  const res = NextResponse.redirect(consoleCalendarUrl(server, workspace), 303);
  res.cookies.set(WORKSPACE_COOKIE, workspace, {
    httpOnly: true,
    sameSite: "lax",
    secure: WEBAPP_URL.startsWith("https://"),
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });
  return res;
}
