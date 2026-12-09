// Los comandos de pplay: status, publish, promote, listing, details y apps.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { createAuth } from './auth.mjs';
import { getApp, readGradleVersion, readListings, readReleaseNotes } from './config.mjs';
import { c, fmtMB, fmtNum, fmtSecs, info, ok, step } from './log.mjs';
import { Play, explainAccess } from './play.mjs';

const TRACK_ORDER = ['production', 'beta', 'alpha', 'internal'];
const TRACK_LABEL = {
  production: 'producción',
  beta: 'prueba abierta',
  alpha: 'prueba cerrada',
  internal: 'prueba interna',
};

const trackName = (t) => (TRACK_LABEL[t] ? `${t} ${c.dim('(' + TRACK_LABEL[t] + ')')}` : t);

function releaseStatus(r) {
  switch (r.status) {
    case 'completed':
      return c.green('completada');
    case 'inProgress':
      return c.cyan(`desplegándose al ${fmtNum((r.userFraction ?? 0) * 100, 0)} %`);
    case 'halted':
      return c.red('detenida');
    case 'draft':
      return c.yellow('borrador');
    default:
      return r.status;
  }
}

const releaseLabel = (r) => `${c.bold(r.name ?? '¿sin nombre?')} ${c.dim('vc ' + (r.versionCodes ?? []).join(', '))}`;

async function confirm(question, yes) {
  if (yes) return;
  if (!process.stdin.isTTY) throw new Error(`${question} Añade --yes para confirmarlo sin preguntar.`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = (await rl.question(`${question} ${c.dim('[s/N]')} `)).trim().toLowerCase();
  rl.close();
  if (!['s', 'si', 'sí', 'y', 'yes'].includes(answer)) throw new Error('Cancelado.');
}

function parseRollout(value) {
  if (value === undefined) return undefined;
  const n = Number(String(value).replace('%', '').replace(',', '.'));
  const fraction = n > 1 ? n / 100 : n;
  if (!(fraction > 0 && fraction < 1)) throw new Error(`--rollout debe estar entre 0 y 1 (o entre 0 y 100 %): ${value}`);
  return fraction;
}

function buildRelease({ name, versionCodes, releaseNotes, status, rollout }) {
  const release = { name, versionCodes: versionCodes.map(String), releaseNotes };
  if (rollout !== undefined) {
    release.status = 'inProgress';
    release.userFraction = rollout;
  } else {
    release.status = status ?? 'completed';
  }
  if (!['completed', 'draft', 'inProgress'].includes(release.status)) throw new Error(`--status no válido: ${release.status} (usa completed o draft)`);
  return release;
}

function makePlay(cfg) {
  return new Play(createAuth(cfg.keyFile));
}

// ── status ──────────────────────────────────────────────────────────────────────────────────────

export async function status(cfg, alias) {
  const app = getApp(cfg, alias);
  const play = makePlay(cfg);
  const { tracks, bundles } = await play
    .withEdit(app.package, async (edit) => ({ tracks: await edit.tracks(), bundles: await edit.bundles() }))
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });

  tracks.sort((a, b) => {
    const ia = TRACK_ORDER.indexOf(a.track);
    const ib = TRACK_ORDER.indexOf(b.track);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.track.localeCompare(b.track);
  });

  const lines = [`${c.bold(app.name)} ${c.dim(app.package)}`, ''];
  for (const t of tracks) {
    lines.push(trackName(t.track));
    const releases = t.releases ?? [];
    if (!releases.length) lines.push(`  ${c.dim('—')}`);
    for (const r of releases) {
      const langs = (r.releaseNotes ?? []).map((n) => n.language).join(', ');
      lines.push(`  ${releaseLabel(r)} · ${releaseStatus(r)}${langs ? c.dim(' · notas: ' + langs) : ''}`);
    }
  }
  const latest = bundles.reduce((max, b) => Math.max(max, b.versionCode), 0);
  lines.push('', c.dim(`${bundles.length} bundles subidos; el último es el versionCode ${latest || '—'}.`));
  const local = readGradleVersion(app.gradleFile);
  if (local.versionCode) lines.push(c.dim(`En el proyecto: ${local.versionName ?? '?'} (versionCode ${local.versionCode}).`));
  process.stdout.write(lines.join('\n') + '\n');
}

