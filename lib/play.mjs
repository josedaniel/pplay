// Minimal Google Play Developer API client (androidpublisher v3): edits, tracks, bundles
// and the resumable AAB upload.

import { open, readFile, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError, RETRYABLE, backoffMs, request } from './http.mjs';
import { warn } from './log.mjs';

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications';

const CHUNK = 2 * 1024 * 1024; // a multiple of 256 KiB, as the resumable upload requires
const CHUNK_TIMEOUT = 120_000;
const FINAL_TIMEOUT = 300_000; // the last chunk waits for Play to process the bundle
const MAX_CHUNK_FAILURES = 8;

export class Play {
  constructor(auth) {
    this.auth = auth;
  }

  async headers(extra = {}) {
    return { authorization: `Bearer ${await this.auth.token()}`, ...extra };
  }

  async call(method, path, { body, label, timeoutMs, retries, onRetry } = {}) {
    const headers = await this.headers(body !== undefined ? { 'content-type': 'application/json' } : {});
    const res = await request(`${API}/${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      label,
      timeoutMs,
      retries,
      onRetry,
    });
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  async insertEdit(pkg) {
    const json = await this.call('POST', `${pkg}/edits`, { body: {}, label: 'Create edit' });
    return new Edit(this, pkg, json.id);
  }

  /**
   * Opens an edit, runs `fn` and, if it wasn't committed, deletes it at the end (also on failure
   * or Ctrl+C), so no half-done edits are left on Play.
   */
  async withEdit(pkg, fn) {
    const edit = await this.insertEdit(pkg);
    const onSigint = async () => {
      warn('Interrupted: deleting the open edit…');
      if (!edit.committed) await edit.delete().catch(() => {});
      process.exit(130);
    };
    process.once('SIGINT', onSigint);
    try {
      return await fn(edit);
    } finally {
      process.off('SIGINT', onSigint);
      if (!edit.committed && !edit.maybeCommitted) await edit.delete().catch(() => {});
    }
  }
}

export class Edit {
  constructor(play, pkg, id) {
    this.play = play;
    this.pkg = pkg;
    this.id = id;
    this.committed = false;
    this.maybeCommitted = false;
  }

  get path() {
    return `${this.pkg}/edits/${this.id}`;
  }

  details() {
    return this.play.call('GET', `${this.path}/details`, { label: 'Read app details' });
  }

  setDetails(details) {
    return this.play.call('PUT', `${this.path}/details`, { body: details, label: 'Update app details' });
  }

  async tracks() {
    return (await this.play.call('GET', `${this.path}/tracks`, { label: 'Read tracks' })).tracks ?? [];
  }

  track(name) {
    return this.play.call('GET', `${this.path}/tracks/${encodeURIComponent(name)}`, { label: `Read track ${name}` });
  }

  setTrack(name, releases) {
    return this.play.call('PUT', `${this.path}/tracks/${encodeURIComponent(name)}`, {
      body: { track: name, releases },
      label: `Update track ${name}`,
    });
  }

  async listings() {
    return (await this.play.call('GET', `${this.path}/listings`, { label: 'Read listings' })).listings ?? [];
  }

  setListing(language, listing) {
    return this.play.call('PUT', `${this.path}/listings/${encodeURIComponent(language)}`, {
      body: { language, ...listing },
      label: `Update listing ${language}`,
    });
  }

  async images(language, type) {
    const path = `${this.path}/listings/${encodeURIComponent(language)}/${type}`;
    return (await this.play.call('GET', path, { label: `Read ${type} (${language})` })).images ?? [];
  }

  deleteImages(language, type) {
    return this.play.call('DELETE', `${this.path}/listings/${encodeURIComponent(language)}/${type}`, {
      label: `Delete ${type} (${language})`,
    });
  }

  /** Uploads a listing image (PNG or JPEG, simple upload: they are small). */
  async uploadImage(language, type, file) {
    const body = await readFile(file);
    const res = await request(`${UPLOAD}/${this.path}/listings/${encodeURIComponent(language)}/${type}?uploadType=media`, {
      method: 'POST',
      headers: await this.play.headers({ 'content-type': /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png' }),
      body,
      timeoutMs: 120_000,
      label: `Upload ${type} (${language})`,
    });
    return (await res.json()).image;
  }

  async bundles() {
    return (await this.play.call('GET', `${this.path}/bundles`, { label: 'List bundles' })).bundles ?? [];
  }

  validate() {
    return this.play.call('POST', `${this.path}:validate`, { label: 'Validate edit', timeoutMs: 120_000 });
  }

  /**
   * Commits the edit. With `changesNotSentForReview` the changes stay in Play Console without
   * being sent for review (needed when the app has pending changes made by hand).
   */
  async commit({ changesNotSentForReview = false } = {}) {
    let retried = false;
    const query = changesNotSentForReview ? '?changesNotSentForReview=true' : '';
    try {
      await this.play.call('POST', `${this.path}:commit${query}`, {
        label: 'Commit edit',
        timeoutMs: 120_000,
        onRetry: () => (retried = true),
      });
      this.committed = true;
    } catch (err) {
      // If an earlier attempt was lost on the network, Play may have committed it and the edit
      // no longer exists. In that case don't delete it and ask the user to check.
      if (retried && (err.status === 404 || err.status === 400)) {
        this.maybeCommitted = true;
        throw new Error(
          'The commit was interrupted and on retry Play no longer finds the edit: it was probably committed. Check with "pplay status".',
        );
      }
      if (/changesNotSentForReview to true/i.test(err.message)) {
        throw new Error(`${err.message}\n  Play can't send these changes for review automatically (this usually happens when there are pending changes in Play Console). Run again with --no-review and send them for review from Play Console → Publishing overview.`);
      }
      if (/changesNotSentForReview must not be set/i.test(err.message)) {
        throw new Error(`${err.message}\n  This app sends changes for review automatically: run again without --no-review.`);
      }
      throw err;
    }
  }

  async delete() {
    await this.play.call('DELETE', this.path, { label: 'Delete edit', retries: 2 });
  }

  /**
   * Uploads the AAB with the resumable protocol, in 2 MB chunks. If a chunk fails, asks Play how
   * many bytes it has and resumes from there. `onProgress(sent, total, phase)` reports progress;
   * phase is 'upload' or 'processing' (last chunk sent, Play checking the bundle).
   * Returns the API Bundle ({ versionCode, sha1, sha256 }).
   */
  async uploadBundle(file, onProgress = () => {}) {
    const { size } = await stat(file);
    const start = await request(`${UPLOAD}/${this.path}/bundles?uploadType=resumable`, {
      method: 'POST',
      headers: await this.play.headers({
        'x-upload-content-type': 'application/octet-stream',
        'x-upload-content-length': String(size),
      }),
      label: 'Start upload',
    });
    const session = start.headers.get('location');
    if (!session) throw new Error('Play did not return the upload session URL');

    const fh = await open(file);
    try {
      let offset = 0;
      let failures = 0;
      onProgress(0, size, 'upload');
      for (;;) {
        const end = Math.min(offset + CHUNK, size);
        const last = end === size;
        const buf = Buffer.alloc(end - offset);
        await fh.read(buf, 0, buf.length, offset);

        let ticker;
        if (last) {
          onProgress(size, size, 'processing');
          ticker = setInterval(() => onProgress(size, size, 'processing'), 1000);
        }
        let res;
        let problem;
        try {
          res = await request(session, {
            method: 'PUT',
            headers: await this.play.headers({ 'content-range': `bytes ${offset}-${end - 1}/${size}` }),
            body: buf,
            timeoutMs: last ? FINAL_TIMEOUT : CHUNK_TIMEOUT,
            retries: 0,
            okStatuses: [308],
            label: 'Upload chunk',
          });
        } catch (err) {
          if (err instanceof HttpError && err.status && !RETRYABLE.has(err.status)) throw err;
          problem = err.message;
        } finally {
          clearInterval(ticker);
        }

        if (res?.status === 308) {
          offset = rangeEnd(res.headers.get('range'));
          failures = 0;
          onProgress(offset, size, 'upload');
          continue;
        }
        if (res?.ok) return await res.json();

        // Something failed: wait, ask Play how far it got and resume from there.
        if (++failures > MAX_CHUNK_FAILURES) throw new Error(`The upload failed ${failures} times in a row: ${problem}`);
        const wait = backoffMs(failures - 1);
        warn(`${problem}; resuming the upload (attempt ${failures}/${MAX_CHUNK_FAILURES}) in ${Math.round(wait / 1000)} s`);
        await sleep(wait);
        const status = await this.uploadStatus(session, size);
        if (status.bundle) return status.bundle;
        offset = status.offset;
        onProgress(offset, size, 'upload');
      }
    } finally {
      await fh.close();
    }
  }

  async uploadStatus(session, size) {
    const res = await request(session, {
      method: 'PUT',
      headers: await this.play.headers({ 'content-range': `bytes */${size}` }),
      okStatuses: [308],
      timeoutMs: FINAL_TIMEOUT,
      label: 'Query upload status',
    });
    if (res.status === 308) return { offset: rangeEnd(res.headers.get('range')) };
    return { bundle: await res.json() };
  }
}

