// Reads apps.json and everything local for each app: the AAB, the build.gradle version and the notes.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const NOTES_LIMIT = 500; // Play's limit per language

const expand = (p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export function loadConfig() {
  const file = join(ROOT, 'apps.json');
  if (!existsSync(file)) throw new Error(`Missing ${file}. Copy apps.example.json to apps.json and fill it in.`);
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const keyFile = process.env.PPLAY_KEY ? resolve(expand(process.env.PPLAY_KEY)) : resolve(ROOT, expand(cfg.serviceAccount));
  return { keyFile, apps: cfg.apps ?? {} };
}

export function getApp(cfg, alias) {
  if (!alias) throw new Error(`Missing app. Available: ${Object.keys(cfg.apps).join(', ')}`);
  const app = cfg.apps[alias] ?? Object.values(cfg.apps).find((a) => a.package === alias);
  if (!app) throw new Error(`Unknown app "${alias}". Available: ${Object.keys(cfg.apps).join(', ')} (add it to apps.json)`);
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

/** versionCode and versionName declared in the app's build.gradle(.kts), if found. */
export function readGradleVersion(gradleFile) {
  if (!gradleFile || !existsSync(gradleFile)) return {};
  const text = readFileSync(gradleFile, 'utf8');
  const code = /versionCode\s*=?\s*(\d+)/.exec(text)?.[1];
  const name = /versionName\s*=?\s*"([^"]+)"/.exec(text)?.[1];
  return { versionCode: code ? Number(code) : undefined, versionName: name, mtime: statSync(gradleFile).mtimeMs };
}

/**
 * Reads release notes from <dir>/<language>/default.txt. Checks that every expected language is
 * there, that none is empty and that none exceeds Play's limit.
 */
export function readReleaseNotes(dir, languages = []) {
  if (!dir || !existsSync(dir)) throw new Error(`Release notes folder not found: ${dir}`);
  const notes = [];
  for (const lang of readdirSync(dir).sort()) {
    const file = join(dir, lang, 'default.txt');
    if (!existsSync(file)) continue;
    notes.push({ language: lang, text: readFileSync(file, 'utf8').trim() });
  }
  const problems = [];
  for (const lang of languages) if (!notes.some((n) => n.language === lang)) problems.push(`missing ${lang}`);
  for (const n of notes) {
    if (!n.text) problems.push(`${n.language} is empty`);
    else if ([...n.text].length > NOTES_LIMIT) problems.push(`${n.language} has ${[...n.text].length} characters (max ${NOTES_LIMIT})`);
  }
  if (problems.length) throw new Error(`Release notes in ${dir}: ${problems.join('; ')}`);
  if (!notes.length) throw new Error(`No release notes in ${dir}`);
  return notes;
}

// Play's listing limits, in characters.
export const LISTING_LIMITS = { title: 30, shortDescription: 80, fullDescription: 4000 };
const LISTING_FILES = {
  title: 'title.txt',
  shortDescription: 'short-description.txt',
  fullDescription: 'full-description.txt',
  video: 'video-url.txt',
};
// graphics/ folders (as in Gradle Play Publisher) → API image type.
export const IMAGE_TYPES = {
  icon: 'icon',
  'feature-graphic': 'featureGraphic',
  'phone-screenshots': 'phoneScreenshots',
  'seven-inch-screenshots': 'sevenInchScreenshots',
  'ten-inch-screenshots': 'tenInchScreenshots',
};

/**
 * Reads the store listing from <dir>/<language>/: title.txt, short-description.txt,
 * full-description.txt, video-url.txt (optional) and the images in graphics/<type>/*.png|jpg, in
 * alphabetical order. Checks that every language is there and Play's limits.
 */
export function readListings(dir, languages = []) {
  if (!dir || !existsSync(dir)) throw new Error(`Listings folder not found: ${dir}`);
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
      if (!text) problems.push(`${lang}: missing ${LISTING_FILES[field]}`);
      else if ([...text].length > max) problems.push(`${lang}: ${LISTING_FILES[field]} has ${[...text].length} characters (max ${max})`);
    }
    listings.push(listing);
  }
  for (const lang of languages) if (!listings.some((l) => l.language === lang)) problems.push(`missing ${lang}`);
  if (problems.length) throw new Error(`Listing in ${dir}: ${problems.join('; ')}`);
  if (!listings.length) throw new Error(`No listings in ${dir}`);
  return listings;
}
