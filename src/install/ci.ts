/**
 * CI gate install generator for `usabl install --ci` and `usabl install --docs-ci`.
 * It emits a six-job gate that keeps pull request code away from the verdict. build-app is the
 * only job that runs head code, and it holds no secret. usabl-scan is the trusted judge: it never
 * runs head code in Node or a shell, serves the build to a sandboxed, request-filtered Chromium,
 * and publishes the accessibility verdict as a job output. usabl-engine builds the pinned engine
 * once from the public repository at a pinned commit, and every other job checks it against a
 * digest output. usabl-required is the aggregate an
 * operator makes their required status check, and it is red unless every job has the right shape
 * for the event and the judge's verdict passes. The engine SHA is a security pin. The draft
 * constants carry a documented sentinel, and the installer replaces it with the commit this usabl
 * was built from, read from the build record, only when that is a full commit SHA from a clean tree.
 * Otherwise the sentinel stays, the engine checkout fails on it, and the gate blocks.
 * Workflows are security-critical, so this writes only when absent, no-ops when identical, fills
 * the pin only in its own unedited draft, never moves a pin someone chose, and refuses when a
 * hand-tuned workflow differs rather than overwrite it.
 */
import type { InstallFs, InstallResult } from './index.js';
import { NO_BUILD_RECORD, type EnginePin } from './build-info.js';
import { isOutsideProject } from './project-files.js';
import { appOriginReport, CONFIG_PATH, readAppOrigin, type AppOrigin } from './app-origin.js';
import {
  ARTIFACT_MAX_BYTES,
  ENGINE_CHECK,
  engineTreeDigestCommand,
  fetchArtifactStep,
  writeFetcherStep,
} from './artifact-fetch.js';
import { FIND_BUILD_RUN_SCRIPT, gateRunName } from './build-run.js';
import { isSafeBranchName, workflowTriggerBranch } from './repo-git.js';

export const USABL_GATE_WORKFLOW_PATH = '.github/workflows/usabl-gate.yml';

// The name of the required status check. Every consuming repository names this string in its
// branch protection or ruleset, so renaming it forces all of them to edit a setting by hand.
// Treat it as a published interface: stable, and changed only with a migration note.
export const REQUIRED_GATE_JOB = 'usabl-required';

// The one merge decision the generated gates ship, and the only place it exists. Both generated
// gate workflows embed these exact bytes, and the tests execute them, so the rule that is tested
// is the rule that runs.
//
// The rule, and why it reads the way it does.
//
// The gate is six jobs. usabl-engine builds the pinned engine. build-app runs pull request code
// to build the app, so it is untrusted and fenced to the pull_request event. usabl-scan is the
// trusted judge: it runs on both events, never runs head code in Node or a shell, and publishes
// the accessibility verdict as a job output. gate-comment posts the comment on pull_request.
// usabl-policy decides guarded-file approval on both events.
//
// Every job result here is an event-shape check. On pull_request all five jobs must have
// succeeded. On pull_request_review the build and the comment must have been skipped by their
// fence, and the engine, the judge, and the policy job must have succeeded, because the judge
// re-judges the same head on a review. Accepting anything short of the exact shape would pass on
// a cancelled job or on a judge that never ran. The accessibility verdict itself is data: the
// judge's own `verdict` output, computed by `usabl enforce accessibility` over the Result it just
// produced. A job output can be set only by that job's own steps, so pull request code that can
// tamper with artifacts in the run still cannot change it. A verdict that is missing, empty, or
// anything other than the exact string "pass" blocks.
export const REQUIRED_GATE_SCRIPT = `const event = process.env.EVENT_NAME || '';
const results = {
  'usabl-engine': process.env.ENGINE_RESULT || '',
  'build-app': process.env.BUILD_RESULT || '',
  'usabl-scan': process.env.SCAN_RESULT || '',
  'gate-comment': process.env.COMMENT_RESULT || '',
  'usabl-policy': process.env.POLICY_RESULT || '',
};
const accessibility = process.env.ACCESSIBILITY_VERDICT || '';
const blockers = [];

// The exact shape each event must produce. build-app runs pull request code, so it is fenced to
// pull_request, and gate-comment only comments on pull_request. On a review both must have been
// skipped by that fence; the judge re-judges the same head without running its code.
const shapes = {
  pull_request: {
    'usabl-engine': 'success',
    'build-app': 'success',
    'usabl-scan': 'success',
    'gate-comment': 'success',
    'usabl-policy': 'success',
  },
  pull_request_review: {
    'usabl-engine': 'success',
    'build-app': 'skipped',
    'usabl-scan': 'success',
    'gate-comment': 'skipped',
    'usabl-policy': 'success',
  },
};

const shape = Object.prototype.hasOwnProperty.call(shapes, event) ? shapes[event] : null;
if (shape === null) {
  blockers.push('unexpected event ' + (event || 'none') + '; this gate reasons about pull_request and pull_request_review only');
} else {
  for (const job of Object.keys(shape)) {
    if (results[job] !== shape[job]) {
      blockers.push('the ' + job + ' job was ' + (results[job] || 'none') + ' on this ' + event + ' event, and it must be ' + shape[job]);
    }
  }
}

// The accessibility verdict is the judge's job output, never inferred from a job status and never
// read from an artifact. Only the exact string "pass" passes, so a missing, empty, or unreadable
// verdict blocks.
if (accessibility !== 'pass') {
  blockers.push('the accessibility verdict from the judge is not a pass (verdict: ' + (accessibility || 'none') + ')');
}

if (blockers.length > 0) {
  console.error('usabl required gate: NO PASS');
  for (const blocker of blockers) {
    console.error('  - ' + blocker);
  }
  process.exit(1);
}
console.log('usabl required gate: no blocking checks. See the report for coverage and manual checks.');`;

// Indent a script for embedding in a YAML block scalar. Blank lines stay blank so the
// trailing-whitespace hook has nothing to strip and the embedded bytes stay stable.
export function indentScript(script: string, indent: string): string {
  return script
    .split('\n')
    .map((line) => (line === '' ? '' : `${indent}${line}`))
    .join('\n');
}

// The embedded form used by every gate workflow: ten spaces, the depth of a step `run:` body.
const EMBEDDED_GATE_SCRIPT = indentScript(REQUIRED_GATE_SCRIPT, '          ');

// The gate checks the engine out from the public usabl-dev/usabl repository at a commit the
// operator trusts, so the engine that judges a pull request is code the operator chose, never the
// pull request's. The draft constants carry a documented sentinel. The installer replaces it with
// the commit this usabl was built from, when its build record names one from a clean tree. It never
// invents a SHA, and it never reads the network for one: the sentinel stays, and the engine
// checkout fails on it, so the gate blocks until the operator pins a commit.
export const ENGINE_REF_PLACEHOLDER = 'PIN_TO_A_TRUSTED_USABL_COMMIT';

// The one engine ref line every draft carries, at the depth of a step's `with:` block.
const ENGINE_REF_LINE = `          ref: ${ENGINE_REF_PLACEHOLDER}`;

/**
 * The draft with its engine ref pinned to `sha`. Only a full 40-character lowercase commit SHA is
 * accepted, so a branch or a tag, which can move, is never written as the pin. The draft must hold
 * exactly one placeholder ref line, so a pinned or reshaped draft is never pinned again.
 */
export function pinEngineRef(draft: string, sha: string): string {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('the engine pin must be a full 40-character lowercase commit SHA');
  }
  const lines = draft.split('\n');
  const at = lines.flatMap((line, index) => (line === ENGINE_REF_LINE ? [index] : []));
  if (at.length !== 1 || countDraftEngineRefLines(draft) !== 1) {
    throw new Error('the draft must hold exactly one placeholder engine ref line');
  }
  lines[at[0] ?? 0] = `          ref: ${sha}`;
  return lines.join('\n');
}

/** The one-based line of the engine ref in a placeholder draft, for the report that names it. */
export function engineRefLineNumber(draft: string): number {
  return draft.split('\n').indexOf(ENGINE_REF_LINE) + 1;
}

// Check one downloaded artifact before anything reads it. The expected digest is a job output,
// which only the producing job's own steps can set, passed in through env and format-checked
// before use. The download directory must hold exactly the one expected regular file, so an
// artifact that was replaced or padded by code elsewhere in the run is refused, not searched.
export function verifyDownload(dirVar: string, file: string, digestVar: string, what: string): string {
  return `          if ! [[ "\${${digestVar}}" =~ ^[0-9a-f]{64}$ ]]; then
            echo "the expected ${what} digest is not a sha256 hex string; failing closed"
            exit 1
          fi
          if [ "$(ls -A "\${${dirVar}}")" != "${file}" ] || [ -L "\${${dirVar}}/${file}" ] || [ ! -f "\${${dirVar}}/${file}" ]; then
            echo "the ${what} artifact is not exactly one regular file named ${file}; failing closed"
            exit 1
          fi
          printf '%s  %s\\n' "\${${digestVar}}" "\${${dirVar}}/${file}" | sha256sum -c -`;
}

// Download and unpack the trusted engine in a job that must not take it on faith. In trusted jobs
// the engine lives under the runner temp directory, outside every checkout, so a bare module
// import from the engine can never resolve to a node_modules directory a pull request committed.
export const UNPACK_ENGINE_IN_TEMP = `          mkdir "\${RUNNER_TEMP}/usabl-engine"
          tar --extract --gzip --no-same-owner --file "\${DOWNLOAD_DIR}/usabl-engine.tgz" --directory "\${RUNNER_TEMP}/usabl-engine"`;

// The engine in a trusted job: write usabl's own artifact fetcher, take the engine archive through
// it, check the archive against the engine job's digest output, and unpack it. Each step that runs
// the engine afterwards checks the unpacked tree again, with ENGINE_CHECK, right before it runs.
export function trustedEngineSteps(stepName: string, unpack: string): string {
  return `${writeFetcherStep()}

${fetchArtifactStep({
  stepName,
  artifact: 'usabl-engine',
  member: 'usabl-engine.tgz',
  into: 'usabl-download-engine',
  maxBytes: ARTIFACT_MAX_BYTES.engine,
  env: `          ENGINE_DIGEST: \${{ needs.usabl-engine.outputs.engine_digest }}
          DOWNLOAD_DIR: \${{ runner.temp }}/usabl-download-engine`,
  then: `${verifyDownload('DOWNLOAD_DIR', 'usabl-engine.tgz', 'ENGINE_DIGEST', 'engine')}
${unpack}`,
})}`;
}

export const TRUSTED_ENGINE_STEP = 'Fetch, verify, and unpack the trusted engine';

function installTrustedEngineSteps(): string {
  return trustedEngineSteps(TRUSTED_ENGINE_STEP, UNPACK_ENGINE_IN_TEMP);
}

// build-app runs pull request code, so it may already hold the runner token that can replace any
// artifact; the engine it builds with gains it nothing it does not have. It keeps the plain download.
function buildEngineSteps(unpack: string): string {
  return `      - name: Download the engine
        uses: actions/download-artifact@95815c38cf2ff2164869cbab79da8d1f422bc89e # v4.2.1
        with:
          name: usabl-engine
          path: \${{ runner.temp }}/usabl-download-engine

      - name: Install the engine where the app expects it
        working-directory: \${{ runner.temp }}
        env:
          ENGINE_DIGEST: \${{ needs.usabl-engine.outputs.engine_digest }}
          DOWNLOAD_DIR: \${{ runner.temp }}/usabl-download-engine
        run: |
${verifyDownload('DOWNLOAD_DIR', 'usabl-engine.tgz', 'ENGINE_DIGEST', 'engine')}
${unpack}`;
}

