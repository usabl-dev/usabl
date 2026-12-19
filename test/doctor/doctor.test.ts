/**
 * Doctor is a read-only projection of what is wired, missing, drifted, or unknown. These
 * tests hold the honesty bar at the doctor layer: recognition must never fail toward
 * success. A surface that cannot be positively confirmed reports a lower-confidence state
 * (missing, drifted, or unknown), never "wired". Doctor also mints no verdict, so every
 * run that renders a report exits 0 no matter how many surfaces are unwired. The reuse of
 * the A3 recognition predicates is asserted to be load-bearing: a commented-out overlay,
 * a foreign Stop hook, and an unavailable gh must not read as wired.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import { readCodeownersLimits } from '../../src/surfaces/policy-enforce.js';
import type { InstallFs } from '../../src/install/index.js';
import type { GhReader, GhResult } from '../../src/install/branch-rule.js';
import { REQUIRED_CHECK } from '../../src/install/branch-rule.js';
import { ENGINE_REF_PLACEHOLDER, USABL_DOCS_GATE_WORKFLOW, USABL_DOCS_GATE_WORKFLOW_PATH, USABL_GATE_WORKFLOW } from '../../src/install/ci.js';
import { USABL_HISTORY_WORKFLOW, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { STOP_HOOK_COMMAND } from '../../src/install/claude.js';
import {
  CLAUDE_SKILL_CONTENTS,
  CLAUDE_SKILL_PATH,
  CLAUDE_FIX_SKILL_CONTENTS,
  CLAUDE_FIX_SKILL_PATH,
} from '../../src/install/claude-skill.js';
import {
  buildCursorHooksJson,
  buildCursorRuleContents,
  CURSOR_COMMAND_CONTENTS,
  CURSOR_COMMAND_PATH,
  CURSOR_HOOKS_JSON_PATH,
  CURSOR_RULE_PATH,
  CURSOR_STOP_SCRIPT,
  CURSOR_STOP_SCRIPT_PATH,
} from '../../src/install/cursor.js';
import { CODEX_HOOKS_PATH, CODEX_STOP_HOOK_COMMAND, CODEX_STOP_TIMEOUT_SECONDS } from '../../src/install/codex.js';
import {
  CODEX_CHECK_SKILL_CONTENTS,
  CODEX_CHECK_SKILL_PATH,
  CODEX_FIX_SKILL_CONTENTS,
  CODEX_FIX_SKILL_PATH,
} from '../../src/install/codex-skill.js';
import { testConfig } from '../helpers.js';
import { emptyUiFileGlobsRefusal } from '../../src/intake/ui-file-globs.js';
import {
  collectDoctorReport,
  formatDoctorReport,
  runDoctor,
  type SurfaceReport,
  type SurfaceState,
  type DoctorDeps,
} from '../../src/doctor/index.js';

// A read-only InstallFs: writeFile throws so a doctor path that ever tried to write fails
// loudly instead of silently mutating the tree.
function readOnlyFs(files: Record<string, string>): InstallFs {
  const store = { ...files };
  return {
    readFile: async (path) => store[path] ?? null,
    glob: async (patterns) => Object.keys(store).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

// An InstallFs whose reads fail like the file system does: an Error carrying a string `code`
// (EACCES, EIO, and the like). Doctor must map this to unknown, never crash or read as wired.
function fsFailingWith(code: string): InstallFs {
  const fail = async (): Promise<never> => {
    throw Object.assign(new Error(`simulated ${code}`), { code });
  };
  return {
    readFile: fail,
    glob: fail,
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

// An InstallFs whose read throws a plain programmer error with no fs `code`. Doctor must let
// this propagate (exit 4), never mask a real bug as an unknown surface.
function fsThrowingProgrammerError(): InstallFs {
  return {
    readFile: async () => {
      throw new TypeError('programmer error, not an fs failure');
    },
    glob: async () => [],
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

// The two environments doctor is asked about. An operator with no session exported has an
// environment with nothing in it; a wired operator has USABL_STORAGE_STATE naming a readable
// storage state file. Doctor never reads process.env itself, so both arrive injected.
const NO_SESSION: Record<string, string | undefined> = {};
const SESSION_PATH = '/home/operator/.usabl/fleet-insights-session.json';
const WIRED_SESSION: Record<string, string | undefined> = { USABL_STORAGE_STATE: SESSION_PATH };
const VALID_SESSION_FILE = JSON.stringify({ cookies: [], origins: [] });

function ghReplying(reply: (endpoint: string) => GhResult | null): GhReader {
  return { getJson: async (endpoint) => reply(endpoint) };
}

// The repository read answers main as the default branch, the branch the gate names, so the branch
// rule can be verified. Every other read answers full classic protection.
const GH_VERIFIED = ghReplying((endpoint) => endpoint === 'repos/{owner}/{repo}' ? { code: 0, stdout: JSON.stringify({ default_branch: 'main' }), stderr: '' } : ({
  code: 0,
  stdout: JSON.stringify({
    required_status_checks: { strict: true, checks: [{ context: REQUIRED_CHECK, app_id: -1 }] },
    required_pull_request_reviews: { require_code_owner_reviews: true, required_approving_review_count: 1, dismiss_stale_reviews: true },
  }),
  stderr: '',
}));

const GH_NOT_PROTECTED = ghReplying((endpoint) =>
  endpoint.includes('/rulesets')
    ? { code: 0, stdout: '[]', stderr: '' }
    : { code: 1, stdout: '', stderr: 'gh: Branch not protected (HTTP 404)' },
);

// No classic protection, but an active ruleset requires the check. Doctor must read wired.
const GH_RULESET_PROTECTED = ghReplying((endpoint) => {
  if (endpoint === 'repos/{owner}/{repo}') return { code: 0, stdout: JSON.stringify({ default_branch: 'main' }), stderr: '' };
  if (endpoint.endsWith('/rulesets/7')) {
    return {
      code: 0,
      stdout: JSON.stringify({
        name: 'Protect main',
        target: 'branch',
        enforcement: 'active',
        conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
        rules: [
          { type: 'required_status_checks', parameters: { required_status_checks: [{ context: REQUIRED_CHECK }] } },
          {
            type: 'pull_request',
            parameters: { require_code_owner_review: true, required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
          },
        ],
      }),
      stderr: '',
    };
  }
  if (endpoint.includes('/rulesets')) {
    return {
      code: 0,
      stdout: JSON.stringify([{ id: 7, name: 'Protect main', target: 'branch', enforcement: 'active' }]),
      stderr: '',
    };
  }
  return { code: 1, stdout: '', stderr: 'gh: Branch not protected (HTTP 404)' };
});

const GH_UNAVAILABLE = ghReplying(() => null);

const VALID_CONFIG = JSON.stringify(testConfig({ guardedPaths: ['.github/workflows/'] }));
const VALID_ROUTES = JSON.stringify({ routes: [{ screenId: 'home', url: '/home', entryFile: null }] });
const VALID_FLOOR = JSON.stringify({ version: 1, entries: [] });
const VALID_WAIVERS = JSON.stringify({ version: 1, waivers: [] });
const WIRED_OVERLAY = `import { defineConfig } from 'vite'
import { usablVitePluginFromConfig } from 'usabl/vite'
export default defineConfig({ plugins: [usablVitePluginFromConfig({ cwd: import.meta.dirname })] })
`;
const WIRED_CLAUDE = `${JSON.stringify(
  { hooks: { Stop: [{ hooks: [{ type: 'command', command: STOP_HOOK_COMMAND, timeout: 600 }] }] } },
  null,
  2,
)}\n`;
const RETIRED_CLAUDE = `${JSON.stringify(
  { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node ./node_modules/usabl/dist/stop-hook-runner.js' }] }] } },
  null,
  2,
)}\n`;
const FOREIGN_CLAUDE = `${JSON.stringify(
  { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } },
  null,
  2,
)}\n`;
// settings.json that exists and is valid but carries no usabl Stop hook at all. This is a
// missing surface for doctor, not a retired-path drift.
const CLAUDE_WITHOUT_HOOK = `${JSON.stringify({ model: 'opus' }, null, 2)}\n`;
// A bare "usabl stop-hook" command: usabl-owned but not the stable "npm exec --no -- usabl stop-hook".
// This is a normalize case (drifted), and its next step must not claim a retired dist path.
const BARE_CLAUDE = `${JSON.stringify(
  { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'usabl stop-hook' }] }] } },
  null,
  2,
)}\n`;

// A gate workflow correctly pinned to a real 40-character commit SHA at both engine-ref
// lines. This, not the sentinel-carrying draft, is the wired shape for doctor.
const TRUSTED_SHA = '0123456789abcdef0123456789abcdef01234567';
const PINNED_WORKFLOW = USABL_GATE_WORKFLOW.replaceAll(ENGINE_REF_PLACEHOLDER, TRUSTED_SHA);

const FULLY_WIRED_FILES: Record<string, string> = {
  'usabl.config.json': VALID_CONFIG,
  'usabl.routes.json': VALID_ROUTES,
  '.usabl-evidence.json': VALID_FLOOR,
  '.usabl-waivers.json': VALID_WAIVERS,
  'vite.config.ts': WIRED_OVERLAY,
  '.claude/settings.json': WIRED_CLAUDE,
  [CLAUDE_SKILL_PATH]: CLAUDE_SKILL_CONTENTS,
  [CLAUDE_FIX_SKILL_PATH]: CLAUDE_FIX_SKILL_CONTENTS,
  [CURSOR_HOOKS_JSON_PATH]: buildCursorHooksJson(null),
  [CURSOR_STOP_SCRIPT_PATH]: CURSOR_STOP_SCRIPT,
  [CURSOR_COMMAND_PATH]: CURSOR_COMMAND_CONTENTS,
  [CURSOR_RULE_PATH]: buildCursorRuleContents(['fixtures/app/src/**']),
  [CODEX_HOOKS_PATH]: `${JSON.stringify(
    { hooks: { Stop: [{ hooks: [{ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: CODEX_STOP_TIMEOUT_SECONDS }] }] } },
    null,
    2,
  )}\n`,
  [CODEX_CHECK_SKILL_PATH]: CODEX_CHECK_SKILL_CONTENTS,
  [CODEX_FIX_SKILL_PATH]: CODEX_FIX_SKILL_CONTENTS,
  '.github/workflows/usabl-gate.yml': PINNED_WORKFLOW,
  // CODEOWNERS gates only always-guarded ledgers here, so guardedPaths covers it and policy-scope
  // reads wired. Every guarded path has a user owner, so usabl enforce policy can pass a change.
  '.github/CODEOWNERS':
    '/usabl.config.json @owner\n/.usabl-evidence.json @owner\n/.usabl-waivers.json @owner\n/usabl.docs.json @owner\n/usabl.routes.json @owner\n/.github/workflows/ @owner\n',
  // The storage state lives outside the repository on purpose: it holds live session tokens
  // and must never be committed. Doctor reads it through the same fs port, by absolute path.
  [SESSION_PATH]: VALID_SESSION_FILE,
};

function byId(reports: SurfaceReport[], id: string): SurfaceReport {
  const found = reports.find((r) => r.id === id);
  if (found === undefined) {
    throw new Error(`no surface report with id ${id}`);
  }
  return found;
}

function doctorDeps(
  base: Pick<DoctorDeps, 'fs' | 'gh' | 'configPath'> & Partial<DoctorDeps>,
): DoctorDeps {
  return {
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
    env: NO_SESSION,
    readWorkflow: (path) => base.fs.readFile(path),
    ...base,
  };
}

function stateOf(reports: SurfaceReport[], id: string): SurfaceState {
  return byId(reports, id).state;
}

describe('workflow owners (.github/workflows has a code owner)', () => {
  // Any pull request can change the workflow that runs on it, including the required check, so
  // the protection is an owner's approval for any change under .github/workflows.
  const withOwners = (codeowners: string | null, extra: Record<string, string> = {}): Record<string, string> => {
    const files: Record<string, string> = { ...FULLY_WIRED_FILES, ...extra };
    if (codeowners === null) delete files['.github/CODEOWNERS'];
    else files['.github/CODEOWNERS'] = codeowners;
    return files;
  };
  const report = async (codeowners: string | null, extra: Record<string, string> = {}): Promise<SurfaceReport> =>
    byId(
      await collectDoctorReport(
        doctorDeps({ fs: readOnlyFs(withOwners(codeowners, extra)), gh: GH_VERIFIED, configPath: 'usabl.config.json' }),
      ),
      'workflow-owners',
    );

  it.each([
    '/.github/workflows/ @o\n',
    '/.github/ @o\n',
    '* @o\n',
    '.github/workflows/ @o @p\n',
    '/.github/workflows/ @org/team-a\n',
    '/.github/workflows/ owner@example.com\n',
    '/.github/workflows/*.yml @o\n/.github/workflows/*.yaml @o\n',
    // A later rule that names another owner for one file keeps that file owned.
    '/.github/workflows/ @o\n/.github/workflows/deploy.yml @p\n',
  ])('is wired for %j', async (codeowners) => {
    expect((await report(codeowners)).state).toBe('wired');
  });

  it('is missing when a later rule with no owner takes one workflow file out', async () => {
    // The docs gate is unowned, so a pull request can edit it with no owner approving.
    const codeowners = '/.github/workflows/ @owner\n/.github/workflows/usabl-docs-gate.yml\n';
    const present = await report(codeowners, { '.github/workflows/usabl-docs-gate.yml': 'name: docs\n' });
    expect(present.state).toBe('missing');
    expect(present.nextStep).toContain('.github/workflows/usabl-docs-gate.yml');
    // The file need not exist yet: a pull request that adds it is just as unowned.
    expect((await report(codeowners)).state).toBe('missing');
  });

  it('is missing when only one workflow file has an owner', async () => {
    // A new workflow file gets no owner, so a pull request can add one that reports the check.
    const found = await report('/.github/workflows/usabl-gate.yml @owner\n');
    expect(found.state).toBe('missing');
    expect(found.nextStep).toContain('new workflow file');
  });

  it('is missing when a workflow file present in the directory has no owner', async () => {
    const found = await report('/.github/workflows/*.yml @o\n', { '.github/workflows/deploy.yaml': 'name: deploy\n' });
    expect(found.state).toBe('missing');
    expect(found.nextStep).toContain('.github/workflows/deploy.yaml');
  });

  it('is missing when only .yml files have an owner, since a new .yaml workflow would not', async () => {
    expect((await report('/.github/workflows/*.yml @o\n')).state).toBe('missing');
  });

  it('is missing when a later partial rule with no owner could match a new workflow file', async () => {
    expect((await report('/.github/workflows/ @o\n/.github/workflows/release-*.yml\n')).state).toBe('missing');
  });

  it.each(['/.github/workflows/ not-an-owner\n', '/.github/workflows/ @o not-an-owner\n', '/.github/workflows/ @\n'])(
    'is not wired when the rule names something that is not an owner: %j',
    async (codeowners) => {
      const found = await report(codeowners);
      expect(found.state).not.toBe('wired');
      expect(found.nextStep).toContain('not a valid owner');
    },
  );

  it('is missing when no rule covers the workflows', async () => {
    const found = await report('/src/ @o\n');
    expect(found.state).toBe('missing');
    expect(found.nextStep).toContain('/.github/workflows/');
    expect(found.nextStep).toContain('not evidence');
  });

  it('is missing when a later rule takes the owners away again', async () => {
    expect((await report('/.github/workflows/ @o\n/.github/workflows/ \n')).state).toBe('missing');
  });

  it('is missing when there is no CODEOWNERS file', async () => {
    expect((await report(null)).state).toBe('missing');
  });

  it('is unknown for a pattern usabl cannot evaluate', async () => {
    expect((await report('/.github/** @o\n')).state).toBe('unknown');
  });

  it('reads CODEOWNERS with the policy check line parser: an inline comment, and a refused #', async () => {
    expect((await report('/.github/workflows/ @o #the owners\n')).state).toBe('wired');
    const refused = await report('/.github/workflows/ @o\n/.github/workflows/ci#1.yml @p\n');
    expect(refused.state).toBe('unknown');
    expect(refused.nextStep).toContain('#');
  });

  it('is unknown when the last rule that could match a workflow file is a form GitHub does not document for it', async () => {
    // `workflows` with no slash may or may not own the files in a folder of that name.
    const found = await report('/.github/workflows/ @o\nworkflows @p\n', { '.github/workflows/deploy.yml': 'name: deploy\n' });
    expect(found.state).toBe('unknown');
    expect(found.nextStep).toContain('workflows');
  });
});

describe('collectPolicyScope (guardedPaths vs CODEOWNERS)', () => {
  const configWith = (guardedPaths: string[]): string =>
    JSON.stringify({ ...(JSON.parse(VALID_CONFIG) as object), guardedPaths });

  it('reports drift when CODEOWNERS gates a path guardedPaths does not', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': configWith(['src/gate/index.ts']),
          '.github/CODEOWNERS': '/src/gate/ @o\n/.github/workflows/ @o\n',
        }),
        gh: GH_VERIFIED,
        configPath: 'usabl.config.json',
      }),
    );
    const report = byId(reports, 'policy-scope');
    expect(report.state).toBe('drifted');
    // .github/workflows is not guarded at all; src/gate/ (dir) is not covered by the file entry.
    expect(report.nextStep).toContain('.github/workflows');
    expect(report.nextStep).toContain('src/gate');
  });

  it('reports wired when guardedPaths covers every literal CODEOWNERS path', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': configWith(['src/gate/', '.github/workflows/']),
          '.github/CODEOWNERS':
            '/src/gate/ @o\n/.github/workflows/ @o\n/usabl.config.json @o\n/.usabl-evidence.json @o\n/.usabl-waivers.json @o\n/usabl.docs.json @o\n/usabl.routes.json @o\n',
          // A guarded entry names files that exist; one that names nothing guards nothing.
          'src/gate/index.ts': 'gate',
          '.github/workflows/usabl-gate.yml': 'name: gate\n',
        }),
        gh: GH_VERIFIED,
        configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'policy-scope')).toBe('wired');
  });

  it('flags a glob CODEOWNERS pattern as unreconcilable rather than assuming coverage', async () => {
    // "* @o" owns every file; guardedPaths cannot express that, so usabl must not read it as wired.
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': configWith(['src/gate/']),
          '.github/CODEOWNERS': '* @o\n',
        }),
        gh: GH_VERIFIED,
        configPath: 'usabl.config.json',
      }),
    );
    const report = byId(reports, 'policy-scope');
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain('cannot reconcile');
  });

  it('flags a slash-free CODEOWNERS literal, which matches at any depth', async () => {
    // "README.md" (no separator) owns that name at every level, not just the root, so a guarded
    // root "README.md" does not cover it. usabl flags it rather than reading it as wired.
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': configWith(['README.md']),
          '.github/CODEOWNERS': 'README.md @o\n',
        }),
        gh: GH_VERIFIED,
        configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'policy-scope')).toBe('drifted');
  });

  describe('the code owner limits of usabl enforce policy', () => {
    // Owners for every always-guarded ledger, so only the line under test decides the state.
    const LEDGERS =
      '/usabl.config.json @o\n/.usabl-evidence.json @o\n/.usabl-waivers.json @o\n/usabl.docs.json @o\n/usabl.routes.json @o\n';
    const scope = async (codeowners: string, files: Record<string, string> = {}): Promise<SurfaceReport> =>
      byId(
        await collectDoctorReport(
          doctorDeps({
            fs: readOnlyFs({
              'usabl.config.json': configWith(['src/gate/']),
              'src/gate/index.ts': 'gate',
              '.github/CODEOWNERS': codeowners,
              ...files,
            }),
            gh: GH_VERIFIED,
            configPath: 'usabl.config.json',
          }),
        ),
        'policy-scope',
      );

    it('reads wired when a later user line replaces a team line for every guarded path', async () => {
      const report = await scope(`/src/gate/ @org/gate\n${LEDGERS}/src/gate/ @o\n`);
      expect(report).toMatchObject({ state: 'wired', nextStep: '' });
    });

    it('reports a guarded path whose last matching rule names a team, in the policy check words', async () => {
      const codeowners = `${LEDGERS}/src/gate/ @o\n/src/gate/index.ts @org/gate\n`;
      const report = await scope(codeowners);
      expect(report.state).toBe('drifted');
      const check = readCodeownersLimits(codeowners, ['src/gate/index.ts']);
      expect(check.ok && check.reasons).toEqual([
        'the last CODEOWNERS rule that matches src/gate/index.ts names a team or an email, and usabl enforce policy accepts approval only from a user login',
      ]);
      expect(report.nextStep).toContain(check.ok ? check.reasons[0] : '');
    });

    it('reports a guarded path whose last matching rule names an email', async () => {
      const report = await scope(`${LEDGERS}/src/gate/ gate@example.com\n`);
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('names a team or an email');
    });

    it('reports a guarded path no rule covers, including a new file in a guarded folder', async () => {
      const report = await scope(`${LEDGERS}/src/gate/index.ts @o\n`);
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('no CODEOWNERS rule covers src/gate/');
    });

    it('reports a guarded path whose last matching rule names no owner', async () => {
      const report = await scope(`${LEDGERS}/src/gate/ @o\n/src/gate/index.ts\n`);
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('the last CODEOWNERS rule that matches src/gate/index.ts names no owner');
    });

    const policyScopeFor = async (guardedPaths: string[], codeowners: string, files: Record<string, string>) =>
      byId(
        await collectDoctorReport(
          doctorDeps({
            fs: readOnlyFs({ 'usabl.config.json': configWith(guardedPaths), '.github/CODEOWNERS': codeowners, ...files }),
            gh: GH_VERIFIED,
            configPath: 'usabl.config.json',
          }),
        ),
        'policy-scope',
      );

    it('reads a guarded entry in the canonical form the guard uses, so ./src/gate/ is not drift', async () => {
      const report = await policyScopeFor(['./src/gate/'], `/src/gate/ @o\n${LEDGERS}`, { 'src/gate/index.ts': 'gate' });
      expect(report).toMatchObject({ state: 'wired', nextStep: '' });
    });

    it('reports an entry the guard reads wide, with how to write it', async () => {
      const report = await policyScopeFor(['policy/rule{1..3}.json'], `/policy/ @o\n${LEDGERS}`, { 'policy/rule1.json': '{}' });
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('usabl read the guardedPaths entry "policy/rule{1..3}.json" as the folder policy/');
      expect(report.nextStep).toContain('with commas');
    });

    it('reports a literal entry that matches no file as guarding nothing today', async () => {
      // A typo, a wrong case, or a look-alike letter names a path that does not exist.
      const report = await policyScopeFor(['src/gaet/'], `/src/ @o\n${LEDGERS}`, { 'src/gate/index.ts': 'gate' });
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('src/gaet/');
      expect(report.nextStep).toContain('guards nothing today');
    });

    it('reads the last commit for a literal entry when git is there', async () => {
      const report = byId(
        await collectDoctorReport(
          doctorDeps({
            fs: readOnlyFs({
              'usabl.config.json': configWith(['src/gate/']),
              '.github/CODEOWNERS': `/src/gate/ @o\n${LEDGERS}`,
              'src/gate/index.ts': 'gate',
            }),
            gh: GH_VERIFIED,
            configPath: 'usabl.config.json',
            // The file is on disk but in no commit.
            headFiles: async () => [],
          }),
        ),
        'policy-scope',
      );
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('guards nothing today');
    });

    it('reads CODEOWNERS with the policy check line parser, so a # inside a pattern is refused', async () => {
      const report = await policyScopeFor(['src/gate/'], `${LEDGERS}/src/gate/ @o #owner note\n/src/gate/a#1.ts @p\n`, {
        'src/gate/index.ts': 'gate',
      });
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('holds a # that does not follow a space');
    });

    it('reports a glob entry with no file yet as not checkable, never as wired', async () => {
      // CODEOWNERS covers src/gate/ but not policy/. The first file a pull request adds under
      // policy/*.json is guarded, and the policy check refuses it, so doctor must not read wired.
      const report = byId(
        await collectDoctorReport(
          doctorDeps({
            fs: readOnlyFs({
              'usabl.config.json': configWith(['src/gate/', 'policy/*.json']),
              'src/gate/index.ts': 'gate',
              '.github/CODEOWNERS': `/src/gate/ @o\n${LEDGERS}`,
            }),
            gh: GH_VERIFIED,
            configPath: 'usabl.config.json',
          }),
        ),
        'policy-scope',
      );
      expect(report.state).toBe('unknown');
      expect(report.nextStep).toContain('policy/*.json');
      expect(report.nextStep).toContain('not checkable yet');
      expect(report.nextStep).toContain('needs a CODEOWNERS rule');
    });

    it('reports a guarded path whose last match is unknown, in the policy check words', async () => {
      const report = await scope(`${LEDGERS}/src/gate/ @o\ngate @p\n`);
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('usabl cannot tell which CODEOWNERS rule matches');
      expect(report.nextStep).toContain('src/gate/index.ts');
    });

    it('reports that the policy check refuses the whole file on an owner it cannot read', async () => {
      const report = await scope(`${LEDGERS}/src/gate/ @o\n/docs/ docs-team\n`);
      expect(report.state).toBe('drifted');
      expect(report.nextStep).toContain('CODEOWNERS owner docs-team is not a @user login, an @org/team, or an email');
    });
  });

  it('reports missing when there is no CODEOWNERS to reconcile against', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({ 'usabl.config.json': VALID_CONFIG }),
        gh: GH_VERIFIED,
        configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'policy-scope')).toBe('missing');
  });
});

describe('collectDoctorReport', () => {
  it('reports every surface wired for a fully wired repo', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        // A fully wired repo also has the history workflow and the docs gate, pinned to the same
        // commit as the gate.
        fs: readOnlyFs({
          ...FULLY_WIRED_FILES,
          [USABL_HISTORY_WORKFLOW_PATH]: USABL_HISTORY_WORKFLOW.replaceAll(ENGINE_REF_PLACEHOLDER, TRUSTED_SHA),
          [USABL_DOCS_GATE_WORKFLOW_PATH]: USABL_DOCS_GATE_WORKFLOW.replaceAll(ENGINE_REF_PLACEHOLDER, TRUSTED_SHA),
        }),
        gh: GH_VERIFIED,
        configPath: 'usabl.config.json',
        env: WIRED_SESSION,
      }),
    );

    expect(reports.length).toBeGreaterThanOrEqual(10);
    for (const report of reports) {
      expect(report.state).toBe('wired');
    }
  });

  it('reports branch-rule wired when a ruleset requires the check with no classic protection', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs(FULLY_WIRED_FILES),
        gh: GH_RULESET_PROTECTED,
        configPath: 'usabl.config.json',
        env: WIRED_SESSION,
      }),
    );
    expect(stateOf(reports, 'branch-rule')).toBe('wired');
  });

  it('reports every surface missing for a bare repo and names a next step', async () => {
    // A bare repo has no usabl files. main exists on GitHub but carries no protection, so
    // gh returns the confident "Branch not protected" signal and branch-rule reads missing.
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({}),
        gh: GH_NOT_PROTECTED,
        configPath: 'usabl.config.json',
        probePlaywrightChromium: async () => 'missing',
        probeChromiumSandbox: async () => 'unavailable',
      }),
    );

    for (const report of reports) {
      expect(report.state).toBe('missing');
      expect(report.nextStep.length).toBeGreaterThan(0);
    }
  });

  it('reports a realistic mix for a partially wired repo', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': VALID_CONFIG,
          'vite.config.ts': WIRED_OVERLAY,
        }),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
      }),
    );

    expect(stateOf(reports, 'config')).toBe('wired');
    expect(stateOf(reports, 'overlay')).toBe('wired');
    expect(stateOf(reports, 'ci')).toBe('missing');
    expect(stateOf(reports, 'routes')).toBe('missing');
    expect(stateOf(reports, 'branch-rule')).toBe('unknown');
  });
});

/**
 * A screen that holds floored debt and declares no reachedWhen signal can never have that debt
 * claimed fixed: a fixed barrier and content that never mounted look the same to the run. Doctor
 * says which screens those are and what to add, so the operator does not learn it one notice at a
 * time.
 */
