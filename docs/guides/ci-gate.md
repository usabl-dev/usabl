# Set up the CI gate

`usabl install --ci` writes two GitHub Actions workflows into your app:

- `.github/workflows/usabl-gate.yml`, the pull request gate. Its `usabl-required` job is
  the check to require on your protected branch.
- `.github/workflows/usabl-history.yml`, which scans your default branch after each merge
  and once a day and records what it saw on a `usabl/history` branch. Its `overdue-debt` job
  then runs `usabl debt overdue` as its own check, after each scan of the default branch. It
  also runs when the scan or the append failed. It fails when the overdue debt policy in
  `usabl.config.json` is on and some accessibility debt on the default branch is past its
  deadline. It exits 4 when the floor, the config, the waivers, or the history cannot be read,
  and it fails when its engine step fails. It passes when the policy is off. It reads only and
  runs no application code. It decides no pull request; the gate blocks a pull request that
  touches a screen with overdue debt. Do not make `overdue-debt` a required check: it never
  runs on a pull request, so a required check would hold every pull request. Turn the policy on
  with `usabl debt policy on`, and set a deadline with `debtPolicy.maxAgeDays` or
  `usabl baseline --due <date>`. The policy and the `overdue-debt` job need an engine pin from
  this version or later; an older pin drops `debtPolicy` without an error, so CI does not apply
  the policy while the local CLI and the Stop hook do.

Run it from your app's root, after `usabl init` has written `usabl.config.json`:

```bash
npx usabl install --ci
```

It writes a file when it is absent, or fills the pin when the file is this version's
unedited draft. It never overwrites a workflow you edited; it says where the file differs
and stops with exit 2.

For a repository of rendered documentation, `npx usabl install --docs-ci` writes
`.github/workflows/usabl-docs-gate.yml` the same way. It takes the default branch the same
way too.

For a CI other than GitHub Actions, see [Run the gate in another CI](#run-the-gate-in-another-ci).

## What it fills in for you

**The engine pin.** Each workflow builds the usabl engine from the public
`usabl-dev/usabl` repository at one commit. The build of usabl records the commit it was
built from in `dist/build-info.json`, and `install --ci` writes that commit into the
`usabl-engine` job. It uses only a full 40-character commit SHA from a clean tree, never a
branch or a tag.

When the record has no such commit, the pin stays the placeholder
`PIN_TO_A_TRUSTED_USABL_COMMIT`. That happens when usabl was built outside git, or from a
tree with uncommitted or untracked changes. The command says which, and names the line to
edit in each file. A release cannot ship that way: `prepublishOnly` fails unless the record
holds a full commit SHA and `clean: true`. Until the line holds a commit, the engine checkout fails and the gate
blocks. The same is true of a commit that cannot be fetched from `usabl-dev/usabl`: the gate fails
closed, never open.

`install --ci` never moves a pin someone already chose. If the workflow is the usabl draft
pinned to another commit, it reports that commit and changes nothing. It writes a file when
it is absent, or fills the pin when the file is this version's unedited draft.

**The default branch.** The gate and the docs gate run on pull requests into your default
branch, and the history workflow runs on pushes to it. The command reads its name from git
(`refs/remotes/origin/HEAD`, which a clone sets), writes it quoted into each trigger, and says
which branch it wrote. If git cannot name it, or the name has a character other than
letters, digits, `.`, `_`, `-`, or `/`, the command writes `main` and prints one step that
names the line to change in each file, if your default branch has another name. Running the
command again keeps the branch each file already names. After install, the branch in each
file is the one that counts. Nothing else in the files changes with the branch.

The branch filter applies to the `pull_request` event. The gate also runs on
`pull_request_review`, and GitHub takes no branch filter on that event, so a review on a pull
request into any branch starts the gate. On a review the gate does not build the app. It
looks for the `pull_request` run that built this exact pull request, head, and base. A pull
request into another branch normally has no such run, so the gate fails closed and
`usabl-required` reports red on it. That red check blocks nothing on a branch that does not
require it.

When the files name different branches, for example a gate on `main` and a history workflow
on `trunk`, the command prints one step that names each file and its branch. It does not
change a file to make them agree.

**A repository named usabl.** The app gate's build job and the history scan place the engine
at `../usabl`, for an app whose lockfile installs usabl from `file:../usabl`. GitHub checks a
repository out into `<name>/<name>`, so in a repository named usabl, `../usabl` is the
checkout itself. The step then prints one line and skips the unpack, so the engine is never
unpacked over your code. An app that installs usabl from `file:../usabl` cannot build in a
repository named usabl, and the line says so: rename the repository to fix it. An app that
does not install usabl from that path needs no change.

**No secrets.** The engine repository is public, so no job needs a token to fetch it. The
only token any job reads is the run's own `GITHUB_TOKEN`. A pull request from a fork runs
the gate the same way. A fork cannot write to its pull request, so its usabl comment
appears in the run summary instead. usabl adds no token for submodules either (see below).

**Submodules.** When your repository has a `.gitmodules` file at its root, the command adds
`submodules: recursive` to each checkout that usabl reads or builds from, with no token:

- "Checkout pull request head" in `build-app`, in the gate and the docs gate. The judge
  scans the build this job makes, so the build must hold the same submodule files the judge
  reads. This step keeps the default depth, because the build needs only the head commit.
- "Checkout pull request head as data" in the judge (`usabl-scan`), in the gate and the docs
  gate. This step already fetches full history (`fetch-depth: 0`), so each submodule is
  cloned with full history too. The judge can then read the commit the base records for a
  submodule and the one the pull request records, and check the screens a bump or an added
  submodule changes, nested submodules included.
- "Checkout the default branch" in the history scan, which reads and serves the files of your
  submodules too.

A shallow submodule clone is not enough for the judge: it lacks the base commit, so the change
stays a coverage gap. A submodule whose `.gitmodules` entry sets `shallow = true` is cloned
shallow anyway, so its bumps stay gaps. Without `.gitmodules`, the workflows are the same as
before.

The command prints a short note when it adds the setting. What it means for you:

- **The pull request names the URLs.** The pull request's `.gitmodules` names the URLs these
  steps fetch, so any pull request, from a fork too, can make CI fetch from an address it
  chooses. That costs run time. Git refuses an `update = !command` entry, so that checkout
  fails, and it runs no hook from what it fetches. An `update = none` entry leaves the
  submodule unset, which is a coverage gap. The judge reads the files only as data.
- **A private submodule keeps the gate red.** A submodule in a private repository fails each
  checkout that cannot read it. usabl never adds a token to any checkout, and never to
  `build-app`, because that job runs pull request code. So with the workflow as usabl writes
  it, a private submodule fails `build-app`, the judge is skipped, and the gate stays red. It
  never reads as a pass.
- **Adding a token by hand.** To check pull requests in a repository with private submodules,
  you can add `token: ${{ secrets.<its name> }}` under `with:` on each checkout that sets
  `submodules: recursive`: "Checkout pull request head" in `build-app`, "Checkout pull request
  head as data" in `usabl-scan`, and "Checkout the default branch" in `history-scan`. The gate
  passes a private submodule only when `build-app` and the judge can both read it. Keep
  `persist-credentials: false` on each. Know what you take on:
  - **`build-app` runs pull request code, which can read that token.** The checkout removes
    the token from git's settings when the step ends, but the pull request's code runs next in
    the same job, with root on a hosted runner, so treat the token as readable by it. That
    means it is given to anyone who can push a branch to this repository.
  - **Scope it as narrowly as GitHub allows.** Use a fine-grained token with read-only access
    to the contents of this repository and the submodule repositories, and nothing else. The
    token fetches this repository too, not only the submodules, so without read access to this
    repository the whole checkout fails.
  - **Anyone who can push a branch here can then read the submodule repositories**, and any
    other repository the token reads. They can do it from build code, or by pointing
    `.gitmodules` at such a repository: with one commit id from it, usabl lists every file name
    of that commit for the added submodule, and those names reach the Result and the pull
    request comment.
  - **In a public repository the names are public.** Even an honest pull request that changes
    a private submodule shows the names of the files it changed in the Result and the pull
    request comment.
  - **Forks and Dependabot stay red.** By default, GitHub gives Actions secrets only to
    workflows run from branches of this repository. A pull request from a fork gets none, so
    its checkout still fails, unless the repository's setting to send secrets to fork pull
    requests is on. Keep it off: with it on, fork code in `build-app` gets the token too. A Dependabot pull request gets only Dependabot secrets, so a Dependabot bump of a
    private submodule fails too, unless you also store the token as a Dependabot secret under
    the same name.
  - **The judge then holds a secret.** Its comment in the workflow says it references no
    secret unless a token is added to its checkout for a private submodule.
  - **The file is now yours to keep up.** The token line is a hand edit. `usabl doctor` then
    reports the workflow as different from the usabl draft, and `usabl install --ci` (or
    `--docs-ci`) refuses to update the file. On each usabl upgrade, move the file out of
    `.github/workflows/` or delete it (git keeps the old version), run the command so it writes
    the new draft, add the token lines back to the same steps, and review the difference before
    you commit it. Do not leave the old file in `.github/workflows/` under another name: GitHub
    runs every workflow file there, so its `usabl-required` job can stand in for the new required
    check.
- **Cost.** Every run clones every submodule, changed or not, in `build-app` at the head
  commit and in the judge with full history.
- **A removed submodule.** A pull request that removes a submodule whose folder a glob can
  reach still reads NOT COVERED, because the head no longer names it. Check those screens by
  hand.
- **Adding the first submodule later.** If you add the first submodule after you ran the
  command, run it again. `usabl doctor` says so: it reports usabl's draft without the setting
  as drifted in a repository with a `.gitmodules` file. The command rewrites its own unedited
  workflow to the form with the setting and keeps your engine pin and branch. It also goes
  back to the form without the setting when `.gitmodules` is gone. A file you edited is
  refused as before.

**The app's port.** Neither workflow assumes a port. The judge serves the built app on the
origin of `appBaseUrl` in `usabl.config.json` at the base commit. The history scan reads
`appBaseUrl` from the default branch and starts `npm run dev -- --host <host> --port <port>` on it.
`appBaseUrl` must be an http address on loopback (`127.0.0.1`, `localhost`, or `[::1]`)
with an explicit port, or the job stops with a message that says what is wrong.

`install --ci` reads the same value to tell you what it found. Before `usabl init` has run,
it reads the port from your app instead: a `--port` in the `dev` script, then
`server.port` in the Vite config, then `devServer.port` in the webpack dev config. On
patternfly-react-seed it reads 9000 from `webpack.dev.js`. It does not run any of these
files, so a port set by code is not read; the step it prints then lists every place it
looked. After running `usabl init`, set `appBaseUrl` in `usabl.config.json` to your dev
server's origin (protocol, host, and port). If the draft lists surfaces, use the same
origin in each `surfaces[].url` and keep its route path.

## The steps it prints

The command ends with a numbered list of the steps still needed. When the pin is filled,
`appBaseUrl` can be read, and `package.json` has a `dev` script, the list is:

1. Merge `usabl.config.json` (and `usabl.routes.json` when you use it) to your default
   branch first, in their own pull request. The judge reads them at the base commit of each
   pull request, so a pull request that adds them together with the workflows cannot pass.
   For `install --docs-ci` the files are `usabl.config.json` and `usabl.docs.json` (and
   `usabl.routes.json` when you use it).
2. Review and commit the two workflow files.
3. Add the branch rule. `usabl install --branch-rule` prints the `CODEOWNERS` lines and
   the branch setting, then checks them when you run it again.
4. Open a pull request.

The command leaves out step 1 only when git shows that your default branch already holds
the same bytes of those files as your working tree. When it cannot find the default branch,
or git cannot answer, it prints the step.

Each other thing the run could not settle adds one step in front: pin the engine, run
`usabl init` and check the generated app URLs, add a `dev` script for the history scan, check the
branch name the workflows run on, or make the workflows name the same branch. The `dev` script must start the server directly
and accept `--host` and `--port`, for example `webpack serve --config webpack.dev.js`. A
script that calls another npm script, such as `npm run start:dev`, does not pass them on.

The branch rule matters. Any pull request runs the workflow as that pull request changed
it, so a pull request that edits `.github/workflows/` can make `usabl-required` pass. Code
owner review on `.github/workflows/` is what stops it.

`usabl install --branch-rule` and `usabl doctor` check the protection on the branch the gate
workflow names in its trigger. They take the trigger only when the lines usabl writes under the
top-level `on:` and a YAML reading of the whole file name the same one branch. Text shaped like
a trigger elsewhere in the file, such as in a `run-name: |` block or a quoted value, is not read.
A file YAML cannot read, a file that holds U+0085, U+2028 or U+2029 anywhere (even in a comment),
and a file with a top-level key named `true`, `yes`, `y` or `on` in any case, quoted or not, other
than `on:` itself, are each a trigger usabl cannot read. A YAML 1.1 reader reads `true:`, `yes:`,
`y:` and `On:` as `on:`, so a second trigger could hide there; usabl refuses every such key, even
one such a reader keeps apart, such as `"true":` or `tRuE:`.
A documentation repository with only the docs gate is checked on the branch the docs gate
names, and the advice names `usabl install --docs-ci`.

With no gate workflow, a trigger usabl cannot read, or a gate file it cannot read (a folder,
or a file it has no permission to read), they check `main` and say in each line that they
assumed it. A check on an assumed `main` passes only when there is no gate file and GitHub
reports `main` as the default branch. When GitHub reports another default branch, or cannot
say which one it is, the check is not verified and exits 2: it names both branches when it
can, and the next step.

A branch a gate names passes only when GitHub reports that branch as the default branch. When
GitHub reports another one, pull requests into the default branch are not gated. When usabl
cannot read GitHub's default branch (the read failed, or its answer named no plain branch),
usabl cannot confirm that pull requests into it are gated. In both cases
`usabl install --branch-rule` exits 2 with "cannot verify", even when the branch the gate
names is fully protected, so a setup script that reads only the exit code does not pass. The
first line says what usabl knows about the default branch, and whether the branch rule on the
gate's branch is set. The next lines say what that protection reads, which line of the gate
file to change (the line in the file on disk), and how to gate both branches instead. When the
docs gate runs on the default branch and the app gate does not, it says the app's pull
requests into the default branch are not gated. `usabl doctor` reports the same facts and the
same next step. Its branch protection line is never wired then: it is drifted when the gate's
branch is protected and GitHub reports another default branch, unknown when it is protected
and usabl cannot read the default branch, missing when it is not protected, and unknown when
usabl cannot read its protection.

The table shows each case with the branch usabl checks fully protected. "The gate" is the app
gate, or the docs gate when there is no app gate. When a part of the protection is off,
`usabl install --branch-rule` says "not applied" (exit 2) and `usabl doctor` says missing,
with two exceptions. In the second and third rows, install says "cannot verify" instead,
whatever the protection reads, and doctor still says missing. When usabl assumed `main` and
GitHub reports another default branch (the fifth row, and the last row in that case), usabl
does not use the protection on `main`, so both say what the row says.

| What usabl reads                                                   | `usabl install --branch-rule`          | `usabl doctor` branch protection |
| ------------------------------------------------------------------ | -------------------------------------- | -------------------------------- |
| The gate names GitHub's default branch                             | exit 0, verified                       | wired                            |
| The gate names a branch that is not the default                    | exit 2, cannot verify                  | drifted                          |
| The gate names a branch, and usabl cannot read the default branch  | exit 2, cannot verify                  | unknown                          |
| No gate file, and GitHub reports `main` as the default             | exit 0, verified (`main` assumed)      | wired                            |
| No gate file, and GitHub reports another default branch            | exit 2, cannot verify (`main` assumed) | unknown                          |
| No gate file, and usabl cannot read the default branch             | exit 2, cannot verify (`main` assumed) | unknown                          |
| A folder, an unreadable file, or a trigger usabl cannot read       | exit 2, cannot verify (`main` assumed) | unknown                          |

## After an earlier 0.3.0 build

An earlier build of 0.3.0 wrote the gates with `branches: [main]` in the trigger, unquoted,
and with some comments and step names that said "main". This version does not read those
files as its own draft, so `usabl doctor` reports them as drifted. Run `usabl install --ci`
again (and `usabl install --docs-ci` if you use the docs gate). When a file is that earlier
draft with no edits, the command rewrites it to this draft, keeps the engine pin it held if
it held one, and says so. An earlier gate, which could only name `main`, gets the default
branch git names. When that is not `main`, the rewrite line says the trigger moved, from
`main` to which branch, and which line to change to put `main` back. Check it: git records
the default branch when you clone, and does not update it when a team renames the branch.
Review the change and commit it; it is only on disk until you do. A file you edited is still
refused: reconcile it by hand.

A later build of 0.3.0 wrote a gate whose "Enforce accessibility" step printed "see the usabl
comment for the accessibility barriers" for every result that was not a pass, even when no
accessibility barrier held it. That gate decides the same way as this one, so `usabl doctor`
still reads it as usabl's draft. Run `usabl install --ci` (or `--docs-ci`) to get the new
lines: the command rewrites that file, unedited, to this draft, and keeps its engine pin and
branch.

Every build of 0.3.0 before this one wrote workflows with no time limit on any job. `usabl
doctor` reads that draft, unedited, as usabl's own. Run `usabl install --ci` (or `--docs-ci`)
to get the limits: the command rewrites the file to this draft, keeps its engine pin and
branch, and says it now sets a time limit on every job. Each earlier draft described above is
rewritten with the limits too. A file you edited is refused, as before.

The gates earlier 0.3.0 builds wrote also fetched a missing base commit with depth 1 in the
judge. The base commit is missing after a force-push of the base branch. That fetch made the
full clone shallow, so the run ended as the shallow clone gap, whose advice
(`fetch-depth: 0`) was already in the file. `usabl doctor` reads that draft, unedited, as
usabl's own, so it does not tell you the file is out of date. Run `usabl install --ci` (or
`--docs-ci`) again: the command rewrites the gate to this draft, whose judge fetches that commit
with its full history. It keeps the engine pin and the branch, and says the fetch changed. Each
earlier draft described above gets the full fetch too. A file you edited is refused, as before.