// The time limit, in minutes, on each kind of job usabl writes. Nothing in usabl bounds a browser
// call that never returns, so without a limit a hung run holds its runner until GitHub ends the
// job, which takes hours. The limits are generous on purpose: a limit that is too low cancels an
// honest long scan and blocks the merge. GitHub cancels a job that hits its limit, and a job that
// fails instead is never a success either. REQUIRED_GATE_SCRIPT takes only success (or skipped, for the fenced
// jobs on a review), so a job that ran out of time blocks. usabl-required runs on always(), so a
// timed-out job before it never skips it, and if it runs out of time itself, its check is not a
// success, which blocks too.
//
// Each limit is read from a repository variable, with this number as the default, so a team changes
// a limit in its repository settings and the file stays usabl's own draft, which install can still
// upgrade. GitHub allows the vars context in a job's timeout-minutes and reads an unset variable as
// an empty string. GitHub does not document what a job does with a limit that is not a positive
// whole number, and a skipped usabl-required would read as a pass. So the expression passes the
// variable on only when it starts with a digit from 1 to 9 and is a whole number from 1 to 360,
// and the default otherwise. The first character test turns away a sign, a leading zero, hex,
// octal, and leading white space, which the runner's source reads as numbers that fromJSON then
// rejects or reads in another base. Comparing text with a number reads it as a number, an empty
// string as 0, and anything else as NaN, which fails every comparison, and the two contains tests
// turn away a fraction or an exponent. fromJSON then turns the chosen text into a number. That
// holds by the rules GitHub documents and by the open-source runner's source; it has not run on a
// real GitHub runner. The value is only ever a job setting; it never reaches a shell.
export const JOB_TIMEOUT_MINUTES = {
  engine: { variable: 'USABL_ENGINE_TIMEOUT_MINUTES', minutes: 15 },
  build: { variable: 'USABL_BUILD_TIMEOUT_MINUTES', minutes: 30 },
  scan: { variable: 'USABL_SCAN_TIMEOUT_MINUTES', minutes: 60 },
  policy: { variable: 'USABL_POLICY_TIMEOUT_MINUTES', minutes: 10 },
  comment: { variable: 'USABL_COMMENT_TIMEOUT_MINUTES', minutes: 5 },
  required: { variable: 'USABL_REQUIRED_TIMEOUT_MINUTES', minutes: 5 },
  // More than the judge: this one job installs the app and the browser, starts the server, and
  // scans, where the gate splits that work across build-app and usabl-scan. At the judge's limit,
  // an app near it in the gate would never get a history record.
  historyScan: { variable: 'USABL_HISTORY_SCAN_TIMEOUT_MINUTES', minutes: 90 },
  historyAppend: { variable: 'USABL_HISTORY_APPEND_TIMEOUT_MINUTES', minutes: 10 },
  overdueDebt: { variable: 'USABL_OVERDUE_DEBT_TIMEOUT_MINUTES', minutes: 10 },
} as const;

/** One job's time limit: the repository variable that sets it, and the default in minutes. */
export interface JobTimeout {
  variable: string;
  minutes: number;
}

const RUNS_ON = '    runs-on: ubuntu-latest';

/** The runner line of a job and its time limit, as every workflow usabl writes sets them. */
export function runsOnWithLimit(limit: JobTimeout): string {
  const value = `vars.${limit.variable}`;
  const firstDigit = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => `startsWith(${value}, '${digit}')`).join(' || ');
  const whole = `(${firstDigit}) && ${value} > 0 && ${value} <= 360 && !contains(${value}, '.') && !contains(${value}, 'e')`;
  return `${RUNS_ON}\n    timeout-minutes: \${{ fromJSON(${whole} && ${value} || '${limit.minutes}') }}`;
}

// What every workflow held before each job had a time limit: the runner line alone. Each limit is
// written right after the runner line, so putting the line back alone undoes every limit, and a
// file with only some limits taken out matches no draft.
export const TIMEOUT_TEXT: EarlierText = Object.values(JOB_TIMEOUT_MINUTES).map(
  (limit) => [`${runsOnWithLimit(limit)}\n`, `${RUNS_ON}\n`] as const,
);

// The job that builds the pinned engine and hands it on as a digest-checked archive. The gates and
// the history workflow share these exact bytes, so the engine is built and pinned one way.
export const ENGINE_JOB = `  usabl-engine:
    # The trusted engine, built from the pinned commit and handed to every other job as a
    # digest-checked archive. It runs no pull request code. The engine repository is public, so
    # this job needs no token and a pull request from a fork runs the gate like any other.
${runsOnWithLimit(JOB_TIMEOUT_MINUTES.engine)}
    permissions:
      contents: read
    outputs:
      engine_digest: \${{ steps.pack.outputs.engine_digest }}
      engine_tree_digest: \${{ steps.pack.outputs.engine_tree_digest }}
    steps:
      - name: Checkout trusted usabl engine commit
        # A full commit SHA you trust. The pull request never chooses the engine that judges it.
        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          repository: usabl-dev/usabl
          ref: ${ENGINE_REF_PLACEHOLDER}
          path: usabl-engine
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with:
          node-version: "22"
          # setup-node turns npm caching on by itself when package.json names npm. A cache can be
          # written by pull request code, so every job turns it off by name.
          package-manager-cache: false

      - name: Install and build trusted engine
        working-directory: usabl-engine
        run: |
          # A fresh npm cache under the runner temp directory, never one a pull request could seed.
          export npm_config_cache="\${RUNNER_TEMP}/usabl-npm-cache"
          npm ci
          npm run build
          # Keep only what the engine needs at run time, so no later job runs npm for it.
          npm prune --omit=dev

      - name: Pack trusted engine
        id: pack
        working-directory: usabl-engine
        run: |
          # package.json, dist, and the production node_modules the lockfile pinned. The .git
          # directory and the sources stay out.
          tar --create --gzip --file "\${RUNNER_TEMP}/usabl-engine.tgz" --exclude=.git --exclude=node_modules/.bin package.json dist node_modules
          echo "engine_digest=$(sha256sum "\${RUNNER_TEMP}/usabl-engine.tgz" | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"
          # The digest of the tree a job gets when it unpacks this archive. Each trusted job checks
          # its unpacked engine against it right before it runs the engine.
          mkdir "\${RUNNER_TEMP}/usabl-engine-tree"
          tar --extract --gzip --no-same-owner --file "\${RUNNER_TEMP}/usabl-engine.tgz" --directory "\${RUNNER_TEMP}/usabl-engine-tree"
          echo "engine_tree_digest=$${engineTreeDigestCommand('${RUNNER_TEMP}/usabl-engine-tree')}" >> "$GITHUB_OUTPUT"

      - name: Upload trusted engine
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: usabl-engine
          path: \${{ runner.temp }}/usabl-engine.tgz
          if-no-files-found: error
          retention-days: 1
`;

// What differs between the app gate and the docs gate. Everything else, every job boundary and
// every check, is the same template, so a fix to one gate is a fix to both.
interface GateVariant {
  name: string;
  workflowFile: string;
  // build-app steps after the head checkout and Node setup, ending with the packed build.
  buildSteps: string;
  // build-app needs the engine only when the build itself imports usabl.
  buildNeedsEngine: boolean;
  // The judge step that serves the unpacked build on loopback.
  serveStep: string;
}

// Place the engine at ../usabl, beside the app checkout. build-app and the history scan both run
// these bytes. Actions checks a repository out into <name>/<name>, so in a repository named usabl
// ../usabl is the checkout itself, and the engine must never be unpacked over it.
export const PLACE_ENGINE_BESIDE_APP = `          # This places the engine in ../usabl for an app whose lockfile installs usabl from file:../usabl.
          # An app that does not use that path never reads the folder, so for that app this step does
          # not change what npm ci installs or what the build makes.
          # When this repository is itself named usabl, ../usabl is this checkout, so the step
          # unpacks nothing and leaves the checkout as it is.
          if [ "$(realpath -m "\${GITHUB_WORKSPACE}/../usabl")" = "$(realpath -m "\${GITHUB_WORKSPACE}")" ]; then
            echo "usabl: ../usabl is this checkout, because this repository is named usabl. The engine is not unpacked there, so the checkout is left as it is. If your app installs usabl from file:../usabl, it cannot build here, because ../usabl holds this checkout and not the engine. Rename the repository to fix that. An app that does not install usabl from that path needs no change."
          else
            mkdir -p "\${GITHUB_WORKSPACE}/../usabl"
            tar --extract --gzip --no-same-owner --file "\${DOWNLOAD_DIR}/usabl-engine.tgz" --directory "\${GITHUB_WORKSPACE}/../usabl"
          fi`;

const APP_BUILD_STEPS = `${buildEngineSteps(PLACE_ENGINE_BESIDE_APP)}

      - name: Install app dependencies
        run: npm ci --ignore-scripts

      - name: Build the app
        env:
          APP_BUILD_COMMAND: \${{ vars.USABL_APP_BUILD_COMMAND }}
        run: |
          # This is pull request code. It runs here and nowhere else.
          bash -c "\${APP_BUILD_COMMAND:-npm run build}"

      - name: Pack the build
        id: pack
        env:
          APP_BUILD_DIR: \${{ vars.USABL_APP_BUILD_DIR }}
        run: |
          build_dir="\${APP_BUILD_DIR:-dist}"
          if [ ! -d "\${build_dir}" ]; then
            echo "the build produced no \${build_dir} directory; set USABL_APP_BUILD_DIR if it writes elsewhere"
            exit 1
          fi
          tar --create --exclude=./.usabl --file "\${RUNNER_TEMP}/usabl-app-build.tar" --directory "\${build_dir}" .
          echo "build_digest=$(sha256sum "\${RUNNER_TEMP}/usabl-app-build.tar" | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"`;

const DOCS_BUILD_STEPS = `      - name: Build the documentation
        env:
          DOCS_BUILD_COMMAND: \${{ vars.USABL_DOCS_BUILD_COMMAND }}
        run: |
          # This is pull request code. It runs here and nowhere else. Set the repository variable
          # USABL_DOCS_BUILD_COMMAND to your build, for example "ccutil compile". ccutil is a
          # container build, so confirm the runner can run containers.
          if [ -z "\${DOCS_BUILD_COMMAND}" ]; then
            echo "USABL_DOCS_BUILD_COMMAND repository variable is not set; failing closed."
            exit 1
          fi
          bash -c "\${DOCS_BUILD_COMMAND}"

      - name: Pack the build
        id: pack
        env:
          BUILT_ROOT: \${{ vars.USABL_DOCS_BUILT_ROOT }}
        run: |
          if [ -z "\${BUILT_ROOT}" ] || [ ! -d "\${BUILT_ROOT}" ]; then
            echo "USABL_DOCS_BUILT_ROOT is not set or is not a directory the build wrote; failing closed."
            exit 1
          fi
          tar --create --exclude=./.usabl --file "\${RUNNER_TEMP}/usabl-app-build.tar" --directory "\${BUILT_ROOT}" .
          echo "build_digest=$(sha256sum "\${RUNNER_TEMP}/usabl-app-build.tar" | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"`;

function waitForServer(): string {
  return `          echo "SERVE_PID=$!" >> "$GITHUB_ENV"
          for _ in $(seq 1 60); do
            if grep -q 'usabl: serving' "\${RUNNER_TEMP}/usabl-serve.log"; then
              exit 0
            fi
            sleep 1
          done
          echo "the build server did not start"
          cat "\${RUNNER_TEMP}/usabl-serve.log"
          exit 1`;
}

const APP_SERVE_STEP = `      - name: Serve the build on the trusted app origin
        working-directory: head
        run: |
          # The engine reads appBaseUrl from the trusted base commit, never from the head, and binds
          # only a loopback host with an explicit port. A pull request cannot move the judge to a
          # server of its own.
${ENGINE_CHECK}
          node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" serve-build --dir "\${RUNNER_TEMP}/usabl-app" --trusted-ref "\${BASE_SHA}" > "\${RUNNER_TEMP}/usabl-serve.log" 2>&1 &
${waitForServer()}`;

const DOCS_SERVE_STEP = `      - name: Serve the built documentation on localhost
        env:
          SERVE_PORT: \${{ vars.USABL_DOCS_SERVE_PORT }}
        working-directory: \${{ runner.temp }}
        run: |
          # usabl.docs.json docsBaseUrl at the trusted ref must be
          # http://127.0.0.1:<USABL_DOCS_SERVE_PORT> (optionally with a path) so the scan targets
          # this server. The isolated browser allows only the trusted docs origin.
          case "\${SERVE_PORT}" in
            ''|*[!0-9]*)
              echo "USABL_DOCS_SERVE_PORT is not set or not numeric; failing closed."
              exit 1
              ;;
          esac
${ENGINE_CHECK}
          node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" serve-build --dir "\${RUNNER_TEMP}/usabl-app" --host 127.0.0.1 --port "\${SERVE_PORT}" > "\${RUNNER_TEMP}/usabl-serve.log" 2>&1 &
${waitForServer()}`;