describe('readiness signals for screens with floored debt', () => {
  const entry = (screenId: string, rule: string, count = 1): object => ({
    screenId, layer: 'axe', rule, elementKey: null, identityBasis: 'count', count,
  });
  const floorWith = (...entries: object[]): string => JSON.stringify({ version: 2, entries });
  const configWithSurfaces = (surfaces: object[]): string =>
    JSON.stringify({ ...(JSON.parse(VALID_CONFIG) as object), surfaces });
  const surface = (id: string, reachedWhen?: unknown): object => ({
    id, url: `http://127.0.0.1:5173/${id}`, files: [`fixtures/app/src/${id}.tsx`],
    ...(reachedWhen === undefined ? {} : { reachedWhen }),
  });
  const report = async (files: Record<string, string>): Promise<SurfaceReport> =>
    byId(
      await collectDoctorReport(doctorDeps({ fs: readOnlyFs(files), gh: GH_VERIFIED, configPath: 'usabl.config.json' })),
      'readiness-signals',
    );

  it('recommends a signal for every screen that holds floored debt and declares none', async () => {
    const found = await report({
      'usabl.config.json': configWithSurfaces([surface('orders'), surface('users', '#users-table'), surface('jobs')]),
      // home comes from routes, not from a surface, so it has nowhere to declare one yet.
      '.usabl-evidence.json': floorWith(entry('orders', 'button-name', 2), entry('users', 'link-name'), entry('home', 'image-alt')),
    });
    expect(found.state).toBe('missing');
    expect(found.nextStep).toContain('home, orders');
    expect(found.nextStep).not.toContain('users');
    expect(found.nextStep).not.toContain('jobs');
    expect(found.nextStep).toContain('reachedWhen');
    expect(found.nextStep).toContain('usabl.config.json');
  });

  it('is wired when every screen with floored debt declares a signal', async () => {
    const found = await report({
      'usabl.config.json': configWithSurfaces([surface('orders', { response: '/api/orders' })]),
      '.usabl-evidence.json': floorWith(entry('orders', 'button-name')),
    });
    expect(found.state).toBe('wired');
    expect(found.nextStep).toBe('');
  });

  it('is wired when the floor holds no debt', async () => {
    const found = await report({ 'usabl.config.json': configWithSurfaces([surface('orders')]), '.usabl-evidence.json': floorWith() });
    expect(found.state).toBe('wired');
  });

  it('redacts a token-shaped screen id', async () => {
    const found = await report({
      'usabl.config.json': configWithSurfaces([surface('orders')]),
      '.usabl-evidence.json': floorWith(entry('orders?token=SECRETPOISON', 'button-name')),
    });
    expect(found.nextStep).toContain('[REDACTED]');
    expect(found.nextStep).not.toContain('SECRETPOISON');
  });

  it('says a signal is one way to confirm a fix and a matching element seen on the run is the other', async () => {
    const found = await report({
      'usabl.config.json': configWithSurfaces([surface('orders')]),
      '.usabl-evidence.json': floorWith(entry('orders', 'button-name')),
    });
    expect(found.nextStep).not.toMatch(/never (be )?claimed fixed/);
    expect(found.nextStep).toContain('readiness signal is the other way to confirm');
    expect(found.nextStep).toContain('matching element');
  });

  it('gives docs pages guidance that works for them, since a docs page cannot declare a signal', async () => {
    const docs = JSON.stringify({
      format: 'asciidoc-modular', docsBaseUrl: 'http://localhost:8080/docs', builtRoot: 'build/html', buildCommand: null,
      pages: [{ pageId: 'install-guide', url: '/install.html', assemblyFile: 'modules/install.adoc', sources: ['modules/install.adoc'] }],
      sharedGlobs: [],
    });
    const found = await report({
      'usabl.config.json': configWithSurfaces([surface('orders', '#orders')]),
      'usabl.docs.json': docs,
      'modules/install.adoc': '= Install\n',
      '.usabl-evidence.json': floorWith(entry('install-guide', 'image-alt')),
    });
    // No surfaces entry for a docs page: the planner refuses a docs page id that is also a surface id.
    expect(found.nextStep).not.toContain('surfaces entry');
    expect(found.nextStep).toContain('install-guide');
    expect(found.nextStep).toContain('usabl floor prune --unconfirmed');
  });

  it('cannot confirm anything when the floor does not parse', async () => {
    const found = await report({ 'usabl.config.json': VALID_CONFIG, '.usabl-evidence.json': '{not json' });
    expect(found.state).toBe('unknown');
  });
});

