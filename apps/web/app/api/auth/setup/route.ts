import { defaultResponderForAppDir } from "app/api/defaultResponderForAppDir";
import { parseRequestData } from "app/api/parseRequestData";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import z from "zod";

import { livingHQConfig } from "@calcom/features/auth/lib/livinghq";
import { hashPassword } from "@calcom/lib/auth/hashPassword";
import { isPasswordValid } from "@calcom/lib/auth/isPasswordValid";
import { emailRegex } from "@calcom/lib/emailSchema";
import { HttpError } from "@calcom/lib/http-error";
import slugify from "@calcom/lib/slugify";
import prisma from "@calcom/prisma";
import { IdentityProvider } from "@calcom/prisma/enums";
import { CreationSource } from "@calcom/prisma/enums";

const querySchema = z.object({
  username: z
    .string()
    .refine((val) => val.trim().length >= 1, { message: "Please enter at least one character" }),
  full_name: z.string().min(3, "Please enter at least 3 characters"),
  email_address: z.string().regex(emailRegex, { message: "Please enter a valid email" }),
  password: z.string().refine((val) => isPasswordValid(val.trim(), false, true), {
    message:
      "The password must be a minimum of 15 characters long containing at least one number and have a mixture of uppercase and lowercase letters",
  }),
});

async function handler(req: NextRequest) {
  const livingHQ = livingHQConfig();
  // LivingHQ: accounts come from Console → People, so setup stays open until there is an
  // admin, and only for the one break-glass admin email.
  const userCount = await prisma.user.count(livingHQ.enabled ? { where: { role: "ADMIN" } } : undefined);
  if (userCount !== 0) {
    throw new HttpError({ statusCode: 400, message: "No setup needed." });
  }
  const body = await parseRequestData(req);

  const parsedQuery = querySchema.safeParse(body);
  if (!parsedQuery.success) {
    throw new HttpError({ statusCode: 422, message: parsedQuery.error.message });
  }

  const username = slugify(parsedQuery.data.username.trim());
  const userEmail = parsedQuery.data.email_address.toLowerCase();

  const hashedPassword = await hashPassword(parsedQuery.data.password);

  if (livingHQ.enabled) {
    if (!livingHQ.adminEmail || userEmail !== livingHQ.adminEmail) {
      throw new HttpError({ statusCode: 403, message: "Only the LivingHQ admin email can be set up here." });
    }
    // Already here from Console → People: that account becomes the admin (its booking
    // link stays), signing in with a password instead of LivingHQ for admin work.
    const existing = await prisma.user.findFirst({ where: { email: userEmail }, select: { id: true } });
    if (existing) {
      await prisma.user.update({
        where: { id: existing.id },
        data: {
          password: { upsert: { create: { hash: hashedPassword }, update: { hash: hashedPassword } } },
          role: "ADMIN",
          name: parsedQuery.data.full_name,
          emailVerified: new Date(),
          identityProvider: IdentityProvider.CAL,
          locked: false,
        },
      });
      return NextResponse.json({ message: "First admin user created successfully." });
    }
  }

  await prisma.user.create({
    data: {
      username,
      email: userEmail,
      password: { create: { hash: hashedPassword } },
      role: "ADMIN",
      name: parsedQuery.data.full_name,
      emailVerified: new Date(),
      locale: "en", // TODO: We should revisit this
      identityProvider: IdentityProvider.CAL,
      creationSource: CreationSource.WEBAPP,
    },
  });

  return NextResponse.json({ message: "First admin user created successfully." });
}

export const POST = defaultResponderForAppDir(handler);
