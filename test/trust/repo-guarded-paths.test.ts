/**
 * This repository guards the files that hold its verdict rules. The verdict precedence and the
 * exit codes live in src/coverage/completeness.ts, and the CI approval decision lives in
 * src/surfaces/policy-enforce.ts. Both are outside the guarded folders, so they are listed in this
 * repository's own config and CODEOWNERS. They are not in the built-in list, which every team's
 * repository gets.
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { compileCodeownersPattern } from '../../src/primitives/match-codeowners.js';
import { buildGuardedSet, checkGuard } from '../../src/trust/guard.js';

const VERDICT_RULE_FILES = ['src/coverage/completeness.ts', 'src/surfaces/policy-enforce.ts'];

// The gate for a CI other than GitHub Actions turns usabl's results into the exit code that passes
// or blocks a change for every team that runs it, so CODEOWNERS names an owner for it, and this
// repository's config guards it like the verdict rule files.
const OWNED_GATE_FILES = ['ci/usabl-gate.sh'];

async function repoFile(path: string): Promise<string> {
  return readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
}

// Whether a CODEOWNERS rule other than the default one names an owner for the path.
function hasExplicitOwner(codeowners: string, path: string): boolean {
  return codeowners.split('\n').some((line) => {
    const [pattern = '', owner] = line.replace(/#.*$/, '').trim().split(/\s+/);
    const compiled = compileCodeownersPattern(pattern);
    return pattern !== '*' && owner !== undefined && compiled.ok && compiled.state(path) === 'match';
  });
}

describe("this repository's verdict rule files", () => {
  for (const path of VERDICT_RULE_FILES) {
    it(`reports a change to ${path} as a guarded change`, async () => {
      const configBytes = await repoFile('usabl.config.json');
      const deps = makeFakeDeps({
        files: { 'usabl.config.json': configBytes, [path]: 'changed rules\n' },
        headContents: { 'usabl.config.json': configBytes, [path]: 'committed rules\n' },
      });
      await expect(checkGuard(deps)).resolves.toEqual([path]);
    });

    it(`gives ${path} an explicit owner rule in CODEOWNERS`, async () => {
      expect(hasExplicitOwner(await repoFile('.github/CODEOWNERS'), path)).toBe(true);
    });
  }

  it('adds nothing to the built-in list every repository gets', () => {
    const builtIn = buildGuardedSet({ guardedPaths: [] });
    for (const path of VERDICT_RULE_FILES) {
      expect(builtIn).not.toContain(path);
    }
  });
});

describe('the gate script for other CI systems', () => {
  for (const path of OWNED_GATE_FILES) {
    it(`reports a change to ${path} as a guarded change`, async () => {
      const configBytes = await repoFile('usabl.config.json');
      const deps = makeFakeDeps({
        files: { 'usabl.config.json': configBytes, [path]: '#!/bin/sh\nexit 0\n' },
        headContents: { 'usabl.config.json': configBytes, [path]: '#!/bin/sh\nexit 4\n' },
      });
      await expect(checkGuard(deps)).resolves.toEqual([path]);
    });

    it(`gives ${path} an explicit owner rule in CODEOWNERS`, async () => {
      expect(hasExplicitOwner(await repoFile('.github/CODEOWNERS'), path)).toBe(true);
    });
  }

  it('adds nothing to the built-in list every repository gets', () => {
    const builtIn = buildGuardedSet({ guardedPaths: [] });
    for (const path of OWNED_GATE_FILES) {
      expect(builtIn).not.toContain(path);
    }
  });
});
