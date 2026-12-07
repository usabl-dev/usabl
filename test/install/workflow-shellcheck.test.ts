/**
 * Every `run:` script in every workflow usabl writes passes shellcheck the way actionlint runs it.
 * Many repositories lint their workflows with actionlint, so a script it flags fails their checks
 * as soon as `usabl install --ci` or `--docs-ci` writes the file. This runs shellcheck as
 * actionlint 1.7.7 does: the step's shell (bash unless the step, the job, or the workflow names
 * another), `set -eo pipefail` on a first line, each `${{ ... }}` expression replaced by
 * underscores of the same length, and the codes actionlint leaves out:
 * `--norc -f json -x --shell bash -e SC1091,SC2194,SC2050,SC2154,SC2157,SC2043 -`.
 *
 * CI must run it. When CI is set and shellcheck is missing, the test fails. On a machine without
 * shellcheck and without CI, it skips and says why.
 */
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { pinEngineRef } from '../../src/install/ci.js';
import { USABL_WORKFLOWS } from '../../src/install/history-ci.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

// The flags actionlint 1.7.7 passes to shellcheck, from its rule_shellcheck.go.
const SHELLCHECK_ARGS = ['--norc', '-f', 'json', '-x', '--shell', 'bash', '-e', 'SC1091,SC2194,SC2050,SC2154,SC2157,SC2043', '-'];

const probe = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
const HAS_SHELLCHECK = probe.error === undefined && probe.status === 0;
const IN_CI = (process.env.CI ?? '') !== '';

// Every workflow draft usabl writes: each workflow for main and for another branch, with and
// without the submodule setting, with the placeholder pin and with a filled pin.
const DRAFTS: Array<[string, string]> = USABL_WORKFLOWS.flatMap((workflow) =>
  ['main', 'trunk'].flatMap((branch) =>
    [false, true].flatMap((submodules): Array<[string, string]> => {
      const draft = workflow.draftFor(branch, submodules);
      const name = `${workflow.path} for ${branch}${submodules ? ' with submodules' : ''}`;
      return [
        [`${name} with the placeholder`, draft],
        [`${name} pinned`, pinEngineRef(draft, SHA)],
      ];
    }),
  ),
);

interface RunScript {
  where: string;
  script: string;
  shell: string;
}

type YamlMap = Record<string, unknown>;

const asMap = (value: unknown): YamlMap => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as YamlMap) : {});

function defaultShell(node: unknown): string | null {
  const shell = asMap(asMap(asMap(node).defaults).run).shell;
  return typeof shell === 'string' ? shell : null;
}

function runnerLabels(job: YamlMap): string[] {
  const runsOn = job['runs-on'];
  if (typeof runsOn === 'string') return [runsOn];
  if (Array.isArray(runsOn)) return runsOn.filter((label): label is string => typeof label === 'string');
  const labels = asMap(runsOn).labels;
  if (typeof labels === 'string') return [labels];
  return Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [];
}

// Each run script with the shell actionlint would pick for it: the step's, then the job's default,
// then the workflow's default, then pwsh on a Windows runner, then bash.
function runScripts(workflow: string): RunScript[] {
  const root = asMap(load(workflow));
  const workflowShell = defaultShell(root);
  return Object.entries(asMap(root.jobs)).flatMap(([jobId, jobNode]) => {
    const job = asMap(jobNode);
    const jobShell = defaultShell(job);
    const windows = runnerLabels(job).some((label) => label.toLowerCase() === 'windows' || label.toLowerCase().startsWith('windows-'));
    const steps = Array.isArray(job.steps) ? job.steps : [];
    return steps.flatMap((stepNode, index): RunScript[] => {
      const step = asMap(stepNode);
      if (typeof step.run !== 'string') return [];
      const stepShell = typeof step.shell === 'string' ? step.shell : null;
      const shell = stepShell ?? jobShell ?? workflowShell ?? (windows ? 'pwsh' : 'bash');
      const label = typeof step.name === 'string' ? step.name : `step ${index + 1}`;
      return [{ where: `${jobId} / ${label}`, script: step.run, shell }];
    });
  });
}

// actionlint replaces each ${{ ... }} with underscores of the same length, so columns still line up.
const sanitize = (script: string): string => script.replace(/\$\{\{[\s\S]*?\}\}/g, (expression) => '_'.repeat(expression.length));

interface ShellcheckIssue {
  line: number;
  column: number;
  level: string;
  code: number;
  message: string;
}

const checked = new Map<string, string[]>();

// The issues shellcheck reports for one script, in actionlint's form. Line numbers count from the
// first line of the script, as actionlint reports them, not from the added set line.
function shellcheck(script: string): string[] {
  const input = `set -eo pipefail\n${sanitize(script)}\n`;
  const known = checked.get(input);
  if (known !== undefined) return known;
  const result = spawnSync('shellcheck', SHELLCHECK_ARGS, { input, encoding: 'utf8' });
  if (result.error !== undefined) throw result.error;
  // shellcheck exits 1 when it reports an issue, and 2 or more when it could not run.
  if (result.status !== 0 && result.status !== 1) throw new Error(`shellcheck exited ${String(result.status)}: ${result.stderr}`);
  const issues = JSON.parse(result.stdout) as ShellcheckIssue[];
  const lines = issues.map((issue) => `SC${issue.code}:${issue.level}:${issue.line - 1}:${issue.column}: ${issue.message.replace(/\.$/, '')}`);
  checked.set(input, lines);
  return lines;
}

it.runIf(!HAS_SHELLCHECK && IN_CI)('finds shellcheck, which CI must have to lint the workflow drafts', () => {
  expect.fail('shellcheck is not installed, so the run scripts in the workflow drafts were not checked. CI must install it.');
});

describe.skipIf(!HAS_SHELLCHECK)(
  `every run script in every workflow usabl writes passes shellcheck as actionlint runs it${HAS_SHELLCHECK ? '' : ' (skipped: shellcheck is not installed on this machine)'}`,
  { timeout: 60_000 },
  () => {
    it.each(DRAFTS)('%s', (_name, draft) => {
      const scripts = runScripts(draft);
      expect(scripts.length).toBeGreaterThan(0);
      // Every draft runs on Linux with bash, so every script is checked. A script in another shell
      // would be skipped by actionlint and would need its own check here.
      expect(scripts.filter((run) => run.shell !== 'bash').map((run) => run.where)).toEqual([]);
      const findings = scripts.flatMap((run) => shellcheck(run.script).map((issue) => `${run.where}: ${issue}`));
      expect(findings).toEqual([]);
    });
  },
);
