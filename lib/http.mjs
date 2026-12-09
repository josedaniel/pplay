// fetch with a timeout, retries with exponential backoff and readable Google errors.

import { setTimeout as sleep } from 'node:timers/promises';
import { warn } from './log.mjs';

export const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

export class HttpError extends Error {
  constructor(status, message, label) {
    super(label ? `${label}: ${message}` : message);
    this.status = status;
  }
}

/** Human-readable message for a network error or a fetch timeout. */
export function describeNetworkError(err, timeoutMs) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return `no response after ${Math.round(timeoutMs / 1000)} s`;
  }
  const cause = err?.cause;
  return cause?.code ? `${cause.code}${cause.message ? ' (' + cause.message + ')' : ''}` : err?.message ?? String(err);
}

function googleMessage(text) {
  try {
    const e = JSON.parse(text).error;
    if (typeof e === 'string') return e;
    return e?.message;
  } catch {
    return text?.slice(0, 300) || undefined;
  }
}

export function backoffMs(attempt, retryAfter) {
  const ra = Number(retryAfter);
  if (ra > 0) return Math.min(ra * 1000, 60_000);
  return Math.min(1000 * 2 ** attempt, 30_000) * (0.75 + Math.random() * 0.5);
}

/**
 * Makes a request and retries it on network failures, timeouts, 429 and 5xx.
 * 4xx fail immediately with Google's message. Redirects are not followed (the resumable upload
 * uses 308 to say "keep going"), so `okStatuses` allows accepting other codes.
 */
export async function request(url, opts = {}) {
  const { method = 'GET', headers = {}, body, timeoutMs = 30_000, retries = 4, label, okStatuses = [], onRetry } = opts;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const why = describeNetworkError(err, timeoutMs);
      if (attempt >= retries) throw new HttpError(0, `${why} (after ${attempt + 1} attempts)`, label);
      const wait = backoffMs(attempt);
      warn(`${label ?? method}: ${why}; retry ${attempt + 1}/${retries} in ${Math.round(wait / 1000)} s`);
      onRetry?.();
      await sleep(wait);
      continue;
    }
    if (res.ok || okStatuses.includes(res.status)) return res;
    const text = await res.text().catch(() => '');
    const msg = googleMessage(text) ?? res.statusText;
    if (RETRYABLE.has(res.status) && attempt < retries) {
      const wait = backoffMs(attempt, res.headers.get('retry-after'));
      warn(`${label ?? method}: HTTP ${res.status} ${msg}; retry ${attempt + 1}/${retries} in ${Math.round(wait / 1000)} s`);
      onRetry?.();
      await sleep(wait);
      continue;
    }
    throw new HttpError(res.status, `HTTP ${res.status}: ${msg}`, label);
  }
}