// The Result checks the judge runs before it publishes a verdict. Node builtins only, run from
// the runner temp directory, so nothing in a checkout can be resolved by it.
const VALIDATE_RESULT_SCRIPT = `          node <<'NODE'
          const fs = require('node:fs');
          const result = JSON.parse(fs.readFileSync('usabl-judge/usabl-result.json', 'utf8'));
          const capturedExit = Number(process.env.USABL_EXIT);
          if (result.schemaVersion !== 'usabl.result.v1') {
            throw new Error('usabl produced an unsupported Result schema');
          }
          if (!Number.isInteger(result.exitCode)) {
            throw new Error('usabl Result has no integer exit code');
          }
          if (!Number.isInteger(capturedExit) || result.exitCode !== capturedExit) {
            throw new Error('usabl Result exit code does not match the process exit code');
          }
          if (result.accessibilityExitCode === 2) {
            throw new Error('accessibilityExitCode cannot be 2');
          }
          if (result.judge === undefined || result.judge.isolatedBrowser !== true) {
            throw new Error('usabl Result does not record the isolated browser');
          }
          if (result.judge.buildDigest !== process.env.USABL_BUILD_DIGEST) {
            throw new Error('usabl Result does not record the build digest this job checked');
          }
          NODE`;

// The Enforce accessibility step, from its env on. It reads only the verdict step's own outputs,
// never pull request text, and fails for every verdict other than pass. The line it prints says
// what holds the merge, keyed on the verdict and the exit code of enforce accessibility: 1 is a
// regression, 3 is not_covered (a gap, a file usabl could not map to a screen, or a check it could
// not decide), and any other code is a run that reached no verdict. An empty exit code means the
// judge produced no valid Result, so gate-comment posts nothing. Only a regression has
// accessibility barriers, so only its line names them.
const ENFORCE_STEP = `          VERDICT: \${{ steps.verdict.outputs.verdict }}
          ENFORCE_EXIT: \${{ steps.verdict.outputs.enforce_exit }}
        run: |
          # Never exit 2 here. Guarded-file approval lives on usabl-policy.
          # Only a regression (enforce exit 1) has accessibility barriers, so only its line names them.
          if [ "\${VERDICT}" != "pass" ]; then
            case "\${VERDICT}:\${ENFORCE_EXIT}" in
              fail:1) echo "accessibility verdict is fail; see the usabl comment for the accessibility barriers" ;;
              fail:3) echo "accessibility verdict is fail; usabl could not check or decide all of this change; see the usabl comment for what is left" ;;
              fail:) echo "accessibility verdict is fail; the judge produced no valid Result, so there is no usabl comment; see the log of the step that resolves the verdict" ;;
              fail:*) echo "accessibility verdict is fail; the usabl run reached no accessibility verdict; see the usabl comment for why" ;;
              :*) echo "accessibility verdict is missing; the judge did not publish one, so there is no usabl comment; see the usabl-scan log" ;;
              *) echo "accessibility verdict is not one the judge writes; see the usabl-scan log" ;;
            esac
            exit 1
          fi`;

// What the build before this hint wrote in its place. It printed the same line, which named
// accessibility barriers, for every verdict other than pass, and its verdict step published no
// enforce exit code. Its gate decides the same verdict, so that file is usabl's own draft: doctor
// reads it as wired and install rewrites it. This text is only compared with a file on disk; it is
// never written or printed.
const PREVIOUS_ENFORCE_STEP = `          VERDICT: \${{ steps.verdict.outputs.verdict }}
        run: |
          # Never exit 2 here. Guarded-file approval lives on usabl-policy.
          if [ "\${VERDICT}" != "pass" ]; then
            echo "accessibility verdict is \${VERDICT:-missing}; see the usabl comment for the accessibility barriers"
            exit 1
          fi`;

// How the sticky comment step finds the comment to update. The job token can edit any comment on
// the pull request, so the step takes only a comment that GitHub Actions wrote and that starts
// with the usabl marker, which the renderer always writes as the first line. Every workflow in the
// repository posts as github-actions[bot], so the login alone does not tell this step's comment
// from another workflow's. Before, the step took the first comment by any bot that held the marker
// anywhere, so another app's comment that quoted the marker was overwritten with the usabl report.
const FIND_GATE_COMMENT = `            // A comment GitHub Actions wrote that starts with the marker. Another app, or another
            // workflow in this repository, can post a comment that quotes the marker further down.
            const existing = comments.find(
              (comment) =>
                comment.user?.type === 'Bot' && comment.user?.login === 'github-actions[bot]' && comment.body?.startsWith(marker),
            );`;

/** The file whose presence at install time makes the checkouts usabl reads or builds from set up submodules. */
export const GITMODULES_PATH = '.gitmodules';

/**
 * Whether the repository has submodules: a .gitmodules file at its root when install runs. A path
 * that is there but cannot be read as a file counts as one, so the checkouts lean toward reading
 * what the pull request records.
 */
export async function hasSubmodules(fs: InstallFs): Promise<boolean> {
  try {
    return (await fs.readFile(GITMODULES_PATH)) !== null;
  } catch (error) {
    // A link that leads out of the project stops install and marks the doctor row, as for any file.
    if (isOutsideProject(error)) throw error;
    return true;
  }
}

// The setting every checkout usabl reads or builds from carries when the repository has submodules.
// actions/checkout passes the step's fetch depth on to `git submodule update`. The checkouts usabl
// reads set fetch-depth: 0, so each submodule is cloned there with full history; the build checkout
// needs only the head commit and keeps the default depth.
export const SUBMODULE_SETTING = '          submodules: recursive\n';

/** Whether a usabl workflow draft sets up submodules on a checkout. */
export function setsUpSubmodules(draft: string): boolean {
  return draft.includes(`\n${SUBMODULE_SETTING}`);
}

// The judge reads the files of both commits a pull request records for each submodule, so it can
// tell what a bump changed. A shallow submodule clone lacks the base commit, so a bump there stays
// a coverage gap.
const JUDGE_SUBMODULE_LINES = `          # This repository has submodules. Each is cloned with the full history fetch-depth 0
          # gives, so the judge reads both commits the pull request records for it. Nothing in a
          # submodule is run.
${SUBMODULE_SETTING}`;

// The build the judge serves and scans must hold the same submodule files the judge reads at the
// head, or the judge could plan a screen from a file the build never had, and a build that
// tolerates a missing file would pass it. The build needs only the head commit, so this step keeps
// the default depth. It runs pull request code, so it gets no token, and a private submodule
// fails it, which keeps the gate red.
const BUILD_SUBMODULE_LINES = `          # This repository has submodules. The build gets their files, so the judge scans the
          # files it plans. This job runs pull request code, which could read any token here, so
          # usabl gives it none, and a private submodule fails this step and keeps the gate red.
${SUBMODULE_SETTING}`;

// The judge's job comment. With submodules, an operator may add a token to its head checkout for
// a private submodule, so the comment does not say it references no secret.
const JUDGE_SECRET_COMMENT = '    # origins. It references no secret and uses no cache.\n';
const JUDGE_SECRET_COMMENT_WITH_SUBMODULES = `    # origins. It uses no cache. It references no secret unless someone adds a token to its
    # head checkout for a private submodule.
`;

