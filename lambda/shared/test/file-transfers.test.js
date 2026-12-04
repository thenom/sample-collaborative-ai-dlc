import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { AssumeRoleWithWebIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  createFileTransfers,
  FileTransferAuthenticationError,
  FileTransferConfigurationError,
  FileTransferError,
  userCredentialTransfers,
} from '../file-transfers.js';

vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn() }));

const s3 = { name: 's3-client' };
const ROLE_ARN = 'arn:aws:iam::000000000000:role/app-file-transfer-test';
const userEnv = {
  FILE_TRANSFER_MODE: 'user-credentials',
  FILE_TRANSFER_ROLE_ARN: ROLE_ARN,
  AWS_REGION: 'eu-west-1',
};
const EXPIRATION = new Date(Date.UTC(2026, 0, 1, 0, 15));
const event = (headers = { Authorization: 'Bearer id-token-1' }, sub = 'user-sub-1') => ({
  headers,
  requestContext: { authorizer: { claims: { sub } } },
});

const sts = mockClient(STSClient);
const stsClient = new STSClient({ region: 'eu-west-1' });
const createPresignedPost = vi.fn();

beforeEach(() => {
  vi.mocked(getSignedUrl).mockReset().mockResolvedValue('https://bucket.s3.example/presigned');
  createPresignedPost
    .mockReset()
    .mockResolvedValue({ url: 'https://bucket.s3.example/', fields: { key: 'k' } });
  sts.reset();
  sts.on(AssumeRoleWithWebIdentityCommand).resolves({
    Credentials: {
      AccessKeyId: 'ASIAEXAMPLE',
      SecretAccessKey: 'secret',
      SessionToken: 'session',
      Expiration: EXPIRATION,
    },
  });
});

const sessionPolicy = () =>
  JSON.parse(sts.commandCalls(AssumeRoleWithWebIdentityCommand)[0].args[0].input.Policy);

describe('presigned mode (default)', () => {
  const transfers = () => createFileTransfers({ s3, sts: stsClient, env: {}, createPresignedPost });

  it('is the default and accepts the explicit value', () => {
    expect(userCredentialTransfers({})).toBe(false);
    expect(userCredentialTransfers({ FILE_TRANSFER_MODE: 'presigned' })).toBe(false);
    expect(userCredentialTransfers(userEnv)).toBe(true);
  });

  it('presigns a download with exactly the given overrides', async () => {
    const url = await transfers().download({
      event: event(),
      bucket: 'artifacts',
      key: 'workflow-exports/i/e.zip',
      responseContentDisposition: 'attachment; filename="e.zip"',
      filename: 'e.zip',
      expiresIn: 900,
    });
    expect(url).toBe('https://bucket.s3.example/presigned');
    const [client, command, options] = vi.mocked(getSignedUrl).mock.calls[0];
    expect(client).toBe(s3);
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toStrictEqual({
      Bucket: 'artifacts',
      Key: 'workflow-exports/i/e.zip',
      ResponseContentDisposition: 'attachment; filename="e.zip"',
    });
    expect(options).toEqual({ expiresIn: 900 });
    expect(sts.calls()).toHaveLength(0);
  });

  it('presigns a versioned download with every override', async () => {
    await transfers().download({
      event: event(),
      bucket: 'artifacts',
      key: 'discussion-attachments/committed/a.png',
      versionId: 'v1',
      responseContentType: 'image/png',
      responseContentDisposition: 'inline',
      responseCacheControl: 'private, no-store',
      expiresIn: 60,
    });
    expect(vi.mocked(getSignedUrl).mock.calls[0][1].input).toStrictEqual({
      Bucket: 'artifacts',
      Key: 'discussion-attachments/committed/a.png',
      VersionId: 'v1',
      ResponseContentType: 'image/png',
      ResponseContentDisposition: 'inline',
      ResponseCacheControl: 'private, no-store',
    });
  });

  it('presigns a PUT upload, with the content type only when given', async () => {
    expect(
      await transfers().putUpload({
        event: event(),
        bucket: 'artifacts',
        key: 'compose-reports/i/r.json',
        contentType: 'application/json',
        expiresIn: 300,
      }),
    ).toBe('https://bucket.s3.example/presigned');
    await transfers().putUpload({ bucket: 'artifacts', key: 'k', expiresIn: 300 });
    const [first, second] = vi.mocked(getSignedUrl).mock.calls;
    expect(first[1]).toBeInstanceOf(PutObjectCommand);
    expect(first[1].input).toStrictEqual({
      Bucket: 'artifacts',
      Key: 'compose-reports/i/r.json',
      ContentType: 'application/json',
    });
    expect(first[2]).toEqual({ expiresIn: 300 });
    expect(second[1].input).toStrictEqual({ Bucket: 'artifacts', Key: 'k' });
  });

  it('creates the presigned POST policy that pins type and size', async () => {
    const post = await transfers().postUpload({
      event: event(),
      bucket: 'artifacts',
      key: 'intent-attachments/staging/i/a.pdf',
      contentType: 'application/pdf',
      exactSize: 42,
      expiresIn: 900,
    });
    expect(post).toStrictEqual({ url: 'https://bucket.s3.example/', fields: { key: 'k' } });
    expect(createPresignedPost).toHaveBeenCalledWith(s3, {
      Bucket: 'artifacts',
      Key: 'intent-attachments/staging/i/a.pdf',
      Expires: 900,
      Fields: { 'Content-Type': 'application/pdf' },
      Conditions: [
        ['eq', '$Content-Type', 'application/pdf'],
        ['content-length-range', 42, 42],
      ],
    });
  });

  it('rejects an unknown mode instead of presigning', async () => {
    const unknown = createFileTransfers({ s3, env: { FILE_TRANSFER_MODE: 'signed-urls' } });
    await expect(unknown.download({ bucket: 'b', key: 'k', expiresIn: 1 })).rejects.toThrow(
      FileTransferConfigurationError,
    );
    expect(getSignedUrl).not.toHaveBeenCalled();
  });
});

