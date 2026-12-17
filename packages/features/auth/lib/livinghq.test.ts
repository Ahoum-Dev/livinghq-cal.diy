import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  consumeLaunchPass,
  LAUNCH_AUDIENCE,
  livingHQConfig,
  type LivingHQDb,
  LivingHQPassError,
  MEMBERS_AUDIENCE,
  newBookingId,
  passwordLoginAllowed,
  removeMember,
  serverForWorkspace,
  upsertMember,
  verifyPass,
} from "./livinghq";

const neos = generateKeyPairSync("ed25519");
const fruitbowl = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const spki = (k: KeyObject) => k.export({ format: "der", type: "spki" }).toString("base64");
const raw = (k: KeyObject) => (k.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("base64url");

const env = {
  LIVINGHQ_LOGIN_ENABLED: "true",
  LIVINGHQ_ADMIN_EMAIL: "Boss@Example.com",
  LIVINGHQ_SERVERS: JSON.stringify([
    { id: "neos", label: "LivingHQ", api: "https://app.livinghq.org", console: "https://app.livinghq.org", publicKey: spki(neos.publicKey) },
    { id: "fruitbowl", api: "https://fruitbowl-app.livinghq.org/", console: "https://fruitbowl-app.livinghq.org/", publicKey: raw(fruitbowl.publicKey) },
  ]),
} as unknown as NodeJS.ProcessEnv;
const cfg = livingHQConfig(env);

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function pass(key: KeyObject, kid: string, claims: Record<string, unknown>, alg = "EdDSA"): string {
  const head = `${b64({ alg, typ: "JWT", kid })}.${b64(claims)}`;
  return `${head}.${sign(null, Buffer.from(head), key).toString("base64url")}`;
}
const now = Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  iss: "neos",
  aud: LAUNCH_AUDIENCE,
  iat: now,
  exp: now + 60,
  jti: randomUUID(),
  email: "Ravi@Example.com",
  name: "Ravi Kumar",
  person: "p-1",
  org: { id: "org-1", key: "neos", name: "Neos" },
  ...over,
});

describe("LivingHQ config", () => {
  it("reads both servers, trailing slashes trimmed, raw and SPKI keys", () => {
    expect(cfg.enabled).toBe(true);
    expect(cfg.servers.map((s) => [s.id, s.label, s.api, s.console])).toEqual([
      ["neos", "LivingHQ", "https://app.livinghq.org", "https://app.livinghq.org"],
      ["fruitbowl", "LivingHQ", "https://fruitbowl-app.livinghq.org", "https://fruitbowl-app.livinghq.org"],
    ]);
    expect(cfg.adminEmail).toBe("boss@example.com");
  });
  it("is off without the switch or with a broken server list", () => {
    expect(livingHQConfig({ ...env, LIVINGHQ_LOGIN_ENABLED: "false" }).enabled).toBe(false);
    expect(livingHQConfig({ ...env, LIVINGHQ_SERVERS: "[{" }).enabled).toBe(false);
    expect(livingHQConfig({ ...env, LIVINGHQ_SERVERS: "[]" }).enabled).toBe(false);
  });
  it("lets only the admin email use the password form when on", () => {
    expect(passwordLoginAllowed(" boss@EXAMPLE.com ", env)).toBe(true);
    expect(passwordLoginAllowed("ravi@example.com", env)).toBe(false);
    expect(passwordLoginAllowed("boss@example.com", { ...env, LIVINGHQ_ADMIN_EMAIL: "" })).toBe(false);
    expect(passwordLoginAllowed("anyone@example.com", { ...env, LIVINGHQ_LOGIN_ENABLED: "false" })).toBe(true);
  });
});