// The gate for an app whose default branch is `branch`. The name goes into the pull request trigger
// and nowhere else, so only a plain name is taken: letters, digits, and . _ - /. It is written
// quoted, so YAML reads it as text even when it looks like a number. submodules adds the submodule
// setting to the build checkout and the judge's head checkout, for a repository with a .gitmodules
// file, and says in the judge's comment that a token may be added there. Without it the draft is
// the same bytes it always was.
function gateWorkflow(variant: GateVariant, branch: string, submodules = false): string {
  if (!isSafeBranchName(branch)) {
    throw new Error('the gate workflow branch must be letters, digits, and . _ - / only');
  }
  return `name: ${variant.name}
# Each run is named after the event, pull request, head, and base that started it, so a review can
# find the build of this exact pull request even when another pull request has the same head.
run-name: ${gateRunName(variant.name)}

on:
  pull_request:
    branches: ["${branch}"]
    # Retargeting onto the default branch must re-run trusted-ref policy checks.
    types: [opened, synchronize, reopened, edited]
  pull_request_review:
    # Use the event payload so a review still knows the base branch and head SHA.
    types: [submitted, edited, dismissed]

permissions:
  contents: read

# Who may run what. Only build-app runs pull request code, and it holds no secret. A job that
# runs head code on a hosted runner has sudo, so it may be able to read the runner's own token
# and upload, delete, or replace artifacts in this run. So no trusted job believes an artifact
# by its name: each one checks what it downloads against a digest from a job output, which only
# the producing job's own steps can set. No trusted job unpacks an artifact with
# actions/download-artifact, whose zip extraction follows .. inside entry names; each fetches the
# zip through the REST API and reads it with usabl's own fetcher, which accepts only the expected
# file. No trusted job uses a cache, because a cache can be written by pull request code.
# merge_group is not supported; a missing required check blocks.
jobs:
${ENGINE_JOB}
  build-app:
    # UNTRUSTED. This is the only job that runs pull request code, so it is fenced to the
    # pull_request event, holds no secret, and has a read-only token. Its build_digest output is
    # the head's own word: the judge checks the archive against it on this event and records the
    # digest it scanned in the Result, which binds the verdict to those exact bytes.
    if: github.event_name == 'pull_request'${variant.buildNeedsEngine ? '\n    needs: usabl-engine' : ''}
${runsOnWithLimit(JOB_TIMEOUT_MINUTES.build)}
    permissions:
      contents: read
    outputs:
      build_digest: \${{ steps.pack.outputs.build_digest }}
    steps:
      - name: Checkout pull request head
        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          ref: \${{ github.event.pull_request.head.sha }}
${submodules ? BUILD_SUBMODULE_LINES : ''}          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with:
          node-version: "22"
          # setup-node turns npm caching on by itself when package.json names npm. A cache can be
          # written by pull request code, so every job turns it off by name.
          package-manager-cache: false

${variant.buildSteps}

      - name: Upload the build
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: usabl-app-build
          path: \${{ runner.temp }}/usabl-app-build.tar
          if-no-files-found: error
          # Kept a week so an approval days later can still be re-judged.
          retention-days: 7

  usabl-scan:
    # THE TRUSTED JUDGE. It decides the accessibility verdict and runs on both events, so a
    # review re-judges the same head. It never runs head code in Node or a shell. The head is
    # checked out as data into head/. The engine comes from the verified usabl-engine archive and
    # lives under the runner temp directory, outside the head tree, so nothing the head commits,
    # such as a node_modules directory or an .npmrc, can be resolved by it. The head's build runs
    # only as page script, in a sandboxed Chromium whose requests are filtered to the trusted
${submodules ? JUDGE_SECRET_COMMENT_WITH_SUBMODULES : JUDGE_SECRET_COMMENT}    needs: [usabl-engine, build-app]
    if: >-
      always() && needs.usabl-engine.result == 'success' &&
      ((github.event_name == 'pull_request' && needs.build-app.result == 'success') ||
      (github.event_name == 'pull_request_review' && needs.build-app.result == 'skipped'))
${runsOnWithLimit(JOB_TIMEOUT_MINUTES.scan)}
    permissions:
      contents: read
      # Only the review path uses this: it finds this head's pull_request run and downloads its build.
      actions: read
    outputs:
      # The accessibility verdict travels to usabl-required as a job output, which only this
      # job's steps can set. It starts at fail and only a clean enforce moves it to pass.
      verdict: \${{ steps.verdict.outputs.verdict }}
      result_digest: \${{ steps.verdict.outputs.result_digest }}
    env:
      # The base commit the event names. Serving, scanning, policy, and the comment all read this
      # one commit, so a base branch that moves during the run cannot mix two snapshots.
      BASE_SHA: \${{ github.event.pull_request.base.sha }}
      HEAD_SHA: \${{ github.event.pull_request.head.sha }}
      ENGINE_TREE_DIGEST: \${{ needs.usabl-engine.outputs.engine_tree_digest }}
    steps:
      - name: Checkout pull request head as data
        # Nothing in this tree is executed. It is read for the diff against the trusted base.
        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          path: head
          fetch-depth: 0
${submodules ? JUDGE_SUBMODULE_LINES : ''}          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with:
          node-version: "22"
          # setup-node turns npm caching on by itself when package.json names npm. A cache can be
          # written by pull request code, so every job turns it off by name.
          package-manager-cache: false

${installTrustedEngineSteps()}

      - name: Install Chromium for the judge
        working-directory: \${{ runner.temp }}/usabl-engine
        run: |
${ENGINE_CHECK}
          node node_modules/playwright/cli.js install --with-deps chromium

      - name: Find this head's build
        working-directory: \${{ runner.temp }}
        env:
          EVENT_NAME: \${{ github.event_name }}
          GH_TOKEN: \${{ github.token }}
          WORKFLOW_FILE: ${variant.workflowFile}
          WORKFLOW_NAME: ${variant.name}
          PR_NUMBER: \${{ github.event.pull_request.number }}
          HEAD_REPO: \${{ github.event.pull_request.head.repo.full_name }}
        run: |
          # On pull_request the build is in this run.
          if [ "\${EVENT_NAME}" = "pull_request" ]; then
            if ! [[ "\${GITHUB_RUN_ID}" =~ ^[0-9]+$ ]]; then
              echo "this run has no numeric run id; failing closed"
              exit 1
            fi
            echo "BUILD_RUN_ID=\${GITHUB_RUN_ID}" >> "$GITHUB_ENV"
            exit 0
          fi
          # The build runs only on pull_request. Take the newest completed pull_request run of this
          # exact pull request, head repository, head, and base, by its run name, whose latest
          # build-app job succeeded. Every page of runs is searched.
          run_id="$(node <<'NODE'
${indentScript(FIND_BUILD_RUN_SCRIPT, '          ')}
          NODE
          )"
          if ! [[ "\${run_id}" =~ ^[0-9]+$ ]]; then
            echo "no completed pull_request run built this pull request at head \${HEAD_SHA} on base \${BASE_SHA}; failing closed"
            exit 1
          fi
          echo "BUILD_RUN_ID=\${run_id}" >> "$GITHUB_ENV"

${fetchArtifactStep({
  stepName: 'Fetch the build',
  artifact: 'usabl-app-build',
  member: 'usabl-app-build.tar',
  into: 'usabl-download-build',
  maxBytes: ARTIFACT_MAX_BYTES.build,
  runId: '\${{ env.BUILD_RUN_ID }}',
})}

      - name: Verify and unpack the build
        working-directory: \${{ runner.temp }}
        env:
          EVENT_NAME: \${{ github.event_name }}
          BUILD_DIGEST: \${{ needs.build-app.outputs.build_digest }}
          DOWNLOAD_DIR: \${{ runner.temp }}/usabl-download-build
        run: |
          if [ "\${EVENT_NAME}" = "pull_request" ]; then
${verifyDownload('DOWNLOAD_DIR', 'usabl-app-build.tar', 'BUILD_DIGEST', 'build').replace(/^ {10}/gm, '            ')}
          elif [ "$(ls -A "\${DOWNLOAD_DIR}")" != "usabl-app-build.tar" ] || [ -L "\${DOWNLOAD_DIR}/usabl-app-build.tar" ] || [ ! -f "\${DOWNLOAD_DIR}/usabl-app-build.tar" ]; then
            echo "the build artifact is not exactly one regular file named usabl-app-build.tar; failing closed"
            exit 1
          fi
          # On a review the pull_request run's job outputs are out of reach, so there is nothing
          # to check against. A replaced build gains the author nothing they do not already have,
          # because they wrote the build. The judge records the digest it actually scanned.
          echo "USABL_BUILD_DIGEST=$(sha256sum "\${DOWNLOAD_DIR}/usabl-app-build.tar" | cut -d' ' -f1)" >> "$GITHUB_ENV"
          # Regular files and directories only, no absolute path, no .. segment, fresh directory.
${ENGINE_CHECK}
          node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" extract-build --archive "\${DOWNLOAD_DIR}/usabl-app-build.tar" --into "\${RUNNER_TEMP}/usabl-app"

      - name: Fetch the trusted base commit when absent
        working-directory: head
        run: |
          if ! [[ "\${BASE_SHA}" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
            echo "the event base SHA is not a full commit SHA; failing closed"
            exit 1
          fi
          if ! git cat-file -e "\${BASE_SHA}^{commit}" 2> /dev/null; then
            # No depth: a fetch with a depth would make this full clone shallow, and the check
            # would then stop at a coverage gap that no change to the workflow can clear.
            git fetch --no-tags origin "\${BASE_SHA}"
          fi

      - name: Allow the Chromium sandbox
        run: |
          # Ubuntu runners restrict unprivileged user namespaces through AppArmor, and the Chromium
          # sandbox needs them. No head code runs in this job, so this only lets the sandbox start.
          if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
            sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
          fi

${variant.serveStep}

      - name: Run the judge
        id: usabl
        working-directory: head
        run: |
          mkdir "\${RUNNER_TEMP}/usabl-judge"
          code=0
          # Keep || code=$? on the same line, because a next-line $? becomes 0 under set -e.
          # trusted-ref is the event's base commit, so a PR cannot rewrite policy and pass itself.
          # The engine reads this head tree as data; it is never imported or executed.
${ENGINE_CHECK}
          node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" check --ci --trusted-ref "\${BASE_SHA}" --isolated-browser --json > "\${RUNNER_TEMP}/usabl-judge/usabl-result.json" || code=$?
          echo "exit_code=\${code}" >> "$GITHUB_OUTPUT"

      - name: Stop the build server
        if: always()
        run: |
          if [ -n "\${SERVE_PID:-}" ]; then
            kill "\${SERVE_PID}" || true
          fi

      - name: Validate the Result and resolve the verdict
        id: verdict
        if: always()
        # The runner temp directory, which exists even when an earlier step failed, so the verdict
        # is always published.
        working-directory: \${{ runner.temp }}
        env:
          USABL_EXIT: \${{ steps.usabl.outputs.exit_code }}
        run: |
          # The verdict starts at fail and only a valid Result and a clean enforce move it. A
          # Result that fails validation gets no digest, so no other job will read it.
          verdict=fail
          digest=
          enforce_exit=
          # The engine check runs in a subshell, so a mismatch leaves the verdict at fail and still
          # publishes it.
          if (
${ENGINE_CHECK}
          ) && [ -s usabl-judge/usabl-result.json ] && [ -n "\${USABL_EXIT}" ] && (
${VALIDATE_RESULT_SCRIPT}
          ); then
            digest="$(sha256sum usabl-judge/usabl-result.json | cut -d' ' -f1)"
            code=0
            # Keep || code=$? on the same line, because a next-line $? becomes 0 under set -e.
            node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" enforce accessibility < usabl-judge/usabl-result.json || code=$?
            enforce_exit="\${code}"
            if [ "\${code}" = "0" ]; then
              verdict=pass
            fi
          else
            echo "the judge produced no valid Result; reporting the accessibility verdict as fail"
          fi
          echo "accessibility verdict: \${verdict}"
          {
            # The exit code of enforce accessibility, empty when there was no valid Result. It only
            # picks the line the Enforce accessibility step prints; it decides nothing.
            echo "enforce_exit=\${enforce_exit}"
            echo "verdict=\${verdict}"
            echo "result_digest=\${digest}"
          } >> "$GITHUB_OUTPUT"

      - name: Upload Result JSON
        # Uploaded before enforcement, so the comment can explain a failed scan.
        if: always() && steps.verdict.outputs.result_digest != ''
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: usabl-result
          path: \${{ runner.temp }}/usabl-judge/usabl-result.json
          if-no-files-found: error
          retention-days: 1

      - name: Enforce accessibility
        if: always()
        env:
${ENFORCE_STEP}

  gate-comment:
    # Presentation only: it posts the sticky comment and decides nothing. It runs no head code and
    # no browser, and it believes the Result only after checking it against result_digest, the
    # judge's own job output. It runs after a failed scan too, whenever the judge produced a valid
    # Result, so a regression is explained on the pull request.
    needs: [usabl-engine, usabl-scan]
    if: >-
      always() && github.event_name == 'pull_request' &&
      needs.usabl-engine.result == 'success' && needs.usabl-scan.outputs.result_digest != ''
${runsOnWithLimit(JOB_TIMEOUT_MINUTES.comment)}
    permissions:
      contents: read
      # Only the artifact fetch uses this: it lists this run's artifacts and downloads the Result.
      actions: read
      pull-requests: write
    env:
      ENGINE_TREE_DIGEST: \${{ needs.usabl-engine.outputs.engine_tree_digest }}
    steps:
      - name: Checkout trusted base config
        # The base commit only, and only the config, for the comment noise budget.
        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          ref: \${{ github.event.pull_request.base.sha }}
          path: base
          sparse-checkout: usabl.config.json
          sparse-checkout-cone-mode: false
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with:
          node-version: "22"
          # setup-node turns npm caching on by itself when package.json names npm. A cache can be
          # written by pull request code, so every job turns it off by name.
          package-manager-cache: false

${installTrustedEngineSteps()}

${fetchArtifactStep({
  stepName: 'Fetch Result JSON',
  artifact: 'usabl-result',
  member: 'usabl-result.json',
  into: 'usabl-download-result',
  maxBytes: ARTIFACT_MAX_BYTES.result,
})}

      - name: Verify Result JSON and render the comment
        working-directory: \${{ runner.temp }}
        env:
          RESULT_DIGEST: \${{ needs.usabl-scan.outputs.result_digest }}
          DOWNLOAD_DIR: \${{ runner.temp }}/usabl-download-result
        run: |
${verifyDownload('DOWNLOAD_DIR', 'usabl-result.json', 'RESULT_DIGEST', 'Result')}
${ENGINE_CHECK}
          code=0
          node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" comment --config "\${GITHUB_WORKSPACE}/base/usabl.config.json" < "\${DOWNLOAD_DIR}/usabl-result.json" > usabl-comment.md || code=$?
          if [ ! -s usabl-comment.md ] || ! grep -q '<!-- usabl-report -->' usabl-comment.md; then
            echo "comment renderer produced no usabl markdown (exit \${code})"
            exit 1
          fi

      - name: Show the comment in the job summary for a fork
        # A pull request from a fork gets a token that cannot write to the pull request, so the
        # comment goes to this run's summary instead. The comment decides nothing either way.
        if: github.event.pull_request.head.repo.full_name != github.repository
        env:
          COMMENT_PATH: \${{ runner.temp }}/usabl-comment.md
        run: cat "\${COMMENT_PATH}" >> "$GITHUB_STEP_SUMMARY"

      - name: Post sticky PR comment
        if: github.event.pull_request.head.repo.full_name == github.repository
        uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd # v8
        env:
          COMMENT_PATH: \${{ runner.temp }}/usabl-comment.md
        with:
          script: |
            const fs = require('node:fs');
            const marker = '<!-- usabl-report -->';
            const body = fs.readFileSync(process.env.COMMENT_PATH, 'utf8');
            const { owner, repo } = context.repo;
            const issue_number = context.issue.number;
            const comments = await github.paginate(github.rest.issues.listComments, {
              owner,
              repo,
              issue_number,
              per_page: 100,
            });
${FIND_GATE_COMMENT}
            if (existing) {
              await github.rest.issues.updateComment({
                owner,
                repo,
                comment_id: existing.id,
                body,
              });
            } else {
              await github.rest.issues.createComment({
                owner,
                repo,
                issue_number,
                body,
              });
            }

  usabl-policy:
    # The policy verdict. It re-runs on pull_request_review so a CODEOWNERS approval or dismissal
    # flips the gate. It must never check out or execute PR head code: it reads the head only as
    # git objects and decides from the trusted base ref, CODEOWNERS, and the reviews API. Its
    # engine is the verified usabl-engine archive, so there is no second engine checkout here.
    # Do not make this the required check on its own: it returns success
    # whenever no guarded path diverged, which says nothing about accessibility.
    needs: [usabl-engine, usabl-scan]
    if: always() && needs.usabl-engine.result == 'success'
${runsOnWithLimit(JOB_TIMEOUT_MINUTES.policy)}
    permissions:
      contents: read
      # Only the artifact fetch uses this: it lists this run's artifacts and downloads the Result.
      actions: read
      pull-requests: read
    env:
      BASE_SHA: \${{ github.event.pull_request.base.sha }}
      PR_NUMBER: \${{ github.event.pull_request.number }}
      ENGINE_TREE_DIGEST: \${{ needs.usabl-engine.outputs.engine_tree_digest }}
    steps:
      - name: Checkout trusted base-ref policy
        # Check out the base commit, never the PR head. This working tree is trusted.
        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          ref: \${{ github.event.pull_request.base.sha }}
          fetch-depth: 0

      - name: Fetch head objects without checkout
        run: |
          # PR_NUMBER comes from the event as an integer. Guard it anyway before it
          # reaches a ref path, so a malformed value can never inject a fetch refspec.
          case "\${PR_NUMBER}" in
            ''|*[!0-9]*)
              echo "pull request number is not numeric; failing closed"
              exit 1
              ;;
          esac
          # The base commit is this checkout. Bring the PR head as objects only. enforce policy
          # reads blob contents with git show and git ls-tree, which never check out or execute
          # the head, so no PR code runs.
          git fetch --no-tags origin "refs/pull/\${PR_NUMBER}/head"

      - name: Setup Node.js
        uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with:
          node-version: "22"
          # setup-node turns npm caching on by itself when package.json names npm. A cache can be
          # written by pull request code, so every job turns it off by name.
          package-manager-cache: false

${installTrustedEngineSteps()}

${fetchArtifactStep({
  stepName: 'Fetch Result JSON',
  artifact: 'usabl-result',
  member: 'usabl-result.json',
  into: 'usabl-download-result',
  maxBytes: ARTIFACT_MAX_BYTES.result,
})}

      - name: Enforce policy
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          RESULT_DIGEST: \${{ needs.usabl-scan.outputs.result_digest }}
          DOWNLOAD_DIR: \${{ runner.temp }}/usabl-download-result
        run: |
          # The Result on stdin is consumed only for the exit-4 crash short-circuit, never to skip
          # owners, and only after it matches the judge's result_digest output.
${verifyDownload('DOWNLOAD_DIR', 'usabl-result.json', 'RESULT_DIGEST', 'Result')}
          # Git refs and CODEOWNERS are the source of truth.
${ENGINE_CHECK}
          node "\${RUNNER_TEMP}/usabl-engine/dist/cli.js" enforce policy --trusted-ref "\${BASE_SHA}" < "\${DOWNLOAD_DIR}/usabl-result.json"

  ${REQUIRED_GATE_JOB}:
    # THE REQUIRED STATUS CHECK. Require this one in branch protection or your ruleset.
    #
    # Requiring any other job leaves a hole. usabl-scan holds the accessibility verdict as data
    # but can succeed with a failing verdict on a cancelled run, and usabl-policy returns success
    # whenever no guarded path diverged, which says nothing about accessibility. Only this job
    # checks every job's shape for the event and the judge's verdict together.
    #
    # always() is load-bearing. GitHub counts a skipped job as a satisfied required check, so
    # an aggregate that could be skipped would be an open gate. This one always runs and
    # always decides.
    needs: [usabl-engine, build-app, usabl-scan, gate-comment, usabl-policy]
    if: always()
${runsOnWithLimit(JOB_TIMEOUT_MINUTES.required)}
    permissions:
      contents: read
    steps:
      - name: Decide the merge gate
        working-directory: \${{ runner.temp }}
        env:
          EVENT_NAME: \${{ github.event_name }}
          ENGINE_RESULT: \${{ needs.usabl-engine.result }}
          BUILD_RESULT: \${{ needs.build-app.result }}
          SCAN_RESULT: \${{ needs.usabl-scan.result }}
          COMMENT_RESULT: \${{ needs.gate-comment.result }}
          POLICY_RESULT: \${{ needs.usabl-policy.result }}
          ACCESSIBILITY_VERDICT: \${{ needs.usabl-scan.outputs.verdict }}
        run: |
          node <<'NODE'
${EMBEDDED_GATE_SCRIPT}
          NODE
`;
}

