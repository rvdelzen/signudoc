import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

import {
  BUCKET_PLACEHOLDER,
  serveStorage,
  withVisitorHeaders,
} from "./gateways.mjs";

// Runs SignuDoc on Cloudflare. The app itself is the Next.js server in a
// container (see ./Dockerfile). This Worker is the front door: it starts
// the container when a request arrives, passes every request to it, and
// calls the daily cleanup on a schedule.
//
// It also gives the app its documents without any Cloudflare keys. The app
// asks for them over plain HTTP at a name that exists only inside the
// container. Requests to that name never leave Cloudflare: they are handed
// to the storage gateway below, which uses this Worker's own R2 bucket.
// Email goes out through SMTP (see cloudflare/README.md).
//
// The gateway answers only a request that carries this install's gateway
// token (see ./gateways.mjs). The token is made here and given to the app
// when its container starts, so a request the app is tricked into making to
// that name is refused.
//
// Plain JavaScript, so the app's own typecheck leaves it alone.

const PORT = 8080;
// The container sleeps after this long without a request. The next visitor
// then waits for it to start again.
const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
// Starting covers the database migrations and the Next.js server.
const STARTUP_ATTEMPTS = 300;
// One container serves the whole install.
const INSTANCE_NAME = "app";

const STORAGE_HOST = "storage.signudoc.internal";

/** The app's document storage, on this Worker's R2 bucket. */
export class StorageGateway extends WorkerEntrypoint {
  fetch(request) {
    return serveStorage(request, this.env.DOCUMENTS, this.ctx.props?.token);
  }
}

