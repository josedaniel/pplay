// Salida por terminal: pasos numerados con su duración, una línea de progreso que se reescribe y
// avisos que no rompen esa línea. Todo va a stderr salvo los resultados (status), que van a stdout.

const tty = process.stderr.isTTY;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = {
  bold: paint(1),
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
};

const out = (s) => process.stderr.write(s);
let open = null; // paso en curso: { header, started, extra }

export function fmtNum(n, digits = 1) {
  return n.toLocaleString('es-ES', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export const fmtSecs = (ms) => `${fmtNum(ms / 1000)} s`;
export const fmtMB = (bytes) => `${fmtNum(bytes / 1048576)} MB`;

function redraw() {
  if (!open || !tty) return;
  out(`\r\x1b[K${open.header}${open.extra ? ' ' + open.extra : ''}`);
}

/** Empieza un paso: «[2/6] Creando edición…». Devuelve funciones para avanzar y cerrarlo. */
export function step(n, total, text) {
  if (open) open.end();
  const header = `${c.dim(`[${n}/${total}]`)} ${text}…`;
  const s = {
    header,
    started: Date.now(),
    extra: '',
    progress(extra) {
      s.extra = extra;
      redraw();
    },
    done(note = '') {
      if (open !== s) return;
      open = null;
      const line = `${header} ${c.green('✓')} ${c.dim(fmtSecs(Date.now() - s.started))}${note ? ' ' + note : ''}`;
      out(tty ? `\r\x1b[K${line}\n` : `  ${c.green('✓')} ${fmtSecs(Date.now() - s.started)}${note ? ' ' + note : ''}\n`);
    },
    fail() {
      if (open !== s) return;
      open = null;
      out(tty ? `\r\x1b[K${header} ${c.red('✗')}\n` : `  ${c.red('✗')}\n`);
    },
    end() {
      s.done();
    },
  };
  open = s;
  out(tty ? header : header + '\n');
  return s;
}

function interrupt(text) {
  if (open && tty) out('\r\x1b[K');
  out(text + '\n');
  redraw();
}

export const info = (text) => interrupt(text);
export const warn = (text) => interrupt(`${c.yellow('⚠')} ${text}`);
export const error = (text) => interrupt(`${c.red('✗')} ${text}`);
export const ok = (text) => interrupt(`${c.green('✓')} ${text}`);

/** Cierra en falso el paso abierto (para cuando algo lanza una excepción). */
export function failOpenStep() {
  if (open) open.fail();
}