describe('authenticated session surface', () => {
  it('reports a readable storage state as wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ [SESSION_PATH]: VALID_SESSION_FILE }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      env: WIRED_SESSION,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('wired');
  });

  it('reports no session as missing and says what a run without one measures', async () => {
    // The operator-facing half of issue #152. A signed-out run against a login-gated app
    // still mints a verdict, so the next step has to name that consequence rather than
    // only naming the variable.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({}),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      env: NO_SESSION,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('missing');
    const step = byId(reports, 'session').nextStep.toLowerCase();
    expect(step).toContain('usabl_storage_state');
    expect(step).toContain('signed out');
    expect(step).toContain('blank');
  });

  it('treats an empty or whitespace-only variable as no session, never as wired', async () => {
    for (const value of ['', '   ']) {
      const reports = await collectDoctorReport(
        doctorDeps({
          fs: readOnlyFs({}),
          gh: GH_UNAVAILABLE,
          configPath: 'usabl.config.json',
          env: { USABL_STORAGE_STATE: value },
        }),
      );
      expect(stateOf(reports, 'session')).toBe('missing');
    }
  });

  it('reports a configured path with no file as drifted, never wired', async () => {
    // Set but unusable is the worst case to get wrong: the operator believes the scan is
    // authenticated. It is drift, not an absence, and never a wired session.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({}),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      env: WIRED_SESSION,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('drifted');
  });

  it('reports a configured path that is not JSON as drifted', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ [SESSION_PATH]: 'session=letmein' }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      env: WIRED_SESSION,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('drifted');
  });

  it('reports an unreadable storage state as unknown, never wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: fsFailingWith('EACCES'),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      env: WIRED_SESSION,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('unknown');
  });

  it('reports a session whose cookies have all expired as drifted, never wired', async () => {
    // Doctor and "usabl check" read the same rule about the same file, so they cannot disagree.
    // Reporting this as wired while the next run stops on it is the contradiction an operator
    // would meet mid-demo, with no idea which surface to believe.
    const nowMs = Date.UTC(2026, 8, 7, 12, 0, 0);
    const expiredFile = JSON.stringify({
      cookies: [
        { name: 'session', value: 'stale-value', domain: 'app.test', path: '/', expires: nowMs / 1000 - 60 },
      ],
      origins: [],
    });
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({ [SESSION_PATH]: expiredFile }),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env: WIRED_SESSION,
        now: () => nowMs,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('drifted');
    const step = byId(reports, 'session').nextStep;
    expect(step).toContain('expired');
    expect(step).toContain('Mint a new session');
    expect(step).not.toContain(SESSION_PATH);
    expect(step).not.toContain('stale-value');
  });

  it('reports a session with one cookie still in date as wired', async () => {
    const nowMs = Date.UTC(2026, 8, 7, 12, 0, 0);
    const liveFile = JSON.stringify({
      cookies: [
        { name: 'old', value: 'v', domain: 'app.test', path: '/', expires: nowMs / 1000 - 60 },
        { name: 'session', value: 'v', domain: 'app.test', path: '/', expires: nowMs / 1000 + 3_600 },
      ],
      origins: [],
    });
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({ [SESSION_PATH]: liveFile }),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env: WIRED_SESSION,
        now: () => nowMs,
      }),
    );
    expect(stateOf(reports, 'session')).toBe('wired');
  });

  it('never prints the storage state path or its contents', async () => {
    // The path can name a private location and the file holds live session tokens. Doctor
    // says whether a session is set, never what it is. This holds in every state, including
    // the two that know the path is unusable.
    const secretPath = '/home/operator/.usabl/very-secret-session.json';
    const environments = [
      { USABL_STORAGE_STATE: secretPath },
      { USABL_STORAGE_STATE: secretPath },
    ];
    const filesystems = [readOnlyFs({}), readOnlyFs({ [secretPath]: '{"cookies":' })];
    for (const [index, env] of environments.entries()) {
      const reports = await collectDoctorReport(
      doctorDeps({
        fs: filesystems[index] as InstallFs,
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env,
        }),
    );
      const text = formatDoctorReport(reports);
      expect(byId(reports, 'session').nextStep).not.toContain(secretPath);
      expect(text).not.toContain(secretPath);
      expect(text).not.toContain('cookies');
    }
  });
});

