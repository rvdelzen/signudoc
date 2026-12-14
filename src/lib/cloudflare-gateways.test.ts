import assert from "node:assert/strict";
import { test } from "node:test";

import {
  serveStorage,
  withVisitorHeaders,
} from "../../cloudflare/gateways.mjs";
import { createS3StorageService } from "./services/storage/s3.ts";

// The storage gateway in cloudflare/worker.mjs holds every document. It
// answers at a name that only the app's container can reach, which is not
// enough by itself: a request the app is tricked into making to that name
// comes from inside too. So the gateway asks for the install's token, and
// these tests fail if it stops.

const TOKEN = "the-token-of-this-install";
const STORAGE_URL = "http://storage.signudoc.internal/documents/a/doc.pdf";

// A stand-in for an R2 bucket, with the four calls the gateway makes.
function createFakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const describe = (body: Uint8Array) => ({
    body,
    httpEtag: '"etag"',
    httpMetadata: { contentType: "application/pdf" },
    size: body.byteLength,
  });

  return {
    bucket: {
      async delete(key: string) {
        objects.delete(key);
      },
      async get(key: string) {
        const body = objects.get(key);

        return body ? describe(body) : null;
      },
      async head(key: string) {
        const body = objects.get(key);

        return body ? describe(body) : null;
      },
      async put(key: string, body: ArrayBuffer) {
        objects.set(key, new Uint8Array(body));

        return { httpEtag: '"etag"' };
      },
    },
    objects,
  };
}

const signedAs = (accessKeyId: string) => ({
  authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/20260101/auto/s3/aws4_request, SignedHeaders=host, Signature=0`,
});

test("storage refuses a request that carries no token", async () => {
  const { bucket, objects } = createFakeBucket();

  objects.set("a/doc.pdf", new Uint8Array([1, 2, 3]));

  for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
    const response = await serveStorage(
      new Request(STORAGE_URL, {
        body: method === "PUT" ? new Uint8Array([9]) : undefined,
        method,
      }),
      bucket,
      TOKEN,
    );

    assert.equal(response.status, 403, method);
  }

  // Nothing was read, replaced or removed.
  assert.deepEqual([...objects.get("a/doc.pdf")!], [1, 2, 3]);
});

test("storage refuses a wrong token, and any token when it has none itself", async () => {
  const { bucket, objects } = createFakeBucket();

  objects.set("a/doc.pdf", new Uint8Array([1, 2, 3]));

  const attempts: Array<[Record<string, string>, string | undefined]> = [
    [signedAs("a-guess"), TOKEN],
    [signedAs(`${TOKEN}x`), TOKEN],
    [signedAs(TOKEN.slice(0, -1)), TOKEN],
    [{ authorization: `Bearer ${TOKEN}` }, TOKEN],
    [{ authorization: `Basic ${btoa(`${TOKEN}:`)}` }, TOKEN],
    [signedAs(TOKEN), undefined],
    [signedAs(TOKEN), ""],
    [signedAs("undefined"), undefined],
  ];

  for (const [headers, token] of attempts) {
    const response = await serveStorage(
      new Request(STORAGE_URL, { headers }),
      bucket,
      token,
    );

    assert.equal(response.status, 403, JSON.stringify(headers));
  }
});

test("the app's storage driver gets through with the token, and not without it", async () => {
  const { bucket, objects } = createFakeBucket();
  const driver = (accessKeyId: string) =>
    createS3StorageService({
      env: {
        S3_ACCESS_KEY_ID: accessKeyId,
        S3_BUCKET: "documents",
        S3_ENDPOINT: "http://storage.signudoc.internal",
        S3_SECRET_ACCESS_KEY: accessKeyId,
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        serveStorage(new Request(input, init), bucket, TOKEN)) as typeof fetch,
    });

  await driver(TOKEN).putObject({
    body: new Uint8Array([4, 5, 6]),
    contentType: "application/pdf",
    key: "a/doc.pdf",
  });
  assert.deepEqual([...objects.get("a/doc.pdf")!], [4, 5, 6]);
  assert.deepEqual(
    [...(await driver(TOKEN).getObject("a/doc.pdf")).body],
    [4, 5, 6],
  );
  assert.equal((await driver(TOKEN).headObject("a/doc.pdf")).exists, true);

  await assert.rejects(driver("another-install").getObject("a/doc.pdf"), /403/);
  await assert.rejects(driver("another-install").deleteObject("a/doc.pdf"));
  assert.equal(objects.has("a/doc.pdf"), true);

  await driver(TOKEN).deleteObject("a/doc.pdf");
  assert.equal(objects.has("a/doc.pdf"), false);
});

test("the visitor's address reaches the app under the headers it reads", () => {
  const forwarded = withVisitorHeaders(
    new Request("https://sign.example.com/sign/abc", {
      headers: {
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.1",
        "x-signudoc-origin": "https://evil.example",
      },
    }),
  );

  assert.equal(forwarded.headers.get("cf-connecting-ip"), "203.0.113.7");
  assert.equal(forwarded.headers.get("x-forwarded-for"), "203.0.113.7");
  assert.equal(forwarded.headers.get("x-forwarded-host"), "sign.example.com");
  assert.equal(forwarded.headers.get("x-forwarded-proto"), "https");
  assert.equal(
    forwarded.headers.get("x-signudoc-origin"),
    "https://sign.example.com",
  );
});
