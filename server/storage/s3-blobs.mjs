import { AwsClient } from "aws4fetch";

// Optional piece store in any S3-compatible service: AWS S3, MinIO,
// Backblaze B2, Cloudflare R2, Wasabi. Pieces are already encrypted and
// signed; the bucket only ever sees ciphertext.
//
// BLOB_URL=s3://bucket/optional/prefix
// S3_ENDPOINT (omit for AWS), S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY
export function s3Blobs({
  url,
  endpoint,
  region,
  accessKeyId,
  secretAccessKey,
}) {
  const u = new URL(url);
  if (u.protocol !== "s3:" || !u.hostname)
    throw Error("BLOB_URL must be s3://bucket/prefix");
  const bucket = u.hostname;
  const prefix = u.pathname.replace(/^\/+|\/+$/g, "");
  const aws = new AwsClient({
    accessKeyId,
    secretAccessKey,
    region,
    service: "s3",
  });
  // Path-style for custom endpoints (MinIO and most self-hosted), virtual-host for AWS.
  const base = endpoint
    ? endpoint.replace(/\/+$/, "") + "/" + bucket
    : `https://${bucket}.s3.${region}.amazonaws.com`;
  if (
    !/^https:\/\//.test(base) &&
    !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+)(:\d+)?\//.test(
      base + "/",
    )
  )
    throw Error(
      "S3_ENDPOINT must use https (plain http only for a local or same-network service)",
    );
  const object = (key) =>
    base +
    "/" +
    (prefix ? prefix + "/" : "") +
    key.slice(0, 2) +
    "/" +
    key +
    ".frame";
  async function call(method, key, body) {
    const res = await aws.fetch(object(key), {
      method,
      body,
      headers: body ? { "content-type": "application/json" } : undefined,
    });
    if (res.status === 404) return undefined;
    if (!res.ok) throw Error(`S3 ${method} failed with HTTP ${res.status}`);
    return res;
  }
  return {
    kind: "s3",
    async put(key, text) {
      await call("PUT", key, text);
    },
    async get(key) {
      const res = await call("GET", key);
      return res ? await res.text() : undefined;
    },
    async remove(key) {
      await call("DELETE", key);
    },
    async has(key) {
      return (await call("HEAD", key)) !== undefined;
    },
    // Listing a whole bucket on every start is costly; unreferenced pieces
    // from a crash are harmless ciphertext. Integrity is checked on read.
    sweep: async () => 0,
    close: async () => {},
  };
}
