// Storage helpers supporting S3 / DigitalOcean Spaces / Cloudflare R2
// with clean fallback to the Biz-provided Forge storage proxy.

import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ENV } from './_core/env';

type StorageConfig = { baseUrl: string; apiKey: string };
type S3StorageConfig = {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  endpoint?: string;
  publicUrl?: string;
  forcePathStyle: boolean;
};

let cachedS3Key: string | null = null;
let cachedS3Client: S3Client | null = null;

function validateStorageUrl(raw: string, envName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${envName}: must be a valid URL`);
  }
  const isLocalDev =
    process.env.NODE_ENV !== "production" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !isLocalDev) {
    throw new Error(`Invalid ${envName}: HTTPS is required`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${envName}: credentials in URL are not allowed`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function getS3Config(): S3StorageConfig | null {
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();

  if (!bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }

  const rawEndpoint = process.env.S3_ENDPOINT?.trim();
  const endpoint = rawEndpoint ? validateStorageUrl(rawEndpoint, "S3_ENDPOINT") : undefined;
  const region = process.env.S3_REGION?.trim() || "auto";
  const rawPublicUrl = process.env.S3_PUBLIC_URL?.trim();
  const publicUrl = rawPublicUrl ? validateStorageUrl(rawPublicUrl, "S3_PUBLIC_URL") : undefined;
  const forcePathStyle = process.env.S3_FORCE_PATH_STYLE === "true";

  return {
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    endpoint,
    publicUrl,
    forcePathStyle,
  };
}

function getS3Client(config: S3StorageConfig): S3Client {
  const cacheKey = JSON.stringify([
    config.region,
    config.endpoint ?? "",
    config.forcePathStyle,
    config.accessKeyId,
    config.secretAccessKey,
  ]);
  if (cachedS3Client && cachedS3Key === cacheKey) {
    return cachedS3Client;
  }
  cachedS3Client = new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
  cachedS3Key = cacheKey;
  return cachedS3Client;
}

function encodeKeyPath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

function buildPublicS3Url(config: S3StorageConfig, key: string): string {
  if (!config.publicUrl) {
    throw new Error(
      "S3_PUBLIC_URL is required when storing persistent objects via S3 storage"
    );
  }
  return `${config.publicUrl}/${encodeKeyPath(key)}`;
}

async function resolveS3DownloadUrl(
  client: S3Client,
  config: S3StorageConfig,
  key: string
): Promise<string> {
  if (config.publicUrl) {
    return `${config.publicUrl}/${encodeKeyPath(key)}`;
  }
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: config.bucket, Key: key }),
    { expiresIn: 3600 }
  );
}

