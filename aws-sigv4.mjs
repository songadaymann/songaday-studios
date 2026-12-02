// AWS Signature Version 4, written with WebCrypto so the Worker can call Amazon SES without the
// AWS SDK (which would need npm and a bundler, and is far bigger than the few lines signing takes).
// It follows docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html, and the tests
// check it against the worked example on that page.

const encoder = new TextEncoder();

const toHex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const bytesOf = (data) => typeof data === 'string' ? encoder.encode(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data ?? new Uint8Array();

export async function sha256Hex(data) {
  return toHex(await crypto.subtle.digest('SHA-256', bytesOf(data)));
}

async function hmac(key, data) {
  const cryptoKey = await crypto.subtle.importKey('raw', bytesOf(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, bytesOf(data)));
}

// RFC 3986 encoding, which is what AWS means by "URI-encode": everything but A-Z a-z 0-9 - . _ ~
// is percent-encoded, spaces as %20 (never +).
export const uriEncode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// 20150830T123600Z: the timestamp format SigV4 signs and sends in X-Amz-Date.
export const amzDate = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

// Every service but S3 encodes each path segment a second time, on top of the encoding the URL
// already has. SES paths are plain words, so this only matters if one ever isn't.
function canonicalPath(pathname) {
  return pathname.split('/').map(uriEncode).join('/') || '/';
}

function canonicalQuery(searchParams) {
  return [...searchParams].map(([key, value]) => [uriEncode(key), uriEncode(value)])
    .sort(([ka, va], [kb, vb]) => ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('&');
}

// The signing key depends only on the secret, the day, the region and the service.
export async function signingKey(secretAccessKey, day, region, service) {
  const kDate = await hmac('AWS4' + secretAccessKey, day);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

// Signs one request. headers is a plain object; the result is the same headers plus Host,
// X-Amz-Date, X-Amz-Security-Token (only for temporary credentials) and Authorization, ready to
// hand to fetch. canonicalRequest and stringToSign come back too, because they are what to
// compare against when AWS answers SignatureDoesNotMatch.
export async function signRequest({ method = 'GET', url, headers = {}, body = '', region, service, accessKeyId, secretAccessKey, sessionToken, date = new Date() }) {
  if (!accessKeyId || !secretAccessKey) throw new Error('AWS credentials are missing');
  if (!region || !service) throw new Error('AWS region and service are required');
  const target = new URL(url);
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);

  const signed = {};
  for (const [name, value] of Object.entries(headers)) signed[name.toLowerCase()] = String(value);
  signed.host ??= target.host;
  signed['x-amz-date'] = stamp;
  if (sessionToken) signed['x-amz-security-token'] = sessionToken;

  const names = Object.keys(signed).sort();
  // Header values are trimmed and runs of spaces squeezed to one, as the docs say.
  const canonicalHeaders = names.map((name) => `${name}:${signed[name].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const payloadHash = await sha256Hex(body);

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath(target.pathname),
    canonicalQuery(target.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, await sha256Hex(canonicalRequest)].join('\n');
  const signature = toHex(await hmac(await signingKey(secretAccessKey, day, region, service), stringToSign));

  return {
    headers: {
      ...signed,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    },
    signature,
    canonicalRequest,
    stringToSign
  };
}
