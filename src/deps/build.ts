/**
 * Real Deps builder for the live `usabl check` CLI path.
 * This unit wires adapters and providers only and must never decide verdicts.
 * Browser launch stays lazy: nothing opens a page until the first screen is scanned. Building the
 * deps does run the headless shell once per process with --version, to read the Chromium version a
 * receipt binds (see scanner-versions.ts).
 */
import { readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserDriver, Capability, Deps, UsablConfig } from "../contracts/index.js";
import { canonicalHash, sha256 } from "../primitives/canonical.js";
import { sortBy } from "../primitives/sortKey.js";
import { makeCheckRunner } from "../providers/check-runner.js";
import { makeScanProviders } from "../providers/core-stack.js";
import { engineCapabilities, makeEngineProviders, readEngineVersions } from "../providers/engines/index.js";
import { makeStepRunner } from "../providers/keyboard-walk/steps.js";
import { loadRequirements } from "../intake/load.js";
import { overlayRequirementsFs } from "../intake/overlay-fs.js";
import { resolveIntakeConfig } from "../intake/trusted-config.js";
import { makeRealBrowserDriver, type RealBrowserOptions } from "./real.js";
import type { BrowserIsolation } from "../judge/request-filter.js";
import { makeGitReader } from "./git.js";
import { makeHistoryGit } from "../history/git.js";
import { makeFsGlob } from "./fs.js";
import { readRegularText, type ReadRefusals } from "./regular-file.js";
import { resolveStorageState, type EnvReader } from "./session.js";
import { trustedSessionBase } from "./session-base.js";
import { readDependencyVersion, readScannerVersions } from "./scanner-versions.js";
import { UNREADABLE_SCANNER_VERSION } from "../evidence/receipt.js";
import { hashSession } from "../evidence/session-binding.js";

const RUNNER_PACKAGE_PATHS = [
  // Built entries and chunks live in dist/.
  fileURLToPath(new URL("../package.json", import.meta.url)),
  // Source imports during Vitest live in src/deps/.
  fileURLToPath(new URL("../../package.json", import.meta.url)),
];