describe('doctor honesty locks', () => {
  it('never reads a commented-out or quoted overlay mention as wired', async () => {
    const commented = `import { defineConfig } from 'vite'
import { usablVitePluginFromConfig } from 'usabl/vite'
export default defineConfig({
  plugins: [
    // usablVitePluginFromConfig({ cwd: import.meta.dirname }),
  ],
})
`;
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ 'vite.config.ts': commented }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    const overlay = stateOf(reports, 'overlay');
    expect(overlay).not.toBe('wired');
    // Config present but overlay not wired is a drift, not an absence.
    expect(overlay).toBe('drifted');
  });

  it('reports both canonical skill files as wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({
        [CLAUDE_SKILL_PATH]: CLAUDE_SKILL_CONTENTS,
        [CLAUDE_FIX_SKILL_PATH]: CLAUDE_FIX_SKILL_CONTENTS,
      }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'claude-skill:usabl-check')).toBe('wired');
    expect(stateOf(reports, 'claude-skill:usabl-fix')).toBe('wired');
  });

  it('reports a missing usabl-fix skill even when usabl-check is wired', async () => {
    // The gap this closes: doctor used to report only usabl-check, so a repo whose usabl-fix
    // skill was absent passed with no signal. usabl-fix is the one that edits source, so its
    // silent absence is the one that matters.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ [CLAUDE_SKILL_PATH]: CLAUDE_SKILL_CONTENTS }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'claude-skill:usabl-check')).toBe('wired');
    expect(stateOf(reports, 'claude-skill:usabl-fix')).toBe('missing');
    expect(byId(reports, 'claude-skill:usabl-fix').nextStep).toContain('--claude-skill');
  });

  it('reports a missing usabl-check skill file as missing and names the install step', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({}),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'claude-skill:usabl-check')).toBe('missing');
    expect(byId(reports, 'claude-skill:usabl-check').nextStep).toContain('--claude-skill');
  });

  it('reports a differing usabl-fix skill file as drifted, never wired', async () => {
    // The path is usabl-owned, but a file that differs from the canonical skill (an operator
    // edit or an older engine version) cannot be confirmed as the current skill. It is drift,
    // not a confident absence and never a false wired.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({
        [CLAUDE_SKILL_PATH]: CLAUDE_SKILL_CONTENTS,
        [CLAUDE_FIX_SKILL_PATH]: '---\nname: usabl-fix\n---\n\nOld version.\n',
      }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'claude-skill:usabl-fix')).toBe('drifted');
  });

  it('reports the canonical Cursor files as wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': VALID_CONFIG,
          [CURSOR_HOOKS_JSON_PATH]: buildCursorHooksJson(null),
          [CURSOR_STOP_SCRIPT_PATH]: CURSOR_STOP_SCRIPT,
          [CURSOR_COMMAND_PATH]: CURSOR_COMMAND_CONTENTS,
          [CURSOR_RULE_PATH]: buildCursorRuleContents(['fixtures/app/src/**']),
        }),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env: NO_SESSION,
      }),
    );
    expect(stateOf(reports, 'cursor')).toBe('wired');
  });

  it('reports missing Cursor wiring and names the install step', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({}),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env: NO_SESSION,
      }),
    );
    expect(stateOf(reports, 'cursor')).toBe('missing');
    expect(byId(reports, 'cursor').nextStep).toContain('--cursor');
  });

  it('reports a differing Cursor rule file as drifted, never wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({
          'usabl.config.json': VALID_CONFIG,
          [CURSOR_HOOKS_JSON_PATH]: buildCursorHooksJson(null),
          [CURSOR_STOP_SCRIPT_PATH]: CURSOR_STOP_SCRIPT,
          [CURSOR_COMMAND_PATH]: CURSOR_COMMAND_CONTENTS,
          [CURSOR_RULE_PATH]: '---\nglobs: custom/**\n---\n',
        }),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env: NO_SESSION,
      }),
    );
    expect(stateOf(reports, 'cursor')).toBe('drifted');
  });

  it('reports a foreign Stop hook as unknown, never wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.claude/settings.json': FOREIGN_CLAUDE }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'stop-hook')).toBe('unknown');
  });

  it('reports a retired-path usabl Stop hook as drifted with a normalize step', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.claude/settings.json': RETIRED_CLAUDE }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'stop-hook')).toBe('drifted');
    // The retired path is one normalize case among several. The step must not overclaim it
    // as the specific problem, since a bare command drifts here too.
    expect(byId(reports, 'stop-hook').nextStep.toLowerCase()).toContain('normalize');
  });

  it('reports settings.json that exists without a usabl Stop hook as missing, not a false retired-path drift', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.claude/settings.json': CLAUDE_WITHOUT_HOOK }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    // Load-bearing: the file exists but has no usabl Stop hook, so the surface is missing, not
    // drifted. The old code collapsed this into a single "retired dist path" drift.
    expect(stateOf(reports, 'stop-hook')).toBe('missing');
    expect(byId(reports, 'stop-hook').nextStep.toLowerCase()).not.toContain('retired');
  });

  it('reports a bare usabl stop-hook command as drifted with a normalize step, never a retired-path claim', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.claude/settings.json': BARE_CLAUDE }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'stop-hook')).toBe('drifted');
    const step = byId(reports, 'stop-hook').nextStep.toLowerCase();
    expect(step).toContain('normalize');
    expect(step).not.toContain('retired');
  });

  it('reports branch-rule as unknown when gh is unavailable, never missing or wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs(FULLY_WIRED_FILES),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
      }),
    );
    const branchRule = stateOf(reports, 'branch-rule');
    expect(branchRule).toBe('unknown');
    expect(branchRule).not.toBe('missing');
    expect(branchRule).not.toBe('wired');
  });

  it('reports a malformed config as drifted without crashing', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ 'usabl.config.json': '{ this is not valid json' }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'config')).toBe('drifted');
  });

  // usabl check refuses a config with an empty uiFileGlobs list, so doctor must not call it wired.
  it('reports a config with an empty uiFileGlobs list as drifted, with the sentence check prints', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs({ 'usabl.config.json': JSON.stringify(testConfig({ uiFileGlobs: [] })) }),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
      }),
    );
    const report = reports.find((entry) => entry.id === 'config');
    expect(report?.state).toBe('drifted');
    expect(report?.nextStep).toBe(emptyUiFileGlobsRefusal('usabl.config.json'));
  });

  it('reports a malformed routes manifest as drifted', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ 'usabl.routes.json': '{ broken' }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'routes')).toBe('drifted');
  });

  it('reports a malformed evidence floor as drifted', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.usabl-evidence.json': '{ "version": 2 }' }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'evidence-floor')).toBe('drifted');
  });

  it('reports a malformed waiver ledger as drifted', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.usabl-waivers.json': '{ "version": 1, "waivers": "nope" }' }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'waivers')).toBe('drifted');
  });

  it('reports an evidence floor and a waiver ledger whose screen ids the id grammar refuses as drifted', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({
        '.usabl-evidence.json': JSON.stringify({
          version: 2,
          entries: [{ screenId: 'a\u200bb', layer: 'axe', rule: 'r', elementKey: null, identityBasis: 'count', count: 1 }],
        }),
        '.usabl-waivers.json': JSON.stringify({
          version: 1,
          waivers: [{
            rule: 'r', surface: 'a\u200bb', scope: '*', reason: 'x', owner: 'o', approvedBy: 'p',
            created: '2026-01-01T00:00:00.000Z', expires: '2027-01-01T00:00:00.000Z',
          }],
        }),
      }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'evidence-floor')).toBe('drifted');
    expect(stateOf(reports, 'waivers')).toBe('drifted');
  });

  it('reports a differing ci workflow as drifted, never wired', async () => {
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.github/workflows/usabl-gate.yml': 'name: something-else\n' }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'ci')).toBe('drifted');
  });

  it('reports a ci workflow pinned to a real commit SHA as wired', async () => {
    // The one wired shape: structurally identical to the draft, with both engine-ref lines
    // carrying the same real 40-character commit SHA. This is the mutation-check anchor for
    // the classifyGateWorkflow SHA guard.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.github/workflows/usabl-gate.yml': PINNED_WORKFLOW }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'ci')).toBe('wired');
  });

  it('reports the unpinned draft workflow as drifted, never wired, and names the pin step', async () => {
    // The draft ships the sentinel at both engine-ref lines. It is structurally correct but
    // not yet enforceable, so it is drifted for doctor. The old code read this as wired.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.github/workflows/usabl-gate.yml': USABL_GATE_WORKFLOW }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'ci')).toBe('drifted');
    const step = byId(reports, 'ci').nextStep;
    expect(step).toContain('40-character');
    expect(step).toContain(ENGINE_REF_PLACEHOLDER);
    // The next step must not imply "usabl install --ci" reprints the pin instructions. On an
    // existing unpinned draft that command hits its already-wired path and prints "No change".
    // So the step names the file edit, not a command that would not do what it implies.
    expect(step).not.toContain('install --ci');
    expect(step).toContain('.github/workflows/usabl-gate.yml');
  });

  it('reports a pinned workflow with a structural edit outside the engine ref as drifted', async () => {
    // A subtler drift than a wholesale rewrite: the workflow is pinned to a real SHA but a
    // non-ref line was hand-tuned. Only the engine-ref lines are variable, so this is drift.
    const tampered = PINNED_WORKFLOW.replace('runs-on: ubuntu-latest', 'runs-on: self-hosted');
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({ '.github/workflows/usabl-gate.yml': tampered }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'ci')).toBe('drifted');
  });

  it('maps an unexpected fs read error to unknown, never wired and never a crash', async () => {
    // An EACCES on read is a genuine cannot-confirm signal. Recognition never fails toward
    // success, so the surface is unknown, and the whole report still renders.
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: fsFailingWith('EACCES'),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(stateOf(reports, 'config')).toBe('unknown');
    expect(byId(reports, 'config').nextStep.toLowerCase()).toContain('permission');
  });

  it('propagates a programmer error from the playwright probe instead of masking it as unknown', async () => {
    await expect(
      collectDoctorReport(
        doctorDeps({
          fs: readOnlyFs({}),
          gh: GH_UNAVAILABLE,
          configPath: 'usabl.config.json',
          probePlaywrightChromium: async () => {
            throw new TypeError('programmer error in probe');
          },
        }),
      ),
    ).rejects.toThrow('programmer error in probe');
  });

  it('propagates a non-fs programmer error instead of masking it as unknown', async () => {
    // Load-bearing: a TypeError is a real bug, not a file-system failure. Swallowing it as
    // unknown would fail toward success and hide the defect. It must reach the cli catch-all.
    await expect(
      collectDoctorReport(
        doctorDeps({
          fs: fsThrowingProgrammerError(),
          gh: GH_UNAVAILABLE,
          configPath: 'usabl.config.json',
        }),
      ),
    ).rejects.toThrow('programmer error');
  });
});

