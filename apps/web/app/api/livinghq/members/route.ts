import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  LivingHQPassError,
  type LivingHQDb,
  MEMBERS_AUDIENCE,
  memberFromClaims,
  removeMember,
  upsertMember,
  verifyPass,
} from "@calcom/features/auth/lib/livinghq";
import { WEBAPP_URL } from "@calcom/lib/constants";
import prisma from "@calcom/prisma";

/**
 * Console → People, carried here by a LivingHQ control plane: { token } is a pass signed
 * with that server's key, saying add ("upsert") or remove one person of one organisation.
 * Both are safe to repeat.
 */
export async function POST(req: NextRequest) {
  let body: { token?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  let claims;
  try {
    claims = verifyPass(String(body.token ?? ""), MEMBERS_AUDIENCE);
  } catch (err) {
    const reason = err instanceof LivingHQPassError ? err.message : "invalid pass";
    return NextResponse.json({ error: "unauthorized", message: reason }, { status: 401 });
  }
  const db = prisma as unknown as LivingHQDb;
  if (claims.op === "remove") {
    const result = await removeMember(db, memberFromClaims(claims));
    return NextResponse.json(result);
  }
  const result = await upsertMember(db, memberFromClaims(claims));
  return NextResponse.json({
    ...result,
    bookingUrl: result.username ? `${WEBAPP_URL}/${result.username}` : null,
  });
}
