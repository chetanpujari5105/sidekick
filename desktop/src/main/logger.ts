import { app } from 'electron';
import {
  appendFileSync, mkdirSync, renameSync, statSync, existsSync, readFileSync, openSync, fstatSync, readSync, closeSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Rotating file log for everything the main process does with sockets.
 *
 * Console output disappears with the terminal, and the disconnects worth understanding happen
 * hours into an idle session, so every connection event lands here as well. Two 512 KB files.
 */
const MAX_BYTES = 512 * 1024;

let logPath: string | null = null;

export function initLogger(): string {
  const dir = join(app.getPath('userData'), 'logs');
  mkdirSync(dir, { recursive: true });
  logPath = join(dir, 'sidekick.log');
  return logPath;
}


/**
 * ISO-8601 **local** time with an explicit offset, e.g. `2026-08-27T16:07:48.183+05:30`.
 *
 * `Date.toISOString()` was here and wrote UTC with a `Z`. The phone writes its own log in local
 * time, so comparing a line from each meant knowing the phone's timezone and doing the arithmetic
 * — which cost real time twice in one afternoon and gave the wrong answer both times: a Mac line
 * 4.6 seconds *older* than a phone line was read as newer, and a step that had passed was recorded
 * as a failure.
 *
 * Local, matching the phone, with the offset spelled out so neither log can be misread on its own.
 * `core/.../link/LinkLog.kt` writes the same shape.
 */
function localStamp(now = new Date()): string {
  const pad = (value: number, width = 2): string => String(Math.abs(value)).padStart(width, '0');
  // getTimezoneOffset is minutes *behind* UTC, so the sign is inverted from what is printed.
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? '-' : '+';
  const offset =
    offsetMinutes === 0
      ? 'Z'
      : `${sign}${pad(Math.trunc(offsetMinutes / 60))}:${pad(offsetMinutes % 60)}`;
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` +
    `.${pad(now.getMilliseconds(), 3)}${offset}`
  );
}

function write(level: string, where: string, message: string): void {
  const line = `${localStamp()} ${level} [${where}] ${message}`;
  // eslint-disable-next-line no-console
  console.log(line);
  if (!logPath) return;
  try {
    if (existsSync(logPath) && statSync(logPath).size > MAX_BYTES) {
      renameSync(logPath, `${logPath}.1`);
    }
    appendFileSync(logPath, `${line}\n`);
  } catch {
    // A log that cannot be written must never take the link down with it.
  }
}

export const log = {
  info: (where: string, message: string) => write('I', where, message),
  warn: (where: string, message: string) => write('W', where, message),
  error: (where: string, message: string, error?: unknown) =>
    write('E', where, error ? `${message} :: ${String(error)}` : message),
};

/** Newest-first, for the settings "connection health" panel. */
export function tailLog(lines = 200): string[] {
  if (!logPath || !existsSync(logPath)) return [];
  try {
    return readTail(logPath, lines).lines;
  } catch {
    return [];
  }
}

/** How much of the log's end the first read takes. 120 real lines are about 12 KiB. */
const TAIL_CHUNK = 64 * 1024;

/**
 * The last [lines] lines of [path], newest first — exactly what
 * `readFileSync(path, 'utf8').trimEnd().split('\n').slice(-lines).reverse()` returns — and how many
 * bytes were read to find them (row 3, B13).
 *
 * It reads the file's last [chunk] bytes and doubles until they hold the lines asked for. Two facts
 * make the end alone enough:
 *  - the text is decoded from just after a `\n` byte, which in UTF-8 is never inside a character, and
 *    the partial first line before it is dropped;
 *  - `trimEnd()` of the whole file and of that suffix strip the same tail whenever the suffix has
 *    anything left after trimming, so the lines it splits into are the file's last ones.
 * A line count the whole-file expression treats specially (0, negative, fractional, NaN — `slice`
 * reads `-0` as "everything") takes the whole-file read itself.
 */
export function readTail(path: string, lines: number, chunk = TAIL_CHUNK): { lines: string[]; bytesRead: number } {
  if (!Number.isInteger(lines) || lines < 1) {
    const whole = readFileSync(path);
    return { lines: whole.toString('utf8').trimEnd().split('\n').slice(-lines).reverse(), bytesRead: whole.length };
  }
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    let bytesRead = 0;
    for (let want = Math.max(1, chunk); ; want *= 2) {
      const start = Math.max(0, size - want);
      const buf = Buffer.alloc(size - start);
      for (let at = 0; at < buf.length; ) {
        const got = readSync(fd, buf, at, buf.length - at, start + at);
        if (got === 0) break;
        at += got;
      }
      bytesRead += buf.length;
      if (start === 0) {
        return { lines: buf.toString('utf8').trimEnd().split('\n').slice(-lines).reverse(), bytesRead };
      }
      const newline = buf.indexOf(0x0a);
      if (newline < 0) continue;
      const kept = buf.subarray(newline + 1).toString('utf8').trimEnd();
      if (kept.length === 0) continue;
      const split = kept.split('\n');
      if (split.length >= lines) return { lines: split.slice(-lines).reverse(), bytesRead };
    }
  } finally {
    closeSync(fd);
  }
}
