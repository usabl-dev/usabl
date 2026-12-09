# Set up the CI gate

`usabl install --ci` writes two GitHub Actions workflows into your app:

- `.github/workflows/usabl-gate.yml`, the pull request gate. Its `usabl-required` job is
  the check to require on your protected branch.
- `.github/workflows/usabl-history.yml`, which scans your default branch after each merge
  and once a day and records what it saw on a `usabl/history` branch.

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
    `--docs-ci`) refuses to update the file. On each usabl upgrade, move the file aside, run
    the command so it writes the new draft, add the token lines back to the same steps, and
    review the difference before you commit it.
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

`history-scan` gets more than the judge because it installs the app, starts it, and scans in
one job, where the gate splits that work between `build-app` and `usabl-scan`.

A job that hits its limit never reads as a pass. GitHub cancels it. `usabl-required` runs
whatever happened before it, and it passes only when every job has the exact result it
expects, so it blocks and names the job, for example
`the usabl-scan job was cancelled on this pull_request event, and it must be success`. If
`usabl-required` itself runs out of time, its check is not a success, which blocks too. When
the judge runs out of time there may be no usabl comment; read the `usabl-scan` log. When
`history-scan` runs out of time, `history-append` is skipped and no record is written.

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
- On each usabl upgrade, move the file aside and run the command so it writes the new draft.
  Put your edit back, check that the engine pin is the commit you chose (the new draft takes
  the commit this usabl was built from), and review the difference before you commit it.

## Settings you may need

- `USABL_APP_BUILD_COMMAND` and `USABL_APP_BUILD_DIR`, repository variables, when your app
  does not build with `npm run build` into `dist`.
- The history workflow's `history-append` job needs `contents: write`. If you cannot grant
  it, leave `usabl-history.yml` out; every run then says tracking is off.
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
| Base commit              | `USABL_BASE`          | `--base`         | The full commit id the change is compared against, such as the tip of the target branch when the run started.  |
| Head commit              | `USABL_HEAD`          | `--head`         | The full commit id under test. The checkout must be at this commit.                                              |
| Trusted ref              | `USABL_TRUSTED_REF`   | `--trusted-ref`  | The protected target branch as your CI fetched it from the server, such as `refs/remotes/origin/main`.          |
| Engine                   | `USABL_ENGINE`        | `--engine`       | The absolute path of a usabl engine folder built from a commit you pin, outside the checkout.                    |
| Build                    | `USABL_BUILD_ARCHIVE` | `--build`        | The absolute path of a tar archive of the head's build output, made by a job that holds no secret.              |
| Where to put the result  | `USABL_OUT`           | `--out`          | The absolute path of a new folder outside the checkout. The script makes it and refuses one that exists.         |
| Build digest (optional)  | `USABL_BUILD_SHA256`  | `--build-sha256` | The sha256 of the build archive, as the build job computed it. When set, the archive must match it.              |

What each input means for the judge:

- **The checkout.** The script runs at the top of a full clone, not a shallow one, with the head
  commit checked out and nothing changed in it: no edited file and no untracked file. Files git
  ignores are fine. The clone must hold the base commit and the trusted ref. With submodules,
  clone each one with full history, as the GitHub judge does. Node.js 22 and git 2.30 or later
  must be on `PATH`, and neither may come from a folder inside the checkout.
- **The base commit.** usabl reads `usabl.config.json`, the requirements, the evidence floor,
  the waivers, and `appBaseUrl` at this commit, never from the head. The change is every file
  that differs between the head and the commit the head shares with the base, which is what a
  pull request shows. Write it as 40 or 64 lowercase hex characters.
