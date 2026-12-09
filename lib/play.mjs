// Cliente mínimo de la Google Play Developer API (androidpublisher v3): ediciones, pistas, bundles
// y la subida reanudable del AAB.

import { open, readFile, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError, RETRYABLE, backoffMs, request } from './http.mjs';
import { warn } from './log.mjs';

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications';

const CHUNK = 2 * 1024 * 1024; // múltiplo de 256 KiB, como exige la subida reanudable
const CHUNK_TIMEOUT = 120_000;
const FINAL_TIMEOUT = 300_000; // el último trozo espera a que Play procese el bundle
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
    const json = await this.call('POST', `${pkg}/edits`, { body: {}, label: 'Crear edición' });
    return new Edit(this, pkg, json.id);
  }

  /**
   * Abre una edición, ejecuta `fn` y, si no se ha confirmado, la borra al final (también si falla
   * o si se pulsa Ctrl+C), para no dejar ediciones a medias en Play.
   */
  async withEdit(pkg, fn) {
    const edit = await this.insertEdit(pkg);
    const onSigint = async () => {
      warn('Interrumpido: borrando la edición abierta…');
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
    return this.play.call('GET', `${this.path}/details`, { label: 'Leer detalles de la app' });
  }

  setDetails(details) {
    return this.play.call('PUT', `${this.path}/details`, { body: details, label: 'Actualizar detalles de la app' });
  }

  async tracks() {
    return (await this.play.call('GET', `${this.path}/tracks`, { label: 'Leer pistas' })).tracks ?? [];
  }

  track(name) {
    return this.play.call('GET', `${this.path}/tracks/${encodeURIComponent(name)}`, { label: `Leer pista ${name}` });
  }

  setTrack(name, releases) {
    return this.play.call('PUT', `${this.path}/tracks/${encodeURIComponent(name)}`, {
      body: { track: name, releases },
      label: `Actualizar pista ${name}`,
    });
  }

  async listings() {
    return (await this.play.call('GET', `${this.path}/listings`, { label: 'Leer fichas' })).listings ?? [];
  }

  setListing(language, listing) {
    return this.play.call('PUT', `${this.path}/listings/${encodeURIComponent(language)}`, {
      body: { language, ...listing },
      label: `Actualizar ficha ${language}`,
    });
  }

  async images(language, type) {
    const path = `${this.path}/listings/${encodeURIComponent(language)}/${type}`;
    return (await this.play.call('GET', path, { label: `Leer ${type} (${language})` })).images ?? [];
  }

  deleteImages(language, type) {
    return this.play.call('DELETE', `${this.path}/listings/${encodeURIComponent(language)}/${type}`, {
      label: `Borrar ${type} (${language})`,
    });
  }

  /** Sube una imagen de la ficha (PNG o JPEG, subida simple: pesan poco). */
  async uploadImage(language, type, file) {
    const body = await readFile(file);
    const res = await request(`${UPLOAD}/${this.path}/listings/${encodeURIComponent(language)}/${type}?uploadType=media`, {
      method: 'POST',
      headers: await this.play.headers({ 'content-type': /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png' }),
      body,
      timeoutMs: 120_000,
      label: `Subir ${type} (${language})`,
    });
    return (await res.json()).image;
  }

  async bundles() {
    return (await this.play.call('GET', `${this.path}/bundles`, { label: 'Listar bundles' })).bundles ?? [];
  }

  validate() {
    return this.play.call('POST', `${this.path}:validate`, { label: 'Validar edición', timeoutMs: 120_000 });
  }

  /**
   * Confirma la edición. Con `changesNotSentForReview` los cambios quedan en Play Console sin
   * enviarse a revisión (hace falta cuando la app tiene cambios pendientes hechos a mano).
   */
  async commit({ changesNotSentForReview = false } = {}) {
    let retried = false;
    const query = changesNotSentForReview ? '?changesNotSentForReview=true' : '';
    try {
      await this.play.call('POST', `${this.path}:commit${query}`, {
        label: 'Confirmar edición',
        timeoutMs: 120_000,
        onRetry: () => (retried = true),
      });
      this.committed = true;
    } catch (err) {
      // Si un intento anterior se perdió por la red, puede que Play sí lo confirmara y ahora la
      // edición ya no exista. En ese caso no la borramos y pedimos comprobarlo.
      if (retried && (err.status === 404 || err.status === 400)) {
        this.maybeCommitted = true;
        throw new Error(
          'La confirmación se cortó y al reintentar Play ya no encuentra la edición: probablemente se confirmó. Compruébalo con «pplay status».',
        );
      }
      if (/changesNotSentForReview to true/i.test(err.message)) {
        throw new Error(`${err.message}\n  Play no puede enviar estos cambios a revisión solo (suele pasar si hay cambios pendientes en Play Console). Repite con --no-review y envíalos a revisión desde Play Console → Resumen de la publicación.`);
      }
      if (/changesNotSentForReview must not be set/i.test(err.message)) {
        throw new Error(`${err.message}\n  Esta app envía los cambios a revisión sola: repite sin --no-review.`);
      }
      throw err;
    }
  }

  async delete() {
    await this.play.call('DELETE', this.path, { label: 'Borrar edición', retries: 2 });
  }

  /**
   * Sube el AAB con el protocolo reanudable, en trozos de 2 MB. Si un trozo falla, pregunta a Play
   * cuántos bytes tiene y sigue desde ahí. `onProgress(sent, total, phase)` informa del avance;
   * phase es 'upload' o 'processing' (último trozo enviado, Play revisando el bundle).
   * Devuelve el Bundle de la API ({ versionCode, sha1, sha256 }).
   */
  async uploadBundle(file, onProgress = () => {}) {
    const { size } = await stat(file);
    const start = await request(`${UPLOAD}/${this.path}/bundles?uploadType=resumable`, {
      method: 'POST',
      headers: await this.play.headers({
        'x-upload-content-type': 'application/octet-stream',
        'x-upload-content-length': String(size),
      }),
      label: 'Iniciar subida',
    });
    const session = start.headers.get('location');
    if (!session) throw new Error('Play no devolvió la URL de la sesión de subida');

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
            label: 'Subir trozo',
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

        // Algo falló: esperar, preguntar a Play por dónde va y seguir desde ahí.
        if (++failures > MAX_CHUNK_FAILURES) throw new Error(`La subida falló ${failures} veces seguidas: ${problem}`);
        const wait = backoffMs(failures - 1);
        warn(`${problem}; reanudo la subida (intento ${failures}/${MAX_CHUNK_FAILURES}) en ${Math.round(wait / 1000)} s`);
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
      label: 'Consultar estado de la subida',
    });
    if (res.status === 308) return { offset: rangeEnd(res.headers.get('range')) };
    return { bundle: await res.json() };
  }
}