describe('the chromium sandbox report', () => {
  const sandboxReport = async (probe: 'available' | 'unavailable' | 'unknown'): Promise<SurfaceReport> =>
    byId(
      await collectDoctorReport(
        doctorDeps({
          fs: readOnlyFs({}),
          gh: GH_UNAVAILABLE,
          configPath: 'usabl.config.json',
          probeChromiumSandbox: async () => probe,
        }),
      ),
      'chromium-sandbox',
    );

  it('is wired when Chromium starts with its sandbox', async () => {
    const report = await sandboxReport('available');
    expect(report.state).toBe('wired');
    expect(report.nextStep).toBe('');
  });

  it('is missing, with the fix and what usabl does meanwhile, when Chromium cannot start its sandbox', async () => {
    const report = await sandboxReport('unavailable');
    expect(report.state).toBe('missing');
    expect(report.nextStep).toContain('apparmor-userns-restrictions');
    expect(report.nextStep).toContain('container');
    expect(report.nextStep).toContain('without');
    expect(report.nextStep).toContain('"require"');
  });

  it('is unknown, never wired, when the probe cannot tell', async () => {
    const report = await sandboxReport('unknown');
    expect(report.state).toBe('unknown');
    expect(report.nextStep.length).toBeGreaterThan(0);
  });
});

