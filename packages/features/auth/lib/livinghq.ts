/**
 * LivingHQ sign-in and accounts.
 *
 * Calendar trusts the LivingHQ control planes (one per server: neos, fruitbowl, …), not
 * an identity provider. Each server signs short-lived passes with its own Ed25519 key;
 * Calendar holds the public keys in LIVINGHQ_SERVERS. Two kinds of pass:
 *
 *   launch   "this person, of this organisation, is signed in to LivingHQ": opens a
 *            Calendar session (single use, 60 s).
 *   members  "add / remove this person of this organisation": sent by the control plane
 *            when an admin changes Console → People.
 *
 * One account per email. A person in two organisations (even on two servers) shares one
 * account; each organisation is a row in LivingHQMembership. The account is locked when
 * its last organisation removes the person, and opened again when one adds them back.
 * Bookings are always kept. The booking link is a random id (`/u7k3m9q2x`), never the
 * email or the name, so two people with the same name never clash.
 *
 * With LivingHQ sign-in on, the password form is only for the one break-glass admin
 * (LIVINGHQ_ADMIN_EMAIL); nobody else can sign up or sign in any other way.
 */
import { createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from "node:crypto";

import { z } from "zod";

export const LAUNCH_AUDIENCE = "livinghq-calendar/launch";
export const MEMBERS_AUDIENCE = "livinghq-calendar/members";
/** A pass may live at most this long (iat → exp), and may be this far off our clock. */
const MAX_LIFETIME_S = 120;
const CLOCK_SKEW_S = 30;

export interface LivingHQServer {
  id: string;
  label: string;
  /** Where the control plane answers /v1/…, e.g. https://app.livinghq.org */
  api: string;
  /** The console, where /calendar?org=… signs the person in and comes back. */
  console: string;
  key: KeyObject;
}

const ServerConfig = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  label: z.string().min(1).max(60).optional(),
  api: z.string().url(),
  console: z.string().url(),
  publicKey: z.string().min(40),
});

const https = (u: string) => u.replace(/\/+$/, "");

/** Raw 32-byte Ed25519 keys are wrapped in the SPKI header; SPKI DER is taken as is. */
function ed25519Key(b64: string): KeyObject {
  const der = Buffer.from(b64.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const spki = der.length === 32 ? Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), der]) : der;
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
  return key;
}

export interface LivingHQConfig {
  enabled: boolean;
  servers: LivingHQServer[];
  adminEmail: string | null;
}

/** Read from the environment each call (cheap), so tests and restarts see changes. */
export function livingHQConfig(env: NodeJS.ProcessEnv = process.env): LivingHQConfig {
  const adminEmail = (env.LIVINGHQ_ADMIN_EMAIL ?? "").trim().toLowerCase() || null;
  let servers: LivingHQServer[] = [];
  try {
    const raw = JSON.parse(env.LIVINGHQ_SERVERS || "[]");
    servers = z
      .array(ServerConfig)
      .parse(raw)
      .map((s) => ({ id: s.id, label: s.label ?? "LivingHQ", api: https(s.api), console: https(s.console), key: ed25519Key(s.publicKey) }));
  } catch (err) {
    if (env.LIVINGHQ_SERVERS) console.error("LIVINGHQ_SERVERS is not valid; LivingHQ sign-in is off", err);
    servers = [];
  }
  return { enabled: env.LIVINGHQ_LOGIN_ENABLED === "true" && servers.length > 0, servers, adminEmail };
}

export const isLivingHQLoginEnabled = (env: NodeJS.ProcessEnv = process.env) => livingHQConfig(env).enabled;

/** May this email use the password form? Everyone, unless LivingHQ sign-in is on. */
export function passwordLoginAllowed(email: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = livingHQConfig(env);
  if (!cfg.enabled) return true;
  return !!cfg.adminEmail && email.trim().toLowerCase() === cfg.adminEmail;
}

// ── passes ──────────────────────────────────────────────────────────────────

const Org = z.object({ id: z.string().min(1).max(100), key: z.string().min(1).max(100), name: z.string().max(200).optional() });
const Claims = z.object({
  iss: z.string(),
  aud: z.string(),
  iat: z.number(),
  exp: z.number(),
  jti: z.string().min(16).max(100),
  email: z.string().email().max(320),
  name: z.string().max(200).optional(),
  person: z.string().min(1).max(100),
  org: Org,
  op: z.enum(["upsert", "remove"]).optional(),
});
export type LivingHQClaims = z.infer<typeof Claims>;

