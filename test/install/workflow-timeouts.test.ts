/**
 * Every job in every workflow `usabl install --ci` and `--docs-ci` write has a time limit. Nothing
 * in usabl bounds a browser call that never returns, so without a limit a hung run holds its runner
 * until GitHub ends the job, which takes hours.
 *
 * A job that hits its limit ends as failed or cancelled, never as a success. These tests read the
 * generated text through a real YAML parser and run the required status step as written, so they
 * hold the property that matters: a job that ran out of time can never leave "usabl-required"
 * green or skipped.
 *
 * Each limit is read from a repository variable, with usabl's number as the default, so a team
 * changes a limit in its settings and the file stays usabl's own draft.
 *
 * The draft from before the limits is usabl's own text. Install rewrites it to this draft and
 * keeps its pin, and doctor reads it as this draft. A file with a limit changed by hand is a file
 * a team edited: install refuses it and doctor reads it as drifted.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs, InstallResult } from '../../src/install/index.js';
import type { EnginePin } from '../../src/install/build-info.js';
import {
  classifyDocsGateWorkflow,
  classifyGateWorkflow,
  docsGateWorkflowFor,
  earlierForm,
  gateWorkflowFor,
  LATEST_GATE_CHANGE,
  LATEST_GATE_TEXT,
  pinEngineRef,
  REQUIRED_GATE_JOB,
  TIMEOUT_TEXT,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW_PATH,
  type EarlierText,
  type GateWorkflowState,
} from '../../src/install/ci.js';
import {
  classifyHistoryWorkflow,
  HISTORY_BRANCHED,
  historyWorkflow,
  installCi,
  LATEST_HISTORY_TEXT,
  USABL_HISTORY_WORKFLOW_PATH,
} from '../../src/install/history-ci.js';
import { installDocsCi } from '../../src/install/docs-ci.js';
import { DOCS_GATE_BRANCHED, GATE_BRANCHED } from '../../src/install/workflow-branch.js';
import { NO_GIT } from '../../src/install/repo-git.js';
import { collectDoctorReport, type SurfaceReport } from '../../src/doctor/index.js';
import { limitUnder } from './expression-model.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const FILLED: EnginePin = { kind: 'filled', sha: SHA, version: '0.3.0' };
const CONFIG = JSON.stringify({ appBaseUrl: 'http://127.0.0.1:9000' });
const APP = { 'usabl.config.json': CONFIG, 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) };
const GITMODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/example/lib.git\n';

// Each spawned case starts a real node process, which is slow on a busy machine.
const SPAWN_TIMEOUT_MS = 60_000;

// The repository variable each job reads its limit from, and the default in minutes when the
// variable is not set. Generous on purpose: a limit that is too low cancels an honest long scan
// and blocks merges on a large app.
const GATE_LIMITS = {
  'usabl-engine': { variable: 'USABL_ENGINE_TIMEOUT_MINUTES', minutes: 15 },
  'build-app': { variable: 'USABL_BUILD_TIMEOUT_MINUTES', minutes: 30 },
  'usabl-scan': { variable: 'USABL_SCAN_TIMEOUT_MINUTES', minutes: 60 },
  'gate-comment': { variable: 'USABL_COMMENT_TIMEOUT_MINUTES', minutes: 5 },
  'usabl-policy': { variable: 'USABL_POLICY_TIMEOUT_MINUTES', minutes: 10 },
  'usabl-required': { variable: 'USABL_REQUIRED_TIMEOUT_MINUTES', minutes: 5 },
};
const HISTORY_LIMITS = {
  'usabl-engine': { variable: 'USABL_ENGINE_TIMEOUT_MINUTES', minutes: 15 },
  // More than the judge: this one job installs the app and the browser, starts the server, and
  // scans, where the gate splits that work across build-app and usabl-scan.
  'history-scan': { variable: 'USABL_HISTORY_SCAN_TIMEOUT_MINUTES', minutes: 90 },
  'history-append': { variable: 'USABL_HISTORY_APPEND_TIMEOUT_MINUTES', minutes: 10 },
  'overdue-debt': { variable: 'USABL_OVERDUE_DEBT_TIMEOUT_MINUTES', minutes: 10 },
};

const DIGITS_1_TO_9 = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

// The one form a limit takes: the variable when it starts with a digit from 1 to 9 and is a whole
// number from 1 to 360, or else the default. GitHub reads an unset variable as an empty string,
// which fails the first test.
const LIMIT_FORM = new RegExp(
  `^\\$\\{\\{ fromJSON\\(\\(startsWith\\(vars\\.([A-Z_]+), '1'\\)${DIGITS_1_TO_9.slice(1)
    .map((digit) => ` \\|\\| startsWith\\(vars\\.\\1, '${digit}'\\)`)
    .join('')}\\) && vars\\.\\1 > 0 && vars\\.\\1 <= 360 && !contains\\(vars\\.\\1, '\\.'\\) && !contains\\(vars\\.\\1, 'e'\\) && vars\\.\\1 \\|\\| '([0-9]+)'\\) \\}\\}$`,
);

function limitOf(value: unknown): { variable: string; minutes: number } | null {
  const match = typeof value === 'string' ? LIMIT_FORM.exec(value) : null;
  return match?.[1] === undefined || match[2] === undefined ? null : { variable: match[1], minutes: Number(match[2]) };
}

// The limit line as the generated file writes it.
const limitLine = (variable: string, minutes: number): string =>
  `    timeout-minutes: \${{ fromJSON((${DIGITS_1_TO_9.map((digit) => `startsWith(vars.${variable}, '${digit}')`).join(' || ')}) && vars.${variable} > 0 && vars.${variable} <= 360 && !contains(vars.${variable}, '.') && !contains(vars.${variable}, 'e') && vars.${variable} || '${minutes}') }}`;

// The limit line as an unreleased build of this change wrote it, without the first character test.
const unreleasedLimitLine = (variable: string, minutes: number): string =>
  `    timeout-minutes: \${{ fromJSON(vars.${variable} > 0 && vars.${variable} <= 360 && !contains(vars.${variable}, '.') && !contains(vars.${variable}, 'e') && vars.${variable} || '${minutes}') }}`;

const ch = (code: number): string => String.fromCharCode(code);

// A value a team might set, and the limit it must give: the default, or that many minutes. Where
// GitHub's page and the runner's code read a value differently, both are given. Every outcome is
// the default or a whole number from 1 to 360, and fromJSON never throws.
type Outcome = number | 'default';
const VALUES: Array<[string | undefined, Outcome | { docs: Outcome; runner: Outcome }]> = [
  // Not set, empty, or blank.
  [undefined, 'default'],
  ['', 'default'],
  [' ', 'default'],
  ['  ', 'default'],
  // Whole numbers from 1 to 360.
  ['1', 1],
  ['7', 7],
  ['60', 60],
  ['90', 90],
  ['120', 120],
  ['300', 300],
  ['360', 360],
  // White space after the number: both readings take the number.
  ['45 ', 45],
  [`45${ch(10)}`, 45],
  [`45${ch(9)}`, 45],
  [`45${ch(13)}${ch(10)}`, 45],
  [`1${' '.repeat(399)}`, 1],
  // White space before the number fails the first character test.
  [' 45 ', 'default'],
  [`${ch(9)}45`, 'default'],
  [' 08', 'default'],
  // White space that only .NET trims, and NUL, which .NET accepts after a number. The runner
  // takes the number; JSON does not.
  [`45${ch(0xa0)}`, { docs: 'default', runner: 45 }],
  [`45${ch(0x3000)}`, { docs: 'default', runner: 45 }],
  [`45${ch(0x85)}`, { docs: 'default', runner: 45 }],
  [`45${ch(0)}`, { docs: 'default', runner: 45 }],
  [`45${ch(0xfeff)}`, 'default'],
  [`45${ch(0x200b)}`, 'default'],
  [`4${ch(0)}5`, 'default'],
  // Zero, negative, past six hours, or too large.
  ['0', 'default'],
  ['-0', 'default'],
  ['-5', 'default'],
  ['361', 'default'],
  ['3600', 'default'],
  ['9999999999999999999', 'default'],
  ['1'.repeat(400), 'default'],
  ['9'.repeat(400), 'default'],
  // A sign, a leading zero, hex, or octal. The runner reads some of these as numbers, and its
  // fromJSON throws on others.
  ['+45', 'default'],
  ['+5', 'default'],
  ['08', 'default'],
  ['090', 'default'],
  ['0o10', 'default'],
  ['060', 'default'],
  ['007', 'default'],
  ['010', 'default'],
  ['0x10', 'default'],
  ['0xA', 'default'],
  ['0x1e', 'default'],
  [`${'0'.repeat(399)}7`, 'default'],
  // A fraction or an exponent.
  ['1.5', 'default'],
  ['30.0', 'default'],
  ['60.', 'default'],
  ['360.0', 'default'],
  ['1e2', 'default'],
  ['1E2', 'default'],
  ['15e1', 'default'],
  ['6e1', 'default'],
  ['1e', 'default'],
  ['12E', 'default'],
  // Text.
  ['abc', 'default'],
  ['60m', 'default'],
  ['2h', 'default'],
  ['12abc', 'default'],
  ['1d', 'default'],
  ['1f', 'default'],
  ['1x', 'default'],
  ['1-', 'default'],
  ['1+1', 'default'],
  ['1_0', 'default'],
  ['1 0', 'default'],
  ['1,5', 'default'],
  ['1/2', 'default'],
  ["45'", 'default'],
  ['}}', 'default'],
  ['45}}', 'default'],
  ['true', 'default'],
  ['null', 'default'],
  ['NaN', 'default'],
  ['Infinity', 'default'],
  ['-Infinity', 'default'],
  ['infinity', 'default'],
  ['[30]', 'default'],
  ['"60"', 'default'],
  ["'60'", 'default'],
  // Digits that are not ASCII: full-width 4 and 5, Arabic-Indic 1 and 2, and 4 then Arabic-Indic 1.
  [`${ch(0xff14)}${ch(0xff15)}`, 'default'],
  [`${ch(0x661)}${ch(0x662)}`, 'default'],
  [`4${ch(0x661)}`, 'default'],
];

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  'continue-on-error'?: unknown;
}

interface Job {
  needs?: string | string[];
  if?: string;
  'timeout-minutes'?: unknown;
  'continue-on-error'?: unknown;
  steps: Step[];
}

const jobsOf = (workflow: string): Record<string, Job> => (load(workflow) as { jobs: Record<string, Job> }).jobs;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

type Install = (fs: InstallFs, pin: EnginePin, git: typeof NO_GIT) => Promise<InstallResult>;

interface Generated {
  kind: string;
  path: string;
  draftFor: (branch: string, submodules?: boolean) => string;
  classify: (raw: string | null) => GateWorkflowState;
  install: Install;
  limits: Record<string, { variable: string; minutes: number }>;
  // The parts the newest change to this draft added, which no draft before the limits had.
  latest: EarlierText;
  // What install says that newest change adds, after every other sentence about an older draft.
  latestSaid: string;
}

const WORKFLOWS: Generated[] = [
  { kind: 'gate', path: USABL_GATE_WORKFLOW_PATH, draftFor: gateWorkflowFor, classify: classifyGateWorkflow, install: installCi, limits: GATE_LIMITS,
    latest: LATEST_GATE_TEXT, latestSaid: LATEST_GATE_CHANGE },
  { kind: 'docs', path: USABL_DOCS_GATE_WORKFLOW_PATH, draftFor: docsGateWorkflowFor, classify: classifyDocsGateWorkflow, install: installDocsCi, limits: GATE_LIMITS,
    latest: LATEST_GATE_TEXT, latestSaid: LATEST_GATE_CHANGE },
  { kind: 'history', path: USABL_HISTORY_WORKFLOW_PATH, draftFor: historyWorkflow, classify: classifyHistoryWorkflow, install: installCi, limits: HISTORY_LIMITS,
    latest: LATEST_HISTORY_TEXT,
    latestSaid: ' This draft adds the overdue-debt job, which reports overdue accessibility debt on the default branch as its own check. It reads only and needs no new permission.' },
];

// Every form of every workflow: main and another branch, without and with the submodule setting.
const FORMS = WORKFLOWS.flatMap((workflow) =>
  ['main', 'trunk'].flatMap((branch) =>
    [false, true].map((submodules) => ({ workflow, branch, submodules, name: `${workflow.kind} ${branch}${submodules ? ' submodules' : ''}` })),
  ),
);

// sha256 of each draft as main wrote it before every job got a time limit, with the placeholder
// pin. The form usabl recognizes as the draft before the limits must be exactly these bytes.
const BEFORE_LIMITS_DIGESTS: Record<string, string> = {
  'gate main': '33a561e89605a852e79bfad4cd5a01f28c6feb1801333221e55f4fe7531d2b1e',
  'docs main': 'd29f77a303cd2aa3383414bc8646c1242e3d325f0de5e2bfdbb3a969d096e2de',
  'history main': '3dc922e7acad920b500fa56ae2f9e3d495046789664d5cd4f0cb7bb82a9ea502',
  'gate main submodules': 'cc53cfb87962da665a15680867101ca78e97223b3ecc9994cea39bb96daae28e',
  'docs main submodules': '501c26f4b66feb2f60c432669318b57e1033d4589b07926b68df8ee1d8a82cbb',
  'history main submodules': '8160b6e812ef71a3a6b91134805decbc1c923a3609c50522fbda24e9e0fc4c76',
  'gate trunk': '6aa5d4a4b697596d00735d0190484fa61cdf5c6b820c299f9ab7e7ec9249f668',
  'docs trunk': '808c664580d9456afbf4e2d5bfab195f6e2909a1fcd586221bfb1844f7d1ccc5',
  'history trunk': 'a2ea4f1ab26d2ef8bebf2b8450fccfcb9d558166d2445a485eda201cf8a2e4b2',
  'gate trunk submodules': '761d38e8fd380f27173eab2b212ca009fe244cdc34d11752366a504e48460e59',
  'docs trunk submodules': 'bb70ed5e395e17e5f0c8e12c73211b5788b4121e7a29d92a38d64436f279d6e5',
  'history trunk submodules': '69cee9b31e0f8cc35498ebc5023ac9d91fcf934198236e2169de3f8e69571eb6',
};

function memoryFs(files: Record<string, string>): InstallFs & { store: Record<string, string> } {
  const store = { ...files };
  return {
    readFile: async (path) => store[path] ?? null,
    glob: async (patterns) => Object.keys(store).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async (path, contents) => {
      store[path] = contents;
    },
    store,
  };
}

async function doctor(files: Record<string, string>, id: string): Promise<SurfaceReport> {
  const reports = await collectDoctorReport({
    fs: {
      readFile: async (path) => files[path] ?? null,
      glob: async (patterns) => Object.keys(files).filter((f) => patterns.some((p) => matchGlob(p, f))),
      writeFile: async () => {
        throw new Error('doctor must never write');
      },
    },
    readWorkflow: async (path) => files[path] ?? null,
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    env: {},
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
  });
  const found = reports.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no ${id} report`);
  return found;
}

describe('the time limit on every generated job', () => {
  it.each(FORMS)('$name: every job reads its limit from its variable, with its default', ({ workflow, branch, submodules }) => {
    for (const draft of [workflow.draftFor(branch, submodules), pinEngineRef(workflow.draftFor(branch, submodules), SHA)]) {
      const limits = Object.fromEntries(Object.entries(jobsOf(draft)).map(([id, job]) => [id, limitOf(job['timeout-minutes'])]));
      expect(limits).toEqual(workflow.limits);
    }
  });

  it.each(FORMS)('$name: a limit variable is read only by a limit line, so its value never reaches a shell', ({ workflow, branch, submodules }) => {
    const lines = workflow.draftFor(branch, submodules).split('\n');
    const reads = lines.filter((line) => line.includes('_TIMEOUT_MINUTES'));
    expect(reads).toHaveLength(Object.keys(workflow.limits).length);
    for (const line of reads) {
      expect(line.startsWith('    timeout-minutes: ')).toBe(true);
      expect(limitOf(line.slice('    timeout-minutes: '.length))).not.toBeNull();
    }
    for (const { minutes } of Object.values(workflow.limits)) {
      // A whole number of minutes, inside the six hours a GitHub-hosted runner allows a job.
      expect(Number.isInteger(minutes) && minutes > 0 && minutes <= 360).toBe(true);
    }
  });

  // The expression as the YAML parser reads it, run through a model of GitHub's page and a model of
  // the open-source runner's code (see expression-model.ts). Neither has run on a real runner.
  it.each(FORMS)('$name: by both readings, a value gives a whole number from 1 to 360 or the default', ({ workflow, branch, submodules }) => {
    const jobs = jobsOf(workflow.draftFor(branch, submodules));
    const wrong: string[] = [];
    for (const [id, { variable, minutes }] of Object.entries(workflow.limits)) {
      const expression = jobs[id]?.['timeout-minutes'];
      if (typeof expression !== 'string') throw new Error(`${id} has no limit expression`);
      for (const [value, outcome] of VALUES) {
        for (const reading of ['docs', 'runner'] as const) {
          const expected = typeof outcome === 'object' ? outcome[reading] : outcome;
          const want = expected === 'default' ? minutes : expected;
          expect(Number.isInteger(want) && want >= 1 && want <= 360).toBe(true);
          let got: number | string;
          try {
            got = limitUnder(reading, expression, variable, value);
          } catch (error) {
            got = error instanceof Error ? error.message : String(error);
          }
          if (got !== want) wrong.push(`${id} ${reading} ${value === undefined ? 'unset' : JSON.stringify(value)}: ${got}, not ${want}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

// The required status step, as the generated text runs it: the node script between the heredoc
// markers, and the env that names which job result each variable carries.
function requiredStep(workflow: string): { script: string; results: Record<string, string>; verdictVar: string } {
  const step = jobsOf(workflow)[REQUIRED_GATE_JOB]?.steps[0];
  const run = step?.run ?? '';
  const lines = run.split('\n');
  expect(lines[0]).toBe("node <<'NODE'");
  const end = lines.lastIndexOf('NODE');
  expect(end).toBeGreaterThan(0);
  const results: Record<string, string> = {};
  let verdictVar = '';
  for (const [name, value] of Object.entries(step?.env ?? {})) {
    const result = /^\$\{\{ needs\.([a-z-]+)\.result \}\}$/.exec(value);
    if (result?.[1] !== undefined) results[result[1]] = name;
    if (value === '${{ needs.usabl-scan.outputs.verdict }}') verdictVar = name;
  }
  return { script: lines.slice(1, end).join('\n'), results, verdictVar };
}

function runRequired(
  step: ReturnType<typeof requiredStep>,
  event: string,
  results: Record<string, string>,
  verdict: string,
): { code: number; output: string } {
  const env: Record<string, string> = { EVENT_NAME: event, [step.verdictVar]: verdict };
  for (const [job, name] of Object.entries(step.results)) env[name] = results[job] ?? '';
  const outcome = spawnSync(process.execPath, ['-e', step.script], { env, encoding: 'utf8' });
  if (outcome.error !== undefined) throw outcome.error;
  return { code: outcome.status ?? 1, output: `${outcome.stdout}${outcome.stderr}` };
}

const CLEAN: Record<string, Record<string, string>> = {
  pull_request: { 'usabl-engine': 'success', 'build-app': 'success', 'usabl-scan': 'success', 'gate-comment': 'success', 'usabl-policy': 'success' },
  pull_request_review: { 'usabl-engine': 'success', 'build-app': 'skipped', 'usabl-scan': 'success', 'gate-comment': 'skipped', 'usabl-policy': 'success' },
};

describe('a job that hits its limit never reads as a pass', () => {
  const gates = FORMS.filter(({ workflow }) => workflow.kind !== 'history');

  it.each(gates)('$name: the required status always runs, needs every job, and nothing hides a failure', ({ workflow, branch, submodules }) => {
    const jobs = jobsOf(workflow.draftFor(branch, submodules));
    const required = jobs[REQUIRED_GATE_JOB];
    // always() runs it after a dependency failed or was cancelled. A skipped required check
    // counts as satisfied, so it must never be skippable.
    expect(required?.if).toBe('always()');
    expect(required?.needs).toEqual(['usabl-engine', 'build-app', 'usabl-scan', 'gate-comment', 'usabl-policy']);
    // continue-on-error would report a timed-out job as a success.
    for (const [id, job] of Object.entries(jobs)) {
      expect(job['continue-on-error'], id).toBeUndefined();
      for (const step of job.steps) expect(step['continue-on-error'], `${id}: ${step.name ?? ''}`).toBeUndefined();
    }
    const step = requiredStep(workflow.draftFor(branch, submodules));
    expect(step.results).toEqual({
      'usabl-engine': 'ENGINE_RESULT',
      'build-app': 'BUILD_RESULT',
      'usabl-scan': 'SCAN_RESULT',
      'gate-comment': 'COMMENT_RESULT',
      'usabl-policy': 'POLICY_RESULT',
    });
    expect(step.verdictVar).toBe('ACCESSIBILITY_VERDICT');
  });

  it('blocks when any job that ran ended failed or cancelled, on either event, even with a pass verdict', () => {
    // The step script is the same in every gate form, so each distinct script is run once.
    const scripts = new Map(gates.map(({ workflow, branch, submodules }) => {
      const step = requiredStep(workflow.draftFor(branch, submodules));
      return [step.script, step] as const;
    }));
    expect(scripts.size).toBe(1);
    for (const step of scripts.values()) {
      // The harness runs the real script: the clean shapes pass.
      for (const event of Object.keys(CLEAN)) {
        expect(runRequired(step, event, CLEAN[event] ?? {}, 'pass').code, event).toBe(0);
      }
      // GitHub ends a job that hits its limit as failed or cancelled. Either one blocks.
      for (const [event, clean] of Object.entries(CLEAN)) {
        for (const [job, result] of Object.entries(clean)) {
          if (result !== 'success') continue;
          for (const timedOut of ['failure', 'cancelled']) {
            const outcome = runRequired(step, event, { ...clean, [job]: timedOut }, 'pass');
            expect(outcome.code, `${event} ${job} ${timedOut}`).toBe(1);
            expect(outcome.output).toContain('usabl required gate: NO PASS');
            expect(outcome.output).toContain(`the ${job} job was ${timedOut}`);
          }
        }
      }
      // The shapes a timeout leaves behind: the jobs after it are skipped, and the judge publishes
      // no verdict when it did not finish.
      const shapes: Array<[string, Record<string, string>, string]> = [
        ['pull_request', { 'usabl-engine': 'cancelled', 'build-app': 'skipped', 'usabl-scan': 'skipped', 'gate-comment': 'skipped', 'usabl-policy': 'skipped' }, ''],
        ['pull_request', { 'usabl-engine': 'success', 'build-app': 'failure', 'usabl-scan': 'skipped', 'gate-comment': 'skipped', 'usabl-policy': 'failure' }, ''],
        ['pull_request', { 'usabl-engine': 'success', 'build-app': 'success', 'usabl-scan': 'cancelled', 'gate-comment': 'skipped', 'usabl-policy': 'failure' }, ''],
        ['pull_request_review', { 'usabl-engine': 'success', 'build-app': 'skipped', 'usabl-scan': 'failure', 'gate-comment': 'skipped', 'usabl-policy': 'failure' }, ''],
      ];
      for (const [event, results, verdict] of shapes) {
        expect(runRequired(step, event, results, verdict).code, JSON.stringify(results)).toBe(1);
      }
    }
  }, SPAWN_TIMEOUT_MS);

  it('appends no history record when the history scan ran out of time', () => {
    for (const { workflow, branch, submodules } of FORMS.filter((form) => form.workflow.kind === 'history')) {
      const jobs = jobsOf(workflow.draftFor(branch, submodules));
      // No always(): when the scan did not succeed, the append job is skipped and writes nothing.
      expect(jobs['history-append']?.needs).toEqual(['usabl-engine', 'history-scan']);
      expect(jobs['history-append']?.if).toBeUndefined();
      for (const [id, job] of Object.entries(jobs)) expect(job['continue-on-error'], id).toBeUndefined();
    }
  });
});

describe('the gate log wording', () => {
  it.each(FORMS.filter(({ workflow }) => workflow.kind !== 'history'))(
    '$name: recognizes the previous draft only as a whole', ({ workflow, branch, submodules }) => {
      const current = workflow.draftFor(branch, submodules);
      const previous = current
        .replace('usabl required gate: NO PASS', 'usabl required gate: NOT verified')
        .replace('no blocking checks. See the report for coverage and manual checks.', 'verified. Accessibility and policy both pass for this head.')
        .replace('the build digest this job checked', 'the build digest this job verified');
      expect(previous).not.toBe(current);
      expect(workflow.classify(previous)).toBe('unpinned');
      expect(workflow.classify(pinEngineRef(previous, OTHER_SHA))).toBe('wired');
      expect(workflow.classify(previous + '# local edit')).toBe('drifted');
    },
  );
});

describe('the draft from before the time limits', () => {
  // The newest change is taken out first, because no draft before the limits had it.
  const beforeLimitsOf = (workflow: Generated, draft: string): string => earlierForm(earlierForm(draft, workflow.latest), TIMEOUT_TEXT);

  it.each(FORMS)('$name: is byte for byte what main wrote before, and holds no limit', ({ workflow, branch, submodules, name }) => {
    const before = beforeLimitsOf(workflow, workflow.draftFor(branch, submodules));
    expect(before).not.toContain('timeout-minutes');
    expect(sha256(before)).toBe(BEFORE_LIMITS_DIGESTS[name]);
  });

  it.each(FORMS)('$name: doctor reads it as this draft', ({ workflow, branch, submodules }) => {
    const before = beforeLimitsOf(workflow, workflow.draftFor(branch, submodules));
    expect(workflow.classify(before)).toBe('unpinned');
    expect(workflow.classify(pinEngineRef(before, OTHER_SHA))).toBe('wired');
  });

  it.each(FORMS)('$name: install rewrites it to this draft, keeps its pin, and says why', async ({ workflow, branch, submodules }) => {
    const before = pinEngineRef(beforeLimitsOf(workflow, workflow.draftFor(branch, submodules)), OTHER_SHA);
    const fs = memoryFs({ ...APP, ...(submodules ? { '.gitmodules': GITMODULES } : {}), [workflow.path]: before });
    const result = await workflow.install(fs, FILLED, NO_GIT);
    expect(result.exitCode).toBe(0);
    expect(fs.store[workflow.path]).toBe(pinEngineRef(workflow.draftFor(branch, submodules), OTHER_SHA));
    expect(result.message).toContain(
      `Rewrote ${workflow.path}. It held the unedited draft an earlier 0.3.0 build wrote. This draft sets a time limit on every job, which a repository variable can change, so a run that hangs no longer holds its runner for hours.${workflow.latestSaid} The engine pin ${OTHER_SHA} is kept.`,
    );
  });

  it('is not recognized with only some of its limits taken out', async () => {
    const draft = pinEngineRef(gateWorkflowFor('main'), OTHER_SHA);
    const partial = draft.replace(`${limitLine('USABL_SCAN_TIMEOUT_MINUTES', 60)}\n`, '');
    expect(partial).not.toBe(draft);
    expect(classifyGateWorkflow(partial)).toBe('drifted');
    const fs = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: partial });
    const result = await installCi(fs, FILLED, NO_GIT);
    expect(result.exitCode).toBe(2);
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(partial);
  });
});

describe('a limit a team changed by hand', () => {
  it.each(WORKFLOWS)('$kind: install refuses the file and names the line, and doctor reads it as drifted', async (workflow) => {
    const draft = pinEngineRef(workflow.draftFor('main'), OTHER_SHA);
    // 10 minutes is the default on one job in each workflow: usabl-policy, or history-append.
    const edited = draft.replace(" || '10') }}\n", " || '120') }}\n");
    expect(edited).not.toBe(draft);
    const line = edited.split('\n').findIndex((entry) => entry.endsWith(" || '120') }}")) + 1;
    expect(line).toBeGreaterThan(0);
    expect(workflow.classify(edited)).toBe('drifted');

    const fs = memoryFs({ ...APP, [workflow.path]: edited });
    const result = await workflow.install(fs, FILLED, NO_GIT);
    expect(result.exitCode).toBe(2);
    expect(fs.store[workflow.path]).toBe(edited);
    expect(result.message).toContain(
      `Refusing to overwrite ${workflow.path}: it differs from the usabl draft, and the first difference is at line ${line} `,
    );

    const id = { gate: 'ci', docs: 'docs-ci', history: 'history-ci' }[workflow.kind] ?? '';
    const found = await doctor({ [workflow.path]: edited }, id);
    expect(found.state).toBe('drifted');
    expect(found.nextStep).toContain('differs from the usabl draft');
  });
});

// An unreleased build of this change wrote each limit as a plain number, first with 60 minutes for
// the history scan and then with 90, and then as an expression without the first character test.
// None was ever on main, so none is usabl's own text: a file in any of them is refused like any
// edited file.
describe('the forms that were never released', () => {
  const unreleasedExpression = (draft: string): string =>
    draft
      .split('\n')
      .map((line) => {
        const limit = line.startsWith('    timeout-minutes: ') ? limitOf(line.slice('    timeout-minutes: '.length)) : null;
        return limit === null ? line : unreleasedLimitLine(limit.variable, limit.minutes);
      })
      .join('\n');

  it.each(FORMS)('$name: the expression without the first character test parses, is not recognized, and install refuses it', async ({ workflow, branch, submodules }) => {
    const draft = pinEngineRef(workflow.draftFor(branch, submodules), OTHER_SHA);
    const unreleased = unreleasedExpression(draft);
    const limitLines = (text: string): string[] => text.split('\n').filter((line) => line.includes('_TIMEOUT_MINUTES'));
    expect(limitLines(draft).every((line) => line.includes('startsWith(vars.'))).toBe(true);
    expect(limitLines(unreleased).some((line) => line.includes('startsWith('))).toBe(false);
    expect(limitLines(unreleased)).toHaveLength(Object.keys(workflow.limits).length);
    for (const job of Object.values(jobsOf(unreleased))) expect(typeof job['timeout-minutes']).toBe('string');
    expect(workflow.classify(unreleased)).toBe('drifted');
    const fs = memoryFs({ ...APP, ...(submodules ? { '.gitmodules': GITMODULES } : {}), [workflow.path]: unreleased });
    const result = await workflow.install(fs, FILLED, NO_GIT);
    expect(result.exitCode).toBe(2);
    expect(fs.store[workflow.path]).toBe(unreleased);
  });

  const plainNumbers = (draft: string, historyScan: number): string =>
    draft
      .split('\n')
      .map((line) => {
        const limit = line.startsWith('    timeout-minutes: ') ? limitOf(line.slice('    timeout-minutes: '.length)) : null;
        if (limit === null) return line;
        return `    timeout-minutes: ${limit.variable === 'USABL_HISTORY_SCAN_TIMEOUT_MINUTES' ? historyScan : limit.minutes}`;
      })
      .join('\n');

  it.each(WORKFLOWS)('$kind: the plain number forms are not recognized, and install refuses them', async (workflow) => {
    for (const historyScan of [60, 90]) {
      const plain = pinEngineRef(plainNumbers(workflow.draftFor('main'), historyScan), OTHER_SHA);
      expect(plain).not.toContain('_TIMEOUT_MINUTES');
      expect(plain).toContain('    timeout-minutes: 15\n');
      expect(workflow.classify(plain)).toBe('drifted');
      const fs = memoryFs({ ...APP, [workflow.path]: plain });
      const result = await workflow.install(fs, FILLED, NO_GIT);
      expect(result.exitCode).toBe(2);
      expect(fs.store[workflow.path]).toBe(plain);
    }
  });
});

// Every draft older than the one just before the limits gets the limits too when install rewrites
// it, so its message says so after the sentence it always had. Each one predates the newest change
// too, so the message then says what that change adds: the full base fetch for the gates, and the
// overdue-debt job for the history workflow.
describe('every rewrite of an older draft says it now sets a time limit', () => {
  const LIMITS =
    'This draft also sets a time limit on every job, which a repository variable can change, so a run that hangs no longer holds its runner for hours.';
  const latestSaid = (path: string): string => WORKFLOWS.find((workflow) => workflow.path === path)!.latestSaid;
  const fixture = (name: string): string => readFileSync(new URL(`../../fixtures/install/earlier-0.3.0/${name}`, import.meta.url), 'utf8');
  // The newest change to each draft is taken out before the limits, because no draft before the
  // limits had it: the overdue-debt job for the history workflow, the full base fetch for the gates.
  // Each one is absent from the other drafts, so it changes nothing there.
  const beforeLimits = (draft: string): string => earlierForm(earlierForm(draft, [...LATEST_GATE_TEXT, ...LATEST_HISTORY_TEXT]), TIMEOUT_TEXT);
  const oldDownload = (draft: string): string => beforeLimits(draft).replaceAll('await out.writeFile(chunk);', 'await out.write(chunk);');
  const cases = [
    { name: 'the earlier gate', path: USABL_GATE_WORKFLOW_PATH, install: installCi, raw: fixture('usabl-gate.yml'), now: gateWorkflowFor('main'),
      said: 'which this version does not recognise.' },
    { name: 'the earlier docs gate', path: USABL_DOCS_GATE_WORKFLOW_PATH, install: installDocsCi, raw: fixture('usabl-docs-gate.yml'), now: docsGateWorkflowFor('main'),
      said: 'which this version does not recognise.' },
    { name: 'the earlier history workflow', path: USABL_HISTORY_WORKFLOW_PATH, install: installCi, raw: fixture('usabl-history-trunk.yml'), now: historyWorkflow('trunk'),
      said: 'which this version does not recognise.' },
    { name: 'the previous gate', path: USABL_GATE_WORKFLOW_PATH, install: installCi, raw: earlierForm(beforeLimits(gateWorkflowFor('main')), GATE_BRANCHED.previous),
      now: gateWorkflowFor('main'), said: 'This draft names what holds the merge.' },
    { name: 'the previous docs gate', path: USABL_DOCS_GATE_WORKFLOW_PATH, install: installDocsCi,
      raw: earlierForm(beforeLimits(docsGateWorkflowFor('main')), DOCS_GATE_BRANCHED.previous), now: docsGateWorkflowFor('main'), said: 'This draft names what holds the merge.' },
    { name: 'the previous history workflow', path: USABL_HISTORY_WORKFLOW_PATH, install: installCi,
      raw: earlierForm(beforeLimits(historyWorkflow('main')), HISTORY_BRANCHED.previous), now: historyWorkflow('main'),
      said: 'This draft explains which application supplies the history measurements.' },
    { name: 'the gate before complete downloads', path: USABL_GATE_WORKFLOW_PATH, install: installCi, raw: oldDownload(gateWorkflowFor('main')),
      now: gateWorkflowFor('main'), said: 'This draft writes each complete download chunk to disk.' },
    { name: 'the docs gate before complete downloads', path: USABL_DOCS_GATE_WORKFLOW_PATH, install: installDocsCi, raw: oldDownload(docsGateWorkflowFor('main')),
      now: docsGateWorkflowFor('main'), said: 'This draft writes each complete download chunk to disk.' },
    { name: 'the history workflow before complete downloads', path: USABL_HISTORY_WORKFLOW_PATH, install: installCi, raw: oldDownload(historyWorkflow('main')),
      now: historyWorkflow('main'), said: 'This draft writes each complete download chunk to disk.' },
  ];

  it.each(cases)('$name', async ({ path, install, raw, now, said }) => {
    const fs = memoryFs({ ...APP, [path]: pinEngineRef(raw, OTHER_SHA) });
    const result = await install(fs, FILLED, NO_GIT);
    expect(result.exitCode).toBe(0);
    expect(fs.store[path]).toBe(pinEngineRef(now, OTHER_SHA));
    expect(result.message).toContain(`${said} ${LIMITS}${latestSaid(path)}`);
    expect(result.message).toContain(`The engine pin ${OTHER_SHA} is kept.`);
  });
});
