/**
 * Reads and parses usabl.config.json for a command or a surface.
 *
 * It lives apart from the CLI so a surface that needs the config, such as the stop hook or the
 * overlay host, does not load every command the CLI holds. The CLI re-exports it.
 * This unit reads config only. It must never decide a verdict.
 */
import { readRegularFile, readRegularText } from '../deps/regular-file.js';
import type { UsablConfig } from '../contracts/index.js';
import { configUrlWarningsByUrl, parseUsablConfig } from './config.js';
import { operatorPathText } from './config-error.js';
import { uiFileGlobsRefusal } from './ui-file-globs.js';

// The configured url warnings this process has already printed. It holds config urls, which may
// carry a query, so it is never printed and never leaves the process.
const warnedConfigUrls = new Set<string>();

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

const DEFAULT_CONFIG_PATH = 'usabl.config.json';

export interface LoadConfigOptions {
  // The docs manifest the run reads. A config with no UI globs loads only when this manifest loads
  // and names a page, so it must be the file the run will check: the one in the folder the run
  // reads its files from. That is the folder usabl runs in for the CLI, the default, even with
  // --config elsewhere, and the plugin's cwd for the dev server overlay, which passes its path.
  docsManifestPath?: string;
  // Who asked for the config, so a missing file is explained in that caller's terms. The CLI takes
  // --config. The dev server plugin builds the path from its cwd and configPath options.
  caller?: 'cli' | 'dev-server';
}

/**
 * The config file is not there. The request cannot be run as asked until it is drafted or the
 * right path is given, so the CLI refuses with exit 2, as it does for other input it cannot use,
 * rather than exit 4, which means a run that failed.
 */
export class ConfigNotFoundError extends Error {
  override name = 'ConfigNotFoundError';
}

// The first error a new user meets. It names the path and the command that writes the file. A CLI
// path other than the default came from --config, so telling that reader to pass --config would
// repeat what they did. The dev server plugin has no --config flag, so it is told its own options.
function missingConfigMessage(path: string, caller: 'cli' | 'dev-server'): string {
  if (caller === 'dev-server') {
    return (
      `${operatorPathText(path)} not found. The usabl dev server plugin reads its config from that path, which it ` +
      'builds from its cwd and configPath options. Run "usabl init" in that folder to draft it, or set cwd or ' +
      'configPath in the plugin options to where the config is.'
    );
  }
  return path === DEFAULT_CONFIG_PATH
    ? `${path} not found. Run "usabl init" to draft it, or pass --config <path>.`
    : `${operatorPathText(path)} not found. Check the path given to --config, or run "usabl init" to draft ${DEFAULT_CONFIG_PATH}.`;
}

export async function loadConfig(
  path = DEFAULT_CONFIG_PATH,
  warn: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
  options: LoadConfigOptions = {},
): Promise<UsablConfig> {
  return (await loadConfigWithBytes(path, warn, options)).config;
}

/**
 * The config and the exact bytes it was parsed from, as read from disk. A check that saves a
 * receipt compares these bytes with the file again before it saves, so the receipt never binds
 * bytes other than the planned ones. They are kept raw, not as decoded text: a byte that is not
 * valid UTF-8 decodes to a replacement character, so text would not stand for the file.
 */
export async function loadConfigWithBytes(
  path = DEFAULT_CONFIG_PATH,
  warn: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
  options: LoadConfigOptions = {},
): Promise<{ config: UsablConfig; bytes: Buffer }> {
  const docsManifestPath = options.docsManifestPath ?? 'usabl.docs.json';
  // Targets come from config so the same engine can run in local, CI, and preview environments.
  let bytes: Buffer;
  try {
    bytes = await readRegularFile(path);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      throw new ConfigNotFoundError(missingConfigMessage(path, options.caller ?? 'cli'));
    }
    throw error;
  }
  // The same decoding readFile with 'utf8' gives.
  const config = parseConfigText(bytes.toString('utf8'), warn);
  // The manifest is read only when the list is empty. See ui-file-globs.ts.
  const refusal = config.uiFileGlobs.length === 0 ? uiFileGlobsRefusal(config, await readText(docsManifestPath), path) : null;
  if (refusal !== null) {
    throw new Error(refusal);
  }
  return { config, bytes };
}

// A manifest usabl cannot read is not proof of a documentation-only repository, so any read
// error counts as no manifest.
async function readText(path: string): Promise<string | null> {
  try {
    return await readRegularText(path);
  } catch {
    return null;
  }
}

/**
 * Parse config text that was already read, with the same checks and warnings as loadConfig. The
 * Stop hook reads the bytes itself, compares them with the last commit, and parses only the bytes
 * it compared, so the file is never read twice.
 */
export function parseConfigText(
  raw: string,
  warn: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
): UsablConfig {
  const config = parseUsablConfig(raw);
  // A configured URL with a query or a fragment loads, and the operator is told where it is
  // printed. Once per process for each field and url: the dev-server plugin loads the config on
  // every save, and the same warning on every save buries the output it sits in.
  for (const { url, warning } of configUrlWarningsByUrl(config)) {
    const key = `${warning}\u0000${url}`;
    if (!warnedConfigUrls.has(key)) {
      warnedConfigUrls.add(key);
      warn(warning);
    }
  }
  return config;
}