export class LivingHQPassError extends Error {}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** Verify a compact JWS (EdDSA) from one of the trusted servers, for one audience. */
export function verifyPass(token: string, audience: string, cfg: LivingHQConfig = livingHQConfig(), nowMs = Date.now()): LivingHQClaims & { server: LivingHQServer } {
  if (!cfg.enabled) throw new LivingHQPassError("LivingHQ sign-in is off");
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || token.length > 8000) throw new LivingHQPassError("malformed pass");
  let header: { alg?: string; kid?: string };
  let payload: unknown;
  try {
    header = JSON.parse(b64url(parts[0]!).toString("utf8"));
    payload = JSON.parse(b64url(parts[1]!).toString("utf8"));
  } catch {
    throw new LivingHQPassError("malformed pass");
  }
  if (header.alg !== "EdDSA") throw new LivingHQPassError("unsupported pass");
  const server = cfg.servers.find((s) => s.id === header.kid);
  if (!server) throw new LivingHQPassError("unknown server");
  const ok = verifySignature(null, Buffer.from(`${parts[0]}.${parts[1]}`), server.key, b64url(parts[2]!));
  if (!ok) throw new LivingHQPassError("bad signature");
  const parsed = Claims.safeParse(payload);
  if (!parsed.success) throw new LivingHQPassError("bad claims");
  const c = parsed.data;
  const now = Math.floor(nowMs / 1000);
  if (c.iss !== server.id) throw new LivingHQPassError("issuer mismatch");
  if (c.aud !== audience) throw new LivingHQPassError("wrong audience");
  if (c.exp - c.iat > MAX_LIFETIME_S) throw new LivingHQPassError("pass lives too long");
  if (c.iat > now + CLOCK_SKEW_S || c.exp < now - CLOCK_SKEW_S) throw new LivingHQPassError("pass expired");
  return { ...c, email: c.email.toLowerCase(), server };
}

// ── accounts ────────────────────────────────────────────────────────────────

/** What this module needs of Prisma (kept narrow so tests can fake it). */
export interface LivingHQDb {
  user: {
    findFirst(args: unknown): Promise<{ id: number; username: string | null; locked: boolean; completedOnboarding?: boolean } | null>;
    create(args: unknown): Promise<{ id: number; username: string | null }>;
    update(args: unknown): Promise<unknown>;
  };
  livingHQMembership: {
    count(args: unknown): Promise<number>;
    upsert(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  verificationToken: { create(args: unknown): Promise<unknown> };
  eventType: { create(args: unknown): Promise<unknown> };
}

/** What a new LivingHQ account starts with: Cal.diy's own wizard would have made these. */
export const STARTER_EVENT_TYPES = [
  { title: "15 min meeting", slug: "15min", length: 15 },
  { title: "30 min meeting", slug: "30min", length: 30 },
] as const;

const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"; // no 0/1/i/l/o
/** A booking id: "u" + 9 characters, ~45 bits. Checked against the database before use. */
export function newBookingId(rand: (n: number) => Buffer = randomBytes): string {
  const bytes = rand(9);
  let out = "u";
  for (let i = 0; i < bytes.length; i++) out += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  return out;
}

async function uniqueBookingId(db: LivingHQDb, rand?: (n: number) => Buffer): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const id = newBookingId(rand);
    const taken = await db.user.findFirst({ where: { username: id }, select: { id: true, username: true, locked: true } });
    if (!taken) return id;
  }
  throw new Error("could not find a free booking id");
}

export interface MemberInput {
  server: string;
  orgId: string;
  orgKey: string;
  orgName?: string;
  personId: string;
  email: string;
  name?: string;
}

const findByEmail = (db: LivingHQDb, email: string) =>
  db.user.findFirst({
    where: { email: { equals: email.toLowerCase(), mode: "insensitive" } },
    select: { id: true, username: true, locked: true, completedOnboarding: true },
  });

/**
 * Add (or refresh) a person's organisation on their account, creating the account on
 * first sight. Opens it again if LivingHQ had locked it (all its organisations had
 * removed the person); an account an admin locked by hand while it still had
 * organisations stays locked.
 */
