# How usabl is developed

This guide describes how changes to usabl are made by hand, from a branch to a merged
pull request. Changes made with an AI coding agent follow [AGENTS.md](../../AGENTS.md),
and the rules are the same.

usabl is not accepting pull requests from outside the project yet. A pull request from
outside the project will be closed without review. This guide is published so the
process is open to read. To report a bug or give feedback, use the
[issue forms](https://github.com/usabl-dev/usabl/issues/new/choose). See
[CONTRIBUTING.md](../../CONTRIBUTING.md) for what the project accepts today.

Read [How usabl works](../how-usabl-works.html) before you change coverage, evidence,
verdicts, receipts, or product surfaces. Read the
[ground truth](../ground-truth.md) before you change behavior.

## 1. Choose one outcome

Start from an issue. State the outcome in one sentence.

Examples:

- The overlay explains `not_covered` without implying success.
- The keyboard walk reports a trap inside a nested dialog.
- The proof-loop guide names the command that failed.

If the sentence has two independent outcomes, split the work into two pull requests.

## 2. Set up the repository

You need Node.js 22, npm, Git 2.30 or later, and Python 3 for pre-commit.

1. Clone the repository and install:

   ```bash
   git clone https://github.com/usabl-dev/usabl.git
   cd usabl
   npm ci
   npx playwright install chromium
   ```

   On Linux, if Playwright reports missing system libraries, run
   `npx playwright install --with-deps chromium` instead.

2. Install pre-commit, then install the hooks:

   ```bash
   pip install pre-commit
   npm run prepare
   ```

   The repository uses `.pre-commit-config.yaml`. The hooks check whitespace, YAML,
   JSON, large files, private keys, leaked secrets (gitleaks), GitHub Actions syntax,
   Markdown and YAML formatting outside `docs/`, and the Conventional Commits message
   format. Without pre-commit, your commits skip these checks locally. CI runs the same
   hooks, so the problems show up later as a red pull request instead.

3. Create a branch named `type/short-description`, where the type is `fix`, `feat`,
   `docs`, `test`, or `chore`:

   ```bash
   git switch -c fix/overlay-not-covered-text
   ```

### Run your change against an app

To try your local engine in an app, build it and point the app at the folder:

```bash
npm run build
cd ../your-app
npm install --save-dev file:../usabl
```

The [usabl-app](https://github.com/usabl-dev/usabl-app) sample app has known
accessibility barriers and is a good place to test.

## 3. Write the test first

For a behavior change, write a test that fails before you change the code. Run it and
keep the failing output. You will paste it into the pull request. Then make the change
and run the test again.

For a docs change, name the question the current text does not answer, and check that
your text answers it.

Never weaken an existing test to make your change pass. If a test is wrong, say why in
the pull request and fix it on its own.

## 4. Commands to know

| Command | What it does |
| --- | --- |
| `npm run check` | Typecheck, unit tests, build, and a package smoke test. Run it before every push. |
| `npm run test:integration` | Integration tests against a real Chromium. Run it when you change scanning, readiness, or the Playwright page check. |
| `npm run docs:linkcheck` | Checks every link in the docs and in the published pages. |
| `npm run docs:a11y` | Runs axe on every HTML page under `docs/` in a real Chromium. |
| `npm run docs:badges` | Checks that the README version badge matches `package.json`. |

CI runs all of these, plus gitleaks, pre-commit, and Semgrep. Its jobs are `check`,
`engine-pin` (the self gate's engine pin is a commit on main, checked with trusted code),
`integration-chromium`, and `sensitivity-chromium`.

The DCO check runs in its own workflow, `.github/workflows/dco.yml`, on every pull request
to main. Its `dco` job checks that every commit except a merge commit has a
`Signed-off-by:` line with its author's email. It passes a pull request opened by the
maintainer without checking it.

Code scanning runs in its own workflow, `.github/workflows/codeql.yml`. It runs GitHub
CodeQL with the default query suite on the JavaScript and TypeScript code, on every pull
request to main, on every push to main, and once a week. It skips `dist/`, `node_modules/`,
and `fixtures/`. Results show up in the repository's Security tab under Code scanning. On a
pull request, new alerts show up as a CodeQL check and on the changed lines. It is not a
required check.

### Check the demo before release

Run the break and repair test against a clean checkout of the demo app with its
dependencies installed. Record the engine and demo commits with the result.

```bash
USABL_FIXTURE_APP_CWD=/path/to/usabl-app npm run test:demo-integration -- test/integration/hero-bug-flip.test.ts
```

Hold the release if the test fails or skips. Check the exact rules and screens
on the broken app. The repaired app must verify with a valid receipt and no
coverage gaps. The total number of findings alone can hide a missed rule.

## 5. Trust-critical paths

These paths are listed in `.github/CODEOWNERS`. A change to any of them can weaken the
gate, so it gets extra care:

- `src/gate/`: the only part of usabl that decides a verdict.
- `src/trust/`: the guard that stops a pull request from changing the policy it is
  checked against.
- `src/run.ts`: the sequencer that connects the guard, coverage, scan, and gate.
- `src/coverage/completeness.ts` and `src/surfaces/policy-enforce.ts`: the verdict
  precedence and exit codes, and the CI approval decision for guarded paths.
- `ci/usabl-gate.sh`: the gate for a CI other than GitHub Actions. It turns usabl's results
  into the exit code that passes or blocks a change for every team that runs it. It is in
  `guardedPaths` too.
- `.github/workflows/` and `.github/CODEOWNERS`: CI and the list of approvers.
- `usabl.config.json`, `usabl.routes.json`, `usabl.docs.json`, `.usabl-evidence.json`,
  and `.usabl-waivers.json`: policy and accepted debt.
- `scripts/engine-pin.ts`, `scripts/check-engine-pin.ts`, and `scripts/engine-pin-draft.ts`:
  the check of the self gate's engine pin. They are in `guardedPaths`, and CODEOWNERS covers them
  through its default rule.

If you change one of these paths:

- Say so in the pull request summary, and say why the change is safe.
- Add a test that shows the gate still refuses what it refused before.
- Expect a slower, more detailed review.
- A policy file change makes usabl's own check on this repository return
  `approval_required`. That is expected. It clears only when a code owner who is not
  the author, and who has write or admin permission on the repository, approves the
  current head commit.

## 6. Writing style

Every comment, message, doc, and commit follows the same rules:

- Plain English. Short sentences. Common words.
- No em dashes, and no doubled hyphens used as punctuation.
- No marketing words, praise, or slogans.
- A code comment says what the code does and why. It does not cite issue or pull
  request numbers. Describe the failure instead.

## 7. Commit

Use Conventional Commits:

```text
fix: restore modal focus after close
docs: explain the proof-loop setup
test: cover the fixed modal route
```

The commit body is two or three sentences on what changed and why.

If you are not the maintainer, sign off every commit with `git commit -s`. It adds a
`Signed-off-by:` line with your name and email, which states that you agree to the
Developer Certificate of Origin. The `dco` check in CI fails a contributor's pull request
with a commit that is not signed off. The maintainer does not sign off. The
[DCO section of CONTRIBUTING.md](../../CONTRIBUTING.md#developer-certificate-of-origin-dco)
says what the sign-off means and how to fix a commit that lacks it.

## 8. Open the pull request

Push the branch and open a pull request against `main`. Fill in the template:

- **Summary:** what changed and why. Name any trust-critical path you touched.
- **Test plan:** the exact commands you ran and what they printed, including the
  failing test run from step 3.
- **AI assistance:** if AI helped with any part of the change, keep the template text
  exactly as written. If no AI helped, replace it with one line that says so.

Link the issue. Add screenshots only when they prove visible behavior.

### What reviewers look for

- One outcome, with a test that failed before and passes now.
- No new path to a false green. A result that reads as verified when it is not is the
  worst bug usabl can have.
- Page text treated as untrusted data.
- No timing or ordering dependence in anything that reaches the gate.
- No secrets in code, tests, fixtures, or output.
- Docs updated when behavior or commands change.

## Reports and feedback

Reports are welcome from anyone, and they need no branch:

- File a reproducible bug with the [test and report guide](test-and-report.md).
- Read the [usabl walkthrough](../usabl-walkthrough.html) as a first-time user and
  report what was unclear.
- Generate the accessible documentation page with `usabl docs --html` and report
  anything inaccurate or inaccessible.
