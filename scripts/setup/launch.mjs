import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// The line npm (and pnpm) end a `node_modules/.bin` shell shim with, for example
//   exec "$PROG_EXE"  "$basedir_win/../wrangler/bin/wrangler.js" "$@"
const SHIM_TARGET = /"\$basedir(?:_win)?\/([^"$]+\.[cm]?js)"[ \t]+"\$@"/;
const NODE_SHEBANG = /^#!\s*\S*(?:\/env(?:\s+-S)?\s+|\/)node(?:\s|$)/;

function readText(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

/**
 * Decides what to spawn for a command, without a shell.
 *
 * Linux and macOS run `node_modules/.bin/<name>` through its `#!` line, so the command
 * is returned unchanged there. Windows ignores that line, and Node refuses to spawn the
 * `.cmd` twin without a shell, which must not be used because arguments carry SQL and
 * secret values. So on Windows a Node script is started with this Node binary.
 *
 * The program always comes from the content of the file the caller named, never from a
 * package looked up by name: whatever stands at that path is what runs. A file that is
 * neither a Node script nor an npm shim is returned unchanged.
 * @param {string} file
 * @param {string[]} args
 * @param {{ platform?: string, execPath?: string, cwd?: string, read?: (path: string) => string | null }} [host]
 * @returns {{ file: string, args: string[] }}
 */
export function resolveLaunch(file, args, host = {}) {
  const { platform = process.platform, execPath = process.execPath, cwd = process.cwd(), read = readText } = host;
  if (platform !== 'win32' || !/[\\/]/.test(file) || /\.exe$/i.test(file)) return { file, args };
  const path = resolve(cwd, file);
  const content = read(path);
  if (content === null) return { file, args };
  if (NODE_SHEBANG.test(content)) return { file: execPath, args: [path, ...args] };
  const target = content.startsWith('#!/bin/sh') ? SHIM_TARGET.exec(content)?.[1] : undefined;
  return target ? { file: execPath, args: [resolve(dirname(path), target), ...args] } : { file, args };
}
