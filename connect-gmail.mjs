// Connects Jonathan's Gmail to the commission emails (commission-gmail.mjs): once, and again
// whenever the admin or the daily summary says Gmail needs connecting (a new Google password
// does that). Run it on his Mac, from this folder, with the file Google gave him for his OAuth
// client (README, Commissions, "Sending from your Gmail"):
//
//   node connect-gmail.mjs ~/Downloads/client_secret_….json
//
// It opens Google's sign-in in the browser and asks for one permission, sending email as him
// (it can't read his mail). Then it sends him a test email from his Gmail, and stores the four
// secrets on the songaday-studios Worker with wrangler. Nothing is written to disk, and the only
// thing it prints is the address he signed in as.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gmailAccessToken, sendViaGmail } from './commission-gmail.mjs';

const SEND = 'https://www.googleapis.com/auth/gmail.send';
const fail = (message) => {
  console.error(`\n${message}`);
  process.exit(1);
};

const file = process.argv[2];
if (!file) fail('Usage: node connect-gmail.mjs <the client_secret_….json file Google gave you>');
let client;
try {
  client = JSON.parse(await readFile(file, 'utf8'));
} catch {
  fail(`Couldn't read ${file} as the JSON file Google gave you.`);
}
const { client_id: clientId, client_secret: clientSecret } = client.installed ?? client.web ?? {};
if (!clientId || !clientSecret) fail('That file has no client ID and secret in it. Download the JSON of a "Desktop app" OAuth client.');

// Google's sign-in, answered by a one-time page on this Mac (PKCE, and a state to match).
const verifier = randomBytes(32).toString('base64url');
const state = randomBytes(16).toString('hex');
let redirect;
const code = await new Promise((resolve, reject) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/') return response.writeHead(404).end();
    const got = url.searchParams.get('state') === state ? url.searchParams.get('code') : null;
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end(got ? 'Done. Close this tab and go back to the terminal.' : 'That didn’t work. Go back to the terminal.');
    server.close();
    if (got) resolve(got);
    else reject(new Error(url.searchParams.get('error') || 'Google sent no code back'));
  });
  server.listen(0, '127.0.0.1', () => {
    redirect = `http://127.0.0.1:${server.address().port}`;
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: `openid email ${SEND}`,
      access_type: 'offline', prompt: 'consent', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
    });
    console.log(`Opening Google's sign-in in your browser. Sign in as the address the songs should come from.\nIf no tab opens, paste this into your browser:\n\n${auth}\n`);
    spawn('open', [auth.toString()], { stdio: 'ignore' }).on('error', () => {});
  });
}).catch((error) => fail(`Google sign-in didn't finish: ${error.message}. Run it again.`));

const response = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier })
});
const tokens = await response.json().catch(() => ({}));
if (!response.ok || !tokens.refresh_token) fail(`Google didn't give a lasting permission (${tokens.error ?? response.status}). Run it again.`);
if (!String(tokens.scope).split(' ').includes(SEND)) fail('The permission to send email wasn’t ticked. Run it again and tick it.');
const email = JSON.parse(Buffer.from(String(tokens.id_token).split('.')[1] ?? '', 'base64url').toString() || '{}').email;
if (!email) fail('Google didn’t say which address you signed in as. Run it again.');
console.log(`Signed in as ${email}.`);

// The same calls the Worker makes, so a test that gets through means the Worker's will too.
const secrets = { GMAIL_CLIENT_ID: clientId, GMAIL_CLIENT_SECRET: clientSecret, GMAIL_REFRESH_TOKEN: tokens.refresh_token, GMAIL_FROM: email };
try {
  const env = { ...secrets, COMMISSION_FROM_NAME: 'Jonathan Mann' };
  const text = 'This came from your Gmail, sent by songaday.studio. From now on, the emails Deliver sends (your song is ready, I updated your song) go from here, as replies in each buyer\'s conversation. They show up in your Sent mail, and replies come to your inbox.\n';
  await sendViaGmail(env, await gmailAccessToken(env), {
    to: email, subject: 'songaday.studio can send from your Gmail now', text,
    html: `<!doctype html><html><body><p>${text.trim()}</p></body></html>`
  });
} catch (error) {
  const project = clientId.split('-')[0];
  const off = /has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(error.detail ?? '');
  fail(`The test email didn't go (${error.code ?? error.message}). Nothing was stored.${error.detail ? `\nGoogle says: ${error.detail}` : ''}\n${off
    ? `The Gmail API is off in this client's project. Turn it on here (Enable), wait a minute, and run this again:\nhttps://console.cloud.google.com/apis/library/gmail.googleapis.com?project=${project}`
    : 'If Google says an administrator blocked it, see the README ("Sending from your Gmail").'}`);
}
console.log('Sent you a test email from your Gmail.');

// Straight to the Worker, through wrangler's standard input: never on disk.
const wrangler = spawn('npx', ['wrangler', 'secret', 'bulk'], { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['pipe', 'inherit', 'inherit'] });
wrangler.stdin.end(JSON.stringify(secrets));
const exit = await new Promise((resolve) => wrangler.on('close', resolve));
if (exit !== 0) fail('wrangler couldn’t store the secrets. Run "npx wrangler login", then this again.');
console.log('\nConnected. Deliver and Update emails now go from your Gmail.');