/** A short stand-in for a set of settings, safe to keep: it reveals none. */
async function fingerprintOf(settings) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(Object.entries(settings).sort())),
  );

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export class SignuDocApp extends DurableObject {
  starting;
  monitoring;
  /** The settings the running container was last seen answering with. */
  ready;

  constructor(ctx, env) {
    super(ctx, env);

    const container = ctx.container;

    if (container?.running) {
      // Restore the timeout and exit monitoring after a restart of this
      // object while its container kept running.
      void ctx.blockConcurrencyWhile(() =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
      this.observeExit();
    }
  }

  async fetch(request) {
    // The public address the site was first reached at. The app needs it
    // for the links in its emails, and the daily cleanup starts the
    // container without a visitor to take it from.
    const publicOrigin = request.headers.get("x-signudoc-origin");

    if (publicOrigin && !(await this.ctx.storage.get("appUrl"))) {
      await this.ctx.storage.put("appUrl", publicOrigin);
    }

    if (!this.env.APP_URL && !(await this.ctx.storage.get("appUrl"))) {
      // Nobody has opened the site yet, so there is nothing to clean up
      // and no address to start the app with.
      return new Response(null, { status: 204 });
    }

    // Share startup across concurrent requests, including after a failed
    // attempt.
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);

    url.protocol = "http:";
    url.host = "container";

    const forwarded = new Request(url, request);

    forwarded.headers.delete("host");
    forwarded.headers.delete("x-signudoc-origin");

    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  /** A secret made once for this install and kept with this object. */
  async storedSecret(name) {
    let secret = await this.ctx.storage.get(name);

    if (!secret) {
      secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      await this.ctx.storage.put(name, secret);
    }

    return secret;
  }

  /** What the app must present to the storage gateway. */
  gatewayToken() {
    return this.storedSecret("gatewayToken");
  }

  /** The environment the app is started with. */
  async containerEnv() {
    const gatewayToken = await this.gatewayToken();

    return {
      // The address the site was first opened at. Set APP_URL on the
      // Worker to use another, such as a domain of your own.
      APP_URL: (await this.ctx.storage.get("appUrl")) ?? "",
      // Signs sessions and derives the seal key. Set BETTER_AUTH_SECRET as
      // a Worker secret: it has to stay the same for the life of the
      // install, and this stored one is only a fallback for a first try.
      BETTER_AUTH_SECRET: await this.storedSecret("authSecret"),
      // Email through Cloudflare Email Service over SMTP. The login is the
      // word "api_token" and the password a Cloudflare API token with
      // Email Sending: Edit, set as the SMTP_PASSWORD secret.
      EMAIL_DRIVER: "smtp",
      SMTP_HOST: "smtp.mx.cloudflare.net",
      SMTP_PORT: "465",
      SMTP_SECURE: "true",
      SMTP_USERNAME: "api_token",
      // Documents through the storage gateway above, which takes the
      // gateway token as the storage driver's access key id.
      S3_ACCESS_KEY_ID: gatewayToken,
      S3_BUCKET: BUCKET_PLACEHOLDER,
      S3_ENDPOINT: `http://${STORAGE_HOST}`,
      // The driver needs one to sign with. The gateway does not check the
      // signature, only the token.
      S3_SECRET_ACCESS_KEY: gatewayToken,
      STORAGE_DRIVER: "s3",
      // Every setting and secret of this Worker, which win over the
      // defaults above. A setting SignuDoc adds later works without a
      // change here.
      ...Object.fromEntries(
        Object.entries(this.env).filter(
          ([, value]) => typeof value === "string",
        ),
      ),
    };
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    const env = await this.containerEnv();
    const fingerprint = await fingerprintOf(env);

    // Already checked, with these settings, since this object woke up.
    if (container.running && this.ready === fingerprint) {
      return;
    }

    // A container keeps the settings it was started with. When one has
    // changed since, such as APP_URL after a move to a new domain, the
    // container is stopped here and started again below.
    if (
      container.running &&
      (await this.ctx.storage.get("startedWith")) !== fingerprint
    ) {
      console.log("A setting changed. Restarting the SignuDoc container.");
      await container.destroy("A setting changed.");
    }

    if (!container.running) {
      // The intercept lasts until the container stops, so it is set at
      // every start. The gateway is told the token to ask for.
      const props = { token: await this.gatewayToken() };

      await container.interceptOutboundHttp(
        STORAGE_HOST,
        this.ctx.exports.StorageGateway({ props }),
      );

      console.log(`Starting the SignuDoc container for ${env.APP_URL}.`);
      container.start({
        // The database is reached over the Internet.
        enableInternet: true,
        env,
        image: container.images.app,
        instance: "basic",
      });
      await this.ctx.storage.put("startedWith", fingerprint);
    }

    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    // "running" means startup was asked for, not that the server answers.
    const port = container.getTcpPort(PORT);

    for (let attempt = 0; attempt < STARTUP_ATTEMPTS; attempt++) {
      try {
        const response = await port.fetch("http://container/", {
          redirect: "manual",
          signal: AbortSignal.timeout(1000),
        });

        // Any answer at all means the server is up.
        await response.body?.cancel();
        this.ready = fingerprint;

        return;
      } catch {
        // Not listening yet.
      }

      await scheduler.wait(200);
    }

    throw new Error(`SignuDoc did not start listening on port ${PORT}.`);
  }

  observeExit() {
    if (this.monitoring) {
      return;
    }

    this.monitoring = this.ctx.container
      .monitor()
      .then(() => console.log("SignuDoc container stopped."))
      .catch((error) => console.error("SignuDoc container failed:", error))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

const worker = {
  async fetch(request, env) {
    const forwarded = withVisitorHeaders(request);

    return env.APP.getByName(INSTANCE_NAME).fetch(forwarded);
  },

  // The daily cleanup, in place of the cron job in vercel.json. The schedule
  // is in wrangler.jsonc.
  async scheduled(_controller, env) {
    const secret = env.RETENTION_JOB_SECRET || env.CRON_SECRET;
    const response = await env.APP.getByName(INSTANCE_NAME).fetch(
      "https://signudoc/api/internal/retention",
      {
        headers: secret ? { authorization: `Bearer ${secret}` } : {},
        method: "POST",
      },
    );

    await response.body?.cancel();

    if (!response.ok) {
      throw new Error(`The daily cleanup answered ${response.status}.`);
    }
  },
};

export default worker;
