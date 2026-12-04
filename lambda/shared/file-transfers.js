import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { AssumeRoleWithWebIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// Browser file transfers. By default (FILE_TRANSFER_MODE unset or
// `presigned`) they use S3 presigned URLs and POST policies, exactly as the
// call sites did before this helper existed.
//
// Some organizations deny presigned S3 requests with a resource control policy
// that only accepts SigV4 header authentication. With
// FILE_TRANSFER_MODE=user-credentials each transfer instead returns an `S3`
// descriptor: temporary credentials for one object, obtained with
// AssumeRoleWithWebIdentity on the caller's own ID token and
// FILE_TRANSFER_ROLE_ARN, which the browser uses to sign the S3 request
// itself. STS takes the SourceIdentity from the token, so S3 data events name
// the person. Call sites authorize the caller before asking for a transfer.

export class FileTransferError extends Error {
  constructor(message, statusCode, options) {
    super(message, options);
    this.name = 'FileTransferError';
    this.statusCode = statusCode;
  }
}

export class FileTransferAuthenticationError extends FileTransferError {
  constructor(message) {
    super(message, 401);
    this.name = 'FileTransferAuthenticationError';
  }
}

export class FileTransferConfigurationError extends FileTransferError {
  constructor(message, options) {
    super(message, 503, options);
    this.name = 'FileTransferConfigurationError';
  }
}

const PRESIGNED = 'presigned';
const USER_CREDENTIALS = 'user-credentials';
const CREDENTIAL_SECONDS = 900;
const UPLOAD_ACTIONS = ['s3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'];

const transferMode = (env) => {
  const mode = env.FILE_TRANSFER_MODE || PRESIGNED;
  if (mode !== PRESIGNED && mode !== USER_CREDENTIALS) {
    throw new FileTransferConfigurationError('The file transfer mode is not supported');
  }
  return mode;
};

export const userCredentialTransfers = (env = process.env) =>
  (env.FILE_TRANSFER_MODE || PRESIGNED) === USER_CREDENTIALS;

const definedOnly = (input) =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));

const callerToken = (event) => {
  const headers = event?.headers ?? {};
  const name = Object.keys(headers).find((header) => header.toLowerCase() === 'authorization');
  const value = name ? String(headers[name] ?? '').trim() : '';
  return value.replace(/^bearer\s*/i, '');
};

// Policy variables keep IAM wildcard characters in an object key literal.
const literalResource = (value) => value.replace(/[$*?]/g, (character) => `\${${character}}`);

export const createFileTransfers = ({
  s3,
  sts,
  env = process.env,
  // Only the flows that upload with a presigned POST pass this.
  createPresignedPost,
} = {}) => {
  let stsClient = sts;

  const userCredentials = async ({ event, bucket, key, actions }) => {
    const roleArn = env.FILE_TRANSFER_ROLE_ARN;
    if (!roleArn) {
      throw new FileTransferConfigurationError('File transfers are not fully configured');
    }
    const token = callerToken(event);
    const subject = event?.requestContext?.authorizer?.claims?.sub;
    if (!token || !subject) {
      throw new FileTransferAuthenticationError('Sign in again to transfer files');
    }
    const partition = roleArn.split(':')[1] || 'aws';
    stsClient ??= new STSClient({});
    let assumed;
    try {
      assumed = await stsClient.send(
        new AssumeRoleWithWebIdentityCommand({
          RoleArn: roleArn,
          RoleSessionName: String(subject)
            .replace(/[^\w+=,.@-]/g, '-')
            .slice(0, 64),
          WebIdentityToken: token,
          DurationSeconds: CREDENTIAL_SECONDS,
          Policy: JSON.stringify({
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: actions,
                Resource: `arn:${partition}:s3:::${literalResource(`${bucket}/${key}`)}`,
              },
            ],
          }),
        }),
      );
    } catch (error) {
      throw new FileTransferConfigurationError('File transfer credentials are unavailable', {
        cause: error,
      });
    }
    const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = assumed.Credentials ?? {};
    return {
      accessKeyId: AccessKeyId,
      secretAccessKey: SecretAccessKey,
      sessionToken: SessionToken,
      expiration: new Date(Expiration).toISOString(),
    };
  };

  const descriptor = async ({ event, operation, bucket, key, actions, ...extra }) => ({
    method: 'S3',
    operation,
    bucket,
    key,
    region: env.AWS_REGION,
    ...definedOnly(extra),
    credentials: await userCredentials({ event, bucket, key, actions }),
  });

  // Presigned: the URL string. User credentials: a GetObject descriptor.
  // `contentType` and `filename` only describe the saved file in that mode,
  // because S3 response overrides need a presigned request.
  const download = async ({
    event,
    bucket,
    key,
    versionId,
    responseContentType,
    responseContentDisposition,
    responseCacheControl,
    contentType = responseContentType,
    filename,
    expiresIn,
  }) => {
    if (transferMode(env) === USER_CREDENTIALS) {
      return descriptor({
        event,
        operation: 'GetObject',
        bucket,
        key,
        actions: versionId ? ['s3:GetObject', 's3:GetObjectVersion'] : ['s3:GetObject'],
        versionId,
        contentType,
        filename,
      });
    }
    return getSignedUrl(
      s3,
      new GetObjectCommand(
        definedOnly({
          Bucket: bucket,
          Key: key,
          VersionId: versionId,
          ResponseContentType: responseContentType,
          ResponseContentDisposition: responseContentDisposition,
          ResponseCacheControl: responseCacheControl,
        }),
      ),
      { expiresIn },
    );
  };

  const uploadDescriptor = ({ event, bucket, key, contentType }) =>
    descriptor({
      event,
      operation: 'PutObject',
      bucket,
      key,
      actions: UPLOAD_ACTIONS,
      contentType,
    });

  // Presigned: the PUT URL string. User credentials: a PutObject descriptor.
  const putUpload = async ({ event, bucket, key, contentType, expiresIn }) => {
    if (transferMode(env) === USER_CREDENTIALS) {
      return uploadDescriptor({ event, bucket, key, contentType });
    }
    return getSignedUrl(
      s3,
      new PutObjectCommand(definedOnly({ Bucket: bucket, Key: key, ContentType: contentType })),
      { expiresIn },
    );
  };

  // Presigned: the POST policy ({ url, fields }) that pins type and size.
  // User credentials: a PutObject descriptor, which cannot pin either, so the
  // caller's post-upload size and type check stays authoritative.
  const postUpload = async ({ event, bucket, key, contentType, exactSize, expiresIn }) => {
    if (transferMode(env) === USER_CREDENTIALS) {
      return uploadDescriptor({ event, bucket, key, contentType });
    }
    return createPresignedPost(s3, {
      Bucket: bucket,
      Key: key,
      Expires: expiresIn,
      Fields: { 'Content-Type': contentType },
      Conditions: [
        ['eq', '$Content-Type', contentType],
        ['content-length-range', exactSize, exactSize],
      ],
    });
  };

  return { download, putUpload, postUpload };
};
