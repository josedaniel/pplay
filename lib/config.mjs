// Lee apps.json y todo lo local de cada app: el AAB, la versión del build.gradle y las notas.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const NOTES_LIMIT = 500; // límite de Play por idioma

const expand = (p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export function loadConfig() {
  const file = join(ROOT, 'apps.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const keyFile = process.env.PPLAY_KEY ? resolve(expand(process.env.PPLAY_KEY)) : resolve(ROOT, expand(cfg.serviceAccount));
  return { keyFile, apps: cfg.apps ?? {} };
}

export function getApp(cfg, alias) {
  if (!alias) throw new Error(`Falta la app. Disponibles: ${Object.keys(cfg.apps).join(', ')}`);
  const app = cfg.apps[alias] ?? Object.values(cfg.apps).find((a) => a.package === alias);
  if (!app) throw new Error(`No conozco la app «${alias}». Disponibles: ${Object.keys(cfg.apps).join(', ')} (añádela en apps.json)`);
  const project = app.project ? resolve(expand(app.project)) : null;
  const inProject = (p) => (p ? resolve(project ?? ROOT, expand(p)) : null);
  return {
    alias,
    ...app,
    name: app.name ?? alias,
    project,
    aab: inProject(app.aab),
    gradleFile: inProject(app.gradleFile),
    releaseNotes: inProject(app.releaseNotes),
    listings: inProject(app.listings),
    languages: app.languages ?? [],
  };
}

/** versionCode y versionName declarados en el build.gradle(.kts) de la app, si se encuentran. */
export function readGradleVersion(gradleFile) {
  if (!gradleFile || !existsSync(gradleFile)) return {};
  const text = readFileSync(gradleFile, 'utf8');
  const code = /versionCode\s*=?\s*(\d+)/.exec(text)?.[1];
  const name = /versionName\s*=?\s*"([^"]+)"/.exec(text)?.[1];
  return { versionCode: code ? Number(code) : undefined, versionName: name, mtime: statSync(gradleFile).mtimeMs };
}

/**
 * Lee las notas de versión de <dir>/<idioma>/default.txt. Comprueba que estén todos los idiomas
 * esperados, que no estén vacías y que no pasen del límite de Play.
 */
export function readReleaseNotes(dir, languages = []) {
  if (!dir || !existsSync(dir)) throw new Error(`No encuentro la carpeta de notas de versión: ${dir}`);
  const notes = [];
  for (const lang of readdirSync(dir).sort()) {
    const file = join(dir, lang, 'default.txt');
    if (!existsSync(file)) continue;
    notes.push({ language: lang, text: readFileSync(file, 'utf8').trim() });
  }
  const problems = [];
  for (const lang of languages) if (!notes.some((n) => n.language === lang)) problems.push(`falta ${lang}`);
  for (const n of notes) {
    if (!n.text) problems.push(`${n.language} está vacía`);
    else if ([...n.text].length > NOTES_LIMIT) problems.push(`${n.language} tiene ${[...n.text].length} caracteres (máximo ${NOTES_LIMIT})`);
  }
  if (problems.length) throw new Error(`Notas de versión en ${dir}: ${problems.join('; ')}`);
  if (!notes.length) throw new Error(`No hay notas de versión en ${dir}`);
  return notes;
}

// Límites de Play para la ficha, en caracteres.
export const LISTING_LIMITS = { title: 30, shortDescription: 80, fullDescription: 4000 };
const LISTING_FILES = {
  title: 'title.txt',
  shortDescription: 'short-description.txt',
  fullDescription: 'full-description.txt',
  video: 'video-url.txt',
};
// Carpetas de graphics/ (las de Gradle Play Publisher) → tipo de imagen de la API.
export const IMAGE_TYPES = {
  icon: 'icon',
  'feature-graphic': 'featureGraphic',
  'phone-screenshots': 'phoneScreenshots',
  'seven-inch-screenshots': 'sevenInchScreenshots',
  'ten-inch-screenshots': 'tenInchScreenshots',
};

/**
 * Lee la ficha de la tienda de <dir>/<idioma>/: title.txt, short-description.txt,
 * full-description.txt, video-url.txt (opcional) y las imágenes de graphics/<tipo>/*.png|jpg, en
 * orden alfabético. Comprueba que estén todos los idiomas y los límites de Play.
 */
export function readListings(dir, languages = []) {
  if (!dir || !existsSync(dir)) throw new Error(`No encuentro la carpeta de la ficha: ${dir}`);
  const listings = [];
  const problems = [];
  for (const lang of readdirSync(dir).sort()) {
    const base = join(dir, lang);
    if (!statSync(base).isDirectory()) continue;
    const listing = { language: lang, texts: {}, images: {} };
    for (const [field, name] of Object.entries(LISTING_FILES)) {
      const file = join(base, name);
      if (existsSync(file)) listing.texts[field] = readFileSync(file, 'utf8').trim();
    }
    for (const [folder, type] of Object.entries(IMAGE_TYPES)) {
      const gdir = join(base, 'graphics', folder);
      if (!existsSync(gdir)) continue;
      const files = readdirSync(gdir).filter((f) => /\.(png|jpe?g)$/i.test(f)).sort();
      if (files.length) listing.images[type] = files.map((f) => join(gdir, f));
    }
    if (!Object.keys(listing.texts).length && !Object.keys(listing.images).length) continue;
    for (const [field, max] of Object.entries(LISTING_LIMITS)) {
      const text = listing.texts[field];
      if (!text) problems.push(`${lang}: falta ${LISTING_FILES[field]}`);
      else if ([...text].length > max) problems.push(`${lang}: ${LISTING_FILES[field]} tiene ${[...text].length} caracteres (máximo ${max})`);
    }
    listings.push(listing);
  }
  for (const lang of languages) if (!listings.some((l) => l.language === lang)) problems.push(`falta ${lang}`);
  if (problems.length) throw new Error(`Ficha en ${dir}: ${problems.join('; ')}`);
  if (!listings.length) throw new Error(`No hay fichas en ${dir}`);
  return listings;
}
