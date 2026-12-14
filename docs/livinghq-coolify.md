# LivingHQ Calendar on Coolify

This deployment uses `docker-compose.coolify.yml` from this Git repository. The
default `docker-compose.yml` contains example credentials and extra services;
do not select it for LivingHQ.

## 1. Authentik

Create a new Authentik application and OAuth2/OIDC provider for Cal.diy:

- Application slug: `livinghq-calendar` (or another slug you choose).
- Client type: Confidential; use authorization code flow.
- Redirect URI, strict match: `https://calendar.livinghq.org/api/auth/callback/authentik`.
- Scopes: `openid`, `email`, and `profile`.
- Issuer: copy the issuer URL from the provider's discovery document, without a
  trailing slash. With the example slug it is
  `https://auth.livinghq.org/application/o/livinghq-calendar`.
- Assign access only to the LivingHQ users who should use Calendar.

Cal.diy requires `email_verified: true` from Authentik before it creates or links
an account. Authentik's default email mapping may return `false`; configure an
email verification flow or a mapping backed by verified user attributes. Do not
mark unverified addresses as verified.

## 2. Coolify

Point `calendar.livinghq.org` to the Coolify proxy. In Coolify, add a Git-based
Application from `Ahoum-Dev/livinghq-cal.diy`, branch `main` after this PR is
merged. Select Docker Compose as the build strategy, Base Directory `/`, and
Compose Location `/docker-compose.coolify.yml`.

Assign only the `calcom` service the public domain
`https://calendar.livinghq.org:3000`. The `:3000` identifies its internal port;
the public URL uses normal HTTPS. Keep the `database` service private. Confirm
that `database-data` is persistent and configure a PostgreSQL backup.

Set these resource variables before deploying:

| Variable | Value |
| --- | --- |
| `SERVICE_PASSWORD_64_CALDB` | Let Coolify generate it; confirm it is nonempty. |
| `NEXTAUTH_SECRET` | Output of `openssl rand -base64 32`. |
| `CALENDSO_ENCRYPTION_KEY` | Output of `openssl rand -base64 24` (32 characters). |
| `CRON_API_KEY` | Output of `openssl rand -base64 32`. |
| `AUTHENTIK_ISSUER` | Issuer from step 1, without trailing slash. |
| `AUTHENTIK_CLIENT_ID` | Client ID from Authentik. |
| `AUTHENTIK_CLIENT_SECRET` | Client secret from Authentik. |

Keep secrets in Coolify, not Git. The Compose file builds the web image from this
fork and passes only fixed placeholder credentials to the build stage. Runtime
receives the actual secrets. The PostgreSQL password is shared between the
database and web service on their private Compose network.

For booking emails, set `EMAIL_FROM` and the `EMAIL_SERVER_*` SMTP variables.
For Google Calendar connections, set `GOOGLE_API_CREDENTIALS` from your Google
OAuth client and configure its Cal.diy callback URL. These are optional for the
first Authentik login but are needed for those features.

Deploy and inspect the build and runtime logs. The web startup runs Prisma
migrations and seeds app metadata. Open `https://calendar.livinghq.org` and
complete the first-run administrator setup. The public signup form is disabled;
new Authentik users are provisioned when they sign in from `/auth/login`.

## 3. Connect the Office

The Authentik login page cannot be shown inside the Office iframe. Sign in to
Calendar in a full browser tab first, then reload the Office Calendar pane.
After the relevant LivingHQ and Office Calendar PRs are merged and deployed,
set `CALCOM_URL=https://calendar.livinghq.org` on each LivingHQ control plane.

Test with two different Authentik users: each must reach a distinct Cal.diy
account and booking link. Connect Google or Apple calendars separately inside
each account. The Office agenda currently reads LivingHQ's Google connection;
Cal.diy-only bookings require a later feed integration to appear there.