- **The trusted ref.** It tells the script which commits it may read policy from: the base must
  be the commit the trusted ref names, or a commit before it on that branch. Write it as a full
  ref name that starts with `refs/`, or as a full commit id. A short name such as `origin/main` is
  refused, because git reads a tag or a local branch of that name first, and either could name
  another commit.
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
| 2    | Accessibility passes, but a guarded file changed or the requirements could not be loaded, so a code owner must approve. The script cannot see that approval. | Block: the step fails           |
| 3    | Not covered. usabl could not check or decide all of this change.                                                                                                | Block: the step fails           |
| 4    | Could not run. An input is missing or wrong, the clone is shallow, a commit or the trusted ref is missing, the build or its server failed, or no valid Result. | Could not run: the step fails   |

Any exit other than 0 must fail the step. A wrong guess is never a pass: when the script cannot
find the base commit or the trusted ref, or cannot confirm the base is on the trusted ref, it
exits 4. When accessibility fails and a guarded file changed too, it exits 1 or 3, never 2, so
exit 2 always means accessibility passed. These are the exit codes `usabl check` uses, with one
difference: `usabl check` exits 2 for a guarded change whatever the accessibility verdict is.

### What the script does, in order

Steps 5 to 10 are the steps of the GitHub judge, `usabl-scan`, in its order. Steps 1 to 4 check
what a GitHub runner and the pull request event give the judge. Steps 11 and 12 stand in for the
`gate-comment` and `usabl-required` jobs.

1. It checks every input. A missing or malformed one exits 4 before anything else runs.
2. It checks the checkout: the top of a full clone, at the head commit, with nothing changed,
   with `git` and `node` from outside it.
3. It checks the trusted ref names a commit, the base commit is in the clone, and the base is
   that commit or a commit before it.
4. It checks the engine and the folder for the result are outside the checkout, and makes that
   folder.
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
12. It reads the policy part of the verdict and prints one line for each thing that blocks.

### What the generic recipe loses

The GitHub gate does some things a generic CI cannot. Each one below says what is lost and what
to set up in your own CI to keep it.

- **Approval of a guarded change.** On GitHub, `usabl-policy` passes a guarded change only after
  a code owner who is not the author, and who has write access, approved the current head. The
  script cannot read approvals, so it exits 2. If your forge can require a code owner's approval
  for the guarded paths, you can let exit 2 through and rely on that approval. Never let exit 1,
  3, or 4 through.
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
- **Job isolation and checked artifacts.** On GitHub, the build runs in its own machine with no
  secret, no trusted job runs the change's code, and each job checks the engine and the build
  against a digest that only the job that made them could set. Here the script checks that the
  engine is outside the checkout, and checks the build's digest only when you pass one. So: build
  in a separate job with no secret and no write token. Never run the change's code in the job
  that runs the script: no install scripts, no build, no tests. Pass the build's sha256 to the
  judge by a channel the build job cannot write, if your CI has one. Share no cache with a job
  that runs the change's code.
- **The engine pin.** On GitHub, `usabl install --ci` writes the pin and `usabl doctor` reports a
  missing one. Here you write a full commit id into your pipeline by hand.
- **The Chromium sandbox setting.** The GitHub judge turns off an Ubuntu setting that stops the
  sandbox from starting. Here your runner must allow it.
- **Time limits.** Each GitHub job has a time limit. Set one on the job that runs the script, and
  make sure a step stopped at its limit counts as failed.
- **Debt history.** The history workflow is GitHub only. Without a `usabl/history` branch, every
  run says tracking is off.

### An example in plain shell steps

This example is plain shell. It names no CI and uses no CI feature. The words in angle brackets
come from your CI: most CIs give a job the target branch and both commits as variables, so check
the names in your CI's documentation. `$HOME` stands for any folder outside the checkout of your
repository.

The build job runs the change's code, so give it no secret. Pass the archive it makes to the
judge job the way your CI passes files between jobs:

```sh
npm ci --ignore-scripts
npm run build
tar --create --exclude=./.usabl --file "<artifacts folder>/usabl-app-build.tar" --directory dist .
```

The judge job runs no code from the change. Build the engine first, outside the checkout:

