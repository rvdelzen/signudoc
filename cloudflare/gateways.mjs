// What the storage gateway in ./worker.mjs does with a request from the app.
// Kept apart from the Worker so the tests can run it in Node (see
// src/lib/cloudflare-gateways.test.ts).
//
// The gateway takes a token, made once for each install and given to the app
// when its container starts. Being inside the container is not enough: a
// request the app is tricked into making to the gateway name carries no
// token, and is refused.

// The app's S3 driver puts a bucket name first in every path. There is one
// bucket, the one bound to the Worker, so the name is only a placeholder.
export const BUCKET_PLACEHOLDER = "documents";

function sameText(left, right) {
  let difference = left.length ^ right.length;

  // Compares every character, so the time taken does not show how much of
  // a guess was right.
  for (let index = 0; index < left.length; index++) {
    difference |=
      left.charCodeAt(index) ^ right.charCodeAt(index % right.length);
  }

  return difference === 0;
}

function holdsToken(presented, token) {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    typeof presented === "string" &&
    presented.length > 0 &&
    sameText(presented, token)
  );
}

/**
 * The token in a request from the app's S3 driver. The driver signs each
 * request and names its access key id in the Authorization header (see
 * src/lib/services/storage/s3.ts). The Worker gives the app the token as
 * that id.
 */
function storageToken(request) {
  return /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\//.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
}

/**
 * The app's document storage, on an R2 bucket. It answers the four S3-style
 * calls the app's storage driver makes: GET, HEAD, PUT and DELETE of one
 * object.
 */
export async function serveStorage(request, bucket, token) {
  if (!holdsToken(storageToken(request), token)) {
    return new Response("AccessDenied", { status: 403 });
  }

  const path = decodeURIComponent(new URL(request.url).pathname);
  const prefix = `/${BUCKET_PLACEHOLDER}/`;

  if (!path.startsWith(prefix) || path.length === prefix.length) {
    return new Response("InvalidRequest", { status: 400 });
  }

  const key = path.slice(prefix.length);

  switch (request.method) {
    case "GET":
    case "HEAD": {
      const object =
        request.method === "GET"
          ? await bucket.get(key)
          : await bucket.head(key);

      if (!object) {
        return new Response(request.method === "GET" ? "NoSuchKey" : null, {
          status: 404,
        });
      }

      const headers = new Headers({
        "content-length": String(object.size),
        etag: object.httpEtag,
      });

      if (object.httpMetadata?.contentType) {
        headers.set("content-type", object.httpMetadata.contentType);
      }

      return new Response(request.method === "GET" ? object.body : null, {
        headers,
      });
    }
    case "PUT": {
      // "If-None-Match: *" asks R2 to keep an object that is already
      // there. R2 then stores nothing and answers null.
      const stored = await bucket.put(key, await request.arrayBuffer(), {
        httpMetadata: {
          contentType: request.headers.get("content-type") ?? undefined,
        },
        onlyIf:
          request.headers.get("if-none-match") === "*"
            ? new Headers({ "if-none-match": "*" })
            : undefined,
      });

      return stored
        ? new Response(null, { headers: { etag: stored.httpEtag } })
        : new Response("PreconditionFailed", { status: 412 });
    }
    case "DELETE":
      await bucket.delete(key);

      return new Response(null, { status: 204 });
    default:
      return new Response("MethodNotAllowed", { status: 405 });
  }
}

/**
 * A copy of a visitor's request with the headers the app reads the visitor
 * from. The address is the one Cloudflare saw, replacing whatever the
 * visitor sent under the same names. SignuDoc's rate limits and audit trail
 * use it, through CLIENT_IP_HEADER=cf-connecting-ip (see wrangler.jsonc).
 */
export function withVisitorHeaders(request) {
  const forwarded = new Request(request);
  const url = new URL(request.url);
  const clientIp = request.headers.get("cf-connecting-ip") ?? "";

  forwarded.headers.set("cf-connecting-ip", clientIp);
  forwarded.headers.set("x-forwarded-for", clientIp);
  forwarded.headers.set("x-forwarded-host", url.host);
  forwarded.headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  forwarded.headers.set("x-signudoc-origin", url.origin);

  return forwarded;
}
