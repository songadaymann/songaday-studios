// The newsletter's AWS pieces, offline: SigV4 signing against AWS's published example, the SES
// client against a fake SES, and SNS signature checks with keys made here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { amzDate, signRequest } from '../aws-sigv4.mjs';
import { formatAddress, sendEmail, sesConfigured } from '../ses.mjs';
import { clearSnsCertCache, confirmSnsSubscription, isSnsUrl, parseSesNotification, spkiFromPem, verifySnsMessage } from '../sns.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

// docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html (and the older
// sigv4-signed-request-examples page): GET iam ListUsers, signed 2015-08-30 12:36:00 UTC.
test('SigV4 matches the AWS documentation example', async () => {
  const signed = await signRequest({
    method: 'GET',
    url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    region: 'us-east-1', service: 'iam',
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    date: new Date('2015-08-30T12:36:00Z')
  });
  assert.equal(signed.canonicalRequest, [
    'GET', '/', 'Action=ListUsers&Version=2010-05-08',
    'content-type:application/x-www-form-urlencoded; charset=utf-8\nhost:iam.amazonaws.com\nx-amz-date:20150830T123600Z\n',
    'content-type;host;x-amz-date',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  ].join('\n'));
  assert.equal(signed.stringToSign.split('\n').at(-1), 'f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59');
  assert.equal(signed.signature, '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  assert.equal(signed.headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  assert.equal(amzDate(new Date('2015-08-30T12:36:00.123Z')), '20150830T123600Z');
});

test('SigV4 sorts and encodes query strings and signs a session token', async () => {
  const signed = await signRequest({
    method: 'post', url: 'https://example.amazonaws.com/a b/?z=1&a=2&a=1&s=x y',
    region: 'us-east-1', service: 'svc', accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'TOKEN',
    date: new Date('2020-01-01T00:00:00Z')
  });
  const lines = signed.canonicalRequest.split('\n');
  assert.equal(lines[0], 'POST');
  assert.equal(lines[1], '/a%2520b/');
  assert.equal(lines[2], 'a=1&a=2&s=x%20y&z=1');
  assert.match(signed.headers.authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token,/);
  assert.equal(signed.headers['x-amz-security-token'], 'TOKEN');
});

const SES_ENV = { AWS_SES_REGION: 'us-east-1', AWS_SES_ACCESS_KEY_ID: 'AKIDTEST', AWS_SES_SECRET_ACCESS_KEY: 'secret' };

function fakeSes(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return typeof answer === 'function' ? answer(calls.at(-1)) : answer;
  };
  return { fetch, calls };
}

