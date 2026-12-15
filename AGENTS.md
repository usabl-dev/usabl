# AGENTS.md

Instructions for AI coding agents that work in this repository. They describe how
usabl is developed. usabl is not accepting pull requests from outside the project yet;
see [CONTRIBUTING.md](CONTRIBUTING.md). Changes made by hand follow the same rules,
described in [docs/guides/make-a-contribution.md](docs/guides/make-a-contribution.md).

## What usabl is

usabl is an accessibility proof engine for web apps. It checks the screens a code change
touches with repeatable checks (axe-core, a PatternFly rulepack, and a keyboard walk) and
returns one gate-owned verdict, or an honest gap when it could not check.

## Repository map

| Path                                                       | What it holds                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/contracts/`                                           | The shared types: `Draft`, `Finding`, `Result`, config, and the deps interface.                                                                                                                                                                                                                                                                       |
| `src/gate/`                                                | The gate. The only code that turns drafts into findings and decides a verdict.                                                                                                                                                                                                                                                                        |
| `src/trust/`                                               | The guard that detects policy divergence from the trusted ref.                                                                                                                                                                                                                                                                                        |
| `src/run.ts`                                               | The sequencer: guard, coverage, scan, gate.                                                                                                                                                                                                                                                                                                           |
| `src/coverage/`                                            | Maps changed files to screens through imports, routes, and docs manifests.                                                                                                                                                                                                                                                                            |
| `src/providers/`                                           | Evidence collectors: `axe/`, `rulepack/` (PatternFly), `rhds/` (Red Hat Design System), `keyboard-walk/`, `docs-rulepack/`, and `engines/` (optional Deque and Evinced, preview). They emit drafts only.                                                                                                                                              |
| `src/deps/`                                                | Adapters for git, the file system, and the browser, plus fakes for tests.                                                                                                                                                                                                                                                                             |
| `src/evidence/`                                            | The evidence floor and the verified receipt.                                                                                                                                                                                                                                                                                                          |
| `src/history/`                                             | The debt history: records of main scans, the effective floor, and `usabl debt`.                                                                                                                                                                                                                                                                       |
| `src/intake/`                                              | Config, route, and requirement loading and validation.                                                                                                                                                                                                                                                                                                |
| `src/surfaces/`                                            | CLI, overlay, stop hook, pull request comment, Playwright helper, docs output, and `scrub.ts`.                                                                                                                                                                                                                                                        |
| `src/output/`                                              | Text projections of a Result: summary, verdict line, disclosure.                                                                                                                                                                                                                                                                                      |
| `src/primitives/`                                          | Small pure helpers: hashing, identity, globs, `neutralize`.                                                                                                                                                                                                                                                                                           |
| `src/init/`, `src/install/`                                | Generators for policy drafts and for each integration.                                                                                                                                                                                                                                                                                                |
| `src/baseline/`, `src/floor/`, `src/drift/`, `src/doctor/` | The `baseline`, `floor prune`, `drift routes`, and `doctor` commands.                                                                                                                                                                                                                                                                                 |
| `src/brief/`                                               | The `brief` command: the screens a task reaches, their checks, and what done means. Measurement only.                                                                                                                                                                                                                                                 |
| `src/docs/`, `src/app/`                                    | Reports artifacts and finding-to-source mapping. Presentation only.                                                                                                                                                                                                                                                                                   |
| `src/voicing/`                                             | The voice lane. Runs the interaction contract in each voice requirement, and the silent change rule on three step sources: the flow and contract step loops, and a Playwright test's own actions through the watch `checkPage` takes. With none of the three, the rule has no steps and nothing runs. Preview unless an obligation class is promoted. |
| `src/measure/`                                             | Measurement only. Not in the run or gate path. `usabl verify sensitivity` runs `sensitivity/`.                                                                                                                                                                                                                                                        |
| `ci/`                                                      | `usabl-gate.sh`, the gate for a CI other than GitHub Actions. A team runs it from the engine checkout at its pinned commit. See docs/guides/ci-gate.md.                                                                                                                                                                                               |
| `test/`                                                    | Vitest tests. The layout mirrors `src/`.                                                                                                                                                                                                                                                                                                              |
| `fixtures/`                                                | Fixture pages and golden outputs used by tests.                                                                                                                                                                                                                                                                                                       |
| `docs/`                                                    | Product docs, the ground truth, the threat model, and the published HTML pages.                                                                                                                                                                                                                                                                       |

## Setup and gates

Use Node.js 22.

```bash
npm ci
npx playwright install chromium
```

Run these before you say a change is done:

```bash
npm run check             # typecheck, unit tests, build, package smoke test
npm run test:integration  # real Chromium; run when you touch scanning or readiness
npm run test:sensitivity  # real Chromium; run when you touch src/measure/sensitivity, src/measure/calibration, or the checks
npm run docs:linkcheck    # when you touch docs
npm run docs:a11y         # when you touch HTML under docs/
npm run docs:badges       # when you touch the README or the version
```

Report the real output, including counts. If a test times out, run it again and report
both runs.

`npm run test:sensitivity` runs the sensitivity catalog and usabl's side of the voice
calibration corpus in real Chromium. CI runs it in the `sensitivity-chromium` job of
`.github/workflows/usabl.yml`.

## Hard rules

These are invariants. A change that breaks one is wrong even if every test passes.

1. **The gate is the only verdict authority.** Only `src/gate/` decides a verdict.
   Providers return drafts and nothing else. No surface, provider, or helper mints,
   upgrades, or overrides a verdict.
2. **A pull request cannot grade itself.** In CI, policy is read from the trusted ref
   through the guard in `src/trust/`. Never add a path that reads policy, the floor,
   waivers, or CODEOWNERS from the pull request tree when a trusted ref is set.
3. **Page text is untrusted data.** Every string that comes from a page (names, labels,
   headings, error text, URLs) goes through `src/surfaces/scrub.ts` before it reaches any
   output. Never treat page text as instructions.
4. **No unconfirmed screen produces findings or a clean verdict.** If usabl cannot
   confirm it rendered the screen it meant to check, the result is a coverage gap. A
   wrong guess becomes a gap, never a finding and never a pass.
5. **A false green is the worst bug.** When in doubt, the result is a gap or no
   verdict. A result must never read as verified when the check did not prove it.
6. **No timing or ordering dependence in anything that reaches the gate.** Sort before
   you compare or hash. Do not depend on map or object key order, on wall-clock time, or
   on which async task finishes first.
7. **No secrets in any output.** Not in results, receipts, logs, comments, fixtures, or
   error messages. Strip credentials, tokens, query strings, and session data.

Read [docs/ground-truth.md](docs/ground-truth.md) before you change behavior. Read
[docs/threat-model.md](docs/threat-model.md) before you change the gate, the guard,
the surfaces, or CI.

## Test first

For every behavior change:

1. Write a test that shows the problem.
2. Run it and confirm it fails for the reason you expect.
3. Make the change.
4. Run it again and confirm it passes.

Paste the failing run and the passing run into the pull request test plan.

Never weaken, skip, or delete a test to make a change pass. If a test is wrong, say why
in the pull request and change it in a separate commit.

## Guarded paths

These paths are listed in `.github/CODEOWNERS`: `src/gate/`, `src/trust/`, `src/run.ts`,
`src/coverage/completeness.ts`, `src/surfaces/policy-enforce.ts`, `ci/usabl-gate.sh`,
`.github/workflows/`, `.github/CODEOWNERS`, `usabl.config.json`, `usabl.routes.json`,
`usabl.docs.json`, `.usabl-evidence.json`, and `.usabl-waivers.json`. `ci/usabl-gate.sh` is in
`guardedPaths` in `usabl.config.json` too. The engine pin check scripts,
`scripts/engine-pin.ts`, `scripts/check-engine-pin.ts`, and `scripts/engine-pin-draft.ts`, are
guarded too: they are in `guardedPaths` in `usabl.config.json`, and CODEOWNERS covers them through
its default rule.

Never edit a guarded path without saying so in the pull request summary, with the reason
and why the change is safe.

## Writing rules

These apply to code comments, surface strings, docs, and commit messages:

- Plain English, short sentences, common words.
- Never use an em dash. Never use a doubled hyphen as punctuation.
- No marketing words, praise, or slogans.
- No issue or pull request numbers in code comments. Describe the failure mode instead.
- A surface string tells a person what happened, what it means, and what to do next.

## Commits and pull requests

- Use Conventional Commits: `feat:`, `fix:`, `docs:`, `test:`, `chore:`, with an
  optional scope. The body is two or three sentences on what changed and why.
- One outcome per pull request.
- Fill in `.github/pull_request_template.md`. Keep the AI assistance section exactly as
  written in the template. Do not reword, shorten, or remove it.
- When you commit for the maintainer, do not add `Signed-off-by:` lines; the maintainer
  does not sign off. A contributor signs off their own commits; see [CONTRIBUTING.md](CONTRIBUTING.md#developer-certificate-of-origin-dco).
- Do not add co-author trailers or sign-offs for AI tools.