// The app gate. Five trust boundaries in six jobs: the pinned engine, the untrusted build, the
// trusted judge, the comment, the policy decision, and the one required aggregate. The build
// command and output directory are repository variables (USABL_APP_BUILD_COMMAND, default
// "npm run build"; USABL_APP_BUILD_DIR, default "dist"), so the file stays byte-stable and the
// engine ref remains the only value classifyGateWorkflow must reason about.
const APP_GATE: GateVariant = {
  name: 'usabl-gate',
  workflowFile: 'usabl-gate.yml',
  buildSteps: APP_BUILD_STEPS,
  buildNeedsEngine: true,
  serveStep: APP_SERVE_STEP,
};

/** The app gate for pull requests into `branch`, with the build and judge checkouts setting up submodules when asked. */
export function gateWorkflowFor(branch: string, submodules = false): string {
  return gateWorkflow(APP_GATE, branch, submodules);
}

/** The app gate for an app whose default branch is main. */
export const USABL_GATE_WORKFLOW = gateWorkflowFor('main');

export const USABL_DOCS_GATE_WORKFLOW_PATH = '.github/workflows/usabl-docs-gate.yml';

// The docs gate is the same template for a rendered-documentation repository. Only the build
// and the serve differ: the build runs an operator-supplied command and packs the rendered HTML
// directory, and the judge serves it on a loopback port from a repository variable. The build
// command, the built-HTML directory, and the serve port are repository variables
// (USABL_DOCS_BUILD_COMMAND, USABL_DOCS_BUILT_ROOT, USABL_DOCS_SERVE_PORT), so this file stays
// byte-stable. usabl.docs.json docsBaseUrl at the trusted ref must point at that port.
const DOCS_GATE: GateVariant = {
  name: 'usabl-docs-gate',
  workflowFile: 'usabl-docs-gate.yml',
  buildSteps: DOCS_BUILD_STEPS,
  buildNeedsEngine: false,
  serveStep: DOCS_SERVE_STEP,
};

/** The docs gate for pull requests into `branch`, with the build and judge checkouts setting up submodules when asked. */
export function docsGateWorkflowFor(branch: string, submodules = false): string {
  return gateWorkflow(DOCS_GATE, branch, submodules);
}

/** The docs gate for a repository whose default branch is main. */
export const USABL_DOCS_GATE_WORKFLOW = docsGateWorkflowFor('main');

const VERDICT_HINT = 'see the usabl comment for the accessibility barriers"';

// What an earlier 0.3.0 build wrote in place of these parts of the draft: a trigger that names
// main unquoted, comments that said main for the default branch, a shorter verdict line, a sticky
// comment step that took any bot's comment, and the engine step with no guard for a repository
// named usabl. Those files are usabl's own text, so install
// recognises them, unedited, and rewrites them to this draft. Nothing else is recognised this way.
const EARLIER_PLACE_ENGINE_BESIDE_APP = `          # This places the engine in ../usabl for an app whose lockfile installs usabl from file:../usabl.
          # An app that does not use that path never reads the folder, so for that app this step does
          # not change what npm ci installs or what the build makes.
          mkdir -p "\${GITHUB_WORKSPACE}/../usabl"
          tar --extract --gzip --no-same-owner --file "\${DOWNLOAD_DIR}/usabl-engine.tgz" --directory "\${GITHUB_WORKSPACE}/../usabl"`;

/** The earlier text for each part of a draft that changed, as [this draft, earlier build]. */
export type EarlierText = ReadonlyArray<readonly [string, string]>;

export const PREVIOUS_DOWNLOAD_TEXT: EarlierText = [['await out.writeFile(chunk);', 'await out.write(chunk);']];

export const EARLIER_ENGINE_TEXT: EarlierText = [[PLACE_ENGINE_BESIDE_APP, EARLIER_PLACE_ENGINE_BESIDE_APP]];

/**
 * What the gate and the docs gate held before the Enforce accessibility step named what holds the
 * merge: no enforce exit code in the verdict step, and one line for every verdict other than pass.
 * Each gate draft also carries the earlier download code in all three jobs that fetch artifacts.
 */
export const PREVIOUS_GATE_TEXT: EarlierText = [
  ...PREVIOUS_DOWNLOAD_TEXT,
  ['          digest=\n          enforce_exit=\n', '          digest=\n'],
  ['|| code=$?\n            enforce_exit="${code}"\n', '|| code=$?\n'],
  // The previous build wrote each output with its own redirect, and no enforce exit code.
  [
    '          echo "accessibility verdict: ${verdict}"\n' +
      '          {\n' +
      '            # The exit code of enforce accessibility, empty when there was no valid Result. It only\n' +
      '            # picks the line the Enforce accessibility step prints; it decides nothing.\n' +
      '            echo "enforce_exit=${enforce_exit}"\n' +
      '            echo "verdict=${verdict}"\n' +
      '            echo "result_digest=${digest}"\n' +
      '          } >> "$GITHUB_OUTPUT"\n',
    '          echo "accessibility verdict: ${verdict}"\n' +
      '          echo "verdict=${verdict}" >> "$GITHUB_OUTPUT"\n' +
      '          echo "result_digest=${digest}" >> "$GITHUB_OUTPUT"\n',
  ],
  [ENFORCE_STEP, PREVIOUS_ENFORCE_STEP],
];

// Only for recognizing complete drafts on disk. Never print the old log messages.
const PREVIOUS_GATE_LOG: EarlierText = [
  ['usabl required gate: NO PASS', 'usabl required gate: NOT verified'],
  ['no blocking checks. See the report for coverage and manual checks.', 'verified. Accessibility and policy both pass for this head.'],
  ['the build digest this job checked', 'the build digest this job verified'],
];

// Before the log change, the judge fetched a missing base commit with no depth. The draft
// before it fetched that commit with depth 1, which made the full clone shallow.
export const LATEST_GATE_TEXT: EarlierText = [
  ...PREVIOUS_GATE_LOG,
  [
    '            # No depth: a fetch with a depth would make this full clone shallow, and the check\n' +
      '            # would then stop at a coverage gap that no change to the workflow can clear.\n' +
      '            git fetch --no-tags origin "${BASE_SHA}"\n',
    '            git fetch --no-tags --depth=1 origin "${BASE_SHA}"\n',
  ],
];

/** What install says the newest change to the gates adds, after the rest; see applyWorkflowPlan. */
export const LATEST_GATE_CHANGE =
  ' This draft fetches a missing base commit with its full history, so the judge never reads a cut debt history.';

const EARLIER_GATE_TEXT: EarlierText = [
  // The earlier build fetched the base commit with depth 1, set no time limit, and wrote the
  // previous verdict hint, so those are put back first, and the entries below change that text
  // further.
  ...LATEST_GATE_TEXT,
  ...TIMEOUT_TEXT,
  ...PREVIOUS_GATE_TEXT,
  ['  pull_request:\n    branches: ["main"]\n', '  pull_request:\n    branches: [main]\n'],
  [
    '    # Retargeting onto the default branch must re-run trusted-ref policy checks.\n',
    '    # Retargeting onto main must re-run trusted-ref policy checks.\n',
  ],
  // The earlier build wrote this line without the word "accessibility". This text is only compared
  // with a file on disk; it is never written or printed.
  [VERDICT_HINT, VERDICT_HINT.replace('accessibility ', '')],
  // The earlier build took the first comment by any bot that held the marker anywhere.
  [
    FIND_GATE_COMMENT,
    "            const existing = comments.find((comment) => comment.user?.type === 'Bot' && comment.body?.includes(marker));",
  ],
  ...EARLIER_ENGINE_TEXT,
];

/** A draft with each changed part put back to the text an earlier build wrote. */
export function earlierForm(draft: string, text: EarlierText): string {
  return text.reduce((form, [now, before]) => form.split(now).join(before), draft);
}

/**
 * Each name identifies an earlier draft. The writer draft saved checkout credentials.
 * The latest draft here predates the overdue job or the latest gate changes. The older
 * drafts predate job time limits, complete chunk writes or earlier workflow changes.
 */
export type PreviousChange = 'report' | 'writer' | 'latest' | 'timeouts' | 'download' | 'previous';

