import { GoogleAuth } from "google-auth-library";
import type {
  GcsBlobProviderConfig,
  GcsBlobProviderCredentials,
} from "@/types/blob-provider";
import {
  type BlobObject,
  BlobProvider,
  describeBlobProviderError,
} from "./blob-provider";

/**
 * A Google Cloud Storage bucket, written through the Cloud Storage JSON API
 * with Application Default Credentials or a service account key.
 */
export class GcsBlobProvider extends BlobProvider {
  readonly type = "gcs";
  private readonly auth: GoogleAuth;
  private readonly bucket: string;

  constructor(params: {
    config: GcsBlobProviderConfig;
    credentials: GcsBlobProviderCredentials | null;
  }) {
    super(params.config.keyPrefix);
    this.bucket = params.config.bucket;
    this.auth = new GoogleAuth({
      scopes: [STORAGE_SCOPE],
      credentials:
        params.config.authMethod === "service_account_key"
          ? serviceAccountKey(params.credentials)
          : undefined,
    });
  }

  isObjectMissing(error: unknown): boolean {
    const gaxios = error as {
      status?: number;
      message?: string;
      response?: { status?: number; data?: unknown };
    } | null;
    if ((gaxios?.response?.status ?? gaxios?.status) !== 404) return false;
    // A missing bucket is a 404 too, but a setup problem, not a gone object.
    const data = parseBody(gaxios?.response?.data)?.error;
    const message =
      (typeof data === "object" ? data?.message : undefined) ??
      gaxios?.message ??
      "";
    return /no such object/i.test(message);
  }

  describeError(error: unknown): string {
    const gaxios = error as {
      status?: number;
      response?: {
        status?: number;
        data?: unknown;
      };
    };
    const status = gaxios.response?.status ?? gaxios.status;
    // Some failures come back with the JSON body still a string.
    const body = parseBody(gaxios.response?.data);
    const data = body?.error;
    const description = body?.error_description;
    if (typeof data === "string" && description) {
      // OAuth token endpoint: the key itself was refused.
      return `Google rejected the service account key: ${description} (${data}). Check that the key is current and not deleted.`;
    }
    const message = typeof data === "string" ? data : data?.message;
    if (status === 404) {
      return `Bucket "${this.bucket}" or the object was not found. Check the bucket name, and whether a lifecycle rule deleted the object.`;
    }
    if (status === 403 && message) {
      // Only a missing permission gets the grant hint; a 403 can also be a
      // disabled billing account or an org policy.
      return /does not have|permission/i.test(message)
        ? `${message} Grant it roles/storage.objectUser (or storage.objects.create, storage.objects.get and storage.objects.delete) on the bucket.`
        : `HTTP 403: ${message}`;
    }
    if (status === 401) {
      return `Google rejected the credentials (HTTP 401)${message ? `: ${message}` : "."}`;
    }
    if (message) return `HTTP ${status}: ${message}`;
    if (
      error instanceof Error &&
      error.message.includes("Could not load the default credentials")
    ) {
      return "No Application Default Credentials found on the server. Use Workload Identity, attach a service account, set GOOGLE_APPLICATION_CREDENTIALS, or switch to a service account key.";
    }
    return describeBlobProviderError(error);
  }

  protected isAlreadyExists(error: unknown): boolean {
    const gaxios = error as {
      status?: number;
      response?: { status?: number };
    } | null;
    // The `ifGenerationMatch=0` precondition failed: a live object exists.
    return (gaxios?.response?.status ?? gaxios?.status) === 412;
  }

  protected async putObject(params: {
    key: string;
    body: Buffer | string;
    contentType: string;
    ifAbsent: boolean;
  }): Promise<void> {
    const client = await this.auth.getClient();
    await client.request({
      url: `${API}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o`,
      method: "POST",
      params: {
        uploadType: "media",
        name: params.key,
        // Generation 0 means "no live object": the write is then a create.
        ...(params.ifAbsent ? { ifGenerationMatch: 0 } : {}),
      },
      headers: { "Content-Type": params.contentType },
      timeout: REQUEST_TIMEOUT_MS,
      body:
        typeof params.body === "string"
          ? params.body
          : new Uint8Array(params.body),
    });
  }

  protected async getObject(key: string): Promise<Buffer> {
    const client = await this.auth.getClient();
    const response = await client.request<ArrayBuffer>({
      url: objectUrl(this.bucket, key),
      method: "GET",
      params: { alt: "media" },
      responseType: "arraybuffer",
      timeout: REQUEST_TIMEOUT_MS,
    });
    return Buffer.from(response.data);
  }

  protected async deleteObject(key: string): Promise<void> {
    const client = await this.auth.getClient();
    await client.request({
      url: objectUrl(this.bucket, key),
      method: "DELETE",
      timeout: REQUEST_TIMEOUT_MS,
    });
  }

  protected async listObjects(prefix: string): Promise<BlobObject[]> {
    const client = await this.auth.getClient();
    const objects: BlobObject[] = [];
    let pageToken: string | undefined;
    do {
      const response = await client.request<{
        items?: { name: string; size?: string; updated?: string }[];
        nextPageToken?: string;
      }>({
        url: `${API}/storage/v1/b/${encodeURIComponent(this.bucket)}/o`,
        method: "GET",
        params: {
          prefix,
          delimiter: "/",
          fields: "items(name,size,updated),nextPageToken",
          ...(pageToken ? { pageToken } : {}),
        },
        timeout: REQUEST_TIMEOUT_MS,
      });
      for (const item of response.data.items ?? []) {
        // An object at the prefix itself is a folder marker, not a file.
        if (item.name === prefix) continue;
        objects.push({
          key: item.name,
          size: Number(item.size ?? 0),
          modifiedAt: item.updated ? new Date(item.updated) : new Date(0),
        });
      }
      pageToken = response.data.nextPageToken;
    } while (pageToken);
    return objects;
  }

  protected locationOf(key: string): string {
    return `gs://${this.bucket}/${key}`;
  }
}

// === internal ===

const API = "https://storage.googleapis.com";
const REQUEST_TIMEOUT_MS = 30_000;
const STORAGE_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";

function objectUrl(bucket: string, key: string): string {
  return `${API}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}`;
}

type GoogleErrorBody = {
  error?: { message?: string } | string;
  error_description?: string;
};

function parseBody(data: unknown): GoogleErrorBody | undefined {
  const text = bodyText(data);
  if (text === undefined) return data as GoogleErrorBody | undefined;
  try {
    return JSON.parse(text) as GoogleErrorBody;
  } catch {
    // A media read's error is plain text, such as "No such object: …".
    return text.trim() ? { error: { message: text.trim() } } : undefined;
  }
}

/**
 * An error body as text. A media read asks for an ArrayBuffer, so its error
 * body arrives as bytes too.
 */
function bodyText(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8",
    );
  }
  return undefined;
}

function serviceAccountKey(credentials: GcsBlobProviderCredentials | null) {
  if (!credentials) {
    throw new Error("The service account key auth method needs a stored key");
  }
  return JSON.parse(credentials.serviceAccountKey) as {
    client_email: string;
    private_key: string;
  };
}
