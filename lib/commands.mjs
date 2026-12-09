// The pplay commands: status, publish, promote, listing, details and apps.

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
  production: 'production',
  beta: 'open testing',
  alpha: 'closed testing',
  internal: 'internal testing',
};

const trackName = (t) => (TRACK_LABEL[t] && TRACK_LABEL[t] !== t ? `${t} ${c.dim('(' + TRACK_LABEL[t] + ')')}` : t);

function releaseStatus(r) {
  switch (r.status) {
    case 'completed':
      return c.green('completed');
    case 'inProgress':
      return c.cyan(`rolling out to ${fmtNum((r.userFraction ?? 0) * 100, 0)}%`);
    case 'halted':
      return c.red('halted');
    case 'draft':
      return c.yellow('draft');
    default:
      return r.status;
  }
}

const releaseLabel = (r) => `${c.bold(r.name ?? '(unnamed)')} ${c.dim('vc ' + (r.versionCodes ?? []).join(', '))}`;

async function confirm(question, yes) {
  if (yes) return;
  if (!process.stdin.isTTY) throw new Error(`${question} Add --yes to confirm without prompting.`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = (await rl.question(`${question} ${c.dim('[y/N]')} `)).trim().toLowerCase();
  rl.close();
  if (!['y', 'yes'].includes(answer)) throw new Error('Cancelled.');
}

function parseRollout(value) {
  if (value === undefined) return undefined;
  const n = Number(String(value).replace('%', '').replace(',', '.'));
  const fraction = n > 1 ? n / 100 : n;
  if (!(fraction > 0 && fraction < 1)) throw new Error(`--rollout must be between 0 and 1 (or between 0 and 100%): ${value}`);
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
  if (!['completed', 'draft', 'inProgress'].includes(release.status)) throw new Error(`Invalid --status: ${release.status} (use completed or draft)`);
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
      lines.push(`  ${releaseLabel(r)} · ${releaseStatus(r)}${langs ? c.dim(' · notes: ' + langs) : ''}`);
    }
  }
  const latest = bundles.reduce((max, b) => Math.max(max, b.versionCode), 0);
  lines.push('', c.dim(`${bundles.length} bundles uploaded; the latest is versionCode ${latest || '—'}.`));
  const local = readGradleVersion(app.gradleFile);
  if (local.versionCode) lines.push(c.dim(`In the project: ${local.versionName ?? '?'} (versionCode ${local.versionCode}).`));
  process.stdout.write(lines.join('\n') + '\n');
}

// ── publish ─────────────────────────────────────────────────────────────────────────────────────

