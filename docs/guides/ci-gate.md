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
- The history workflow's `history-append` job needs `contents: write`. If you cannot grant
  it, leave `usabl-history.yml` out; every run then says tracking is off. The `overdue-debt`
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