export async function upsertMember(db: LivingHQDb, m: MemberInput, rand?: (n: number) => Buffer): Promise<{ userId: number; username: string | null; created: boolean; unlocked: boolean }> {
  const email = m.email.trim().toLowerCase();
  let user = await findByEmail(db, email);
  let created = false;
  if (!user) {
    const username = await uniqueBookingId(db, rand);
    const made = await db.user.create({
      data: {
        username,
        email,
        name: (m.name ?? "").trim() || email.split("@")[0],
        emailVerified: new Date(),
        identityProvider: "AUTHENTIK",
        creationSource: "WEBAPP",
        locale: "en",
        // Name, email and booking link all come from LivingHQ: no setup wizard to walk through.
        completedOnboarding: true,
      },
      select: { id: true, username: true },
    });
    user = { id: made.id, username: made.username, locked: false, completedOnboarding: true };
    created = true;
    const owner = { connect: { id: made.id } };
    for (const et of STARTER_EVENT_TYPES) {
      try {
        await db.eventType.create({ data: { ...et, owner, users: owner } });
      } catch (err) {
        // The account is what matters; the person can still add event types themselves.
        console.error(`LivingHQ: could not add the ${et.slug} event type for user ${made.id}`, err);
      }
    }
  } else if (user.completedOnboarding === false) {
    // An account made before LivingHQ: its wizard would ask for a booking link it may not change.
    await db.user.update({ where: { id: user.id }, data: { completedOnboarding: true } });
  }
  let unlocked = false;
  if (user.locked) {
    const [all, active] = await Promise.all([
      db.livingHQMembership.count({ where: { userId: user.id } }),
      db.livingHQMembership.count({ where: { userId: user.id, removedAt: null } }),
    ]);
    if (all > 0 && active === 0) {
      await db.user.update({ where: { id: user.id }, data: { locked: false } });
      unlocked = true;
    }
  }
  await db.livingHQMembership.upsert({
    where: { server_orgId_userId: { server: m.server, orgId: m.orgId, userId: user.id } },
    create: { server: m.server, orgId: m.orgId, orgKey: m.orgKey, orgName: m.orgName ?? null, personId: m.personId, userId: user.id },
    update: { orgKey: m.orgKey, orgName: m.orgName ?? null, personId: m.personId, removedAt: null },
  });
  return { userId: user.id, username: user.username, created, unlocked };
}

/** Take one organisation off the account; lock it when none is left. Bookings stay. */
export async function removeMember(db: LivingHQDb, m: Pick<MemberInput, "server" | "orgId" | "email">): Promise<{ found: boolean; locked: boolean }> {
  const user = await findByEmail(db, m.email);
  if (!user) return { found: false, locked: false };
  await db.livingHQMembership.updateMany({
    where: { server: m.server, orgId: m.orgId, userId: user.id, removedAt: null },
    data: { removedAt: new Date() },
  });
  const active = await db.livingHQMembership.count({ where: { userId: user.id, removedAt: null } });
  if (active === 0 && !user.locked) await db.user.update({ where: { id: user.id }, data: { locked: true } });
  return { found: true, locked: active === 0 };
}

/** A launch pass works once: its id is written down until it would have expired anyway. */
export async function consumeLaunchPass(db: LivingHQDb, jti: string, expSeconds: number): Promise<void> {
  try {
    await db.verificationToken.create({
      data: { identifier: "livinghq-launch", token: `livinghq-launch:${jti}`, expires: new Date((expSeconds + CLOCK_SKEW_S) * 1000) },
    });
  } catch {
    throw new LivingHQPassError("pass already used");
  }
}

export const memberFromClaims = (c: LivingHQClaims & { server: LivingHQServer }): MemberInput => ({
  server: c.server.id,
  orgId: c.org.id,
  orgKey: c.org.key,
  orgName: c.org.name,
  personId: c.person,
  email: c.email,
  name: c.name,
});

/** The login page remembers the last workspace in this cookie. */
export const WORKSPACE_COOKIE = "lhq_workspace";

/** Where "Continue with LivingHQ" goes for a workspace (organisation key). */
export const WORKSPACE_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
export function consoleCalendarUrl(server: LivingHQServer, workspace: string): string {
  return `${server.console}/calendar?org=${encodeURIComponent(workspace)}`;
}

/** Which server hosts a workspace: the one whose control plane knows it (the first, alone). */
export async function serverForWorkspace(workspace: string, cfg: LivingHQConfig = livingHQConfig(), fetcher: typeof fetch = fetch): Promise<LivingHQServer | null> {
  if (!cfg.enabled || !WORKSPACE_KEY.test(workspace)) return null;
  if (cfg.servers.length === 1) return cfg.servers[0]!;
  for (const server of cfg.servers) {
    try {
      const res = await fetcher(`${server.api}/v1/calendar/workspaces/${encodeURIComponent(workspace)}`, {
        signal: AbortSignal.timeout(4000),
        headers: { accept: "application/json" },
      });
      if (res.ok) return server;
    } catch {
      /* that server is down or slow: try the next */
    }
  }
  return null;
}