// ── publish ─────────────────────────────────────────────────────────────────────────────────────

export async function publish(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const track = opts.track ?? 'alpha';
  const rollout = parseRollout(opts.rollout);
  const explicitAab = Boolean(opts.aab);
  const aab = explicitAab ? opts.aab : app.aab;

  // Compilar (en el Mac, con Gradle) si se pide.
  if (opts.build) {
    if (!app.project || !app.buildTask) throw new Error(`apps.json no define project y buildTask para ${app.alias}`);
    info(`${c.bold('Compilando')} ${c.dim(`./gradlew ${app.buildTask}`)} en ${app.project}`);
    const started = Date.now();
    const r = spawnSync('./gradlew', [app.buildTask], { cwd: app.project, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`Gradle terminó con error (${r.status ?? r.signal})`);
    ok(`Compilado en ${fmtSecs(Date.now() - started)}`);
  }

  // Comprobaciones locales.
  if (!aab || !existsSync(aab)) throw new Error(`No encuentro el AAB: ${aab}${opts.build ? '' : ' (¿falta --build?)'}`);
  const aabStat = statSync(aab);
  const local = readGradleVersion(app.gradleFile);
  if (!explicitAab && !opts.build && local.mtime && local.mtime > aabStat.mtimeMs) {
    throw new Error(`El AAB es anterior al último cambio de ${app.gradleFile}. Recompílalo o usa --build.`);
  }
  const signer = aabSigner(aab);
  if (signer && /CN=Android Debug/i.test(signer)) {
    throw new Error(`El AAB está firmado con la clave de debug (${signer}). Falta la firma de publicación en local.properties del proyecto.`);
  }
  const notesDir = opts.notes ?? app.releaseNotes;
  const releaseNotes = readReleaseNotes(notesDir, app.languages);
  const sha256 = createHash('sha256').update(readFileSync(aab)).digest('hex');

  info(
    [
      `${c.bold(app.name)} ${c.dim(app.package)} → ${trackName(track)}${rollout !== undefined ? ` al ${fmtNum(rollout * 100, 0)} %` : ''}`,
      `  AAB: ${aab} ${c.dim(`(${fmtMB(aabStat.size)}, ${aabStat.mtime.toLocaleString('es-ES')})`)}`,
      signer ? `  Firma: ${signer}` : null,
      local.versionCode ? `  Versión en el proyecto: ${local.versionName ?? '?'} (versionCode ${local.versionCode})` : null,
      `  Notas: ${releaseNotes.map((n) => n.language).join(', ')}`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  if (opts.verbose) for (const n of releaseNotes) info(c.dim(`--- ${n.language}\n${n.text}`));

  if (track === 'production') await confirm('Vas a publicar en PRODUCCIÓN. ¿Seguro?', opts.yes);

  const total = opts['dry-run'] ? 3 : 7;
  const play = makePlay(cfg);
  let s = step(1, total, 'Autenticando con Google');
  await play.auth.token();
  s.done();

  s = step(2, total, 'Creando edición');
  return play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));

      s = step(3, total, 'Comprobando bundles ya subidos');
      const existing = await edit.bundles();
      const already = local.versionCode && existing.find((b) => b.versionCode === local.versionCode);
      s.done();
      if (already) {
        if (already.sha256 && already.sha256 !== sha256) {
          throw new Error(`Play ya tiene el versionCode ${local.versionCode} con otro contenido. Sube el versionCode en ${app.gradleFile}.`);
        }
        info(c.dim(`  El versionCode ${local.versionCode} ya está subido: se reutiliza sin volver a subirlo.`));
      }
      if (opts['dry-run']) {
        ok('Simulación terminada: todo listo para publicar (la edición se descarta).');
        return;
      }

      let versionCode;
      s = step(4, total, 'Subiendo bundle');
      if (already) {
        versionCode = already.versionCode;
        s.done(c.dim('(ya estaba)'));
      } else {
        const started = Date.now();
        const bundle = await edit.uploadBundle(aab, (sent, size, phase) => {
          if (phase === 'processing') {
            s.progress(c.dim(`100 % · Play está procesando el bundle… ${fmtSecs(Date.now() - started)}`));
          } else {
            const secs = (Date.now() - started) / 1000;
            const speed = secs > 0 ? sent / secs : 0;
            s.progress(`${bar(sent / size)} ${fmtNum((sent / size) * 100, 0)} % · ${fmtMB(sent)} de ${fmtMB(size)} · ${fmtMB(speed)}/s`);
          }
        });
        versionCode = bundle.versionCode;
        s.done(c.dim(`versionCode ${versionCode}`));
        if (local.versionCode && versionCode !== local.versionCode && !explicitAab) {
          throw new Error(`El AAB subido tiene versionCode ${versionCode} pero el proyecto dice ${local.versionCode}. ¿AAB antiguo? Usa --build.`);
        }
      }

      const name = local.versionCode === versionCode && local.versionName ? local.versionName : String(versionCode);
      s = step(5, total, `Asignando ${name} a la pista ${track}`);
      await edit.setTrack(track, [buildRelease({ name, versionCodes: [versionCode], releaseNotes, status: opts.status, rollout })]);
      s.done();

      s = step(6, total, 'Validando');
      await edit.validate();
      s.done();

      s = step(7, total, 'Confirmando');
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      if (opts.status === 'draft') ok(`${app.name} ${name} (versionCode ${versionCode}) guardada como borrador en ${track}. Lánzala desde Play Console.`);
      else ok(`${app.name} ${name} (versionCode ${versionCode}) enviada a ${track}. Google la revisará antes de que salga.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

/** Titular del certificado con que se firmó el AAB, según keytool (del JDK). Sin keytool, null. */
function aabSigner(aab) {
  const r = spawnSync('keytool', ['-printcert', '-jarfile', aab], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return /^\s*(?:Owner|Propietario):\s*(.+)$/m.exec(r.stdout)?.[1]?.trim() ?? null;
}

function bar(fraction, width = 20) {
  const full = Math.round(fraction * width);
  return c.cyan('█'.repeat(full)) + c.dim('░'.repeat(width - full));
}

// ── promote ─────────────────────────────────────────────────────────────────────────────────────

export async function promote(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const from = opts.from ?? 'alpha';
  const to = opts.to;
  if (!to) throw new Error('Falta --to (por ejemplo, --to production)');
  if (from === to) throw new Error('--from y --to son la misma pista');
  const rollout = parseRollout(opts.rollout);
  const notesDir = opts.notes ?? (opts['project-notes'] ? app.releaseNotes : null);
  const newNotes = notesDir ? readReleaseNotes(notesDir, app.languages) : null;

  const play = makePlay(cfg);
  const total = 5;
  let s = step(1, total, 'Creando edición');
  await play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));

      s = step(2, total, `Leyendo las pistas ${from} y ${to}`);
      const source = await edit.track(from);
      const target = await edit.track(to);
      s.done();

      const candidates = (source.releases ?? []).filter((r) => r.status !== 'draft' || opts.version);
      let release;
      if (opts.version) release = candidates.find((r) => r.versionCodes?.includes(String(opts.version)));
      else release = candidates.sort((a, b) => maxCode(b) - maxCode(a))[0];
      if (!release) throw new Error(`No hay ninguna versión${opts.version ? ' con versionCode ' + opts.version : ''} en la pista ${from}`);

      const codes = release.versionCodes;
      const inTarget = (target.releases ?? []).find((r) => r.status === 'completed' && codes.every((v) => r.versionCodes?.includes(v)));
      if (inTarget && rollout === undefined) {
        ok(`${releaseLabel(release)} ya está completada en ${to}. Nada que hacer.`);
        return;
      }

      info(`  ${releaseLabel(release)} de ${trackName(from)} → ${trackName(to)}${rollout !== undefined ? ` al ${fmtNum(rollout * 100, 0)} %` : ''}`);
      if (to === 'production') await confirm(`Vas a promocionar ${release.name} a PRODUCCIÓN. ¿Seguro?`, opts.yes);

      s = step(3, total, `Asignando ${release.name} a la pista ${to}`);
      const releaseNotes = newNotes ?? release.releaseNotes ?? [];
      await edit.setTrack(to, [buildRelease({ name: release.name, versionCodes: codes, releaseNotes, status: opts.status, rollout })]);
      s.done();

      s = step(4, total, 'Validando');
      await edit.validate();
      s.done();

      s = step(5, total, 'Confirmando');
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      ok(`${app.name} ${release.name} promocionada de ${from} a ${to}. Google la revisará antes de que salga.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

const maxCode = (r) => Math.max(0, ...(r.versionCodes ?? []).map(Number));

// ── listing ─────────────────────────────────────────────────────────────────────────────────────

const TEXT_FIELDS = ['title', 'shortDescription', 'fullDescription', 'video'];
const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Sube la ficha de la tienda (textos e imágenes de cada idioma) desde la carpeta `listings`.
 * Solo toca lo que cambia: los textos se comparan campo a campo y las imágenes de un tipo se
 * sustituyen enteras si su sha256 o su orden no coinciden. Lo que no está en local no se toca.
 */
export async function listing(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const dir = opts.listings ?? app.listings;
  if (!dir) throw new Error(`apps.json no define listings para ${app.alias} (o usa --listings <carpeta>)`);
  const local = readListings(dir, app.languages);
  info(`${c.bold(app.name)} ${c.dim(app.package)} · ficha desde ${dir}\n  Idiomas: ${local.map((l) => l.language).join(', ')}`);

  const play = makePlay(cfg);
  const total = opts['dry-run'] ? 2 : 5;
  let s = step(1, total, 'Creando edición');
  return play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));

      s = step(2, total, 'Comparando con la ficha de Play');
      const remote = new Map((await edit.listings()).map((l) => [l.language, l]));
      const plan = [];
      for (const l of local) {
        const current = remote.get(l.language) ?? {};
        const fields = TEXT_FIELDS.filter((f) => (l.texts[f] ?? '') !== (current[f] ?? '').trim() && (l.texts[f] !== undefined || current[f]));
        const images = [];
        for (const [type, files] of Object.entries(l.images)) {
          const have = remote.has(l.language) ? (await edit.images(l.language, type)).map((i) => i.sha256) : [];
          const want = files.map(sha256File);
          if (have.join() !== want.join()) images.push({ type, files });
        }
        if (fields.length || images.length) plan.push({ ...l, fields, changedImages: images, isNew: !remote.has(l.language) });
      }
      s.done();

      const untouched = [...remote.keys()].filter((lang) => !local.some((l) => l.language === lang));
      if (untouched.length) info(c.dim(`  En Play pero no en local (no se tocan): ${untouched.join(', ')}`));
      if (!plan.length) {
        ok('La ficha de Play ya coincide con la local. Nada que hacer.');
        return;
      }
      for (const p of plan) {
        const what = [
          ...p.fields.map((f) => f),
          ...p.changedImages.map((i) => `${i.type} (${i.files.length})`),
        ];
        info(`  ${c.bold(p.language)}${p.isNew ? c.yellow(' (nuevo)') : ''}: ${what.join(', ')}`);
        if (opts.verbose) for (const f of p.fields) info(c.dim(`    --- ${f}\n${p.texts[f] ?? '(vacío)'}`));
      }
      if (opts['dry-run']) {
        ok('Simulación terminada: la edición se descarta sin cambiar nada.');
        return;
      }

      s = step(3, total, 'Actualizando textos');
      for (const p of plan) {
        if (!p.fields.length) continue;
        const body = Object.fromEntries(TEXT_FIELDS.map((f) => [f, p.texts[f] ?? '']));
        await edit.setListing(p.language, body);
        s.progress(c.dim(p.language));
      }
      s.done();

      s = step(4, total, 'Subiendo imágenes');
      let uploaded = 0;
      for (const p of plan) {
        for (const { type, files } of p.changedImages) {
          await edit.deleteImages(p.language, type);
          for (const file of files) {
            s.progress(c.dim(`${p.language} ${type} ${++uploaded}`));
            await edit.uploadImage(p.language, type, file);
          }
        }
      }
      s.done(c.dim(`${uploaded} imágenes`));

      s = step(5, total, 'Validando y confirmando');
      await edit.validate();
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      ok(`Ficha de ${app.name} actualizada en ${plan.length} idiomas.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

// ── details ─────────────────────────────────────────────────────────────────────────────────────

// Lo que la API deja cambiar de «Configuración de la tienda»: el contacto y el idioma predeterminado.
// La categoría y la política de privacidad solo se pueden poner en Play Console.
const DETAIL_FIELDS = { contactEmail: 'email', contactWebsite: 'website', contactPhone: 'phone', defaultLanguage: 'language' };

export async function details(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const want = { ...(app.details ?? {}) };
  for (const [field, opt] of Object.entries(DETAIL_FIELDS)) if (opts[opt] !== undefined) want[field] = opts[opt];
  const unknown = Object.keys(want).filter((f) => !(f in DETAIL_FIELDS));
  if (unknown.length) throw new Error(`details en apps.json solo admite ${Object.keys(DETAIL_FIELDS).join(', ')} (sobra: ${unknown.join(', ')})`);
  info(`${c.bold(app.name)} ${c.dim(app.package)} · detalles de la tienda`);

  const play = makePlay(cfg);
  const total = opts['dry-run'] || !Object.keys(want).length ? 2 : 3;
  let s = step(1, total, 'Creando edición');
  return play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));
      s = step(2, total, 'Leyendo detalles');
      const current = await edit.details();
      s.done();
      const changed = Object.keys(want).filter((f) => (want[f] ?? '') !== (current[f] ?? ''));
      for (const f of Object.keys(DETAIL_FIELDS)) {
        const mark = changed.includes(f) ? c.yellow(` → ${want[f] || '(vacío)'}`) : '';
        info(`  ${f}: ${current[f] || c.dim('(vacío)')}${mark}`);
      }
      if (!changed.length) {
        ok(Object.keys(want).length ? 'Los detalles ya coinciden. Nada que hacer.' : 'Sin cambios pedidos (añade details en apps.json o --email/--website/--phone).');
        return;
      }
      if (opts['dry-run']) {
        ok('Simulación terminada: la edición se descarta sin cambiar nada.');
        return;
      }
      s = step(3, total, 'Guardando y confirmando');
      const body = Object.fromEntries(Object.keys(DETAIL_FIELDS).map((f) => [f, want[f] ?? current[f]]).filter(([, v]) => v !== undefined));
      await edit.setDetails(body);
      await edit.validate();
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      ok(`Detalles de ${app.name} actualizados: ${changed.join(', ')}.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

// ── apps ────────────────────────────────────────────────────────────────────────────────────────

export async function apps(cfg) {
  const play = makePlay(cfg);
  process.stdout.write(`Cuenta de servicio: ${play.auth.email}\n\n`);
  for (const alias of Object.keys(cfg.apps)) {
    const app = getApp(cfg, alias);
    try {
      const d = await play.withEdit(app.package, (edit) => edit.details());
      process.stdout.write(`${c.green('✓')} ${c.bold(alias)} ${app.name} ${c.dim(app.package)} ${c.dim('· idioma ' + (d.defaultLanguage ?? '?'))}\n`);
    } catch (err) {
      process.stdout.write(`${c.red('✗')} ${c.bold(alias)} ${app.name} ${c.dim(app.package)}\n  ${explainAccess(err, app.package)}\n`);
    }
  }
}
