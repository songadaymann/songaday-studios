CREATE TABLE poster_sign_in_codes (
  challenge_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX poster_sign_in_codes_email ON poster_sign_in_codes(email, expires_at);
CREATE INDEX poster_sign_in_codes_expiry ON poster_sign_in_codes(expires_at);

CREATE TABLE poster_sign_in_sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX poster_sign_in_sessions_expiry ON poster_sign_in_sessions(expires_at);

CREATE INDEX store_orders_poster_email ON store_orders(lower(trim(json_extract(recipient_json, '$.email'))), created_at DESC)
WHERE payment_intent IS NOT NULL AND json_extract(product_json, '$.storefront') = 'littlepinkmen';
