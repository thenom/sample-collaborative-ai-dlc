// File transfer targets returned by the backend. By default they are S3
// presigned requests: a POST form ({ url, fields }), a PUT URL or a GET URL.
// Deployments whose organization only accepts SigV4 header authentication for
// S3 (FILE_TRANSFER_MODE=user-credentials) return an `S3` descriptor instead:
// temporary credentials for exactly one object, with which the browser signs
// the request itself against the bucket's regional endpoint.

export interface S3Transfer {
  method: 'S3';
  operation: 'PutObject' | 'GetObject';
  bucket: string;
  key: string;
  region: string;
  versionId?: string;
  contentType?: string;
  filename?: string;
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    expiration: string;
  };
}

export type PresignedPost = { url: string; fields: Record<string, string> };
export type UploadTarget = PresignedPost | string | S3Transfer;
export type DownloadTarget = string | S3Transfer;

export const isS3Transfer = (target: unknown): target is S3Transfer =>
  typeof target === 'object' && target !== null && (target as S3Transfer).method === 'S3';

const abortError = () => new DOMException('Upload cancelled', 'AbortError');

// Loaded only when a deployment returns a descriptor.
const s3Client = async (target: S3Transfer) => {
  const sdk = await import('@aws-sdk/client-s3');
  const { accessKeyId, secretAccessKey, sessionToken, expiration } = target.credentials;
  const client = new sdk.S3Client({
    region: target.region,
    credentials: { accessKeyId, secretAccessKey, sessionToken, expiration: new Date(expiration) },
    // The SDK's default flexible checksums add headers the one-object session
    // policy does not need and that some proxies strip.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return { sdk, client };
};

const putObject = async (
  target: S3Transfer,
  file: Blob,
  signal: AbortSignal | undefined,
  onProgress?: (percent: number) => void,
) => {
  if (target.operation !== 'PutObject') throw new Error('This transfer is not an upload');
  if (signal?.aborted) throw abortError();
  const { sdk, client } = await s3Client(target);
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    onProgress?.(0);
    await client.send(
      new sdk.PutObjectCommand({
        Bucket: target.bucket,
        Key: target.key,
        Body: file,
        ContentType: target.contentType,
      }),
      { abortSignal: controller.signal },
    );
    onProgress?.(100);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw new Error('File upload failed', { cause: error });
  } finally {
    signal?.removeEventListener('abort', abort);
  }
};

export function sendFileUpload(
  target: UploadTarget,
  file: Blob,
  {
    signal,
    onProgress,
    contentType,
  }: { signal?: AbortSignal; onProgress?: (percent: number) => void; contentType?: string } = {},
): Promise<void> {
  if (isS3Transfer(target)) return putObject(target, file, signal, onProgress);
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    const finish = (error?: Error) => {
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
    });
    request.addEventListener('load', () =>
      finish(
        request.status >= 200 && request.status < 300 ? undefined : new Error('File upload failed'),
      ),
    );
    request.addEventListener('error', () => finish(new Error('File upload failed')));
    request.addEventListener('abort', () => finish(abortError()));
    signal?.addEventListener('abort', abort, { once: true });
    if (typeof target === 'string') {
      request.open('PUT', target);
      if (contentType) request.setRequestHeader('Content-Type', contentType);
      request.send(file);
    } else {
      request.open('POST', target.url);
      const form = new FormData();
      for (const [name, value] of Object.entries(target.fields)) form.append(name, value);
      form.append('file', file);
      request.send(form);
    }
    if (signal?.aborted) request.abort();
  });
}

// A URL the page can use as a link or image source. A presigned URL is
// returned as is. A descriptor is read into memory and returned as a Blob URL
// of the descriptor's type, so callers set the download name themselves.
export async function resolveDownloadUrl(target: DownloadTarget): Promise<string> {
  if (!isS3Transfer(target)) return target;
  if (target.operation !== 'GetObject') throw new Error('This transfer is not a download');
  const { sdk, client } = await s3Client(target);
  const object = await client.send(
    new sdk.GetObjectCommand({
      Bucket: target.bucket,
      Key: target.key,
      ...(target.versionId ? { VersionId: target.versionId } : {}),
    }),
  );
  if (!object.Body) throw new Error('The file is empty or unavailable');
  const bytes = await object.Body.transformToByteArray();
  return URL.createObjectURL(
    new Blob([bytes as BlobPart], { type: target.contentType ?? 'application/octet-stream' }),
  );
}
