#!/usr/bin/env node
// pplay: publica las apps de Pascal Apps en Google Play. Ejecuta «pplay ayuda» para ver el uso.

import { parseArgs } from 'node:util';
import { apps, details, listing, promote, publish, status } from '../lib/commands.mjs';
import { loadConfig } from '../lib/config.mjs';
import { c, error, failOpenStep } from '../lib/log.mjs';

const HELP = `${c.bold('pplay')} — publica las apps de Pascal Apps en Google Play

${c.bold('Uso')}
  pplay status <app>                      Qué versión hay en cada pista
  pplay publish <app> [opciones]          Sube el AAB y lo publica en una pista
  pplay promote <app> --to <pista> [...]  Pasa una versión de una pista a otra
  pplay listing <app> [opciones]          Sube la ficha de la tienda (textos e imágenes)
  pplay details <app> [opciones]          Correo, web y teléfono de contacto e idioma predeterminado
  pplay apps                              Apps de apps.json y si la cuenta tiene acceso

${c.bold('publish')}
  --track <pista>     alpha (prueba cerrada, por defecto), beta, internal, production…
  --build             Compila antes con Gradle (buildTask de apps.json)
  --aab <ruta>        Otro AAB en lugar del de apps.json
  --notes <carpeta>   Otra carpeta de notas (<idioma>/default.txt)
  --status <estado>   completed (por defecto) o draft
  --rollout <0-1>     Despliegue gradual (p. ej. 0.2 o 20%)
  --dry-run           Comprueba todo sin subir ni publicar
  --no-review         Confirma sin enviar a revisión (se envía luego desde Play Console)
  --yes               No pide confirmación para producción
  --verbose           Muestra las notas de versión

${c.bold('promote')}
  --from <pista>      Pista de origen (alpha por defecto)
  --to <pista>        Pista de destino (obligatoria)
  --version <code>    versionCode concreto (por defecto, el más alto de la pista de origen)
  --notes <carpeta>   Notas nuevas; por defecto se copian las de la pista de origen
  --project-notes     Notas nuevas desde la carpeta del proyecto (releaseNotes de apps.json)
  --rollout, --status, --no-review, --yes   Como en publish

${c.bold('listing')}
  --listings <carpeta>  Otra carpeta de fichas (<idioma>/title.txt, graphics/…)
  --dry-run             Muestra qué cambiaría sin tocar nada
  --no-review, --verbose  Como en publish

${c.bold('details')}
  --email, --website, --phone, --language   Sustituyen a lo que diga details en apps.json
  --dry-run, --no-review                    Como en publish

<app> es el alias de apps.json (p. ej. clima) o el nombre del paquete.
La clave de la cuenta de servicio sale de apps.json (serviceAccount) o de PPLAY_KEY.`;

const COMMANDS = { status, publish, promote, listing, details, apps };
const ALIASES = { ayuda: 'help', '-h': 'help', '--help': 'help', estado: 'status', publicar: 'publish', promocionar: 'promote', ficha: 'listing', detalles: 'details' };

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
  if (!run) throw new Error(`Comando desconocido: ${rawCmd}. Ejecuta «pplay ayuda».`);
  const cfg = loadConfig();
  if (cmd === 'apps') return run(cfg);
  return run(cfg, alias, values);
}

main().catch((err) => {
  failOpenStep();
  error(err.message);
  process.exit(1);
});