// The earlier drafts of one draft, newest first. `latest` holds the parts the newest change added,
// as [this draft, the draft before it], and is taken out first. A job it adds carries its own time
// limit, so taking the limits out first would change that job's text, `latest` would then match
// nothing, and no earlier draft would be recognized. None of the older drafts set a time limit,
// so each one is built from the draft before `latest` with the limits taken out.
// Whole drafts are compared, so a file with only some of a change taken back is someone's edit and
// stays untouched.
function earlierRevisions(
  draft: string,
  previous: EarlierText,
  latest: EarlierText = [],
  writer: EarlierText = [],
): Array<{ draft: string; change: PreviousChange }> {
  const beforeLatest = earlierForm(draft, latest);
  const revisions: Array<{ draft: string; change: PreviousChange }> =
    beforeLatest === draft ? [] : [{ draft: beforeLatest, change: 'latest' }];
  const beforeReport = earlierForm(draft, PREVIOUS_GATE_LOG);
  if (beforeReport !== draft) revisions.unshift({ draft: beforeReport, change: 'report' });
  if (writer.length > 0) revisions.unshift({ draft: earlierForm(draft, writer), change: 'writer' });
  const beforeTimeouts = earlierForm(beforeLatest, TIMEOUT_TEXT);
  if (beforeTimeouts !== beforeLatest) revisions.push({ draft: beforeTimeouts, change: 'timeouts' });
  const oldDownload = earlierForm(beforeTimeouts, PREVIOUS_DOWNLOAD_TEXT);
  if (oldDownload !== beforeTimeouts) revisions.push({ draft: oldDownload, change: 'download' });
  if (previous.length > 0) revisions.push({ draft: earlierForm(beforeTimeouts, previous), change: 'previous' });
  return revisions;
}

/** The gate an earlier 0.3.0 build wrote. It could only name main. */
export const EARLIER_GATE_WORKFLOW = earlierForm(USABL_GATE_WORKFLOW, EARLIER_GATE_TEXT);

/** The docs gate an earlier 0.3.0 build wrote. It could only name main. */
export const EARLIER_DOCS_GATE_WORKFLOW = earlierForm(USABL_DOCS_GATE_WORKFLOW, EARLIER_GATE_TEXT);

export type CiPlan =
  // replacesEarlier is set when the file on disk is the unedited draft an earlier 0.3.0 build wrote,
  // with keptPin the engine commit it held, if any, and moved set when the rewrite names another
  // branch in its trigger than the earlier draft did.
  // replacesOtherForm is set when the file on disk is usabl's unedited draft in the other submodule
  // form, with keptPin the engine commit it held, if any.
  // replacesPrevious is set when the file on disk is usabl's unedited draft as the build before the
  // latest change to it wrote it, with keptPin the engine commit it held, if any, and otherForm set
  // when it was in the other submodule form.
  | {
      action: 'write';
      path: string;
      contents: string;
      replacesEarlier?: { keptPin: string | null; moved: { from: string; to: string; line: number } | null };
      replacesOtherForm?: { keptPin: string | null };
      replacesPrevious?: { keptPin: string | null; otherForm: boolean; change: PreviousChange };
    }
  // pinnedTo is set when the file on disk is the usabl draft pinned to a commit other than the one
  // this run would write. usabl leaves that pin alone, because someone chose it.
  | { action: 'already-wired'; path: string; pinnedTo?: string }
  | { action: 'refuse'; path: string; difference: string };

function describeDifference(actual: string, expected: string, placeholderDraft: string): string {
  // High-level only. We report where the files first diverge, not a full diff, so the
  // operator knows to reconcile by hand without us guessing at their intent.
  const actualLines = actual.split('\n');
  const expectedLines = expected.split('\n');
  const placeholderLines = placeholderDraft.split('\n');
  const max = Math.max(actualLines.length, expectedLines.length);
  for (let i = 0; i < max; i += 1) {
    // The engine pin is set aside. A pin someone chose always differs from the draft, so naming
    // that line would point away from the edit that made the file differ. Only a full commit SHA
    // or the placeholder is set aside: a branch or a tag on that line is the difference to name.
    const pinIndent = draftEngineRefIndent(placeholderLines[i] ?? '');
    const actualRef = /^(\s*)ref:\s*(\S+)\s*$/.exec(actualLines[i] ?? '');
    if (
      pinIndent !== null &&
      actualRef !== null &&
      actualRef[1] === pinIndent &&
      (actualRef[2] === ENGINE_REF_PLACEHOLDER || /^[0-9a-f]{40}$/.test(actualRef[2] ?? ''))
    ) {
      continue;
    }
    if (actualLines[i] !== expectedLines[i]) {
      return `the first difference is at line ${i + 1} (existing file has ${actualLines.length} lines, the usabl draft has ${expectedLines.length} lines)`;
    }
  }
  return `the existing file has ${actualLines.length} lines and the usabl draft has ${expectedLines.length} lines`;
}

