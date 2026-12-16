# SignuDoc on Cloudflare

This folder runs [SignuDoc](https://github.com/rvdelzen/signudoc) on Cloudflare instead of Vercel. The app is the same Next.js server in a [Cloudflare Container](https://developers.cloudflare.com/containers/). Documents are kept in an [R2](https://developers.cloudflare.com/r2/) bucket, and email goes out through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) over SMTP. The database is Postgres, from any provider.

Cloudflare support was contributed by [Jonathan Drake (@drake)](https://github.com/drake).

| Part           | On Vercel       | Here                                                      |
| -------------- | --------------- | --------------------------------------------------------- |
| The app        | Vercel Function | A container, started by the Worker in `worker.mjs`        |
| Documents      | Vercel Blob     | An R2 bucket bound to the Worker                          |
| Email          | Resend          | Cloudflare Email Service, over SMTP (`EMAIL_DRIVER=smtp`) |
| Daily cleanup  | Vercel cron     | A cron trigger on the Worker                              |
| Database       | Neon Postgres   | Any Postgres, for example Neon                            |
| Bot protection | Vercel BotID    | Not available. The rate limits still apply.               |

## What you bring

- A Postgres database (`DATABASE_URL`). Cloudflare has none to create for you. [Neon](https://neon.com)'s free plan is enough.
- A Cloudflare account on the Workers Paid plan, because Containers and Email Sending are not on the free plan.
- A domain on that account, here `sign.piialii.net`, with Email Sending turned on for the sending domain.
- A Cloudflare API token with **Email Sending: Edit**, used as the SMTP password.

The Worker, the container and the R2 bucket `signudoc-documents` are made by the deployment. Documents need no keys: the app asks the Worker for them, and the Worker uses its own R2 binding (see `worker.mjs`). It makes a token for each install, gives it to the app when the container starts, and answers only requests for documents that carry it.

## Configuration

`wrangler.jsonc` sets the non-secret settings: `APP_URL=https://sign.piialii.net`, `CLIENT_IP_HEADER=cf-connecting-ip`, `STRICT_SECRETS=1`, `SEAL_TIMESTAMP_URL`, and the SMTP settings (`smtp.mx.cloudflare.net`, port 465, `SMTP_SECURE=true`, `SMTP_USERNAME=api_token`). The site is served only on the custom domain: `workers_dev` and `preview_urls` are off, because a `workers.dev` address would reach the app without passing Cloudflare Access.

Secrets are set on the Worker with `npx wrangler secret put <NAME>`, never in the repository:

| Secret               | What it is                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`       | The Postgres connection string, with connection pooling turned off.                                                                                                                                |
| `BETTER_AUTH_SECRET` | 32 characters or more. Set it yourself and never change it: the key that seals documents is derived from it. Without it the Worker makes one and keeps it in its own storage, which is a fallback. |
| `CRON_SECRET`        | Sent as a bearer token by the daily cleanup. With `STRICT_SECRETS=1`, the cleanup route refuses calls without it, so the cleanup does not run unless it is set.                                    |
| `SETUP_TOKEN`        | Asked for by the first-run setup page.                                                                                                                                                             |
| `SMTP_PASSWORD`      | The Cloudflare API token with Email Sending: Edit.                                                                                                                                                 |

`EMAIL_FROM` is an address on the domain Email Sending is on, such as `documents@sign.piialii.net`. It can be a variable or a secret. Every variable and secret on the Worker reaches the app as an environment variable and wins over the Worker's defaults, so any setting in [`.env.example`](../.env.example) can be set the same way.

## Set it up

1. **Create the database** and copy its connection string with connection pooling turned off.
2. **Create the bucket** once: `npx wrangler r2 bucket create signudoc-documents`.
3. **Set the secrets** listed above. Make `BETTER_AUTH_SECRET` and `CRON_SECRET` with `openssl rand -hex 32`.
4. **Turn on Email Sending** for the sending domain in the Cloudflare dashboard.
5. **Deploy.** With Docker (or [Colima](https://github.com/abiosoft/colima)) running, `npx wrangler deploy -c wrangler.jsonc`. The first deployment takes a few minutes. The domain `sign.piialii.net` must be on the Cloudflare account; the deployment creates its DNS record and certificate.
6. **Open the site** and finish `/setup`, as in [Self-hosting](../docs/self-hosting.md#set-the-site-up). Do this straight away: a new install belongs to whoever sets it up first. `SETUP_TOKEN` guards the page.

The **Deploy to Cloudflare** button in the [README](../README.md) copies the repository and deploys `wrangler.jsonc` as it is. [Deploying to Cloudflare with an agent](../docs/deploy-to-cloudflare-with-an-agent.md) walks through it. The database tables are created, and later updated, each time the container starts.

### Deploying from GitHub

`cloudflare/deploy-cloudflare.yml` deploys every push to `main` that passes CI, with `wrangler deploy -c wrangler.jsonc`. It needs two secrets on the GitHub repository: `CLOUDFLARE_API_TOKEN`, a token that may edit Workers and Containers, and `CLOUDFLARE_ACCOUNT_ID`. Until the token is set, the workflow passes without deploying anything.

The workflow sits in this folder because the token used to push this branch lacks the `workflow` scope. To enable it, copy it once to `.github/workflows/deploy-cloudflare.yml`, using a token with the `workflow` scope or the GitHub web editor, and commit it.

### Cloudflare Access

Put Cloudflare Access over the whole hostname `sign.piialii.net`. That suits two named signers, who sign in through Access. If signers outside that list are ever added, they need to reach the signing pages without logging in. Add an Access policy that bypasses only these paths and leave everything else behind Access:

`/sign/*`, `/api/signing/*`, `/download/*`, `/api/download/*`, `/verify`, `/api/verify`, `/api/brand/logo`, `/_next/*`, `/icon.svg`, `/signer-privacy`, `/electronic-signatures`

### After a deployment

- **Audit trail IP.** Sign a test document, open its audit trail and check that the recorded address is yours, not a Cloudflare address and not empty. If it is wrong, `CLIENT_IP_HEADER` or the Worker's `cf-connecting-ip` header is not reaching the app.
- **Test email.** Under Settings, Organization, set "Send email from" and send a test email. It must arrive, and the page then shows email as working.
- **Verification.** Open `/verify` and verify the sealed PDF from the test document.
- **Daily cleanup.** In the Worker's logs, after 09:00 UTC, check that the cron run did not throw "The daily cleanup answered 401".

## Which files are for Cloudflare

Nearly everything for Cloudflare is in new files: this folder, `wrangler.jsonc` and `.dev.vars.example` at the top of the repository, `.dockerignore`, and the storage driver in `src/lib/services/storage/s3.ts`, with its test. `README.md` has the Cloudflare button, `.gitignore` has two entries for Wrangler, and `src/lib/services/storage.ts` and `src/lib/services/storage/driver.ts` have a few lines for `STORAGE_DRIVER=s3`.

The storage driver also works away from Cloudflare: `STORAGE_DRIVER=s3` takes any S3-compatible store through `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`.

## Things to know

- **The container sleeps** after 15 minutes without a visitor. The next request waits about ten seconds for it to start, which includes the Next.js server and a check for database changes.
- **One container serves the install.** That suits an organization. A busy public service would need more than one, and a change to `worker.mjs`.
- **Uploads go through the app**, not straight to the bucket as on Vercel. Cloudflare accepts request bodies well above SignuDoc's upload limit.
- **Email is SMTP.** Cloudflare has no shared test address, so nothing is sent until "Send email from" (or `EMAIL_FROM`) is on a domain with Email Sending turned on. The message size limit is `SMTP_MAX_MESSAGE_BYTES`, 10 MB by default: larger signed copies go out as download links.
- **Back up the bucket.** Finished documents exist only there.

## Updates

SignuDoc's own update workflow, `.github/workflows/update-signudoc.yml`, works here as it does on any copy: every Monday it merges the latest release into a branch and opens a pull request. Merging it runs CI, and a pass deploys it. Where the pull request says "Vercel builds a preview", there is no preview here: CI is the check.