describe("LivingHQ passes", () => {
  it("accepts a pass from either server, email lowercased", () => {
    const c = verifyPass(pass(neos.privateKey, "neos", claims()), LAUNCH_AUDIENCE, cfg);
    expect(c.email).toBe("ravi@example.com");
    expect(c.server.id).toBe("neos");
    const f = verifyPass(pass(fruitbowl.privateKey, "fruitbowl", claims({ iss: "fruitbowl" })), LAUNCH_AUDIENCE, cfg);
    expect(f.server.id).toBe("fruitbowl");
  });
  it.each([
    ["a stranger's key", () => pass(stranger.privateKey, "neos", claims()), "bad signature"],
    ["a server not in the list", () => pass(stranger.privateKey, "other", claims({ iss: "other" })), "unknown server"],
    ["one server posing as the other", () => pass(neos.privateKey, "neos", claims({ iss: "fruitbowl" })), "issuer mismatch"],
    ["the wrong audience", () => pass(neos.privateKey, "neos", claims({ aud: MEMBERS_AUDIENCE })), "wrong audience"],
    ["an expired pass", () => pass(neos.privateKey, "neos", claims({ iat: now - 200, exp: now - 100 })), "pass expired"],
    ["a pass gone stale", () => pass(neos.privateKey, "neos", claims({ iat: now - 120, exp: now - 60 })), "pass expired"],
    ["a pass that lives too long", () => pass(neos.privateKey, "neos", claims({ exp: now + 3600 })), "pass lives too long"],
    ["another algorithm", () => pass(neos.privateKey, "neos", claims(), "none"), "unsupported pass"],
    ["no organisation", () => pass(neos.privateKey, "neos", claims({ org: undefined })), "bad claims"],
    ["garbage", () => "a.b", "malformed pass"],
  ])("refuses %s", (_label, make, reason) => {
    expect(() => verifyPass(make(), LAUNCH_AUDIENCE, cfg)).toThrow(new LivingHQPassError(reason));
  });
  it("refuses everything when LivingHQ sign-in is off", () => {
    const off = livingHQConfig({ ...env, LIVINGHQ_LOGIN_ENABLED: "" });
    expect(() => verifyPass(pass(neos.privateKey, "neos", claims()), LAUNCH_AUDIENCE, off)).toThrow("off");
  });
});

/** An in-memory stand-in for the three tables. */
function fakeDb() {
  const users: { id: number; username: string | null; email: string; locked: boolean; name?: string; completedOnboarding?: boolean }[] = [];
  const eventTypes: { title: string; slug: string; length: number; owner: unknown; users: unknown }[] = [];
  const rows: { server: string; orgId: string; userId: number; orgKey: string; personId: string; removedAt: Date | null }[] = [];
  const tokens = new Set<string>();
  const matches = (where: Record<string, unknown>) => (r: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => (v === null ? r[k] === null : r[k] === v));
  const db: LivingHQDb = {
    user: {
      findFirst: async (args: any) => {
        const w = args.where;
        const u = w.username ? users.find((x) => x.username === w.username) : users.find((x) => x.email === w.email.equals);
        return u ? { id: u.id, username: u.username, locked: u.locked, completedOnboarding: u.completedOnboarding ?? false } : null;
      },
      create: async (args: any) => {
        const u = { id: users.length + 1, locked: false, ...args.data };
        users.push(u);
        return { id: u.id, username: u.username };
      },
      update: async (args: any) => Object.assign(users.find((u) => u.id === args.where.id)!, args.data),
    },
    livingHQMembership: {
      count: async (args: any) => rows.filter(matches(args.where)).length,
      upsert: async (args: any) => {
        const k = args.where.server_orgId_userId;
        const r = rows.find((x) => x.server === k.server && x.orgId === k.orgId && x.userId === k.userId);
        if (r) Object.assign(r, args.update);
        else rows.push({ removedAt: null, ...args.create });
      },
      updateMany: async (args: any) => {
        const hit = rows.filter(matches(args.where));
        hit.forEach((r) => Object.assign(r, args.data));
        return { count: hit.length };
      },
    },
    verificationToken: {
      create: async (args: any) => {
        if (tokens.has(args.data.token)) throw new Error("unique");
        tokens.add(args.data.token);
      },
    },
    eventType: {
      create: async (args: any) => {
        eventTypes.push(args.data);
      },
    },
  };
  return { db, users, rows, eventTypes };
}