A rewrite keeps the engine pin, but the overdue debt policy and the `overdue-debt` job need an
engine pin from this version or later, so move a pin the file kept from an earlier build: an older
pin drops `debtPolicy` without an error, so CI does not apply the policy while the local CLI and
the Stop hook do.

A gate from usabl 0.2.x also fetched the base branch with depth 1 when the clone lacked it. That
gate is not a draft this version recognises: `usabl doctor` reports it as drifted, and `usabl
install --ci` (or `--docs-ci`) refuses to change it and exits 2. Move the file out of
`.github/workflows/` or delete it (git keeps the old version), and run the command again, so it
writes this draft. Do not only rename it: GitHub runs every workflow file in `.github/workflows/`,
so the old gate would still run on each pull request. A 0.2.2 gate's `usabl-required` job can
stand in for the new required check. A 0.2.0 gate has no `usabl-required` job: its required job is
`usabl-policy`, the name of a job in the new gate too, so the old job can stand in for that job's
check. `usabl doctor` warns when another workflow file there also defines a job named
`usabl-required`, or a `usabl-policy` job as a 0.2.0 gate does. The new draft takes the engine
commit this usabl was built from. The pin must be a commit from this version or later, because the
new draft calls commands a 0.2.x engine does not have. Review the change before you commit it.

## When the gate fails

The "Enforce accessibility" step in the judge (`usabl-scan`) fails for every result that is not
a pass, and prints one line that says what holds the merge. Each line starts
`accessibility verdict is`.

- A regression:
  `fail; see the usabl comment for the accessibility barriers`.
- A screen or check usabl could not run, a changed file it could not map to a screen, or a
  check it could not decide:
  `fail; usabl could not check or decide all of this change; see the usabl comment for what is left`.
- A run that reached no verdict:
  `fail; the usabl run reached no accessibility verdict; see the usabl comment for why`.
- No valid Result from the judge:
  `fail; the judge produced no valid Result, so there is no usabl comment; see the log of the step that resolves the verdict`.
- No verdict published:
  `missing; the judge did not publish one, so there is no usabl comment; see the usabl-scan log`.

Only a regression has accessibility barriers. `usabl-required` blocks the merge in every case.

The "Enforce policy" step in `usabl-policy` fails when a guarded file changed and no code owner
has approved this head yet. An approval clears that. It also fails when the pull request changes
the design requirements (a requirement file, or the `requirements` entry in `usabl.config.json`)
and they do not load at the pull request's head. It then prints
`blocked: the design requirements do not load at the head of this pull request.`, one line for each
file with its error, and exit 3. An approval does not clear that: fix the files in the pull request
and push. A pull request that repairs requirements that do not load on the base branch passes once
a code owner approves it, because its head loads.

The judge reads the requirements from the base branch. When they do not load there, no screen is
checked: every pull request that changes a UI file is blocked as not covered until a pull request
repairs them. A pull request that changes no UI file and no guarded file still passes, and its
usabl comment says the requirements on the base branch do not load.

**A shallow checkout.** The generated workflows check out with `fetch-depth: 0`, so usabl can
walk every commit of your default branch. If you write your own workflow, or change the
checkout, and it checks out with a short depth (`actions/checkout` uses depth 1 when you set
none) while `usabl/history` is fetched, usabl cannot tell which debt history records apply. A
change that shows an accessibility barrier the evidence floor accepts then ends as a coverage
gap, "This clone is shallow", until the full history is there. Set `fetch-depth: 0` on the
checkout, or run `git fetch --unshallow` before `usabl check`. The Stop hook in a shallow local
clone gives the same gap, with the same fix.

If the base branch was force-pushed after the pull request event, the base commit can be on no
branch, so the judge's full checkout does not hold it. The judge then fetches that one commit with
its full history, so its clone stays complete. If that fetch fails, the judge job fails and
`usabl-required` blocks; update the pull request from its base branch, or push to it, so the next
run names a base commit on the branch. A gate an earlier 0.3.0 build wrote fetched that commit
with depth 1 instead; run `usabl install --ci` (or `--docs-ci`) again to get the full fetch (see
"After an earlier 0.3.0 build").

## Time limits

Every job in the workflows usabl writes has a time limit, set with `timeout-minutes` on the
line after `runs-on`. Nothing in usabl stops a browser call that never returns, so without a
limit a hung run would hold its runner until GitHub ends the job, which takes hours. The limits
are generous, because a limit that is too low cancels an honest long scan and blocks the merge.

Each job reads its limit from a repository variable. The job uses the variable only when it
starts with a digit from 1 to 9 and is a whole number from 1 to 360. When the variable is not
set, or holds anything else, the job uses usabl's default. The line for `usabl-scan` is:

```yaml
timeout-minutes: ${{ fromJSON((startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '1') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '2') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '3') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '4') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '5') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '6') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '7') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '8') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '9')) && vars.USABL_SCAN_TIMEOUT_MINUTES > 0 && vars.USABL_SCAN_TIMEOUT_MINUTES <= 360 && !contains(vars.USABL_SCAN_TIMEOUT_MINUTES, '.') && !contains(vars.USABL_SCAN_TIMEOUT_MINUTES, 'e') && vars.USABL_SCAN_TIMEOUT_MINUTES || '60') }}
```

The tests on the value are there because GitHub does not document what a job does with a
limit that is not a positive whole number. If such a value could make `usabl-required` skipped,
GitHub would count its check as passed. So the line passes a value on only when it starts with
a digit from 1 to 9 and is a whole number from 1 to 360, by the rules GitHub documents and by
the source of GitHub's open-source runner. This has not run on a real GitHub runner.

| Job                                       | Workflow           | Variable                               | Default (minutes) |
| ----------------------------------------- | ------------------ | -------------------------------------- | ----------------- |
| `usabl-engine` (builds the pinned engine) | all three          | `USABL_ENGINE_TIMEOUT_MINUTES`         | 15                |
| `build-app` (builds the pull request)     | gate and docs gate | `USABL_BUILD_TIMEOUT_MINUTES`          | 30                |
| `usabl-scan` (the judge)                  | gate and docs gate | `USABL_SCAN_TIMEOUT_MINUTES`           | 60                |
| `usabl-policy`                            | gate and docs gate | `USABL_POLICY_TIMEOUT_MINUTES`         | 10                |
| `gate-comment`                            | gate and docs gate | `USABL_COMMENT_TIMEOUT_MINUTES`        | 5                 |
| `usabl-required`                          | gate and docs gate | `USABL_REQUIRED_TIMEOUT_MINUTES`       | 5                 |
| `history-scan`                            | history            | `USABL_HISTORY_SCAN_TIMEOUT_MINUTES`   | 90                |
| `history-append`                          | history            | `USABL_HISTORY_APPEND_TIMEOUT_MINUTES` | 10                |
| `overdue-debt`                            | history            | `USABL_OVERDUE_DEBT_TIMEOUT_MINUTES`   | 10                |

`history-scan` gets more than the judge because it installs the app, starts it, and scans in
one job, where the gate splits that work between `build-app` and `usabl-scan`.

A job that hits its limit never reads as a pass. GitHub cancels it. `usabl-required` runs
whatever happened before it, and it passes only when every job has the exact result it
expects, so it blocks and names the job, for example
`the usabl-scan job was cancelled on this pull_request event, and it must be success`. If
`usabl-required` itself runs out of time, its check is not a success, which blocks too. When
the judge runs out of time there may be no usabl comment; read the `usabl-scan` log. When
`history-scan` runs out of time, `history-append` is skipped and no record is written. When
`overdue-debt` runs out of time, its check is cancelled and gives no overdue debt report; it
never runs on a pull request, so it holds no merge.

### Change a limit

Set the job's repository variable to a whole number of minutes. The workflow file does not
change, so `usabl doctor` still reads it as usabl's draft and `usabl install --ci` still
upgrades it.

- In GitHub: open the repository's **Settings**, then **Secrets and variables**, then
  **Actions**. On the **Variables** tab, choose **New repository variable**, enter the name from
  the table and the number, and save.
- With the GitHub CLI, from a clone of the repository:

  ```bash
  gh variable set USABL_SCAN_TIMEOUT_MINUTES --body 120
  ```

To go back to the default, delete the variable. A variable with the same name set for the
organization applies when the repository sets none. GitHub lets a person with write access to
an organization repository, or a collaborator on a personal one, set a variable. A pull request
cannot.