function readVersion(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export async function readPackageVersion(): Promise<string> {
  for (const path of RUNNER_PACKAGE_PATHS) {
    try {
      const raw = await readRegularText(path);
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("package.json must be a JSON object");
      }
      const version = readVersion(Reflect.get(parsed, "version"));
      if (version === null) {
        throw new Error("package.json missing version");
      }
      return version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    "usabl package.json was not found beside the source or built package",
  );
}

/**
 * Deterministic digest over the engine's own files. `runnerVersion` embeds this digest, joined
 * with the source parser's version by engineIdentityHash,
 * so a change to any shipped engine file moves the receipt fingerprint (ground-truth §10):
 * a receipt minted by one engine build cannot re-verify under a tampered or upgraded engine.
 * Pure and order-independent so trust never depends on directory-walk order.
 */
export function hashEngineFiles(
  files: Array<{ path: string; content: string }>,
): string {
  const fingerprints = sortBy(
    files.map((file) => [file.path, sha256(file.content)] as const),
    ([path]) => path,
  );
  return canonicalHash(fingerprints);
}

/**
 * The path is part of the hashed tuple and the sort key. `path.relative` emits `\` on
 * win32, so without this a receipt minted on one OS would falsely fail re-verification on
 * another. Normalize to `/` so the fingerprint is the same bytes on every platform.
 */
export function normalizeSeparators(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Resolve the on-disk engine root and the extension that marks engine code.
 * Built package: this module is a bundled chunk in `dist/`; engine files are `dist/*.js`.
 * Source or test run: this module is `src/deps/build.ts`; engine files are `src` tree `*.ts`.
 */
function resolveEngineScope(): { root: string; extension: string } {
  const selfDir = dirname(fileURLToPath(import.meta.url));
  if (basename(selfDir) === "deps" && basename(dirname(selfDir)) === "src") {
    return { root: dirname(selfDir), extension: ".ts" };
  }
  return { root: selfDir, extension: ".js" };
}

export async function collectEngineFiles(
  root: string,
  extension: string,
): Promise<Array<{ path: string; content: string }>> {
  const entries = await readdir(root, { withFileTypes: true, recursive: true });
  const files: Array<{ path: string; content: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) {
      continue;
    }
    const absolute = join(entry.parentPath, entry.name);
    files.push({
      path: normalizeSeparators(relative(root, absolute)),
      content: await readRegularText(absolute),
    });
  }
  return files;
}

// The dependencies whose version is part of the engine identity. They are in node_modules, so the
// hash over usabl's own files does not cover them, and scannerVersions names only the scanners.
// @babel/parser reads route files and import edges, so its output decides which screens a change
// touches, and the source location the overlay shows.
// js-yaml reads requirements and workspace manifests. A change in how it reads the same
// files can change which requirements or packages the scan sees.
const ENGINE_DEPENDENCIES = ["@babel/parser", "js-yaml"] as const;

/**
 * The engine identity: the hash of usabl's own files, joined with the version of each dependency
 * in ENGINE_DEPENDENCIES, so a receipt made with one parser is not reused with another.
 */
export function engineIdentityHash(filesHash: string, dependencyVersions: Record<string, string>): string {
  const versions = sortBy(Object.entries(dependencyVersions), ([name]) => name);
  return canonicalHash([filesHash, versions]);
}

async function readEngineHash(): Promise<string> {
  const { root, extension } = resolveEngineScope();
  const files = await collectEngineFiles(root, extension);
  if (files.length === 0) {
    // Fail closed: a receipt that cannot bind the engine would be a false proof.
    throw new Error(`usabl engine files were not found under ${root}`);
  }
  const dependencyVersions: Record<string, string> = {};
  for (const name of ENGINE_DEPENDENCIES) {
    const version = readDependencyVersion(name);
    if (version === UNREADABLE_SCANNER_VERSION) {
      // Fail closed for the same reason: an identity that cannot name the parser would match a
      // receipt made with any other parser.
      throw new Error(
        `usabl could not read the version of ${name}, which is part of the engine identity, so no run starts. ` +
          'The package is missing or damaged: reinstall the dependencies (for example, npm ci) and run again.',
      );
    }
    dependencyVersions[name] = version;
  }
  return engineIdentityHash(hashEngineFiles(files), dependencyVersions);
}

async function readRunnerVersion(): Promise<string> {
  const [version, engineHash] = await Promise.all([
    readPackageVersion(),
    readEngineHash(),
  ]);
  return `${version}+${engineHash}`;
}

/**
 * The engine version and the core scanner versions, the same values buildDeps puts in Deps and a
 * receipt binds, without any optional engine. For a measurement that runs without a config.
 */
export async function readCoreVersions(): Promise<{
  runnerVersion: string;
  scannerVersions: { axeCore: string; playwright: string; chromium: string };
}> {
  return {
    runnerVersion: await readRunnerVersion(),
    scannerVersions: await readScannerVersions(),
  };
}

/**
 * The capabilities a run grants. An engine the trusted config turns on adds what it declares, but
 * only on a run that grants live scanning at all: a static-only run grants nothing, so every live
 * provider, engine or not, is disclosed as a capability-denied gap.
 */
export function grantCapabilities(base: Capability[], engineNeeds: Capability[]): Capability[] {
  if (!base.includes("live")) {
    return base;
  }
  return [...new Set([...base, ...engineNeeds])];
}

export async function buildDeps(
  config: UsablConfig,
  options: {
    cwd?: string;
    allowedCapabilities?: Capability[];
    storageStatePath?: string;
    trustedRef?: string;
    env?: EnvReader;
    // A caller can supply the browser driver so one warm Chromium serves many runs. The dev overlay
    // does this: it builds fresh Deps on every save for correct git and intake state, but keeps one
    // browser process. The factory receives the options this function resolved for the run, the
    // authenticated storage state and the readiness budget, so a driver that outlives one run still
    // opens every context with this run's session and this run's budget. Each open still makes a
    // fresh context, so run isolation is unchanged. When omitted, a driver is created per call and
    // the caller closes it, which is the CLI's one-shot behavior.
    browserFor?: (options: RealBrowserOptions) => BrowserDriver;
    // Read the images each screen shows, for the alt-text manifest `usabl docs` drafts. Only the
    // docs command sets it. See CheckRunnerDeps.collectPageImages.
    collectPageImages?: boolean;
    // Where a warning about the saved session goes. Defaults to stderr, so JSON on stdout stays clean.
    warn?: (line: string) => void;
    // The judge's isolated browser: service workers blocked, every request outside the allowed
    // origins aborted, and Chromium's sandbox required. Only `check --isolated-browser` sets it.
    isolation?: BrowserIsolation;
    // Where the working-tree readers record each path they refused because it is not a regular
    // file. The Stop hook passes one and blocks on any path in it. See regular-file.ts.
    refusals?: ReadRefusals;
    // Refuses every saved session usabl does not use, so the run never goes on signed out next to
    // one. The Stop hook passes true. See StorageStateOptions in session.ts.
    strictSavedSession?: boolean;
  } = {},
): Promise<Deps> {
  const cwd = options.cwd ?? process.cwd();
  // Every operator surface funnels through here, so this is the one place a session has to
  // be picked up for the CLI, the dev overlay, and the Stop hook to all reach a login-gated
  // screen. The environment defaults like cwd does, and stays injectable for tests. With no
  // variable set, the session `usabl session` saved under cwd is used when git ignores it, but
  // never when a trusted ref is set or in CI, where the code under review could have written it.
  const storageState = await resolveStorageState({
    explicit: options.storageStatePath,
    env: options.env ?? process.env,
    cwd,
    trustedRef: options.trustedRef,
    trustedBase: trustedSessionBase(cwd, options.trustedRef),
    warn: options.warn ?? ((line) => process.stderr.write(`${line}\n`)),
    ...(options.refusals === undefined ? {} : { refusals: options.refusals }),
    ...(options.strictSavedSession === undefined ? {} : { strictSavedSession: options.strictSavedSession }),
  });
  const fs = makeFsGlob({ cwd, ...(options.refusals === undefined ? {} : { refusals: options.refusals }) });
  const git = makeGitReader({ cwd });
  const intakeConfig = await resolveIntakeConfig(
    git,
    config,
    options.trustedRef,
  );
  const runtimeConfig =
    options.isolation !== undefined && options.trustedRef !== undefined ? intakeConfig : config;
  const browserOptions: RealBrowserOptions = {
    ...(storageState === null ? {} : { storageState }),
    // The operator's app is what decides how long a screen takes to render, so the budget rides
    // the config the run was started with. The judge runs a pull request's page script, so with a
    // trusted ref it takes the budget from the trusted config: a head cannot shorten its own.
    ...(runtimeConfig.readyTimeoutMs === undefined
      ? {}
      : { readyTimeoutMs: runtimeConfig.readyTimeoutMs }),
    // The sandbox policy is policy, so a pull request must not be able to turn a required sandbox
    // off for its own scan. With a trusted ref, require in either document wins.
    // The judge runs a pull request's page script, so it always requires the sandbox, whatever
    // either document says.
    ...(config.browserSandbox === "require" ||
    intakeConfig.browserSandbox === "require" ||
    options.isolation !== undefined
      ? { browserSandbox: "require" as const }
      : {}),
    ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
  };
  // Still lazy: nothing launches until the first screen opens.
  const browser =
    options.browserFor === undefined
      ? makeRealBrowserDriver(browserOptions)
      : options.browserFor(browserOptions);
  const intakeFs = overlayRequirementsFs(
    fs,
    git,
    intakeConfig,
    options.trustedRef,
  );
  const loadedRequirements = await loadRequirements(intakeFs, intakeConfig);
  // Engines come from the config intake trusts: under a trusted ref that is the committed policy,
  // so a branch cannot turn on vendor code that holds credentials or reaches the network for its
  // own run. The Playwright helper does not run them: it reads the working tree's config, so a
  // branch could turn on vendor code for its own page checks. Their findings are preview, which
  // the helper lists as advisory and never counts in its verdict.
  const engines = intakeConfig.engines;
  const allowedCapabilities = grantCapabilities(
    options.allowedCapabilities ?? ["live"],
    engineCapabilities(engines),
  );
  const providers = [
    ...makeScanProviders(loadedRequirements.ok ? loadedRequirements.bundle : null),
    // The engines read their switches and credentials from the same environment the session is
    // read from, and never write to it.
    ...makeEngineProviders(engines, { env: options.env ?? process.env, cwd }),
  ];
  // Intake parse failure is policy input failure, not an engine crash.
  // We keep building Deps so run() can fail closed through the gate path.

  const engineVersions = await readEngineVersions(engines);

  return {
    clock: () => new Date().toISOString(),
    runnerVersion: await readRunnerVersion(),
    scannerVersions: {
      // A version it cannot read is "unknown", which the run reports as a not-covered gap.
      ...(await readScannerVersions()),
      ...(engineVersions === undefined ? {} : { engines: engineVersions }),
    },
    // The same contents the browser gets, so the file is not read again.
    sessionHash: hashSession(storageState?.contents ?? null),
    browser,
    git,
    // Read as git objects at the fetched history branch, never from the working tree.
    history: makeHistoryGit({ cwd }),
    fs,
    // Expose the same bundle the providers were built from. Failed intake yields the empty
    // bundle here so the docs surface renders transcript artifacts without inventing content.
    requirements: loadedRequirements.ok
      ? loadedRequirements.bundle
      : { version: 1, requirements: [] },
    checkRunner: makeCheckRunner({
      browser,
      providers,
      config: intakeConfig,
      // Static-only mode denies live capability explicitly so the result records not-covered gaps.
      allowedCapabilities,
      stepRunner: makeStepRunner(),
      // The one place that knows whether this run asserted a session. Every gating surface builds
      // its Deps here, so setting it once covers the CLI, the Vite overlay, and the Stop hook.
      sessionConfigured: storageState !== null,
      ...(options.collectPageImages === true ? { collectPageImages: true } : {}),
    }),
  };
}