const member = (over: Record<string, string> = {}) => ({
  server: "neos",
  orgId: "org-1",
  orgKey: "neos",
  personId: "p-1",
  email: "Ravi@Example.com",
  name: "Ravi Kumar",
  ...over,
});

describe("LivingHQ accounts", () => {
  it("gives a new person a random booking id, never their name or email", async () => {
    const { db, users } = fakeDb();
    const r = await upsertMember(db, member());
    expect(r.created).toBe(true);
    expect(r.username).toMatch(/^u[2-9a-hjkmnp-z]{9}$/);
    expect(users[0]).toMatchObject({ email: "ravi@example.com", name: "Ravi Kumar", identityProvider: "AUTHENTIK" });
  });

  it("a new account skips Cal.diy's setup wizard and starts with the 15 and 30 min event types", async () => {
    const { db, users, eventTypes } = fakeDb();
    const r = await upsertMember(db, member());
    expect(users[0]!.completedOnboarding).toBe(true);
    expect(eventTypes.map((e) => [e.slug, e.length])).toEqual([["15min", 15], ["30min", 30]]);
    expect(eventTypes[0]).toMatchObject({ owner: { connect: { id: r.userId } }, users: { connect: { id: r.userId } } });
    await upsertMember(db, member({ server: "fruitbowl", orgId: "org-9" }));
    expect(eventTypes).toHaveLength(2); // a second organisation adds no more
  });

  it("an account made before LivingHQ is marked set up when it joins", async () => {
    const { db, users } = fakeDb();
    users.push({ id: 1, username: "yash01", email: "ravi@example.com", locked: false, completedOnboarding: false });
    const r = await upsertMember(db, member());
    expect(r).toMatchObject({ userId: 1, username: "yash01", created: false });
    expect(users[0]!.completedOnboarding).toBe(true);
  });

  it("a failed event type does not stop the account", async () => {
    const { db, users } = fakeDb();
    db.eventType.create = async () => {
      throw new Error("db down");
    };
    const err = console.error;
    console.error = () => {};
    try {
      expect((await upsertMember(db, member())).created).toBe(true);
    } finally {
      console.error = err;
    }
    expect(users).toHaveLength(1);
  });

  it("two people with the same name get different ids", async () => {
    const { db } = fakeDb();
    const a = await upsertMember(db, member());
    const b = await upsertMember(db, member({ email: "ravi.k@example.com", personId: "p-2" }));
    expect(a.username).not.toBe(b.username);
  });

  it("skips an id already taken", async () => {
    const { db } = fakeDb();
    let calls = 0;
    const rand = (n: number) => Buffer.alloc(n, calls++ < 1 ? 0 : 1);
    const first = await upsertMember(db, member(), rand);
    calls = 0;
    const second = await upsertMember(db, member({ email: "x@example.com" }), rand);
    expect(first.username).toBe("u222222222");
    expect(second.username).toBe("u333333333");
  });

  it("one email in two organisations (two servers) shares one account", async () => {
    const { db, users, rows } = fakeDb();
    const a = await upsertMember(db, member());
    const b = await upsertMember(db, member({ server: "fruitbowl", orgId: "org-9", orgKey: "fruitbowl", email: "RAVI@example.com" }));
    expect(users).toHaveLength(1);
    expect(b).toMatchObject({ userId: a.userId, username: a.username, created: false });
    expect(rows).toHaveLength(2);
  });

  it("removal locks only when the last organisation goes, and keeps the account", async () => {
    const { db, users } = fakeDb();
    await upsertMember(db, member());
    await upsertMember(db, member({ server: "fruitbowl", orgId: "org-9", orgKey: "fruitbowl" }));
    expect(await removeMember(db, member())).toEqual({ found: true, locked: false });
    expect(users[0]!.locked).toBe(false);
    expect(await removeMember(db, member({ server: "fruitbowl", orgId: "org-9" }))).toEqual({ found: true, locked: true });
    expect(users[0]!.locked).toBe(true);
    expect(users).toHaveLength(1);
  });

  it("adding them back opens the account, with the same booking id", async () => {
    const { db, users } = fakeDb();
    const first = await upsertMember(db, member());
    await removeMember(db, member());
    const again = await upsertMember(db, member());
    expect(again).toMatchObject({ unlocked: true, username: first.username, created: false });
    expect(users[0]!.locked).toBe(false);
  });

  it("does not open an account an admin locked while it still had organisations", async () => {
    const { db, users } = fakeDb();
    await upsertMember(db, member());
    users[0]!.locked = true;
    const r = await upsertMember(db, member());
    expect(r.unlocked).toBe(false);
    expect(users[0]!.locked).toBe(true);
  });

  it("removing someone with no account is a no-op", async () => {
    const { db } = fakeDb();
    expect(await removeMember(db, member())).toEqual({ found: false, locked: false });
  });

  it("a launch pass works once", async () => {
    const { db } = fakeDb();
    await consumeLaunchPass(db, "jti-1234567890abcdef", now + 60);
    await expect(consumeLaunchPass(db, "jti-1234567890abcdef", now + 60)).rejects.toThrow("already used");
  });

  it("booking ids are 'u' + 9 unambiguous characters", () => {
    for (let i = 0; i < 50; i++) expect(newBookingId()).toMatch(/^u[2-9a-hjkmnp-z]{9}$/);
  });
});

