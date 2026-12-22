# Adoption model

This guide describes how to try usabl 0.3.0, add checks to a project and
[contribute a change](#5-contribute). Start with the [installation instructions](../README.md#install).
Before you run `usabl baseline`, set `reachedWhen` for each screen that runs scripts.

The commands below use the local `usabl` executable. Use `npx usabl` in your
project after installing the package.

```
usabl init            scaffold policy drafts (usabl.config.json + usabl.routes.json)
usabl install <one>   set up one integration at a time, such as --overlay or --ci
usabl baseline        draft the accepted accessibility floor (.usabl-evidence.json)
usabl doctor          read-only health check across every wired surface
usabl check           run the local gate (this is the default command)
usabl floor prune     re-arm the floor by hand (removes and lowers counts; --unconfirmed); an escape hatch
usabl debt            list the remaining debt by screen and rule, with first-seen date, age, and trend
usabl debt ledger     days each accessibility barrier was open, fixed, or left the floor, and which way each count can be wrong
usabl drift routes    check the route manifest against the app router
```

Two more commands run only in the default-branch workflow that `usabl install --ci` writes:
`usabl history record` scans main and writes a history record, and `usabl history append` adds it
to the `usabl/history` branch.

`init` and `install` are separate generators. `init` writes policy files and wires
nothing. `install` wires exactly one integration per run and enables nothing on its
own. Only `check` mints a verdict.

---

## Brownfield onboarding, step by step

This is the ordered path for adding usabl to an existing app, with every human step
marked. New to the product, start with the [usabl walkthrough](usabl-walkthrough.html)
for the one-read overview, then follow the steps here. The funnel below explains why
each stage matters; this section is what a team actually types, in order.

### Phase 1: scaffold the policy (human)

1. (human) Start the app in a Git repository with Node.js 22 or later. Follow the
   [installation guide](../README.md#install) and run `npx usabl install --browser`
   from the app root. The generated CI workflow pins the engine to a commit.
2. (automatic, `usabl init`) Drafts `usabl.config.json` and `usabl.routes.json` from
   the working tree. It infers `appBaseUrl` from the Vite port and https setting, reads
   the app router for screens, and seeds the interface globs, the wide-impact globs, and
   the guarded-path list. It writes nothing else and refuses to overwrite either file
   without `--force`. In a monorepo, run `usabl init --app <dir>` for the app to check,
   such as `usabl init --app packages/web`; with no flag and more than one app, `init`
   lists the apps and writes nothing. When it finds no UI files it writes nothing, and
   when it derives no route it skips `usabl.routes.json` and says how to map screens by
   hand. If a `usabl.routes.json` already exists then, it refuses even with `--force`,
   writes nothing, and names the file to review or delete.
3. (human) Check the routes and globs. For each app screen that runs scripts, set
   `reachedWhen` to a control or message unique to the loaded screen.
   `init` reads JSX routes, data routers, route config arrays rendered through `map` (the
   PatternFly seed shape), lazy routes, and nested routes. Each route it cannot read, and
   each one it read on an assumption, is a `Review:` line with the file and line. Add
   those by hand. File-system routers, such as Next.js, are not read. Step 6 surfaces any
   screen that is still missing.
4. (human) Merge both files through a normal PR. They are guarded from then on: an edit
   that makes them diverge from the trusted ref forces an `approval_required` verdict
   until a code owner reviews it.

### Phase 2: first contact and fix the map (mostly automatic)

5. (human) Start the dev server, touch an interface file, and run `usabl check` (the
   default command). Mid-task, `usabl check --self-check` gives an advisory pass that
   never blocks.
6. (automatic) The engine maps the changed files to screens, scans them in a real
   browser, and reports. On a brownfield app expect two kinds of noise: real existing
   findings (verdict `regression`, because there is no floor yet) and coverage gaps
   (verdict `not_covered`) for changed files the route map does not know.
7. (human, `usabl drift routes`) Fix the map first, not the app. `drift routes`
   compares `usabl.routes.json` against the live router and lists the screens added or
   removed. Add the missing routes or manual surfaces, by hand or by re-running
   `usabl init --force`, until a typical change produces zero gaps. Each map edit is a
   guarded change, so it goes through PR review.

### Phase 3: baseline the floor (the key human decision)

8. (automatic, `usabl baseline`) Runs two full scans, one after the other, and drafts the
   accepted floor into `.usabl-evidence.json` as a reviewable working-tree diff. The floor
   holds only the barriers both scans found. Barriers only one scan found are listed as
   intermittent, by screen and rule, and are not recorded; see
   [Screens that show live data](#screens-that-show-live-data). It refuses when other
   guarded paths are dirty, when either scan crashed or had coverage gaps, or when nothing
   matched the interface globs. It also refuses, with exit 2, to write a screen id or element
   key with a URL parameter whose name looks like a credential, such as `token`, `session`, or
   `api_key` (and, in a screen id, `code` or `key`), in the query, the fragment, or a path
   parameter. The message names the field, the screen without its URL parameters, and the
   word that matched, never the value, and says what to change. A floor that already holds
   such an identity blocks every later baseline until that entry is removed or renamed. For a
   screen id, rename it in `usabl.config.json` and replace the old id in
   `.usabl-evidence.json` in the same change, so its debt is kept. For an element key carried
   from the old floor, declare `reachedWhen` for its screen, or delete that one entry from
   `.usabl-evidence.json` by hand, which only makes the gate stricter. The floor is a guarded
   file, so a code owner reviews that change. See
   [the ground truth](ground-truth.md#evidence-floor).
9. (human) Review and merge the floor as an `approval_required` accept. After it lands,
   carried debt does not gate. New, unwaived barriers above the floor still do, and so do
    unconfirmed coverage and later edits to the guarded policy files. When barriers are fixed,
    the floor still records them. With the history workflow from step 13 merged, two scans of
    main that no longer see a barrier close its slot, so a new barrier there blocks as new. Until
    then, or without the history workflow, a barrier that lands in that headroom is carried until
    `usabl floor prune` re-arms the floor; usabl discloses that headroom on every run where it
    exists.
10. (human, optional) Add waivers to `.usabl-waivers.json` for findings that need a
    temporary exception. Each waiver is fully typed and names `rule`, `surface`,
    `scope`, `reason`, `owner`, `approvedBy`, `created`, and `expires` (both timestamps
    ISO-8601 UTC). An expired waiver is inert: the finding is then carried if the evidence
    floor holds its identity, and blocks only if it is new against the floor.

### Screens that show live data

Many screens show data that changes on its own: a jobs list, a user list, a dashboard. The same
code then renders a different number of rows from one run to the next. Here is how usabl treats
that, and what to do.

- **Controls in table rows key per row.** An icon button or a kebab toggle in every row is one
  identity per row, named by the row's key attribute (`data-row-key`, `data-key`, `data-id`, or a
  unique `id`) or by its row header (`<th>` in a body row, or `role="rowheader"`). The key is
  hashed, so no row text reaches the floor. Give every body row of a table the same kind of key,
  with a value no other row of that table holds, and give each table an `id`, a caption, or an
  accessible name that no other table on the screen shares. A table whose rows have no key at all
  falls back to one identity for the whole column, whose count follows how many rows the page shows.
- **Declare `reachedWhen` on screens with keyed tables.** A fixed barrier in a table row is paid
  down only when the screen's readiness signal held, because a row identity names no element the
  walk can meet.
- **Keep table names stable.** A table name that holds live data, such as a row count or a time,
  changes between scans, so the rows under it key differently each time and `usabl baseline` lists
  their barriers as intermittent. Give such a table a stable `id` or `data-table-key`.
- **Key the rows around a nested table.** A table inside a row of another table is keyed only when
  that outer row has a key of its own. Inside an outer table whose rows have no key, or inside an
  outer row that shares its key, the nested rows are a coverage gap.
- **Rows usabl cannot tell apart are a gap.** If a keyed table has a row without a key, two rows
  with the same key, or two tables on a screen look the same, the run reports a coverage gap that
  names the screen and the rule, and the run is `not_covered`. Fix the keys and run again. The
  same gap appears when an element the scanner found has left the page before usabl reads its row,
  for example a toast that closed. Let the screen settle before usabl checks it.
- **Fewer rows is never a block.** A recorded row the page does not show today is reported as
  fixed and as a floor entry ahead of the run. The verdict does not move, and the row is carried
  again when it comes back. Do not run `usabl floor prune` only because a list came back shorter:
  prune removes the row, and it then blocks as new when it returns. Prune after a real fix.
- **A row the baseline did not see in both scans blocks when it appears.** It is a barrier nobody
  accepted. `usabl baseline` lists such barriers as intermittent, by screen and rule. To handle
  them, in order of preference:
  1. Fix the barrier. A control repeated in every row is usually one fix in one component.
  2. Check the screen against fixed data: point the surface at a seeded environment or a
     fixture backend, so it shows the same rows on every run.
  3. If neither is possible yet, add a waiver for the rule on that screen with an expiry, in a
     reviewed commit, and say why in its `reason`.
  Then run `usabl baseline` again and review the diff.
- **A floor from before row keys.** A floor at version 1 or 2 recorded those controls as one
  identity across rows. usabl still compares it the old way, and on screens where it now finds
  barriers in keyed rows it reports a coverage gap until you run `usabl baseline` and merge the
  version 3 floor. `usabl baseline` itself does not refuse on that gap, or on the version 1 gap,
  because it is the command that clears them. It does refuse, with exit 3, when an entry of the
  old floor would be carried because the run could not confirm its screen rendered: that entry
  may count accessibility barriers in table rows, and a version 3 floor would read it as
  accessibility barriers outside them.
  Declare `reachedWhen` for that screen and run it again, or remove the entry on purpose with
  `usabl floor prune --unconfirmed` first. A waiver scoped to one element key of such a control names the old key; rewrite
  it with the new key from `usabl check --json`.

### Phase 4: install the surfaces (human, one draft per run)

11. (automatic, `usabl install --overlay`) Wires the advisory overlay so the browser
    inspector appears during development. It detects whether the app uses Vite or webpack.
    For a Vite app with no config it drafts `vite.config.ts`. For an existing config, Vite
    or webpack, it refuses to edit it and prints the exact lines to add. When it finds both
    bundlers or neither, it refuses and names what it saw.
12. (automatic, `usabl install --claude`) Merges a Stop hook running
    `npm exec --no -- usabl stop-hook` into `.claude/settings.json`, so an assistant's first stop on a
    blocking verdict is blocked unless a one-use bypass was issued. The hook has a `timeout` of 600
    seconds, and its command passes the same number to usabl in `USABL_STOP_HOOK_TIMEOUT`. usabl
    ends each stop 30 seconds before that limit: a stop that runs out of time blocks once and says
    nothing was proven, because a hook the assistant ends lets the stop go on. To give stops more
    time, raise the timeout and run `usabl install --claude` again, which makes the command match.
    A hook that states no limit, such as the one earlier releases wrote, gets Claude Code's default
    of 600 seconds, so usabl ends its stops after 570 seconds. On an older Claude Code release whose
    default was 60 seconds, Claude Code can still end such a hook before usabl answers, and the
    stop goes on, until `usabl install --claude` runs again. A stop checks what CI will
    check: every file changed since the branch left the default branch git records for origin
    (`refs/remotes/origin/HEAD`), plus changes that are not committed, so work the assistant
    committed before it stopped is checked too. When git records no default branch, the stop
    checks uncommitted changes only and says so; `git remote set-head origin --auto` records it.
    When the branch's starting commit is not in the clone, as in a shallow clone, the stop
    blocks as not covered and says what to fetch. The hook command is a POSIX
    shell line; on Windows it needs Git Bash, which is the shell Claude Code uses there by default.
    Its companion `usabl install --claude-skill`
    writes the on-demand `/usabl-check` skill to `.claude/skills/usabl-check/SKILL.md`.
    Its first step runs `npm exec --no -- usabl brief --json --files <paths>` with the files the task
    will edit, so the assistant knows the screens the task reaches and what done means
    before it starts. Then the assistant can run the advisory self-check during work. The
    engine ships the skill body, so the installed command cannot drift from the CLI it calls.
    Every generated command runs `npm exec --no -- usabl`, which runs the usabl installed in the
    project or globally, or a copy already in npm's own cache, and never downloads a package.
    With usabl not installed, each run still makes one request to the registry. Earlier releases wrote `npx usabl`, which downloads
    whatever holds the npm name usabl when usabl is not installed. A reinstall rewrites those
    files, and `usabl doctor` reports them as a security drift until then.
13. (automatic, `usabl install --ci`) Writes the six-job
    `.github/workflows/usabl-gate.yml` draft: `usabl-engine` builds the pinned engine,
    `build-app` builds the head with no secrets, `usabl-scan` judges the build without running
    head code, `gate-comment` posts the sticky PR comment, `usabl-policy` gives the policy
    verdict, and `usabl-required` is the aggregate that is red unless every job has the right
    shape and the judge's verdict passes. A clean build with a recorded commit fills
    in the engine pin. If `PIN_TO_A_TRUSTED_USABL_COMMIT` remains, replace it with
    the full 40-character ID of a trusted engine commit.
    The workflow runs
    `usabl check --ci --trusted-ref origin/<base-ref>`; the trusted ref is what stops a
    PR from rewriting the floor and approving itself, because policy is read from the
    trusted base and the `usabl-policy` job never checks out PR head. The same command
    writes `.github/workflows/usabl-history.yml`, which scans main after each merge and once
    a day and records what it saw on the `usabl/history` branch. That is what turns on
    automatic debt tracking. Check the engine pin in both workflows.
    Its `history-append` job needs
    `contents: write`, the one permission tracking needs, and it runs no application code. A
    team that cannot grant it leaves the file out: every run then says tracking is off.
14. (human) Turn on branch protection so the `usabl-required` check is required, then run
    `usabl install --branch-rule`. The command reads the protection rules for the
    branch named in the gate workflow. It makes no changes. Require `usabl-required`
    because `usabl-policy` alone can pass when the scan finds a regression.
    See the [CI gate guide](guides/ci-gate.md) for the possible results.
15. (human, `usabl doctor`) Run the read-only health check across every wired surface.
    It reports each as wired, missing, drifted, or unknown, and always exits 0.

### Phase 5: the daily loop (automatic, humans only when blocked)

16. (automatic) A developer or an assistant changes interface code. The overlay shows
    findings live, the agent can self-check mid-task, and at stop time and PR time the
    same engine runs on just the affected screens and returns one of the four verdicts, or
    none when nothing was checked or the run could not decide.
    `verified` mints a receipt bound to the exact code and to the commit the branch left
    the default branch at, and the Stop hook accepts a valid receipt without rescanning. `usabl bypass` is a loud, one-time escape that
    lets the next stop skip verification once.
17. (automatic, with the history workflow) When a floor finding is fixed it shows as `fixed`,
    and the pull request comment counts it: "This PR fixes 2 accessibility barriers. 14
    remain; the oldest has been open 41 days." Once two scans of main confirm the fix, every
    later run accepts the lower count, with no human step. A barrier that comes back on an
    unchanged tree was not fixed, only not showing: it keeps its slot, is labelled
    intermittent, and blocks no pull request. `usabl debt` lists what remains, by screen and
    rule, with its age and trend.
18. (human, only when needed, `usabl floor prune`) Prune is the escape hatch for a team
    without the history workflow, or for debt the history cannot confirm. It re-arms the
    gate on screens that scanned cleanly: it removes entries whose identity is gone and
    lowers the recorded count where fewer barriers remain. A run that finds the floor
    claiming more barriers than are present
    says so and names this command, so you find out on a run rather than having to remember.
    It reports both counts without guessing why they differ: barriers may have been paid
    down, or the page may render fewer rows today. It is a notice and not a block: the
    verdict does not move, and until the floor is re-armed a new barrier at that identity is
    recorded as accepted debt, unless main has confirmed the fix. Merge the floor diff with
    the fix. The committed floor only ratchets downward with review; it never grows
    silently.

---

## The funnel

```
Discover -> Try -> Integrate -> Expand -> Contribute
```

Each stage has a trigger, a goal, a friction risk, and a success signal.

---

## 1. Discover

**Who:** Engineer sees a finding in a PR, hears about it at a conference, hits the
README from a search, or sees the rulepack referenced in a PatternFly issue.

**Trigger:** Pain (accessibility audit surprise, failed 508 review, broken screen
reader report) or curiosity (saw a walkthrough, read the research).

**Goal:** Understand what usabl is in 30 seconds.

**What they need:**

- README with a one-sentence thesis and a quickstart
- A "What is this?" section that positions against familiar tools (axe, Lighthouse)
  in two sentences, not a wall of text
- A walkthrough link that shows a change blocked and then re-checked

**Friction risk:** README too long, too academic, or too tied to one company. It must
read as a useful open tool.

**Success signal:** Installs usabl and runs `npx usabl init` followed by
`usabl check` on their app or on the sample app.

---

## 2. Try

**Who:** Engineer who installed usabl or cloned the sample app.

**Trigger:** Ran `usabl init` and then `usabl check`.

**Goal:** First real finding on their own code in a few minutes.

**What they need:**

- `usabl init` to scaffold policy (`usabl init --app <dir>` in a monorepo). It inspects
  the working tree, infers `appBaseUrl` from the Vite config port and https setting, reads
  the app router for its routes, and writes
  `usabl.config.json` and `usabl.routes.json` as reviewable drafts. It refuses to
  overwrite either file without `--force`, and it writes nothing else. The routes and
  surfaces are drafts to review, not measured facts.
- `usabl check` as the first gate. `check` is the default command, so `usabl` with no
  positional runs it. It loads config, runs the deterministic providers, and prints
  the verdict, or the no-verdict outcome, with each finding as a what, why, and fix line rather than a JSON dump.
  `--json` is available for machine output.
- Exit-code semantics so it works in scripts from run one: 0 for verified or idle,
  1 for a regression, 2 for approval required or a refusal, 3 for not covered, 4 for a
  crash. The finding output already carries the "what just happened" explanation, so no
  separate explain flag is needed.

**Friction risk:**

- Chromium is missing or slow to install. In 0.3.0, run `npx usabl install --browser`
  before checking the app.
- No config yet, so `check` has nothing to load (this is why `init` comes first)
- Too many findings on a legacy app, which feels noisy before the floor is set

**Mitigation:** `usabl baseline` drafts the accepted accessibility floor into
`.usabl-evidence.json` as a reviewable working-tree diff. It captures the current
deterministic findings as the floor, so from then on carried debt does not gate. What
still gates: a new, unwaived violation above the floor, coverage the run could not confirm, and an edit
to a guarded policy file. Baseline is an explicit, separate step; it never runs during a
check.

**Success signal:** Reads a finding and says "yeah, that's real."

---

## 3. Integrate

**Who:** Engineer or team lead who saw real findings and wants continuous signal.

**Trigger:** Trusted the first few results and wants it in the daily workflow.

**Goal:** Running in CI, in the dev-server overlay, or in the assistant hook with
minimal setup.

Each integration is wired with `usabl install`, which takes exactly one target flag
per run and writes a draft. Nothing is enabled until you review the draft and, for CI,
pin the engine and turn on branch protection.

| Entry point | Command | What it wires | Value |
|---|---|---|---|
| **CI gate** | `usabl install --ci` | Writes `.github/workflows/usabl-gate.yml`, a six-job draft (an untrusted `build-app`, the trusted judge `usabl-scan`, `gate-comment`, `usabl-policy`, and the required `usabl-required` aggregate, fed by `usabl-engine`), and `.github/workflows/usabl-history.yml`, which records each scan of main on the `usabl/history` branch. Check the recorded engine commit in each file. Replace any placeholder with a trusted commit ID. | Sticky PR comment, a fail-closed gate, and automatic debt tracking |
| **Dev-server overlay** | `usabl install --overlay` | Wires the advisory Vite or webpack plugin. Detects the bundler first. Writes a Vite draft when a Vite app has no config, no-ops when already wired, refuses to edit an existing config and prints the lines instead, and refuses when it finds both bundlers or neither. | Advisory findings badge while coding |
| **Assistant hook** | `usabl install --claude` | Wires a Stop hook running `npm exec --no -- usabl stop-hook` into `.claude/settings.json`, with a `timeout` of 600 seconds that its command passes to usabl, so usabl answers before Claude Code ends the hook. When usabl is not installed, the hook prints one line that says so and exits 1, which Claude Code treats as a hook error that does not block. | Blocks the first stop on a blocking verdict unless a one-use bypass was issued |
| **Assistant skill** | `usabl install --claude-skill` | Writes the on-demand `/usabl-check` skill to `.claude/skills/usabl-check/SKILL.md`. It first runs `npm exec --no -- usabl brief --json --files <paths>` with the files the task will edit, then the advisory `npm exec --no -- usabl check --self-check`. Writes a draft when absent, no-ops when it matches, rewrites the file the previous release wrote (which ran `npx usabl`), and refuses to clobber any other differing file. | The assistant knows the screens a task reaches and what done means before it starts, and can self-check mid-task without leaving the editor |
| **Cursor hook** | `usabl install --cursor` | Writes `.cursor/hooks.json`, whose stop entry has a `timeout` of 300 seconds, with an adapter script that passes that timeout to usabl in `USABL_STOP_HOOK_TIMEOUT` so usabl answers before Cursor ends the hook (to give stops more time, raise the timeout and run the install again), the `/usabl-check` command, and a UI-scoped rule that opens with the same brief step, each as a whole-file draft that rewrites the file the previous release wrote (which ran `npx usabl`) and refuses to clobber any other differing file. The adapter script runs `npm exec --no -- usabl stop-hook --cursor` under `set -euo pipefail`; when usabl is not installed it prints one line that says so and exits 1, which Cursor treats as a failed hook that lets the agent finish. | Blocks the agent's stop through Cursor's `followup_message` protocol, up to a loop limit |
| **Codex hook** | `usabl install --codex` | Wires a Stop hook running `npm exec --no -- usabl stop-hook --codex` into `.codex/hooks.json`, with a `timeout` of 600 seconds that its command passes to usabl. It names the hook `usabl accessibility check`, which is how `/hooks` in Codex lists it. usabl keeps the command and the name the same across releases, because Codex asks each developer to trust a hook again when its command, name, or timeout changes. Codex runs the hook only after each developer trusts it with `/hooks` in Codex, once for each clone of the repository, and usabl cannot see whether they did. When usabl did not start, or started and then failed, it prints one `systemMessage` that says usabl failed and to run `npm install`, then `usabl doctor`, and exits 0, because Codex shows no stderr of a failed hook. npm install fixes a usabl that is missing or too old when the project lists a usabl that knows `usabl stop-hook --codex`, which is 0.3.1 or later. Doctor's Codex row names the other checks (usabl 0.3.1 or later listed and shown by `npm ls usabl`, npm in the hook's shell, then `usabl check --self-check` in a terminal), and that covers a project that does not list usabl at all, where `npx usabl doctor` downloads usabl and reports the hook as wired. One case stays open: a project that pins an older usabl. npm install keeps it, `usabl doctor` from it has no row for the Codex hook, and the person has to raise the pin to 0.3.1 or later. It refuses when `.codex/config.toml` declares hooks, and prints the hook as TOML instead. It refuses to add the hook to a Stop list that has an entry with no hooks, because Codex ties trust to the hook's place in that list. It warns when `.codex/config.toml` turns Codex hooks off. Run it in the folder you start Codex in, from your own terminal, because Codex's default sandbox keeps `.codex` read-only for the agent. | Blocks the first stop on a blocking verdict, with the block reason as Codex's next prompt |
| **Codex skill** | `usabl install --codex-skill` | Writes the `usabl-check` and `usabl-fix` skills to `.agents/skills/usabl-check/SKILL.md` and `.agents/skills/usabl-fix/SKILL.md`, where Codex reads a repository's skills. A person runs one by typing `$usabl-check` or `$usabl-fix` in Codex, or with `/skills`. They hold the same steps as the Claude Code skills, with no `allowed-tools` line, because Codex documents only `name` and `description`. Each skill says that a check that ran in the Codex sandbox and could not start a browser or reach the app proves nothing, and tells the assistant to ask the user to approve a run outside the sandbox or with network access. When the user does not approve, the assistant stops and tells the user that the check did not run. Writes a file that is absent, changes nothing when it matches, and refuses a file that differs. | The assistant knows the screens a task reaches and can self-check mid-task. The skills are advisory; the Stop hook decides whether Codex can finish |
| **Docs gate** | `usabl install --docs-ci` | Writes the docs gate workflow draft, which builds and serves the rendered documentation instead of the app dev server. | The same gate on the published docs pages |
| **Branch rule** | `usabl install --branch-rule` | Read-only verification through `gh` GETs that the branch the gate runs on requires the `usabl-required` status check, and that GitHub reports it as the default branch. The branch is read from the gate file, or from the docs gate file when there is no gate, or is `main`, assumed, when there is neither. Exits 0 only when both are confirmed. Exits 2 when GitHub reports another default branch, when it cannot read the default branch, or when the protection is off or cannot be confirmed. Writes nothing. | Confirms the gate is actually enforced |
| **Playwright test** | `usabl/playwright` export | `assertUsablVerdict(result, allowed)` reads a gated Result, checks its verdict against the list you allow, and returns that answer as a `passed` flag with the verdict, the exit code, a summary line, and a scrubbed copy of the Result. Your test asserts on what it returns; the helper itself throws nothing and mints no verdict. | Reuse a check verdict in tests you already run |

After wiring, `usabl doctor` gives a read-only projection of every surface and reports
each as wired, missing, drifted, or unknown. It always exits 0 because it mints no
verdict.

**Friction risk:**

- The overlay and CI drafts need review before they take effect, so there is a small
  setup step per surface
- CI can gate on legacy debt if you skip `usabl baseline`
- Assistant hooks ship for three assistants: the Stop hook target above, `--cursor`, which
  writes a stop hook, a `/usabl-check` command, and a rule for Cursor, and `--codex`, which
  writes a Stop hook for Codex. Other assistants are not wired
- The Codex hook does nothing until each developer trusts it with `/hooks` in Codex, once for
  each clone, and Codex shows nothing when it skips a hook it does not trust
- In Codex's default sandbox, `.agents` is read-only for commands the agent runs, so a person
  runs `usabl install --codex-skill` in their own terminal
- In Codex's sandbox, network access is off by default. When a check the skill runs there
  cannot start a browser or reach the app, the run proves nothing, and the skill tells the
  assistant to ask the user to approve a run outside the sandbox. When the user does not
  approve, the skill tells the assistant to stop and say that the check did not run

**Mitigation:** `usabl init` infers routes and surfaces from the app router, so mapping
starts from real code rather than a blank file. `usabl baseline` sets the floor so the
CI gate starts from the current accepted level, not from zero. `usabl doctor` shows
exactly what is wired before anyone relies on it.

**Success signal:** The gate runs on every PR, and the hook or overlay runs in the
daily loop, without manual invocation.

---

## 4. Expand

**Who:** Team lead rolling out across repos, or an individual moving from CI to the
assistant loop.

**Trigger:** The signal is trusted, and the team wants enforcement or wider coverage.

**Goal:** Roll out to more repos, onboard teammates, and manage existing debt.

**What they need:**

- A clear floor-acceptance path for legacy surfaces: `usabl baseline` per repo, with
  the resulting `.usabl-evidence.json` reviewed like any other change
- The waiver ledger `.usabl-waivers.json` for known debt. Each waiver is fully typed
  and carries an `expires` field (validated ISO-8601 UTC), so a waiver ages out on a
  date rather than lingering forever
- Automatic debt tracking from the history workflow `usabl install --ci` writes, so a fix
  closes its slot after two scans of main, and `usabl debt` to see what remains and how old
  it is
- `usabl floor prune` to re-arm the floor by hand. On screens that scanned cleanly with no gaps, it
  removes an entry whose identity was not observed and lowers the count where fewer were
  observed. It cannot tell a repaired barrier from a page rendering fewer rows, so run it
  when you know why the count dropped. It keeps an entry the run did not see when nothing
  shows that part of the page rendered; `--unconfirmed` removes those too
- `usabl drift routes` to catch the route manifest drifting from the app router
- Team documentation on what the verdicts mean and who can change policy

**Friction risk:**

- Legacy surfaces block immediately when the floor is skipped
- Policy changes are unclear, so someone edits guarded files quietly
- No shared view of progress, so the effort loses visibility

**Mitigation:** The evidence floor keeps carried debt from gating, so what gates is a new,
unwaived violation above the floor, coverage the run could not confirm, or a guarded policy edit. Editing a guarded
policy file (`usabl.config.json`, `usabl.routes.json`, `.usabl-evidence.json`,
`.usabl-waivers.json`) so it diverges from the trusted ref forces an
`approval_required` verdict, so acceptance bytes cannot be self-approved in the same
change. A waiver becomes inert on its expiry date, after which the finding is carried if
the floor holds it and blocks only if it is new; `usabl floor prune` lowers the floor to
what a clean scan observed.

**Note on fleet reporting:** A measurement-only fleet-insights module is built and
published behind the `./measure` package export, but it is dormant. It is not part of
the run or gate path and does not affect any verdict. Treat cross-repo fleet reporting
as a future capability, not a current one.

**Success signal:** Multiple repos gating; the false-positive rate stays stable; debt
comes down through `usabl floor prune`, and waivers expire on their dates.

---

## 5. Contribute

We welcome outside pull requests. See [CONTRIBUTING.md](../CONTRIBUTING.md)
for the rules and [Make a contribution](guides/make-a-contribution.md) for
setup, tests and review.

**Who:** Engineer who wants to add a rule, fix a bug, write a provider, or propose a
PatternFly rulepack addition.

**Trigger:** Hit a limitation ("why doesn't it check X?"), found a bug, or wants their
design system supported.

The contributor can set up a fork, test a change and submit it for review.

**What they need:**

- CONTRIBUTING.md with an architecture overview and "where to start" pointers
- The provider interface documented: write a provider, return `Draft[]`, and the gate
  turns those drafts into findings with identity and status
- A rulepack extension guide: an "add a PatternFly rule" tutorial
- Clear issue labels: `good-first-issue`, `rulepack`, `provider`, `bug`
- A stated review-turnaround commitment

**Friction risk:**

- Architecture too complex to enter, so the contributor gives up
- A PR sits unreviewed, so the contributor leaves
- The rulepack feels like an internal project rather than a community one

A new provider returns `Draft[]` with the evidence it collected. The gate
identifies findings and decides the verdict. This lets a contributor add a check
without changing how usabl decides whether a change passes.

**Success signal:** An external contributor lands a rule or provider, and the
PatternFly team accepts the upstream rulepack proposal.

---

## OSS distribution model

| Channel | Purpose |
|---|---|
| **npm** (`usabl`) | Install usabl as a development dependency with `npm install --save-dev --save-exact usabl@0.3.0`. Run `npx usabl install --browser` before the first scan. |
| **GitHub** (`usabl-dev/usabl`) | Source, issues, contributions, releases (Apache-2.0) |
| **GitHub Action draft** | `usabl install --ci` writes the workflow; you pin the engine SHA and require the `usabl-required` check |

No paid tier, no freemium gate, no telemetry-gated features. Apache-2.0.

---

## Adoption metrics

| Stage | Metric | How measured |
|---|---|---|
| Discover | README views, clone count | GitHub Insights |
| Try | First `usabl check` run (anon, opt-in only) | None today; future opt-in telemetry decision |
| Integrate | Repos with `usabl.config.json` or the `usabl-gate` CI workflow | GitHub search (public), self-reported (private) |
| Expand | Repos gating on the `usabl-required` check | GitHub search, self-reported |
| Contribute | PRs from non-core contributors | GitHub |

**Current scope:** Adoption metrics are defined for a first pilot. So far the funnel has
been shown to work on the sample app and one real PatternFly surface.

---

## Relationship to other docs

- **Start here:** [usabl walkthrough](usabl-walkthrough.html), the product in one read
- **Try** stage requirements: [ux-policy.md](./ux-policy.md), first-run experience
- **Contribute** stage: [CONTRIBUTING.md](../CONTRIBUTING.md) in the repo root
- **Discover** stage README: the quickstart README
- **Expand**: [journeys.md](./journeys.md), Journey 4 (team onboarding)