describe('runDoctor', () => {
  it('exits 0 for a bare repo even though every surface is unwired', async () => {
    const outcome = await runDoctor(
      doctorDeps({
      fs: readOnlyFs({}),
      gh: GH_NOT_PROTECTED,
      configPath: 'usabl.config.json',
      }),
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout.length).toBeGreaterThan(0);
  });

  it('exits 0 for a partially wired repo', async () => {
    const outcome = await runDoctor(
      doctorDeps({
      fs: readOnlyFs({ 'usabl.config.json': VALID_CONFIG }),
      gh: GH_UNAVAILABLE,
      configPath: 'usabl.config.json',
      }),
    );
    expect(outcome.exitCode).toBe(0);
  });

  it('renders each surface label and states doctor mints no verdict', async () => {
    const outcome = await runDoctor(
      doctorDeps({
      fs: readOnlyFs(FULLY_WIRED_FILES),
      gh: GH_VERIFIED,
      configPath: 'usabl.config.json',
      }),
    );
    expect(outcome.stdout.toLowerCase()).toContain('doctor');
    expect(outcome.stdout.toLowerCase()).toContain('no verdict');
    expect(outcome.stdout).toContain('[wired]');
  });
});

describe('formatDoctorReport neutralization', () => {
  it('neutralizes a file-derived config path carrying a control sequence', () => {
    const reports: SurfaceReport[] = [
      {
        id: 'config',
        label: 'usabl config',
        state: 'missing',
        nextStep: 'Run "usabl init" to create usabl\x1b[2Kspoof.config.json.',
      },
    ];
    const text = formatDoctorReport(reports);
    expect(text).not.toContain('\x1b');
    expect(text).toContain('spoof');
  });

  it('neutralizes a control-carrying config path end to end through collect and format', async () => {
    const evilPath = 'usabl\x1b[2Kspoof.config.json';
    const reports = await collectDoctorReport(
      doctorDeps({
      fs: readOnlyFs({}),
      gh: GH_UNAVAILABLE,
      configPath: evilPath,
      }),
    );
    const text = formatDoctorReport(reports);
    expect(text).not.toContain('\x1b');
    expect(text).toContain('spoof');
  });

  it('neutralizes a label carrying a control sequence, not just the next step', () => {
    // Labels can embed a file-derived value (a surface path), so the format loop must
    // neutralize the label too. Without it, a crafted path in a label reaches the terminal.
    const reports: SurfaceReport[] = [
      { id: 'ci', label: 'ci gate\x1b[2Kworkflow', state: 'wired', nextStep: '' },
    ];
    const text = formatDoctorReport(reports);
    expect(text).not.toContain('\x1b');
    expect(text).toContain('workflow');
  });
});