describe('user-credentials mode', () => {
  const transfers = (env = userEnv) =>
    createFileTransfers({ s3, sts: stsClient, env, createPresignedPost });

  it('returns a GetObject descriptor with credentials for that one object', async () => {
    const target = await transfers().download({
      event: event(),
      bucket: 'artifacts',
      key: 'discussion-attachments/committed/a.png',
      versionId: 'v1',
      responseContentType: 'image/png',
      responseContentDisposition: 'inline',
      filename: 'a.png',
      expiresIn: 900,
    });
    expect(target).toStrictEqual({
      method: 'S3',
      operation: 'GetObject',
      bucket: 'artifacts',
      key: 'discussion-attachments/committed/a.png',
      region: 'eu-west-1',
      versionId: 'v1',
      contentType: 'image/png',
      filename: 'a.png',
      credentials: {
        accessKeyId: 'ASIAEXAMPLE',
        secretAccessKey: 'secret',
        sessionToken: 'session',
        expiration: EXPIRATION.toISOString(),
      },
    });
    const input = sts.commandCalls(AssumeRoleWithWebIdentityCommand)[0].args[0].input;
    expect(input).toMatchObject({
      RoleArn: ROLE_ARN,
      WebIdentityToken: 'id-token-1',
      RoleSessionName: 'user-sub-1',
      DurationSeconds: 900,
    });
    expect(sessionPolicy()).toEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['s3:GetObject', 's3:GetObjectVersion'],
          Resource: 'arn:aws:s3:::artifacts/discussion-attachments/committed/a.png',
        },
      ],
    });
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it('grants only GetObject for an unversioned download and omits absent fields', async () => {
    const target = await transfers().download({
      event: event(),
      bucket: 'artifacts',
      key: 'workflow-exports/i/e.zip',
      responseContentDisposition: 'attachment; filename="e.zip"',
      expiresIn: 900,
    });
    expect(Object.keys(target)).toEqual([
      'method',
      'operation',
      'bucket',
      'key',
      'region',
      'credentials',
    ]);
    expect(sessionPolicy().Statement[0].Action).toEqual(['s3:GetObject']);
  });

  it.each([
    ['putUpload', { contentType: 'application/json' }],
    ['postUpload', { contentType: 'application/pdf', exactSize: 42 }],
  ])('turns %s into a PutObject descriptor', async (method, extra) => {
    const target = await transfers()[method]({
      event: event(),
      bucket: 'artifacts',
      key: 'compose-reports/i/r.json',
      expiresIn: 300,
      ...extra,
    });
    expect(target).toMatchObject({
      method: 'S3',
      operation: 'PutObject',
      bucket: 'artifacts',
      key: 'compose-reports/i/r.json',
      region: 'eu-west-1',
      contentType: extra.contentType,
    });
    expect(sessionPolicy().Statement).toEqual([
      {
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        Resource: 'arn:aws:s3:::artifacts/compose-reports/i/r.json',
      },
    ]);
    expect(createPresignedPost).not.toHaveBeenCalled();
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it('reads the bearer token case-insensitively and accepts a bare token', async () => {
    await transfers().download({
      event: event({ authorization: 'bearer lower-case' }),
      bucket: 'b',
      key: 'k',
      expiresIn: 1,
    });
    await transfers().download({
      event: event({ AUTHORIZATION: 'raw-token' }),
      bucket: 'b',
      key: 'k',
      expiresIn: 1,
    });
    const tokens = sts
      .commandCalls(AssumeRoleWithWebIdentityCommand)
      .map((call) => call.args[0].input.WebIdentityToken);
    expect(tokens).toEqual(['lower-case', 'raw-token']);
  });

  it('sanitises the session name and keeps it within 64 characters', async () => {
    await transfers().download({
      event: event(undefined, `a b/c:${'x'.repeat(80)}`),
      bucket: 'b',
      key: 'k',
      expiresIn: 1,
    });
    const name = sts.commandCalls(AssumeRoleWithWebIdentityCommand)[0].args[0].input
      .RoleSessionName;
    expect(name).toMatch(/^[\w+=,.@-]{2,64}$/);
    expect(name.startsWith('a-b-c-')).toBe(true);
    expect(name).toHaveLength(64);
  });

  it('keeps wildcard characters in a key literal in the session policy', async () => {
    await transfers().download({ event: event(), bucket: 'b', key: 'r/a*b?$c.md', expiresIn: 1 });
    expect(sessionPolicy().Statement[0].Resource).toBe('arn:aws:s3:::b/r/a${*}b${?}${$}c.md');
  });

  it('uses the partition of the transfer role', async () => {
    await transfers({
      ...userEnv,
      FILE_TRANSFER_ROLE_ARN: 'arn:aws-us-gov:iam::000000000000:role/t',
      AWS_REGION: 'us-gov-west-1',
    }).download({ event: event(), bucket: 'b', key: 'k', expiresIn: 1 });
    expect(sessionPolicy().Statement[0].Resource).toBe('arn:aws-us-gov:s3:::b/k');
  });

  it.each([
    ['no Authorization header', event({})],
    ['an empty bearer token', event({ Authorization: 'Bearer ' })],
    ['no caller subject', event(undefined, '')],
  ])('answers 401 for %s without calling STS', async (_name, request) => {
    const failure = transfers().download({ event: request, bucket: 'b', key: 'k', expiresIn: 1 });
    await expect(failure).rejects.toThrow(FileTransferAuthenticationError);
    await expect(failure).rejects.toMatchObject({ statusCode: 401 });
    expect(sts.calls()).toHaveLength(0);
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it('answers 503 when the transfer role is not configured', async () => {
    const failure = transfers({ FILE_TRANSFER_MODE: 'user-credentials' }).putUpload({
      event: event(),
      bucket: 'b',
      key: 'k',
      expiresIn: 1,
    });
    await expect(failure).rejects.toThrow(FileTransferConfigurationError);
    await expect(failure).rejects.toMatchObject({ statusCode: 503 });
    expect(sts.calls()).toHaveLength(0);
  });

  it('answers 503 when STS refuses, and never falls back to presigning', async () => {
    sts.on(AssumeRoleWithWebIdentityCommand).rejects(new Error('AccessDenied'));
    const failure = transfers().postUpload({
      event: event(),
      bucket: 'b',
      key: 'k',
      contentType: 'text/plain',
      exactSize: 1,
      expiresIn: 1,
    });
    await expect(failure).rejects.toThrow(FileTransferConfigurationError);
    await expect(failure).rejects.toBeInstanceOf(FileTransferError);
    expect(createPresignedPost).not.toHaveBeenCalled();
    expect(getSignedUrl).not.toHaveBeenCalled();
  });
});