```sh
git clone --quiet https://github.com/usabl-dev/usabl.git "$HOME/usabl-engine"
git -C "$HOME/usabl-engine" checkout --quiet <a full commit id you trust>
(cd "$HOME/usabl-engine" && npm ci && npm run build && npm prune --omit=dev)
(cd "$HOME/usabl-engine" && node node_modules/playwright/cli.js install --with-deps chromium)
```

`--with-deps` installs system packages and needs root. If your runner has no root, use an image
that already has Chromium's libraries, and drop `--with-deps`.

Then, in a full clone of your repository at the head commit, fetch the target branch and run
the script:

```sh
git fetch --no-tags origin "+refs/heads/<target branch>:refs/remotes/origin/<target branch>"
USABL_BASE="<base commit id>" \
USABL_HEAD="<head commit id>" \
USABL_TRUSTED_REF="refs/remotes/origin/<target branch>" \
USABL_ENGINE="$HOME/usabl-engine" \
USABL_BUILD_ARCHIVE="<artifacts folder>/usabl-app-build.tar" \
USABL_OUT="$HOME/usabl-out" \
sh "$HOME/usabl-engine/ci/usabl-gate.sh"
```

The step fails unless the script exits 0. Keep `$HOME/usabl-out/usabl-comment.md` and
`$HOME/usabl-out/usabl-result.json` as the job's files, the way your CI keeps them.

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
#   2  block: accessibility passes, but a guarded file changed or the requirements could not be
#      loaded, so a code owner must approve. This script cannot see that approval.
#   3  block: not covered, usabl could not check or decide all of this change
#   4  could not run: nothing was judged
# Any exit other than 0 must fail the step. A wrong guess is never a pass: when the script cannot
# find or confirm an input, it exits 4. When accessibility fails and a guarded file changed too, it
# exits 1 or 3, never 2, so exit 2 always means accessibility passed.
#
# Inputs. Each is a plain environment variable or an argument, and an argument wins.
#   USABL_BASE           --base          The full commit id the change is compared against. usabl
#                                        reads its config and policy at this commit, never the head.
#   USABL_HEAD           --head          The full commit id under test. The checkout must be at it.
#   USABL_TRUSTED_REF    --trusted-ref   The protected branch as the CI fetched it from the server,
#                                        as a full ref name such as refs/remotes/origin/main, or a
#                                        full commit id. The base must be on it.
#   USABL_ENGINE         --engine        The absolute path of a usabl engine folder built from a
#                                        commit you pin, outside the checkout.
#   USABL_BUILD_ARCHIVE  --build         The absolute path of a tar archive of the head's build output.
#   USABL_OUT            --out           The absolute path of a new folder, outside the checkout, for
#                                        usabl-result.json and usabl-comment.md.
#   USABL_BUILD_SHA256   --build-sha256  Optional. The sha256 the build job gave for the archive.
#
# Run it at the top of a full clone, at the head commit, with nothing changed. It runs no code from
# the checkout. It prints no page text of its own: the report it prints is usabl's, scrubbed.
# See "Run the gate in another CI" in docs/guides/ci-gate.md.

set -u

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

# Exit 4 with the reason. Nothing was judged, so the step must not pass.
could_not_run() {
  printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' "$1" >&2
  exit 4
}

# A full commit id: exactly 40 or 64 lowercase hex characters. A shorter value can also be a branch
# name, which git would read as that branch.
is_commit_id() {
  case $1 in
    '' | *[!0123456789abcdef]*) return 1 ;;
  esac
  [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]
}

