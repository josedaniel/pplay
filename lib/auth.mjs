// Service account OAuth token: an RS256-signed JWT exchanged with Google for an access token.
// No libraries: just node:crypto. The token is cached in memory until it expires.

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from './http.mjs';

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const b64url = (data) => Buffer.from(data).toString('base64url');

export function createAuth(keyFile) {
  let key;
  try {
    key = JSON.parse(readFileSync(keyFile, 'utf8'));
  } catch (err) {
    throw new Error(`Can't read the service account key (${keyFile}): ${err.message}`);
  }
  if (key.type !== 'service_account' || !key.private_key || !key.client_email) {
    throw new Error(`${keyFile} doesn't look like a service account JSON key`);
  }
  const tokenUri = key.token_uri ?? 'https://oauth2.googleapis.com/token';
  let cached = null;

  async function token() {
    if (cached && cached.expires - 120_000 > Date.now()) return cached.value;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id }));
    const claims = b64url(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 }));
    const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key.private_key, 'base64url');
    const res = await request(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claims}.${signature}`,
      }).toString(),
      label: 'Get Google token',
    });
    const json = await res.json();
    cached = { value: json.access_token, expires: Date.now() + json.expires_in * 1000 };
    return cached.value;
  }

  return { email: key.client_email, token };
}