Use a whole number from 1 to 360, written as plain digits. On a GitHub-hosted runner a job
cannot run longer than 360 minutes (six hours), so a larger number would buy nothing. Any other
value is ignored and the job uses the default: an empty value, text such as `2h`, zero, a
negative number, a number with a sign or a leading zero such as `+45` or `08`, hex such as
`0x10`, a space before the number, a fraction such as `1.5`, a number written with an exponent
such as `1e2`, or a number above 360. White space after the number does not matter: `10 ` gives
10 minutes. Nothing warns you when a value is ignored. If a job still stops at the default
after you set its variable, check the value.

GitHub's documentation does not say whether a pull request from a fork sees repository
variables. When a variable is not visible, the default applies. A job that runs out of time
blocks the merge, and a longer limit only costs runner time, so neither lets a pull request
through. If you raised a limit because your app needs it,
a fork's pull request may stop at the default.

If you edit a `timeout-minutes:` line in the file instead, the file is yours to keep up:

- `usabl doctor` reports the workflow as drifted, for the gate: "A gate workflow is present
  but differs from the usabl draft. Run "usabl install --ci" to see where, and reconcile by
  hand."
- `usabl install --ci` (or `--docs-ci`) refuses to change the file and exits 2. It names the
  first line that differs, which is your edit: "Refusing to overwrite
  .github/workflows/usabl-gate.yml: it differs from the usabl draft, and the first difference
  is at line N". `install --ci` still writes its other workflow when that one is usabl's own.
- On each usabl upgrade, move the file out of `.github/workflows/` or delete it (git keeps the
  old version), and run the command so it writes the new draft. Do not leave the old file there
  under another name: GitHub runs every workflow file in `.github/workflows/`, so its
  `usabl-required` job can stand in for the new required check. Put your edit back. The new draft
  takes the commit this usabl was built from. The engine pin must be a commit from this version
  or later, because the new draft calls commands an older engine may not have. Review the
  difference before you commit it.

## Settings you may need

- `USABL_APP_BUILD_COMMAND` and `USABL_APP_BUILD_DIR`, repository variables, when your app
  does not build with `npm run build` into `dist`.
- The history workflow's `history-append` job needs `contents: write` for the repository.
  The generated job pushes only to `usabl/history`. Block force pushes and deletion on that
  branch. Protect the default branch, other sensitive branches and release tags separately.
  If you cannot grant write access, leave `usabl-history.yml` out. Each run then reports that
  tracking is off. The `overdue-debt`
  job needs only `contents: read` and `actions: read`. A workflow from an earlier usabl that has
  no `overdue-debt` job is still recognised: `usabl install --ci` adds the job, keeps the
  engine pin, and says it added the job. The job runs `usabl debt overdue`, which needs an engine
  pin from this version or later: with an older pin it fails after each scan of the default
  branch, whether the policy is on or off, so move the pin. The command says so when the file
  keeps a pin that is not the commit this usabl was built from.
- A screen URL or `appBaseUrl` with a query string or a fragment in the committed
  `usabl.config.json` gets a warning in the judge's log, which names the field and never the
  value. The verdict does not change. If the query holds a token, remove it and reach the
  screen with a storage state instead.

## When the keyboard walk is cut short

A screen is not covered when its keyboard walk stopped before the end of the page. The gap
starts `on screen <id>, the keyboard walk was cut short` and says why and what to do:

- **It reached its limit of presses of Tab, or ran out of its time budget.** A long table page
  has more stops than the default of 200, or takes longer than 15 seconds. The stop role check's
  wait and its second reads come after the walk, so they do not count toward the 15 seconds. They
  can still add up to 10.3 seconds per screen after the walk, on a page with many stops that have
  no useful role. A
  press of Tab inside a region the walk cannot read counts toward the limit but is not a new stop,
  so the gap names both numbers. Raise the budget for that screen in `usabl.config.json`, up to
  2000 presses and 300000 ms:

  ```json
  "keyboardWalk": { "perSurface": { "jobs": { "tabCap": 600, "wallClockMs": 60000 } } }
  ```

  In a Playwright test, pass the `tabCap` or `wallClockMs` option of `checkPage`. Or split the
  screen so its focus order fits one walk. A `checkPage` call runs inside the test's own timeout,
  which is 30 seconds by default. With the walk, the stop role check's 10.3 seconds after it, and
  the other checks, a page with many stops that have no useful role can run past that. The test then fails on its
  timeout, never passes. Raise the timeout with `test.setTimeout(120_000)` in the test, or with
  `timeout` in `playwright.config.ts`.
- **Focus went back to a control it had reached, or stayed in an open modal dialog.** Fix the
  keyboard trap, or point the screen at a state with no dialog open and check the dialog on a
  screen of its own.
- **A script moved focus to the body, or one more Tab did not confirm the end.** Find the script
  that blurs a control or stops the Tab key. A control inside a closed shadow root or a frame
  that blurs itself gives this gap too.
- **Focus did not leave a region the walk cannot read, or went back into one.** The walk presses
  Tab at most 100 times inside one region. That bound is fixed, so a region with 100 or more
  controls always cuts the walk short, even when it is listed. Check it by hand. Focus that goes
  back into a region after other stops, such as content slotted into a closed shadow root between
  its own controls, is cut short too. The walk cannot tell that from a keyboard trap, so it
  reports no trap. A host element with a `tabindex` whose closed shadow root holds controls cuts
  the walk short the same way, listed or not. Use an open shadow root, or remove the `tabindex`
  from the host so Tab goes straight to the controls inside it.

Each fix to `usabl.config.json` is a change to a guarded file, so the pull request needs
approval, and in CI the gate reads the trusted copy.

A floor written by an older version can hold a `keyboard-walk-truncated` entry. The run then
reports a gap on `.usabl-evidence.json` that names the screens. Run `usabl baseline` (or
`usabl baseline --partial` while a screen is still not covered) to rewrite the floor without it.

## When the keyboard walk cannot read a region

A closed shadow root or a frame from another origin hides its controls from the walk. The walk
goes on past it, and the screen gets a gap that names the region, such as `a frame from
https://chat.example.com`. Check the controls inside by hand. To let usabl walk them, use an open
shadow root or a frame from the same origin. If the team accepts that the region is not checked,
list it for that screen, using the line the gap gives:

```json
"keyboardWalk": { "perSurface": { "support": { "unreadableRegions": [{ "frameOrigin": "https://chat.example.com" }] } } }
```

A listed region is a known limit, not a gap. Every result of a scan says `with known limits` and
lists the region. A stop that the stop hook allows from a stored receipt does not scan, and a
receipt records no known limits, so that line says plain `VERIFIED (exit 0, stored receipt, not
re-scanned)` and says to run `usabl check` to see them. One listing line covers every region with
that name on the screen. In CI the gate reads the listing from the trusted ref. `checkPage` reads
it from the working tree, also in CI, so a pull request's own Playwright test sees a listing the
pull request adds, and the gate still asks for approval. A listing that matched no region on a
full walk is reported, so remove or correct it.

## Run the gate in another CI

The workflows above are for GitHub Actions. For any other CI, usabl has
[`ci/usabl-gate.sh`](../../ci/usabl-gate.sh), a POSIX shell script. It runs the judge's checks
in one CI step and ends with an exit code that any CI can read. It uses no feature of a CI
vendor.

Run the script from the usabl engine you build, at the commit you pin. The script is in the
engine's own repository, so it always matches the engine it calls, and a change under review
cannot edit it. When you move the pin, the script moves with it. If you copy the script into
your repository instead, a change can edit it the same way it can edit your pipeline file. Then
own it in your code owner rules, add it to `guardedPaths`, and copy it again from the new pin on
each upgrade.

### What your CI must give usabl

Each input is a plain environment variable or an argument. An argument wins over the variable.

| Input                    | Variable              | Argument         | What it is                                                                                                       |
| ------------------------ | --------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| Base commit              | `USABL_BASE`          | `--base`         | The full commit id the trusted ref names: the tip of the target branch as your CI fetched it. Never the merge base. |
| Head commit              | `USABL_HEAD`          | `--head`         | The full commit id under test. The checkout must be at this commit.                                              |
| Trusted ref              | `USABL_TRUSTED_REF`   | `--trusted-ref`  | The protected target branch as your CI fetched it from the server, such as `refs/remotes/origin/main`.          |
| Engine                   | `USABL_ENGINE`        | `--engine`       | The absolute path of a usabl engine folder built from a commit you pin, outside the checkout.                    |
| Build                    | `USABL_BUILD_ARCHIVE` | `--build`        | The absolute path of a tar archive of the head's build output, made by a job that holds no secret.              |
| Where to put the result  | `USABL_OUT`           | `--out`          | The absolute path of a new folder outside the checkout. The script makes it and refuses one that exists.         |
| Build digest (optional)  | `USABL_BUILD_SHA256`  | `--build-sha256` | The sha256 of the build archive, as the build job computed it. When set, the archive must match it.              |

What each input means for the judge:

- **The checkout.** Run the script with `sh`, never `bash`, by the path of the file, at the top of
  a fresh, full clone: not a shallow clone and not a sparse checkout, with no file marked
  skip-worktree or assume-unchanged. The head commit is checked out and nothing in the checkout
  differs from it: no edited file, no untracked file, and no file git ignores, such as a cache or a
  file another job left. `usabl check` reads guarded files from the checkout, so the checkout must
  hold exactly the head commit's files. Keep caches outside the checkout. If your CI puts files
  passed between jobs, such as the build archive, into the workspace, move them outside the
  checkout before the step. The clone must hold the base commit and the trusted ref. With
  submodules, clone each one with full history, as the GitHub judge does. Fetch no replace refs
  (`refs/replace/`): a mirror clone, or a fetch of every ref, brings in any that were pushed, and
  git then writes a replaced file's other bytes into the checkout while `git status` reads clean.
  `git status` trusts the time and size it recorded for each file, so it also misses a file
  changed after checkout whose time and size stayed the same. So, after it makes the folder for
  the result, the script has git read every tracked file again from disk, into a new index made
  from the head commit with replace refs off, and exits 4 when any file's bytes are not the head
  commit's. It names up to ten of those files. On usabl's own repository, about 1,000 files and
  16 MB, this took 0.8 to 2 seconds on a busy machine.

  A checked-out Git LFS file passes when its size and SHA-256 match its committed pointer.
  A checkout that keeps the pointer also passes. The same check runs inside each populated submodule
  against the commit its parent records. The script reads the checkout's line-ending
  settings. It skips filter programs in the home configuration. A custom filter that changes
  the stored bytes must be installed in the runner's system configuration. The gate checks the clone and each populated submodule for local filter settings
  before comparing working files. A local filter setting blocks the check. The policy check compares guarded files byte for byte. Checking out a committed LF
  file as CRLF can therefore return exit 2 and name the guarded file. For this gate, use a fresh
  clone with `git clone -c core.autocrlf=false`. Keep attributes for guarded text consistent
  with the committed bytes. Build in a separate checkout if the app needs other line endings.
  When your CI checks out
  a merge commit it made of the change and the target branch, that merge commit is the head: pass
  `git rev-parse HEAD`, not the change's own tip, or the script exits 4. A merge commit as the head
  works, and a guarded edit it brings in still exits 2.