// The branch a usabl workflow's trigger names and the one-based line it is on: the branch filter
// straight after the pull_request or push line, quoted as this version writes it or unquoted as an
// earlier 0.3.0 gate wrote it. Only read from usabl's own drafts, to say where a rewrite moved it.
const DRAFT_TRIGGER_BRANCH = /^ {4}branches: \[("?)([A-Za-z0-9._/-]+)\1\]$/;
function triggerBranchOf(raw: string): { name: string; line: number } | null {
  const lines = raw.split('\n');
  for (const event of ['pull_request', 'push']) {
    const at = lines.indexOf(`  ${event}:`);
    const match = at === -1 ? null : DRAFT_TRIGGER_BRANCH.exec(lines[at + 1] ?? '');
    if (match?.[2] !== undefined) return { name: match[2], line: at + 2 };
  }
  return null;
}

// planCi, planDocsCi, and planHistoryCi answer the same question against different targets: given
// the placeholder draft for a workflow, its path, and the engine commit to pin (or null to keep the
// placeholder), may usabl write, or must it refuse? The logic is identical, so it lives here once.
// otherForm is the same draft in the other submodule form: with the submodule setting when this
// draft has none, and without it when this draft has it. A file that is that form, unedited, is
// usabl's own text, so it is rewritten to this draft and keeps its pin. previous is the text the
// build before the latest change to this draft wrote; either form put back to it is usabl's own text
// too, and is rewritten the same way.
export async function planWorkflow(
  fs: InstallFs,
  path: string,
  placeholderDraft: string,
  engineRef: string | null,
  earlierDraft: string | null = null,
  otherForm: string | null = null,
  previous: EarlierText = [],
  latest: EarlierText = [],
  writer: EarlierText = [],
): Promise<CiPlan> {
  const draft = engineRef === null ? placeholderDraft : pinEngineRef(placeholderDraft, engineRef);
  const raw = await fs.readFile(path);
  if (raw === null) {
    return { action: 'write', path, contents: draft };
  }
  if (raw === draft) {
    return { action: 'already-wired', path };
  }
  // usabl's own draft, unedited, with the placeholder still in it. Filling the pin there changes
  // only the line the operator was told to edit, so nothing anyone wrote is lost.
  if (engineRef !== null && raw === placeholderDraft) {
    return { action: 'write', path, contents: draft };
  }
  // The unedited draft an earlier 0.3.0 build wrote, pinned or not. It is usabl's own text, so it is
  // rewritten to this draft, and a pin it held stays.
  if (earlierDraft !== null) {
    const earlier = matchWorkflow(raw, earlierDraft);
    if (earlier.state === 'wired' || earlier.state === 'unpinned') {
      const keptPin = earlier.state === 'wired' ? earlier.ref : null;
      const ref = keptPin ?? engineRef;
      const from = triggerBranchOf(raw);
      const to = triggerBranchOf(placeholderDraft);
      return {
        action: 'write',
        path,
        contents: ref === null ? placeholderDraft : pinEngineRef(placeholderDraft, ref),
        replacesEarlier: { keptPin, moved: from !== null && to !== null && from.name !== to.name ? { from: from.name, to: to.name, line: to.line } : null },
      };
    }
  }
  const forms = otherForm === null ? [placeholderDraft] : [placeholderDraft, otherForm];
  for (const form of forms) {
    for (const revision of earlierRevisions(form, previous, latest, writer)) {
      const match = matchWorkflow(raw, revision.draft);
      if (match.state === 'wired' || match.state === 'unpinned') {
        const keptPin = match.state === 'wired' ? match.ref : null;
        const ref = keptPin ?? engineRef;
        return {
          action: 'write',
          path,
          contents: ref === null ? placeholderDraft : pinEngineRef(placeholderDraft, ref),
          replacesPrevious: { keptPin, otherForm: form !== placeholderDraft, change: revision.change },
        };
      }
    }
  }
  if (otherForm !== null) {
    const other = matchWorkflow(raw, otherForm);
    if (other.state === 'wired' || other.state === 'unpinned') {
      const keptPin = other.state === 'wired' ? other.ref : null;
      const ref = keptPin ?? engineRef;
      return {
        action: 'write',
        path,
        contents: ref === null ? placeholderDraft : pinEngineRef(placeholderDraft, ref),
        replacesOtherForm: { keptPin },
      };
    }
  }
  // The draft pinned to some other commit. Someone chose that pin, so it stays.
  const onDisk = matchWorkflow(raw, placeholderDraft);
  if (onDisk.state === 'wired' && onDisk.ref !== null) {
    return { action: 'already-wired', path, pinnedTo: onDisk.ref };
  }
  // A hand-tuned workflow is security-critical. We never overwrite it; we describe the gap
  // at a high level and tell the operator to reconcile by hand.
  return {
    action: 'refuse',
    path,
    difference: describeDifference(raw, draft, placeholderDraft),
  };
}

export async function planCi(fs: InstallFs, engineRef: string | null = null, branch = 'main'): Promise<CiPlan> {
  return planWorkflow(fs, USABL_GATE_WORKFLOW_PATH, gateWorkflowFor(branch), engineRef, null, null, PREVIOUS_GATE_TEXT, LATEST_GATE_TEXT);
}

export async function planDocsCi(fs: InstallFs, engineRef: string | null = null, branch = 'main'): Promise<CiPlan> {
  return planWorkflow(fs, USABL_DOCS_GATE_WORKFLOW_PATH, docsGateWorkflowFor(branch), engineRef, null, null, PREVIOUS_GATE_TEXT, LATEST_GATE_TEXT);
}

/** The commit to pin for this build, or null to keep the placeholder. */
export function engineRefFor(pin: EnginePin): string | null {
  return pin.kind === 'filled' ? pin.sha : null;
}

/**
 * The fact the report states when the engine is pinned to this build's commit. holding is the files
 * that hold it. nameFiles is true when some other file was refused or kept a different pin, so the
 * note names the files that hold the commit. A gate whose engine job fails blocks. The history scan
 * needs the engine job, so it does not run, and it holds no merge.
 */
function pinNote(pin: EnginePin & { kind: 'filled' }, holding: ReadonlyArray<{ path: string; kind: WorkflowKind }>, nameFiles: boolean): string {
  const engine = nameFiles ? `The engine in ${holding.map((file) => file.path).join(' and ')} is` : 'The engine is';
  const effect = holding.some((file) => file.kind === 'gate') ? 'and the gate blocks' : 'and the history scan does not run';
  return `${engine} pinned to usabl-dev/usabl commit ${pin.sha}, the commit this usabl ${pin.version} was built from. If that commit cannot be fetched from usabl-dev/usabl, the usabl-engine job fails ${effect}.`;
}

// What the report says of a rewritten file that kept a pin other than this build's commit.
function keptPinNote(path: string, keptPin: string, pin: EnginePin & { kind: 'filled' }, draft: string): string {
  return `${path} keeps the engine pin ${keptPin}, which is not ${pin.sha}, the commit this usabl ${pin.version} was built from. To move it, edit line ${engineRefLineNumber(draft)}.`;
}

// An engine from before the overdue debt policy has two gaps, and each one shows in one file. Its
// judge reads a config that sets debtPolicy without an error and drops it, so a gate with that
// engine passes a change the local CLI and the Stop hook block; that matters only when the policy is
// on. It has no "usabl debt overdue", so the history workflow's overdue-debt job fails after every
// scan, with the policy on or off. A kept pin may be newer than this build, so each line says to
// move the pin only if it is older.
function movePin(path: string, pin: EnginePin, built: string): string {
  return pin.kind === 'filled'
    ? `If the pin in ${path} is older, move it to ${pin.sha}${built} or a later commit.`
    : `If the pin in ${path} is older, move it to a usabl-dev/usabl commit from this version or later.`;
}

// What the report says of a gate or docs gate that kept a pin when the policy is on.
function keptGatePinNote(path: string, pin: EnginePin): string {
  const needs =
    pin.kind === 'filled'
      ? `an engine at ${pin.sha}, the commit this usabl ${pin.version} was built from, or a later commit`
      : 'an engine from this version of usabl or later';
  return (
    `The overdue debt policy in ${CONFIG_PATH} is on, and the judge in ${path} applies it only with ${needs}. ` +
    'An older engine drops debtPolicy without an error, so that gate does not apply the policy while the local CLI and the Stop hook do. ' +
    movePin(path, pin, '')
  );
}

// What the report says of a history workflow that kept a pin, whatever the policy.
function keptHistoryPinNote(path: string, pin: EnginePin): string {
  return (
    `The overdue-debt job in ${path} runs usabl debt overdue, which an engine from before this version of usabl does not have. ` +
    'With an older pin, that job fails after each scan of the default branch, whether the overdue debt policy is on or off. ' +
    movePin(path, pin, pin.kind === 'filled' ? `, the commit this usabl ${pin.version} was built from,` : '')
  );
}

/**
 * Whether usabl.config.json turns the overdue debt policy on: debtPolicy.enforce is true. After
 * "usabl debt policy off" the key stays with enforce false, which turns nothing on. A file that is
 * absent or not JSON turns nothing on.
 */
export async function configTurnsDebtPolicyOn(fs: InstallFs): Promise<boolean> {
  const raw = await fs.readFile(CONFIG_PATH);
  if (raw === null) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const policy: unknown = Reflect.get(parsed, 'debtPolicy');
  return typeof policy === 'object' && policy !== null && !Array.isArray(policy) && Reflect.get(policy, 'enforce') === true;
}

/** The step the report lists when files still hold the placeholder: why, and the line in each. */
function pinStep(reason: string, placeholderFiles: ReadonlyArray<{ path: string; draft: string }>): string {
  const where = placeholderFiles.map((file) => `line ${engineRefLineNumber(file.draft)} of ${file.path}`).join(' and ');
  return `Pin the engine. The engine ref is still the placeholder ${ENGINE_REF_PLACEHOLDER}, because ${reason}. Until you pin a commit, the usabl-engine job fails and the gate blocks. Edit ${where}: replace ${ENGINE_REF_PLACEHOLDER} with a full 40-character commit SHA from usabl-dev/usabl that you trust.`;
}

// What the report says about a file left alone because someone already pinned it.
function keptPinReport(path: string, pinnedTo: string, pin: EnginePin, draft: string): string {
  const built = pin.kind === 'filled' ? ` This usabl was built from ${pin.sha}.` : '';
  return `${path} already matches the usabl draft, pinned to engine commit ${pinnedTo}. No change.${built} usabl never moves a pin you chose. To move it, edit line ${engineRefLineNumber(draft)}.`;
}

// Any pull request, from a branch or a fork, runs this workflow as it changed it. So the required
// check is evidence only on a pull request that leaves .github/workflows alone, and what stops one
// that edits it is a code owner's approval.
const WORKFLOW_BOUNDARY =
  'Any pull request, from a branch or a fork, runs this workflow as the pull request changed it, so one that edits .github/workflows can make ' +
  `"${REQUIRED_GATE_JOB}" pass whatever it judged; its verdict is not evidence. Protect the gate with code owners: add "/.github/workflows/ @your-login" ` +
  'and every guarded path to .github/CODEOWNERS, and on the protected branch require review from code owners, at least one approval, and dismissal of ' +
  'stale approvals on push. "usabl install --branch-rule" prints and checks the full setting.';

const PUBLIC_ENGINE =
  'The engine comes from the public usabl-dev/usabl repository, so the gate needs no secret, and a pull request from a fork runs it the same way. A fork cannot write to its pull request, so its usabl comment appears in the run summary instead.';

const REQUIRED_CHECK_NOTE = `"${REQUIRED_GATE_JOB}" is the only job that checks every gate job and the judge's verdict together, so requiring any other job lets an accessibility regression merge.`;

const BRANCH_RULE_STEP = `Add the branch rule. Run "usabl install --branch-rule": it prints the CODEOWNERS lines and the branch setting that make "${REQUIRED_GATE_JOB}" the required check. Apply them, then run it again to verify.`;

const OPEN_PR_STEP = `Open a pull request. The gate runs on it, and "${REQUIRED_GATE_JOB}" reports the result.`;

/** One workflow file after its plan was applied: the outcome, and whether it holds the placeholder. */
export interface AppliedWorkflow {
  result: InstallResult;
  draft: string;
  holdsPlaceholder: boolean;
  // The engine commit the file kept from before this run, when it is not the commit this usabl was
  // built from, or null. Every file this run wrote without a kept pin, or that already held this
  // build's commit, holds the build's commit or the placeholder.
  keptPin: string | null;
}

/**
 * Apply one plan. The result message is the one-line outcome for this file; composeCiReport adds
 * what the run means and what is left to do. label names the workflow in the no-change line.
 */
export async function applyWorkflowPlan(
  fs: InstallFs,
  plan: CiPlan,
  pin: EnginePin,
  draft: string,
  label: string,
  previousChange = ', whose Enforce accessibility step said to look for accessibility barriers on every result that is not a pass. This draft names what holds the merge.',
  // What the newest change to this draft added, as a sentence that starts with a space, or empty.
  // It is said for every earlier draft, because each one predates that change too.
  latestChange = '',
): Promise<AppliedWorkflow> {
  // A kept pin that is this build's commit holds the same engine as a fresh write.
  const buildCommit = engineRefFor(pin);
  const otherThanBuild = (kept: string | null | undefined): string | null => (kept == null || kept === buildCommit ? null : kept);
  if (plan.action === 'write') {
    await fs.writeFile(plan.path, plan.contents);
    const earlier = plan.replacesEarlier;
    // The branch only moves when the earlier draft named main and git records another default
    // branch. origin/HEAD can be stale after a rename, so the line says how to put main back.
    const moved =
      earlier?.moved == null
        ? ''
        : ` Its trigger moved from ${earlier.moved.from} to ${earlier.moved.to}, the default branch git records for origin. If ${earlier.moved.from} is still your default branch, put ${earlier.moved.from} back in place of ${earlier.moved.to} on line ${earlier.moved.line}.`;
    const other = plan.replacesOtherForm;
    const previous = plan.replacesPrevious;
    // Every draft older than the one just before the limits set no limit either, so its message
    // says this draft adds them, after the sentence that names its own change. latestChange starts
    // with a space, so it follows a sentence that ends with a period; every earlier draft predates
    // that change too, so it comes last among the sentences on what the draft changes, before the
    // sentence on a moved trigger.
    const limits =
      ' This draft also sets a time limit on every job, which a repository variable can change, so a run that hangs no longer holds its runner for hours.';
    const change =
      previous?.change === 'report'
        ? '. This draft points to coverage and manual checks in the report.'
        : previous?.change === 'writer'
          ? '. This draft removes checkout credentials before the history job downloads artifacts.'
          : previous?.change === 'latest'
            ? `.${latestChange}`
            : previous?.change === 'timeouts'
              ? `. This draft sets a time limit on every job, which a repository variable can change, so a run that hangs no longer holds its runner for hours.${latestChange}`
              : previous?.change === 'download'
                ? `. This draft writes each complete download chunk to disk.${limits}${latestChange}`
                : `${previousChange}${limits}${latestChange}`;
    const kept = (pin: string | null): string => (pin === null ? '' : ` The engine pin ${pin} is kept.`);
    const review = ' Review the file and commit it: the change is only on disk until you do.';
    // The previous draft in the other submodule form also changes the checkout steps.
    const previousForm =
      previous === undefined || !previous.otherForm
        ? ''
        : setsUpSubmodules(plan.contents)
          ? ` This repository has a ${GITMODULES_PATH} file, so the checkout steps usabl reads or builds from now set up submodules.`
          : ` This repository has no ${GITMODULES_PATH} file, so it is now the draft that sets up no submodule.`;
    const message =
      earlier !== undefined
        ? `Rewrote ${plan.path}. It held the unedited draft an earlier 0.3.0 build wrote, which this version does not recognise.${limits}${latestChange}${moved}${kept(earlier.keptPin)}${review}`
        : previous !== undefined
          ? `Rewrote ${plan.path}. It held the unedited draft ${previous.change === 'report' ? 'usabl 0.3.1' : 'an earlier 0.3.0 build'} wrote${change}${previousForm}${kept(previous.keptPin)}${review}`
          : other !== undefined
            ? `Rewrote ${plan.path}. ${
                setsUpSubmodules(plan.contents)
                  ? `It held the usabl draft that sets up no submodule, and this repository has a ${GITMODULES_PATH} file, so the checkout steps usabl reads or builds from now set up submodules.`
                  : `It held the usabl draft that sets up submodules, and this repository has no ${GITMODULES_PATH} file, so it is now the draft without them.`
              }${kept(other.keptPin)}${review}`
            : `Wrote ${plan.path}.`;
    return {
      result: { exitCode: 0, action: 'written', path: plan.path, message },
      draft,
      holdsPlaceholder: plan.contents.split('\n').includes(ENGINE_REF_LINE),
      keptPin: otherThanBuild(earlier?.keptPin ?? previous?.keptPin ?? other?.keptPin),
    };
  }
  if (plan.action === 'already-wired') {
    return {
      result: {
        exitCode: 0,
        action: 'already-wired',
        path: plan.path,
        message:
          plan.pinnedTo === undefined
            ? `${plan.path} already matches the usabl ${label}. No change.`
            : keptPinReport(plan.path, plan.pinnedTo, pin, draft),
      },
      draft,
      // Identical to the draft this run planned, which holds the placeholder only without a commit.
      holdsPlaceholder: plan.pinnedTo === undefined && pin.kind === 'placeholder',
      keptPin: otherThanBuild(plan.pinnedTo),
    };
  }
  return {
    result: {
      exitCode: 2,
      action: 'refused',
      path: plan.path,
      message: `Refusing to overwrite ${plan.path}: it differs from the usabl draft, and ${plan.difference}. Reconcile it by hand; usabl never overwrites a hand-tuned security workflow.`,
    },
    draft,
    holdsPlaceholder: false,
    keptPin: null,
  };
}

/**
 * What a workflow file does with the engine: a gate (the app gate or the docs gate) judges pull
 * requests, and the history workflow scans the default branch and runs the overdue-debt job.
 */
export type WorkflowKind = 'gate' | 'history';

/**
 * The report for one install run. It states each file's outcome, then the facts that matter for
 * what was written, then only the steps still needed: the pin when a file holds the placeholder,
 * the setup steps the caller found, and, when anything was written, commit, the branch rule, and a
 * pull request. The result exits 2 when any file was refused.
 */
export function composeCiReport(input: {
  applied: ReadonlyArray<AppliedWorkflow & { kind: WorkflowKind }>;
  pin: EnginePin;
  notes: readonly string[];
  setupSteps: readonly string[];
  // Whether usabl.config.json turns the overdue debt policy on, which a gate applies only with an
  // engine from this version or later.
  debtPolicyOn: boolean;
}): InstallResult {
  const results = input.applied.map((entry) => entry.result);
  const written = results.filter((result) => result.action === 'written');
  const placeholderFiles = input.applied
    .filter((entry) => entry.holdsPlaceholder)
    .map((entry) => ({ path: entry.result.path, draft: entry.draft }));

  const steps: string[] = [];
  if (placeholderFiles.length > 0 && input.pin.kind === 'placeholder') {
    steps.push(pinStep(input.pin.reason, placeholderFiles));
  }
  steps.push(...input.setupSteps);
  if (written.length > 0) {
    steps.push(`Review and commit ${written.map((result) => result.path).join(' and ')}.`, BRANCH_RULE_STEP, OPEN_PR_STEP);
  }

  // A file that was refused or kept another pin does not hold the build's commit, so the pin note
  // names the build's commit only for the files that do. The short form, with no file named, is for
  // a run where every file holds it. A rewritten file says which pin it kept here; a file left alone
  // already says so in its own line.
  const kept = input.applied.filter((entry) => entry.keptPin !== null);
  const pinNotes: string[] = [];
  if (written.length > 0 && input.pin.kind === 'filled') {
    const filled = input.pin;
    const holding = input.applied
      .filter((entry) => entry.result.action !== 'refused' && entry.keptPin === null)
      .map((entry) => ({ path: entry.result.path, kind: entry.kind }));
    if (holding.length === input.applied.length) {
      pinNotes.push(pinNote(filled, holding, false));
    } else {
      if (holding.length > 0) pinNotes.push(pinNote(filled, holding, true));
      for (const entry of kept) {
        if (entry.result.action === 'written' && entry.keptPin !== null) {
          pinNotes.push(keptPinNote(entry.result.path, entry.keptPin, filled, entry.draft));
        }
      }
    }
  }
  // Each kept pin gets the line for what its own file does with an older engine: a gate does not
  // apply the policy, which matters only when the policy is on, and the history workflow's
  // overdue-debt job fails whatever the policy.
  const olderEngineNotes = kept.flatMap((entry) =>
    entry.kind === 'history'
      ? [keptHistoryPinNote(entry.result.path, input.pin)]
      : input.debtPolicyOn
        ? [keptGatePinNote(entry.result.path, input.pin)]
        : [],
  );
  const notes = [...pinNotes, ...olderEngineNotes, ...(written.length > 0 ? input.notes : [])];
  const sections = [results.map((result) => result.message).join('\n')];
  if (notes.length > 0) sections.push(notes.join('\n'));
  if (steps.length > 0) sections.push(['Next steps:', ...steps.map((step, index) => `${index + 1}. ${step}`)].join('\n'));

  const refused = results.some((result) => result.action === 'refused');
  const first = results[0];
  return {
    exitCode: refused ? 2 : 0,
    action: refused ? 'refused' : written.length > 0 ? 'written' : 'already-wired',
    path: first?.path ?? '',
    message: sections.join('\n\n'),
  };
}

/**
 * The note the report states when it writes a workflow whose checkouts set up submodules. `jobs`
 * names the jobs whose checkouts set them up, leaving out a refused file's. No workflow reads a
 * token for submodules, because a token the person did not choose would widen what the job can
 * read. The note stays short; the CI gate guide has what a token costs.
 */
export function submodulesNote(jobs: readonly string[]): string {
  return [
    `This repository has submodules, so the CI checkouts usabl reads (${jobs.join(', ')}) now set submodules: recursive, with no token.`,
    'A private submodule fails these checkouts and keeps the gate red.',
    'usabl never adds a token, because build-app runs pull request code.',
    'Before you add one by hand, read "Submodules" in docs/guides/ci-gate.md.',
  ].join(' ');
}

/** The jobs of a gate whose checkouts set up submodules, as the submodule note names them. */
export const GATE_SUBMODULE_STEPS: readonly string[] = ['build-app', 'usabl-scan'];

/** The facts the app gate report states once something is written. */
export function appGateNotes(app: AppOrigin): string[] {
  const origin = appOriginReport(app);
  return [
    PUBLIC_ENGINE,
    'The untrusted build-app job builds the app with "npm run build" into dist. If yours differs, set the repository variables USABL_APP_BUILD_COMMAND and USABL_APP_BUILD_DIR.',
    ...('note' in origin ? [origin.note] : []),
    REQUIRED_CHECK_NOTE,
    WORKFLOW_BOUNDARY,
  ];
}

/** The setup step the app origin needs, when appBaseUrl is not one the judge can serve yet. */
export function appGateSetupSteps(app: AppOrigin): string[] {
  const origin = appOriginReport(app);
  return 'step' in origin ? [origin.step] : [];
}

// pin is the engine pin this run planned with, so the report says what was written. The default is
// the placeholder, which is what a plan made without a commit writes.
export async function writeCi(fs: InstallFs, plan: CiPlan, pin: EnginePin = NO_BUILD_RECORD): Promise<InstallResult> {
  const app = await readAppOrigin(fs);
  return composeCiReport({
    applied: [{ ...(await applyWorkflowPlan(fs, plan, pin, USABL_GATE_WORKFLOW, 'gate workflow', undefined, LATEST_GATE_CHANGE)), kind: 'gate' }],
    pin,
    notes: appGateNotes(app),
    setupSteps: appGateSetupSteps(app),
    debtPolicyOn: await configTurnsDebtPolicyOn(fs),
  });
}

/** The facts the docs gate report states once something is written. */
export const DOCS_GATE_NOTES: readonly string[] = [
  PUBLIC_ENGINE,
  'The judge serves the built HTML itself with usabl serve-build.',
  REQUIRED_CHECK_NOTE,
  WORKFLOW_BOUNDARY,
];

/** The setup steps every docs gate needs: its repository variables and the docs origin. */
export const DOCS_GATE_SETUP_STEPS: readonly string[] = [
  'Set three repository variables the docs gate reads: USABL_DOCS_BUILD_COMMAND (for example "ccutil compile"), USABL_DOCS_BUILT_ROOT (the directory the build renders HTML into), and USABL_DOCS_SERVE_PORT (a free port).',
  'Point docsBaseUrl in usabl.docs.json at http://127.0.0.1:<USABL_DOCS_SERVE_PORT> so the scan targets the served docs, and commit it.',
];

// The docs gate for main, without reading git. `usabl install --docs-ci` runs installDocsCi, which
// takes the default branch from git and adds the steps that depend on it.
export async function writeDocsCi(fs: InstallFs, plan: CiPlan, pin: EnginePin = NO_BUILD_RECORD): Promise<InstallResult> {
  return composeCiReport({
    applied: [{ ...(await applyWorkflowPlan(fs, plan, pin, USABL_DOCS_GATE_WORKFLOW, 'docs gate workflow', undefined, LATEST_GATE_CHANGE)), kind: 'gate' }],
    pin,
    notes: DOCS_GATE_NOTES,
    setupSteps: DOCS_GATE_SETUP_STEPS,
    debtPolicyOn: await configTurnsDebtPolicyOn(fs),
  });
}

// A pin-aware recognizer for `usabl doctor`, additive to the install plan above and next to
// the constants it needs. planCi answers a different question: "may usabl write, or must it
// refuse?", so it treats the draft (sentinel and all) as the one shape it may no-op on and
// anything else as a hand-tuned file to leave alone. doctor asks "is this surface
// functionally correct?", and the honest answer turns on the engine ref. The draft ships
// unpinned (the sentinel), a correctly wired workflow carries a real commit SHA at every
// engine-ref line, and any other change is drift. classifyGateWorkflow reports those states
// without changing planCi or writeCi, so recognition stays centralized here rather than being
// re-derived, more weakly, inside doctor.
export type GateWorkflowState = 'missing' | 'wired' | 'unpinned' | 'drifted';

// Identify an engine-ref line by matching the DRAFT. A draft line is a variable pin only when
// it is a ref line whose value is the sentinel. Every other draft line is fixed and must be
// reproduced byte for byte. Returns the leading indent so the actual line can be required to
// keep it, or null when the draft line is not an engine-ref line.
function draftEngineRefIndent(draftLine: string): string | null {
  const match = /^(\s*)ref:\s*(\S+)\s*$/.exec(draftLine);
  if (match === null || match[2] !== ENGINE_REF_PLACEHOLDER) {
    return null;
  }
  return match[1] ?? '';
}

// The number of engine-ref lines a draft is built to carry. classifyWorkflow learns which
// on-disk lines are variable pins by finding the draft lines whose value is the sentinel, so
// this count is a load-bearing coupling: if a draft were ever shipped pre-pinned, or the
// sentinel renamed, draftEngineRefIndent would match nothing, refValues would be empty, and
// every real workflow (even a correctly pinned one) would classify as drifted, degrading
// doctor to always-drifted with no false wired. A guard-test asserts each draft still carries
// exactly this many sentinel ref lines, so a draft edit that breaks the recognizer fails a
// test rather than silently rotting the signal.
export const EXPECTED_ENGINE_REF_LINES = 1;

// Count the sentinel engine-ref lines in a draft, using the same predicate classifyWorkflow
// uses to find them, so the guard-test and the classifier can never disagree about what a
// pin line is.
export function countDraftEngineRefLines(draft: string): number {
  return draft.split('\n').filter((line) => draftEngineRefIndent(line) !== null).length;
}

// The recognizer is draft-relative: it compares the on-disk file against a specific draft,
// so the app gate and the docs gate share one implementation and each passes its own draft.
export function classifyWorkflow(raw: string | null, draft: string): GateWorkflowState {
  return matchWorkflow(raw, draft).state;
}

// The classification, with the engine ref value the classifier itself read from the file. Callers
// that report the pin take it from here, so the value they print is the value that was matched.
export function matchWorkflow(raw: string | null, draft: string): { state: GateWorkflowState; ref: string | null } {
  const state = classifyWorkflowLines(raw, draft);
  if (state.refValues === null) return { state: state.state, ref: null };
  return { state: state.state, ref: state.refValues[0] ?? null };
}

function classifyWorkflowLines(raw: string | null, draft: string): { state: GateWorkflowState; refValues: string[] | null } {
  const drifted = { state: 'drifted' as const, refValues: null };
  // Recognition never fails toward success. Only a workflow that matches the draft line for
  // line, differing solely at the engine-ref lines and only to the same real 40-character
  // commit SHA, reads as wired. Everything less confident lands on missing, unpinned, or
  // drifted, never wired.
  if (raw === null) {
    return { state: 'missing', refValues: null };
  }
  const actualLines = raw.split('\n');
  const draftLines = draft.split('\n');
  // A different line count is a structural change, never just a pin: drifted.
  if (actualLines.length !== draftLines.length) {
    return drifted;
  }
  const refValues: string[] = [];
  for (let i = 0; i < draftLines.length; i += 1) {
    const draftLine = draftLines[i] ?? '';
    const actualLine = actualLines[i] ?? '';
    const indent = draftEngineRefIndent(draftLine);
    if (indent === null) {
      // A fixed line. It is correct only when it matches the draft exactly.
      if (draftLine !== actualLine) {
        return drifted;
      }
      continue;
    }
    // An engine-ref line. The pin value is variable, but the line must still be a ref line at
    // the same indent. Anything else here is a structural edit, not a pin: drifted.
    const actualMatch = /^(\s*)ref:\s*(\S+)\s*$/.exec(actualLine);
    if (actualMatch === null || actualMatch[1] !== indent) {
      return drifted;
    }
    refValues.push(actualMatch[2] ?? '');
  }
  // The draft always carries exactly EXPECTED_ENGINE_REF_LINES engine-ref lines. If none matched, the draft itself
  // changed shape underneath us; treat that as drifted rather than guess.
  if (refValues.length === 0) {
    return drifted;
  }
  const first = refValues[0] ?? '';
  const allSame = refValues.every((value) => value === first);
  if (!allSame) {
    // The engine-ref lines disagree, for example one pinned and one still the sentinel. That
    // is an inconsistent pin, not a confident wired.
    return drifted;
  }
  if (/^[0-9a-f]{40}$/.test(first)) {
    return { state: 'wired', refValues };
  }
  if (first === ENGINE_REF_PLACEHOLDER) {
    return { state: 'unpinned', refValues };
  }
  // A single consistent ref that is neither a full commit SHA nor the sentinel: a branch, a
  // tag, or a short SHA. usabl cannot confirm that as a trusted pin, so: drifted.
  return drifted;
}

/**
 * The state of a workflow whose draft names a branch in its trigger. The branch the file names is
 * the one it is checked against, so usabl's own draft for any plain branch is recognised. A file
 * whose trigger is not in usabl's exact form names no branch usabl can read, so it is drifted. The
 * draft with the submodule setting and the one without it are both usabl's own text. They differ in
 * line count, so at most one of them can match. previous is the text the build before the latest
 * change to this draft wrote, when that build's file decides the same way: each form put back to it
 * is usabl's own text too.
 */
export function classifyBranchedWorkflow(
  raw: string | null,
  event: 'pull_request' | 'push',
  draftFor: (branch: string, submodules?: boolean) => string,
  previous: EarlierText = [],
  latest: EarlierText = [],
  writer: EarlierText = [],
): GateWorkflowState {
  if (raw === null) return 'missing';
  const branch = workflowTriggerBranch(raw, event);
  if (branch === null) return 'drifted';
  const drafts = [draftFor(branch, false), draftFor(branch, true)];
  const forms = [...drafts, ...drafts.flatMap((draft) => earlierRevisions(draft, previous, latest, writer).map((revision) => revision.draft))];
  for (const form of forms) {
    const state = classifyWorkflow(raw, form);
    if (state !== 'drifted') return state;
  }
  return 'drifted';
}

export function classifyGateWorkflow(raw: string | null): GateWorkflowState {
  return classifyBranchedWorkflow(raw, 'pull_request', gateWorkflowFor, PREVIOUS_GATE_TEXT, LATEST_GATE_TEXT);
}

export function classifyDocsGateWorkflow(raw: string | null): GateWorkflowState {
  return classifyBranchedWorkflow(raw, 'pull_request', docsGateWorkflowFor, PREVIOUS_GATE_TEXT, LATEST_GATE_TEXT);
}
