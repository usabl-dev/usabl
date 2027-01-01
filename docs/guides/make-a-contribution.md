# Make a contribution

Use this guide to send a change to usabl. Read the
[contribution rules](../../CONTRIBUTING.md) and
[Code of Conduct](../../CODE_OF_CONDUCT.md) first. Report security problems
[privately](../../SECURITY.md). If you use an AI coding assistant, follow
[AGENTS.md](../../AGENTS.md).

Read the [ground truth](../ground-truth.md) before you change behavior.
For changes to the gate, trust checks, reports or continuous integration (CI),
read the [threat model](../threat-model.md). The [repository map](../../AGENTS.md#repository-map)
shows where to find each part of the code.

## 1. Choose one outcome

Pick an [open issue](https://github.com/usabl-dev/usabl/issues) or
[file one](https://github.com/usabl-dev/usabl/issues/new/choose).
Describe the result you want in one sentence. Here are three examples.

- The overlay explains `not_covered` without implying success.
- The keyboard walk reports a trap inside a nested dialog.
- The proof-loop guide names the command that failed.

If the sentence has two independent outcomes, split the work into two pull requests.

## 2. Set up the repository

Use Node.js 22, npm, Git 2.30 or later and Python 3. Install
[pre-commit](https://pre-commit.com/#install) so Git can check each commit locally.

1. [Fork usabl](https://github.com/usabl-dev/usabl/fork) on GitHub. Replace
   `YOUR-USERNAME` with the owner of your fork. Git calls your fork `origin`.
   The commands below name the main repository `upstream`.

   ```bash
   git clone https://github.com/YOUR-USERNAME/usabl.git
   cd usabl
   git remote add upstream https://github.com/usabl-dev/usabl.git
   ```

2. Start each change from the current `main` branch. Use a short branch name
   that starts with `fix/`, `feat/`, `docs/`, `test/` or `chore/`.

   ```bash
   git fetch upstream main
   git switch -c docs/clarify-baseline upstream/main
   ```

3. Install the dependencies and the browser.

   ```bash
   npm ci
   npx playwright install chromium
   ```

   On Linux, if Playwright reports missing system libraries, run
   `npx playwright install --with-deps chromium`.

   With pre-commit installed, `npm ci` sets up the Git hooks for this clone.
   If you installed pre-commit later, run `npm run prepare`. The hooks check
   formatting, workflow syntax, secrets and commit messages. See the
   [hook configuration](../../.pre-commit-config.yaml) for the full list.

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
| `npm run test:honest-pass` | Run the parts tracker and clean page in Chromium. The integration suite runs this test with the root dependencies. |
| `npm run test:integration` | Integration tests against a real Chromium. Run it when you change scanning, readiness, or the Playwright page check. |
| `npm run test:sensitivity` | Run the sample defects and voice checks in Chromium when you change the checks or their test cases. |
| `npm run docs:linkcheck` | Check local links in the docs and in the pages staged for publication. |
| `npm run docs:a11y` | Runs axe on every HTML page under `docs/` in a real Chromium. |
| `npm run docs:badges` | Checks that the README version badge matches `package.json`. |

CI runs all of these, plus gitleaks, pre-commit, and Semgrep. Its jobs are `check`,
`engine-pin` (the self gate's engine pin is a commit on main, checked with trusted code),
`integration-chromium`, and `sensitivity-chromium`.

The Developer Certificate of Origin (DCO) check runs in its own workflow, `.github/workflows/dco.yml`, on every pull request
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
on the broken app. The repaired app must pass with a valid run record and no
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

Push the branch to your fork.

```bash
git push -u origin HEAD
```

On GitHub, open a pull request from that branch to `usabl-dev/usabl` on `main`.
GitHub may wait for the maintainer to approve checks from your fork.

- Link the issue. Explain what changed and why. Name any trust-critical path
  you changed and explain why the change is safe.
- List the commands and results. For behavior changes, include the failing and
  passing runs from step 3. For docs, state the question and how you checked
  the answer. Include screenshots when they show a visible change.
- If AI helped, review the changes yourself before submission and keep the AI
  assistance statement. Otherwise replace it with a line saying no AI helped.

### What reviewers look for

- One outcome with evidence that the change works.
- No new path to a false green. A result that reads as a pass when it is not is the
  worst bug usabl can have.
- Page text treated as untrusted data.
- No timing or ordering dependence in anything that reaches the gate.
- No secrets in code, tests, fixtures, or output.
- Docs updated when behavior or commands change.

## 9. Release a version

Only the maintainer releases. Before pushing a release tag, check these settings.

- On GitHub, restrict creation, updates and deletion of `refs/tags/v*` to repository admins.
  Allow deployments to the `npm` environment only from tags matching `v*`.
- On npm, check that the trusted publisher for `usabl` names the repository
  `usabl-dev/usabl`, workflow `publish.yml` and environment `npm`. Allow staging only.
  Require two-factor sign-in for publishing and disallow publishing with tokens.

If any setting is missing, stop before pushing the tag. A pushed `v*` tag runs
`.github/workflows/publish.yml`, which builds the package and stages it on npm.
The maintainer must approve the staged package on npm with two-factor sign-in
to make it public. The run summary lists the stage ID and the package's SHA-256
digest.

The summary alone is not enough. A changed copy of the workflow controls what the summary says.
So run these checks before you approve, from your own up-to-date clone of main, on a machine you
trust. They use nothing from the run except the stage id and the sha256 digest.
[Threat 20](../threat-model.md#threat-20-a-release-that-npm-publishes-but-the-repository-did-not-make)
explains why.

You need npm 11.15.0 or later for `npm stage`. Check with `npm --version`. Sign in to npm with
`npm login` if you are not signed in.

Set three values first:

```bash
version=0.3.0                          # the version you mean to release
stage_id=STAGE_ID_FROM_THE_RUN_SUMMARY
sha256=TARBALL_SHA256_FROM_THE_RUN_SUMMARY
```

1. Fetch main and the tag by their full names, resolve the tag to a commit id once, and check
   that the commit is on main:

   ```bash
   git fetch --no-tags origin "+refs/heads/main:refs/remotes/origin/main" "+refs/tags/v${version}:refs/tags/v${version}"
   commit="$(git rev-parse --verify --quiet "refs/tags/v${version}^{commit}")"
   echo "v${version} is ${commit:-missing}"
   git merge-base --is-ancestor "${commit}" refs/remotes/origin/main && echo "${commit} is on main"
   git log -1 --format='%H %s' "${commit}"
   ```

   If the fetch fails, the commit id is missing, or the line that ends in "is on main" is
   missing, reject. Check that the commit is the one you meant to release. The later steps use
   this commit id, never the tag name.

   The commands use full ref names on purpose. For a short name such as `origin/main`, git tries
   a tag before a remote branch, so a tag named `origin/main` on another commit would stand in
   for main and pass this step. If git warns that a name is ambiguous, someone made a tag with
   the name of a branch: reject, and find out who.

2. Check that the workflow at that commit is the same file as on main:

   ```bash
   git diff --quiet refs/remotes/origin/main "${commit}" -- .github/workflows/publish.yml && echo "same workflow as main"
   ```

   If "same workflow as main" is missing, reject.

3. Check the staged package:

   ```bash
   npm stage view "${stage_id}"
   ```

   It must show the package name `usabl` and your version. It must show the tag `latest` for
   a plain version such as `0.3.0`, and the tag `next` for a release candidate such as
   `0.3.0-rc.1`. The workflow picks the tag from the version: it stages a version with a
   hyphen with `--tag next`, and any other version with no `--tag`, so npm applies `latest`
   itself. Before it stages a plain version, the workflow reads the published versions and
   stops unless yours is greater than every plain version already published, deprecated ones
   too. It also stops if it cannot read them. Without `--tag`, npm then refuses a plain version
   lower than the highest plain version already published, but npm skips that check without a
   word when it cannot read the package from the registry. Check it yourself too: if your
   version is lower than the current `latest`, reject it.

4. Download the staged package into an empty folder and check its digest:

   ```bash
   work="$(mktemp -d)"
   cd "${work}"
   npm stage download "${stage_id}"
   echo "${sha256}  usabl-${version}-${stage_id}.tgz" | sha256sum -c
   ```

   The last line must end in `OK`. If it says `FAILED` or the file is missing, reject.

5. Build the commit yourself and compare the package content with the staged download. This
   step is required until the repository has a rule that limits who can create and move `v*`
   tags. It is the only check that does not trust the run. Without that rule, a person with
   write access can stage from an unmerged commit and then move the tag to a commit on main.
   Steps 1 and 2 then pass on the moved tag, and the digest in step 4 is whatever that run wrote.
   This step works because the package build is reproducible: two clean clones of one commit
   built the same package.

   Run it in a throwaway container or virtual machine that is not signed in to npm and holds no
   other credentials. `npm ci` runs the install scripts of every dependency, so it must not run
   where your npm session is. Use Node.js 22 there, as the build job does, with the npm that
   ships with it. Copy the staged file from step 4 into it. Set `version` and `commit` to the
   values from step 1, and `staged` to the path of the copied file.

   ```bash
   cd "$(mktemp -d)"
   git clone --quiet --no-checkout https://github.com/usabl-dev/usabl.git build
   cd build
   git checkout --quiet --detach "${commit:?set commit first}"
   git rev-parse HEAD
   CI=true npm ci
   npm run build
   npm pack --ignore-scripts
   local_tgz="usabl-${version:?set version first}.tgz"
   test -s "${local_tgz}" && test -s "${staged:?set staged first}" && ! test "${staged}" -ef "${local_tgz}" && gzip -t "${local_tgz}" "${staged}" && cmp <(gzip -dc "${local_tgz}") <(gzip -dc "${staged}") && echo "same content as the staged package"
   ```

   `git rev-parse HEAD` must print the commit id from step 1. `CI=true` skips the git hook
   setup, as on the CI runner. The last command compares the unzipped tar files, not the `.tgz`
   files. The gzip bytes can differ between tools while the content is the same: the same files
   packed under Node.js 22.22.2 and Node.js 24.15.0 gave the same tar and different gzip bytes.

   The last command fails closed. It stops if `version` or `staged` is not set. It prints
   nothing unless both files exist, are not empty, are not the same file, and are valid gzip.
   Without those checks, two missing files unzip to two empty streams, and `cmp` calls them
   the same.

   Which npm packs: the build job packs with the npm that ships with Node.js 22, which is npm 10.
   Use the same in the container. On one machine, npm 10.9.7, 11.12.1, and 11.19.1 packed the
   same files into the same tar, so no difference between npm 10 and npm 11 packing is known.
   The exact npm 10 release on the build runner and the pinned npm 11.21.3 were not measured.

   If "same content as the staged package" is missing, reject, or do not approve until you know
   why. The local build of `0.3.0-rc.1` matched the contents of the GitHub build.

6. Approve it, or reject it if any check failed. npm asks for your two-factor code:

   ```bash
   npm stage approve "${stage_id}"
   npm stage reject "${stage_id}"
   ```

After approval, run the verify check with the tarball integrity from the run summary. It checks
the live package, verifies its provenance signature, and checks that the signing certificate
names this repository, the workflow, the tag, and the tag's commit on main:

```bash
gh workflow run publish.yml --ref refs/heads/main -f version="${version}" -f integrity=TARBALL_INTEGRITY_FROM_THE_RUN_SUMMARY
```

The run uses the workflow file at the ref it starts on. So the command names main in full,
`refs/heads/main`: a tag named `main` on another commit could hold a copy of the workflow whose
`verify` only prints a pass. On the run's page, check that it ran on the branch `main`.

### What the npm releases showed

On 17 December 2026, the [GitHub workflow](https://github.com/usabl-dev/usabl/actions/runs/50154467655)
read the registry and staged `0.3.0-rc.1` through the trusted publisher. After the
maintainer approved it, npm assigned the candidate to `next`. The default label
`latest` stayed at `0.0.0`. The public download matched the staged file byte for byte.

npm kept the signed build record, also called the provenance attestation. The
[verification run](https://github.com/usabl-dev/usabl/actions/runs/50161854170)
started from `refs/heads/main` and checked the signature and signing certificate.

The [0.3.0 staging run](https://github.com/usabl-dev/usabl/actions/runs/50172404958)
used the same publisher. After approval, npm assigned `latest` to `0.3.0` and
kept `0.3.0-rc.1` under `next`. The public download matched the staged file.
The [0.3.0 verification run](https://github.com/usabl-dev/usabl/actions/runs/50175623508)
checked the signature and signing certificate. Repeat these checks for each release.

### Not yet proven

- What error does npm return if someone attempts to publish directly?
- Does staging alone meet npm's two-day deadline for a new trusted publisher?
- How long does npm keep a staged package?
- Does the stage job show the failure message if it times out?

## Reports and feedback

Reports are welcome from anyone, and they need no branch:

- File a reproducible bug with the [test and report guide](test-and-report.md).
- Read the [0.2.2 walkthrough](https://usabl-dev.github.io/usabl/usabl-walkthrough.html) as a first-time user and
  report what was unclear.
- Generate the accessible documentation page with `usabl docs --html` and report
  anything inaccurate or inaccessible.