- **The environment.** The script does not trust the environment it inherits for anything that
  changes which code runs. A setting from the job can make a program load code the change commits:
  an empty entry in `LD_LIBRARY_PATH`, such as the trailing colon that
  `export LD_LIBRARY_PATH=/opt/x/lib:$LD_LIBRARY_PATH` leaves when the variable was unset, makes
  the loader look for libraries in the folder a program runs in, which is the checkout, and
  `NODE_OPTIONS=--require <name>` makes node look for that module in the checkout's
  `node_modules` first. So the first thing the script does, with special shell builtins only, is
  run itself again under `/usr/bin/env -i`, with `/bin/sh`, keeping only these variables:
  - `USABL_BASE`, `USABL_HEAD`, `USABL_TRUSTED_REF`, `USABL_ENGINE`, `USABL_BUILD_ARCHIVE`,
    `USABL_OUT`, and `USABL_BUILD_SHA256`: the inputs.
  - `PATH`, which the script checks before it runs any program, as the next item says.
  - `HOME`, kept as the job set it, not a fresh one: Playwright finds the Chromium you installed in
    its folder under the home folder. The script exits 4 when `HOME` is unset, empty, relative,
    or inside the checkout or the folder for the result. An empty `HOME` matters: node reads it as
    no home folder, and Playwright then looks for Chromium in a `.cache` folder inside the
    checkout, where a change could commit a file that runs as the browser.
  - `TMPDIR`, where node and Chromium keep temporary files, with the same check.
  - `PLAYWRIGHT_BROWSERS_PATH`, the folder Playwright looks for Chromium in, with the same check.
    Playwright's own container image sets it to `/ms-playwright`. The value `0`, which tells
    Playwright to use a folder inside its own package, is not an absolute path, so the script
    refuses it: give that folder's absolute path instead.
  - `LANG`, `LC_ALL`, `LC_COLLATE`, `LC_CTYPE`, `LC_MESSAGES`, `LC_MONETARY`, `LC_NUMERIC`, and
    `LC_TIME`: the locale. Use a locale name such as `C.UTF-8`. A value containing a slash stops the check.

  It also sets `USABL_GATE_PID` to its own process id, to mark the clean run, and exits 4 if the
  job set that variable. Everything else is dropped: every `LD_` variable, `NODE_OPTIONS`,
  `NODE_PATH`, every `GIT_` variable, `XDG_CACHE_HOME`, `USABL_STORAGE_STATE`, `SHELLOPTS`,
  `BASHOPTS`, `BASH_ENV`, `PS4`, `ENV`, `CDPATH`, `IFS`, and exported shell functions. Its
  own git calls then set `GIT_NO_REPLACE_OBJECTS=1`, so a replace ref in the clone does not make
  them read one object as another. What this costs you: a node or git that needs
  `LD_LIBRARY_PATH` to start cannot run, so the script exits 4; a preload in `NODE_OPTIONS` never
  reaches usabl; Chromium must be in Playwright's default folder under `HOME` or in the folder
  `PLAYWRIGHT_BROWSERS_PATH` names, since `XDG_CACHE_HOME` is dropped; and `USABL_STORAGE_STATE`
  does not reach usabl, so the judge cannot sign in. Read from standard input, or named without a
  folder, the script has no path to run again, so it exits 4. `/usr/bin/env` and `/bin/sh` must
  exist.

  Some settings act before the script's first line, so no script can undo them. When `sh` is bash,
  as on Fedora and RHEL, bash reads `SHELLOPTS` as it starts: with `onecmd` it reads only
  the script's first line, a comment, and exits 0, and with `noexec` it runs nothing and exits 0.
  Other settings in `SHELLOPTS`, such as `errexit` exported to carry `set -e` into scripts, change
  nothing: the clean run drops them and gives the honest exit code. With tracing on, from `xtrace`
  in an exported `SHELLOPTS` or from `sh -x`, bash expands `PS4` from the environment before each
  traced command, command substitution included. So a `PS4` that runs a command by name runs it
  before the script's first check, and if `PATH` also has a slip, such as an empty entry, that
  command can be a program the change commits, which can rewrite the script before the clean run
  reads it. Under `bash`, rather than `sh`, bash also runs the file `BASH_ENV` names before the
  script, and a function from the environment named `exec` replaces the builtin the script uses to
  run itself again. So run the script with `sh`, do not trace the step, and drop these variables
  in the step itself, as the example below does with
  `env -u SHELLOPTS -u BASHOPTS -u BASH_ENV -u PS4`. `PS1` and `PROMPT_COMMAND` matter only to an
  interactive shell, and the script's shell is not one. When `sh` is dash, as on Debian and
  Ubuntu, dash reads none of `SHELLOPTS`, `BASHOPTS`, and `BASH_ENV`, and traces only with
  `sh -x`.
- **PATH and the programs.** Node.js 22 and git 2.30 or later must be on `PATH`. Every `PATH`
  entry must be an absolute folder outside the checkout and outside the folder for the result,
  also when followed through links. Before it runs any program, the script checks each entry with
  shell builtins and exits 4 on an empty entry, a relative entry, or an entry inside either folder,
  because git and usabl find programs through the same `PATH`. A folder outside both can still
  hold a link into the checkout, such as one `npm link` makes, so the script also checks where
  each program really is before it runs it, and exits 4 when one is inside either folder. It finds
  `node` first. When `node` is a link, as `/usr/bin/node` is on Fedora and a Homebrew node is, the
  script reads where the link leads with the `readlink` on `PATH`, and only when that `readlink`
  is no link itself and is outside both folders; otherwise it exits 4.
  It then asks `node` for its own path once, from the root folder, and runs that program by its
  full path for every later step. So a version manager shim, such as asdf, mise, or Volta, never
  picks its version from a file in the checkout. But the clean run drops the variables a shim may
  need, such as `ASDF_DATA_DIR`, `ASDF_NODEJS_VERSION`, `MISE_` variables, and `VOLTA_HOME`, so a
  shim sees only settings in files under `HOME` and in the root folder. No version manager has
  been tried with the script. If yours needs one of those variables, the script exits 4: put the
  folder of the real `node` on `PATH` instead of the shim's folder. Then node reads the real path
  of each other program the script runs: `git`, `mkdir`, `grep`, `cat`, and `sleep`. The script
  runs each by the path `PATH` gave, which leads to that same file. Apart from these, `readlink`,
  and the fixed `/usr/bin/env` and `/bin/sh`, everything the script runs is a shell builtin. Its
  own git calls read only line-ending settings from your home folder. For example, if git says the checkout's owner is not
  you, run the script as the user that owns the clone, or add the folder to `safe.directory` in
  git's system config. The script compares paths by their letters as written. On a file system
  that ignores letter case, such as the default on macOS, a `PATH` entry or a folder variable that
  differs from the checkout's path only in letter case may not be seen as inside the checkout. The
  script has not run on macOS.
- **The base commit.** It must be the commit the trusted ref names: the tip of the target branch
  as your CI fetched it. The script exits 4 for any other commit. usabl reads
  `usabl.config.json`, the requirements, the evidence floor, the waivers, and `appBaseUrl` at this
  commit, never from the head. On GitHub the base is the target branch's tip, and the change's
  author cannot choose it. The merge base is different: the author chooses it by choosing where
  to fork, and an older commit could miss a policy change made on the target branch since. Many
  CIs give a "diff base" variable that is the merge base, so do not pass that. Take the base from
  the ref the job fetched, as the example below does, not from a CI variable that names the target
  commit: when the target branch moves between the start of the pipeline and the fetch, that
  variable names an older commit, and the script exits 4. The change is every
  file that differs between the head and the commit the head shares with the base, which is what
  a pull request shows; usabl finds that commit itself. Write the base as a full commit id of the
  repository's hash length: 40 lowercase hex characters for SHA-1, or 64 for SHA-256. A value of
  the other length is refused, because git reads it as a tag or a branch name.
- **The trusted ref.** It tells the script which commit it may read policy from. Write it as a
  full ref name that starts with `refs/`, or as a full commit id. A ref name must name a ref of
  exactly that name in the clone. git reads a full ref name that does not exist as a tag of the
  same name, so the script checks the name with `git show-ref --verify`, and a missing ref exits
  4. A short name such as `origin/main` is refused, because git reads a tag or a local branch of
  that name first, and either could name another commit. A commit id as the trusted ref checks
  nothing when it comes from the same place as the base, since the base must equal it. Use a ref
  name your CI fetched from the server.
- **The engine.** Build it in a step that runs no code from the change, from a full commit id of
  `usabl-dev/usabl` you trust, never a branch or a tag. It must sit outside the checkout, so
  nothing the change commits, such as a `node_modules` folder, can be loaded by it.
- **The build.** Build the head in a separate job or step that holds no secret and no write
  token, and pack the build output with tar, the way `build-app` does. The script never runs the
  build. It unpacks the archive with `usabl extract-build` and serves it with
  `usabl serve-build` on the origin of `appBaseUrl` at the base commit.
- **Where to put the result.** The script writes `usabl-result.json` (the Result) and
  `usabl-comment.md` (the report a pull request comment would carry) into this folder, and prints
  the report in the step's log. The report is the same text the comment carries, with page text
  passed through usabl's scrubber. If your CI keeps files only from inside the workspace, copy
  the two files there after the step.

The script also needs Chromium installed for the engine's Playwright, and a runner that lets
Chromium's sandbox start. The judge requires the sandbox. The script never uses `sudo`. If the
sandbox cannot start, the run is not a pass.

### Exit codes

| Exit | What it means                                                                                                                                                   | For the CI step                 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 0    | Pass. The accessibility verdict is verified, or no UI file changed, and no guarded file changed.                                                                | Pass                            |
| 1    | Regression. The change adds accessibility barriers.                                                                                                             | Block: the step fails           |
| 2    | Accessibility passes, but a guarded file changed. The script cannot see owner approvals. | Block the step pending approval |
| 3    | Coverage was incomplete or the changed requirements do not load. | Block the step until fixed |
| 4    | Could not run. An input is missing or wrong, the script could not run itself again in a clean environment, `PATH` names a folder in the checkout, `HOME`, `TMPDIR`, or `PLAYWRIGHT_BROWSERS_PATH` is empty or names a folder in the checkout, a program it runs is really in the checkout, the clone is shallow or sparse, the checkout is not the head as it is, a file on disk is not the head commit's, a commit or the trusted ref is missing, the base is not the trusted ref's commit, the build or its server failed, or no valid Result. | Could not run: the step fails   |

Any exit other than 0 must fail the step. A wrong guess is never a pass: when the script cannot
find the base commit or the trusted ref, or cannot confirm the base is the commit the trusted ref
names, it exits 4. When accessibility fails and a guarded file changed too, it exits 1 or 3, never 2, so
exit 2 always means accessibility passed. If the change breaks the requirements, approval
cannot clear it. An idle run with unchanged, broken requirements on the base passes when
no guarded file changed. The report still explains why later UI changes will be blocked.

### What the script does, in order

