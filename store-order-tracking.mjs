import { patronEmail as normalizeEmail, patronHash as hash } from './patron-discounts.mjs';

const CODE_AGE = 10 * 60;
const SESSION_AGE = 7 * 86400;
const TOKEN = /^[a-f0-9]{64}$/;
const COOKIE = '__Host-lpm_orders';
const HEADERS = {
  'Cache-Control': 'private, no-store', 'Vary': 'Cookie', 'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex',
};
const json = (data, status = 200, extra) => Response.json(data, { status, headers: { ...HEADERS, ...extra } });
const cookie = (token, age) => `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');

function randomCode() {
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= 4294000000);
  return String(value[0] % 1000000).padStart(6, '0');
}

async function sendCode(db, env, data, at) {
  const email = normalizeEmail(data?.email);
  const challenge = randomToken();
  const code = randomCode();
  // The browser keeps the challenge. A copy of the database alone cannot be used to guess the code.
  const [challengeHash, codeHash] = await Promise.all([hash(challenge), hash(challenge + ':' + code)]);
  const limit = await db.prepare(`
    INSERT INTO poster_sign_in_codes(challenge_hash, email, code_hash, expires_at)
    SELECT ?, ?, ?, ? WHERE (
      SELECT count(*) FROM poster_sign_in_codes WHERE email = ? AND expires_at > ?
    ) < 3 AND NOT EXISTS (
      SELECT 1 FROM poster_sign_in_codes WHERE email = ? AND expires_at > ?
    )
  `).bind(challengeHash, email, codeHash, at + CODE_AGE, email, at, email, at + CODE_AGE - 30).run();
  if (!limit.meta.changes) return json({ error: 'Please wait before requesting another code.' }, 429);
  try {
    await env.COMMISSION_EMAIL.send({
      to: email,
      from: { email: env.COMMISSION_FROM_EMAIL, name: 'Little Pink Men' },
      subject: 'Your Little Pink Men sign-in code',
      text: `Your Little Pink Men sign-in code is ${code}.\n\nEnter this code on the page where you requested it. It expires in 10 minutes. If you didn't request a code, you can ignore this email.`,
    });
  } catch (error) {
    await db.prepare('DELETE FROM poster_sign_in_codes WHERE challenge_hash = ?').bind(challengeHash).run();
    throw error;
  }
  return json({ challenge }, 202);
}

async function verifyCode(db, data, at) {
  const { challenge, code } = data ?? {};
  if (typeof challenge !== 'string' || !TOKEN.test(challenge) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return json({ error: 'Enter the six-digit code from your email.' }, 400);
  }
  const token = randomToken();
  const [challengeHash, codeHash, tokenHash] = await Promise.all([hash(challenge), hash(challenge + ':' + code), hash(token)]);
  const eligible = 'challenge_hash = ? AND expires_at > ? AND attempts < 5 AND used = 0';
  const [session] = await db.batch([
    db.prepare(`INSERT INTO poster_sign_in_sessions(token_hash, email, expires_at)
      SELECT ?, email, ? FROM poster_sign_in_codes WHERE ${eligible} AND code_hash = ?`)
      .bind(tokenHash, at + SESSION_AGE, challengeHash, at, codeHash),
    db.prepare(`UPDATE poster_sign_in_codes SET attempts = attempts + 1, used = (code_hash = ?)
      WHERE ${eligible}`).bind(codeHash, challengeHash, at),
  ]);
  if (!session.meta.changes) return json({ error: 'That code is incorrect or expired. Try again or request a new code.' }, 400);
  return json({ signedIn: true }, 200, { 'Set-Cookie': cookie(token, SESSION_AGE) });
}

async function readOrders(db, token, at) {
  if (!TOKEN.test(token ?? '')) return json({ error: 'Sign in to see your orders.' }, 401);
  const session = await db.prepare('SELECT email FROM poster_sign_in_sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await hash(token), at).first();
  if (!session) return json({ error: 'Sign in to see your orders.' }, 401);
  const { results } = await db.prepare(`
    SELECT figure, status, created_at, tracking_json, json_extract(product_json, '$.name') AS name,
      json_extract(product_json, '$.size') AS size, json_extract(product_json, '$.frame') AS frame
    FROM store_orders
    WHERE payment_intent IS NOT NULL AND json_extract(product_json, '$.storefront') = 'littlepinkmen'
      AND lower(trim(json_extract(recipient_json, '$.email'))) = ?
    ORDER BY created_at DESC
  `).bind(session.email).all();
  return json({ orders: results.map(({ tracking_json, created_at, ...order }) => ({
    ...order, placedAt: created_at, tracking: JSON.parse(tracking_json),
  })) });
}

export async function handleOrderTracking(request, env, path, readJson) {
  const action = path.slice('/store/track/'.length);
  if (request.method !== (action === 'orders' ? 'GET' : 'POST')) return json({ error: 'Method not allowed.' }, 405);
  if (request.method === 'POST' && request.headers.get('Origin') !== new URL(request.url).origin) {
    return json({ error: 'Please reload the store.' }, 403);
  }
  const db = env.COMMISSIONS_DB;
  if (!db) return json({ error: 'Order tracking is temporarily unavailable.' }, 503);
  const token = request.headers.get('Cookie')?.split(';').map(part => part.trim())
    .find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  const at = Math.floor(Date.now() / 1000);
  try {
    if (action === 'orders') return await readOrders(db, token, at);
    if (action === 'logout') {
      if (TOKEN.test(token ?? '')) {
        await db.prepare('DELETE FROM poster_sign_in_sessions WHERE token_hash = ?').bind(await hash(token)).run();
      }
      return json({ signedIn: false }, 200, { 'Set-Cookie': cookie('', 0) });
    }
    if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
      return json({ error: 'Expected a JSON request.' }, 415);
    }
    if (env.ORDER_SIGN_IN_LIMIT && !(await env.ORDER_SIGN_IN_LIMIT.limit({
      key: request.headers.get('CF-Connecting-IP') ?? 'unknown',
    })).success) return json({ error: 'Please wait a minute and try again.' }, 429);
    const data = await readJson(request);
    if (action === 'verify') return await verifyCode(db, data, at);
    if (!env.COMMISSION_EMAIL || !env.COMMISSION_FROM_EMAIL) return json({ error: 'Sign-in email is temporarily unavailable.' }, 503);
    return await sendCode(db, env, data, at);
  } catch (error) {
    if (error.message === 'invalid_email' || error.message === 'invalid_request' || error instanceof SyntaxError) {
      return json({ error: 'Please check what you entered and try again.' }, 400);
    }
    console.log('Poster sign-in unavailable', action, error?.name ?? 'error');
    return json({ error: 'Order tracking is temporarily unavailable. Please try again.' }, 503);
  }
}

export async function cleanupPosterSignIns(env, at) {
  if (!env.COMMISSIONS_DB) return;
  await env.COMMISSIONS_DB.batch([
    env.COMMISSIONS_DB.prepare('DELETE FROM poster_sign_in_codes WHERE expires_at <= ?').bind(at),
    env.COMMISSIONS_DB.prepare('DELETE FROM poster_sign_in_sessions WHERE expires_at <= ?').bind(at),
  ]);
}