describe('the session file usabl session saved', () => {
  const SAVED = '.usabl/session/storage-state.json';
  const LIVE = JSON.stringify({
    cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: -1 }],
    origins: [],
  });
  const nowMs = Date.UTC(2026, 9, 29);
  const EXPIRED = JSON.stringify({
    cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: nowMs / 1000 - 60 }],
    origins: [],
  });

  async function sessionReport(options: {
    files: Record<string, string>;
    env?: Record<string, string | undefined>;
    ignore?: 'ignored' | 'tracked' | 'not-ignored' | 'outside' | 'unknown';
    mode?: number;
  }): Promise<SurfaceReport> {
    const reports = await collectDoctorReport(
      doctorDeps({
        fs: readOnlyFs(options.files),
        gh: GH_UNAVAILABLE,
        configPath: 'usabl.config.json',
        env: options.env ?? NO_SESSION,
        now: () => nowMs,
        sessionFile: {
          ignoreState: async () => options.ignore ?? 'ignored',
          mode: async () => options.mode ?? 0o600,
        },
      }),
    );
    return byId(reports, 'session');
  }

  it('reports a saved, ignored, private, live session as wired', async () => {
    const report = await sessionReport({ files: { [SAVED]: LIVE } });
    expect(report.state).toBe('wired');
    expect(report.nextStep).toContain(SAVED);
  });

  it('says to run usabl session when there is no session at all', async () => {
    const report = await sessionReport({ files: {} });
    expect(report.state).toBe('missing');
    expect(report.nextStep).toContain('usabl session');
  });

  it('flags a session file git would commit, and names the .gitignore line', async () => {
    const report = await sessionReport({ files: { [SAVED]: LIVE }, ignore: 'not-ignored' });
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain('.usabl/');
    expect(report.nextStep).toContain('.gitignore');
  });

  it('flags a session file git already tracks, and names the command that untracks it', async () => {
    const report = await sessionReport({ files: { [SAVED]: LIVE }, ignore: 'tracked' });
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain(`git rm --cached ${SAVED}`);
  });

  it('flags a session file with mode 0644, and names the chmod that fixes it', async () => {
    const report = await sessionReport({ files: { [SAVED]: LIVE }, mode: 0o100644 });
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain(`chmod 600 ${SAVED}`);
  });

  it('names every problem at once, so one doctor run lists every fix', async () => {
    const report = await sessionReport({ files: { [SAVED]: LIVE }, ignore: 'not-ignored', mode: 0o644 });
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain('.gitignore');
    expect(report.nextStep).toContain('chmod 600');
  });

  it('flags an expired saved session, and says to sign in again', async () => {
    const report = await sessionReport({ files: { [SAVED]: EXPIRED } });
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain('usabl session');
  });

  it('checks the mode of a file USABL_STORAGE_STATE names without printing its path', async () => {
    const path = '/home/operator/private/state.json';
    const report = await sessionReport({
      files: { [path]: LIVE },
      env: { USABL_STORAGE_STATE: path },
      ignore: 'outside',
      mode: 0o644,
    });
    expect(report.state).toBe('drifted');
    expect(report.nextStep).toContain('chmod 600 "$USABL_STORAGE_STATE"');
    expect(report.nextStep).not.toContain(path);
  });

  it('never prints what is in the session file, in any state', async () => {
    for (const files of [{ [SAVED]: LIVE }, { [SAVED]: EXPIRED }, { [SAVED]: 'sid=SECRETPOISON' }]) {
      for (const ignore of ['ignored', 'not-ignored', 'tracked', 'unknown'] as const) {
        const report = await sessionReport({ files, ignore, mode: 0o644 });
        expect(report.nextStep).not.toContain('SECRETPOISON');
      }
    }
  });
});