# True when the program $1 that PATH finds is in a folder outside $2. A program found in a folder
# inside the checkout would be code the change chose.
found_outside() {
  found=$(command -v "$1" 2>/dev/null) || return 1
  case $found in
    /*) ;;
    *) return 1 ;;
  esac
  found_dir=$(cd "$(dirname "$found")" 2>/dev/null && pwd -P) || return 1
  case $found_dir/ in
    "$2"/*) return 1 ;;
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

# 2. The checkout: the top of a full clone, at the head commit, with nothing changed, and git and
# node from outside it.
here=$(pwd -P) || could_not_run "it cannot read the folder it runs in"
found_outside git "$here" || could_not_run "git must be on PATH, in a folder outside the checkout"
found_outside node "$here" || could_not_run "node must be on PATH, in a folder outside the checkout"

top=$(git rev-parse --show-toplevel 2>/dev/null) || could_not_run "the folder it runs in, $here, is not in a git checkout"
[ "$top" = "$here" ] || could_not_run "run it at the top of the checkout, $top, not in $here"

shallow=$(git rev-parse --is-shallow-repository 2>/dev/null) || could_not_run "git could not say whether this clone is shallow. usabl needs git 2.30 or later"
[ "$shallow" = false ] || could_not_run "this clone is shallow, so usabl cannot read the history it compares. Clone with full history, or run git fetch --unshallow first"

at=$(git rev-parse --verify --quiet --end-of-options 'HEAD^{commit}') || could_not_run "the checkout has no commit checked out"
[ "$at" = "$head" ] || could_not_run "the checkout is at $at, not at the head commit $head"

changes=$(git -c core.fsmonitor=false status --porcelain --untracked-files=all 2>/dev/null) ||
  could_not_run "git could not list the changes in the checkout"
[ -z "$changes" ] ||
  could_not_run "the checkout has changes git does not ignore: an edited, staged, or untracked file. The judge reads the head commit as it is, so run it in a fresh clone and build the app elsewhere"

# 3. The trusted ref names a commit, the base commit is in the clone, and the base is that commit
# or a commit before it on that branch. usabl reads policy at the base, so a base the trusted
# branch never held could carry policy no one approved.
trusted_commit=$(git rev-parse --verify --quiet --end-of-options "$trusted^{commit}") ||
  could_not_run "the trusted ref $trusted names no commit in this clone. Fetch the protected branch from the server first"
git rev-parse --verify --quiet --end-of-options "$base^{commit}" > /dev/null ||
  could_not_run "the base commit $base is not in this clone. Fetch it first"
git merge-base --is-ancestor "$base" "$trusted_commit" 2>/dev/null ||
  could_not_run "the base commit $base is not on the trusted ref $trusted: it is neither the commit the trusted ref names nor a commit before it, so the policy at it is not trusted"
printf 'usabl gate: judging head %s against base %s, on the trusted ref %s\n' "$head" "$base" "$trusted"

# 4. The engine is outside the checkout, so nothing the change commits, such as a node_modules
# folder, is code the engine loads.
engine_real=$(cd "$engine" 2>/dev/null && pwd -P) || could_not_run "the engine folder $engine does not exist"
case $engine_real/ in
  "$here"/*) could_not_run "the engine is inside the checkout, so the change could choose the code that judges it. Build the engine in a folder outside the checkout" ;;
esac
cli=$engine_real/dist/cli.js
[ -f "$cli" ] || could_not_run "the engine folder $engine has no dist/cli.js. Build the engine with npm run build"

# The folder for the result is outside the checkout too. Every file written inside it would read
# as part of the change.
out_parent=$(cd "$(dirname "$out")" 2>/dev/null && pwd -P) || could_not_run "the folder that would hold $out does not exist"
case $out_parent/ in
  "$here"/*) could_not_run "the folder for the result is inside the checkout, where every file usabl writes would read as part of the change. Give a folder outside it, and copy the result in afterwards if your CI keeps files only from there" ;;
esac
[ -f "$archive" ] || could_not_run "the build archive $archive is not a file"
mkdir "$out" 2>/dev/null || could_not_run "could not make the folder for the result, $out. It must not exist yet, and the folder that holds it must"

# 5. The build archive matches the digest the build job gave, when it gave one. The digest of the
# archive this script reads is what the Result records, so the verdict names the bytes it judged.
digest=$(cd "$out" && node -e '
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
(cd "$out" && node "$cli" extract-build --archive "$archive" --into "$out/build") ||
  could_not_run "usabl extract-build refused the build archive. Its reason is above"

# 7. Serve the build on the origin of appBaseUrl in usabl.config.json at the base commit. The
# server binds only a loopback host with an explicit port, so the change cannot move the judge to
# a server of its own.
node "$cli" serve-build --dir "$out/build" --trusted-ref "$base" > "$out/serve.log" 2>&1 &
server_pid=$!
tries=0
until grep -q 'usabl: serving' "$out/serve.log" 2>/dev/null; do
  if ! kill -0 "$server_pid" 2>/dev/null || [ "$tries" -ge 60 ]; then
    cat "$out/serve.log" >&2
    could_not_run "the build server did not start. Its log is above"
  fi
  tries=$((tries + 1))
  sleep 1
done

# 8. The judge. The trusted ref is the base commit, so the change cannot rewrite the policy it is
# judged by. The browser reaches only the trusted origins, with Chromium's sandbox on.
code=0
node "$cli" check --ci --trusted-ref "$base" --isolated-browser --json > "$out/usabl-result.json" || code=$?

# 9. Stop the build server.
stop_server

# 10. Check the Result before anything reads it: the schema, an exit code that matches the process,
# the isolated browser, and the build digest. Node builtins only, run outside the checkout.
policy=$(cd "$out" && USABL_EXIT=$code USABL_RESULT="$out/usabl-result.json" node <<'NODE'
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
process.stdout.write(result.verdict === 'approval_required' ? 'hold' : 'clear');
NODE
) || could_not_run "the judge produced no valid Result, so there is no usabl report. The reason is above"

enforce_exit=0
(cd "$out" && node "$cli" enforce accessibility < "$out/usabl-result.json") || enforce_exit=$?

# 11. The report a pull request comment would carry, with the noise budget from the config at the
# base commit. A base with no config gets the default budget. Page text in it is scrubbed.
git cat-file blob "$base:usabl.config.json" > "$out/base-usabl.config.json" 2>/dev/null || :
(cd "$out" && node "$cli" comment --config "$out/base-usabl.config.json" < "$out/usabl-result.json" > "$out/usabl-comment.md") || :
report=no
if [ -s "$out/usabl-comment.md" ] && grep -q -F '<!-- usabl-report -->' "$out/usabl-comment.md"; then
  report=yes
  printf 'usabl report, also in %s:\n\n' "$out/usabl-comment.md"
  cat "$out/usabl-comment.md"
  printf '\n'
fi

# 12. Decide. Accessibility first, then the report, then policy, so exit 2 always means
# accessibility passed.
guarded_also() {
  if [ "$policy" = hold ]; then
    printf '  - a guarded file changed too, or the requirements could not be loaded, so a code owner must also approve this change\n'
  fi
}
case $enforce_exit in
  0)
    [ "$report" = yes ] || could_not_run "the usabl report did not render. Its reason is above"
    if [ "$policy" = hold ]; then
      printf 'usabl gate: block (exit 2). Accessibility passes, but a code owner must approve this change.\n'
      printf '  - a guarded file changed, or the requirements could not be loaded; the usabl report says which\n'
      printf '  - this script cannot see approvals. Let exit 2 through only where your forge requires a code owner to approve this change\n'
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
input, a checkout not at the head, a base not on the trusted ref, a short trusted ref name, a
checkout with an untracked file, an engine inside the checkout (which never runs), a result folder
inside the checkout or one that exists, a build that does not match its digest, and a Result that
does not record the isolated browser. A real-browser test runs it on the self-gate screen for exit 0
(verified) and on the same screen with a field's label taken away for exit 1 (a regression). The
script passes shellcheck as POSIX sh, and a test checks that the copy in this guide is the file. It
has not run on any hosted CI, GitHub's included. In the example above, the tests run the script
call the way the last block does; the build job and the engine build have not been run as written.