/** Voice carriers receive an expiring URL. Keep customer speech off the public storage proxy. */
export async function getOrCreatePrivateReplyAudio(key: string, create: () => Promise<Buffer | null>) {
  if (!/^audio\/sales-reply\/[1-9]\d*\/[a-f0-9]{64}\.ogg$/.test(key)) throw Error('Invalid voice key');
  const config = getS3Config();
  const voiceBucket=process.env.SARI_PRIVATE_VOICE_BUCKET?.trim();
  if (!config || !voiceBucket || voiceBucket === config.bucket && config.publicUrl) return null;
  const client = getS3Client(config);
  const object = { Bucket: voiceBucket, Key: key };
  try { await client.send(new HeadObjectCommand(object)); }
  catch (e) {
    if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw e;
    const body = await create();
    if (!body) return null;
    try { await client.send(new PutObjectCommand({ ...object, Body: body, ContentType: 'audio/ogg',
      CacheControl:'private, no-store', IfNoneMatch:'*' })); }
    catch (writeError) {
      if ((writeError as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw writeError;
    }
  }
  return getSignedUrl(client, new GetObjectCommand(object), { expiresIn: 900 });
}

function getStorageConfig(): StorageConfig {
  const baseUrl = ENV.forgeApiUrl;
  const apiKey = ENV.forgeApiKey;

  if (!baseUrl || !apiKey) {
    throw new Error(
      "Storage proxy credentials missing: set S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY/S3_PUBLIC_URL or BUILT_IN_FORGE_API_URL and BUILT_IN_FORGE_API_KEY"
    );
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey };
}

function buildUploadUrl(baseUrl: string, key: string): URL {
  const url = new URL("v1/storage/upload", ensureTrailingSlash(baseUrl));
  url.searchParams.set("path", key);
  return url;
}

async function buildDownloadUrl(
  baseUrl: string,
  key: string,
  apiKey: string
): Promise<string> {
  const downloadApiUrl = new URL(
    "v1/storage/downloadUrl",
    ensureTrailingSlash(baseUrl)
  );
  downloadApiUrl.searchParams.set("path", key);
  const response = await fetch(downloadApiUrl, {
    method: "GET",
    headers: buildAuthHeaders(apiKey),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const message = await response.text().catch(() => response.statusText);
    throw new Error(
      `Storage download URL failed (${response.status} ${response.statusText}): ${message}`
    );
  }
  const payload = (await response.json()) as { url?: unknown };
  if (typeof payload?.url !== "string" || !payload.url.trim()) {
    throw new Error("Storage download URL response missing url");
  }
  return payload.url;
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function normalizeKey(relKey: string): string {
  const trimmed = relKey.trim().replace(/^\/+/, "");
  if (!trimmed) {
    throw new Error("Storage key must not be empty");
  }
  const segments = trimmed.split("/");
  if (segments.some(seg => seg === "" || seg === "." || seg === "..")) {
    throw new Error("Storage key contains invalid path segments");
  }
  return trimmed;
}

function toFormData(
  data: Buffer | Uint8Array | string,
  contentType: string,
  fileName: string
): FormData {
  const blob =
    typeof data === "string"
      ? new Blob([data], { type: contentType })
      : new Blob([data as any], { type: contentType });
  const form = new FormData();
  form.append("file", blob, fileName || "file");
  return form;
}

function buildAuthHeaders(apiKey: string): HeadersInit {
  return { Authorization: `Bearer ${apiKey}` };
}

export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream",
  options?: { signal?: AbortSignal; acl?: 'public-read' | 'private' }
): Promise<{ key: string; url: string }> {
  const key = normalizeKey(relKey);
  const s3Config = getS3Config();
  if (s3Config) {
    const url = buildPublicS3Url(s3Config, key);
    const client = getS3Client(s3Config);
    const body = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const configuredAcl = process.env.S3_OBJECT_ACL?.trim();
    const resolvedAcl = options?.acl ?? (configuredAcl && configuredAcl !== 'none' ? configuredAcl : undefined);
    await client.send(
      new PutObjectCommand({
        Bucket: s3Config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ...(resolvedAcl ? { ACL: resolvedAcl as any } : {}),
      }),
      { abortSignal: (options?.signal ?? AbortSignal.timeout(30000)) as any }
    );
    return { key, url };
  }

  const { baseUrl, apiKey } = getStorageConfig();
  const uploadUrl = buildUploadUrl(baseUrl, key);
  const formData = toFormData(data, contentType, key.split("/").pop() ?? key);
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: buildAuthHeaders(apiKey),
    body: formData,
    signal: options?.signal ?? AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    const message = await response.text().catch(() => response.statusText);
    throw new Error(
      `Storage upload failed (${response.status} ${response.statusText}): ${message}`
    );
  }
  const payload = (await response.json()) as { url?: unknown };
  if (typeof payload?.url !== "string" || !payload.url.trim()) {
    throw new Error("Storage upload response missing url");
  }
  return { key, url: payload.url };
}

export async function storageGet(relKey: string): Promise<{ key: string; url: string }> {
  const key = normalizeKey(relKey);
  const s3Config = getS3Config();
  if (s3Config) {
    const client = getS3Client(s3Config);
    return {
      key,
      url: await resolveS3DownloadUrl(client, s3Config, key),
    };
  }

  const { baseUrl, apiKey } = getStorageConfig();
  return {
    key,
    url: await buildDownloadUrl(baseUrl, key, apiKey),
  };
}