test('SES SendEmail sends Simple content with List-Unsubscribe headers, signed', async () => {
  const ses = fakeSes(Response.json({ MessageId: 'msg-1' }));
  const outcome = await sendEmail({ ...SES_ENV, AWS_SES_CONFIGURATION_SET: 'newsletter' }, {
    to: 'fan@example.com',
    from: formatAddress('Jonathan Mann', 'jonathan@news.example'),
    replyTo: 'reply@example.com',
    subject: 'Hello\r\nBcc: evil@example.com',
    text: 'Plain', html: '<p>Plain</p>',
    headers: {
      'List-Unsubscribe': '<https://songaday.studio/newsletter/unsubscribe?t=abc>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    }
  }, { fetch: ses.fetch });
  assert.deepEqual(outcome, { ok: true, messageId: 'msg-1' });
  const [call] = ses.calls;
  assert.equal(call.url, 'https://email.us-east-1.amazonaws.com/v2/email/outbound-emails');
  assert.equal(call.init.method, 'POST');
  assert.match(call.init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-east-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(call.body.FromEmailAddress, '"Jonathan Mann" <jonathan@news.example>');
  assert.deepEqual(call.body.Destination, { ToAddresses: ['fan@example.com'] });
  assert.deepEqual(call.body.ReplyToAddresses, ['reply@example.com']);
  assert.equal(call.body.ConfigurationSetName, 'newsletter');
  const simple = call.body.Content.Simple;
  assert.equal(simple.Subject.Data, 'Hello Bcc: evil@example.com');
  assert.equal(simple.Body.Text.Data, 'Plain');
  assert.equal(simple.Body.Html.Data, '<p>Plain</p>');
  assert.deepEqual(simple.Headers, [
    { Name: 'List-Unsubscribe', Value: '<https://songaday.studio/newsletter/unsubscribe?t=abc>' },
    { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }
  ]);
});

test('SES errors say whether to retry or stop', async () => {
  const error = (status, type) => new Response(JSON.stringify({ message: 'nope' }), { status, headers: { 'x-amzn-ErrorType': `${type}:http://internal.amazon.com/` } });
  const send = (answer) => sendEmail(SES_ENV, { to: 'a@b.c', from: 'x@y.z', subject: 's', text: 't' }, { fetch: fakeSes(answer).fetch });

  const throttled = await send(error(429, 'TooManyRequestsException'));
  assert.equal(throttled.ok, false);
  assert.equal(throttled.retryable, true);
  assert.match(throttled.error, /429 TooManyRequestsException: nope/);
  assert.equal((await send(error(503, 'ServiceUnavailable'))).retryable, true);
  assert.equal((await send(error(400, 'LimitExceededException'))).retryable, true);

  const rejected = await send(error(400, 'MessageRejected'));
  assert.deepEqual([rejected.retryable, rejected.stop], [false, false]);
  const paused = await send(error(400, 'SendingPausedException'));
  assert.deepEqual([paused.retryable, paused.stop], [false, true]);
  // A configuration set that doesn't exist fails every address the same way.
  const noSet = await send(error(404, 'NotFoundException'));
  assert.deepEqual([noSet.retryable, noSet.stop], [false, true]);
  const badKey = await send(error(403, 'UnrecognizedClientException'));
  assert.deepEqual([badKey.retryable, badKey.stop], [false, true]);

  const network = await send(() => { throw new Error('socket hang up'); });
  assert.deepEqual([network.ok, network.retryable], [false, true]);

  assert.equal(sesConfigured({}), false);
  const unconfigured = await sendEmail({}, { to: 'a@b.c', from: 'x@y.z', subject: 's', text: 't' });
  assert.deepEqual([unconfigured.ok, unconfigured.stop], [false, true]);
});

test('addresses with non-ASCII names are encoded, quotes are escaped', () => {
  assert.equal(formatAddress('', 'a@b.c'), 'a@b.c');
  assert.equal(formatAddress('Jo "J" Mann', 'a@b.c'), '"Jo \\"J\\" Mann" <a@b.c>');
  assert.equal(formatAddress('Jöna', 'a@b.c'), `=?UTF-8?B?${Buffer.from('Jöna').toString('base64')}?= <a@b.c>`);
});

// SNS --------------------------------------------------------------------------------------------

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:songaday-newsletter-ses';
const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem';

function snsSign(message, privateKey, version = '2') {
  const fields = message.Type === 'Notification'
    ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  const text = fields.filter((f) => message[f] != null).map((f) => `${f}\n${message[f]}\n`).join('');
  const signer = createSign(version === '1' ? 'RSA-SHA1' : 'RSA-SHA256');
  signer.update(text);
  return { ...message, SignatureVersion: version, Signature: signer.sign(privateKey, 'base64') };
}

const bounce = (type, emails) => ({
  notificationType: 'Bounce',
  mail: { messageId: 'ses-1' },
  bounce: { bounceType: type, bounceSubType: 'General', bouncedRecipients: emails.map((emailAddress) => ({ emailAddress })) }
});

function notification(fields = {}) {
  return {
    Type: 'Notification', MessageId: 'm-1', TopicArn: TOPIC,
    Message: JSON.stringify(bounce('Permanent', ['Gone@Example.com'])),
    Timestamp: new Date().toISOString(), SigningCertURL: CERT_URL, ...fields
  };
}

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' });

test('SNS signatures verify with versions 1 and 2, and the certificate is fetched once', async () => {
  clearSnsCertCache();
  const fetched = [];
  const fetchCert = async (url) => { fetched.push(url); return publicPem; };
  for (const version of ['1', '2']) {
    const outcome = await verifySnsMessage(snsSign(notification({ Subject: 'Bounce' }), keys.privateKey, version), { expectedTopicArn: TOPIC, fetchCert });
    assert.deepEqual(outcome, { ok: true, region: 'us-east-1' });
  }
  assert.deepEqual((await verifySnsMessage(snsSign(notification(), keys.privateKey), { expectedTopicArn: TOPIC, fetchCert })).ok, true);
  // One fetch per hash: the cached key is reused.
  assert.equal(fetched.length, 2);
  assert.ok(fetched.every((url) => url === CERT_URL));
});

test('SNS messages that are forged, altered, stale, from another topic or another host fail', async () => {
  clearSnsCertCache();
  const fetchCert = async () => publicPem;
  const check = (message, options = {}) => verifySnsMessage(message, { expectedTopicArn: TOPIC, fetchCert, ...options });
  const good = snsSign(notification(), keys.privateKey);

  assert.equal((await check({ ...good, Message: JSON.stringify(bounce('Permanent', ['someone@else.com'])) })).reason, 'bad signature');
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal((await check(snsSign(notification(), other.privateKey))).reason, 'bad signature');
  assert.equal((await check(good, { expectedTopicArn: 'arn:aws:sns:us-east-1:999999999999:theirs' })).reason, 'wrong topic');
  assert.equal((await check(good, { expectedTopicArn: '' })).reason, 'NEWSLETTER_SNS_TOPIC_ARN is not set');
  assert.equal((await check({ ...good, SignatureVersion: '3' })).reason, 'unknown signature version');
  assert.equal((await check(good, { now: Date.now() + 7 * 3600 * 1000 })).reason, 'stale timestamp');

  for (const url of [
    'http://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123.pem',
    'https://sns.us-east-1.amazonaws.com.evil.com/SimpleNotificationService-0123.pem',
    'https://evil.com/sns.us-east-1.amazonaws.com/SimpleNotificationService-0123.pem',
    'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123.pem',
    'https://sns.us-east-1.amazonaws.com:8443/SimpleNotificationService-0123.pem',
    'https://user@sns.us-east-1.amazonaws.com/SimpleNotificationService-0123.pem',
    'https://sns.us-east-1.amazonaws.com/other/cert.pem'
  ]) {
    let fetched = false;
    const outcome = await check({ ...good, SigningCertURL: url }, { fetchCert: async () => { fetched = true; return publicPem; } });
    assert.equal(outcome.reason, 'certificate URL is not SNS', url);
    assert.equal(fetched, false, url);
  }
  assert.equal(isSnsUrl('https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription', 'us-east-1'), true);

  // Only a certificate that couldn't be fetched is worth SNS trying again; a forgery isn't.
  assert.equal((await check({ ...good, Message: 'changed' })).transient, undefined);
  clearSnsCertCache();
  const unreachable = await check(good, { fetchCert: async () => { throw new Error('timed out'); } });
  assert.deepEqual([unreachable.ok, unreachable.transient], [false, true]);
});

test('SNS subscription confirmations verify, and only SNS URLs are visited', async () => {
  clearSnsCertCache();
  const subscribeUrl = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=tok`;
  const message = snsSign({
    Type: 'SubscriptionConfirmation', MessageId: 'm-2', Token: 'tok', TopicArn: TOPIC,
    Message: 'You have chosen to subscribe...', SubscribeURL: subscribeUrl,
    Timestamp: new Date().toISOString(), SigningCertURL: CERT_URL
  }, keys.privateKey);
  assert.equal((await verifySnsMessage(message, { expectedTopicArn: TOPIC, fetchCert: async () => publicPem })).ok, true);

  const visited = [];
  const fetch = async (url) => { visited.push(String(url)); return new Response('<ok/>'); };
  assert.equal(await confirmSnsSubscription(message, { fetch }), true);
  assert.equal(await confirmSnsSubscription({ ...message, SubscribeURL: 'https://evil.com/?Action=ConfirmSubscription' }, { fetch }), false);
  assert.deepEqual(visited, [subscribeUrl]);

  const forged = await verifySnsMessage({ ...message, SubscribeURL: 'https://evil.com/' }, { expectedTopicArn: TOPIC, fetchCert: async () => publicPem });
  assert.equal(forged.reason, 'SubscribeURL is not SNS');
});

test('the certificate parser finds the same public key node:crypto does', () => {
  for (const name of ['sns-test-cert.pem', 'sns-test-cert-v3.pem']) {
    const pem = fixture(name);
    const expected = new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' });
    assert.deepEqual(Buffer.from(spkiFromPem(pem)), expected, name);
  }
  assert.throws(() => spkiFromPem('-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----'));
  assert.throws(() => spkiFromPem('nothing here'));
});

// A whole round trip with a real X.509 certificate, the way SNS serves it. Needs openssl to make
// the certificate, so it is skipped where there is none.
test('SNS verification with a certificate made by openssl', async (t) => {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'sns-cert-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
      '-days', '2', '-subj', '/CN=sns.amazonaws.com', '-sha256'], { stdio: 'ignore' });
  } catch {
    if (dir) rmSync(dir, { recursive: true, force: true });
    t.skip('openssl is not available');
    return;
  }
  try {
    clearSnsCertCache();
    const certificate = readFileSync(join(dir, 'cert.pem'), 'utf8');
    const privateKey = readFileSync(join(dir, 'key.pem'), 'utf8');
    const outcome = await verifySnsMessage(snsSign(notification(), privateKey), { expectedTopicArn: TOPIC, fetchCert: async () => certificate });
    assert.deepEqual(outcome, { ok: true, region: 'us-east-1' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SES reports become bounce, complaint or ignore', () => {
  const wrap = (report) => ({ Message: JSON.stringify(report) });
  assert.deepEqual(parseSesNotification(wrap(bounce('Permanent', ['Gone@Example.com', '"Fan" <fan@example.com>', 'gone@example.com']))),
    { action: 'bounce', emails: ['gone@example.com', 'fan@example.com'], messageId: 'ses-1', detail: 'Permanent/General' });
  assert.equal(parseSesNotification(wrap(bounce('Transient', ['a@b.c']))).action, 'ignore');
  assert.equal(parseSesNotification(wrap(bounce('Undetermined', ['a@b.c']))).action, 'ignore');

  const complaint = { eventType: 'Complaint', mail: { messageId: 'ses-2' }, complaint: { complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: 'Angry@Example.com' }] } };
  assert.deepEqual(parseSesNotification(wrap(complaint)), { action: 'complaint', emails: ['angry@example.com'], messageId: 'ses-2', detail: 'abuse' });
  assert.equal(parseSesNotification(wrap({ ...complaint, complaint: { ...complaint.complaint, complaintFeedbackType: 'not-spam' } })).action, 'ignore');
  assert.equal(parseSesNotification(wrap({ notificationType: 'Delivery', mail: {} })).action, 'ignore');
  assert.equal(parseSesNotification({ Message: 'not json' }).action, 'ignore');
});
