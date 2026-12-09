import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fakeD1 } from './fake-cloudflare.mjs';
import { handleLittlePinkMenStore, handleStore } from '../store.mjs';

const sql = (await Promise.all(['0002_store.sql', '0003_store_snapshot.sql', '0011_poster_sign_in.sql']
  .map(file => readFile(new URL('../commission-migrations/' + file, import.meta.url), 'utf8')))).join('\n');
const origin = 'https://littlepinkmen.com';
const email = 'buyer@example.com';
const carrier = 'https://carrier.example.com/track/parcel-1';

function setup(t) {
  const db = fakeD1(sql);
  t.after(() => db.sqlite.close());
  const mail = [];
  const env = {
    COMMISSIONS_DB: db, COMMISSION_FROM_EMAIL: 'songs@example.com',
    COMMISSION_EMAIL: { async send(message) { mail.push(message); } },
  };
  const send = (path, data, headers = {}) => handleLittlePinkMenStore(new Request(origin + '/store/track/' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  }), env);
  async function issue() {
    const response = await send('code', { email: ' Buyer@Example.COM ' });
    assert.equal(response.status, 202);
    assert.equal(mail.at(-1).to, email);
    const code = mail.at(-1).text.match(/\b\d{6}\b/)[0];
    return { ...(await response.json()), code };
  }
  return { db, env, send, issue, mail };
}

test('a code signs in once and reads only paid Little Pink Men orders for the verified email', async t => {
  const { db, env, send, issue } = setup(t);
  for (const [id, address, storefront, payment] of [
    ['paid', 'BUYER@Example.COM', 'littlepinkmen', 'pi_paid'],
    ['unpaid', email, 'littlepinkmen', null],
    ['studio', email, 'studio', 'pi_studio'],
    ['other', 'buyer+other@example.com', 'littlepinkmen', 'pi_other'],
  ]) {
    db.exec(`INSERT INTO store_orders
      (id, figure, variant, price_cents, shipping_cents, recipient_json, shipping_method,
       status, expires_at, payment_intent, tracking_json, created_at, updated_at, product_json)
      VALUES (?, 15, '12x16-unframed', 2900, 500, ?, 'ground', 'in_transit', 1, ?, ?, 1000, 1000, ?)`,
    id, JSON.stringify({ email: address, addressLine1: '123 Private St' }), payment,
    JSON.stringify([{ url: carrier }]), JSON.stringify({ storefront, name: 'Sunshine', size: '12x16', frame: 'none' }));
  }
  assert.equal((await send('orders')).status, 401);
  const credentials = await issue();
  const replies = await Promise.all([send('verify', credentials), send('verify', credentials)]);
  assert.deepEqual(replies.map(response => response.status).sort(), [200, 400]);
  const signedIn = replies.find(response => response.ok);
  const cookie = signedIn.headers.get('Set-Cookie');
  assert.match(cookie, /^__Host-lpm_orders=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=/);
  const headers = { Cookie: cookie.split(';')[0] };
  const response = await send('orders', undefined, headers);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await response.json(), { orders: [{
    figure: 15, status: 'in_transit', name: 'Sunshine', size: '12x16', frame: 'none',
    placedAt: 1000, tracking: [{ url: carrier }],
  }] });
  const studio = new URL('https://songaday.studio/store/track/orders');
  assert.equal(await handleStore(new Request(studio, { headers }), env, studio), null);
  assert.equal((await send('logout', {}, headers)).status, 200);
  assert.equal((await send('orders', undefined, headers)).status, 401);
});

test('codes have a capped retry budget and expire; requests enforce same-origin and resend limits', async t => {
  const { db, send, issue, mail } = setup(t);
  assert.equal((await send('code', { email }, { Origin: 'https://other.example.com' })).status, 403);
  assert.equal((await send('code', undefined)).status, 405);
  assert.equal(mail.length, 0);
  const credentials = await issue();
  assert.equal((await send('code', { email })).status, 429);
  const wrong = credentials.code === '000000' ? '111111' : '000000';
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await send('verify', { ...credentials, code: wrong })).status, 400);
  }
  assert.equal((await send('verify', credentials)).status, 400);
  db.exec('UPDATE poster_sign_in_codes SET expires_at = 1');
  const expiring = await issue();
  db.exec('UPDATE poster_sign_in_codes SET expires_at = 1');
  assert.equal((await send('verify', expiring)).status, 400);
});