/** "bytes=0-2097151" → 2097152 (next byte to send). No header means Play has nothing yet. */
function rangeEnd(range) {
  const m = /bytes=\d+-(\d+)/.exec(range ?? '');
  return m ? Number(m[1]) + 1 : 0;
}

/** Explains a Play 403/404 in terms of permissions. */
export function explainAccess(err, pkg) {
  // Play answers the same whether the app doesn't exist or the account can't see it: explain both.
  if (err?.status === 404 && /Package not found/i.test(err.message)) {
    return [
      err.message,
      `  Play can't find ${pkg}. Either the app doesn't exist in Play Console yet, or the service account has no access.`,
      '  New app: create it in Play Console (the API cannot create apps) and grant the service account access.',
      '  Existing app: grant the service account access in Play Console → Users and permissions.',
    ].join('\n');
  }
  if (/Only releases with status draft may be created on draft app/i.test(err?.message ?? '')) {
    return [
      err.message,
      '  The app has never been published ("draft app"): Play only accepts draft releases.',
      '  Run again with --status draft and finish the first rollout in Play Console (Closed testing → Edit release → Review → Start rollout),',
      '  after completing the "Set up your app" tasks on the dashboard.',
    ].join('\n');
  }
  if (err?.status === 403 || err?.status === 404 || err?.status === 401) {
    return `${err.message}\n  The service account has no access to ${pkg}: grant it in Play Console → Users and permissions.`;
  }
  return err?.message ?? String(err);
}