/** «bytes=0-2097151» → 2097152 (siguiente byte a enviar). Sin cabecera, Play no tiene nada. */
function rangeEnd(range) {
  const m = /bytes=\d+-(\d+)/.exec(range ?? '');
  return m ? Number(m[1]) + 1 : 0;
}

/** Explica un 403/404 de Play en términos de permisos. */
export function explainAccess(err, pkg) {
  // Play responde igual si la app no existe que si la cuenta no la ve: se explican las dos cosas.
  if (err?.status === 404 && /Package not found/i.test(err.message)) {
    return [
      err.message,
      `  Play no encuentra ${pkg}. O la app aún no existe en Play Console, o la cuenta de servicio no tiene acceso.`,
      '  App nueva: créala en Play Console (la API no puede crear apps) y da permisos a la cuenta de servicio.',
      '  App existente: dale permisos a la cuenta de servicio en Play Console → Usuarios y permisos.',
    ].join('\n');
  }
  if (/Only releases with status draft may be created on draft app/i.test(err?.message ?? '')) {
    return [
      err.message,
      '  La app aún no se ha publicado nunca («app en borrador»): Play solo acepta versiones en borrador.',
      '  Repite con --status draft y termina el primer lanzamiento en Play Console (Prueba cerrada → Editar versión → Revisar → Iniciar lanzamiento),',
      '  después de completar las tareas de «Configura tu app» del panel.',
    ].join('\n');
  }
  if (err?.status === 403 || err?.status === 404 || err?.status === 401) {
    return `${err.message}\n  La cuenta de servicio no tiene acceso a ${pkg}: dale permisos en Play Console → Usuarios y permisos.`;
  }
  return err?.message ?? String(err);
}