Steps 5 to 10 are the steps of the GitHub judge, `usabl-scan`, in its order. Steps 1 to 4 check
what a GitHub runner and the pull request event give the judge. Steps 11 and 12 stand in for the
`gate-comment` and `usabl-required` jobs. Before step 1, it runs itself again in a clean
environment, as [What your CI must give usabl](#what-your-ci-must-give-usabl) says under "The
environment".

1. It checks every input. A missing or malformed one exits 4 before anything else runs.
2. With shell builtins only, it checks it runs at the top of the checkout, that every `PATH`
   entry is absolute and outside the checkout and the folder for the result, and that `HOME`,
   `TMPDIR`, and `PLAYWRIGHT_BROWSERS_PATH`, when set, are absolute, not empty, and outside both.
   Then it finds `node`, `git`, `mkdir`, `grep`, `cat`, and `sleep` once, checks that each one's
   real path is outside both folders, and checks the checkout: a full clone, not shallow or
   sparse, no marked file, at the head commit, with nothing changed and nothing ignored.
3. It checks the trusted ref is a ref of exactly that name, or a commit id, that it names a
   commit, that the base commit is in the clone, and that the base is the commit the trusted ref
   names.
4. It checks the engine and the folder for the result are outside the checkout, and makes that
   folder. Then git reads every tracked file in the checkout again, into a new index made from
   the head commit with replace refs off, and the script exits 4 and names up to ten files when
   any file's bytes are not the head commit's.
5. It checks the build archive against the digest you gave, if you gave one, and records the
   digest of the archive it reads.
6. It unpacks the build with `usabl extract-build` into a new folder.
7. It serves the build with `usabl serve-build --trusted-ref <base>`, and waits up to 60 seconds
   for the server.
8. It runs `usabl check --ci --trusted-ref <base> --isolated-browser --json`.
9. It stops the server.
10. It checks the Result: its schema, an exit code that matches the process, the isolated
    browser, and the build digest it scanned. Then it runs `usabl enforce accessibility` on it.
11. It renders the report with `usabl comment`, using `usabl.config.json` at the base commit.
12. When accessibility passes, `usabl enforce policy-refs --trusted-ref <base>` compares the
    guarded files in the two commits and checks the checkout against the base. It loads changed
    requirements from the head only to check that they load. It never applies them.
    The command must return `clear` with exit 0, `hold` with exit 2, or `broken` with exit 3.
    A missing or inconsistent answer stops the script with exit 4. With
    a guarded change, it prints each path usabl named, the `dirtyGuardedPaths` of the Result, as a
    JSON string on a line of its own.

### What the generic recipe loses

The GitHub gate does some things a generic CI cannot. Each one below says what is lost and what
to set up in your own CI to keep it.

- **Approval of a guarded change.** On GitHub, `usabl-policy` passes a guarded change only after
  a code owner who is not the author, and who has write access, approved the current head. The
  script cannot read approvals, so it exits 2. Let exit 2 through only as
  [When you may let exit 2 through](#when-you-may-let-exit-2-through) says. Never let exit 1, 3, or
  4 through.
- **The forge's choice of base.** On GitHub, the forge sets the base to the target branch's tip,
  and the change's author cannot choose it. Here your CI passes the base. The script refuses any
  base but the commit the trusted ref names, but it cannot tell where a commit id came from. So
  give the trusted ref as a ref name your CI fetched from the server, and never pass a value the
  change can set.
- **Independence from checkout settings.** Both policy checks compare the two commits. The
  generic script also checks guarded files byte for byte in the checkout. A line ending
  conversion on a guarded file can still require approval. See the checkout settings above.
- **Sign-in.** On GitHub, the trusted workflow can sign the judge in with a storage state it sets
  in `USABL_STORAGE_STATE` from a secret. The script drops that variable, so the judge scans
  signed out. A screen that needs a sign-in cannot be confirmed, so a change that reaches it is
  not covered: exit 3. The script has no way to pass a sign-in yet.
- **The protection on the pipeline file.** Any change can edit the pipeline file that runs it, or
  a copy of this script, and make the step pass on its own run. So the verdict on a change that
  edits the pipeline file is not evidence. On GitHub, `usabl install --branch-rule` and
  `usabl doctor` check the branch rule that stops such a change from merging. Here nothing checks
  it. Own the pipeline file in your code owner rules, require a code owner's review and at least
  one approval, drop approvals when new commits are pushed, make the usabl step required for every
  change into the protected branch, and allow no one to skip it.
- **The pull request comment.** The script writes `usabl-comment.md` and prints it. Posting it
  on the change is up to you. A new run does not happen on an approval, as it does on GitHub: run
  the pipeline again after the approval if your rules need a fresh result.
- **A required check that cannot be skipped.** On GitHub, `usabl-required` always runs and checks
  the result of every job. Here the step's exit code is the whole decision. Make sure your CI does
  not count a skipped or cancelled step as passed.
- **Job isolation and checked artifacts.** On GitHub, every job runs on a fresh machine, the
  build runs with no secret, no trusted job runs the change's code, and each job checks the engine
  and the build against a digest that only the job that made them could set. Here the script
  checks that the engine is outside the checkout, and checks the build's digest only when you pass
  one. So run the job that builds the engine and runs the script on a fresh machine or container
  that no job running the change's code has used, with a fresh home folder and no process left
  from another job. A separate job is not enough on runners where jobs share a host, a user, or a
  home folder. The build job runs the change's code, and it can leave files there that the judge
  job then uses: a `script-shell` line in `~/.npmrc` runs a program of its choice during the
  engine's `npm run build`, a setting in `~/.gitconfig` can name a program git runs, Playwright
  keeps Chromium in the home folder by default (`~/.cache/ms-playwright` on Linux), and a
  process left running can rewrite the engine after it is built or answer on the app's port. If
  your runners share hosts, give the judge job a host of its own, or a fresh container with its
  own home folder. Build the engine with a fresh home folder and an empty npm config, as the
  example below does. Build the app in a separate job with no secret and no write token, with
  `npm ci --ignore-scripts` where your app allows it. Never run the change's code in the job that
  runs the script: no install scripts, no build, no tests. Pass the build's sha256 to the judge by
  a channel the build job cannot write, if your CI has one. Share no cache with a job that runs
  the change's code. The script runs no npm, and neither does the engine. The script runs itself
  again in a clean environment, its own git calls read only line-ending settings from the home folder, and its
  checks of `PATH` and of each program keep any program in the checkout from running. That covers
  the script's own steps only, not a shared host.
- **The engine pin.** On GitHub, `usabl install --ci` writes the pin and `usabl doctor` reports a
  missing one. Here you write a full commit id into your pipeline by hand.
- **The Chromium sandbox setting.** The GitHub judge turns off an Ubuntu setting that stops the
  sandbox from starting. Here your runner must allow it.
- **Time limits.** Each GitHub job has a time limit. Set one on the job that runs the script, and
  make sure a step stopped at its limit counts as failed.
- **Debt history.** The history workflow is GitHub only. Without a `usabl/history` branch, every
  run says tracking is off.

### When you may let exit 2 through

The script exits 2 when accessibility passes and a guarded file changed. It cannot see approvals, so exit 2
blocks unless you let it through. Let it through only when your forge enforces all of these for
the protected branch:

- A code owner rule covers every path usabl guards at the base. Take that list from
  `usabl.config.json` at the base and from the engine you pin, not from a copy in this guide or in
  your pipeline: each entry in `guardedPaths`, every file each glob entry matches, the folder or
  file the `requirements` key names, and the files usabl always guards, which `ALWAYS_GUARDED` in
  `src/trust/guard.ts` lists at your pinned commit. A path missing from your owner rules is one a
  change can edit with no approval.
- Each time the script exits 2, it prints the paths usabl decided from, one JSON string to a line,
  and `dirtyGuardedPaths` in `usabl-result.json` holds the same list. Before you let that run
  through, check that a code owner rule covers each path, and that the forge asked that owner to
  approve. If one is not covered, do not let it through: add the rule first.
- The forge requires a code owner's approval before a change merges, and the approval must come
  from someone other than the change's author.
- The forge drops approvals when new commits are pushed, so an approval is always of the current
  head.
- The step still fails on exit 1, 3, and 4.

On GitHub, `usabl enforce policy` checks the owners, the author, and the head itself. Here your
forge is the only check, so check its rules when `guardedPaths` or `requirements` changes, and
when you move the engine pin.

The report can name an unchanged requirement that failed to load at the base alongside
a file that actually changed. Compare the list with the commits before allowing exit 2.
If a guarded file changed only because of checkout settings, correct those settings and rerun.

### An example in plain shell steps

This example is plain shell. It names no CI and uses no CI feature. The words in angle brackets
come from your CI: most CIs give a job the target branch and the head commit as variables, so
check the names in your CI's documentation.

The build job runs the change's code, so give it no secret. Pass the archive it makes to the
judge job the way your CI passes files between jobs:

```sh
npm ci --ignore-scripts
npm run build
tar --create --exclude=./.usabl --file "<artifacts folder>/usabl-app-build.tar" --directory dist .
```

The judge job runs on a fresh machine or container and runs no code from the change. It works in
a new folder that `mktemp -d` makes, so a second run never finds the first run's folders. That
folder is under `TMPDIR`, which must be outside the checkout. Build the engine there first, with
a fresh home folder and an empty npm config, so no file another job left can change the build:

```sh
work=$(mktemp -d)
mkdir "$work/home"
: > "$work/npmrc"
git clone --quiet https://github.com/usabl-dev/usabl.git "$work/engine"
git -C "$work/engine" checkout --quiet <a full commit id you trust>
(
  cd "$work/engine" &&
    export HOME="$work/home" npm_config_userconfig="$work/npmrc" npm_config_globalconfig="$work/npmrc" &&
    npm ci && npm run build && npm prune --omit=dev
)
(cd "$work/engine" && node node_modules/playwright/cli.js install --with-deps chromium)
```

`--with-deps` installs system packages and needs root. If your runner has no root, use an image
that already has Chromium's libraries, and drop `--with-deps`. Playwright's own image is one. It
sets `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`, so the install puts Chromium there, and the script
passes that variable on to Playwright.

Then, in a fresh, full clone of your repository at the head commit, move the build archive
outside the checkout if your CI put it inside, fetch the target branch, take the base from the
ref you fetched, and run the script with `sh`, by its path, with the shell settings bash reads at
start dropped. Do not trace the step with `sh -x`. If your CI checks out a merge commit it made,
the head commit id is that merge commit's, from `git rev-parse HEAD`.

```sh
mv "<where your CI put the archive>/usabl-app-build.tar" "$work/usabl-app-build.tar"
git fetch --no-tags origin "+refs/heads/<target branch>:refs/remotes/origin/<target branch>"
base=$(git rev-parse --verify "refs/remotes/origin/<target branch>^{commit}")
USABL_BASE="$base" \
USABL_HEAD="<head commit id>" \
USABL_TRUSTED_REF="refs/remotes/origin/<target branch>" \
USABL_ENGINE="$work/engine" \
USABL_BUILD_ARCHIVE="$work/usabl-app-build.tar" \
USABL_OUT="$work/out" \
env -u SHELLOPTS -u BASHOPTS -u BASH_ENV -u PS4 sh "$work/engine/ci/usabl-gate.sh"
```

`env -u` is in GNU, BSD, macOS, and BusyBox `env`. The step fails unless the script exits 0. Keep `$work/out/usabl-comment.md` and
`$work/out/usabl-result.json` as the job's files, the way your CI keeps them.

### The script

This is `ci/usabl-gate.sh`, as it is in the engine's repository.

<!-- usabl-gate.sh begins -->

```sh
#!/bin/sh
# The usabl gate for a CI other than GitHub Actions.
#
# It runs the checks of the GitHub judge, the usabl-scan job, in one CI step and in the same order,
# and ends with one exit code:
#   0  pass: the accessibility verdict is verified, or no UI file changed, and no guarded file changed
#   1  block: a regression, the change adds accessibility barriers
#   2  block: accessibility passes, but a guarded file changed. A code owner must approve.
#   3  block: incomplete coverage or changed requirements that do not load at the head
#   4  could not run: nothing was judged
# Any exit other than 0 must fail the step. A wrong guess is never a pass: when the script cannot
# find or confirm an input, it exits 4. When accessibility fails and a guarded file changed too, it
# exits 1 or 3, never 2, so exit 2 always means accessibility passed.
#
# Inputs. Each is a plain environment variable or an argument, and an argument wins.
#   USABL_BASE           --base          The full commit id the trusted ref names: the tip of the
#                                        target branch, never the merge base. usabl reads its config
#                                        and policy at this commit, never the head.
#   USABL_HEAD           --head          The full commit id under test. The checkout must be at it.
#   USABL_TRUSTED_REF    --trusted-ref   The protected branch as the CI fetched it from the server,
#                                        as a full ref name such as refs/remotes/origin/main, or a
#                                        full commit id. The base must be the commit it names.
#   USABL_ENGINE         --engine        The absolute path of a usabl engine folder built from a
#                                        commit you pin, outside the checkout.
#   USABL_BUILD_ARCHIVE  --build         The absolute path of a tar archive of the head's build output.
#   USABL_OUT            --out           The absolute path of a new folder, outside the checkout, for
#                                        usabl-result.json and usabl-comment.md.
#   USABL_BUILD_SHA256   --build-sha256  Optional. The sha256 the build job gave for the archive.
#
# Run it with sh, never bash, by the path of this file, at the top of a fresh, full clone, at the
# head commit, with nothing changed. It first runs itself again under /usr/bin/env -i, so every
# program it runs gets only the inputs, PATH, HOME, TMPDIR, PLAYWRIGHT_BROWSERS_PATH, and the
# locale, and no setting such as LD_LIBRARY_PATH, NODE_OPTIONS, or a GIT_ variable that could make a
# program load code from the checkout. PATH entries, HOME, TMPDIR, and PLAYWRIGHT_BROWSERS_PATH must
# be absolute, not empty, and outside the checkout and the folder for the result, and each program
# it runs must really be outside both, also through links, so no program the change commits runs
# through PATH. Every tracked file on disk must hold the head commit's bytes. It prints no page
# text of its own: the report it prints is usabl's, scrubbed.
# See "Run the gate in another CI" in docs/guides/ci-gate.md.

# 0. Run again in a clean environment. This is the first command, so before it only the shell
# itself has read the environment, and this block runs only special builtins and the two programs
# at the fixed paths /usr/bin/env and /bin/sh. exec keeps the process id, so USABL_GATE_PID equal
# to $$ marks the clean run this block started. Read from standard input, or named without a
# folder, the script has no path to run again, so it stops.
case ${USABL_GATE_PID-} in
  "$$") ;;
  '')
    case $0 in
      */*)
        exec /usr/bin/env -i USABL_GATE_PID="$$" \
          ${USABL_BASE+"USABL_BASE=$USABL_BASE"} \
          ${USABL_HEAD+"USABL_HEAD=$USABL_HEAD"} \
          ${USABL_TRUSTED_REF+"USABL_TRUSTED_REF=$USABL_TRUSTED_REF"} \
          ${USABL_ENGINE+"USABL_ENGINE=$USABL_ENGINE"} \
          ${USABL_BUILD_ARCHIVE+"USABL_BUILD_ARCHIVE=$USABL_BUILD_ARCHIVE"} \
          ${USABL_OUT+"USABL_OUT=$USABL_OUT"} \
          ${USABL_BUILD_SHA256+"USABL_BUILD_SHA256=$USABL_BUILD_SHA256"} \
          ${PATH+"PATH=$PATH"} \
          ${HOME+"HOME=$HOME"} \
          ${TMPDIR+"TMPDIR=$TMPDIR"} \
          ${PLAYWRIGHT_BROWSERS_PATH+"PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH"} \
          ${LANG+"LANG=$LANG"} \
          ${LC_ALL+"LC_ALL=$LC_ALL"} \
          ${LC_COLLATE+"LC_COLLATE=$LC_COLLATE"} \
          ${LC_CTYPE+"LC_CTYPE=$LC_CTYPE"} \
          ${LC_MESSAGES+"LC_MESSAGES=$LC_MESSAGES"} \
          ${LC_MONETARY+"LC_MONETARY=$LC_MONETARY"} \
          ${LC_NUMERIC+"LC_NUMERIC=$LC_NUMERIC"} \
          ${LC_TIME+"LC_TIME=$LC_TIME"} \
          /bin/sh "$0" ${1+"$@"}
        exit 4
        ;;
    esac
    exec /usr/bin/env -i /bin/sh -c "printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' 'run it as sh followed by the path of this file, such as sh /path/to/ci/usabl-gate.sh. Read from standard input, or named without a folder, it has no path it can run again in a clean environment' >&2; exit 4"
    exit 4
    ;;
  *)
    exec /usr/bin/env -i /bin/sh -c "printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' 'USABL_GATE_PID is set. The script sets it only for the clean run it starts itself, so unset it' >&2; exit 4"
    exit 4
    ;;
esac

set -u

newline='
'
server_pid=

# Stop the build server, if it runs. This runs on every exit, so no server is left behind.
stop_server() {
  if [ -n "$server_pid" ]; then
    kill "$server_pid" 2>/dev/null || :
    wait "$server_pid" 2>/dev/null || :
    server_pid=
  fi
}
trap stop_server EXIT
trap 'exit 4' HUP INT TERM

# Exit 4 with the reason, and the lines in $2 when it is given. Nothing was judged, so the step must
# not pass.
could_not_run() {
  printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' "$1" >&2
  [ "$#" -lt 2 ] || printf '%s\n' "$2" >&2
  exit 4
}

# A full commit id: 40 or 64 lowercase hex characters. A shorter value can also be a branch name,
# which git would read as that branch. Step 2 checks the length against the repository's own hash.
is_commit_id() {
  case $1 in
    '' | *[!0123456789abcdef]*) return 1 ;;
  esac
  [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]
}

# Where the absolute path $1 is on disk, with every link followed, for a path that may not exist
# yet: the real path of the deepest part of it that exists, then the rest as written. It uses shell
# builtins only, so it runs before any program is trusted. It fails for a path through a link that
# leads nowhere, and for a .. part after a part that does not exist, because either could later
# lead anywhere.
place_of() {
  place_known=$1
  place_rest=
  until place_real=$(cd -P "$place_known" 2>/dev/null && pwd -P); do
    if [ -h "$place_known" ] || [ "$place_known" = / ]; then
      return 1
    fi
    place_rest=/${place_known##*/}$place_rest
    place_known=${place_known%/*}
    [ -n "$place_known" ] || place_known=/
  done
  case $place_rest/ in
    */../*) return 1 ;;
  esac
  place=${place_real%/}$place_rest
  printf '%s\n' "${place:-/}"
}

# True when the absolute path $1 is outside the checkout and outside the folder for the result.
outside() {
  outside_place=$(place_of "$1") || return 1
  case $outside_place/ in
    "$here"/* | "$out_place"/*) return 1 ;;
  esac
  return 0
}

# 1. Read and check every input before anything runs.
base=${USABL_BASE:-}
head=${USABL_HEAD:-}
trusted=${USABL_TRUSTED_REF:-}
engine=${USABL_ENGINE:-}
archive=${USABL_BUILD_ARCHIVE:-}
out=${USABL_OUT:-}
expected_digest=${USABL_BUILD_SHA256:-}

while [ "$#" -gt 0 ]; do
  case $1 in
    --base | --head | --trusted-ref | --engine | --build | --out | --build-sha256)
      if [ "$#" -lt 2 ]; then
        could_not_run "the argument $1 needs a value"
      fi
      case $1 in
        --base) base=$2 ;;
        --head) head=$2 ;;
        --trusted-ref) trusted=$2 ;;
        --engine) engine=$2 ;;
        --build) archive=$2 ;;
        --out) out=$2 ;;
        --build-sha256) expected_digest=$2 ;;
      esac
      shift 2
      ;;
    *)
      could_not_run "it does not know the argument $1. It takes --base, --head, --trusted-ref, --engine, --build, --out, and --build-sha256"
      ;;
  esac
done

[ -n "$base" ] || could_not_run "the base commit is not set: give USABL_BASE or --base"
[ -n "$head" ] || could_not_run "the head commit is not set: give USABL_HEAD or --head"
[ -n "$trusted" ] || could_not_run "the trusted ref is not set: give USABL_TRUSTED_REF or --trusted-ref"
[ -n "$engine" ] || could_not_run "the engine is not set: give USABL_ENGINE or --engine"
[ -n "$archive" ] || could_not_run "the build archive is not set: give USABL_BUILD_ARCHIVE or --build"
[ -n "$out" ] || could_not_run "the folder for the result is not set: give USABL_OUT or --out"

is_commit_id "$base" || could_not_run "the base commit must be a full commit id, 40 or 64 lowercase hex characters"
is_commit_id "$head" || could_not_run "the head commit must be a full commit id, 40 or 64 lowercase hex characters"

# The trusted ref is a full commit id, or a full ref name. git reads a short name such as
# origin/main as a tag or a local branch of that name first, and either could name another commit.
if ! is_commit_id "$trusted"; then
  case $trusted in
    refs/*) ;;
    *) could_not_run "the trusted ref must be a full ref name that starts with refs/, such as refs/remotes/origin/main, or a full commit id. git reads a short name as a tag or a local branch first" ;;
  esac
  case $trusted in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-]* | *..* | */ | *//* | */.* | *.lock)
      could_not_run "the trusted ref must be a branch name of letters, digits, and . _ - / only"
      ;;
  esac
fi

# The folder for the result, without a slash at the end.
out=${out%"${out##*[!/]}"}

for path_input in "$engine" "$archive" "$out"; do
  case $path_input in
    /*) ;;
    *) could_not_run "the engine, the build archive, and the folder for the result must each be an absolute path" ;;
  esac
done

if [ -n "$expected_digest" ]; then
  case $expected_digest in
    *[!0123456789abcdef]*) could_not_run "USABL_BUILD_SHA256 must be 64 lowercase hex characters" ;;
  esac
  [ "${#expected_digest}" -eq 64 ] || could_not_run "USABL_BUILD_SHA256 must be 64 lowercase hex characters"
fi

# 2. Where it runs, PATH, the folder variables, the programs, and the checkout. Until PATH is
# checked, only shell builtins run: a program found through PATH in the checkout or in the folder
# for the result would be one the change chose, and git and usabl look programs up through the same
# PATH.
here=$(pwd -P) || could_not_run "it cannot read the folder it runs in"
[ -e "$here/.git" ] || could_not_run "run it at the top of the checkout. The folder it runs in, $here, holds no .git"
out_place=$(place_of "$out") ||
  could_not_run "it cannot tell where the folder for the result, $out, would be: a part of it is a link that leads nowhere, or a .. part follows a part that does not exist"
case $out_place/ in
  "$here"/*) could_not_run "the folder for the result is inside the checkout, where every file usabl writes would read as part of the change. Give a folder outside it, and copy the result in afterwards if your CI keeps files only from there" ;;
esac

path_rest=${PATH-}:
while [ -n "$path_rest" ]; do
  path_entry=${path_rest%%:*}
  path_rest=${path_rest#*:}
  case $path_entry in
    /*) ;;
    '') could_not_run "PATH has an empty entry, which stands for the folder a program runs in, such as the checkout. Remove it" ;;
    *) could_not_run "PATH has the relative entry $path_entry, which names a folder inside the checkout when a program runs there. Give only absolute entries" ;;
  esac
  outside "$path_entry" ||
    could_not_run "PATH has the entry $path_entry, which is inside the checkout or the folder for the result, or could lead there through a link that leads nowhere or a .. part, so a program found there could be one the change chose. Take it off PATH"
done

# HOME, TMPDIR, and PLAYWRIGHT_BROWSERS_PATH reach every program it runs, so each one that is set
# must be absolute and outside both folders too: git and Playwright read files from the home
# folder, Playwright runs the Chromium it finds in its browsers folder, and node and Chromium keep
# temporary files in TMPDIR. An empty value is no absolute path: node reads an empty HOME as a home
# folder of '', and Playwright then looks for Chromium in a .cache folder inside the checkout.
check_folder_variable() {
  case $2 in
    /*) ;;
    '') could_not_run "$1 is set but empty, so a program can read it as a relative path into the checkout: node reads an empty HOME as no home folder, and Playwright then looks for Chromium in the checkout. Give an absolute path outside the checkout and the folder for the result" ;;
    *) could_not_run "$1 is the relative path $2, which names a folder inside the checkout when a program runs there. Give an absolute path outside the checkout" ;;
  esac
  outside "$2" ||
    could_not_run "$1 is $2, which is inside the checkout or the folder for the result, or could lead there through a link that leads nowhere or a .. part, so a program could read a file the change chose from it. Give a folder outside both"
}
[ -n "${HOME+set}" ] || could_not_run "HOME must name an absolute folder outside the checkout"
check_folder_variable HOME "$HOME"
for locale in "${LANG-}" "${LC_ALL-}" "${LC_COLLATE-}" "${LC_CTYPE-}" "${LC_MESSAGES-}" "${LC_MONETARY-}" "${LC_NUMERIC-}" "${LC_TIME-}"; do
  case $locale in */*) could_not_run "a locale contains a slash. Use a locale name" ;; esac
done
[ -z "${TMPDIR+set}" ] || check_folder_variable TMPDIR "$TMPDIR"
[ -z "${PLAYWRIGHT_BROWSERS_PATH+set}" ] || check_folder_variable PLAYWRIGHT_BROWSERS_PATH "$PLAYWRIGHT_BROWSERS_PATH"

# The real path of the program file at the absolute path $1, with every link followed. Shell
# builtins cannot read a link, so a link is read with the readlink on PATH, and only when that
# readlink is no link itself and is outside both folders. It fails for a link that leads nowhere, a
# chain of more than 40 links, or a link it cannot read.
readlink_bin=
real_program() {
  program_at=$1
  program_links=0
  while [ -h "$program_at" ]; do
    program_links=$((program_links + 1))
    [ "$program_links" -le 40 ] || return 1
    if [ -z "$readlink_bin" ]; then
      readlink_found=$(command -v readlink) || return 1
      case $readlink_found in
        /*) ;;
        *) return 1 ;;
      esac
      if [ -h "$readlink_found" ] || ! [ -f "$readlink_found" ] || ! outside "$readlink_found"; then
        return 1
      fi
      readlink_bin=$readlink_found
    fi
    program_to=$("$readlink_bin" "$program_at" && printf x) || return 1
    program_to=${program_to%x}
    program_to=${program_to%"$newline"}
    case $program_to in
      '') return 1 ;;
      /*) program_at=$program_to ;;
      *) program_at=${program_at%/*}/$program_to ;;
    esac
  done
  [ -f "$program_at" ] || return 1
  place_of "$program_at"
}

# node is found once, and its real path is checked before it runs. It is asked for its own program
# from the root folder, so a version manager shim picks its version from no file in the checkout.
# The shim runs by the path PATH gave, because some shims read the name they were run by.
node_found=$(command -v node) || could_not_run "node must be on PATH"
case $node_found in
  /*) ;;
  *) could_not_run "node on PATH is not a program file" ;;
esac
node_real=$(real_program "$node_found") ||
  could_not_run "node on PATH, $node_found, is a link the script cannot follow. It leads nowhere or through more than 40 links, or readlink, which the script needs to read a link, is not on PATH, is a link itself, or is inside the checkout or the folder for the result"
outside "$node_real" ||
  could_not_run "node on PATH, $node_found, is the program $node_real, which is inside the checkout or the folder for the result"
node_bin=$(cd / && "$node_found" -p process.execPath) ||
  could_not_run "node on PATH, $node_found, did not say where its program is. A version manager shim needs a node version set for the root folder, where the script asks it"
case $node_bin in
  /*) ;;
  *) could_not_run "node on PATH did not say where its program is" ;;
esac
outside "$node_bin" || could_not_run "node runs the program $node_bin, which is inside the checkout or the folder for the result"

# Every other program is found once, and its real path, read by node, must be outside both folders.
# So a link from an outside folder into the checkout, such as one a setup step like npm link makes,
# is refused. It runs by the path PATH gave, which leads to that same file, so a program that reads
# the name it was run by, such as BusyBox, still works. A shell builtin of the name runs no file.
find_program() {
  found=$(command -v "$1") || could_not_run "$1 must be on PATH"
  case $found in
    /*) ;;
    *) return 0 ;;
  esac
  found_real=$(cd / && "$node_bin" -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$found") ||
    could_not_run "$1 on PATH, $found, is not a program file"
  outside "$found_real" ||
    could_not_run "$1 on PATH, $found, is the program $found_real, which is inside the checkout or the folder for the result"
}
find_program git
git_bin=$found
find_program mkdir
mkdir_bin=$found
find_program grep
grep_bin=$found
find_program cat
cat_bin=$found
find_program sleep
sleep_bin=$found

# Every git this script runs reads no settings from the home folder, where a job that shares the
# host could leave a filter program, starts no fsmonitor or hook program and no fetch, and reads
# each object as stored, so no replace ref in the clone makes it read one object as another.
checkout_crlf=
checkout_eol=
run_git() {
  [ -z "$checkout_crlf" ] || set -- -c "core.autocrlf=$checkout_crlf" "$@"
  [ -z "$checkout_eol" ] || set -- -c "core.eol=$checkout_eol" "$@"
  HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=none GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 \
    "$git_bin" -c core.fsmonitor= -c core.hooksPath=/dev/null -c hook.post-index-change.enabled=false \
      -c filter.lfs.process= -c filter.lfs.clean= -c filter.lfs.required=false "$@"
}

# The checkout: the top of a full clone, not shallow or sparse, at the head commit, with nothing
# changed and nothing ignored in it. usabl check reads guarded files from the checkout, so it must
# hold exactly the head commit's files. git status trusts what it recorded at checkout, so step 4
# also reads every file again.
top=$(run_git rev-parse --show-toplevel) ||
  could_not_run "git cannot read the checkout in $here. If git says its owner is not you, run the script as the user that owns the clone, or add the folder to safe.directory in git's system config: the script reads no git settings from the home folder"
[ "$top" = "$here" ] || could_not_run "run it at the top of the checkout, $top, not in $here"

format=$(run_git rev-parse --show-object-format 2>/dev/null) ||
  could_not_run "git could not say which hash this repository uses. usabl needs git 2.30 or later"
case $format in
  sha1) id_length=40 ;;
  sha256) id_length=64 ;;
  *) could_not_run "this repository uses the hash $format, which this script does not know" ;;
esac
# A value of the other length is no commit id in this repository, so git would read it as a name.
for id_input in "$base" "$head" "$trusted"; do
  if is_commit_id "$id_input" && [ "${#id_input}" -ne "$id_length" ]; then
    could_not_run "$id_input must be a full commit id of $id_length characters, the length of this repository's hash, $format. git reads a value of the other length as a tag or a branch name"
  fi
done

shallow=$(run_git rev-parse --is-shallow-repository 2>/dev/null) || could_not_run "git could not say whether this clone is shallow. usabl needs git 2.30 or later"
[ "$shallow" = false ] || could_not_run "this clone is shallow, so usabl cannot read the history it compares. Clone with full history, or run git fetch --unshallow first"

sparse=$(run_git config --type=bool --get core.sparseCheckout 2>/dev/null)
case $? in
  0) [ "$sparse" = false ] || could_not_run "this checkout is sparse, so files of the head commit may be missing from it, and usabl check reads guarded files from the checkout. Run it in a full checkout, or run git sparse-checkout disable first" ;;
  1) ;;
  *) could_not_run "git could not read core.sparseCheckout" ;;
esac
tracked=$(run_git ls-files -v) || could_not_run "git could not list the files in the checkout"
case $newline$tracked in
  *"$newline"[!H]*)
    could_not_run "a file in the checkout has a mark that keeps git from comparing it with the head commit, such as skip-worktree or assume-unchanged, so the file on disk may not be the head's. Run it in a fresh clone"
    ;;
esac

at=$(run_git rev-parse --verify --quiet --end-of-options 'HEAD^{commit}') || could_not_run "the checkout has no commit checked out"
[ "$at" = "$head" ] || could_not_run "the checkout is at $at, not at the head commit $head"

# Read only the two line-ending settings. No include or filter program runs here.
line_setting() {
  # Keep the final newline so an explicitly empty value differs from a missing key.
  if value=$("$git_bin" config --no-includes --get "$1" && printf '.'); then
    value=${value%"${newline}."}
    case "$1:$value" in
      core.autocrlf:true|core.autocrlf:false|core.autocrlf:input|core.eol:lf|core.eol:crlf|core.eol:native)
        printf '%s' "$value" ;;
      *) return 2 ;;
    esac
  else
    [ "$?" = 1 ]
  fi
}
checkout_crlf=$(line_setting core.autocrlf) || could_not_run "git could not read core.autocrlf"
checkout_eol=$(line_setting core.eol) || could_not_run "git could not read core.eol"

# Check the configuration of every populated submodule before Git compares working files.
# The index lists the submodule paths and their commits even when .gitmodules does not name them.
checkouts=$(
  cd / || exit 1
  HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=none GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 \
    "$node_bin" - "$git_bin" "$here" "$head" <<'NODE'
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const [, , git, root, head] = process.argv;
const pending = [[root, head]];
const checked = [];
const seen = new Set();
const gitlink = Buffer.from('160000 ');
const decoder = new TextDecoder('utf-8', { fatal: true });
function read(repo, args) {
  return spawnSync(git, ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: repo, maxBuffer: Infinity });
}
function shown(repo) {
  return JSON.stringify(path.relative(root, repo)).replace(/[^\x20-\x7e]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
function check(repo) {
  const where = repo === root ? 'the clone' : 'submodule ' + shown(repo);
  const top = read(repo, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || decoder.decode(top.stdout).replace(/\n$/, '') !== repo) {
    throw new Error('could not confirm the working directory of ' + where);
  }
  const config = read(repo, ['config', '--includes', '--show-scope', '--name-only', '-z', '--get-regexp', '^filter\\.']);
  if (config.status !== 0 && config.status !== 1) throw new Error('could not read filter settings for ' + where);
  const fields = config.stdout.toString('utf8').split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'local' || fields[i] === 'worktree') {
      throw new Error(where + " defines a Git filter. Install custom filters in the administrator's system configuration");
    }
  }

  const index = read(repo, ['ls-files', '--stage', '-z']);
  if (index.status !== 0) throw new Error('could not list the index for ' + where);
  const data = index.stdout;
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0, start);
    if (end < 0) throw new Error('could not read the index for ' + where);
    const entry = data.subarray(start, end);
    start = end + 1;
    if (!entry.subarray(0, gitlink.length).equals(gitlink)) continue;
    const tab = entry.indexOf(9);
    if (tab < 0) throw new Error('could not read a submodule path in ' + where);
    const child = path.join(repo, decoder.decode(entry.subarray(tab + 1)));
    const stat = fs.lstatSync(child, { throwIfNoEntry: false });
    if (!stat) throw new Error('the submodule directory is missing: ' + shown(child));
    if (!stat.isDirectory() || fs.realpathSync(child) !== child) {
      throw new Error('the submodule path does not name its own directory: ' + shown(child));
    }
    if (fs.lstatSync(path.join(child, '.git'), { throwIfNoEntry: false })) {
      const record = /^160000 ([0-9a-f]+) 0$/.exec(entry.subarray(0, tab).toString('ascii'));
      if (!record) throw new Error('could not read the recorded submodule commit in ' + where);
      pending.push([child, record[1]]);
    } else if (fs.readdirSync(child).length) {
      throw new Error('a nonempty submodule directory has no Git checkout in ' + where);
    }
  }
}
try {
  while (pending.length) {
    const [repo, commit] = pending.pop();
    if (!seen.has(repo)) {
      seen.add(repo);
      check(repo);
      checked.push([repo, commit]);
    }
  }
  process.stdout.write(JSON.stringify(checked));
} catch (error) {
  console.error(error.code ? 'could not read a submodule directory' : error.message);
  process.exitCode = 1;
}
NODE
) || could_not_run "could not verify the checkout's Git configuration"

# Check the index and untracked files separately. A tracked file on disk may hold the
# content of a committed LFS pointer. Step 4 verifies it against the pointer.
run_git diff-index --cached --quiet --ignore-submodules=dirty "$head" -- || could_not_run "the checkout has staged changes"
changes=$(run_git ls-files --others --exclude-standard) || could_not_run "git could not list untracked files"
[ -z "$changes" ] || could_not_run "the checkout has changes git does not ignore: an untracked file"
ignored=$(run_git ls-files --others --ignored --exclude-standard) || could_not_run "git could not list ignored files"
[ -z "$ignored" ] || could_not_run "the checkout holds a file git ignores. Use a fresh clone and keep build output elsewhere"

# 3. The trusted ref names a commit, and the base is that commit. git reads a full ref name that
# does not exist as a tag of the same name, so a ref name must be a ref of exactly that name. usabl
# reads policy at the base. On GitHub the base is the target branch's tip, and the change's author
# cannot choose it. An older commit, such as the merge base, could miss a policy change made since.
if is_commit_id "$trusted"; then
  trusted_object=$trusted
else
  trusted_object=$(run_git show-ref --verify --hash "$trusted" 2>/dev/null) ||
    could_not_run "the trusted ref $trusted names no commit in this clone: there is no ref of that exact name. Fetch the protected branch from the server first"
fi
trusted_commit=$(run_git rev-parse --verify --quiet --end-of-options "$trusted_object^{commit}") ||
  could_not_run "the trusted ref $trusted names no commit in this clone. Fetch the protected branch from the server first"
run_git rev-parse --verify --quiet --end-of-options "$base^{commit}" > /dev/null ||
  could_not_run "the base commit $base is not in this clone. Fetch it first"
[ "$base" = "$trusted_commit" ] ||
  could_not_run "the base commit $base is not the commit the trusted ref $trusted names, $trusted_commit. usabl reads policy at the base, so give the trusted ref's commit as the base, never the merge base: an older commit could miss a policy change made since"
printf 'usabl gate: judging head %s against base %s, on the trusted ref %s\n' "$head" "$base" "$trusted"

# 4. The engine is outside the checkout, so nothing the change commits, such as a node_modules
# folder, is code the engine loads.
engine_real=$(cd -P "$engine" 2>/dev/null && pwd -P) || could_not_run "the engine folder $engine does not exist"
case $engine_real/ in
  "$here"/*) could_not_run "the engine is inside the checkout, so the change could choose the code that judges it. Build the engine in a folder outside the checkout" ;;
esac
cli=$engine_real/dist/cli.js
[ -f "$cli" ] || could_not_run "the engine folder $engine has no dist/cli.js. Build the engine with npm run build"

# The folder for the result is outside the checkout too, as step 2 checked. Every file written
# inside the checkout would read as part of the change.
[ -f "$archive" ] || could_not_run "the build archive $archive is not a file"
"$mkdir_bin" "$out" 2>/dev/null || could_not_run "could not make the folder for the result, $out. It must not exist yet, and the folder that holds it must"

# Compare every populated checkout with its recorded commit using a fresh index.
# A parent Git diff cannot verify a hydrated LFS file inside a submodule.
printf '%s\n' "$checkouts" > "$out/head-checkouts" || could_not_run "could not write the checkout list"
differs=$(cd "$out" && "$node_bin" - "$here" "$git_bin" <<'NODE'
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const path = require("node:path");
const [, , root, git] = process.argv;
const index = path.resolve("head.index");
const environment = { ...process.env, HOME: "/dev/null", XDG_CONFIG_HOME: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
const settings = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "hook.post-index-change.enabled=false",
  "-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false"];
const decoder = new TextDecoder("utf-8", { fatal: true });
let mismatchCount = 0;
function noteMismatch(name, reason = "") {
  mismatchCount++;
  if (mismatchCount <= 10) {
    const text = JSON.stringify(name) + reason;
    console.log("      " + text.replace(/[^\x20-\x7e]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
  }
}
function readGit(repo, ...args) {
  return execFileSync(git, [...settings, ...args], { cwd: repo, env: environment, encoding: "utf8", maxBuffer: Infinity });
}
function checkoutSettings(repo) {
  const args = [];
  for (const [key, allowed] of [["core.autocrlf", ["true", "false", "input"]], ["core.eol", ["lf", "crlf", "native"]]]) {
    // Read only these data values from the complete config. Every compare below excludes home filters.
    const value = spawnSync(git, ["config", "--no-includes", "--get", key], { cwd: repo, encoding: "utf8" });
    if (value.status === 1) continue;
    const text = value.stdout.replace(/\n$/, "");
    if (value.status !== 0 || !allowed.includes(text)) throw new Error("could not read " + key);
    args.push("-c", key + "=" + text);
  }
  return args;
}
async function matchesPointer(repo, oid, name) {
  const blobSize = Number(readGit(repo, "cat-file", "-s", oid));
  if (blobSize >= 1024) return false;
  const pointer = readGit(repo, "cat-file", "blob", oid);
  if (pointer.startsWith("version https://git-lfs.github.com/spec/v1\n") && /^ext-/m.test(pointer)) return "unsupported LFS extension";
  const match = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]*)\n?$/.exec(pointer);
  if (!match || match[0] !== pointer) return false;
  const file = path.join(repo, name);
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.size !== BigInt(match[2])) return false;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) hash.update(chunk);
  return hash.digest("hex") === match[1];
}
async function verify(repo, commit) {
  const prefix = path.relative(root, repo);
  if (prefix) {
    const current = readGit(repo, "rev-parse", "--verify", "HEAD^{commit}").trimEnd();
    const staged = readGit(repo, "diff-index", "--cached", "--name-only", "-z", "--ignore-submodules=dirty", commit, "--");
    const untracked = readGit(repo, "ls-files", "--others", "-z");
    if (current !== commit || staged || untracked) {
      noteMismatch(prefix, " (submodule commit, index or untracked files differ)");
      return;
    }
  }
  const options = [...settings, ...checkoutSettings(repo), "-c", "core.sparseCheckout=false"];
  const compare = (...args) => execFileSync(git, [...options, ...args],
    { cwd: repo, env: { ...environment, GIT_INDEX_FILE: index }, maxBuffer: Infinity });
  try {
    compare("read-tree", commit);
    compare("update-index", "-q", "--refresh");
    const raw = compare("diff-files", "--raw", "--no-abbrev", "-z", "--ignore-submodules=all");
    const fields = decoder.decode(raw).split("\0");
    if (fields.pop() !== "" || fields.length % 2) throw new Error("invalid git output");
    for (let i = 0; i < fields.length; i += 2) {
      const header = /^:(\d{6}) (\d{6}) ([0-9a-f]+) [0-9a-f]+ [A-Z]$/.exec(fields[i]);
      if (!header) throw new Error("invalid git entry");
      const [, before, after, oid] = header;
      const name = fields[i + 1];
      let reason = "";
      if (before === after && (before === "100644" || before === "100755")) {
        const match = await matchesPointer(repo, oid, name);
        if (match === true) continue;
        if (typeof match === "string") {
          reason = " (" + match + ")";
        } else {
          const filter = readGit(repo, "check-attr", "--cached", "-z", "filter", "--", name).split("\0")[2];
          if (filter && !["unset", "unspecified", "lfs"].includes(filter)) {
            reason = " (filter " + JSON.stringify(filter) + " must be installed in the system configuration)";
          }
        }
      }
      noteMismatch(path.join(prefix, name), reason);
    }
  } finally {
    fs.rmSync(index, { force: true });
  }
}
async function main() {
  const checkouts = JSON.parse(fs.readFileSync("head-checkouts", "utf8"));
  fs.unlinkSync("head-checkouts");
  for (const [repo, commit] of checkouts) await verify(repo, commit);
  if (mismatchCount > 10) console.log("      and " + (mismatchCount - 10) + " more");
}
main().catch(() => { process.exitCode = 1; });
NODE
) || could_not_run "could not verify the tracked files against their recorded commits"
[ -z "$differs" ] ||
  could_not_run "a file in the checkout is not the head commit's file, though git status can read clean. Check its content, mode, LFS pointer size and SHA-256, or the administrator's filter settings" "$differs"

# 5. The build archive matches the digest the build job gave, when it gave one. The digest of the
# archive this script reads is what the Result records, so the verdict names the bytes it judged.
digest=$(cd "$out" && "$node_bin" -e '
const hash = require("node:crypto").createHash("sha256");
require("node:fs").createReadStream(process.argv[1])
  .on("error", () => process.exit(1))
  .on("data", (chunk) => hash.update(chunk))
  .on("end", () => process.stdout.write(hash.digest("hex")));
' "$archive") || could_not_run "could not read the build archive $archive"
if [ -n "$expected_digest" ] && [ "$digest" != "$expected_digest" ]; then
  could_not_run "the build archive does not match USABL_BUILD_SHA256, the digest the build job gave, so it may not be the build that job made"
fi
USABL_BUILD_DIGEST=$digest
export USABL_BUILD_DIGEST

# 6. Unpack the build: regular files and folders only, no absolute path, no .. part, into a new
# folder, within usabl's size bounds.
(cd "$out" && "$node_bin" "$cli" extract-build --archive "$archive" --into "$out/build") ||
  could_not_run "usabl extract-build refused the build archive. Its reason is above"

# 7. Serve the build on the origin of appBaseUrl in usabl.config.json at the base commit. The
# server binds only a loopback host with an explicit port, so the change cannot move the judge to
# a server of its own.
"$node_bin" "$cli" serve-build --dir "$out/build" --trusted-ref "$base" > "$out/serve.log" 2>&1 &
server_pid=$!
tries=0
until "$grep_bin" -q 'usabl: serving' "$out/serve.log" 2>/dev/null; do
  if ! kill -0 "$server_pid" 2>/dev/null || [ "$tries" -ge 60 ]; then
    "$cat_bin" "$out/serve.log" >&2
    could_not_run "the build server did not start. Its log is above"
  fi
  tries=$((tries + 1))
  "$sleep_bin" 1
done

# 8. The judge. The trusted ref is the base commit, so the change cannot rewrite the policy it is
# judged by. The browser reaches only the trusted origins, with Chromium's sandbox on.
code=0
"$node_bin" "$cli" check --ci --trusted-ref "$base" --isolated-browser --json > "$out/usabl-result.json" || code=$?

# 9. Stop the build server.
stop_server

# 10. Check the Result before anything reads it: the schema, an exit code that matches the process,
# the isolated browser, the build digest, and the list of guarded paths. Node builtins only, run
# outside the checkout. The answer is hold or clear, and with hold, the paths usabl named.
answer=$(cd "$out" && USABL_EXIT=$code USABL_RESULT="$out/usabl-result.json" "$node_bin" <<'NODE'
const fs = require('node:fs');
const refuse = (why) => {
  process.stderr.write('usabl gate: the Result is not valid: ' + why + '\n');
  process.exit(1);
};
let result;
try {
  result = JSON.parse(fs.readFileSync(process.env.USABL_RESULT, 'utf8'));
} catch {
  refuse('it is missing or is not JSON');
}
if (result === null || typeof result !== 'object') refuse('it is not a JSON object');
const capturedExit = Number(process.env.USABL_EXIT);
if (result.schemaVersion !== 'usabl.result.v1') refuse('it has an unsupported schema');
if (!Number.isInteger(result.exitCode)) refuse('it has no integer exit code');
if (!Number.isInteger(capturedExit) || result.exitCode !== capturedExit) refuse('its exit code does not match the exit code of usabl check');
if (result.accessibilityExitCode === 2) refuse('its accessibilityExitCode is 2, which usabl never writes');
const judge = result.judge;
if (judge === null || typeof judge !== 'object' || judge.isolatedBrowser !== true) refuse('the Result does not record the isolated browser');
if (judge.buildDigest !== process.env.USABL_BUILD_DIGEST) refuse('the Result does not record the digest of the build this script read');
const guarded = result.dirtyGuardedPaths;
if (!Array.isArray(guarded) || !guarded.every((path) => typeof path === 'string')) refuse('it has no list of guarded paths');
if (result.verdict !== 'approval_required') {
  process.stdout.write('clear');
  process.exit(0);
}
// Each path as a JSON string of printable ASCII, so a name with a control or bidirectional
// character prints as an escape, never as itself.
const shown = (path) => '      ' + JSON.stringify(path).replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const lines = guarded.slice(0, 50).map(shown);
if (guarded.length > 50) lines.push('      and ' + (guarded.length - 50) + ' more, in dirtyGuardedPaths in usabl-result.json');
if (guarded.length === 0) lines.push('      none named; the usabl report says why');
process.stdout.write(['hold', ...lines].join('\n'));
NODE
) || could_not_run "the judge produced no valid Result, so there is no usabl report. The reason is above"
policy=${answer%%"$newline"*}
guarded_lines=${answer#"$policy"}
guarded_lines=${guarded_lines#"$newline"}
case $policy in
  hold | clear) ;;
  *) could_not_run "the check of the Result gave no policy answer, so the script cannot tell whether a guarded file changed" ;;
esac

enforce_exit=0
(cd "$out" && "$node_bin" "$cli" enforce accessibility < "$out/usabl-result.json") || enforce_exit=$?

# 11. The report a pull request comment would carry, with the noise budget from the config at the
# base commit. A base with no config gets the default budget. Page text in it is scrubbed.
run_git cat-file blob "$base:usabl.config.json" > "$out/base-usabl.config.json" 2>/dev/null || :
(cd "$out" && "$node_bin" "$cli" comment --config "$out/base-usabl.config.json" < "$out/usabl-result.json" > "$out/usabl-comment.md") || :
report=no
if [ -s "$out/usabl-comment.md" ] && "$grep_bin" -q -F '<!-- usabl-report -->' "$out/usabl-comment.md"; then
  report=yes
  printf 'usabl report, also in %s:\n\n' "$out/usabl-comment.md"
  "$cat_bin" "$out/usabl-comment.md"
  printf '\n'
fi

# 12. Decide. Accessibility first, then the report, then policy, so exit 2 always means
# accessibility passed. With a guarded change, it names the paths usabl decided from, so a team can
# check each one against its code owner rules.
guarded_also() {
  if [ "$policy" = hold ]; then
    printf '  - a guarded file changed too, or the requirements could not be loaded, so a code owner must also approve this change. usabl names these paths:\n%s\n' "$guarded_lines"
  fi
}
case $enforce_exit in
  0)
    [ "$report" = yes ] || could_not_run "the usabl report did not render. Its reason is above"
    # Check commits independently of the scan and retain the byte check on the checkout.
    # The trusted engine reads requirements as data. It never applies the head's policy.
    refs_exit=0
    refs_answer=$("$node_bin" "$cli" enforce policy-refs --trusted-ref "$base" < "$out/usabl-result.json") || refs_exit=$?
    case "$refs_exit:$refs_answer" in
      0:clear) ;;
      2:hold)
        [ "$policy" = hold ] || could_not_run "the policy check named a change the scan did not report"
        ;;
      3:broken)
        printf 'usabl gate: block (exit 3). Fix the changed requirements. Approval cannot clear this failure.\n'
        exit 3
        ;;
      *) could_not_run "the policy check could not compare this head with the trusted base" ;;
    esac
    if [ "$refs_exit" = 2 ]; then
      printf 'usabl gate: block (exit 2). Accessibility passes, but a code owner must approve this change.\n'
      printf '  - usabl names these paths:\n%s\n' "$guarded_lines"
      printf '  - this script cannot see approvals. Let exit 2 through only as "When you may let exit 2 through" in docs/guides/ci-gate.md says, and only when a code owner rule covers each path above\n'
      exit 2
    fi
    printf 'usabl gate: pass. Accessibility and policy both pass for this head.\n'
    exit 0
    ;;
  1)
    printf 'usabl gate: block (exit 1). The accessibility verdict is fail.\n'
    printf '  - this change adds accessibility barriers; the usabl report lists them\n'
    guarded_also
    exit 1
    ;;
  3)
    printf 'usabl gate: block (exit 3). The accessibility verdict is fail.\n'
    printf '  - usabl could not check or decide all of this change; the usabl report says what is left\n'
    guarded_also
    exit 3
    ;;
  *)
    could_not_run "the usabl run reached no accessibility verdict; the usabl report says why"
    ;;
esac
```

<!-- usabl-gate.sh ends -->

## What has been proven

The pin fill, the port read, the branch read, and the printed steps are covered by unit
tests. The package smoke test installs the packed usabl and runs `install --ci` from it, and
checks that the written pin matches the build record. The gate an earlier 0.3.0 build wrote
ran with no hand edits on a GitHub runner for a fixture app, and its engine and build jobs
passed. The changes since then (the branch in each trigger, the guard for a repository
named usabl, the line the Enforce accessibility step prints, and the time limit on each job) are
covered by unit tests and have not yet run on a GitHub runner. The tests run the
`usabl-required` step from the generated text with each job failed or cancelled, and it blocks
on every one. GitHub's documentation says it cancels a job at its limit; that has not yet been
watched on a runner, and `usabl-required` blocks on a failed job too. Reading a limit from a
repository variable, and the tests that turn away a value that is not a whole number from 1 to
360, have not run on a runner either. The unit tests check them against the rules GitHub
documents for expressions.

`ci/usabl-gate.sh` is covered by tests that run it with `sh` on scratch git repositories, against
an engine bundled from the source. They give exit 0 for a change with no UI file, from variables
and from arguments, exit 2 for a guarded change, exit 3 for a UI file no screen covers, and exit 4
for a base commit not in the clone, a trusted ref that names no commit, a shallow clone, a missing
input, a checkout not at the head, a base that is not the trusted ref's commit, a short trusted
ref name, a trusted ref with a character a branch name cannot hold, a checkout with an untracked
file, an engine inside the checkout (which never runs), a result folder inside the checkout or one
that exists, a build that does not match its digest, an archive `usabl extract-build` refuses, a
build server that does not start, an engine that writes no Result or half of one, and a Result
that does not record the isolated browser or gives no policy answer. Four cases that once passed
now exit 4: a program the change commits in a folder on `PATH` (it never runs), a tag named like
the trusted ref when the ref is absent, the merge base given as the base (the same change exits 2
with the trusted ref's commit as the base), and a sparse checkout that leaves out a guarded folder
the change adds (the same change exits 2 in a full checkout). Tests also give exit 4, with no
planted program run, for a relative or empty `PATH` entry, a `PATH` entry that reaches the
checkout through a link or lies in the folder for the result, `git` and `node` in the checkout, a
run outside the top of the checkout, a commit id of the other hash's length, a file marked
skip-worktree or assume-unchanged, and a file git ignores. Other tests show that a version manager
shim cannot pick a node from the checkout, that a git filter program in the home folder does not
run, and that a shell function from the environment does not run in place of a command under
bash. Cases that the clean environment and the check of each program closed, each one an exit 0 or
a wrong exit code before: a library the change commits, loaded through an empty `LD_LIBRARY_PATH`
entry by a CI tool built for the test, never loads, and the run gives exit 3, its honest code; a
module the change commits, preloaded by name through `NODE_OPTIONS` with `NODE_PATH` set, never
loads, and the run gives exit 3; a function named `exit` from the environment under `bash`, and
`SHELLOPTS` with `errexit`, each give exit 3; a `GIT_INDEX_FILE` the job set no longer reaches the
script's git, so the run gives exit 0; and `mkdir` or `node` on `PATH` as a link from an outside
folder into the checkout exits 4 and never runs. Tests also give exit 4 for a run from standard
input (a file named `sh` in the checkout never runs), a `USABL_GATE_PID` the job set, a `HOME`
inside the checkout, a relative `TMPDIR`, an empty `TMPDIR` or `PLAYWRIGHT_BROWSERS_PATH`, and a
`PLAYWRIGHT_BROWSERS_PATH` that is relative, inside the checkout, inside the folder for the
result, or leads into the checkout through a link. More cases that once gave exit 0 now exit 4:
an empty `HOME`, with which a file the change commits at Playwright's browser path ran as the
browser and swapped the engine (it never runs now); a replace ref the clone fetched, which made
the checkout write a guarded file's trusted bytes while git status read clean; and a guarded file
changed after checkout in a clone that does not trust ctime, which git status also read as clean.
Both of the last two name the file, and a test checks that at most ten files are named, each as
an escaped JSON string. The line-ending tests cover a clean text file and one with an edited line. A stand-in Chromium that only
`PLAYWRIGHT_BROWSERS_PATH` holds now runs. A new real-browser test runs that layout, Playwright's
own image, with Chromium and expects exit 1; it has not run yet. Exit 2
names each guarded path usabl decided from, including a requirements file that only the
`requirements` key guards. The `SHELLOPTS` cases `onecmd` and `noexec` under bash, and tracing
with a `PS4` that runs a command, are not closed, as the sections above say. A real-browser test
runs it on the self-gate screen for exit 0 (verified) and on the same screen with a field's label
taken away for exit 1 (a regression). The script passes
shellcheck as POSIX sh, and a test checks that the copy in this guide is the file. It has not run
on any hosted CI, GitHub's included, and not under dash, BusyBox ash, or macOS. In the example
above, the tests run the script with `sh` and the inputs the way the last block does, without the
`env -u` part; the build job and the engine build have not been run as written.
