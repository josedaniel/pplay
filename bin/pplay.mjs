#!/usr/bin/env node
// pplay: publishes Pascal Apps apps to Google Play. Run "pplay help" for usage.

import { parseArgs } from 'node:util';
import { apps, details, listing, promote, publish, status } from '../lib/commands.mjs';
import { loadConfig } from '../lib/config.mjs';
import { c, error, failOpenStep } from '../lib/log.mjs';

const HELP = `${c.bold('pplay')} — publishes Pascal Apps apps to Google Play

${c.bold('Usage')}
  pplay status <app>                      Which version is on each track
  pplay publish <app> [options]           Uploads the AAB and publishes it to a track
  pplay promote <app> --to <track> [...]  Moves a release from one track to another
  pplay listing <app> [options]           Uploads the store listing (texts and images)
  pplay details <app> [options]           Contact email, website, phone and default language
  pplay apps                              Apps in apps.json and whether the account has access

${c.bold('publish')}
  --track <track>     alpha (closed testing, default), beta, internal, production…
  --build             Build with Gradle first (buildTask from apps.json)
  --aab <path>        A different AAB instead of the one in apps.json
  --notes <folder>    A different notes folder (<language>/default.txt)
  --status <status>   completed (default) or draft
  --rollout <0-1>     Staged rollout (e.g. 0.2 or 20%)
  --dry-run           Check everything without uploading or publishing
  --no-review         Commit without sending for review (send it later from Play Console)
  --yes               Don't ask for confirmation for production
  --verbose           Show the release notes

${c.bold('promote')}
  --from <track>      Source track (alpha by default)
  --to <track>        Target track (required)
  --version <code>    A specific versionCode (default: the highest in the source track)
  --notes <folder>    New notes; by default the source track's notes are copied
  --project-notes     New notes from the project folder (releaseNotes in apps.json)
  --rollout, --status, --no-review, --yes   Same as publish

${c.bold('listing')}
  --listings <folder>   A different listings folder (<language>/title.txt, graphics/…)
  --dry-run             Show what would change without touching anything
  --no-review, --verbose  Same as publish

${c.bold('details')}
  --email, --website, --phone, --language   Override what details in apps.json says
  --dry-run, --no-review                    Same as publish

<app> is the alias in apps.json (e.g. clima) or the package name.
The service account key comes from apps.json (serviceAccount) or PPLAY_KEY.`;

const COMMANDS = { status, publish, promote, listing, details, apps };
const ALIASES = { '-h': 'help', '--help': 'help' };

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      track: { type: 'string', short: 't' },
      build: { type: 'boolean', short: 'b' },
      aab: { type: 'string' },
      notes: { type: 'string' },
      'project-notes': { type: 'boolean' },
      listings: { type: 'string' },
      email: { type: 'string' },
      website: { type: 'string' },
      phone: { type: 'string' },
      language: { type: 'string' },
      'no-review': { type: 'boolean' },
      status: { type: 'string' },
      rollout: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      version: { type: 'string' },
      'dry-run': { type: 'boolean', short: 'n' },
      yes: { type: 'boolean', short: 'y' },
      verbose: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [rawCmd, alias] = positionals;
  const cmd = ALIASES[rawCmd] ?? rawCmd;
  if (!cmd || cmd === 'help' || values.help) {
    process.stdout.write(HELP + '\n');
    return;
  }
  const run = COMMANDS[cmd];
  if (!run) throw new Error(`Unknown command: ${rawCmd}. Run "pplay help".`);
  const cfg = loadConfig();
  if (cmd === 'apps') return run(cfg);
  return run(cfg, alias, values);
}

main().catch((err) => {
  failOpenStep();
  error(err.message);
  process.exit(1);
});
