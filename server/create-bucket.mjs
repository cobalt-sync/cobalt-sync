import { AwsClient } from "aws4fetch";
import { config } from "./config.mjs";

// One-shot helper for self-hosted S3 servers (RustFS, MinIO, Garage):
// creates BLOB_URL's bucket if it does not exist yet. On AWS, R2 or B2,
// create the bucket in their console instead.
const { blobUrl, s3 } = config();
if (!blobUrl || !s3.endpoint) {
  console.error("Set BLOB_URL and S3_ENDPOINT");
  process.exit(64);
}
const bucket = new URL(blobUrl).hostname;
const aws = new AwsClient({ ...s3, service: "s3" });
const url = s3.endpoint.replace(/\/+$/, "") + "/" + bucket;
for (let attempt = 1; ; attempt++) {
  try {
    const res = await aws.fetch(url, { method: "PUT" });
    if (res.ok || res.status === 409) {
      console.log("Bucket ready:", bucket);
      process.exit(0);
    }
    throw Error("HTTP " + res.status);
  } catch (error) {
    if (attempt >= 30) {
      console.error("Could not create bucket:", error.message);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