export async function publish(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const track = opts.track ?? 'alpha';
  const rollout = parseRollout(opts.rollout);
  const explicitAab = Boolean(opts.aab);
  const aab = explicitAab ? opts.aab : app.aab;

  // Build locally with Gradle if requested.
  if (opts.build) {
    if (!app.project || !app.buildTask) throw new Error(`apps.json does not define project and buildTask for ${app.alias}`);
    info(`${c.bold('Building')} ${c.dim(`./gradlew ${app.buildTask}`)} in ${app.project}`);
    const started = Date.now();
    const r = spawnSync('./gradlew', [app.buildTask], { cwd: app.project, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`Gradle failed (${r.status ?? r.signal})`);
    ok(`Built in ${fmtSecs(Date.now() - started)}`);
  }

  // Local checks.
  if (!aab || !existsSync(aab)) throw new Error(`AAB not found: ${aab}${opts.build ? '' : ' (missing --build?)'}`);
  const aabStat = statSync(aab);
  const local = readGradleVersion(app.gradleFile);
  if (!explicitAab && !opts.build && local.mtime && local.mtime > aabStat.mtimeMs) {
    throw new Error(`The AAB is older than the last change to ${app.gradleFile}. Rebuild it or use --build.`);
  }
  const signer = aabSigner(aab);
  if (signer && /CN=Android Debug/i.test(signer)) {
    throw new Error(`The AAB is signed with the debug key (${signer}). The release signing config is missing from the project's local.properties.`);
  }
  const notesDir = opts.notes ?? app.releaseNotes;
  const releaseNotes = readReleaseNotes(notesDir, app.languages);
  const sha256 = createHash('sha256').update(readFileSync(aab)).digest('hex');

  info(
    [
      `${c.bold(app.name)} ${c.dim(app.package)} → ${trackName(track)}${rollout !== undefined ? ` at ${fmtNum(rollout * 100, 0)}%` : ''}`,
      `  AAB: ${aab} ${c.dim(`(${fmtMB(aabStat.size)}, ${aabStat.mtime.toLocaleString('en-GB')})`)}`,
      signer ? `  Signed by: ${signer}` : null,
      local.versionCode ? `  Project version: ${local.versionName ?? '?'} (versionCode ${local.versionCode})` : null,
      `  Notes: ${releaseNotes.map((n) => n.language).join(', ')}`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  if (opts.verbose) for (const n of releaseNotes) info(c.dim(`--- ${n.language}\n${n.text}`));

  if (track === 'production') await confirm('You are about to publish to PRODUCTION. Are you sure?', opts.yes);

  const total = opts['dry-run'] ? 3 : 7;
  const play = makePlay(cfg);
  let s = step(1, total, 'Authenticating with Google');
  await play.auth.token();
  s.done();

  s = step(2, total, 'Creating edit');
  return play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));

      s = step(3, total, 'Checking already uploaded bundles');
      const existing = await edit.bundles();
      const already = local.versionCode && existing.find((b) => b.versionCode === local.versionCode);
      s.done();
      if (already) {
        if (already.sha256 && already.sha256 !== sha256) {
          throw new Error(`Play already has versionCode ${local.versionCode} with different content. Bump versionCode in ${app.gradleFile}.`);
        }
        info(c.dim(`  versionCode ${local.versionCode} is already uploaded: reusing it without uploading again.`));
      }
      if (opts['dry-run']) {
        ok('Dry run finished: everything is ready to publish (the edit is discarded).');
        return;
      }

      let versionCode;
      s = step(4, total, 'Uploading bundle');
      if (already) {
        versionCode = already.versionCode;
        s.done(c.dim('(already there)'));
      } else {
        const started = Date.now();
        const bundle = await edit.uploadBundle(aab, (sent, size, phase) => {
          if (phase === 'processing') {
            s.progress(c.dim(`100% · Play is processing the bundle… ${fmtSecs(Date.now() - started)}`));
          } else {
            const secs = (Date.now() - started) / 1000;
            const speed = secs > 0 ? sent / secs : 0;
            s.progress(`${bar(sent / size)} ${fmtNum((sent / size) * 100, 0)}% · ${fmtMB(sent)} of ${fmtMB(size)} · ${fmtMB(speed)}/s`);
          }
        });
        versionCode = bundle.versionCode;
        s.done(c.dim(`versionCode ${versionCode}`));
        if (local.versionCode && versionCode !== local.versionCode && !explicitAab) {
          throw new Error(`The uploaded AAB has versionCode ${versionCode} but the project says ${local.versionCode}. Stale AAB? Use --build.`);
        }
      }

      const name = local.versionCode === versionCode && local.versionName ? local.versionName : String(versionCode);
      s = step(5, total, `Assigning ${name} to the ${track} track`);
      await edit.setTrack(track, [buildRelease({ name, versionCodes: [versionCode], releaseNotes, status: opts.status, rollout })]);
      s.done();

      s = step(6, total, 'Validating');
      await edit.validate();
      s.done();

      s = step(7, total, 'Committing');
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      if (opts.status === 'draft') ok(`${app.name} ${name} (versionCode ${versionCode}) saved as a draft in ${track}. Roll it out from Play Console.`);
      else ok(`${app.name} ${name} (versionCode ${versionCode}) sent to ${track}. Google will review it before it goes live.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

/** Owner of the certificate the AAB was signed with, according to keytool (from the JDK). Null without keytool. */
function aabSigner(aab) {
  const r = spawnSync('keytool', ['-printcert', '-jarfile', aab], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  // keytool output is localized: "Owner" in English, "Propietario" in Spanish.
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
  if (!to) throw new Error('Missing --to (for example, --to production)');
  if (from === to) throw new Error('--from and --to are the same track');
  const rollout = parseRollout(opts.rollout);
  const notesDir = opts.notes ?? (opts['project-notes'] ? app.releaseNotes : null);
  const newNotes = notesDir ? readReleaseNotes(notesDir, app.languages) : null;

  const play = makePlay(cfg);
  const total = 5;
  let s = step(1, total, 'Creating edit');
  await play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));

      s = step(2, total, `Reading the ${from} and ${to} tracks`);
      const source = await edit.track(from);
      const target = await edit.track(to);
      s.done();

      const candidates = (source.releases ?? []).filter((r) => r.status !== 'draft' || opts.version);
      let release;
      if (opts.version) release = candidates.find((r) => r.versionCodes?.includes(String(opts.version)));
      else release = candidates.sort((a, b) => maxCode(b) - maxCode(a))[0];
      if (!release) throw new Error(`No release${opts.version ? ' with versionCode ' + opts.version : ''} in the ${from} track`);

      const codes = release.versionCodes;
      const inTarget = (target.releases ?? []).find((r) => r.status === 'completed' && codes.every((v) => r.versionCodes?.includes(v)));
      if (inTarget && rollout === undefined) {
        ok(`${releaseLabel(release)} is already completed in ${to}. Nothing to do.`);
        return;
      }

      info(`  ${releaseLabel(release)} from ${trackName(from)} → ${trackName(to)}${rollout !== undefined ? ` at ${fmtNum(rollout * 100, 0)}%` : ''}`);
      if (to === 'production') await confirm(`You are about to promote ${release.name} to PRODUCTION. Are you sure?`, opts.yes);

      s = step(3, total, `Assigning ${release.name} to the ${to} track`);
      const releaseNotes = newNotes ?? release.releaseNotes ?? [];
      await edit.setTrack(to, [buildRelease({ name: release.name, versionCodes: codes, releaseNotes, status: opts.status, rollout })]);
      s.done();

      s = step(4, total, 'Validating');
      await edit.validate();
      s.done();

      s = step(5, total, 'Committing');
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      ok(`${app.name} ${release.name} promoted from ${from} to ${to}. Google will review it before it goes live.`);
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
 * Uploads the store listing (texts and images for each language) from the `listings` folder.
 * Only touches what changed: texts are compared field by field, and the images of a type are
 * replaced as a whole if their sha256 or order differ. Anything not present locally is left alone.
 */
export async function listing(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const dir = opts.listings ?? app.listings;
  if (!dir) throw new Error(`apps.json does not define listings for ${app.alias} (or use --listings <folder>)`);
  const local = readListings(dir, app.languages);
  info(`${c.bold(app.name)} ${c.dim(app.package)} · listing from ${dir}\n  Languages: ${local.map((l) => l.language).join(', ')}`);

  const play = makePlay(cfg);
  const total = opts['dry-run'] ? 2 : 5;
  let s = step(1, total, 'Creating edit');
  return play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));

      s = step(2, total, 'Comparing with the Play listing');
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
      if (untouched.length) info(c.dim(`  On Play but not local (left untouched): ${untouched.join(', ')}`));
      if (!plan.length) {
        ok('The Play listing already matches the local one. Nothing to do.');
        return;
      }
      for (const p of plan) {
        const what = [
          ...p.fields.map((f) => f),
          ...p.changedImages.map((i) => `${i.type} (${i.files.length})`),
        ];
        info(`  ${c.bold(p.language)}${p.isNew ? c.yellow(' (new)') : ''}: ${what.join(', ')}`);
        if (opts.verbose) for (const f of p.fields) info(c.dim(`    --- ${f}\n${p.texts[f] ?? '(empty)'}`));
      }
      if (opts['dry-run']) {
        ok('Dry run finished: the edit is discarded without changing anything.');
        return;
      }

      s = step(3, total, 'Updating texts');
      for (const p of plan) {
        if (!p.fields.length) continue;
        const body = Object.fromEntries(TEXT_FIELDS.map((f) => [f, p.texts[f] ?? '']));
        await edit.setListing(p.language, body);
        s.progress(c.dim(p.language));
      }
      s.done();

      s = step(4, total, 'Uploading images');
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
      s.done(c.dim(`${uploaded} images`));

      s = step(5, total, 'Validating and committing');
      await edit.validate();
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      ok(`${app.name} listing updated in ${plan.length} languages.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

// ── details ─────────────────────────────────────────────────────────────────────────────────────

// What the API can change in "Store settings": contact details and the default language.
// Category and privacy policy can only be set in Play Console.
const DETAIL_FIELDS = { contactEmail: 'email', contactWebsite: 'website', contactPhone: 'phone', defaultLanguage: 'language' };

export async function details(cfg, alias, opts) {
  const app = getApp(cfg, alias);
  const want = { ...(app.details ?? {}) };
  for (const [field, opt] of Object.entries(DETAIL_FIELDS)) if (opts[opt] !== undefined) want[field] = opts[opt];
  const unknown = Object.keys(want).filter((f) => !(f in DETAIL_FIELDS));
  if (unknown.length) throw new Error(`details in apps.json only accepts ${Object.keys(DETAIL_FIELDS).join(', ')} (unexpected: ${unknown.join(', ')})`);
  info(`${c.bold(app.name)} ${c.dim(app.package)} · store details`);

  const play = makePlay(cfg);
  const total = opts['dry-run'] || !Object.keys(want).length ? 2 : 3;
  let s = step(1, total, 'Creating edit');
  return play
    .withEdit(app.package, async (edit) => {
      s.done(c.dim(edit.id));
      s = step(2, total, 'Reading details');
      const current = await edit.details();
      s.done();
      const changed = Object.keys(want).filter((f) => (want[f] ?? '') !== (current[f] ?? ''));
      for (const f of Object.keys(DETAIL_FIELDS)) {
        const mark = changed.includes(f) ? c.yellow(` → ${want[f] || '(empty)'}`) : '';
        info(`  ${f}: ${current[f] || c.dim('(empty)')}${mark}`);
      }
      if (!changed.length) {
        ok(Object.keys(want).length ? 'Details already match. Nothing to do.' : 'No changes requested (add details to apps.json or use --email/--website/--phone).');
        return;
      }
      if (opts['dry-run']) {
        ok('Dry run finished: the edit is discarded without changing anything.');
        return;
      }
      s = step(3, total, 'Saving and committing');
      const body = Object.fromEntries(Object.keys(DETAIL_FIELDS).map((f) => [f, want[f] ?? current[f]]).filter(([, v]) => v !== undefined));
      await edit.setDetails(body);
      await edit.validate();
      await edit.commit({ changesNotSentForReview: opts['no-review'] });
      s.done();
      ok(`${app.name} details updated: ${changed.join(', ')}.`);
    })
    .catch((err) => {
      throw new Error(explainAccess(err, app.package));
    });
}

// ── apps ────────────────────────────────────────────────────────────────────────────────────────

export async function apps(cfg) {
  const play = makePlay(cfg);
  process.stdout.write(`Service account: ${play.auth.email}\n\n`);
  for (const alias of Object.keys(cfg.apps)) {
    const app = getApp(cfg, alias);
    try {
      const d = await play.withEdit(app.package, (edit) => edit.details());
      process.stdout.write(`${c.green('✓')} ${c.bold(alias)} ${app.name} ${c.dim(app.package)} ${c.dim('· language ' + (d.defaultLanguage ?? '?'))}\n`);
    } catch (err) {
      process.stdout.write(`${c.red('✗')} ${c.bold(alias)} ${app.name} ${c.dim(app.package)}\n  ${explainAccess(err, app.package)}\n`);
    }
  }
}
