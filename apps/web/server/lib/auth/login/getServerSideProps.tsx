import process from "node:process";
import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { isLivingHQLoginEnabled, WORKSPACE_COOKIE, WORKSPACE_KEY } from "@calcom/features/auth/lib/livinghq";
import { WEBSITE_URL } from "@calcom/lib/constants";
import { getSafeRedirectUrl } from "@calcom/lib/getSafeRedirectUrl";
import prisma from "@calcom/prisma";
import { IS_GOOGLE_LOGIN_ENABLED } from "@server/lib/constants";
import { jwtVerify } from "jose";
import type { GetServerSidePropsContext } from "next";
import { getCsrfToken } from "next-auth/react";

export async function getServerSideProps(context: GetServerSidePropsContext) {
  const { req, query } = context;

  const session = await getServerSession({ req });

  const verifyJwt = (jwt: string) => {
    const secret = new TextEncoder().encode(process.env.CALENDSO_ENCRYPTION_KEY);

    return jwtVerify(jwt, secret, {
      issuer: WEBSITE_URL,
      audience: `${WEBSITE_URL}/auth/login`,
      algorithms: ["HS256"],
    });
  };

  let totpEmail = null;
  if (context.query.totp) {
    try {
      const decryptedJwt = await verifyJwt(context.query.totp as string);
      if (decryptedJwt.payload) {
        totpEmail = decryptedJwt.payload.email as string;
      } else {
        return {
          redirect: {
            destination: "/auth/error?error=JWT%20Invalid%20Payload",
            permanent: false,
          },
        };
      }
    } catch {
      return {
        redirect: {
          destination: "/auth/error?error=Invalid%20JWT%3A%20Please%20try%20again",
          permanent: false,
        },
      };
    }
  }

  if (session) {
    const { callbackUrl } = query;

    if (callbackUrl) {
      try {
        const destination = getSafeRedirectUrl(callbackUrl as string);
        if (destination) {
          return {
            redirect: {
              destination,
              permanent: false,
            },
          };
        }
      } catch (e) {
        console.warn(e);
      }
    }

    return {
      redirect: {
        destination: "/",
        permanent: false,
      },
    };
  }

  const livingHQ = isLivingHQLoginEnabled();
  // With LivingHQ sign-in, accounts appear as Console → People adds them, so "first run"
  // means no admin yet (setup then only accepts LIVINGHQ_ADMIN_EMAIL).
  const userExists = await prisma.user.findFirst({
    where: livingHQ ? { role: "ADMIN" } : undefined,
    select: { id: true },
  });
  if (!userExists) {
    // Proceed to new onboarding to create first admin user
    return {
      redirect: {
        destination: "/auth/setup",
        permanent: false,
      },
    };
  }
  return {
    props: {
      csrfToken: await getCsrfToken(context),
      isGoogleLoginEnabled: IS_GOOGLE_LOGIN_ENABLED,
      isAuthentikLoginEnabled:
        process.env.AUTHENTIK_LOGIN_ENABLED === "true" &&
        !!(
          process.env.AUTHENTIK_CLIENT_ID &&
          process.env.AUTHENTIK_CLIENT_SECRET &&
          process.env.AUTHENTIK_ISSUER
        ),
      isOutlookLoginEnabled: false,
      isLivingHQLoginEnabled: livingHQ,
      livingHQWorkspace: (() => {
        const saved = String(req.cookies?.[WORKSPACE_COOKIE] ?? "");
        return WORKSPACE_KEY.test(saved) ? saved : "";
      })(),
      livingHQError: query.livinghq_error === "workspace" ? "workspace" : null,
      showAdminLogin: !livingHQ || query.admin === "1" || !!totpEmail,
      totpEmail,
    },
  };
}
