// Token OAuth de la cuenta de servicio: un JWT firmado con RS256 que se cambia en Google por un
// access token. Sin librerías: solo node:crypto. El token se guarda en memoria hasta que caduca.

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
    throw new Error(`No puedo leer la clave de la cuenta de servicio (${keyFile}): ${err.message}`);
  }
  if (key.type !== 'service_account' || !key.private_key || !key.client_email) {
    throw new Error(`${keyFile} no parece la clave JSON de una cuenta de servicio`);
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
      label: 'Obtener token de Google',
    });
    const json = await res.json();
    cached = { value: json.access_token, expires: Date.now() + json.expires_in * 1000 };
    return cached.value;
  }

  return { email: key.client_email, token };
}
