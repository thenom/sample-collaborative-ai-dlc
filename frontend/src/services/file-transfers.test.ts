import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const s3 = vi.hoisted(() => ({ configs: [] as unknown[], send: vi.fn() }));
vi.mock('@aws-sdk/client-s3', () => {
  class Command {
    input: Record<string, unknown>;
    constructor(input: Record<string, unknown>) {
      this.input = input;
    }
  }
  return {
    S3Client: class {
      constructor(config: unknown) {
        s3.configs.push(config);
      }
      send = s3.send;
    },
    PutObjectCommand: class PutObjectCommand extends Command {},
    GetObjectCommand: class GetObjectCommand extends Command {},
  };
});

import {
  isS3Transfer,
  resolveDownloadUrl,
  sendFileUpload,
  type S3Transfer,
} from './file-transfers';

type Listener = (event?: { lengthComputable: boolean; loaded: number; total: number }) => void;
class FakeRequest {
  static last: FakeRequest | undefined;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown;
  status = 200;
  listeners: Record<string, Listener> = {};
  upload = {
    addEventListener: (_name: string, listener: Listener) => (this.uploadProgress = listener),
  };
  uploadProgress?: Listener;
  constructor() {
    FakeRequest.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  addEventListener(name: string, listener: Listener) {
    this.listeners[name] = listener;
  }
  send(body: unknown) {
    this.body = body;
    this.uploadProgress?.({ lengthComputable: true, loaded: 1, total: 2 });
    queueMicrotask(() => this.listeners.load?.());
  }
  abort() {
    this.listeners.abort?.();
  }
}

const credentials = {
  accessKeyId: 'ASIAEXAMPLE',
  secretAccessKey: 'secret',
  sessionToken: 'session',
  expiration: '2026-01-01T00:15:00.000Z',
};
const descriptor = (overrides: Partial<S3Transfer> = {}): S3Transfer => ({
  method: 'S3',
  operation: 'PutObject',
  bucket: 'artifacts',
  key: 'intent-attachments/staging/i/a.pdf',
  region: 'eu-west-1',
  contentType: 'application/pdf',
  credentials,
  ...overrides,
});

beforeEach(() => {
  s3.configs.length = 0;
  FakeRequest.last = undefined;
  s3.send.mockReset();
  vi.stubGlobal('XMLHttpRequest', FakeRequest);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:local/1') }));
});

afterEach(() => vi.unstubAllGlobals());

describe('presigned targets', () => {
  it('posts the form fields before the file and reports progress', async () => {
    const onProgress = vi.fn();
    const file = new File(['ab'], 'a.pdf');
    await sendFileUpload({ url: 'https://bucket.example/', fields: { key: 'k' } }, file, {
      onProgress,
    });
    const request = FakeRequest.last!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://bucket.example/');
    const form = request.body as FormData;
    expect([...form.keys()]).toEqual(['key', 'file']);
    expect(onProgress).toHaveBeenCalledWith(50);
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('PUTs the file to a URL with the given content type', async () => {
    const file = new File(['{}'], 'r.json');
    await sendFileUpload('https://bucket.example/put?X-Amz-Signature=x', file, {
      contentType: 'application/json',
    });
    expect(FakeRequest.last).toMatchObject({
      method: 'PUT',
      url: 'https://bucket.example/put?X-Amz-Signature=x',
      headers: { 'Content-Type': 'application/json' },
      body: file,
    });
  });

  it('rejects a failed upload', async () => {
    const send = FakeRequest.prototype.send;
    vi.spyOn(FakeRequest.prototype, 'send').mockImplementation(function (this: FakeRequest, body) {
      this.status = 403;
      send.call(this, body);
    });
    await expect(sendFileUpload('https://bucket.example/put', new File([''], 'x'))).rejects.toThrow(
      'File upload failed',
    );
  });

  it('returns a download URL unchanged', async () => {
    expect(await resolveDownloadUrl('https://bucket.example/get')).toBe(
      'https://bucket.example/get',
    );
    expect(s3.send).not.toHaveBeenCalled();
  });
});

describe('S3 descriptors', () => {
  it('recognises only the S3 descriptor shape', () => {
    expect(isS3Transfer(descriptor())).toBe(true);
    expect(isS3Transfer('https://bucket.example/')).toBe(false);
    expect(isS3Transfer({ url: 'https://bucket.example/', fields: {} })).toBe(false);
  });

  it('signs a PutObject with the temporary credentials and the descriptor type', async () => {
    s3.send.mockResolvedValue({});
    const onProgress = vi.fn();
    const file = new File(['pdf'], 'a.pdf', { type: 'text/plain' });
    await sendFileUpload(descriptor(), file, { onProgress });
    expect(s3.configs[0]).toEqual({
      region: 'eu-west-1',
      credentials: {
        accessKeyId: 'ASIAEXAMPLE',
        secretAccessKey: 'secret',
        sessionToken: 'session',
        expiration: new Date(credentials.expiration),
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    const [command, options] = s3.send.mock.calls[0];
    expect(command.constructor.name).toBe('PutObjectCommand');
    expect(command.input).toEqual({
      Bucket: 'artifacts',
      Key: 'intent-attachments/staging/i/a.pdf',
      Body: file,
      ContentType: 'application/pdf',
    });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    expect(onProgress).toHaveBeenLastCalledWith(100);
    expect(FakeRequest.last).toBeUndefined();
  });

  it('turns an aborted PutObject into an AbortError', async () => {
    const controller = new AbortController();
    s3.send.mockImplementation(
      (_command, { abortSignal }) =>
        new Promise((_resolve, reject) =>
          abortSignal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    );
    const upload = sendFileUpload(descriptor(), new File(['x'], 'x.pdf'), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reads a GetObject into a Blob URL of the descriptor type', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    s3.send.mockResolvedValue({ Body: { transformToByteArray: async () => bytes } });
    const url = await resolveDownloadUrl(
      descriptor({
        operation: 'GetObject',
        key: 'discussion-attachments/committed/a.png',
        versionId: 'v1',
        contentType: 'image/png',
      }),
    );
    expect(url).toBe('blob:local/1');
    const [command] = s3.send.mock.calls[0];
    expect(command.constructor.name).toBe('GetObjectCommand');
    expect(command.input).toEqual({
      Bucket: 'artifacts',
      Key: 'discussion-attachments/committed/a.png',
      VersionId: 'v1',
    });
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBe(3);
  });

  it('rejects a descriptor of the wrong operation', async () => {
    await expect(resolveDownloadUrl(descriptor())).rejects.toThrow('download');
    await expect(
      sendFileUpload(descriptor({ operation: 'GetObject' }), new File([''], 'x')),
    ).rejects.toThrow('upload');
  });
});