describe('doctor overlay on a webpack app', () => {
  const seed = {
    'package.json': JSON.stringify({ scripts: { 'start:dev': 'webpack serve --config webpack.dev.js', test: 'vitest run' } }),
    'webpack.common.js': 'module.exports = () => ({});\n',
    'webpack.dev.js': "module.exports = { mode: 'development' };\n",
  };
  const overlayOf = async (files: Record<string, string>): Promise<SurfaceReport | undefined> =>
    (
      await collectDoctorReport(doctorDeps({ fs: readOnlyFs(files), gh: GH_UNAVAILABLE, configPath: 'usabl.config.json' }))
    ).find((report) => report.id === 'overlay');

  it('reports a wired webpack dev config as wired', async () => {
    const wired =
      "const { UsablWebpackPlugin } = require('usabl/webpack');\nmodule.exports = { mode: 'development', plugins: [new UsablWebpackPlugin({ cwd: __dirname })] };\n";
    expect((await overlayOf({ ...seed, 'webpack.dev.js': wired }))?.state).toBe('wired');
  });

  it('reports an unwired webpack dev config as drifted and names it', async () => {
    const report = await overlayOf(seed);
    expect(report?.state).toBe('drifted');
    expect(report?.nextStep).toContain('webpack.dev.js');
    expect(report?.nextStep).not.toContain('vite.config');
  });

  it('reports an app with both Vite and webpack as unknown, never wired', async () => {
    const report = await overlayOf({ ...seed, 'vite.config.ts': "export default {}\n" });
    expect(report?.state).toBe('unknown');
    expect(report?.nextStep).toContain('vite.config.ts');
    expect(report?.nextStep).toContain('webpack.dev.js');
  });
});