describe("Continue with LivingHQ: which server hosts a workspace", () => {
  it("asks each server in turn and takes the first that knows it", async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      return { ok: url.includes("fruitbowl-app") } as Response;
    }) as unknown as typeof fetch;
    const server = await serverForWorkspace("fruitbowl", cfg, fetcher);
    expect(server?.id).toBe("fruitbowl");
    expect(asked).toEqual([
      "https://app.livinghq.org/v1/calendar/workspaces/fruitbowl",
      "https://fruitbowl-app.livinghq.org/v1/calendar/workspaces/fruitbowl",
    ]);
  });
  it("refuses a malformed workspace without asking anyone", async () => {
    const fetcher = (async () => {
      throw new Error("asked");
    }) as unknown as typeof fetch;
    expect(await serverForWorkspace("../etc", cfg, fetcher)).toBeNull();
    expect(await serverForWorkspace("Neos Org", cfg, fetcher)).toBeNull();
  });
  it("a server that is down is skipped", async () => {
    const fetcher = (async (url: string) => {
      if (url.startsWith("https://app.livinghq.org/")) throw new Error("down");
      return { ok: true } as Response;
    }) as unknown as typeof fetch;
    expect((await serverForWorkspace("fruitbowl", cfg, fetcher))?.id).toBe("fruitbowl");
  });
});

describe("LivingHQ settings reach the running app", () => {
  // `turbo run start` hands the app only the variables listed in turbo.json globalEnv;
  // an unlisted one is dropped and LivingHQ sign-in silently stays off.
  it("lists every LIVINGHQ_ variable the code reads in turbo.json globalEnv", () => {
    const root = join(__dirname, "../../../..");
    const globalEnv: string[] = JSON.parse(readFileSync(join(root, "turbo.json"), "utf8")).globalEnv;
    const code = readFileSync(join(__dirname, "livinghq.ts"), "utf8");
    const used = [...new Set(code.match(/LIVINGHQ_[A-Z_]+/g) ?? [])];
    expect(used.sort()).toEqual(["LIVINGHQ_ADMIN_EMAIL", "LIVINGHQ_LOGIN_ENABLED", "LIVINGHQ_SERVERS"]);
    for (const name of used) expect(globalEnv).toContain(name);
  });
});
