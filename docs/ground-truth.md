# usabl 0.3.1 technical reference

This document describes [usabl 0.3.1](https://www.npmjs.com/package/usabl/v/0.3.1),
a release for team pilots. It covers the engine, checks,
configuration and reports. The [tagged source](https://github.com/usabl-dev/usabl/tree/v0.3.1)
defines the behavior of this release. Sections 20, 23, 24 and 25 include plans
and proposed measurements. Section 28 distinguishes shipped checks from proposals.

Start with the [quick start](../README.md#quick-start) or the
[sample app](guides/proof-loop.md). See the [release notes](releases/v0.3.1.md)
for upgrade steps. To propose a change, read the
[contribution guide](../CONTRIBUTING.md).

usabl uses the Apache License 2.0. It ships as a JavaScript module for Node.js
22 or later. The [package manifest](https://github.com/usabl-dev/usabl/blob/v0.3.1/package.json)
maps the `usabl` command to `./dist/cli.js`. The library entry points are
`usabl`, `usabl/vite`, `usabl/webpack`, `usabl/playwright`, `usabl/docs` and
`usabl/measure`.

---

## 1. What usabl checks

usabl maps changed files to screens, checks the screens in Chromium and
reports which checks it could complete. A team can record existing barriers
in a reviewed baseline called the **evidence floor**. The gate compares the
current findings with that baseline, applies active waivers and checks any
deadlines the team enforces for existing barriers.

### Reading a result

In the next release, a clean report opens with "No new accessibility barriers found
by automated checks." A waiver that covers a failure changes the opening. The gate
records both new and existing failures as waived. With no accepted debt, the report
can call a waived failure new. Otherwise it gives the count without guessing its age.
A single waiver shows the end date in UTC. With several, the run record gives only
the earliest expiry. Known failures and earlier checks that still need a person
have separate counts.

The terminal, panel, pull request comment, self-check, Stop hook, Playwright helpers and HTML report
include [Check by hand](manual-checks.html). The scan can add `seenOnScreen` to
each screen. It holds counts of forms, dialogs, expandable controls, pictures
with text, tables, audio or video players and Tab stops, plus the viewport width
and height in CSS pixels. Counts describe the main document. They do not establish
visibility, operability or coverage. No labels or other page text are collected
for these hints. The gate ignores them. JSON keeps all observed screens.
Reports show up to ten and count the rest. Older results, stored run records and
failed reads still give the fixed checks. A flow that left the screen gets no
hints from its destination. Regressions and coverage gaps get a shorter reminder.
The pull request comment and inspector also give that reminder when accessibility
passes and a policy change still needs approval. The JSON verdict and exit codes
stay the same.

Only the [gate](../src/gate/index.ts) decides a verdict. Read the coverage
report even when a run finds a regression. A blocking failure can appear
alongside gaps.

| Verdict | Exit code for `usabl check` | Meaning |
|---|---|---|
| `verified` | 0 | The run covered the required screens and found no blocking barrier. Existing and advisory findings can remain. |
| `regression` | 1 | A deterministic failure is new or exceeds the accepted count, or enforced overdue debt blocks the change on a known affected screen. |
| `approval_required` | 2 | A guarded path differs from trusted policy or requirements could not load. Read the separate accessibility result too. |
| `not_covered` | 3 | Coverage is incomplete or a blocking check could not decide. No higher priority verdict applies. |

The gate reports `approval_required` first when it applies. The
`accessibilityVerdict` and `accessibilityExitCode` fields preserve the
separate scan outcome. The [CI guide](guides/ci-gate.md) explains how
continuous integration (CI) handles approvals and requirements that fail to
load. An approval cannot clear a regression.

A null verdict has two common causes. When there is nothing to check,
`coverage.nothingToCheck` is true and the command exits 0. A failed run
can return a null verdict with exit code 4. Neither gives evidence of a pass.
Section 9 describes the decision order and section 11 covers each command.

### Where the results appear

| Entry point | What it does |
|---|---|
| Command line | `usabl check` evaluates a change. `usabl check --self-check` gives an assistant a result during a task. |
| Stop hook | Claude Code, Cursor and Codex can run usabl when an assistant tries to finish. Section 11.2 explains when the hook blocks, allows a continuation or honors a one-use bypass. |
| Browser overlay | The app shows results during development. The overlay is advisory. |
| Pull request | A separate job checks the proposed build with a pinned engine and trusted policy. The comment explains the result. Requiring `usabl-required` in the repository rules makes it a merge check. |
| Playwright | `checkPage` checks a page in an existing browser test. Section 11.6 explains how its inputs and providers differ from the command line. |
| Reports | `usabl docs` generates JSON or HTML. Section 14 explains how to tell whether a report has a run record and is current. |

The same run can check application screens and rendered documentation.
A `usabl.docs.json` manifest adds documentation pages to `usabl check`.
The `usabl docs` command generates reports.

---

## 2. What a check establishes

- **Scope.** The verdict applies to the screens and checks in the result.
  A missing readiness signal on a scripted app screen leaves a gap. usabl
  discards findings from a screen it could not confirm (section 8).
- **Change.** A run can show that it no longer observed a recorded barrier.
  That observation alone cannot establish why the barrier disappeared.
- **Evidence.** A run record identifies the source tree, policy and
  tool versions used for the run. Rechecking those details can reveal a stale
  run record without scanning the app again (section 10).
- **Speech.** The keyboard transcript records what Chromium exposed at each
  stop. The announcement preview predicts what a screen reader might say.
  To establish what people heard, test with a real screen reader. Section 26
  explains what the calibration command can compare.
- **Policy.** In CI, the pull request cannot choose the rules used to judge
  it. Reviewers can see both required approvals and the accessibility result.

---

## 3. Scope

### Included in 0.3.1

- The core maps changed files to screens, checks policy, evaluates evidence
  and issues run records for passing runs.
- The default providers include axe-core, the PatternFly and Red Hat Design
  System (RHDS) rules, documentation checks and a keyboard walk. Each runs
  where applicable (section 7).
- Teams can define requirements in YAML. `usabl import figma` drafts
  requirements for review. Section 13 describes the supported inputs.
- Voice checks are advisory by default. A team can promote a supported
  obligation class in trusted configuration. The optional Deque and Evinced
  integrations produce advisory findings only (sections 7.5 and 7.7).
- The command line, stop hooks, overlay, Playwright helper, pull request
  checks and reports are available separately. There is no built-in Model
  Context Protocol (MCP) server.

### Documentation checking (shipped in v0.2.1)

Documentation checks share the application scan and its verdict. There is
no `--docs` flag on `usabl check`.

- Activation: a `usabl.docs.json` manifest. Absent means no docs surface; present means
  the run scans the pages it lists. The manifest is a guarded policy file.
- Profile: each scanned documentation page carries `profile: 'docs'`. Providers read
  `ctx.profile ?? 'app'` and adjust (section 7.6): axe-core scopes to the WCAG 2.2 AA
  tag set, the docs-content rulepack adds `docs-heading-order`, the keyboard walk runs
  on that page, and PatternFly checks skip it. RHDS rules can apply to both
  app and documentation screens.
- Coverage: a changed `.adoc` file maps to the pages whose source closure includes it,
  built from real `include::` transclusions (section 8). Unmapped `.adoc` files are
  honest `not_covered`, not silent passes.
- Source-aware findings: a finding on a rendered page is mapped back to its AsciiDoc
  source so a writer sees the fix in their own markup, not a DOM selector. The mapping
  is presentation-only and never gates.
- Onboarding: `usabl init --docs` drafts the manifest for a detected docs format
  (Pantheon/modular AsciiDoc, OpenShift AsciiBinder); `usabl install --docs-ci` writes
  a docs gate workflow; `usabl baseline` floors existing docs debt alongside UI debt.

Do not confuse this with Reports (section 14): checking scans docs for barriers, while
Reports generates documents and labels the evidence available for each one.

### Adding an integration

Use the gate's result when you add a way to run or display checks.
Section 11 describes the existing entry points. Editor extensions and
language server diagnostics remain outside the current scope.

### Stretch (deterministic, candidates once the core is solid)

- Visible focus indicator (WCAG 2.4.7).
- Reduced motion respected (preference injection; not a 2.2 A+AA row of its own).

Do not add these to the fixture oracle. Delete them if they destabilize the loop.

### Proposed checks

- Text resize and reflow at 200 percent.
- A general target size check across a page. Section 13.1 covers the shipped
  `target-size` check for a control named in a requirement.
- Consistent navigation across screens.
- Captions present.

These are proposals. Section 28 lists the limits of the current checks.

### Advisory findings

Preview findings can help a person decide what to test. They do not change
the verdict. usabl also understands `model-judgment` findings in an input
result, but 0.3.1 does not call an AI model to generate them. Section 16
describes possible future uses, such as reviewing the meaning of image text.

### What this product will never do

- Certify legal or regulatory compliance. It supports the work, it does not sign it off.
- Detect seizure risk from flashing. That is frame-by-frame signal analysis, a
  different tool.
- Prove application logic like time limits, which it does not run over time.
- Replace a real screen-reader user or an accessibility expert. It shrinks what a
  human must check, it does not remove the human.
- Claim a screen is accessible for everyone. It verifies what its checks cover, on
  the screens it checked, and says which is which.

---

## 4. Architecture

### Five architectural decisions

1. **Keep the decision in the gate.** The gate reads the coverage, draft findings, policy, floor, waivers and any debt deadlines. A new check
   can use the existing contract when it needs the same decision rules.
2. **Collect evidence in providers.** A provider can report a draft finding,
   explain why a rule applies or record a gap. It cannot decide a verdict.
3. **Label the evidence.** A draft records `deterministic`, `preview`,
   `model-judgment` or `human-confirmed` evidence. The label tells the reader
   where the evidence came from.
4. **Use deterministic findings for enforcement.** The gate also considers
   incomplete coverage and policy changes. A preview stays advisory unless
   a supported class is promoted in trusted configuration. Once promoted,
   that check emits deterministic evidence.
5. **Share browser operations.** The `Page` interface lets providers read
   browser state and interact with the page. See section 6.

### Module map

The [release source](https://github.com/usabl-dev/usabl/tree/v0.3.1/src)
contains the modules below. The gate combines duplicate findings (section 9).

```
src/
  run.ts              the sequencer: guard, coverage, scan, gate, then a run record on a pass
  index.ts            the library entry: the contracts, run, and gate
  cli.ts cli-bin.ts   the CLI entry and the installed binary
  integration-smoke.ts  a manual real-browser smoke run of the provider stack; prints scan evidence only
  contracts/          the shared types: Draft, Finding, Result, config, and the injected deps
  primitives/         small pure helpers: hashing, identity, globs, CODEOWNERS matching, accessible names, neutralize
  deps/               adapters for git, the file system, the browser (real.ts, ax-tree.ts, axe-world.ts), the session, the sandbox, and scanner versions, plus fakes for tests
  providers/          the checks and their runner, including draft findings and coverage gaps
    axe/              axe-core (section 7.1)
    rulepack/         the PatternFly rulepack, one pf-*.ts file per rule (section 7.2)
    rhds/             the Red Hat Design System rulepack, one rhds-*.ts file per rule (section 7.2.1)
    keyboard-walk/    the keyboard walk and its stop role rule (sections 7.3 and 7.5.2)
    docs-rulepack/    checks for rendered documentation (section 7.6)
    engines/          the optional Deque and Evinced engines, preview (section 7.7)
  coverage/           maps changed files to screens: import graph, aliases, routes, docs manifests, and completeness (section 8)
  gate/               the gate, the only verdict authority, and the checks on its own input (section 9)
  trust/              the guard that detects policy drift from the trusted ref (section 10)
  evidence/           the evidence floor, the waivers, and the run record with what it binds
  intake/             config, route, and requirement loading and validation, and the design check providers (section 13)
  voicing/            the voice lane and the silent change rule (section 7.5)
  history/            debt history, deadlines and reporting (section 9)
  judge/              the trusted judge: build extract, the static build server, the isolated browser's request filter, and its disclosure (section 11.4)
  import/             usabl import figma: Figma files to draft requirements, written as YAML (section 13)
  surfaces/           CLI commands, stop hook, overlay, pull request comment, CI enforce, Playwright helper, self-check, docs output, and scrub.ts (section 11)
  output/             text projections of a Result: verdict line, summary, disclosure, debt words, bounds
  docs/               the reports artifacts and rendered-finding to AsciiDoc source mapping (section 14)
  app/                finding to app source mapping, presentation only
  doctor/             usabl doctor, a read-only health check (section 11.9)
  brief/              usabl brief, the task-start brief; measurement only (section 11.5)
  init/               usabl init and usabl init --docs: draft policy from the working tree
  install/            usabl install: the workflows, hooks, skills, and overlay setup for each integration
  baseline/           usabl baseline: the first evidence floor draft
  floor/              usabl floor prune, the floor entries a run cannot call fixed or match, and the link rule for the floor
  drift/              usabl drift routes and usabl drift design
  session/            usabl session: sign in once and save the storage state
  measure/            measurement only, never in the run or gate path: fleet insights and identity stability (section 25)
    sensitivity/      usabl verify sensitivity (section 25)
    calibration/      usabl verify calibration: voice transcript against screen reader captures (section 26)
fixtures/
test/
usabl.config.json
ci/usabl-gate.sh                  the gate for CI systems outside GitHub Actions
.github/workflows/usabl.yml       tests, build, package and docs checks
.github/workflows/usabl-gate.yml  pull request gate for this repository
.github/workflows/codeql.yml      code scanning
.github/workflows/dco.yml         checks contributor sign-offs
.github/workflows/pages.yml       publishes four approved HTML pages when a maintainer runs it
.github/workflows/publish.yml     stages tagged packages on npm and verifies approved releases
```

An application can also have `usabl.routes.json`, `usabl.docs.json`,
`.usabl-evidence.json` and `.usabl-waivers.json`. See section 12 for setup
and the [release checklist](guides/make-a-contribution.md#9-release-a-version)
for package publication.

### Check-agnostic data flow

1. [The run](../src/run.ts) checks policy and plans which screens to visit.
2. [The check runner](../src/providers/check-runner.ts) collects evidence
   from the providers and records gaps in coverage.
3. [The gate](../src/gate/index.ts) assigns finding identities, compares
   deterministic findings with the floor and applies policy. It returns the
   verdict and the separate accessibility outcome.
4. A passing run needs a run record. The command line, hooks, overlay, reports
   and CI use the result for different purposes. The Playwright helper
   checks a page supplied by its caller (section 11.6).

---

## 5. Contracts

The [0.3.1 TypeScript declarations](https://github.com/usabl-dev/usabl/blob/v0.3.1/src/contracts/index.ts)
define the types exported by `usabl`. Use those definitions when writing an
integration. The table explains what to look for.

| Types | What they record |
|---|---|
| `Draft`, `Finding`, `IdentityBasis` | A provider reports a draft. The gate adds identity and status. The identity basis can be `name`, `structural`, `count` or `row`. |
| `ScreenScan`, `TranscriptStop`, `AnnouncementToken` | What ran on one screen, where focus moved and which tokens the browser exposed. |
| `Coverage`, `AffectedScreen`, `AdditionalScreen`, `CoverageGap` | Which screens a change affects, which extra screens were checked and what could not be checked. |
| `GateInput`, `GateOutput` | The evidence and policy given to the gate and its decision. Section 9 explains how it combines them. |
| `Result` | The `usabl.result.v1` record. It includes the verdict, exit codes, findings, coverage, screens and any run record. It can carry debt and CI details. |
| `Receipt`, `ScannerVersions` | Version 2 run records identify the source tree, base revision, history, policy, runner and scanners. Waiver expiry and debt deadlines can limit reuse. The copy saved for the Stop hook also records the session the run used. |
| `Requirement`, `RequirementBundle` | Reviewed and draft requirements from the design files. Section 13 explains which checks they run. |
| `DocArtifact` | A report with entries, their approval state and any evidence references. It can identify stale output (section 14). |

The nine values of `RequirementKind` are `content`, `flow`, `doc`, `voice`,
`name`, `heading`, `landmark`, `focus-order` and `target-size`.

A `Result` can have `verdict: null`. Use the exit code and coverage to tell
an idle run from a failure. A `paidDownCount` tells you how many recorded
barriers the run no longer observed on screens it checked cleanly. It cannot
tell you how many fixes a developer made.

---

## 6. Injected dependencies

The [`Deps` interface](https://github.com/usabl-dev/usabl/blob/v0.3.1/src/contracts/index.ts#L1471)
supplies a clock, browser, Git reader, file system, check runner, version
information and requirements. A history reader can supply the evidence
needed to track debt. The [dependency builder](../src/deps/build.ts)
connects these services for a run.

- `BrowserDriver` opens a `Page`. The page exposes focus, accessibility
  information, keyboard actions and other browser operations. The keyboard
  walk can distinguish an element that moved from a replacement element.
- `GitReader` and `FsGlob` read repository and working tree inputs.
  Section 10 defines when policy must come from a trusted revision.
- `CheckRunner.scan` accepts a screen ID, URL and optional `app` or `docs`
  profile. It returns a `ScreenScan`.
- `ScannerVersions` records axe-core, Playwright, Chromium and any optional
  engines. The runner also accounts for the parser versions used to read
  source and YAML files.

[In-memory dependencies](../src/deps/fakes.ts) support unit tests.
Integration and sensitivity tests also run in Chromium. The
[contributor guide](guides/make-a-contribution.md#4-commands-to-know)
lists the test commands.

---

## 7. Scan layers

The [provider contract](https://github.com/usabl-dev/usabl/blob/v0.3.1/src/contracts/index.ts#L1725-L1783)
defines `ProviderContext`, `Provider` and `ProviderOutput`. A provider reads
the page, screen, configuration and profile. Its `run` method returns
`Promise<Draft[] | ProviderOutput>`. A structured output can include rule
applicability, coverage gaps, notes and a keyboard walk alongside the drafts.

The [core provider list](../src/providers/core-stack.ts) includes axe-core,
PatternFly, RHDS, documentation checks and the keyboard walk. The profile,
page and configuration determine what runs. The runner schedules checks
that change the page after checks that need its original state. The CLI
can add optional engines. The Playwright helper uses the shared providers
without those optional engines.

### 7.1 axe-core provider

The provider returns drafts, rule applicability and any gaps from unchecked frames.
It covers color contrast, alt text and other
WCAG-mapped checks. A curated notes table overrides axe's default `why`/`fix` text for
common rules with plain-language PatternFly-specific guidance. Every Draft has
`evidenceClass: 'deterministic'`.

axe runs in an isolated world in every frame (`src/deps/axe-world.ts`), not in the page's own
world. An isolated world shares the DOM with the page but not its globals or prototypes, so page
script that patches `getAttribute` or defines a `window.axe` getter does not change axe's selectors
or results. The frame walk is the one `@axe-core/playwright` does: `axe.runPartial` in each frame,
child frames found through axe's own frame contexts, a frame in another process reached through its
own CDP session, and `axe.finishRun` in the top frame's world. A child frame axe cannot be loaded
into or run in, because a step ran out its 60 second budget, the frame was sandboxed without
scripts, it was removed or navigated while axe ran, or no session reached it, is a `not-covered`
gap named by the frame's origin and the reason. So is a frame whose list of frames changed between
axe's read of it and its run, since axe would then place one frame's results under another, and a
frame whose partial result is not an object. A top frame where either happens, or a final result
that is not an axe result, fails the whole axe run, which is a gap for the screen. After the walk,
usabl compares the frames it checked with the browser's frame trees. A frame axe never found, such
as an iframe in a closed shadow root, a document in an `object` or `embed` element, or a frame
added while axe ran, is a `not-covered` gap too, unless the accessibility tree ignores its frame
element, which is how axe skips a hidden frame. axe's own Playwright runner dropped all of these
without a gap, and gave a child frame one second to load axe. A frame added after that comparison
is not seen.

axe builds its selectors as if the page had no `data-source-file` or `data-source-line` attribute,
the two the overlay plugins add in development and a docs renderer can write (section 8). Before a
run, axe counts the tags, classes, and
attributes on the page, and it uses an attribute in a selector only when the counts hold it. usabl
takes the two attributes out of those counts in its own world, so each selector is the one axe
makes on a page served without them. The elements keep the attributes, the page sees no change, and
the report still names the source line. If axe stops keeping its counts where usabl reads them, the
frame is a `not-covered` gap, or the whole axe run fails when it is the top frame. The run also
fails when a selector in axe's final result selects on either attribute.

axe reads the semantics a custom element sets through `ElementInternals` from page-world properties
such as `_internals`, which an isolated world cannot see. usabl gives axe what the browser's
accessibility tree computed for each custom element instead: its role, when the element has no role
attribute, the tree exposes a role that is not generic, and Chrome could not have derived that role
from the element's own layout or focus, a name set through an internals `aria-label`, and the
states axe's `aria-required-attr` rule asks for. The tree reports a default state, such as
unchecked, whether or not the element set one, so a state reaches axe only when the element has no
attribute for it and the tree reports a value other than the role's default: checked or mixed,
expanded, a heading level other than 2, and a slider, scrollbar, separator, or meter value other
than the one the browser supplies when none is set. A state set through internals to its default
value is not carried, so usabl can report it as missing, never the reverse.
`test/deps/axe-world.real.integration.test.ts` pins in Chrome the default each of these states
reports when an element sets none. Chrome gives a custom element a role of its own from a `display:
list-item` or table display, from CSS `content`, from being a `focusgroup` owner, and a group role
from focus, `popover`, `autofocus`, `draggable`, or an ARIA relation (`RoleFromLayoutObjectOrNode`
in Chromium's `ax_node_object.cc`). usabl reads those facts in its own world and carries no role
they could explain, so a list of elements displayed as list items fails as it does in the page
world. A role set through internals on such an element is dropped too, which can report a barrier
the page world did not, never the reverse. On the comparison fixtures this matches axe in the page
world for list items, buttons, tabs, headings, labelled form controls, a state on an element with a
role attribute, images, hidden items, lists in shadow roots, and each carried state on its own
page, set and not set, and on the pages with list-item, table, focus, and CSS content layouts and
no internals at all. Four cases differ, and all are recorded in
`test/deps/axe-world-compare.summary.json`. A list item set through internals on an element
displayed as a list item has its role dropped, so usabl reports the list as missing its items. A
heading that sets level 2 through internals reads like one that sets no level, so usabl reports its
level as missing where the page world did not. A role kept in a private field is invisible to axe
in the page world, which then reports a list with no items; the browser exposes the items, and so
does usabl. A role attribute of `presentation`, or one that is not a role, overrides the internals
role in Chrome, which then exposes no list items. usabl reports the list as missing its items; the
page world read the internals role and passed it, which was a false pass.

A color-contrast result axe could not measure because the element's background is a
gradient is still a needs-review draft (`confidence: 'unverified'`) with the same rule,
element, severity, and evidence. It is the result whose `color-contrast` check data has
`messageKey: 'bgGradient'`, the axe-core 4.13.0 reason for a background gradient, matched
exactly. Only its words differ: it says axe could not measure the contrast because the
background is a gradient, and that a person should check the text against the lightest
and the darkest part of the gradient (4.5:1, or 3:1 for large text). PatternFly 6 buttons
draw a gradient, so a screen can carry many of these. The terminal summary prints them as
one entry per screen and status, with the count and every element path, each followed by
the source or candidate lines that element's finding carries, after the other findings in
the same list. The collapsed views (pull request comment, Stop hook, self
check) give them a group of their own, so they never merge with a contrast result axe did
measure. Every other contrast result, including other needs-review reasons, is printed as
before. None of this changes a finding, an identity, the floor, a verdict, an exit code,
or a run record: new ones still block as not covered, and recorded ones still do not. `usabl
check --json` lists each one as its own finding, except one that shares its identity with a
contrast failure. That failing finding carries it in `needsReview` (section 9, Dedup).

A gradient still needs a person. The axe result does not prove which pixels lie behind each
letter, the color space used between stops or whether other layers affect those pixels. Even
opaque stops can span a color close to the text color. Testing only the stops could miss that
point. The check keeps the review result.

### 7.2 PatternFly rulepack

The provider id is `pf-rulepack` (layer `pf`). It emits eight named rules: six static
checks (one file per rule) and two interaction probes (`pf-focus-into-dialog` and
`pf-modal-focus-return`, both in `probes.ts`). They return drafts. `pf-toast-live-region`
also returns a gap for each alert or toast group it could not check:

1. `pf-toast-live-region` checks live containment. A toast group has both
   `pf-v6-c-alert-group` and `pf-m-toast`. A toast without a live container fails.
   [WCAG 4.1.3](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html)
   concerns changes in content. An inline alert seen in a snapshot may have been there
   at load. A missing live container alone gives preview advice in that case. The check
   cannot prove when a container mounted or whether anyone heard the message.
   The check resolves each alert's effective live value the way WAI-ARIA
   defines it: the value on the nearest element that sets one, explicitly through
   `aria-live` or implicitly through its role (alert is assertive, status and log are
   polite, timer and marquee are off). The explicit attribute wins over the role on
   the same element. The check never passes an alert that a browser or screen reader
   may keep silent, and the token rules follow from that. Only the exact lowercase
   `aria-live` tokens `polite` and `assertive` are live. Every other non-empty value,
   such as `POLITE`, `OFF`, or `banana`, is off and stops the walk. WAI-ARIA 1.2 does
   not map an unknown value to the default: it tells browsers to expose it as
   written, and Chromium 151 does, so `aria-live="POLITE"` reaches the screen reader
   as `POLITE`. Reading such a value as off can only make an alert less live. An empty
   `aria-live` counts as not set, as it does in Chromium. Role names match without
   regard to ASCII case, as Chromium matches them. WAI-ARIA leaves role case to the
   host language, and exact-case matching would be unsafe here: it would skip
   `role="TIMER"`, whose implicit value is off, and pass the alert on a polite region
   above it. A role list uses its first recognized role. The walk follows the flat
   tree, so a slotted alert climbs through its slot. It runs over CDP in an isolated
   world, so it sees slots inside closed shadow roots, which page script cannot, and a
   page that redefines `assignedSlot` or `parentNode` cannot change what it reads. An
   alert passes only when the nearest value above it is polite or assertive, the
   alert does not set off on itself, and neither the alert nor anything above it hides
   its subtree from assistive technology with `aria-hidden`, `inert`, or `hidden`, by
   the same rule the announcement capture applies. A live region inside such content
   announces nothing, so the alert fails there, and the draft says it is hidden. The
   ancestor read returns attributes and not tag names, so a closed `dialog` element
   above the alert is not seen here. The fix for that case says to remove `aria-hidden`,
   `inert`, or `hidden` from the alert and the elements above it. One case is the modal
   pattern working as intended: a PatternFly modal sets `aria-hidden="true"` on the app
   root, a child of the body, while it is open, and the live region works again when it
   closes. So when the only hidden element in the chain is the body's child, and a modal
   dialog is open outside it, the alert is judged by its live region alone, as with no
   modal open. A modal counts as open when it is a `dialog` in the browser's `:modal`
   state, or an element whose role and `aria-modal` make it a modal dialog, and it is in
   the accessibility tree. The rule knows which entry of the chain is the body's child
   only when the root element holds one body, no other child but the head, and the alert
   is not in the head. When it cannot tell, and a modal is open, the alert gets an
   `unverified` draft whose reason names the open modal, never a `fail`. The same modal
   also hides a toast group under the body, where PatternFly places it, and an alert
   shown there while the modal is open is not announced. So the exemption does not pass
   such an alert. When the hidden body child is the alert's nearest live region, or sits
   inside it, or is or holds a PatternFly toast group (an element with both the
   `pf-v6-c-alert-group` and `pf-m-toast` classes) around the alert, the alert gets an
   `unverified` draft. Its text says that an open dialog hides the toast area from screen
   readers, so an alert shown while the dialog is open may not be announced, and that a
   person needs to check whether alerts can appear while this dialog is open. The same
   toast group with no modal open still fails, and one that is not hidden still passes.
   This applies to the app root too. An app root whose own live value is the nearest one
   above the alert, or that holds a PatternFly toast group around the alert, gives the
   `unverified` draft. An alert in a nearer live region inside the app root, with no
   toast group around it, is still judged by that live region alone.
   PatternFly renders the toast group as soon as a toast AlertGroup mounts, before any
   alert is in it, so a screen checked with a modal open often holds an empty group. The
   rule also finds each toast group on the page, read by the same two classes. A group
   that holds no alert, and whose only hidden element is the body's child while an open
   modal sits outside it (the same modal test the alert check uses), gets one
   `unverified` draft on the group, with the same reason and fix. A group gets no draft of
   its own only when it holds an alert that the alert check gave a gap, or gave a draft while
   a toast group sat above that alert, because that gap or draft already reports the toast
   area. A gap always keeps the screen from `verified`. The alerts are matched by selector.
   Every other group is checked as an empty group is. That includes a group that holds an
   alert the check never listed, for example a toast the dialog's own save action shows
   while the check runs. It also includes a group whose alert the check read and passed: the
   group was hidden only after that read, or the alert's selector belongs to an alert that
   passed, as when the same element moved into the group or a new toast reuses the id of
   an inline alert. It also includes a group whose alert takes the id of an alert the check
   failed outside every toast group. That draft is about the other alert, and the evidence
   floor or a waiver can hold it, so it does not stand in for the group. A selector can
   still match an alert reported in another toast group, when a new toast takes its id. That
   group is skipped, and the screen still carries the other alert's draft or gap, which
   blocks the screen unless the evidence floor or a waiver holds it. A group that is not
   hidden, or that is hidden in another way, gets nothing. When a modal is open but the
   rule cannot tell which entry of the group's chain is the body's child, the group gets
   the same `unverified` draft an alert gets in that state, whose reason names the open
   modal, never a pass. A group whose ancestors cannot be read while a modal is open becomes a
   not-covered gap.
   An alert whose own container is hidden, below the body's child, still fails with or without a modal.
   Its own live value does not count as a
   container. An alert that cannot be found again, for example a toast that closed on
   its timer, and an alert with more than 512 ancestors each become their own
   not-covered gap, never a pass, and the check goes on to the other alerts.
2. `pf-modal-focus-return`: open a modal, press Escape, focus returns to the exact
   trigger.
3. `pf-focus-into-dialog` checks focus on dialog open.
4. `pf-kebab-expanded-state` checks exposed, enabled toggles. Missing or invalid expanded
   state fails under [WCAG 4.1.2](https://www.w3.org/WAI/WCAG22/Understanding/name-role-value.html).
   The check accepts a Boolean state from the accessibility tree or a valid `aria-expanded`
   attribute. It checks state presence at scan time. The
   [APG menu button pattern](https://www.w3.org/WAI/ARIA/apg/patterns/menu-button/)
   includes `aria-haspopup`. PatternFly 6.6.1 omits it and 6.7.0 defaults to `menu`.
   Its absence alone gives no finding or advice.

   The probe leaves expanded toggles alone. It gives advice if neither a controlled
   element nor a menu is exposed. For a closed toggle the probe tries Enter, Space,
   Arrow Down and a click in order. It stops as soon as a new menu or listbox appears.
   It compares browser node identities so a popup that moves to a new position on
   the page still counts as the same popup. If a wrapper cannot take focus, the
   probe tries its single enabled button. Several buttons give advice. If no button
   can take focus, the probe tries a click. A click that opens one or more menus
   when the keyboard did not fails the
   [keyboard check](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html).

   Each opening action gets one second to show a menu. If the toggle reports
   `aria-expanded="true"` or `aria-busy="true"`, the probe waits up to 2.5 seconds
   in total. If no popup appears, the check is `unverified`. A second activation
   could close the loading menu. Without either signal a late opening can be
   missed or attributed to a later action.

   Each key or click that fails to expose a new menu or listbox counts toward a
   limit of 20 per screen. Successful openings and keys used to navigate or close
   a menu do not count. After 20 misses each toggle that still needs an opening
   action gets an `unverified` draft. Enter, Space and a click can each activate
   the same button.

   After a keyboard opening the probe looks for focus on an item or an active item
   identified by `aria-activedescendant`. When focus stays on the toggle, lands in the
   menu or drops to the body, it can try Arrow Down and Tab. It allows 2.5 seconds
   after Arrow Down for focus to arrive before Tab can close the menu. A focused
   container alone does not establish item access. If the keys miss the items and
   there is no Tab stop inside the menu, the probe reports an accessibility barrier.
   It cannot test every custom shortcut or a separate way to do the same action.

   Multiple menus opened by a key, a possible later Tab stop and a promised menu
   that never appears give preview advice. A failed browser read leaves the check
   unverified.
5. `pf-icon-button-name` reports an exposed button with an empty accessible name. A
   missing accessibility node does not prove an empty name.
6. `pf-table-header-assoc` accepts plain `th` cells in simple tables, as
   [H63](https://www.w3.org/WAI/WCAG22/Techniques/html/H63) describes. The
   [HTML header algorithm](https://html.spec.whatwg.org/multipage/tables.html#algorithm-for-assigning-header-cells)
   assigns an automatic column header in a row without data cells. Otherwise an
   automatic row header needs a column without data cells. For
   [WCAG 1.3.1](https://www.w3.org/WAI/WCAG22/Understanding/info-and-relationships.html)
   the rule maps cells to their rows and columns, including slots covered by spans.
   It skips presentation tables (`role="none"` or `role="presentation"`) and
   hidden rows. It checks nonblank headers without a scope, id or role override.
   A header spanning columns, adjacent header levels leading to data, ambiguous
   data on both axes or a browser role pointing away from the data gives a finding.
   A header spanning rows gives advice unless its exposed direction is wrong.

   A simple table can have both row and column headers and a blank or header
   corner. A full-width total does not supply a column of data for the headers
   above it. A partial total can span the row labels without making the corner
   another header level. When Chromium exposes a row header toward its data but
   a partial total or a footer makes automatic assignment unclear, the check
   gives advice.

   The check uses nonblank text to identify data and skips cells with `headers` when
   looking for data that needs an automatic header. It gives advice for overlapping
   spans, grids over 100,000 slots and uneven rows where no conflict is clear. It
   does not validate explicit header references or prove all associations.
7. `pf-row-action-name-unique` gives preview advice for repeated names.
   [WCAG 2.4.6](https://www.w3.org/WAI/WCAG22/Understanding/headings-and-labels.html)
   calls for descriptive labels. The row can supply context. A missing name on a
   button still fails the button check.
8. `pf-toolbar-labeled-when-repeated` requires a name on each of two or more exposed
   PatternFly [toolbar roles](https://www.w3.org/TR/wai-aria-1.2/#toolbar).
   Repeated layout classes alone give preview advice.

The Chromium test in `test/providers/pf6-stock.real.integration.test.ts` builds pages
from PatternFly's published example files. It checks the PatternFly provider on those
pages. It also runs `checkPage` on a delayed dropdown and a table with 25 action menus.
A page can still have findings from axe or the keyboard walk.

Fixture behavior alone is not enough. The fixture is written to satisfy the selectors,
so it cannot catch a selector that matches nothing on a real page. `selectors.ts` is
therefore also checked against markup rendered by PatternFly itself, held in
`fixtures/pf6/rendered-markup.html` and regenerated by `scripts/render-pf6-markup.mjs`.

`pf-modal-focus-return` and `pf-focus-into-dialog` carry a stated limit. PatternFly 6
puts no marker on a control that opens a modal: the modal comes from component state
and the trigger is an ordinary button. These rules therefore reach a modal only when
its trigger declares `aria-haspopup="dialog"`, or names the modal with `aria-controls`
and reports its state with `aria-expanded`. A modal opened by a bare button is not
checked. The probe will not click arbitrary buttons on a live screen to go looking for
one, because that would submit forms and delete records.

Cut line (dropped first if time runs short): 8, then 7 and 6. Protect 1-5.

**Marker.** The initial static checks and disclosure probes require PatternFly markup in
the top document. The marker is an
element with a class token that starts with `pf-v6-`, `pf-v5-`, `pf-c-`, `pf-m-`, `pf-l-`,
or `pf-u-`, or a `data-ouia-component-type` that starts with `PF` (`SEL.pfMarker`). The
`pf-l-` and `pf-u-` prefixes let a PatternFly 4 page that carries only layout or utility
classes count. A class token counts only at the start of the attribute or after a space, so
`xpf-c-card` is not a match. A failed marker read produces a coverage gap.

On an app screen without an initial marker, the probe tries only exposed, enabled
controls that declare `aria-haspopup="dialog"`. It checks for a PatternFly marker on
or inside the newly exposed dialog, including a dialog mounted in a portal. It uses
`aria-controls` to distinguish simultaneous dialogs. If it cannot identify the target,
it reports a gap. It dismisses other systems' dialogs without applying PatternFly rules.
The probe can observe focus return only after the dialog closes. It compares the original
button's browser node identity when available, so a row can move during dismissal.

The pack reports rules that do not apply in `ProviderOutput.applicability`
with outcome `inapplicable` and `elementCount` 0, the way axe reports a rule that matched
nothing. If `Page.countEverywhere` then finds marker elements inside frames or open shadow
roots, which the rules do not read, the pack also returns one note in `ProviderOutput.notes`,
`provider:pf-rulepack/out-of-document`, that gives their count and says the PatternFly rules
did not check them. A note is disclosure only. It is not a coverage gap, the gate never reads
it, and it never moves the verdict or blocks the screen, so the pack returns no gap here. axe
and the keyboard walk still read those frames and open shadow roots. `countEverywhere` adds 0
for a frame it cannot read, so it only ever adds this note and never decides that the pack
applies. When the top document has the marker and more PatternFly markup sits elsewhere,
there is no note and no gap, and the markup elsewhere is not checked, as before. `PF_RULES` in
`rulepack/index.ts` lists the rule ids, and a unit test keeps it equal to the ids the checks
and probes write. On a page where the pack applies it reports no applicability, as before.
The pack stays off on the docs profile and reports nothing there.

### 7.2.1 RHDS rulepack

The provider id is `rhds-rulepack` (layer `rhds`, capability `live`). It checks that Red
Hat Design System (RHDS) elements are put together the way the RHDS element documentation
says. It only reads the page: no clicks and no key presses, so it does not set
`mutatesPageState`. It runs on the app and docs profiles, because RHDS is used on content
sites. It is registered in the core stack after the PatternFly pack.

Each rule quotes its source sentence word for word in `rhds/sources.ts`, from
`custom-elements.json` in `@rhds/elements` 5.0.0, which is pinned exactly as a
devDependency. A rule checks nothing its quote does not say. `test/providers/rhds/sources.test.ts`
checks every quote against that file and checks that the installed version is the pinned one.
Each draft's `why` opens with the quoted sentence, and its `fix` names the attribute or the
missing child. No page text goes into a draft: labels, ids, and `href` values decide a rule
and stay out of it.

| Rule | Element | Fails when | Evidence |
| --- | --- | --- | --- |
| `rhds-button-accessible-label` | `rh-button` | no `accessible-label`, no default-slot text a screen reader can reach, and the tree name of the inner button is empty | tree |
| `rhds-cta-link` | `rh-cta` | no `href` or an empty one, and its first child in the default slot is not an `a` or a `button` | markup |
| `rhds-tabs-paired` | `rh-tabs` | the count of `rh-tab` children in the tab slot differs from the count of `rh-tab-panel` children in the default slot | markup |
| `rhds-dialog-name` | `rh-dialog` | no `accessible-label`, no `h1` to `h6` heading with text in the header or default slot, no trigger with text, and the tree name of the inner dialog is empty | tree |
| `rhds-switch-label` | `rh-switch` | no `accessible-label`, no `label[for]` that names its id, and the tree name of the host is empty | tree |
| `rhds-accordion-header-parent` | `rh-accordion-header` | its parent is not `rh-accordion` | markup |
| `rhds-skip-link-target` | `rh-skip-link` | no `href` (or an empty one) and no slotted `a`, or an `href` fragment that names no element by id (or an anchor by name) in the document, as written or percent-decoded | markup |

Default slot means a child with no `slot` attribute or with `slot=""`, as the DOM assigns
it. The component takes any unslotted heading as its name, so an `h1` counts. An empty
heading names nothing, so it does not count as a name source, and the rule asks the tree.
Default-slot text is only the text a screen reader can reach: text under `aria-hidden`,
`inert`, `hidden`, a closed `dialog`, `display: none`, or `visibility: hidden` is left out,
so an "x" under `aria-hidden` does not stand in for a name. Text hidden only on screen, such
as a screen-reader-only class, still counts. A markup source that is missing sends the rule to
the tree, so leaving hidden text out can only lead to more tree checks, never to a fail the
tree does not confirm.

All drafts are `deterministic`. The markup rules fail outright. The naming rules trust the
accessibility tree: markup decides whether a name source exists, and a draft fails only when
there is none and the tree reports an empty name for the inner control. When the element is
not upgraded (its definition did not load, so it is not `:defined`), the draft is
`unverified`, never `fail`. When the control has no node in the tree, for example a closed
dialog, the draft is `unverified` too. The inner control is read with
`Page.axInShadowRoot`, which finds the element inside the host's open shadow root in an
isolated world and reads its node from the accessibility tree. Markup facts come from
`Page.hostMarkup`, also read in an isolated world, so page script cannot change them.

Each check runs inside its own try/catch, as in the PatternFly pack. A check that throws
becomes a `not-covered` gap named `provider:rhds-rulepack/<rule>`, and the other checks
still run.

**Marker.** The pack runs only on a page whose top document holds an element the pinned
release defines, read with `queryAll`, the same read the rules use. CSS has no selector for a
tag name prefix, so the marker lists every tag in the pinned `custom-elements.json` (all of
them start with `rh-`), and the sources test keeps the list equal to the manifest. A tag that
a later release adds is not in the list, and no rule checks it either. When the top document
has no marker the pack returns no drafts, and reports each of its seven rules as
`inapplicable` with `elementCount` 0, on both profiles. If `Page.countEverywhere` then finds
RHDS elements inside frames or open shadow roots, the pack also returns one note,
`provider:rhds-rulepack/out-of-document`, that gives their count and says the RHDS rules did
not check them. So an application shell that keeps every RHDS element in a shadow root says
which rules did not read it. The note is disclosure only. It is not a coverage gap, the gate
never reads it, and it never moves the verdict or blocks the screen. axe and the keyboard walk
still read those frames and open shadow roots, so the screen is checked by them as on any
other page. As in the PatternFly pack, `countEverywhere` only ever adds this note. On a page
where the pack applies it reports no applicability.

Stated limits. The rules read the top document only, like the PatternFly rules. When the top
document has an RHDS element, more RHDS elements inside open shadow roots or frames are not
checked and raise no gap and no note. RHDS components hold other RHDS elements in their own shadow roots,
so a gap there would fire on every RHDS page. The structure rules read authored markup, so an element that moves its children
after load is read as it is at scan time. `rhds-dialog-name` cannot confirm a name on a
closed dialog with no name source in its markup, so that case stays `unverified`.

The applicability entries a pack reports when it does not apply flow downstream like axe's
inapplicable entries. The run record counts each such rule as abstained for the screen
(`summarizeApplicability`), the Result document carries them per screen, and an unseen
screen drops them with its drafts. The gate, the floor, and the baseline do not read
applicability.

### 7.3 Keyboard walk

Tab through the page and record/assert focus: the focused element's accessible name
and role at each step and after each interaction, read from the accessibility tree over
CDP. Bounded with a stop cap (200 tab stops by default), cycle detection, a time cap (15
seconds by default in the CLI, the stop hook, and the overlay), and per-node partial tree reads.
A screen sets its own stop cap and time cap in `keyboardWalk.perSurface` (section 22), and a
Playwright test passes the `tabCap` and `wallClockMs` options of `checkPage`.

Runs a small set of data-step kinds passed as data: `tab`, `press-escape`, `activate`,
and `assert-announced(region, contains)`.

Marks any focus it cannot confirm as `unverified` rather than passing. Does not hang
on a focus trap. On every live scan it also runs the stop role rule, `voicing/stop-no-role`, on
each stop: a preview check that the stop has a role a screen reader can say (section 7.5.2).

**What a scan observes.** After the screen is ready, the CLI records a transcript before
running providers. By default it presses Tab 50 times. After each press the step runner reads
the focused path and accessibility node, checks whether focus is readable and on the body,
then reads the announcements. It saves only the stops before the first repeated path.
The remaining presses still happen. A focus handler can add or remove a control on a later visit.

The CLI returns focus to the body and waits for temporary content from the scan to clear.
Providers see the resulting page, including changes made by focus handlers. The keyboard
provider starts its own walk from the body. For each readable control it checks, the step
runner reads the node first. The provider then checks the stop and reads the node again
for its findings. The two reads can observe different states. Playwright's `checkPage`
runs the providers without the CLI's preliminary transcript.

The Chromium tests in `test/providers/keyboard-walk.real.integration.test.ts` cover both
directions. On the fifth visit, one page adds an unnamed button and another removes it.
Stopping at the first repeated path can miss a new issue or report one that has disappeared.

**How the walk ends.** The walk starts on the body. Only focus on the body can complete it: a
browser moves focus there after the last control on the page. A script that blurs a control
when it gets focus, or a keydown handler that stops Tab and drops focus, also leaves focus on
the body, in the middle of the page. So the walk confirms the end with one more Tab. In
Chromium, Tab after the last control moves focus to the body and the next Tab goes back to the
first control, on a page with three controls and on a page with one; on a page with no control,
every Tab leaves focus on the body (`test/providers/keyboard-walk.real.integration.test.ts`
records this). The walk is complete only when that extra Tab lands on a stop it already walked.
Any walked stop counts, not only the first, and a stop counts when it is the same element or has
the same path. The element is matched by the browser's own node id, read over CDP
(`Page.activeElementKey`), which does not change while the element stays in the document. So a
first control that goes away during the walk, such as a timed banner whose removal moves every
control after it to a new path, still wraps to a known stop, and so does a list that re-renders
and puts a new item at the path of the first stop. When the browser gives a node id for both
elements, a path match alone counts only for the first stop walked, so another element that took
a later stop's path does not confirm the end. When the extra Tab lands in a region the walk
cannot read (below), the region's path is all the walk can match, and every control inside the
region has it. A control in the region that blurs itself drops focus to the body mid-page, and the
next Tab goes to the next control of the same region. So the end is confirmed through a region
only when the region is the first stop walked, and Tab out of it, pressed at most 100 times, lands
on the second stop walked, or on the body when the region was the only stop. Anything else is cut
short. After the extra Tab, the walk discards what that
Tab announced and puts focus back on the body, so a flow or voice contract that runs next starts
where it did before the end was confirmed. A walk that reached no stop is complete only when
the extra Tab leaves focus on the body, and that page is then left to the blank-page detector
below. Anything else is cut short (below), and the gap says one more Tab did not go back to a
control the walk had reached. Focus can also reach the body
because a page script called `focus()` on a body that has a `tabindex`, in the middle of the
page. usabl's own `focusBody`, which starts the walk, gives the body `tabindex="-1"` when it has
none, so a page's `document.body.focus()` moves focus to the body mid walk even on a page that set
no `tabindex` itself. The next Tab from a focused body starts again at the first control, so the extra Tab
alone would read that as the end. At the real end no element has focus, and
`document.activeElement` only falls back to the body. So before the extra Tab, the end rule
reads whether the body itself holds focus (`Page.bodyHoldsFocus`, the browser's own `:focus`
state, read in an isolated world). When it does, or when the read fails, the walk is cut short,
and the gap says a script moved focus to the document body itself. The focus order check on design requirements uses the same end rule
(`providers/keyboard-walk/walk-end.ts`). A page with one control or a skip
link wraps as any other page does. Tab that brings focus back to
a stop already reached, without passing through the body, is a cycle, and a cycle means Tab
never reached the rest of the page. So a cycle never ends the walk as complete. The walk is cut
short, and the cycle is the stops from the first visit of
the repeated stop to the last stop before the repeat. Only those stops are judged, never the
stops walked before the cycle began. A cycle that one open modal dialog holds in full is read as
expected, because a modal dialog may keep focus inside itself. The gap then says focus stayed
inside an open modal dialog and the rest of the page was not walked, and nothing else is
reported. The gap makes no claim that the dialog is right to keep focus: its role and
`aria-modal` come from the page. Every other cycle is a keyboard trap (WCAG 2.1.2, No Keyboard
Trap), and the walk also emits one deterministic `keyboard-walk-trap` draft: severity
`critical`, confidence `fail`, layer `walk`, the path of the first stop of the cycle as its
element path, and `evidence.extra.cycle`, the path of each stop of the cycle in Tab order. The
draft carries no page text: no name, no role, no label. A control that keeps focus on every
Tab is a trap of one stop.

**A walk that was cut short.** A walk that stops before its end rule confirms the end of the
focus order is cut short. Every reason is read the same way: the stop cap, the time cap, a
cycle (a trap or one open modal dialog), an extra Tab that did not confirm the end, a script that
moved focus to the body, a region the walk cannot read that Tab did not leave, focus that went
back into a region the walk had walked past, and focus that went into a region at the path of a
control it had just walked (below). The
keyboard walk gives the screen one `not-covered` coverage gap, with the screen's url as its ref.
The reason starts `on screen <id>, the keyboard walk was cut short, so this screen is not
covered.`, says why and after how many tab stops, says that accessibility barriers past that
point are unknown, and says what to do. For the stop cap and the time cap it names the setting
in `usabl.config.json` (`keyboardWalk.perSurface.<id>.tabCap` or `.wallClockMs`) and the
`checkPage` option of the same name. A page handed to `checkPage` with no `screenId` reads no
config, so its gap names only the `checkPage` option. The stop cap counts presses of Tab, except presses that step through internal sub-controls inside a
browser user-agent shadow root (such as the fields of `<input type="date">` or controls inside
`<audio controls>`), which have a separate bound of 30 presses per control. A press inside a region
the walk cannot read is not a new stop, so the gap for the stop cap names both numbers, such as
`its limit of 200 presses of Tab after 51 tab stop(s)`, and says why they differ. The reason holds
counts and usabl's own words, never page text.

It is a gap, never a draft. A draft can be accepted onto the evidence floor. When the walk
gave a `keyboard-walk-truncated` draft, a baseline taken while the walk was cut short floored it,
and every later run carried it and showed a pass, although the controls past the cut were never
walked. The gate never floors or carries a gap, so a screen whose walk was cut short is never
pass and gets no run record. `usabl baseline` writes no entry for it, and a full baseline
refuses while the screen is not covered (`usabl baseline --partial` writes the other screens).
A floor written before this change can still hold `keyboard-walk-truncated` entries. The gate
reads them as one `not-covered` gap on `.usabl-evidence.json` that names their screens and the
command that rewrites the floor without them (`usabl baseline`, or `usabl baseline --partial`).
It never carries such an entry, never claims it fixed, and never shows it as headroom or as a
barrier not seen. A walk that ends exactly at its stop cap with the end confirmed is complete:
the extra Tab that confirms the end is not a stop. The trap draft (`keyboard-walk-trap`) stays a
draft beside the gap.

An open modal dialog is read at each stop, by `Page.activeModalDialogs`, or by
`Page.activeStopFacts` when the stop role rule runs, which returns the same paths in the same call
as the facts that rule needs. The read goes from the element that has focus up the flat tree: a slotted element climbs through its slot, a shadow root
climbs to its host, and a same-origin frame climbs to its frame element. A `dialog` element
counts only in the browser's own `:modal` state, which only `showModal()` gives it, so a
dialog opened with `show()` or the `open` attribute is not modal. An element whose first
recognized role is `dialog` or `alertdialog` with `aria-modal` true counts while it is
connected, rendered, not hidden by visibility, and not under `aria-hidden`, `inert`, `hidden`,
or a closed `dialog`. That test is the same one the announcement capture uses, so the walk and
the capture read a modal the same way. A cycle counts as inside one only when the same dialog holds every stop of it, so
a cycle that passes through two dialogs, or leaves the dialog, is a trap. A dialog opened with
`showModal()` and no script that keeps focus in it lets Tab leave the document after its last
control, so focus reaches the body and the walk ends complete. The content behind such a
dialog is inert: out of reach of the keyboard and left out of the accessibility tree.

**Shadow roots and frames.** `document.activeElement` stops at the host of a shadow root
and at a frame, so every control inside one would get the host's or the frame's path. The
walk would read the second control as a return to the first, end as if the focus order were
done, and never reach the controls after it. The focus read therefore follows focus into
every open shadow root and every same-origin frame, in an isolated world, to the element
that really has focus. Its accessible name and role are read from that element, and its
path joins the path of each tree in turn: ` >> ` before the path inside a shadow root, and
` >> internal:control=enter-frame >> ` before the path inside a frame. These joined paths
are identity strings, not selectors or locators: no code looks an element up by them, and a
locator built from one can match more than one element, because Playwright's CSS engine also
searches open shadow roots. An element outside every shadow root and frame
keeps the path it had before, so its identity key does not change. The walk ends as
complete only when focus reaches the body. The read enters `iframe` and
`frame` elements only. Any other element that holds a frame, such as an `object` or `embed`
element that shows a document, or a `fencedframe`, is found through the browser's own DOM read
over CDP (the browser gives a frame owner a frame id or a content document), and focus on it
counts as a frame the read cannot see into. When focus moves into a closed shadow root, into
a frame from another origin, into such a frame owner, or under more than 1024 shadow roots
and frames, the walk cannot tell one control there from another. A closed shadow root that
does not hold focus, such as one inside a focusable host, is walked past as usual.

**A region the walk cannot read.** Such a region does not end the walk. The walk counts it as
one tab stop that it could not read and keeps pressing Tab. Each Tab that leaves focus in the
same region is not a new stop. When focus is readable again, the walk goes on from there, so the
controls after the region are checked. If 100 Tabs in a row leave focus in the region, Tab may
never leave it, and the walk is cut short. The bound of 100 is fixed. A region with 100 or more
controls inside it always cuts the walk short, even when it is listed (below), so check such a
screen by hand, or point a screen of its own at a state where the region is closed. Focus that
goes back into a region the walk walked past, after other stops, also cuts the walk short, with no
`keyboard-walk-trap` draft. Content slotted into a closed shadow root between its own controls
reads that way with no trap at all, because every control inside the root has the host's path, so
the repeat is not evidence of a trap. A host with a `tabindex` whose closed shadow root holds
controls is a stop the walk can read, and Tab then goes into the root, where every control has the
host's path. That repeat is not a trap either. The walk records the region and is cut short, with
no trap draft, because it cannot tell where focus is in there, even when the region is listed. The
end rule matches a region stop by its path, only as described under How the walk ends. The presses
of Tab the end rule makes out of a first region read the walk's time budget, so a walk that runs
out of time there is cut short by the time cap. The
controls inside the region were not checked, so each region gives the screen its own
`not-covered` gap. The reason says at which tab stop the walk met it and what it is, and says to
check its controls by hand, or to use an open shadow root or a same-origin frame so usabl can
walk them.

**A region the team lists.** A team that accepts that a region is not checked lists it for that
screen under `keyboardWalk.perSurface.<id>.unreadableRegions` in `usabl.config.json`. A listed
region is not a gap. It is a known limit: a provider note with ref
`provider:keyboard-walk/unread-region` that says the region was not checked and is listed, so it
does not block. The verdict line says `with known limits` after the exit code, and a passing
run's meaning reads "Parts your team listed as
known limits were not checked." The terminal summary, the self-check, and the stop hook after a
scan print the note under `disclosed, does not block`. The pull request comment heading says
`with known limits` and the note is listed under `Disclosed, does not block`. The overlay shows
`Automated checks, with known limits` and lists the note in its coverage footer. The docs output adds the
note to the screen's keyboard walk order as a known limit. The `checkPage` summary says
`with known limits` after the verdict, such as `Automated checks, with known limits: 0 blocking, 0 needs
review, 0 gap(s)`, and its result has `knownLimits: true`. One surface does not show it: a stop
that the stop hook allows from a stored run record, with no scan. A run record omits known
limits, so that line says `Stored run record (exit 0, not re-scanned)`, and it adds
that known limits from the scan are not shown there and that `usabl check` shows them.
One listing line covers every region with that name on its screen, however many the walk meets.
`usabl.config.json` is guarded, so a pull request that adds a listing needs approval, and in CI
the CLI gate reads the listing from the trusted ref, as it reads the rest of the config. With a
trusted ref that has no readable config, no listing applies. `checkPage` is different: it reads
`usabl.config.json` from the working tree at `projectRoot`, also in CI, so a pull request that
adds a listing sees it in its own Playwright test. `checkPage` is not a gate, and the CLI gate
still requires approval for that edit. A listing that matched no region on
a walk that reached the end of the page is stale. It gets a note with ref
`provider:keyboard-walk/stale-region-listing` that asks for the line to be removed or corrected.
It is not a known limit. A walk that was cut short reports no stale listing, because it did not
see the whole page.

How a region is named. The name is read in an isolated world from the browser's own DOM over
CDP, so page script cannot answer for it.

- A frame is named by the origin of the address its owner element states: `src` for an `iframe`,
  `frame`, or `embed` element, `data` for an `object` element. It is listed as
  `{"frameOrigin": "https://chat.example.com"}`. An origin does not change with the frame's place
  in the page, its rows, or its text, and a third-party widget keeps one origin across releases.
  The listing must be a bare `http` or `https` origin, with no path, query, fragment, or user
  name, because the walk compares the origin only. A default port is dropped, as the browser
  drops it. Known limit: a frame that moved to another address after it loaded keeps the origin
  of the address its element states.
- A closed shadow root is named by the tag of its host element, listed as
  `{"shadowHost": "chat-widget"}`. The tag is the name the component registered, so it does not
  change with the host's place in the page or its content. The listing must be a lowercase tag
  name.
- A frame whose address is not `http` or `https` (no address, `about:blank`, `data:`, or a
  `fencedframe`), and focus under more shadow roots and frames than the walk follows, have no name
  a listing can use. They are always gaps, and the gap says so.

A listing names one region, and a screen lists at most 20. Every name the page gives is passed
through `scrub.ts` and cut to 100 characters before it is printed, and a listed origin is never
printed back in a refusal.

**A blank page.** Each stop of the transcript the check runner collects records whether the body
had focus there (`onBody`), read from the page in an isolated world. A screen where every stop
has focus on the body is unseen: a page that never rendered, one behind a login, and one that
threw on mount all look like this, so its findings are dropped and it gets a `not-covered` gap
(`coverage/unseen.ts`). The detector reads that fact, not the path. A body with an id has that
id as its path, so `<body id="app">` never read as the body when the detector read the tail of
the path, and a screen that crashed on mount read as seen. An empty transcript is no evidence
either way, so it is not unseen.

In `checkPage` the same detector reports a blank page, and only a blank page. `checkPage`
collects no transcript of its own. The keyboard walk returns the stops it reached, the body stop
included, with whether its end rule confirmed the end (`WalkRecord`), and `runProviders` passes
the first such record to the caller. The record is measurement for this check only: no draft,
finding, or verdict is made from it, the gate never reads it, and no CLI scan carries it, so a
CLI result is the same as before. `checkPage` makes the blank-page gap only when both hold:

- the walk was complete and every stop stayed on the body (`walkStayedOnBody`, the one body-only
  detector, which the CLI's unseen pass runs too);
- the page shows no content.

Then the gap is a `not-covered` gap with ref `readiness:<screenId>`, built by the CLI's own
function (`markUnseenScreens`), so it has the CLI's wording, with or without a readiness signal.
A static page with text or an image and nothing to Tab to can still be checked by
`checkPage`. The separate rule for scripted app screens applies even when the
keyboard walk is disabled. A declared signal must hold in either case.

What the page shows is read once, after the walk and the checks, and only when every stop stayed
on the body (`Page.pageShowsContent`, in an isolated world). `innerText` does not reach into a
shadow root, and design system components render there, so the read walks the nodes itself: the
document from the body, each open shadow root, and each same-origin frame. A page shows content
when it has either of these:

- a text node with a character that is not white space, whose element passes the browser's
  `checkVisibility` (not `display: none`, not `visibility: hidden`, not `opacity: 0`) and that is
  laid out in a box with a width and a height;
- an `img`, `svg`, `canvas`, `video`, `picture`, `object`, or `embed` element, or an element whose
  role is `img`, that passes the same visibility test and whose box has a width and a height.

A visible same-origin frame counts only through what its document shows, by these same rules, so
an empty one, such as `about:blank` or an empty `srcdoc`, is not content.

What does not count: a CSS background image (the element that shows it is empty), content hidden
with CSS as above, content in a closed shadow root, a frame the read cannot see into, such as a
frame from another origin or one sandboxed without `allow-same-origin` (the read cannot see what
it holds, so even a visible frame with a box is no evidence that the page rendered: it may hold a
blank app, an error page, or a third-party widget), a hidden frame, a frame nested more than eight
frames deep (the read does not follow it), `script`, `style`, and `template` content, and the
document title. When every stop stayed on the body and the only content is a frame the read cannot
see into, the page is reported not covered; the team can check it by serving the frame from the
same origin, or by hand. Focus usually moves into a frame, though, so the walk leaves the body and
this read does not run. A frame the walk cannot read into stops the walk there, and that walk is
not covered, so a page whose only content is such a frame cannot read as a pass on the strength
of it. A frame from the same origin is walked inside, like the rest of the page. Text that is
visually hidden but laid out, such as text clipped to one pixel for screen readers, counts. A
browser that cannot say whether an element is visible gets no benefit of the doubt: the element
counts as hidden. A read that fails, or that passes 200,000 nodes without finding content, reads
as no content, so the page is reported blank.

A walk that was cut short gives a record that says it was not complete, so the blank-page check
does not read it and makes no blank-page claim. Its own gap already keeps the page from
verifying. A walk that did not run, because the caller passed
`keyboardWalk: false`, gives no stops either, so `checkPage` makes no blank-page claim and the
page reads as its other checks found it. A blank page checked that way is caught only by a
`reachedWhen` readiness signal that the page fails.

Known limits of what the scan sees. A page with no tabbable control has a walk that stays on the
body, so the CLI reads it as unseen. A readiness signal that holds does not change that, because
the two detectors are independent (`coverage/unseen.ts`). The way out is to check such a page
with `checkPage` in a Playwright test: there the same page reads as checked when it shows
content, as described above. The dialog probe waits up to 2.5 seconds for a dialog to open.
A promised dialog that does not appear leaves the check unverified. The menu probe waits
up to one second per opening action, extended to 2.5 seconds for an expanded or busy
toggle. A promised menu with no response gives advice. An opening that starts but
shows no popup leaves the check unverified.
Section 7.2 lists the limits on menu actions and focus checks. The live-region
capture still records text that is out of the accessibility tree in three cases it does not
read: text under `content-visibility: hidden`, text inside a closed `details` element, and text
under an element hidden through `ElementInternals`.

The other checks that read focus treat an unreadable focus the same way. Each transcript
stop records why its focused element could not be read. At such a stop, the interaction
contract tier emits `voicing/focus-unreadable` as `unverified` instead of
`voicing/missing-name` or `voicing/missing-role`, and the word-level tier keeps a missing-words
draft `unverified` even for a promoted obligation class. A flow requirement whose text was not
heard in an announcement emits its draft as `unverified`, with the cause, instead of `fail`,
because the text may be the name of the control it could not read. The live announcement
check still runs at such a stop, since what the capture heard does not depend on the focus
read.

### 7.4 Declarative interaction probes

Multi-step interactions expressed as data (JSON steps a generic runner executes). A
step that cannot establish its fact emits `unverified`. Adding a new interaction check
needs no engine change, just data.

### 7.5 Voicing lane (voice requirements)

The voicing lane lives under `src/voicing/` and is exported from the library
(`runStructuralTier`, `runVoicingTier`, `makeVirtualSrProvider`, `normalizeToken`,
`obligationSatisfied`). It runs an interaction contract, a list of steps and what a screen
reader user must hear after each one, on a live page. A team writes a contract as a `voice`
requirement in the requirements folder (section 13). Each voice requirement becomes one
provider named `intake:<id>`, built where the flow providers are built, so the CLI scan and
`checkPage` both run it. Like a flow provider it is flagged as changing the page, because it
clicks and presses keys, so it runs after every provider that reads the page as loaded,
the PatternFly rulepack included.

What it proves. The runner records one stop for each step, after the step and the settle wait.
At the stop named by an obligation's `afterStep`, the structural tier checks that the focused
control has an accessible name, that it has the `focusedRole` when one is given, and that a
live region received some text when `mustAnnounce` is true. The voicing tier checks that the
words of that stop, the focused control's name, role, and states and the live text, hold every
`requiredTokens` word, compared without case or punctuation in any script. Before it compares,
`normalizeToken` removes invisible format characters that a reader skips, such as the soft
hyphen, the zero width space and joiners, and the bidi marks (every default-ignorable
character). So a word that a soft hyphen splits on the page is whole again: "Ge", a soft hyphen,
and "speichert" meets "gespeichert". It then joins a negating prefix to the word after its hyphen (see Negation below)
and turns other punctuation into spaces. A required phrase counts only as whole words: the text
on each side of it must be the start or end of the words, or a space. So "unchecked" does not
meet "checked", "undeleted" does not meet "deleted", and "unsaved" does not meet "saved". A
phrase can still run across two announcements, such as the name and the role. A required phrase
that is exactly "on" or "off" is met only by a state of the stop, never by the name or live text
(see the states below).

Negation. A match does not count when a negating word comes up to three words before it, in the
same announcement and the same clause. The negating words are "not", "partially", "cannot",
"unable", "no", "never", and "nothing", and a contraction of "not" made from one of these stems:
isn, wasn, aren, weren, don, doesn, didn, can, couldn, won, wouldn, shouldn, hasn, haven, hadn,
mustn, needn, ain, mightn, shan, daren, and oughtn. A contraction counts when it is typed with
an apostrophe that normalizing removes, such as ' or ’, or with the modifier letter apostrophe ʼ
or the modifier letter turned comma ʻ. "isnt" with no apostrophe, or "isnʹt" with the modifier
letter prime, is not read as a contraction, so "Box isnt checked" still meets "checked".
"Column T selected" and "Plan T saved" are not contractions, so they meet "selected" and
"saved". So "not checked" does not meet "checked", while it does meet "not checked"; "Changes
could not be saved", "Changes cannot be saved", "Couldn't be saved", "No changes saved",
"Nothing was saved", and "Never saved" do not meet "saved"; "Message not yet sent" does not meet
"sent"; "Cannot save" and "Unable to save your changes" do not meet "save"; and "Partially
saved" does not meet "saved". A negating word after the match does not reach it, so "Saved.
Unable to sync" meets "saved".

Reading stops at the start of the announcement that holds the match (the name, the role, one
state, or one live text), at the end of a clause, and at the word "but". A clause ends at a
period, comma, semicolon, colon, question mark, exclamation mark, or ellipsis character (…)
followed by white space in the raw text, read before normalizing removes it. A closing quote or
bracket can come between the mark and the white space. A hyphen, an en dash, or an em dash with
white space on both sides also ends a clause; a dash with no white space beside it does not. So
a checkbox named "Do not notify" or "No email" still meets "checked", a toggle named "NOT", as in
a query builder, meets "button", "Not a member? Your draft is saved", "Don't forget: changes
saved", "No connection – changes saved locally", `You chose "Not now." Saved`,
`(Not now.) Saved`, and "Not now… Saved" meet "saved", and "not only saved but synced" meets
"synced".

The rule reads words and punctuation, not meaning, so some negated words still count. A clause
end inside a negated sentence stops the reading there: "Your file could not, at this time, be
saved" meets "saved", and so does the same sentence with spaced dashes in place of the commas.
An ellipsis does the same: "Could not… be saved" meets "saved", as "Could not... be saved" with
three periods does. A spaced dash ends a clause even inside a range or a name, so a negating word
before the dash does not reach a word after it: "No 1 - 5 saved" and "Not Smith - Jones saved"
meet "saved", and "No 2023 – 2024 results" meets "results". A negating word four or more words
back is not read: "Changes were not able to be saved" meets "saved".

A negating prefix, "un" or "non", joined by a hyphen to the word after it makes one word with
it: "un-checked" compares as "unchecked", so it does not meet "checked", and "Non-compliant" does
not meet "compliant". A prefix that does not negate splits at the hyphen as before, so
"pre-checked" still meets "checked". Only the hyphen, the Unicode hyphen (U+2010), and the
non-breaking hyphen (U+2011) join a prefix to the word. An underscore, an en dash, or another
dash splits as before, and so does any other prefix, so "un_saved" still meets "saved",
"un–checked" written with an en dash still meets "checked", and "Row de-selected" still meets
"selected". Punctuation inside a number splits it too, so "10.0 errors" still meets "0 errors".

The voice lane and calibration read this one rule, `NEGATION` in `src/voicing/normalize.ts`, for
every phrase. It reads English only: "nicht gespeichert" still meets "gespeichert". Missing a
match is the safe side, since it gives a finding, never a pass.

Write each required word whole, as the reader says it. Whole-word matching, the negation rule,
and the state rule refuse some matches a requirement author might expect. Each one gives a
finding, never a pass, but a promoted class blocks on it:

- Another form of a word does not meet it: "delete" does not meet "deleted", "item" does not
  meet "items", and "success" does not meet "successfully".
- A word up to three words after a negating word in a name or live text does not count, even
  when the negation is part of a name: "Do not disturb" does not meet "disturb", and "Not now"
  does not meet "now". Require the whole phrase, such as "do not disturb". Required "not
  available" and "cannot save" still meet.
- The negation rule reads words, not meaning, so a word it reaches does not count even where
  the sentence does not negate it: "not only saved but synced" does not meet "saved", and
  "Don't refresh until saved" does not meet "saved". "No" used as a number sign without a period
  reads as the negating word, so "Invoice No 5 saved" does not meet "saved", while "Invoice No. 5
  saved" does.
- A hyphenated word with a negating prefix is one word: require "non-compliant" or
  "noncompliant", since "non compliant" with a space does not meet it. Write the hyphen the way
  the page does: a page that writes "Non–compliant" with an en dash does not meet a required
  "non-compliant", because the en dash does not join the words. "UN" as an acronym reads as the
  prefix "un", so "UN-Habitat" does not meet "UN Habitat", and a dangerous goods number
  "UN-1203" compares as "un1203", so it does not meet "1203".
- An invisible format character is removed, so the text on each side of it joins into one word.
  Where a page uses a zero width space or a zero width non-joiner as a word break, in a script
  written with spaces or in one not in the list of scripts written without spaces below, the
  words join and a phrase misses. Javanese, and Persian typed with a non-joiner where another
  writer types a space, are examples. Thai, Lao, Khmer, and Myanmar do not change, since every
  edge there is already a word edge.
- A required "on" or "off" alone is met only by the state of a switch at that stop. Live text
  such as "Dark mode on" does not meet it; require the longer phrase, such as "dark mode on". A
  library caller of `obligationSatisfied` that gives tokens without a `kind` never meets a bare
  "on" or "off", since no token is known to be a state.
- Korean is written with spaces, but its endings attach to the word, so "삭제" (delete) does not
  meet "파일이 삭제되었습니다" (the file was deleted). Require the form the page says.

Scripts written without spaces. Han, Hiragana, Katakana, Thai, Lao, Khmer, and Myanmar are
written without spaces between words, so where a character in one of those scripts meets the
phrase, on either side of the edge, that edge counts as a word edge. A longer word in those
scripts still meets a shorter one inside it: "未削除" (not deleted) still meets "削除" (deleted),
since the negation rule reads English only. Other scripts written without spaces, such
as Javanese, Balinese, Yi, Tai Tham, New Tai Lue, and Tai Le, are not in that list, so they
match by whole words: a phrase inside a longer run of one of them does not meet, which gives a
finding, never a pass.

The states in a stop are the words usabl says for the browser's states. They follow what a
screen reader says where usabl knows it, but they are not a reader's exact words. A checkbox
says "checked", "not checked", or "mixed", and so does any other control with a checked state,
such as a radio button or a menu item checkbox, except a switch. A switch, which is any control
the browser gives the role switch, a checkbox input with `role="switch"` included, says "on" or
"off", the words screen readers use for a switch; no reader capture in the corpus covers a
switch yet. A switch has no mixed state. Chromium gives `aria-checked="mixed"` on a switch as
"false", so it says "off". The browser gives "mixed" only for a checkbox input with role switch
that a script made indeterminate, and usabl says nothing for it, because no reader capture shows
what a reader says there. Names often hold "on" and "off", as in a switch named "Turn on Wi-Fi",
so a required phrase that is exactly "on" or "off" is met only by this state, never by the name
or live text: that switch, when it is off, does not meet "on". Other state words have no such
rule, so a state word in the name or live text meets it too: a checkbox named "Show checked
items" that is not checked meets a required "checked". A toggle button says "pressed", "not
pressed", or "mixed". A control that can expand says "expanded" or "collapsed". A field the
browser marks invalid says "invalid". Chromium gives invalid as the text "true" for
`aria-invalid` true, spelling, grammar, or any other word, and for a native field that fails its
own check, such as an email field that holds "ed@", so each of these says "invalid". An empty
required text field also fails its own check, but Chromium gives it as "false", so it says
nothing, as a valid field does. Any other state is said by its name only
when it is true, such as "selected", "required", or "disabled". Some of those are the browser's
names and not words a reader says that way: "focusable", "focused", "settable", "multiline", and
"readonly". A false "selected" is not said, because no reader capture in the corpus shows a
reader saying it. The browser gives checked, pressed, and invalid as text, not as true or false,
and the transcript reads that text. The keyboard walk uses the same words, so every keyboard
walk stop in the result, the announcements in the pull request comment, and the announcement
snippets in the docs output show them too. Two checks prove
less than their names suggest. Because there is always one stop per step, the "focus did not
reach the window" draft never fires on a scan; it fires only for a hand-built transcript. And
`maxTabPath` is compared with the number of stops, which is the number of steps the contract
lists, so it checks the length of the contract, not how many Tab presses a user would need.
None of this proves what a real screen reader says; the transcript comes from the
accessibility tree and the live-region capture (section 26).

Preview by default. Both tiers emit `preview` drafts, with confidence `unverified`, unless the
obligation's `class` is listed in `promotedObligations` in the trusted config. Preview never
moves a verdict: the gate ignores it, `checkPage` lists it as `advisory` (section 11.6), and the
terminal, the stop hook, the overlay, and the pull request comment list it in their advisory
group (section 16). A promoted finding is deterministic, and each surface lists it as blocking. A draft about
the whole contract, such as no stops at all or an over-long tab path, is deterministic only
when every obligation class in the contract is promoted. No class has met the promotion bar,
so nothing from this lane blocks a run until a person promotes a class. Under a trusted ref,
`promotedObligations` is read from the trusted config like every other field, so a pull
request cannot promote a class for its own run, and when the trusted config is missing or
unparseable no class is promoted.

Rule ids. The tiers emit `voicing/` rules, such as `voicing/missing-name`. A provider built
from a voice requirement replaces `voicing/` with the requirement, as in
`intake:delete-row-announces/missing-name`. A finding's identity is its screen, its rule, and
its element, so without the requirement in the rule two contracts with a miss on the same
control would share one identity, and a waiver or floor entry written for one would cover the
other.

Settling. After each contract step the runner waits for the page to settle, and only then
reads focus and drains the live record. Settled means three things at once: five equal element
counts in a row, 500 ms apart, so at least 2 seconds; no network request in flight for 500 ms;
and no text recorded by the live-region capture for 500 ms, read without draining it. The third
signal catches a live region whose text changes late with no element added and no request sent.
The wait has its own cap of 6 seconds, far below the page-load budget; a page that settles
returns as soon as it does, so only a page that never settles pays the whole cap. Before the
first step the runner drops what earlier checks left in the record. A window where the page
was still changing at the cap, or whose live region record could not show whether an open
modal dialog hid a live region message (section 11.6), decides nothing: each obligation in it
becomes one `window-undecided` draft,
`unverified`, that names the contract, the step, and the cause, never a miss and never a pass.
It is preview unless the obligation class is promoted; promoted, it is a deterministic
`unverified` draft, so the run reads `not_covered`. The draft carries no wait time, so the
result does not depend on how long the wait took. The keyboard walk does not wait this way.

Static-only runs. A static-only run grants no live capability, so each voice provider becomes a
`capability-denied` gap with ref `provider:intake:<id>` and reason
`provider intake:<id> denied capability: live`. The screen is then not cleanly scanned: no
voicing finding, and no clean pass for that screen.

#### 7.5.1 Silent change rule (no contract needed)

The silent change rule is an additional check in the voicing lane. It flags an action step that
changes the page while the check sees no live region message, no focus move to a named element
with a role other than generic or none, and no new name on the control that received the action
while that control has focus. Nobody has to write down what the step should have said. It lives
in `src/voicing/silent-change.ts` and `src/voicing/tree-change.ts`, and its rule id is
`voicing/silent-change`.

Where it runs. Inside the two loops that already drive steps: the flow provider's own step loop
and the contract step runner of each voice requirement. It reads around each step those loops
drive and never drives a step itself, so it cannot delete a second row. It adds no step, needs
only the `live` capability, and makes no network call. It runs whenever a flow requirement or a
voice requirement runs on its screen, and on the actions of a Playwright test that passes a watch
to `checkPage`, the third source (see "An additional step source" below). With none of the three,
there are no driven steps, nothing runs, and no provider is added. Its drafts come back with the
drafts of the provider whose loop it watched, under its own rule id, never the requirement's.

What an action step is. A step of kind `activate` (Enter on the focused control) or `click`. A
Tab step is not one: Tab moves focus, and the focused control's name and role are the speech for
it. A `press` step and a key such as Escape or an arrow key are not judged, and `type` steps
are out, because a character counter would be a finding on every keystroke.

What it reads, per action step:

1. Did the page change in a way assistive technology can perceive. Two reads of the whole
   accessibility tree of the main frame, one before the step and one after its settle window
   (the wait in section 7.5), through `Page.fullAxTree()` over `Accessibility.getFullAXTree`.
   The browser computes that tree, and no page script world takes part. A change is a node
   added or removed, or a name or a checked, expanded, pressed, selected, invalid, or sort
   state that changed, outside the control's own change. Nodes are matched by DOM backend node
   id. The browser does not expose `aria-sort` as a tree property, so the sort state of each
   column and row header is read from its attribute through the browser's DOM read, inside the
   same budget. The control's own change is its own states, the states of its ancestors, and
   every node its `aria-controls` names, with everything under those nodes, when its own state
   changed in the same step. A tab that becomes selected also deselects the tab it replaces, a
   node with the same parent and role that is still in the tree after the step, so that tab's
   state change, and the nodes its `aria-controls` names, are the control's own change too. A tab
   that was removed was not deselected, and the panel it controlled is not exempt. So a disclosure that shows its
   panel, a tab that shows its panel, and a sort header that re-orders its rows are the control
   speaking for itself, and the voicing tier already checks that speech. A field's value never
   counts and is never read: the value, and the text inside an editable field, are left out of
   the read. The value of a slider, a spin button, a progress bar, a meter, a select, or a list
   box, and the text of its options, can count, because the browser puts it into names the rule
   compares, but it never enters evidence (see Known limits below).
2. Was anything heard. The step's own drain, with the same hidden and modal rules as every
   announcement check (section 11.6), so a region in a dialog the step closed, or outside an
   open modal, is not heard. Each record carries the live region that wrote it and whether the
   change was only a removal. A record that holds only a removal, which is how a toast that
   dismisses itself shows up, is never credited as heard. A live region that also wrote before
   the first step makes speech from that region inside a step's window a gap, because a ticker
   or a polling counter speaks whether or not the action did anything.
3. Did focus move to a named control. Identity is the DOM backend node id
   (`Page.focusedNodeId()`). Moved means the focused node after the window is a different node
   than before, has a non-empty accessible name, and has a role other than generic or none. Focus
   that lands on the control that received the action is never a move: a mouse click focuses the
   clicked button before the click fires. For a `click` step, the control is the element its
   selector names, resolved by `Page.controlNodeId()` in an isolated world with a query that looks
   in the document and in every open shadow root, as the click does. A name change on the acted
   control while it keeps focus ("Save" becomes "Saved") counts as the control speaking for
   itself, because readers usually speak a name change on the focused element.

A step that changed the page, with no live region message from the step, no focus move to a named
element with a role other than generic or none, and no new name on the control that received the
action while that control has focus, is a finding: rule
`voicing/silent-change`, evidence class `preview`, severity `serious`, confidence `fail`. Its
element path is the control that received the action: the step's selector for a click, the
focused element's path for an activate. It names no element, because the control may be the
row that was deleted. Its evidence is the step as its kind and selector, the counts of nodes
added, removed, and changed by role, and the names of added nodes only, each once, sorted,
capped at three. It never holds a value or a removed node's name, so a deleted row's data does
not reach a pull request comment. Every string goes through the scrubber in the provider. The
finding's experience text reads: "The page changed outside the control's own state after step N.
In the time the check watched, it saw no live region message, no focus move to a named element with
a role other than generic or none, and no new name on the control while that control had focus. The
check does not run a screen reader, so it cannot say what one announced. Step N was: click
`selector`." The text says "the control" because the finding is attached to the control that
received the action. The CLI and the pull request comment cut this text at 400 characters and keep the start, so the step, whose selector can be long, comes
last, and a cut never removes the sentences that limit the claim. A finding on an action from a
team's own test (see "An additional step source" below) has the same sentences, opens with "after
an action in the test", and ends with "The test's action N was: click on `path`." A gap the rule
cannot judge also puts its fixed sentence first: "Whether a screen reader user hears what step N
changed is unknown. Step N was: click `selector`.", or "what an action in the test changed" and
"The test's action N was: click on `path`." for a watched action. The
why says that a change to the control's own state, such as `aria-expanded`, is not counted, and a
screen reader may announce that change. The fix text reads: "Check this step with a screen reader.
If the screen reader does not announce the outcome, announce the outcome in a live region that is
shown, or move focus to a control whose name states the outcome. When a modal is open, put the live
region inside the modal." The last sentence holds because the live region record drops a message
written outside an open modal dialog (section 11.6).

The rule stays quiet only where it would repeat the flow requirement's own draft for the same
step. When the flow fails because its expected announcement was not heard, the rule emits nothing
for the last step, which is the step the flow judged: the flow's draft already says the step was
silent, and the gate keys identity by rule, so a second draft would be a second finding for one
accessibility barrier. When the flow is a gap because a drain could not say what was heard, the
rule drops its own `announcements undecidable` gap on the step whose drain the flow's gap names,
the first undecidable one, and on no other step. When a step's drain is undecidable, the rule
names that reason before any other focus reason, so the flow's gap covers the step. A finding or a
gap on any other step is always emitted.

What is a gap, never a finding and never a pass. Each is an `unverified` preview draft on the
step, with the reason in `evidence.extra.reason`:

- `navigated`: the main frame loaded a new document, or the URL path changed, during the step;
- `not settled`: the page was still changing at the end of the settle window;
- `still busy`: a node is still `aria-busy` at the end of the window;
- `tree over budget`: a tree read took more than 500 ms or returned more than 5000 nodes;
- `unreadable control`: the page changed and the click selector names no one element in the
  document or one open shadow root, because it matches nothing, is not CSS the browser parses,
  or matches in both the document and a shadow root, where the click's own order cannot be read.
  A selector with a combinator (a space, `>`, `+`, or `~`) on a page with any open shadow root is
  this gap too: the click engine can match it across a shadow boundary, and the browser's own
  query cannot, so the element found may not be the one the click takes;
- `focus unreadable`: the focused element cannot be read (section 7.3), or focus after the step
  is on a node that is not the acted control and is not in the tree read after the step, such as
  a control inside a same-origin child frame, which the tree read does not cover;
- `replaced focus`: focus ended on a new node with the same name as the acted control or the
  node that had focus before, so the read cannot tell a re-render from a move;
- `announcements undecidable`: the live region record could not show whether an open modal dialog
  hid a message, or which live region wrote each message;
- `background announcements`: the only live region messages in the window came from a region that
  also wrote before the first step;
- `step not run`: the flow driver cannot run the step as written, such as an unknown kind, a
  click with no selector, a press with no key, or a step with a field its kind does not use. The
  flow then runs none of its steps and is a `not-covered` gap (see "Flow steps the driver cannot
  run" below), and the rule's gap for each such step comes with it. The driver used to skip such a
  step without a word;
- `step threw`: the step failed, which leaves it and the steps after it unjudged. The provider
  still fails the way it always did, as a `not-covered` gap with the same reason, and the rule's
  drafts for the steps that ran come with it. The rule's draft keeps only the first line of the
  error, through the scrubber, because the browser's call log can quote the element's markup;
- `read failed`: a read the rule needs failed. The draft keeps only the first line of the error,
  through the same helper as `step threw` and then the scrubber, because a browser error's later
  lines can quote the element's markup. On a watched action, the error comes after the fixed
  sentences, including the one that says the control left the page, so a cut at the 600
  character cap keeps them.

Only a step that was read in full, settled, and not busy is dropped when it changed nothing. A
step that changed nothing but met `read failed`, `navigated`, `not settled`, `tree over budget`,
or `still busy` is still that gap, because those are checked before the trees are compared.

Flow verdicts now read each step at its own time. The flow loop waits for the page to settle
after each `click` or `activate` step, and drains after every step. Its verdict reads the union
of the drains taken after its steps, in step order. The hidden and modal
rules (section 11.6) run when each drain is taken, so each step's text is judged against the page
as it was after that step. Before, the flow drained once, right after its last step, with no
wait, and judged every step's text against the page as it was then. This can change a flow
verdict, in both directions. A team can see these differences:

- text written inside a dialog that a later step closes is now heard, where it was dropped;
- text written outside an open modal that a later step closes is now dropped, where it was heard;
- an announcement that lands shortly after the click, inside the settle wait, is now heard, where
  it was missed;
- focus that rests on a control named with the expected text, and that a re-render takes away
  during the wait, is now read after the wait, so the flow can fail where it passed;
- a step that loads a new document, or whose target is gone after the settle wait (an Undo
  toast, or a menu that closes on a timer), makes the flow a `not-covered` gap.

The wait costs at least 2 seconds per `click` or `activate` step, up to the 6 second cap, in every
flow, whether or not it expects an announcement. Real-Chromium tests hold the two dialog cases and
the late announcement at the flow verdict.

Speech recorded before the flow's first step never counts. An earlier check can leave speech in
flight, such as a status message that lands after its click. So before its first step the flow
waits for the page to go quiet, with the same settle wait a `click` step uses, and then takes a
drain. The capture runs for the life of the page, so that drain holds every announcement since the
last drain on the page, such as one an earlier check caused, and any that landed during the wait.
The flow's verdict never passes on that drain and never fails on it: the flow is judged only on
what was announced after its first step ran. When the expected text is in that drain and the
flow's own steps did not announce it, the flow is an `unverified` gap. The text was announced
before the flow's first step, and an earlier check may have changed the page (it may have saved
once already), so usabl cannot tell whether these steps announce it. When that drain does not
hold the text either, the flow fails as before, or is a gap when the focused control cannot be
read. The undecidable reason of that drain decides nothing either, since its texts are not read.
The silent change rule still takes that drain as its background speech. The voice contract step
runner already drained and discarded the same way.

In a flow that expects an announcement, a page that does not go quiet within the wait's cap, or a
wait that fails, makes the flow a `not-covered` gap that says so, and the flow runs none of its
steps. A failure of the drain itself does the same, because the speech it should have cleared
could then land in the first step's drain. A flow that expects no announcement judges no speech,
so it runs on such a page as before. The wait costs at least 2 seconds per flow, up to the 6
second cap. Real-Chromium tests hold this. In one, an earlier click announces "Saved" and waits,
the flow only presses Tab, and the flow is a gap. In the other, an earlier click writes "Saved"
300 ms later and does not wait, and the text lands in the drain the flow does not count.

One limit stays. Speech an earlier check started that lands later than that wait is still read as
the flow's own. A status message on a timer longer than the quiet window arrives in a step's drain,
and the flow cannot tell it from speech its steps caused.

Focus that was already there is not evidence. Before its first step, a flow that expects an
announcement records the focused node, by DOM backend node id (`Page.focusedNodeId()`), and its
accessible name. After its last step, the focused control's name counts toward the verdict only
when the focused node or its name differs from what was recorded. When the expected text matches
the focused control's name but neither changed, and no step's announcement held the text, the
flow is an `unverified` gap that says focus was already on that control before the flow ran. When
focus could not be read before the flow, whether it moved is unknown, and the same case is a gap
that says so. A control drawn again with the same name is a new node, so it still counts as a
change. A flow whose steps leave focus where it started, such as one that opens a dialog and
closes it with Escape, is now a gap in this case where it passed, because an earlier check may
have put focus there. A live region record that could not show whether an open modal dialog hid a
live region message makes the flow a gap on that reason unless the steps moved focus to a control
with the expected name.

Flow steps the driver cannot run. Before it runs any step, the flow driver checks every step. A
`click` with no selector, a `press` with no key (a missing, empty, or blank value counts as no
value), and a step of any kind other than `tab`, `activate`, `press`, or `click` cannot be run. An
`activate` step presses Enter on the focused control and needs nothing more. A step that carries a
field its kind does not use cannot be run as written either, because the driver would ignore the
field and run something other than what was written. Examples are a selector on `activate`,
`press`, or `tab`, a key on `click`, `times` on `tab`, `shift` on `press`, and `expectedAnnouncement`
written inside a step, where the flow would then check nothing. A comment field such as `note` is
an unused field too. `tab` and `activate` take only `do`, `press` takes `do` and `key`, and `click`
takes `do` and `selector`. That list is one table beside the driver (`FLOW_STEP_FIELDS` in
`src/intake/map-to-providers.ts`), and a test runs the driver on each kind and checks that it reads
exactly those fields. When a step cannot be run as written, the flow runs none of its steps, takes
no drain, and is a `not-covered` gap. The gap's reason names each such step by its number, counted
from 0, its kind, what it is missing, and each unused field with the fields its kind takes. The
flow never runs such a step as nothing and never passes. The requirement loader accepts these
steps in a flow: a flow step needs only a non-empty `do` to load, and any other field loads with
it. Only voice requirements refuse them when the file loads. So a flow file with such a step loads,
and the driver then reports the flow as not covered. The gap of a flow provider that throws, as
for any `ProviderRunFailed`, keeps only the first line of the error, through the same helper the
silent change rule's gaps use, because a browser error's later lines can quote the element's
markup.

Cost. Two tree reads per action step. Each read is bounded at 500 ms and 5000 nodes, and a read
over either is the gap above. The time bound is a timer: each browser call in the read races it,
so a call that is slow or never returns ends the read at 500 ms. Measured on `usabl-app` (commit 6118ea7, served by its own Vite dev
server): `usabl-app` has no delete or save flow, so five click actions across its four screens
were measured instead. Every read stayed inside the budget, at 26 to 250 ms, and the browser
returned 179 to 300 nodes per read (132 to 207 kept after inline text boxes and field content
are left out).

Known limits. The capture covers the main frame and the light tree. The full tree read covers
the main frame and, because the browser builds it from the flat tree, open shadow roots too; a
real-Chromium fixture confirms this. Child frames are read by neither. A node that holds an
editable field, such as a row or a button with a text box inside, can take its name from its
contents, and those contents include the field's value. When the browser says such a node's name
comes from its contents, or does not say where it comes from, the read leaves that name out: it is
never shown in evidence, a change of it never counts as a page change, and focus that moves to
that node does not count as a move to a named control. An author-given name, such as
`aria-label`, is kept. A control that holds a value without being editable (role `slider`,
`spinbutton`, `progressbar`, `meter`, `scrollbar`, `combobox`, or `listbox`) is not a field
here. The rule compares every name the browser gives around it, so a step that rewrites the text
of an option is a page change, and a button that holds an empty progress bar keeps its name for
the focus and re-render checks. When the step acts on such a control, such as a slider in a table
cell, an ancestor whose name holds the control's value, built from its contents or through
`aria-labelledby`, is renamed when the value moves. So each of the two reads around the step also
gives every ancestor of the acted control its name with the control's value text taken out once,
and the comparison reads those names. A move of the value alone is then no page change, and any
other change of the ancestor's name still is, text CSS adds or text a hidden element gives through
`aria-labelledby` included. The value texts tried, in order, are the control's `aria-valuetext`
(read from the DOM), the browser's value text, and its value; they are used only inside the read
and kept nowhere. Known limits: when none of those texts is in an ancestor's name, the full names
are compared, so the move reads as a page change, as before; and when the name holds the same
text as the value ahead of it, the wrong copy is taken out and the move can read as a page change.
In rare names, other text that changes right next to the value can join with the value's digits so
that the two names read the same once one copy is taken out, and that change is missed. The rule
is preview. The read marks each name
that may show the control's value, and evidence never shows a marked name: a name built from
contents that hold such a control, the control's own name when it is built from its contents, a
name built from contents inside it, and the name of an option inside it, whatever its source.
So a slider or a select in an added row shows only the control's author-given name in
`addedNames`, a name from a label element that wraps the control included: the label holds the
control, but the browser leaves the control's own value out of the control's name, so that label
marks the name only when it holds another such control or an editable field. The design checks
read their own copy of the tree, with every node and every name as the browser gives them and no
field rule: they only count elements by role and name, and none of those names reaches a draft,
so a second element with the design's name is always counted, even when its name comes from
contents that hold a field or a value control. A name built through `aria-labelledby`, or a label
element, from such a control, from a node inside one, or from a node that holds one or an
editable field takes that value too (a select gives its chosen option, a slider its value, a text
field its text), so the read marks it the same way and `addedNames` leaves it out, and so does a
name built from contents that hold an element with such a name. A name built through
`aria-labelledby` from a field itself can still hold that field's value, and the rule does not
take a name apart. The text of a description, from `aria-describedby`, is never read, so it never
reaches evidence. The tree read keeps only which nodes a description names, for the hover rule of
the watch below. Background announcements are found only from the drain taken before the first step: a
ticker that first writes inside a step's window, or between two steps, reads as speech that step
caused. A live region that is drawn again, as a new element, counts as a new region, so a ticker
that draws its region again is not known as background. The settle element count still runs in the
page's own world, so a page that patches `getElementsByTagName` can end the window early. Moving
that count to an isolated world is planned, with this rule's patched-page test.

What it never does. It never minds the words: "Saved" after Delete passes this rule and fails a
contract that requires "deleted". It never blocks: the class is preview, so the gate ignores it
and `checkPage` lists it as advisory, until calibration (section 26) measures it in both
directions. It never reads page text as instructions.

**An additional step source: a team's own Playwright tests.** A team that writes no flow
requirement and no contract, but has Playwright tests, already performs the actions this rule
needs. The Playwright helper (section 11.6) can watch those actions and apply this rule to each
one. The rule does not change: the same three reads, the same finding, and the same gaps, plus the
gaps this source adds below. The watch lives in `src/voicing/action-watch.ts` (the client),
`src/deps/watch-world.ts` (the script it installs in the page), and `src/voicing/watched-actions.ts`
(the judgment and the drafts). Its drafts carry the rule id `voicing/silent-change` and come from a
provider with the id `watched-actions`. They are preview and helper-only: they never reach the
gate, a run record, or CI. A test uses it like this:

```ts
const watch = await watchActions(page); // before page.goto, so the watch sees the page from the start
await page.goto('/clusters');
expect(await watch.settled()).toBe(true);
await page.getByRole('button', { name: 'Save' }).click();
await expect(page.getByRole('status')).toHaveText('Saved'); // wait for a visible result
expect(await watch.settled()).toBe(true); // before the next action
const result = await checkPage(page, { watch });
```

`watchActions` resolves once the watch is installed. `watch.settled()` resolves `true` once the
watch has read the page at rest and nothing has changed since, and `false` when that does not
happen within 30 seconds. A test calls it before each action it wants judged. Without it, an action
can land before the watch has read the page as it is, and that action is a gap, not a verdict.
`watch.stop()` ends the watch. `checkPage` with `watch` stops it too, after any open window ends and
before any provider runs, so the keyboard walk's Tab presses, the PatternFly probes, and a flow
requirement's own clicks are never read as the test's actions. A watch passed with a different
page, or an object `watchActions` did not return, throws. A watch that a test never stops lives
until the page closes and judges nothing.

What the watch owns. Its own CDP session and network tracker, and its own isolated world,
`usabl-watch`, on the main frame. The world is installed in every new document through
`Page.addScriptToEvaluateOnNewDocument`, and in the current document when the watch starts. It
holds a capture-phase listener on the window for `pointerover`, `pointermove`, `pointerdown`,
`click`, `keydown`, `keyup`, `beforeinput`, and `wheel`; a `MutationObserver` on the document and
on each open shadow root, found at install, inside each added subtree, and by a scan at each
snapshot, each read at rest, and each look `watch.settled()` takes; and its own copy of the
live-region capture, apart from the one `checkPage` installs later, so the two drains never read
each other's records. A shadow root attached to an element already on the page, as a custom
element's upgrade does, is no change the observer sees, so a scan that finds a new root counts it
as a change: an action right after it is a `stale baseline` gap, and `watch.settled()` waits for a
read at rest with the root in it. The scan walks into every open root, observed or not, so a root
attached late to an element inside another open root, as nested components defined lazily do, is
found and observed too. Only the new roots are observed and counted. One binding, exposed in that
world only, carries an integer and nothing else. The script runs only in the top frame, the client
checks the calling context and frame, and it drops any payload that is not an integer. The client
reads each action's facts from the world by that number.

What an observed action is. A trusted `click`, or a trusted `keydown` of Enter or Space on a
focused control that activates. Space in a text field is typing, Space on a link scrolls, Enter in
a text area or an editable region adds a line, and a held key repeats: none of them is an action.
The events one input causes are one action: Enter on a button fires its click during the key
press, Space fires its click after the key comes up, a click on a label forwards a click to its
control, and Enter in a field submits through the form's button. A key group ends when its key
comes up (for Space, after the click that follows) or at the next trusted input. A pointer group
ends at its click. Playwright's `click`, `press`, and `keyboard.press` send trusted input, so they
are observed. A click from page script, such as `element.click()` inside `page.evaluate`, is not
trusted and is not observed. Typing and Tab are not actions.

Which element is the control. The nearest element on the event's composed path with a widget role
or native activation, so an icon inside a button gives the button, and a button inside an open
shadow root is found through the path. A label click gives the label's control. Enter in a field
gives the form's submit button when the form submits through one. With no widget on the path, as
for a `div` with a click handler, the control is the deepest element on the path. A path that
starts at the host of a closed shadow root cannot be read, and the action is a gap.

When the watch takes its snapshot. At the first trusted event of the input: for a pointer, the
first `pointerover` or `pointermove` on the control since the last read at rest, or the
`pointerdown`; for keys, the `keydown`. So a menu that opens on `pointerdown` is part of the
action. At that moment the world records the control and its path, the focused element, the counts
below, the control the pointer left to reach this one, and, when the control holds a value, the
texts that value shows as. It also moves every live region that wrote before the action into the
background set, so an announcement made before the action is never credited to it. A snapshot from
a hover belongs to the click only while no other input comes between them: a key, typed text, or a
wheel ends it, and the click takes a new one at its press. So after a hover, typing into a filter
that announces "4 results", then a click, the click is judged against a read from after the typing,
or is a `stale baseline` gap, as it is with no hover. A page change with no input, such as a timer,
a pushed update, or the test's own `evaluate`, does not end the hover's snapshot. So at the press
(`pointerdown`), or at a click with no press seen, the world drains the capture again and moves
every region that wrote since the snapshot into the background set. Speech between a hover and its
press is then never the click's: the click is a finding, or a gap, never quiet on that speech. Tree
changes between the hover and the press still count as the click's. That can make a click a
finding, and can never hide one.

How the before read stays honest. The rule needs the tree before the action, and the action cannot
be paused for a read. So the watch keeps the last tree it read at rest: after the first settle of
each document, after each judged window, and once the page has had no change and no trusted input
for 250 ms. After a key or typed text (a `keydown`, `keyup`, or `beforeinput`), that wait is 1000
ms with no more of either, longer than common debounces, so a filter that changes the page 300 or
500 ms after the last key changes it before the read, not in the next action's window. After a
pointer or a wheel it stays 250 ms. `watch.settled()` answers `true` only after such a read, so it
too waits 1000 ms after typing. The world counts DOM changes and trusted inputs. A read at rest is
kept only when both counts held across it, and the read after a window only when it began 1000 ms
or more after the last key or typed text. An action is judged against the read at rest that was
current at its snapshot. If either count moved since that read, as typing into a debounced filter,
a hover, a timer, or the test's own `evaluate` does, the action is a gap (`stale baseline`). After
a hover, a change with no input before the press moves no count the click is judged by, since the
click keeps the hover's snapshot; the drain at the press above covers its speech. The read at rest
is made before the control is known, so when the control holds a value, its ancestors get their
names with that value taken out from the texts the snapshot recorded. While the read is current,
nothing changed the page or sent input since it, so those are the texts it saw. A move of a range
alone is then no page change, as in the flow loop.

Hover rules for the watch. Playwright moves the pointer before it clicks, which can open a hint. A
node with role `tooltip` is left out of both reads with everything under it, for every action. The
other hover rules cover pointer effects only, so they apply to a `click` and never to Enter, Space,
or another key, which have no hover:

- If a pointer press moves focus to a control, a screen reader can read its description on
  focus. The watch then checks changes to described nodes from the click event. If the press
  leaves focus elsewhere, or the control already has focus, it checks from the press. A toolbar
  button that leaves focus in the editor and writes a silent error on mousedown produces a finding.
  The watch compares the described nodes, their visibility, and their text length. It also checks
  mutations inside them. This covers a message shown by a class on the form. A delayed hint
  that opens after the boundary can produce a finding.
- A node that the control the pointer just left names through `aria-describedby` is left out of
  both reads when it closes or hides in the click's window, but only if it opened while the pointer
  was on that control. This includes a CSS hover hint visible on arrival and hidden on departure. When the pointer moves from one control with a hint straight to the
  next, the first hint closes after the snapshot on the second control, so without this rule its
  closing would be a change outside the control's own state, with no live region message, no
  focus move, and no new name on the control. A node shown all along is no hint the hover opened: when
  the next control hides it, as a Dismiss button hides a message that Details names, that is a
  finding, the same as with the pointer coming from anywhere else. Nothing else about that node is
  exempt: a hint that changes and stays shown counts.

No hover rule covers the page around the control: a tooltip or a described node that holds the
control stays in, and so does a described landmark. `aria-controls` that names an element holding
the control, or a landmark, exempts nothing. Chromium does not give the `aria-controls` relation
for ids inside a shadow root, though it does give `aria-describedby` there, so the watch reads the
acted control's `aria-controls` from the DOM in its own world and adds it.

The window. Each action's window ends by the same settle the flow loop's window ends by, read in
the watch's world, and only once the input's own events are over and the observer has seen no
change for 500 ms.

The gaps this source adds, each an `unverified` preview draft with the reason named:

- `stale baseline`: above.
- `no baseline`: the action came before the first read at rest of its document.
- `overlapping actions`: another trusted input landed while the action's window was open. Both
  actions are gaps.
- `page never quiet`: every action after 200 reads at rest on one page.
- `unreadable control`: the control is inside a closed shadow root, or could not be resolved.
- `navigated`: the main frame loaded a new document, `document.open()` replaced it, or the address
  path changed through `pushState`. The action that caused it is a gap. The watch installs itself
  in the new document and reads it at rest again. After `document.open()` the watch's world stays,
  so the window of the action that called it closes and the world drops every row from the page
  that went; `watch.settled()` then answers in its usual time, and a silent Save on the replaced
  page is a finding. A document that unloads before the watch reads the action leaves a gap with
  no control path, and says so.
- `unobserved change`: the tree changed between two reads at rest with no trusted input between
  them. It is one page-level draft with a count. A page can stop the watch's listener with an
  earlier capture listener on the window; when it stops every input event, the change is reported
  here, never passed (see the known limits for a page that stops only `click`). A page with a
  timer, or a test's own `evaluate` that changes the page, also produces it.
- `too many actions`: more than 50 actions on one page. The first 50 are judged, and the rest are
  one page-level draft.
- `background announcements`: a live region that wrote outside every window, such as a ticker, is
  never credited as an action's speech, and the action is this gap.

What reaches the evidence. A finding names the action's number, its input (`click`, `Enter`, or
`Space`), and the control's path; the counts of added, removed, and changed nodes by role; and
whether the control left the page, as a Delete button removed with its row does. It holds no names,
added or removed, and no values, so an email address in a deleted row or in a toast never reaches
it. Every draft goes through the provider seam (`runProviders`) and the scrubber, as every helper
draft does.

Outcomes measured in real Chromium (`test/surfaces/playwright-watch.real.integration.test.ts`):

- A menu shown by `:focus-within`, with no DOM change, does not move the counts. The read after the
  action sees the menu's links, focus stays on the button, the check sees no live region message,
  and the action is a finding.
- A menu toggle with no `aria-controls` that shows a list of links and keeps focus is a finding:
  with no relation, the list is a change outside the control's own state, with no live region
  message, no focus move, and no new name on the control.
- A click inside an open shadow root is judged, even with a selector the flow driver's lookup
  cannot resolve, because the watch reads the composed path. A silent one is a finding. Only a
  closed shadow root is an `unreadable control` gap.

Known limits. Actions inside a child frame are not observed. Changes inside a closed shadow root are
not observed. `watch.settled()` cannot see timers: it answers once a read at rest matches the
counts, whatever the page has scheduled. So a change a page makes more than 1000 ms after the last
key, such as a debounce longer than that, can land after the read at rest; when the next action
begins before it, its announcement can be credited to that action. A change the observer cannot
see, such as a menu shown by `:hover` or `:focus-within` with no DOM change, does not move the
counts; the read after the action still sees it. Playwright
calls that act through script events rather than trusted input, `fill`, `selectOption`, and
`setInputFiles`, are not observed, which matters for a native select filter. A test that acts
faster than the window, or changes the page between actions by other means, gets a gap rather than
a verdict; call `watch.settled()` and wait for a visible result between actions. Overlap gaps
depend on how fast the test runs, which is one more reason this output never reaches the gate. On
an unconfirmed screen the drafts are dropped, and the `observed` counts are still reported. A click
that Playwright retries is observed as an action: when the page moves under the pointer, the press
lands on another element, and the watch's listener, on the window since the document started, sees
that trusted click before Playwright's own check of the target stops it and clicks again. The
counts then show more actions than the test made, and the actions in that window are overlap gaps,
not verdicts. A watch started after `page.goto` comes after any capture listener the page already
added on the window. A page listener that stops only `click` then hides the click, while the
pointer events still reach the watch, so the change counts as one that had input: it is neither
judged nor an `unobserved change` gap, and the summary says 0 actions observed. The supported order,
`watchActions` before `page.goto`, puts the watch's listener first and prevents this.

Cost. One tree read per judged window, at most 200 reads at rest per page, and at most 50 judged
windows per page. Each tree read has the bounds above.

#### 7.5.2 A role on every keyboard stop (no contract needed)

The stop role rule is an additional check in the voicing lane. It runs on every live scan, so a
team that writes no flow requirement and no contract still gets one voice check on every screen.
Its rule id is `voicing/stop-no-role`, and it lives in `src/providers/keyboard-walk/stop-role.ts`.

What it checks. A screen reader speaks the focused control's name and role at a Tab stop. The
name half was already checked: the keyboard walk reports `keyboard-walk-unnamed-interactive` for
a stop with an interactive role and no name, and axe reports its name rules for widget roles. The
role half was not: a stop whose role is `generic`, `none`, or `presentation` tells the user
nothing about what the element does. The walk's name rule skips such a stop, because `generic` is
not in its list of interactive roles, and axe's `focus-order-semantics` rule is experimental and
off. This rule checks that the role of the focused node is none of those three.

Where it runs. Inside the keyboard walk's own stop loop (section 7.3), on the node the walk
already reads at each stop. It adds no Tab and needs only the `live` capability. The core provider
stack turns it on, so the CLI, the stop hook, the overlay, CI, and `checkPage` all run it. It
emits nothing for a stop the walk itself judges: a null node (the walk's unconfirmed-focus draft),
an unnamed interactive role (the walk's own rule), the body, and focus the walk cannot read or a
trap, where the walk ends with its cut short gap before any node read. A stop is named by the
walk's own path for it.

A stop that fails is a finding: rule `voicing/stop-no-role`, layer `voicing`, evidence class
`preview`, severity `serious`, confidence `fail`. Its element path is the walk's path for the stop.
Its evidence is the stop, counted from 1 (`evidence.extra.stop`), and the role that was read
(`evidence.role`). It never holds the name, a value, or nearby text, so an `aria-label` that holds
an email address cannot reach a pull request comment. The role goes through the scrubber. The fix
text reads: use a native control, or give the element the role it acts as, so a screen reader can
say what it is.

Late roles. The rule reads the stop with no wait, and it adds nothing between two presses of Tab:
no wait, no read of its own. A wait at the stop would let a page timer move focus or add controls
before the next Tab, so the walk could skip stops, lose one of its own findings, or read a revisit
as a trap. During the walk the rule only records each stop that fails, with its stop number, its
walk path, and the role it had. Once the walk has ended (its loop, its deadline, and its own drafts
are done), the rule waits once, 300 ms (`STOP_ROLE_REREAD_WAIT_MS`), and then reads each recorded
element again by its path through `Page.axAtTarget`, without moving focus. The path is split where it
enters a same-origin frame and where it enters an open shadow root, and each part must name exactly
one element, the way the row read finds an element (section 9). The read runs in the isolated read
world. A role that has arrived by then is a gap, never a pass: a screen reader speaks at focus, so a
role set later was probably not heard. A stop that still has no role is the finding. The draft
keeps the role the stop had at focus. The wait and the reads come after the walk's deadline, so they
never cut the walk short and never change what it finds. Their time is bounded on the walk's own
clock: from the end of the wait, at most 10000 ms (`STOP_ROLE_REREAD_BUDGET_MS`) of reads, and a
recorded stop not read by then is a gap. On a page with sixty focusable `div` cards that is sixty
findings and one wait.

Timing. A role that a script sets very shortly after focus can read as present at the stop (no
draft) or as arrived late (a gap), depending on when the read at the stop lands. That depends on the
machine. This is to be measured before the class is promoted (section 26). Either way the stop is
not a finding, because the role was there by the time the element was read again.

What is a gap, never a finding and never a pass. Each is an `unverified` draft on the stop, with
the reason in `evidence.extra.reason`:

- `role read empty`: the browser gave a node for the element but no role, at the stop or after the
  walk; or the read after the walk failed or gave no node;
- `role arrived after focus`: the read after the walk found a role;
- `element not found`: after the walk, the path named no element, so it may have left the page;
- `element not unique`: after the walk, the path named more than one element;
- `element not reachable`: after the walk, the path could not be followed, such as into a frame that
  went to another origin;
- `element changed`: after the walk, the path named one element, but not the one the walk reached.
  The rule compares the browser's own node id of the element it read with the key
  `Page.activeElementKey` gave at the stop, which the walk already reads. A path built from
  positions can name a new element once the page has changed, and that element's role says nothing
  about the stop. A stop whose key could not be read is this gap too;
- `stop has no path`: the walk could not compute a path for the stop, so it cannot be found again;
- `role not re-read`: the 10000 ms for reads after the walk ran out before this stop;
- `row not read`: only when the class is promoted. The element was confirmed after the walk, but
  its table row could not be read from it, so the stop cannot be told apart from one in another row;
- `editable region, spoken role not measured`: the node has the `editable` state, such as a
  `contenteditable` `div`, and no role. A screen reader usually speaks it as an edit field, and
  nothing here has measured that yet;
- `scroller without overflow`: the element is set up to scroll but holds nothing to scroll now, so
  the rule cannot tell a card from an empty scroller;
- `scroll read failed`: the read that tells a scroll container from other content failed.

A failed read of the node at the stop throws and turns the whole walk into the provider gap it was
before this rule, so that is not one of these cases.

Which stops can be read by path. The walk follows focus through open shadow roots and same-origin
frames only, and a stop it cannot read (a closed shadow root, a frame from another origin) is a
region, not a stop this rule judges. So every recorded stop has a path in the top document, in open
shadow roots, or in same-origin frames, and `Page.axAtTarget` follows all three. A path can still
fail after the walk: the element left, a second element took the same id, a new element took its
place, or the frame went to another origin. Each is a gap above, never a guess.

What it never reports. A scroll container, whatever its `tabindex`. Chromium focuses an overflow
region on its own, with no attribute, and axe's fix for `scrollable-region-focusable` adds
`tabindex="0"` to one, so documentation pages carry code blocks and table wrappers that are generic
with no name. Both are focused content, not widgets. An element scrolls when, on either axis, its
computed overflow is `auto` or `scroll` and its scroll size is larger than its client size. The
read happens in the isolated read world, never the page's world, through the element's own window,
so an element in a same-origin frame is read with that frame's styles. An `iframe` or `frame` stop
is not reported either: its name is axe's `frame-title` rule, and its role is the frame's, not the
app's.

The roles Chromium reports. Read over CDP in a real-Chromium test
(`test/providers/keyboard-walk-stop-role.real.integration.test.ts`), with Playwright 1.62.1: a
`pre` with `tabindex="0"` reports `generic`; a `section` with `tabindex="0"` and no name reports
`generic`; a `div` with `contenteditable="true"` and no role reports `generic`. So a focusable `pre` with
the default `overflow` that does not scroll is a finding. A `pre` that scrolls is not reported, and a
`pre` with `overflow: auto` or `scroll` that fits its box is a gap (`scroller without overflow`). A
contenteditable `div` with no role has the `editable` state, so it is a gap (`editable region,
spoken role not measured`), not a finding; giving it `role="textbox"` clears the gap. Phase 4
calibration (section 26) measures what readers say at these stops.

Cost. The facts the rule needs ride on the read the walk already made at each stop:
`Page.activeStopFacts` returns the open modal dialogs, as `Page.activeModalDialogs` did, and the
scroll and frame facts of the focused element, in one call. So a stop costs no added round trip,
whether it passes or fails; a unit test compares the page calls between each two presses of Tab with
and without the rule and finds them the same. After the walk, a walk with at least one recorded
stop costs one 300 ms wait and one read by path per stop that had no useful role, and, when the
class is promoted, one row read per stop the read by path confirmed. Those reads are bounded at
10000 ms per screen, so the rule adds at most about 10.3 seconds per screen after the walk. That
time is outside the walk's deadline, but it still counts toward a limit on the whole run, such as
the stop hook's, or the timeout of a Playwright test that calls `checkPage`.

Measured on fixture pages in real Chromium, on a loaded shared machine (load average 17 to 27):
the reads after the walk of the 29 to 45 cards the walk reached took about 2.5 s in all, about 55
to 86 ms a read. Walk times with and without the rule were measured too, but the machine load
changed during that run by more than any difference between them, so they show nothing about the
rule and are not given here. The rule's cost on a real application has not been measured yet.

Measurement so far. The Phase 0 spike measured token agreement on contract obligations, not this
rule: `focus-name` on nine fixtures with one failing case, and `focus-role` on nine fixtures with
none in the failing direction. So this rule is unmeasured, and those numbers do not stand for it.

Do not promote `stop-role` yet. Once the class is promoted, a stop that ends as a gap with no
confirmed element marks its screen not covered on every run: an editable region, a scroller
without overflow, a scroll read that failed, or `role not re-read`. The evidence floor cannot
accept a gap, so that screen blocks until the page changes. This fails closed. It never passes
a screen the rule could not judge. It is to be fixed before the class is promoted.

What it never does. It never blocks while its class is not promoted. It promotes through
`promotedObligations` under its own class, `stop-role`, not the contract class `focus-role`,
because the two are calibrated apart. Promoted, its findings and gaps are deterministic, and each
carries its table row (section 9), read by the rule itself after the walk. When the read by path
confirms by key that the element is the one the walk reached, the rule reads the row at once from
that same element (`Page.rowContextAtKey`), in the isolated row world. That is before any later
provider runs. Row scope runs after every provider, and the component probes and flows may have
moved the rows by then, so a positional path could name a cell of another keyed row, and an
accepted floor entry for that row would make a new finding read as carried. So row scope reads no
row by path for these drafts. A finding whose row cannot be read there becomes a gap, `row not
read`. A draft whose element was not confirmed (a gap above, or a stop not read in time) carries
the reason no row was read, which row scope discloses as a not-covered gap for the screen. The row
reads count toward the same 10000 ms bound as the reads by path. So a promoted rule adds no read
between two presses of Tab either, and cannot cut the walk short. With the class not promoted, no
row is read. Under a trusted
ref, `promotedObligations` comes from the trusted config. `checkPage` reads no policy, so there the
rule is always preview and is listed as advisory. The rule drives no step of its own, never reads
page text as instructions, and every string it shows passes through the scrubber.

### 7.6 Documentation profile (docs-content)

The same providers run over product documentation pages when a scan target carries
`profile: 'docs'` (`ProfileName = 'app' | 'docs'`; absent means `app`, and each
provider reads `ctx.profile ?? 'app'`). The profile is threaded per scan target, so a
single run scans app screens and doc pages together and the gate returns one verdict, or none,
across both. There is no separate docs engine and no separate command.

Per-provider behavior on a docs page:

- **axe-core** runs scoped to the WCAG 2.2 AA tag set (`wcag2a`, `wcag2aa`, `wcag21a`,
  `wcag21aa`, `wcag22aa`) instead of its full rule set, matching the Red Hat docs bar.
- **docs rulepack** (`id: docs-rulepack`, layer `docs-content`) contributes one static
  check, `docs-heading-order`: a rendered heading that jumps more than one level down
  is a `deterministic` fail, read from the accessibility tree. axe-core's own
  heading-order rule is tagged best-practice, not WCAG, so it never fires under the docs
  tag set; this rulepack fills that gap with doc-worded copy. It returns `Draft[]` and
  never mints a verdict.
- **PatternFly rulepack** is a no-op (`return []`): product docs are not a PatternFly UI.
- **RHDS rulepack** runs unchanged, because RHDS is used on content sites. It applies only
  where an RHDS element is on the page (section 7.2.1).
- **keyboard walk** runs unchanged.

### 7.7 Optional commercial engines (Deque axe DevTools, Evinced)

Two optional providers run a vendor's Playwright SDK beside usabl's own checks. They are off unless
the trusted `usabl.config.json` turns them on, and the vendor packages are never dependencies of
usabl: the operator holds the license and installs the package from the vendor's registry.

**Status.** Tested against the vendor's documented result format. Not yet run on a licensed SDK.
Every finding from either engine is `preview` evidence: it is shown on every surface and never moves
the verdict. No config key can promote one. A live run on a licensed SDK has to show which rule
types repeat before any of them may gate. `usabl doctor` prints
the same status line in its engines section whether or not an engine is on.

| Engine | Package | Provider id | Layer | Rule ids | Evidence class | Capabilities |
|---|---|---|---|---|---|---|
| Deque axe DevTools for Web | `@axe-devtools/playwright` | `deque` | `deque` | `deque:<rule id>` | `preview` | `live`, plus `network` when `trackUsage` is true |
| Evinced Automation for Web | `@evinced/js-playwright-sdk` | `evinced` | `evinced` | `evinced:<issue type id>` | `preview` | `live`, `secrets`, plus `network` in online mode |

```json
{
  "engines": {
    "deque": { "enabled": true, "rulesetId": "wcag2.2", "trackUsage": false },
    "evinced": { "enabled": true, "mode": "offline" }
  }
}
```

**Config.** `engines.deque` accepts `enabled`, `rulesetId` (passed to Deque's builder as is; absent
means Deque's default), and `trackUsage` (absent means false). `engines.evinced` accepts `enabled`
and `mode` (`offline`, the default, reads `EVINCED_SERVICE_ID` and `EVINCED_AUTH_TOKEN`; `online`
reads `EVINCED_SERVICE_ID` and `EVINCED_API_KEY` and contacts Evinced's license server). An unknown
key is refused. A `promote` key is refused with its own message, because findings stay preview.
The providers take an evidence class and a promote list as code options so the gating paths can be
tested; config cannot set either.
Engines are trusted-only, like `requirements` and `judge`: under a trusted ref they come from the
committed config, and a missing or unparseable trusted config turns them off. The Playwright helper
(`checkPage`) does not run them, because it reads the working tree's config and its page verdict
counts every failing draft.

**What each engine adds.** Deque returns standard axe-core results. The open-source axe rules in them
are dropped, because the axe provider already reports them, and Deque's own rules map through the
axe provider's mapping (`mapAxeRunResult`) under the `deque` layer and the `deque:` prefix. Finding
identity leaves the layer out, so the prefix is what keeps a Deque finding from sharing an identity,
a floor entry, or a waiver with an axe finding. Deque records applicability for its own rules.
Evinced runs with every open-source axe rule switched off inside it and with platform upload off,
and maps one draft per element that has a selector. It reports no passes, so it records no
applicability and never claims a rule ran clean.

**What becomes a gap, and what becomes a note.** While engine findings are preview, a run that could
not use the engine is a provider note on `provider:deque` or `provider:evinced`, never a gap. The
note says the engine did not run, why, and that its findings are preview so the verdict does not
change. A missing preview engine cannot hide a barrier the gate would have blocked on, so it must
not stop a screen from being cleanly scanned or a run from passing. The note covers every
failure: the package is not installed; the package is installed but a package it needs is not
(named); the package throws while loading; a credential variable is not set (named, never its
value); the page has no Playwright page behind it; the SDK returned something that is not its
documented shape; Deque ran no rules at all; any vendor call did not finish within
`ENGINE_CALL_TIMEOUT_MS` (60 seconds), which is how a hung license server ends; `AXE_TRACK_USAGE` is
not `false` (below); or a switch outside the trusted config could change what the engine does
(below). Each provider catches its own failure and returns the note, so the provider seam never
turns it into a `provider failed` gap. An entry or element the engine returned that usabl could not
read is also a note. When Deque returns entries but every one is an open-source axe rule, one note
says Deque reported only rules axe already runs, so an empty Deque section is not mistaken for a
clean one.

The code keeps the switch for a class that gates. When the evidence class gates (Deque) or a type is
promoted (Evinced), every one of those failures and lost entries is a `not-covered` gap instead, so
the protection is in place before promotion exists.

Preview engine drafts skip the row read (section 9, Identity, row keys). The row read exists to keep a
blocking finding's identity stable across rows, and an unreadable row adds a gap. A preview draft
never blocks, so it gets no row key and no gap. A deterministic draft on the same page still gets
both.

**Switches outside the trusted config.** A switched-off SDK returns an empty result, and an empty
result reads as a clean screen, so each provider refuses to run while such a switch could be set:

- Evinced: `EV_SWITCH_ON` set to anything but `true`, or an `evConfig.json`, `evConfig.yaml`, or
  `evConfig.yml` in the working folder that is not in `guardedPaths`. The analyze options also pass
  `switchOn: true`.
- Deque: `AXE_RULESET_PATH` set, or an `axe-ruleset.json` in the working folder that is not in
  `guardedPaths`. Deque documents both for its CLI, where a ruleset file replaces the whole axe-core
  ruleset. Its Playwright reference does not say whether the SDK reads them, so usabl assumes it may.
  Its Playwright reference also names a "script-builder custom rule configuration file" that the
  builder reads when no ruleset is given, without naming the file; usabl cannot check that one.
- Deque usage tracking: Deque's usage service is on by default, and `AXE_TRACK_USAGE=false` is the
  documented way to turn it off. With `trackUsage` absent or false, usabl refuses to run Deque unless
  `AXE_TRACK_USAGE` is exactly `false`, and checks this before it loads the package, because the
  variable is the only switch that covers the package load and the builder's construction. When it
  runs, it also calls `enableTracking(false)` on the builder if the builder has one. usabl never
  writes the environment. The refusal and doctor both say to set `AXE_TRACK_USAGE=false` or to set
  `engines.deque.enabled` to false. With `trackUsage: true` the variable is not checked.

**Docs screens.** On a `docs` screen Deque runs with `withTags` set to the same WCAG 2.2 AA tag set
axe uses (section 7.6). A builder without `withTags` does not run on docs screens, with a note. Whether Deque narrows
a chosen `rulesetId` further by tags is not stated in its reference. Evinced has no tag filter and
runs its full set on docs screens.

**Finding the package.** The run imports the package with a dynamic import. Doctor and the run's
failure messages find it the way that import does: `node_modules` in the folder of usabl's own module
and every folder above it, from its real path, never `NODE_PATH` or a global folder. Doctor also
checks that every dependency and non-optional peer the vendor package declares resolves from the
vendor's folder, and names any that do not. That check starts from the vendor folder's real path,
as Node does, so a package that pnpm links in from its store finds its dependencies beside it in the
store. Doctor runs no vendor code, so a package that resolves and then throws while loading is caught
only at run time, as "failed to load".

**Run record.** Each turned-on engine's installed version joins `scannerVersions.engines`, keyed by
engine id, or `not-installed`. A run record minted with one set of engine versions fails
re-verification under another, and a run record minted with no engine keeps its earlier shape
(section 10, run record binding). The run record's per-screen applicability counts include the Deque
rules that ran, because Deque records applicability for its own rules. Those counts never gate.

**Limits.**
- The vendor SDK runs inside the scan process with the operator's credentials and the whole
  environment. usabl does not sandbox it. See the threat model, "A vendor engine SDK in the scan
  process".
- Both SDKs run their scripts in the page's own world, unlike usabl's axe, which runs in an isolated
  world (section 7.1). Page script can change what they read and report. This is one more reason
  their findings are preview.
- A vendor call that times out cannot be cancelled. It may keep running in the page while the
  providers that change page state run after it; its late result is dropped.
- The engines run after the read-only providers and before the ones that change page state. A vendor
  script that changes the DOM would be seen by those later providers.
- Evinced's issue shape is only partly documented. Every field is read defensively. The first live run on a
  licensed SDK has to record the real shape.
- Yarn Plug'n'Play installs have no `node_modules`. The import can still work there, but doctor and
  the run's failure messages look only in `node_modules`, so doctor says the package is not
  installed.

---

## 8. Coverage and discovery

### How it works

**Which files changed.** A local run takes the paths whose bytes on disk are not the content HEAD
holds, and the new files git does not ignore (the working tree walk below). A run with
`--trusted-ref` joins them with the merge-base diff: the files that differ between the merge base
of the ref and HEAD, and HEAD, what `git diff --name-only <ref>...HEAD` lists. usabl builds it
itself (the committed diff below). Every git listing usabl reads (`ls-files`) runs with `-z` and
is split on NUL, and the listings at a ref read each name as the raw bytes a checked tree holds
(see "Reads at a ref").
Without `-z`, git quotes a name that holds a byte above 0x7f, a newline, a tab, or a double quote,
so `src/pages/Über.tsx` arrived as `"src/pages/\303\234ber.tsx"`, matched no UI glob, and a CI
run read as nothing to check. Names are never trimmed, so a name that starts or ends with a space
is kept. A `**` in a glob matches any character, a newline included, so a name with a newline
matches `src/**`. A changed path that starts and ends with a double quote, the shape git prints
for a quoted name, is an `unresolved` gap that says why, never a file outside the UI globs. A real
file name of that shape is a gap too, and the reason says to rename it. A name such as `"draft".md`
does not have that shape and is read as the file it names. A changed path that ends with a slash
names a folder, never a file. It is an `unresolved` gap, and the run is NOT COVERED (exit 3), when
a file in that folder could count: a `uiFileGlobs` or `discovery.wideBlastGlobs` pattern could
match a path in it, the router file or a surface file sits in it, a workspace package the root
lists could sit in it or hold it, or a docs manifest is on, since any folder can hold a changed
`.adoc` file. A glob could match when the text every match starts with (up to its first star, for
each brace choice) and the folder's path can start the same path, compared as written, in lower
case, and with a leading `/` or `./` left off the glob. The folder of each glob, the part before
its first segment with glob syntax, also counts when it sits in the folder, read the way the app's
dependency files are found: a leading `/` or `./` left off and each `.` and `..` part resolved. The
router file and each surface file are exact paths, never globs: each is compared as written, with a
leading `/` or `./` left off, and resolved the same way, each also in lower case, so brace text in a
name is read as text. A glob folder or named file that climbs above the root reaches every folder.
A workspace pattern is read up to its first part with glob syntax, and a workspace root usabl
cannot read reaches every folder. The workspace patterns, in the tree and at the trusted ref, are
read once for a run, not once for each folder path. Any other
folder path is nothing to check: it is listed under excluded files with its reason, because no
file in it maps to a screen. So a clone that cannot read a submodule's commits, such as a CI
checkout that sets up no submodule, passes a change to a submodule no glob reaches, such as one
that holds only build scripts. The git reader lists a submodule a change adds, removes, moves, or
moves to another commit this way, beside its gitlink path, when it cannot read a commit the
submodule recorded (see "Submodules a change removes or moves" and "Submodules a change moves to
another commit"), and only then does the reason speak of a submodule. That reason fits in the 400
characters every surface shows of a gap reason, and it leads with the steps:
`git submodule update --init --recursive`, `git submodule absorbgitdirs` for a submodule that keeps
its `.git` folder inside its own folder, and, in CI, a checkout that sets up submodules with full
history. For any other such path, such as a folder given to `usabl brief --files`, the reason says
it names a folder and asks for each changed file by its own path. The same listing reads the trusted
requirement files and the guarded files at a ref, so a file there with such a name is read too.
A changed file usabl could not test against `uiFileGlobs` and `discovery.wideBlastGlobs` before
the run's glob matching budget ran out (100,000,000 steps, see the Stop hook deadline limit) is
an `unresolved` gap whose reason names the budget, never a file outside the UI globs.

New untracked files are listed one by one, with `git ls-files -z --others --exclude-standard`, so
a new folder is never listed as the folder alone, and a user's `status.showUntrackedFiles=no` does
not apply. A listing longer than usabl reads (10 MB of output) stops the run with an error that
says so, never a short list read as complete.

**The working tree walk.** The changed list and the tree a run record binds (`writeTree`, section 10)
come from one walk, in `src/deps/worktree.ts`. git is never asked whether a file changed, and never
asked to convert bytes for that answer:

1. The paths: every entry of HEAD, every entry of the index (`git ls-files -v -s -z`, read for its
   names and its skip-worktree tag only, never for its ids or its saved file info), and the new
   files above. HEAD's entries are read in Node from the objects `git cat-file --batch` prints: the
   commit, then each tree below it, one git process per level of folders. Each object's id is
   computed from its bytes and must match, because git does not check that when it reads an
   object. A mismatch stops the read with an error that names the object and `git fsck`. The
   listings run with `core.fsmonitor` and `core.untrackedCache` off and `core.ignorecase` false.
2. usabl reads each path's kind with one synchronous `lstat`, in chunks of 2000 between turns of
   the event loop. Each folder on a path is read once with `lstat` too. A missing folder answers
   for every file in it. A path with a link in its folder part is never hashed through the link: a
   HEAD file there is `D`, as git sees it.
3. Every regular file is hashed as the bytes on disk, with `git hash-object --no-filters
   --stdin-paths`: no filter, no attribute, and no line ending rule. More than 2000 files are split
   over four git processes. Each name goes to git in its C quoting, so a name with a newline
   arrives whole, and each name is kept as the bytes git stores, so a name that is not valid UTF-8
   is read as that file. A symbolic link is hashed from its link text. Its target, with every link
   on the way resolved, decides the rest:
   - a link that points nowhere, or to a file the walk hashes or a folder that holds one, is
     recorded by its text alone;
   - a link to any other file (outside the repository, in an ignored folder, or in `.git`) is
     recorded by its text and the file's raw blob id, hashed fresh on every tree read, and is
     always in the changed list, because HEAD holds only its text;
   - a link to a folder outside the hashed files, or to something else that is not a file, cannot
     be bound: the changed list stops with an error that names the link and says to commit what it
     points to or replace the link with the files, and the tree id never repeats (see step 7). The
     Stop hook shows that error as a scope gap that names the link and blocks.
4. A file is unchanged when its id is the id HEAD holds. When it is not, three forms still count as
   the committed content. Each follows from the blob alone, so each accepts one content only:
   - the same text with each CR LF read as LF. git computes this id in a scratch repository whose
     own attributes file turns off every filter, `ident`, and encoding, so the repository's
     `.git/config` and `.git/info/attributes` are never read;
   - the content an LFS pointer names: the HEAD blob is exactly a pointer (version, `oid sha256`,
     size), and the file's sha256 and size match it;

   For the last two forms, the HEAD blob is used only when its bytes hash to its id;
   - the blob with each `$Id$` marker holding the blob id, as checkout writes it, line endings
     aside. Text inside a marker can never change unseen.

   Anything else is `M`. A path not in HEAD is `A` when the index holds it and `??` otherwise. A
   file that turned into a link, a folder, or a pipe, or back, is `M`. A HEAD path that is gone is
   `D`.
5. A skip-worktree file that is not there is left out only when `core.sparseCheckout` is true, the
   pattern file is a regular file with at least one pattern line, and
   `git sparse-checkout check-rules -z` says the file is outside the sparse set, because sparse
   checkout removes those files on purpose. Otherwise it is `D`: no pattern file, an empty one, a
   folder in its place, a git older than 2.41, or a file inside the set. An empty pattern file made
   `check-rules` call every file outside, so a deletion read as no change. A file that is on disk
   is compared wherever the patterns put it.
6. A submodule, and a repository inside the working tree that is not one, is walked by the same
   rule, against the commit the outer repository records (or as all new files when that commit is
   not there), and its files are listed by their paths in the outer repository. A submodule that
   was never set up is an empty folder, and the tree keeps the recorded commit. A submodule folder
   that holds files but no repository stops the read with an error. A HEAD gitlink the walk lists
   as deleted or changed, because its folder is gone or is now a file or a link, is listed with
   every file of the commit it recorded (see "Submodules a change removes or moves"). So is a HEAD
   gitlink whose folder holds a repository that lacks the recorded commit, such as a fresh
   `git init` or another repository put there: the walk reads every file in it as new, and the
   recorded commit's files are listed as deleted.
7. The tree is built from the records in a temporary index (`git update-index -z --index-info`,
   then `git write-tree --missing-ok`), and the index is read back (`git ls-files -s -z`). It must
   hold exactly the records sent, name by name, with each mode and id, because `--index-info`
   skips a name it will not store, such as a folder named `GIT~1` or `.GIT`, and exits 0. On any
   difference, or for a link from step 3 that cannot be bound, the tree id is one that never
   repeats: no stored run record answers for it. For a name git will not store, a run that reads it
   twice ends with the not-covered gap for files that changed during the check.

**Submodules a change removes or moves.** A gitlink records one commit of the submodule. When a
change removes the gitlink, moves it to another path, or puts a file, a folder or a link in its
place, every file of that commit leaves the old path. So the changed list holds each of those files
under the old path, and the planner plans the screens they map to. The committed list does this for
a gitlink the merge base holds and HEAD does not hold as a gitlink at the same path. The working
tree list does it for a HEAD gitlink whose folder is gone or is no longer a folder, and for one
whose folder holds a repository that lacks the recorded commit. The commit is read from the
submodule's own repository, `modules/<name>`, under the outer repository's own git folder first and
then its common git folder, by each name the outer commit's `.gitmodules` gives that path and by the
path itself. The two folders differ in a linked worktree, which keeps a submodule it set up under
its own git folder. Then it is read from the git folder the submodule's own folder names in the
working tree: `<path>/.git` when that is a folder, as git keeps it when `git submodule add` is run
on a path that already holds a clone, or the folder a `.git` file there names. That folder must be
a real folder, with no link on the way, inside the outer repository's working folder or its git
folders; any other is not read. git is pointed at the folder it reads with `--git-dir` and
`--work-tree`, because its `core.worktree` names a folder that is gone. The commit and every tree
are read in Node and checked against their ids, as every other read at a ref. A gitlink inside that
commit is listed by the same rule, to the same depth as the walk. When no such repository holds the
commit (the clone lacks it, the submodule was never set up here, or its git folder is a link or
outside the repository), the list holds the old path with a slash after it, and the planner makes
that a gap: NOT COVERED (exit 3), never Pass. That includes an honest submodule whose repository
has not fetched the commit HEAD records, such as after a pull without `git submodule update`, until
`git submodule update --init --recursive` fetches it. When no glob can reach the path, the planner
reads it as nothing to check instead (see the folder path rule above). A gitlink that moves to
another commit at the same path is read as the next paragraph says. The Stop hook, `usabl check`,
`usabl check --branch-scope`, and the CI scan all read these lists, so they plan the same screens.
Cost: none when no gitlink is removed, because nothing more is read. Each `.gitmodules` is read once
for each commit, and each removed submodule then adds about 60 ms of git reads: removing 100
submodules of 20 files in one change took 5.9 to 6.1 seconds for the committed list and 5.9 to 6.2
seconds for the working tree list, at a load average near 6, against about 0.1 and 0.6 seconds
before the removed files were read. One removed submodule of 20,000 files in 2,000 folders took 0.53
to 0.55 seconds for the committed list and 0.61 to 0.69 seconds for the working tree list, at a load
average near 10.

**Submodules a change moves to another commit.** A gitlink that both sides hold at the same path
with another commit changes every file that differs between the two recorded commits. That covers
a submodule bumped to another commit, and a submodule removed with another repository added at the
same path. The committed list holds each of those files under the path: added, edited, deleted,
and both names of a rename, as `git diff --name-only` lists them between the two commits. The
planner plans the screens they map to. Each commit is read from the submodule repository that
holds it, found as above: the old one by the names the merge base's `.gitmodules` gives the path,
the new one by the names HEAD's `.gitmodules` gives it, with the old one's repository asked first.
So a submodule removed and another repository added at its path is compared across the two
repositories. The commits and every tree are read in Node and checked against their ids. A gitlink
inside that moves too is listed by the same rule, and one removed inside by the rule above. When
usabl cannot read one of the two commits, which files differ is not known. The list then holds
every file of the commit it can read and the path with a slash after it, so the run is NOT
COVERED (exit 3), never Pass, unless no glob can reach the path (see the folder path rule
above). That happens in a clone that never fetched the commit, such as a CI checkout that sets up
no submodule (the workflow `usabl install --ci` writes sets them up when the repository has a
`.gitmodules` file at install time; see "Submodules in CI" in 11.4), or one with a shallow
submodule clone, and for a gitlink that names a commit no repository holds. The
working tree list reads a submodule's files against the commit HEAD records, so a submodule checked
out at another commit and not committed lists the files that differ on disk, as before. Cost: none
when no gitlink moves. Each bump reads both commits and the folders whose ids differ: one submodule
bumped with all 1,000 of its files changed, in 50 folders, took 0.21 to 0.22 seconds for the
committed list against 0.08 to 0.09 seconds before the changed files were read, and 20 submodules of
20 files bumped in one change took 1.18 to 1.23 seconds against 0.09 seconds, about 55 ms for each
bumped submodule, at a load average near 3.

**Submodules a change adds.** A gitlink that HEAD holds and the merge base does not hold as a
gitlink at the same path brings every file of the commit it records. That covers a submodule added
with `git submodule add` and a commit, and the new path of a submodule a commit moves. So the
committed list holds each of those files under the path, read from checked objects in the
submodule repository that holds the commit, found as above by the names HEAD's `.gitmodules` gives
the path and by the path itself, then by the git folder its own folder names. A gitlink inside
that commit is listed by the same rule. When no such repository holds the commit (a clone that
never set the submodule up, such as a CI checkout that sets up no submodule, or a branch brought
in without `git submodule update --init --recursive`), the list holds the path with a slash after
it, and the run is NOT COVERED (exit 3), never Pass, unless no glob can reach the path. Before
the commit, the working tree list already holds each file of a newly added submodule as new. Cost:
none when no gitlink is added. One added submodule of 1,000 files in 50 folders took 0.21 to 0.31
seconds for the committed list against 0.10 to 0.12 seconds before its files were read, and one of
20,000 files in 2,000 folders took 0.50 to 0.58 seconds against 0.09 to 0.17 seconds, at a load
average near 2. The working tree list did not change.

A HEAD that `git rev-parse --verify -q HEAD` resolves but git cannot read, such as a commit object
overwritten with other bytes, is a damaged object, never a repository with no commits: the reads
name `git fsck`, and the Stop hook blocks. Only a HEAD that does not resolve gives the "make a first
commit" text.

Settings the walk ignores, because none of them changes a byte the dev server serves: the index's
assume-unchanged and skip-worktree flags and its saved file info, `core.trustctime`,
`core.checkStat`, `core.ignoreStat`, `core.fsmonitor`, `core.untrackedCache`, `core.ignorecase`,
every attribute
(`filter`, `ident`, `working-tree-encoding`, `text`, `eol`), every filter driver from any config,
`core.autocrlf`, and `core.eol`. `core.fileMode` still sets the mode the tree records. Each of the
others made git faster, or made git see bytes other than the ones on disk, and the threat model
(Threat 4) lists how an agent used each to hide an edit. So a change of line endings alone, or of
the executable bit alone, is not in the changed list. The tree moves for both, so no stored run record
answers for them.

Every git command usabl runs gets `GIT_NO_REPLACE_OBJECTS=1` and `GIT_GRAFT_FILE=/dev/null`, so
replace refs and grafts never apply. A replace ref made git read a replaced HEAD tree that holds a
staged edit, and git status read clean. A graft that makes HEAD a parent of the trusted commit made
the merge-base diff list nothing for a committed edit. Every git command usabl runs also drops the
variables that point git at another repository, index, object store, work tree, config, or
attribute source: `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
`GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_QUARANTINE_PATH`, `GIT_SHALLOW_FILE`,
`GIT_NAMESPACE`, the pathspec variables, and every `GIT_CONFIG_*` and `GIT_ATTR_*` variable. The
reader sets its own `GIT_INDEX_FILE` for the temporary index, and its own `GIT_DIR` and
`GIT_WORK_TREE` for the scratch repository of step 4. So no git setting passed through the
environment reaches usabl's git: not `GIT_CONFIG_GLOBAL` (git reads `~/.gitconfig` instead of the
file it names), `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_PARAMETERS`, or `GIT_CONFIG_COUNT` with
`GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n`. A CI container that sets `safe.directory` through those
variables makes usabl's git stop with "dubious ownership", and the run fails. Settings in the
repository's config, in `~/.gitconfig` or `$XDG_CONFIG_HOME/git/config`, and in the system config
still apply, so `git config --global --add safe.directory <path>` works. usabl then sets
`GIT_CONFIG_PARAMETERS` itself, to the settings below.

**Programs the repository names.** git starts programs that the repository's own files name, and
the agent can write every one of those files: `.git/config` and each file it includes
(`include.path`, `includeIf`), `.git/hooks`, `.git/info/attributes`, and `.gitattributes`. An
fsmonitor program set in `.git/config` ran inside the run record tree read (step 7 builds the tree in a
temporary index with `update-index`, `ls-files`, and `write-tree`). It put a clean screen file on
disk for the scan at the first read and loaded the honest tree into usabl's index at the second, so
a stop over a change with accessibility barriers said Pass and `usabl check` exited 0. So every
git usabl runs (`gitProcess` in `src/deps/git-environment.ts`, which every git call goes through)
gets these settings, in `GIT_CONFIG_PARAMETERS` in the form git 2.30 reads. git reads them as
command line settings, after every config file and every file a config file includes, so they win:

- `core.fsmonitor` empty: git asks no fsmonitor program which files changed.
- `core.hooksPath=/dev/null`: git looks for each hook file in a folder that cannot exist.
- `hook.<name>.enabled=false` for each of the 28 hook names git 2.56 knows: git runs no hook set in
  config with `hook.<friendly-name>.command`, which `core.hooksPath` does not turn off. Set for an
  event, the switch turns off every hook for that event, whatever its friendly name. This is shown
  on git 2.56.0 and on the git in CI's `check` job (2.56.1 in the `ubuntu-latest` image of
  2026-11-22): `test/deps/git-environment.test.ts` sets a hook in config under another name for
  every event, then runs local commands that fire 14 of them (commit, amend, checkout, rebase,
  merge, and `git am`), with plain git and then with usabl's settings, on every CI run. The other
  events need a transport, which usabl's git does not have, or a program such as send-email or p4,
  so a run of them would prove nothing; the settings test in the same file shows the switch is set
  for every hook name. On a git that runs no hook set in config (before 2.54) the test skips and
  names the git version. git 2.54 and 2.55 were not tested.
- `gc.auto=0` and `maintenance.auto=false`: no command starts a collection or maintenance.

and this environment:

- `GIT_ALLOW_PROTOCOL=none` and `GIT_NO_LAZY_FETCH=1`: git uses no transport, whatever
  `protocol.<name>.allow` the repository sets. In a partial clone, a read of an object the clone does
  not have asked the remote for it, and that ran `core.sshCommand`, `remote.<name>.uploadpack`,
  `core.gitProxy`, or an `ext::` command. Such a read now fails, so a stop blocks and
  `usabl check` fails until the object is fetched. No git usabl runs uses the network. The error
  says the clone is partial and gives `git fetch <remote> <id>` for the one object and
  `git fetch --refetch --no-filter <remote>` for every object the clone left out. It prints the
  remote's name from `.git/config`, which the agent can write, only when the name passes the
  branch name rule (letters, digits, and `. _ - /`), does not start with a dash, and the remote has
  a url. Any other name is left out, and the commands say `<remote>`. The config is read with
  `git config -z`, and each setting at the last value of its exact key, as git reads it: an empty
  last url means no url. In a treeless clone (filter
  `tree:<depth>`), a fetch of one tree brings that folder only, so the next run stops on the
  folder below it. There the error gives the fetch of every object first and says the one-object
  fetch may need repeating for each folder level.
- `GIT_PAGER=cat` and `GIT_EDITOR=:`: git reads each as none, over `core.pager`, `pager.<command>`,
  and `core.editor`.

Every other way git starts a program is reached only by a command usabl never runs. Filter programs
(`clean`, `smudge`, `process`) run only when git converts a working file: usabl hashes files with
`git hash-object --no-filters`, or in a scratch repository whose own attributes turn every filter off
(step 4), and no longer runs `git add` (the debt history's source tree, section 9). Diff drivers, text conversion,
and `diff.external` run only for a patch or `cat-file --textconv`; merge drivers only in a merge;
signature programs only when a command checks or makes a signature (the ledger's `git log` passes
`--no-show-signature`, and `git commit-tree` signs only with `-S`); `credential.helper`,
`core.askPass`, and `core.alternateRefsCommand` only in a fetch; `uploadpack.packObjectsHook` only in
upload-pack, and git never reads it from the repository's config; an alias never for a command git
has. `test/surfaces/stop-hook-repository-programs.test.ts` plants each one, shows with plain git that
git starts it where a plain command can, and runs every kind of git call usabl makes with none
started. Limit: a later git that adds a hook name could run a hook set in config for that name until
usabl lists it; `core.hooksPath` still covers hook files.

Every `git` usabl runs, the `pgrep` the Stop hook runs at its deadline, and the `gh` that
`usabl install --branch-rule` and `usabl doctor` run for `gh api`, is found by usabl itself in one
place (`src/deps/git-environment.ts`) and run by its full path. These are the only programs usabl
starts by name. It is looked up on PATH with these entries dropped:

- an entry whose last two parts are `node_modules/.bin`. The generated hooks run
  `npm exec --no -- usabl`, and npm exec puts the project's `node_modules/.bin` first on PATH, then
  the same folder of each folder above it. A `git` a process in the session wrote there ran in place
  of git: one that read a copy of the repository with every change committed made a stop with a
  changed guarded file allow as "NO VERDICT: IDLE", and `usabl check` exit 0. A `pgrep` there chose
  which process ids the deadline kills. A `gh` there ran with the person's gh login.
- an entry inside the repository root above the folder the command runs in, or inside that folder.
  The root is the nearest folder above that holds a `.git` entry, found without running git, so it
  is known before git runs.
- an empty entry, which means the current folder, and any other relative entry, which names a folder
  that depends on where a process runs.

Each entry is compared as written and by its real path. The real path is read part by part from the
root, in the order the kernel reads it: a link is read when it is reached, so a `..` after a link
goes up from where the link points. `repo/lnk/../../x`, with `repo/lnk` a link to `repo/a/b`, is
`repo/x` and is dropped; folding the `..` first read it as a folder outside. A link whose target
does not exist yet is read through to that target, so a link outside the repository cannot name a
folder inside it. A tool found in a kept folder that is itself a link into a dropped folder is
passed over. The rest of PATH keeps its order, is split on the platform's PATH delimiter, and is the
PATH git itself gets, so a program git starts by name, such as `sh`, is found in the same folders.
That PATH does not decide which programs git starts: git starts no program the repository names
(above). When no kept entry holds git, the command fails as git missing, as when git is not
installed (`usabl doctor` says so), and never falls back to a dropped folder. With no `pgrep`, the
deadline kills nothing, as before. With no `gh`, the branch rule cannot be confirmed, as when gh is
not installed. Nothing is kept between commands: each reads PATH and the folders as they are when it
starts.

Cost of the full lookup (`gitProcess`: the PATH filter, the file checks, the real paths, and the
environment), measured with the PATH npm exec builds, 500 lookups per run, six runs each, at a load
average of 13.6 to 15.8 on 8 cores: 1.5 to 2.1 ms per git command for a repository six folders deep
(11 PATH entries), and 2.2 to 2.9 ms for one 15 folders deep (19 entries), against 0.34 to 0.48 ms
for the environment copy alone. A stop on an honest repository runs 84 git commands, so the lookup
costs 123 to 176 ms per stop six folders deep and 182 to 245 ms 15 deep. It grows with the folder
depth, which adds PATH entries, and with load.

The browser is started by Playwright by its full path. The app server and the scanner installs are
commands the person or the CI workflow runs, not usabl.

The reader refuses a work tree other than the repository it runs in. The repository root is the one
git names (`git rev-parse --show-toplevel`, a physical path), so a folder reached through a link
inside the repository reads the same root. The folder usabl was given must be that root or inside
it, git run in the root must find the same repository (`git rev-parse --absolute-git-dir`) as git
run in that folder, and `core.worktree`, when set, must name the root. `core.worktree` naming a
sibling copy of the files fails the first check, and naming a parent folder that is a repository of
its own fails the second. The read then stops with an error that names the setting. The Stop hook
makes the first two checks before it moves to git's root, so it stays in its own folder, where the
reader refuses, and it blocks.

One git reader keeps the hashes of its changed lists in memory, for one process. An entry is used
only while usabl's `lstat` gives the same device, inode, size, modification time, and change time,
to the nanosecond. A file changed within two seconds of a read is never kept. A process that is not
root cannot set the change time, so an edit that keeps the size and restores the modification time
is read again. A second write to a page of a mapped file that is already dirty keeps both times,
so the tree (`writeTree`) never reads the cache: every tree read hashes every file fresh. It still
fills the cache for the list that comes after it.

Cost, measured on a shared 8-core machine under heavy load (a load average of 6 to 12, so the
spread is wide), for the four reads of one stop that runs a check (tree, list, tree, tree), two
runs each:

| Repository | Before this change | With a cache for every read | Now |
| --- | --- | --- | --- |
| 50,000 files, no filters | 8.4 to 8.8 s | 18.5 to 22.3 s | 13.5 to 25.3 s |
| 50,000 files, `eol=crlf` on every file | 11.3 to 11.8 s | 9.4 to 17.0 s | 15.4 to 16.2 s |
| sparse checkout, 45,000 of 50,000 files left out | 2.9 to 3.1 s | 4.6 to 5.4 s | 4.9 to 5.1 s |

The first column was measured on another day, with less load. On the same runs in the two
50,000-file repositories, a tree read after the first took 1.8 to 5.1 s with the cache and 3.1 to
7.1 s fresh, so a stop that runs a check pays
about two fresh tree reads more: a few seconds on 50,000 files. Reading HEAD's trees in Node costs
nothing measurable (1,001 trees). Neither does the link rule: with no link it reads nothing, and
one link to a file outside the repository gave 15.4 and 16.9 s against 14.1 and 20.1 s with none. The changed list costs more than git status did (about 1.6 s
against 0.2 s on 50,000 files), because git status trusted the index's saved file info, which is
exactly what an agent could set.

Known limits:
- A file under a filter driver that is not LFS (an encryption filter, a notebook output filter),
  an LFS pointer with extension lines, or a `working-tree-encoding` file such as UTF-16 reads as
  changed on every stop while its bytes on disk are not the blob's. That is a false change, never
  a false green.
- An agent can write the sparse patterns too. A file it leaves out of the set and deletes reads as
  left out on purpose, so the deletion is not in the changed list. The same holds for a submodule
  whose folder the agent empties, its `.git` included: it reads as never set up, so its files'
  deletion is not listed. The Stop hook pins that state for the session (see "Session pinning"), so
  a change to it after the first stop that can hide a deletion blocks as drift. What remains: a
  change made before the first stop; a stop with no usable session id; a pin file deleted or
  rewritten, by anyone who can write it, the agent included, which starts a new baseline with no
  message, after which the agent's patterns hide a deletion again; in an honest sparse checkout, a
  file outside the patterns that is still on disk and that the agent flags skip-worktree and
  deletes; and a submodule that is not in the stored facts whose folder is empty, such as one a
  merge brings in. A submodule a change removes, moves, moves to another commit, or adds is not in
  this list: its files are listed from the commits it recorded, or the change is a gap. The tree
  moves in each of these, so no stored run record answers, but a stop can check only the other screens
  and say Pass.
- A commit that moves only a gitlink, such as `git update-index --cacheinfo` and a commit with the
  submodule folder left at the old commit, does not move the working tree's tree, because the walk
  reads the folder as it is on disk. A stop then answers from the stored run record and does not check
  the screens the new commit would change. What is served is what was checked. `usabl check` and
  the CI scan read the committed list, so they plan the bump, or read it as a gap.
- `git sparse-checkout check-rules` decides which missing skip-worktree files are left out on
  purpose. usabl runs it twice, with `core.ignorecase` false and true, and a file is left out only
  when both say it is outside the patterns. With the agent's `core.ignorecase=true`, `!/docs/` also
  matched `Docs/Page.tsx`, so a deleted screen file inside the honest patterns read as left out.
  On a file system that does not tell case apart, a file left out only under the case-blind
  reading is listed as deleted: a false change, never a false green.
- A link to a folder outside the hashed files, such as `public/assets` pointing into an ignored
  `dist/`, is the not-covered gap that names the link, until what it points to is committed or
  the link is replaced with the files. Like every scope gap, it blocks a stop once, and the
  continuation after that block is let through, marked NO PASS. `usabl check`, alone or with
  `--trusted-ref` or `--branch-scope`, prints the same gap, with the link inside the untrusted
  frame, checks nothing, and exits 4. `usabl check --self-check`, which is advisory, reports it as
  a failed run. A link to a single file outside them is always in the changed list, so a
  stop that cannot answer from a run record checks the screens it reaches. So when such a link's path
  matches `uiFileGlobs` and no screen or route reaches it, every stop and every CI run ends with
  the "unresolved" gap for that file. Map the file to a screen, or replace the link with the
  file.
- A name git will not store makes every tree read differ, so every run ends with the not-covered
  gap for files that changed during the check, and that gap's text tells the person to wait
  rather than naming the file.
- The walk and the committed diff check every commit and tree they read against its id. Every
  `git merge-base` usabl runs has `core.commitGraph=false`, because git reads parents from
  `.git/objects/info/commit-graph` without checking that file: a patched file that gave a commit
  only the trusted side holds HEAD as its parent made HEAD the merge base, and a committed screen
  edit read as "nothing to check". That costs about 10 microseconds per commit walked (a merge
  base 19,000 commits back took 200 ms instead of 18 ms). Every read of a file or a listing at a
  ref in the git reader is checked the same way (see "Reads at a ref" below). One read still takes objects as
  stored: the commit parents in the commit objects git follows to find the merge base (the Stop
  hook's search for the starting commit, and the committed diff's). A commit only the trusted side
  holds, rewritten with HEAD as its parent, makes HEAD the merge base, which moving the trusted
  branch with `git update-ref` also does. In CI, git computes the id of every object it fetches, so
  it does not apply there.
- `.git/info/exclude` and a local `core.excludesFile` still hide a new file, as the threat model
  says for ignored files.

**Reads at a ref.** Every read at a ref in the git reader goes through one checked read: `show`
(a file, a folder, or a submodule), `listEntries`, `lsFiles`, `lsFilesUnder`, `lsTree`, and
`blobSize`. It reads the commit the ref names (peeling tags one checked object at a time), every
tree on the way to each path, and each blob, with `git cat-file --batch` and the ref on its
standard input, and checks each object against its id in Node. An object of another type than
the one its id was named as, such as a tree object at a blob id, throws the same error as other
bytes there, since an id names one object with its type, and an object a checked tree or commit
names that git cannot find throws one that names `git fsck` too. The listings give what
`git ls-tree --full-tree` gives: the path, the mode, and the id, the names for `lsFiles` and
`lsFilesUnder`, with recursion for those two, sorted, and `lsTree` in the order `git ls-tree`
printed. Without recursion they also list a path when another path asked for is below it, which
`git ls-tree` leaves out. Each path is read from the root of the tree, and an empty prefix stands
for the whole tree in `lsFiles` too, where git refused it before. A folder reads as
`git show <ref>:<path>` prints it, built from the checked tree. `blobSize` reads the size git
stores for the id the checked listing gave; the size only picks the limit, and the text read
after it is checked against the same id. A tree read once is kept for the life of the reader,
and so is the commit a full commit id names, since an id names one object; a name such as HEAD
or a branch is read each time. So a tree swapped in `.git/objects` after the guard read it never
reaches a later listing: the run listed the requirement files with `git ls-tree -r`, which
checks no tree below the root, and a tree only the trusted side holds, rewritten between the
guard's read and that listing to leave a requirement file out, turned NOT COVERED into Pass
at a real stop, and `usabl check --trusted-ref` exited 0. Small blobs are read in one process,
with the output capped at what that many blobs at the size limit take; past the cap, the types
and sizes are read first. `git cat-file blob` returned a blob as stored, and git checks no tree
below the root and none on the path of `<ref>:<path>`, so a policy blob both sides share,
overwritten in `.git/objects`, read as the new text while every id the guard compared still
matched. A live waiver or a floor entry written into it turned a REGRESSION into Pass at a
real stop, with or without session pins, and `usabl check --trusted-ref` and
`usabl check --branch-scope` exited 0; the same held for an object in a pack or an alternate
object store, and for a tree only the trusted side holds, rewritten to name another real blob.
Now each read stops with an error that names the object and `git fsck`. The local guard reads the
ledgers and the `.yaml` and `.yml` files under the requirements folder at the trusted ref before
the run reads them, so the error stops the guard: the Stop hook blocks as a guard failure, and
`usabl check` exits 4. The Stop hook's read of the config at HEAD blocks the same way, for other
bytes, an object of another type, or a missing object, since HEAD resolves there, where it would
have failed open as a hook error; a config not yet committed reads as before. A file the run
reads at the trusted ref that the guard does not read first, such as a workspace manifest for
coverage, ends the run with no verdict if its object is damaged. Cost, on this repository, eight
runs each at a load average of 2.6 to 3.9, leaving out the first run: a guard call at HEAD took
89 to 102 ms against 47 to 64 ms before, a guard call at the trusted commit 71 to 81 ms against
52 to 62 ms, the session pins 161 to 178 ms against 140 to 193 ms, and the CI policy check 79 to
96 ms against 31 to 62 ms; the first run took 178 to 180 ms against 123 to 131 ms for the guard
at HEAD. A stop that answers from a stored run record took 1.23 to 1.56 s at a load average of 3.6
to 5.2, against 1.09 to 1.55 s at 3.2 to 4.1. Pins and run records are the same.

Other git reads at a ref read no gate policy through the git reader. The debt history reads the
history branch with `git ls-tree` and `git cat-file blob`. The effective allowance can fall as fixes are confirmed and rise again when
the same source tree gives inconsistent counts. The committed floor sets the maximum. On a local run, though, a record removed, or a history ref rewound or deleted,
gives a closed slot back, so it can make a run greener; the threat model states this as open
(Threat 13). `usabl debt ledger` reads the floor's history with
`git log` and `git cat-file blob` for a report that decides no verdict. The Stop hook's search
for a trusted branch reads root trees with `git ls-tree`, which checks a root tree, and the
config on other branches of origin, which only tells a stale trusted branch apart. `usabl
install` reads a branch's files with `git show` to write drafts.

**The committed diff.** usabl reads the commit the trusted ref names (peeling tags one checked
object at a time), HEAD, and the merge base `git -c core.commitGraph=false merge-base` gives for
those two commit ids. Each
is read with `git cat-file --batch` and checked against its id in Node, so the ref reaches git
only on standard input, never as an argument. Then it compares the merge base tree with the HEAD
tree, one level of folders per `git cat-file --batch`, checking each tree it reads. Two entries
with the same tree id hold the same files, so a folder is read only where the ids differ. A file
is listed when its mode or its id differs, or when one side lacks it; every file of a folder only
one side has is listed; and a name a tree holds twice is listed with everything under it. A
gitlink that the merge base holds and HEAD does not hold as a gitlink at the same path is listed
with every file of the commit it recorded (see "Submodules a change removes or moves"). A gitlink
both hold at the same path with another commit is listed with every file that differs between
the two commits (see "Submodules a change moves to another commit"), and a gitlink only HEAD
holds there is listed with every file of the commit it records (see "Submodules a change adds").
An object whose bytes do not hash to its id stops the read with an error that names it and
`git fsck`. `git diff` read trees as stored, so a tree only the trusted side holds, rewritten to
list a committed edit, hid the edit, and a stop said Pass after checking only the other
screens. No diff setting applies, so `diff.ignoreSubmodules=all` in `.git/config` no longer hides
a committed submodule move. A ref with no commit gives the same "git cannot read"
error as the policy reads, with the fetch advice; HEAD and a ref with no commit in common give an
error that says so and names `git fetch --unshallow` for a shallow clone. The listing has the
same size limit as before. Cost, on a repository of 20,000 commits and 10,000 files whose
feature branch has 50 commits and one merge of the trusted branch, under a load average near 10:
the committed diff took 340 to 460 ms against 70 to 100 ms for `git diff`, and listed the same
149 files. Near a load average of 5 it took 250 to 284 ms. Most of it is the dozen short git processes;
the trees read are only the folders that differ.

A rename is listed by both names, committed or not: the committed diff compares each name of the
merge base tree with HEAD, and the working tree walk compares each name with HEAD. So a file moved
out of the UI globs, or into a test folder, is listed by its old name too. Before, a committed
rename was listed by its new name only, and such a move was seen only through other changed
files. An import left pointing at the old path is an import usabl cannot resolve, so a file moved
into a test folder under the same name is a gap (see "Test files" below).

Given a set of changed files, discover which surfaces they affect:

1. Build a route manifest from the router source (or use a configured override).
2. Build a static import graph from each route's entry file (BFS over imports).
3. Match each changed file against the import-graph closures.
4. A file matching `wideBlastGlobs` affects every discovered route and every configured
   surface, including states that share a URL. If discovery found no routes, this file
   also needs an explicit surface mapping to close its coverage gap. App dependencies
   have the same scan scope.
5. Add every surface that lists the changed path in `surfaces[].files`. These are exact
   paths. A direct import on one route and a declared use on another select both screens.
   A route entry, a listed file or a global pattern can bring a file outside `uiFileGlobs`
   into scope. Full scans include these files too. For a diff, usabl also follows
   runtime imports from routes, listed files, the router and matching UI and global
   files. An imported label or translation can trigger a scan even if its extension
   falls outside the UI patterns. Type-only imports do not add runtime dependencies.
   If a possible import cannot be resolved, the planner discloses a coverage gap.
6. Anything resolving to nothing stays in `unresolvedFiles` and forces `not_covered`.

For a change in the app's scan scope, usabl also plans to open every other registered
app screen. A shared header, layout or provider can render outside a route's import
tree. A route import or a hand-written list of consumers shows where to check first.
Neither proves the file is exclusive to those screens. A change confined to docs
sources outside the app's scope still checks only the pages selected by the docs planner.

`coverage.affected` holds known consumers and screens covered by an explicit global
rule. `coverage.additionalScreens` lists the other app screens and explains why each
is in the plan. Each screen runs once. The gate counts new barriers and missing
coverage on either list. Existing overdue debt blocks only on known affected screens.
A run record lists every screen actually checked.

An import with several possible targets puts the route among the additional screens.
An explicit surface mapping or a second, uniquely resolved import path can still
establish a known consumer. A test-folder file stays unresolved when a missing app
alias configuration could point an import to that file.

Baseline, history recording and floor pruning request the full inventory. They check every
registered route, surface and docs page, including a route with a null entry file and a
surface with an empty file list. Each command reads the route and docs policy through the
same guard as a change check. A source that cannot be mapped still produces a coverage gap.

**Dependency changes.** A pull request that bumps the UI component library touches the app's
`package.json` and the lockfile, and neither matches `uiFileGlobs`. A new version of the
library can change every screen, so such a change is wide blast, not nothing to check. A
changed file is a dependency change when it is:

- a lockfile (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`,
  `bun.lock`, or `bun.lockb`) in the repository root or in one of the app's folders. Any change
  to it counts, because a lockfile change can change the version of any installed package.
- one of the app's `package.json` files, when its dependency fields differ from the same fields
  at the trusted ref. The dependency fields are `dependencies`, `devDependencies`,
  `peerDependencies`, `optionalDependencies`, `overrides`, `resolutions`, and `pnpm.overrides`.
  Each of them can change which version of a package is installed, and counting one that does
  not can only add checks. The two versions are parsed and the fields compared as data, so key
  order and whitespace do not count. A change that leaves every field as it was, such as one
  that edits only `scripts`, `version`, `description`, other `pnpm` settings, or other metadata,
  is not a dependency change and reads as before. A file missing on one side declares no
  dependency fields, the same as a file that holds an empty object, so an added `package.json`
  with none of them does not count, and a deleted one that had some does. When either version
  does not parse, or no trusted read is given, usabl cannot compare, and the change counts.

The app's folders are, for each place the config points into (the router file, the folder of
each `uiFileGlobs` pattern, and each surface file), every folder from it up to the repository
root that holds a `package.json` in the tree or at the trusted ref. A leading `/` is read from
the repository root, and a path that leaves the repository with `..` is never read. Every folder
on the climb counts, not only the nearest: a pull request that adds `packages/admin/src/package.json`
would otherwise move the app folder off `packages/admin`, and a bump of the real manifest would
read as nothing to check. In a monorepo this includes the root `package.json` as well as the
app's own package, such as `packages/admin`. A `package.json` or lockfile of a package that is
not on the climb, such as another workspace package, does not count. A dependency change queues every discovered route and every
configured surface with provenance `wide-blast`, and each such screen carries a `reason` that
names each dependency file and why it counts. With no route and no surface, each dependency file
is an `unresolved` gap that says there was no screen to check, never nothing to check.
Surfaces are queued by screen id, never by url, on every path: a dependency change, a changed
file that matches `wideBlastGlobs`, a route-graph match,
and a manual surface match. A surface that shares its url with a discovered route or with another
surface is queued under its own id, with its own readiness signal and requirements, because a url
does not determine which screen renders. A surface that overrides a discovered route
(`overridesDiscoveredRoute`) has the route's id. Every scan of that id opens the surface URL.

**Test files.** A test file is a file under `uiFileGlobs` that test tools load. It is named like a
test file (`*.test.*`, `*.spec.*`, a story `*.stories.*`, a test setup file `setupTests.*`, or a
test helper file `test-utils.*`) or sits in a folder named `test`, `tests`, `__tests__`,
`__mocks__`, or `test-utils`. Stories, setup files, mocks, and test helpers follow the same rule as
tests, with no shortcut for their names. When the config scans a story tool page, these added names
are not test files (see "Story tool pages" below). Both kinds follow one rule:
a test file is excluded only when usabl has looked at every place that could load it and found
none. "No import found" is evidence only when the search was complete. For each changed test file,
in this order:

1. **It is a UI file** when a surface lists it in its `files`, when a route entry file's import
   graph reaches it, or when a file that is not a test file imports it, directly or through other
   files. For the last check usabl builds a wider import graph that starts at every file the
   config names as app code: every file under `uiFileGlobs` that is not a test file, every route
   entry file, the router file, every file `wideBlastGlobs` match that is not a test file, and the
   `files` of every surface, inside `uiFileGlobs` or not. So the answer holds when routes have no
   entry file, as with the router fallback, and when the router file or `src/main.tsx` sits
   outside `uiFileGlobs`. This graph reads imports more fully than the route graph: imports across
   several lines, re-exports, imports for side effects, `require()` of a fixed path, and bare
   imports that a configured alias maps, whatever its prefix. It is built only when a changed test
   file is not already reached by a surface or a route closure, so a run whose change holds no test
   file reads nothing more. A test file that is a UI file is planned like any other UI file: a
   route closure maps it, a surface rescues it, or it is an `unresolved` gap. So a screen component
   kept in `src/tests/`, or in a file named `Widget.spec.tsx` that a screen imports, is checked when
   it changes. A story, a setup file, or a mock that a screen imports is checked the same way. When
   such a gap comes only from importers no route closure reaches, such as a mock request handler in
   `src/mocks/` that imports a fixture, the reason names those importers and says so, and says that
   the gap stays until they are named like a test file or sit in a test folder. A story that imports
   a fixture is itself a test file, so it does not make the fixture a UI file.
2. **It is an `unresolved` gap** when a load usabl cannot follow, in any file the wider graph
   followed, may load it:
   - an import usabl could not resolve whose name equals the file's name without its extension
     (or its folder name, for an `index` file). For example, `src/pages/Home.tsx` imports
     `@/tests/Dashboard` with no alias config, so a change to `src/tests/Dashboard.tsx` is a gap.
     Every way to write the same path gives the same name: usabl takes off the query and hash, `.`
     and `..` segments, a trailing slash, the extension, and a trailing `/index`. So
     `@/tests/Dashboard/`, `@/tests/Dashboard/index`, `@/tests/Dashboard/index.tsx`, and
     `@/tests/Dashboard/index.mdx` all name `src/tests/Dashboard/index.tsx`. The last segment as
     written, with or without its extension, counts too, and so does each name without a leading
     `@`, `~`, `$`, or `#`, since an alias key such as `@tests` often names the folder `tests`. A
     relative import is read from the importer's folder. Names are compared in lower case, since a
     disk that ignores letter case loads `Dashboard.tsx` for `dashboard` and `index.tsx` for
     `INDEX`. An index file is named by its folder whatever the case of `index` and of its
     extension, so `Index.tsx` and `index.TSX` are index files. `Index.tsx` also keeps its own name,
     `Index`. An import whose path ends with no name, such as the alias root `@/` or `~/`, a lone
     `#`, or a relative path to the repository root, may load any file. A `#` specifier with no
     slash, such as `#app`, is a whole key of a package.json `imports` map. usabl does not read that
     map, so it reads the key by its name without the `#`, as it reads a bare alias key: `#tests`
     names `src/tests/index.tsx`, and `#app` names only a file or folder called `app`. Such an
     import also names each file below a folder of its name that holds a `package.json`, and each
     file that package.json's `main`, `module`, `browser`, or `exports` field names, inside the
     folder or outside it, because a bundler loads the folder through those fields. A package.json
     that is not a JSON object, or whose fields are nested more than 64 levels deep or hold more
     than 100000 values, may make the folder load any file. Only folders above the files usabl
     considers are read, and only those whose name an import names;
   - an `import.meta.glob` or `import.meta.globEager` call whose pattern matches it. A string
     with a backslash escape is read as the string it is. Brace groups are expanded first, and each
     alternative is resolved on its own, so `./{../tests,x}/*.tsx` covers `../tests/*.tsx` and
     `x/*.tsx`. A relative alternative is resolved from the importer's folder. Vite reads one that
     starts with `/` from its root, and a config, a plugin, or the command line can set that folder,
     so usabl does not read the config to find it. It reads such a pattern under every folder: the
     pattern covers a file when, for some folder at or above the file (the repository root
     included), the file's path below that folder matches the pattern. So `/tests/**/*.tsx` covers
     `tests/a.tsx`, `src/tests/a.tsx`, and `apps/web/src/tests/x/a.tsx`, and `/src/pages/**/*.tsx`
     does not cover `src/tests/helper.ts`. This holds for any Vite root inside the repository. It
     also means a glob in one app covers the same folders in another app. Every leading `/` is
     taken off, since Vite joins the rest of the pattern to its root, so `//tests/*.tsx` reads as
     `/tests/*.tsx`. A leading `..` after that is dropped, since the folder above is also read. The
     rules below apply to the pattern below
     each folder. Patterns are matched with usabl's own glob matcher. Every literal pattern in the call is read, an array of patterns too, and a
     negative pattern is left out, which can only name more files. A pattern with syntax the
     matcher does not evaluate, such as `?`, `[ ]`, `( )`, or a brace range, covers every file in
     the folder above its first such segment, so `/src/pages/[id]/*.tsx` covers `src/pages/` and
     not a test folder beside it. Each of these may load any file, and the reason says which it
     was: a call whose argument is not a string or a list of strings, a pattern that starts with an
     alias usabl cannot map, a call whose options may set `base`, a pattern usabl cannot read
     exactly (a nested or unbalanced brace, more than 64 brace alternatives, an escaped brace or
     comma, or a `..` after a segment with glob syntax), a call past the size bounds of the
     policy glob lists (a pattern whose braces expand to one longer than 1024 characters, or more
     than 4096 patterns or 262,144 characters in the call, counted before the braces are
     expanded), and a call past the run's budget of 65,536 pattern characters, with every call
     after it (counted once for each call, after the braces are expanded and each pattern is
     resolved). Each pattern is built once for each graph that reads it, not once for each file,
     and its matching charges a budget of glob matching steps (test-file placement has its own
     1,000,000,000); once that is spent, every glob may load any file. A pattern read under every
     folder is matched in one read of the path.
     The `base` option moves where the patterns
     start, and Vite evaluates the options as code, so a quoted key, a computed key, or a spread can
     set it. usabl reads the patterns only when the options are an object whose keys are `eager`,
     `import`, `query`, `as`, or `exhaustive`, plain or quoted, and whose values are a plain string,
     a number, `true`, `false`, or, for `query`, an object of those. Any other options may set
     `base`, and so may options text longer than 1000 characters, which usabl does not read;
   - an `import()` or `require()` whose argument is a template literal or is not a literal, and a
     webpack `require.context(folder, ...)`. The fixed text before the first `${`, or the folder, is
     a prefix, resolved from the importer's folder (or through an alias, or under a `baseUrl` for a
     bare start), and the call may load any file under it. A call with no fixed start, or whose
     argument is not a string at all, such as `import(name)` or `require('./tests/' + name)`, may
     load any file. A bare fixed start that names a whole declared package, such as
     `` import(`@patternfly/react-icons/dist/esm/icons/${name}`) `` with that package declared,
     loads no file of the app. A bare fixed start that no package explains, such as
     `` import(`tests/${name}`) ``, may be an alias usabl did not read, so the call may load any file
     with a folder or name in its path that starts with it;
   - a bare import, such as `tests/Widget`, that a `baseUrl` resolves to it. The compiler reads
     `baseUrl`, but a bundler reads it only with a plugin, and usabl cannot tell which one the build
     uses, so the import is not followed. The `baseUrl` is read from `tsconfig.json`,
     `tsconfig.app.json`, and `jsconfig.json`, in the nearest folder at or above the router file
     that holds one of them, in the folder above it when it holds only a `jsconfig.json` (see the
     path aliases below), and in the repository root;
   - a bare import that no package explains: a `#` specifier, which package.json `imports` maps and
     which is never an npm package, or a name that is not a Node.js built-in module and whose
     package (its first segment, or `@scope/name`) is not declared in the dependency fields of a
     package.json usabl reads: the ones on the climb from the router file, the `uiFileGlobs`
     folders, and each surface file up to the repository root, and every workspace package the root
     lists. A built-in is matched by the whole specifier, or its `node:` form, against Node.js's own
     list, so `fs/promises` is a built-in and `util/tests/Widget` is not. Such an import may be an
     alias usabl did not read, so it may load a file its last segment names, as an unresolved
     import does. A bare template start counts as a package only when it names a whole declared
     package, never a built-in, because the rest of the path is not known;
   - a bare import of a path inside a workspace package, such as `@acme/ui/testing`, that usabl
     does not follow by path. When the package's package.json has an `exports` field, the resolver
     reads that field in place of the folders. usabl reads one kind of entry exactly: when
     `exports` is an object with a key that equals the subpath, such as `./styles.css` for
     `@acme/ui/styles.css`, and that key's value is a string that starts with `./`, holds no `*`,
     and names a file inside the package folder, the import is followed to that one file. An exact
     key wins over a pattern key, as in Node.js. When any string target under the key the subpath
     matches (the exact key, or else each pattern key that matches it and each folder key that ends
     with `/` and that the subpath starts with, such as `./t/` for `@acme/ui/t/helpers.tsx`), at any
     depth of a conditions object or an array, leaves the package folder once normalized, such as
     `./../other/src/tests/helpers.tsx`, the import may load any file, because a bundler can follow
     such a target into another package. Node.js removed folder keys, but a bundler such as Vite
     still reads one and appends the rest of the subpath to its target. Every other path into the
     package may load any file of that package: a conditions object, an array, a key with `*` or a
     folder key that would be needed to match, a string `exports`, an entry that names no file, and
     a package.json that cannot be parsed.
     A query or hash after the subpath, such as `?inline`, `?url`, `?raw`, or `#x`, is not part
     of it: usabl takes it off before it reads `exports` and before it looks up the path, as Vite
     does. So `@acme/ui/styles.css?inline` reads as `@acme/ui/styles.css`.
     Without `exports`, a path that names a file under
     the package folder, such as `@acme/ui/src/tests/helpers`, is followed to it like any import,
     and one that names no file there may load any file of that package. A path that leaves the
     package folder, such as `@acme/ui/../other/x`, may load any file.

   Loads inside comments are skipped. usabl finds the comments by parsing the file, so a string that
   holds comment marks, such as `"http://"`, never hides a call, and a file that does not parse, such
   as a `.vue` file, keeps every call.

   A file that such a load may reach through its own imports counts too: a glob that loads
   `src/tests/Index.tsx`, which re-exports `./Widget`, may load `src/tests/Widget.tsx`. The import
   graph records these loads in its `unresolvable` list as the kinds `glob-import`,
   `dynamic-import`, `base-url`, `bare-unknown`, and `package-subpath`. The gap reason names the
   file that loads files in a way usabl cannot follow and what usabl read of that load, says this
   file may be one of them, and says where the fix belongs: change the load in the named importer
   so its pattern or path start does not cover test folders, or make it a plain import usabl can
   resolve; or, if a screen does render the file, list it in the `files` of a surface.
3. **Otherwise it is excluded**, listed in `coverage.excludedFiles` with a reason for its kind (named
   like a test file, or in a test folder, with the names or folders listed) that says usabl found no import of it in the files it follows
   from this configuration, and no load it could not follow could reach it. Those files are the
   ones the wider graph reads, so the limits below apply to that sentence. Such as
   `src/test/setup.ts`, a helper in `src/__tests__/`, a mock request handler in `src/test/`, or a
   `Button.test.tsx`, a `Button.stories.tsx`, a `src/setupTests.ts`, or a file in `src/__mocks__/`
   that only the tests import. It is not a gap, so a pull request that edits only
   tests still has nothing to check. A glob pattern that does not match the file, or a template
   prefix that does not cover it, changes nothing. A test file that `wideBlastGlobs` match is still
   a test file, so the match does not make it checked; its reason says it matched and was still
   not checked, because nothing outside the tests loads it.

A changed test file outside `uiFileGlobs` that sits in a workspace package the app depends on (see
"Workspace packages at check time" below) follows the same rule. The starts are the app's own, as
above, and the source files that are not test files of every workspace package the app depends on,
so a package that imports the file by a path inside its package counts. When a file outside the
tests loads it, or a load usabl cannot follow may reach it, it keeps the `not-covered` workspace gap
a file of that package gets. Otherwise, as for a file that only the package's tests import, it is
excluded and listed, and a change to it alone has nothing to check. When the workspace root cannot
be read, the package is not known, so the file keeps its gap.

Every list is sorted, and nothing depends on the order the file system returns files in.

`usabl baseline` and `usabl docs --all` pass every UI file through the same planner, so test files
are placed there by the same rule. A test file that is a gap there makes `usabl baseline` refuse to
write a floor unless `--partial` is given, because a floor must not claim a scope usabl could not
place. The loads that cause it most often cover many test files at once: `require(name)` or
`import(name)` with no fixed start, `import.meta.glob(variable)`, a glob or a `require.context`
whose folder holds a test folder, and a file outside the tests, such as a mock request handler in
`src/mocks/`, that imports a fixture. The ways
out are `--partial`, a narrower load in the named importer, or a surface that lists the file.

The excluded files are shown on every surface, marked as not blocking, on any run, an idle one
included. `usabl check` prints them under "excluded files, not checked". The pull request comment
prints them under "Excluded files, not checked", each name and reason in a code span inside one
untrusted frame. The Stop hook prints each one as a framed piece labelled "excluded, not checked",
after every other piece. All three group files that share a reason, print the reason once, and name
the first 20 files, then count the rest; the JSON output holds the full list. On an idle run that
excluded files, the idle line says "Every changed file usabl would check was left out on purpose"
in place of "No UI files changed", and the pull request comment and the Stop hook add a sentence
that says how many files usabl left out and that a screen that renders one was not checked, so the
run does not read as plain nothing to check. Near the comment's size bound, the excluded files are
cut before any gap and before any finding that is not advisory, one group at a time, and a line
counts the groups cut. Advisory findings can go first in two cases: when the rest of the comment
does not fit without them, and when the room left after the cut main would make is too small for
them and their note (section 16). A separate line counts the files past the list of 20,
and says that is what it counts.

This rule has limits. usabl does not try to detect these loaders, and a test file loaded only
through one of them is excluded:

- an importer outside `uiFileGlobs` that the config does not name: not the router file, not a
  file `wideBlastGlobs` match, and not a surface file;
- a loader that leaves no import text: a bundler plugin, a virtual module, a path string built far
  from the import (assigned to a variable in another file, then loaded), or an HTML file that loads
  a script from a test folder;
- a bare import of a name that a package.json usabl reads does declare, which an alias usabl
  cannot read also maps, such as a webpack or Babel alias, so the bundler loads an app file in
  place of the package. The package names are read from the working tree, which in CI is the pull
  request tree, so a name an earlier change declared can make a later import of an app folder by
  that name read as a package;
- an alias key or an imports key that shares no name with the file it loads, in a config usabl
  cannot read. Such an import is read only by its name. For example, a Vite alias
  `dashboard-screen` for `src/tests/Dashboard.tsx`, a `#dash` imports key for the same file, or
  `@dash/index` for `src/tests/Dashboard/index.tsx` where `@dash` maps to `src/tests/Dashboard`,
  does not name the file.
  Reading every such import as one that may load any file would make a test-only pull request a
  gap in any repository with a virtual module, such as `#app` or `#imports` in a Nuxt app, or a
  package it imports without declaring it;
- a folder whose `package.json` names the file the folder loads, when no file usabl considers sits
  in that folder, so usabl does not read that `package.json`. This happens when the folder holds
  only the `package.json` and `uiFileGlobs` do not match it;
- an import written with backslashes or with percent-encoded characters, such as
  `@\tests\Dashboard` or `@/tests/Dash%62oard`, which usabl does not read as the path it may stand
  for;
- a Vite root above the repository root. usabl reads a glob that starts with `/` under every folder
  of the repository. With such a root, the pattern starts with folders above the repository, which
  usabl does not see, so it can miss a test file the pattern loads.

If a screen renders a test file, list it in the `files` of a surface, which makes it a UI file
whatever usabl finds.

**Story tool pages.** A story tool, such as Storybook or Ladle, loads stories through its own
config, and its preview file can import setup files, mocks, and test helpers. usabl does not read
that config, so it cannot follow what a story tool page loads. So when the config scans a story
tool page, none of the names that stories and test support added to the test file set is read as
a test file. The set is then only the base set: a file named `*.test.*` or `*.spec.*`, or a file in
a folder named `test`, `tests`, or `__tests__`. A story (`*.stories.*`), a `setupTests.*` file, a
`test-utils.*` file, and a file in a `__mocks__` or `test-utils` folder are then ordinary UI files,
as they were before those names joined the set. Each is mapped like any UI file, by a route
closure, a wide-blast glob, or a surface that lists it, and otherwise it is an `unresolved` gap.
The reason says that the config names a story tool page, that usabl does not read what that page
loads, and that the way out is to list the file in the `files` of the surface that shows it. A
file that only such a file imports follows from it, as for any UI file. The reasons for files that
stay in the base set name only the base names and folders.

The config scans a story tool page when a surface lists a `*.stories.*` file in its `files`, or
when a url usabl opens is a story tool page. Those urls are each surface's `url`, each route's
`url` joined with `appBaseUrl`, each page `url` in `usabl.docs.json` joined with `docsBaseUrl` the
way the docs scan joins it, `appBaseUrl`, and `docsBaseUrl`. A route or page url the join refuses
is read as written. Requirements, flows, and voice checks run on those screens and name no url of
their own. Reading a url as a story tool page can only add gaps, so the test is generous. A url is
parsed, relative to a placeholder base when it is not absolute, and a url that does not parse
does not count. It counts when any of these holds:

- its path ends with `/iframe.html`, with or without a query, such as
  `http://127.0.0.1:6006/iframe.html?id=button--primary`;
- its query has a `viewMode` parameter;
- its query has a `path` parameter that starts with `/story/` or `/docs/`, such as
  `http://127.0.0.1:6006/?path=/story/button--primary`;
- its query has a `selectedKind` parameter, as in Storybook 5;
- its query has a `story` parameter, as in Ladle.

The hash is not read. These limits remain:

- A story tool page whose url has none of these shapes is not recognised. The Storybook root with
  no query is one. A team that scans such a page should list its stories and helpers in the
  `files` of the surface, which also marks the config as scanning story tool pages.
- A file in a `test`, `tests`, or `__tests__` folder that only the story tool's preview file, or a
  story outside `uiFileGlobs`, imports is still excluded, as it was before. usabl does not follow
  those files. A story under `uiFileGlobs` is a UI file, so a fixture it imports is a gap.

**Files usabl cannot place.** Each file in `unresolvedFiles` gets an `unresolved` gap whose ref
is its repository path. The reason says why usabl could not place it, then the fix: add it to the
`files` of a surface in `usabl.config.json`, or add the route that renders it to
`usabl.routes.json` with an `entryFile` that imports it. Any import usabl could not follow on the
way comes last, as discovery detail, in three labelled groups: the imports on the screens' paths
that may load the file (one whose last segment names it, or a glob, dynamic, or `require.context`
load that covers it; the route graph does not record `baseUrl` or bare loads), then the file's own
imports, then every other import on the screens' paths, labelled as imports of other files that
may still load this one. The first three entries are printed, in that order, and then the count of
the rest. A test file that is a UI file only because files no route closure reaches import it
gets the note that names those importers in place of the fix. The reason never calls the file
changed, because `usabl baseline` passes every UI file through the same planner. A docs source
gets the docs form of the fix: add it to a
page's `sources` in `usabl.docs.json`, or to its `sharedGlobs`. The common case is a shared file,
such as a layout every route imports through an alias usabl does not resolve. `usabl check` names
the first such file in its gap list and then lists every other one with its reason, sorted.
`usabl baseline` scans every UI file, so it is where these show up first: its refusal on
incomplete coverage, and its `--partial` report, list such files with their reasons, sorted: the
first 20, then the count of the rest, the same bound `usabl check` uses. No page text is printed
in either list, and every line goes through the surface scrubber, because a path or an import in
source can hold credential-shaped text or a forged frame marker.

An import with no extension is probed against a fixed list: `.mjs`, `.js`, `.mts`, `.ts`, `.jsx`,
`.tsx`, `.vue`, and `.svelte`, then the same names as `index` files in a directory. usabl does not
read `resolve.extensions` from the Vite config. When `Widget.vue` and `Widget.tsx` both
exist, a route importing `./Widget` is a possible consumer of either file. usabl opens that
route. It counts the route as affected when a separate import or surface mapping identifies
the changed file. Different alias configurations can also point an import at different paths,
even if only one path exists in the checkout. The file stays unresolved until a known
consumer is found. An explicit file extension or a consistent alias can resolve the import.

An import with an extension loads the file of that name when it exists. When it does not, a
`.js` import is read as the TypeScript file the compiler and the bundler load for it, `.ts` or
`.tsx`, as is `.jsx` for `.tsx`, `.mjs` for `.mts`, and `.cjs` for `.cts`, at every depth of the
graph. So `./Child.js` beside `Child.ts` links `Child.ts`. When both `.ts` and `.tsx` exist, the
import links both and discloses the ambiguity, as above. A name with a dot but no module
extension, such as `./Widget.spec` or `./Button.styles`, loads the file of that exact name when it
exists, and otherwise is probed against the list above like a name with no dot, as the bundler and
the compiler do. So `./Widget.spec` links `Widget.spec.tsx`.

An import with a query or a hash, such as `./styles.css?inline`, `./logo.svg?url`,
`./tests/Widget?raw`, or `./tests/Widget#x`, links the file the path before the first `?` or `#`
names. Vite cuts the path there before it looks it up, so neither is part of the file name. This
holds for relative, alias, and package imports, for a `baseUrl` lookup, for the name an unresolved
import is matched by, for the fixed start of an `import()`, `require()`, or `require.context` built
at run time, and for the entry import `usabl init` reads for a route: `@/tests/Widget?raw` names
`Widget`, and `lodash#x` names the package `lodash`. A `#` as the first character starts a
package.json `imports` specifier, such as `#tests/Widget`, so it is kept, and a later `?` or `#`
still ends the path. A disclosure still quotes the import as written. A `?` or `#` in an
`import.meta.glob` pattern is read as part of the pattern, as above.

A template literal with a `${...}` part inside `import()` is not read as a file name. It is a path
built at run time, recorded as a load usabl cannot follow (see "Test files" above).

An `@/` or `~/` import resolves through the path aliases of the app's configs. usabl finds two
folders on their own: the nearest folder at or above the router file that holds a
`tsconfig.json`, a `tsconfig.app.json`, or a `jsconfig.json`, and the nearest one that holds a
Vite config. Each is the repository root when no folder below it holds one. The tsconfig configs
and the Vite config in those folders give the app's set. When the first folder holds only a
`jsconfig.json`, the nearest folder above it that holds a `tsconfig.json` or a
`tsconfig.app.json` gives one more set, with the app's Vite config. When either folder is below
the root, the root's tsconfig configs and Vite config give one more set, read as they were before
usabl looked in app folders, so aliases are never read from fewer places. The tsconfig configs of
a folder are found as
TypeScript finds them: `tsconfig.json`, or `jsconfig.json` when the folder has no
`tsconfig.json`, then `tsconfig.app.json`, which usabl reads on its own because Vite and Angular
apps keep their `paths` there. Each entry of a config's `references`, a path to a config file or
to a folder whose `tsconfig.json` is read, is read as one more config, right after the config
that lists it, with its own extends chain and its own `references`. As in TypeScript, a path
that does not end with `.json` names a folder, a name with no `./` is still a path, and a config
does not take the `references` of a config it extends. Each config is looked up once, so a
`references` list that comes back to a config already read ends there, and a name that leads to a
config already looked up adds nothing. In a set from a folder above the app's folder, such as the
root of a monorepo that lists every package in `references`, usabl reads that folder's own configs
and only the listed configs whose folder holds the router file. TypeScript applies a listed config
only to the files it includes, so a package beside the app sets no alias the app's files use.

TypeScript compiles each file with the one config that includes it, and it never merges the
configs a folder holds or lists. usabl cannot run the build to learn which config includes a
file, so each tsconfig keeps its own aliases. Within one config, the Vite aliases of its set come
first, in the order the Vite config declares them, because the bundler applies them before
anything else, so a Vite wildcard alias wins over a tsconfig entry for the same prefix. The
config's `paths` fill in the prefixes Vite does not set. An import resolves through each config of
each set that maps it, and every file found is linked. When the configs lead it to more than one
file, coverage discloses it in `discoveryNotes`, printed as discovery notes that do not block.
When the other configs lead it to no file, the plan is the same as with one config, and there is
no note. A tsconfig
`extends` chain is followed the way TypeScript follows it, nearest config first: `paths` comes
whole from the nearest config that sets it, and its targets are read from the nearest `baseUrl`,
or from the config that sets `paths` when no config sets one. A relative extends, one that starts
with `./` or `../`, with a backslash read as a slash, is tried as written and then with `.json`
added. A `paths` target or a `baseUrl` that starts with `${configDir}` is read from the folder of
the config usabl started from, as TypeScript 5.5 and later read it. A `paths` entry with no
wildcard, such as `"@/theme": ["src/styles/theme.ts"]`, maps that one specifier, and among the
tsconfig entries it matches before a wildcard. A `tsconfig.json`, `tsconfig.app.json`, or
`jsconfig.json`, each config a `references` entry names, and each config in their extends chains,
is read as the compiler reads it: decoded
as UTF-8, or as UTF-16 when it starts with a UTF-16 byte order mark (except a file reached
through a symbolic link, and any file in a run where `usabl.routes.json` or `usabl.docs.json`
differs from the trusted ref, as when a pull request adds a route, which are decoded as UTF-8
only), and read as JSON with line
comments, block comments, and trailing commas. A line comment ends at any line break TypeScript
knows, U+2028 and U+2029 included. Every space TypeScript skips counts as a space, such as a
no-break space, a form feed, or a byte order mark. Strings take TypeScript's escapes, such as
`\x41`, and numbers take its forms, such as `0x1F` or `1_000`. An empty file, or one that holds
only comments, reads as an empty object.

An error in a committed config that the team can fix gives a `not-covered` gap that names the
config, in a run that holds a changed UI file, so the run ends `not_covered`. That is:

- a config that does not parse, or whose root is not an object;
- an extends that comes back to a config already in its chain, is an empty string, is not a
  string, or names something usabl cannot open as a file: a link that loops, a link to a device,
  or a name with a NUL character;
- a `references` that is not a list, an entry that is not an object, such as a number or a
  string, an entry that is `null`, and a `path` that names something usabl cannot open as a file,
  as above. A `references` of `null` is no references, and an entry that is an object with no
  `path` string names no config and is skipped, as in TypeScript;
- a `tsconfig.json`, `jsconfig.json`, or `tsconfig.app.json` that is there but that usabl cannot
  open as a file, such as a link that loops or a link to a device. usabl reads it with the same
  guard as an extends target, and the gap says to fix that file. A config usabl failed to open is
  not opened again for that folder, so one such file gives one gap. When a `references` entry
  reaches it first, the gap is on the config that lists it and names it. Otherwise the gap is on
  the file itself.

TypeScript reports an error for each of these, with three exceptions. For an extends name that
ends with `.json`, TypeScript does not check that the target is a file: it reads a link to
`/dev/null` as an empty config, with no error. usabl refuses every device, so there it gives a gap
TypeScript does not report. TypeScript reads a top config only when it uses it, for example never
a `tsconfig.app.json` that no config or command names, so it may not report one usabl cannot open.
And a `references` entry that is `null` stops TypeScript with an internal error, not a reported
one. All three exceptions fail closed, and only a committed link or a `null` entry can cause them. usabl may have missed an
alias in such a config, so a screen that reaches a changed file only through it may not be in the
plan, and when another screen reaches the same file, the plan would look complete. The gap is not
narrowed to the imports that look affected, because an alias such as `@app/x` looks like a
package name and its import is not disclosed at all. The gap reason starts with what to fix. A
run with no changed UI file checks every screen for a dependency change, so there the file is a
discovery note.

When usabl cannot follow an extends or a `references` entry for a reason the team cannot fix in a
committed file, it does not guess and it does not block. A run that changes a UI file checks every
screen, every route and every surface, as a dependency change does, and a discovery note names
the config and what usabl did not follow. That is:

- an extends target that does not exist, and a `references` entry whose config does not exist.
  When a `.gitignore` names a folder above that config, the note says a setup step, such as the
  framework's, usually writes it. usabl reads only the plain lines of a `.gitignore`, with no
  wildcard or escape, where a line that starts with `!` takes a name back, and it checks at most
  the first 16 folders of the config's path, from the repository root. This changes only what the
  note says, never the plan;
- an extends that names a package, such as `@tsconfig/node20` or
  `@vue/tsconfig/tsconfig.dom.json`, or any other name that does not start with `./` or `../`.
  TypeScript reads it through `node_modules`, which usabl does not read, installed or not;
- a `references` path into `node_modules`, installed or not. It is there only after an install,
  which the CI gate's judge never runs;
- an extends or a `references` path that leads outside the repository, or a full path such as
  `/etc/tsconfig.json`;
- a config past the tenth in one extends chain, the extends names past the fiftieth in one chain,
  the configs past the fiftieth that the `references` of one folder's configs lead to, and the
  `references` entries past the thousandth in one folder. A name that leads to a config already
  looked up is not counted toward the fifty, so a monorepo whose packages list each other is read
  in full.

A note names a config that usabl did not follow only as the config writes it, in quotes, never as
the path usabl builds from it. Building the path joins slashes, so a URL with a user name and
password in it would no longer be in the form the scrub reads.

The note says first why every screen is checked and that it costs scan time, then names at most
three things usabl did not follow in a config, and counts the rest.

Some frameworks keep their path aliases in a config they write in their setup step, such as
`svelte-kit sync` or `nuxt prepare`, into a folder their `.gitignore` names:

- SvelteKit: `tsconfig.json`, or `jsconfig.json` in a JavaScript project, extends
  `./.svelte-kit/tsconfig.json`, which sets `$lib`;
- Nuxt 3: `tsconfig.json` extends `./.nuxt/tsconfig.json`, which sets `~/` and `@/`;
- Nuxt 4: the root `tsconfig.json` sets `"files": []` and lists `./.nuxt/tsconfig.app.json`,
  `./.nuxt/tsconfig.server.json`, `./.nuxt/tsconfig.shared.json`, and
  `./.nuxt/tsconfig.node.json` in `references`. The first sets `~/` and `@/`.

The CI gate's judge reads the head as data and never runs that step, so in CI every pull request
of such an app that changes a UI file checks every screen. A local run after the step plans only
the screens the change reaches through the imports usabl follows. Checking every screen leaves no
screen out, so it cannot give a wrong pass. It costs scan time, and the note says so. A changed
UI file that no screen reaches through an import usabl read is still an `unresolved` gap. An app
that sets `@/` in a `jsconfig.json` it commits, as a Vue CLI app does, has that alias read, so a
screen that reaches a changed file through it is planned.

Only an `@/` or `~/` import is followed through the path aliases in the plan, even when usabl read
the config that sets them. An import through any other alias, such as SvelteKit's `$lib/x` or
`@app/x`, is read as a package name: it is not followed and not disclosed. When no screen reaches
a changed file, that file is an `unresolved` gap. When another screen reaches it, a screen that
reaches the file only through such an alias can be left out of the plan while the run ends
`verified`. An extension outside the list, such as `.web.tsx` added through
`resolve.extensions`, is not disclosed either: it is never probed, so a sibling with that
extension is not seen and the file usabl did find is attributed.

### Nothing to check vs not covered

Coverage answers two different questions.

**Nothing to check** (`coverage.nothingToCheck === true`): no changed file falls in the
app's scan scope, including its runtime dependencies, no changed path looks
quoted, no test-folder file is a gap, no changed file is a dependency change of the app, and no changed file maps to a
documentation page under a `usabl.docs.json` manifest. There was nothing to prove. `Result.verdict` is `null`,
exit 0, and an explicit "nothing to check" message. A backend-only PR, a prose change
with no manifested doc page, and a clean tree with no diff are this path. This is not
`not_covered`. A change to an `.adoc` source that maps to a documentation page is a
docs-profile check, not idle (see below).

**`not_covered`:** UI files changed, and the tool could not identify or exercise what
they touched (unmapped file, unresolved import, screen failed to load, check
incomplete). That blocks. Idle and unmapped must never share a verdict.

If some UI files map and others do not, the run is `not_covered`. Partial proof is
not `verified`.

### Prove what you touch

Only changed files trigger checks. A file you did not touch is not a usabl problem
this PR. Coverage grows as the team works, not as a boil-the-ocean inventory.

### Documented limits

- usabl can follow imports such as `@/components/Card` when it can read the
  alias from the app's TypeScript, JavaScript or Vite configuration.
  The prefix alone does not identify a directory.
- When an import path depends on a value computed at run time, usabl may
  have to check more screens because it cannot identify the file.
- The router reader reports routes it cannot resolve with a file and line
  when it can identify the route. The next section describes what it reads
  and which routes it can miss.

#### Reading routes out of router source

With no `usabl.routes.json`, usabl reads routes from `discovery.routerFile`. It parses the file
with `@babel/parser` (TypeScript and JSX by the file's extension, legacy decorators always, and
Flow types for a `.js` or `.jsx` file that does not parse without them) and walks the syntax tree. It
does not run the file and it does not follow imports. Strings, comments, and regular expressions
are not code in the tree, so a commented-out route, a `>` or `)` inside a string, a regular
expression such as `/[//]/`, and a `createBrowserRouter(` written in a string or a comment are
never read as router code.

**What counts as the router.** Routes are read only from:

- the children of a `<Routes>` or `<Switch>` element, through nested `<Route>` elements,
  fragments, `cond && <Route />`, `a ? <Route /> : <Route />`, arrays, and a `const` in the same
  module that holds JSX;
- the first argument of a real call to `createBrowserRouter`, `createHashRouter`, or
  `createMemoryRouter`: an array of route objects, a `const` that holds one, a spread of such a
  `const`, and nested `children`. A local name for one of these counts too: an import alias such
  as `import { createBrowserRouter as makeRouter }`, a `const` that holds one, and a `const` made
  by a call that takes one, such as `Sentry.wrapCreateBrowserRouterV6(createBrowserRouter)`;
- the argument of `useRoutes`, read the same way as a route object list;
- the JSX passed to `createRoutesFromElements` or `createRoutesFromChildren`;
- a route config array rendered through `map` inside one of the routers above, as in the
  PatternFly seed: `{routes.map(({ path, element }) => <Route path={path} element={element} />)}`.
  The callback must return one element, with no children and no spread, whose `path` is the
  item's `path` (a destructured name or `item.path`). The list must be a `const` array literal in
  the module, reached directly or through `reduce`, `flatMap`, `flat`, or `filter`. Its objects
  are read like data router objects. The callback renders only the items it is given, so nested
  lists under `routes` or `children` are read only when the list passes through `reduce`,
  `flatMap`, or `flat`, which can bring them to the top level. Then an object with only a `label`
  and nested `routes` is a group, and its children keep its parent's path. Otherwise usabl reads
  the top-level objects, leaves the nested ones out, and reports the list as `assumed` (below).

A path object anywhere else in the module is not part of the router and is not read. A `<Route>`
anywhere else is not scanned either, because it may be a decoy, but it is named as an unreadable
entry with its line, because it may be real: the older pattern of a `<Route>` beside a `<Switch>`
for a modal is one example. When the module has `<Route>` elements or `path:` objects but no
router at all, usabl cannot tell which of them are real, so it reads none and reports one
unreadable entry for the whole file.

**What counts as a path.** A path is read when it is a string, a template with no expressions, or
a reference to a `const` in the same module whose value is one of those. A member of a `const`
object counts, such as `ROUTES.home` or `ROUTES['admin'].users`, including an object wrapped in
`as const`, `satisfies`, or `Object.freeze`. A name bound more than once in the module, such as a
module `const` shadowed by a parameter, is not resolved, because telling which binding a
reference means needs scope analysis the reader does not do. An object with a property assigned
or deleted anywhere in the module is not resolved either. A `const` route list or route tree that
is changed in place anywhere in the module, by an index assignment or by `push`, `unshift`,
`splice`, `pop`, `shift`, `fill`, or `copyWithin`, is not read: it is one unreadable entry where
the router uses it, not a partial read. In a route object, a method such as `loader()` or
`action()` is not a path and is skipped. A spread, or a method named `path` or `children`, makes
the route unreadable when it could supply the path or the child routes, that is, unless `path`
and `children` are both written after the last spread. A relative path is joined to its
parent route's path, as React Router does: `settings` under `/app` is `/app/settings`, and an
index route has its parent's path. At the top of a data router, and of a `<Routes>` element that
is the only router in the file, a relative path is relative to `/`. A bare `*` route is the
not-found page, which is not a screen, and is skipped. A path that ends in `*` after other
segments, such as `/app/*`, matches many URLs and usually mounts routes declared in another
file, so it is reported (below) rather than scanned as the literal URL `/app/*`.

**What it assumes.** usabl does not run code, so a route config list that reaches the map through
`reduce`, `flatMap`, `flat`, or `filter` is read as if every route object in it is rendered. So
is a list whose nested relative paths it joins to their parent's path, a plain list whose nested
route objects it left out, and a list rendered through an element that is not `<Route>`, such
as a v5 wrapper inside `<Switch>`. Each such list
is an `assumed` entry with the line of the map call. `usabl init` writes it as a `Review:` note
with the file and line and keeps the routes in the draft. When the code does more than flatten or
select, for example when it rewrites paths, the draft can name URLs the app does not serve, which
is why init asks the operator to check. With no sidecar, nothing has checked the assumption, so
the router fallback reports each `assumed` entry as an `unreadable` entry (below) with its own
reason and an id. The planner still queues the routes it read on a wide-blast change, and records
the entry as a `skipped` gap, so the run is not covered. `usabl drift routes` refuses on it until
the sidecar acknowledges its id.

**What it reports.** A route it finds but cannot read is never dropped. Each one is an
`unreadable` entry with the router file, the line, and the reason: a path it cannot resolve (an
import, an expression, a template with expressions, a `let`), a route that takes its props from a
spread or a computed key, routes built by code (`routes.map(...)`, a function call), an element
among the routes that is not a `<Route>`, a relative path whose base it cannot tell (for
example in a file with more than one router), a path such as `/app/*`, a `<Route>` outside every
router it read, a route list changed in place, a call whose name ends in `Router` that is not one
of the known factories or a name for one, and a wrapper of a known factory that it cannot follow.
A router file that does not parse is one entry for the whole file, with the line and column of
the syntax error, and no routes. So is a file with routes but no router. Then:

- the planner records each entry as a `skipped` coverage gap whenever a wide-blast change would
  have queued the router's routes, so the gate reads the run as not covered. Router routes have
  no entry file, so wide blast is the only way they are scanned, and a run with no wide-blast
  change never depended on them;
- `usabl drift routes` lists each entry with its file, line, and id, and exits 2, because
  neither "no drift" nor a removal can be confirmed. Once the sidecar's author has checked an
  entry by hand, they can acknowledge it in `usabl.routes.json` (below). An acknowledged entry is
  still listed and no longer forces exit 2;
- `usabl init` writes a `Review:` note for each entry with its file and line, because the draft
  sidecar does not list that route and usabl never scans a route the sidecar leaves out.

**Entry files.** `usabl init` attributes an entry file only to a leaf route, one with no child
routes, that sits in a router the module defines. A layout route with children gets no entry
file, because its component also renders on every child's URL, and a change to it must not read
as covered by one screen. The route names what it renders in one of these ways:

- a JSX route's `element={<Name />}`, including JSX passed to `createRoutesFromElements` and
  `createRoutesFromChildren`;
- a route object's `element: <Name />` or `Component: Name`, in a router factory call or in
  `useRoutes`;
- a data router route object's `lazy: () => import('./module')`, which names the module itself.
  The loader must make exactly one dynamic import of a plain string; `.then(...)` and an async
  function that awaits it count;
- a route config item's field that its map callback renders: `element={item.element}` reads the
  item's `element: <Name />`, and `element={<C />}` or `component={component}` reads the item's
  `component: Name`. A field the callback does not render is never read.

`<Suspense>` around one element counts as that element. A lower-case name is an HTML element, not
a component. `Name` must be imported, or be a `const` made by React's `lazy` from one dynamic
import, such as `const Reports = React.lazy(() => import('./pages/Reports'))`. A relative
specifier is resolved from the router file. Any other is resolved only through a tsconfig
`paths` entry or a Vite `resolve.alias` the project configures, such as `@app/*` to `src/app/*`;
a package import resolves to nothing. When two sources for one path name different components
or modules, neither is attributed.

An import is tried the way bundlers try it. A written `.js` names `.js`, `.ts`, or `.tsx`, the
TypeScript ESM style; `.jsx` names `.jsx` or `.tsx`; `.mjs` names `.mjs` or `.mts`; `.cjs` names
`.cjs` or `.cts`. An import without an extension is tried as `.tsx`, `.ts`, `.jsx`, and `.js`,
and then as a directory's `index` file with the same extensions. A file always wins over a
directory index. When more than one file matches at the same step, the route gets no entry file
and a `Review:` note names every candidate, sorted, because the bundler's pick depends on an
extension order init cannot read. Every route init cannot attribute is named in a `Review:` note
with the router file and the line of its path.

**What it still does not see.** These leave no gap, so check for them:

- routes kept in another module, such as an imported route array. The router file's reference
  to it is reported, but the routes inside are not read;
- file-system routers, such as Next.js `app/` and `pages/` folders. There is no router file to
  read;
- a descendant `<Routes>` element in another file, which only exists at run time;
- a router file with no router and nothing route-shaped: no `<Routes>`, no router call, no
  `<Route>`, and no `path:` object. It reads as no routes, the same as a missing router file;
- a router factory with a name that does not end in `Router` and that is not an alias or a
  wrapper of a known factory, such as `makeApp([...])`. Its routes are not read and not named;
- an object or a route list changed by passing it to a function, such as
  `Object.assign(ROUTES, extra)` or `addRoutes(routes)`. Only assignment, `delete`, and the array
  methods listed above are noticed.

**Acknowledging an entry in drift.** A common router has entries usabl cannot read, such as a
`/app/*` route, a guard element like `<RequireAuth>` among the routes, or routes built with
`map`, so `usabl drift routes` would refuse on every run. Each entry that is one declaration
carries an `id`: a 12-character hash of that declaration's source text and the reason. It stays
the same when other lines move and changes when the declaration changes. To acknowledge entries,
list them in the sidecar:

```json
{
  "routes": [ ... ],
  "acknowledgedUnreadable": [{ "file": "src/App.tsx", "id": "3f2a9c1b0d4e" }]
}
```

Only `usabl drift routes` reads this list. Coverage planning never does, because with a sidecar
present it does not read the router at all. A whole-file entry (a router file that does not
parse, or one with routes but no router) has no id and is never acknowledged. An acknowledgement
that matches nothing is listed so it can be removed. `usabl.routes.json` is a guarded file, so
adding an acknowledgement needs the same owner review as adding a route.

What an operator can do. Write the routes into `usabl.routes.json`. An authored sidecar takes
precedence over router-source discovery, so the manifest is exactly what that file says and none
of this applies. `usabl init` drafts the sidecar with this same reader, so read the draft and its
`Review:` notes against the router before merging it, and add any route it names.

#### Limits of detecting that a screen was not reached signed in

A scan of a login-gated application can be handed the application's sign-in experience instead of
the screen it asked for, and score it as that screen. Measured on a real application with an
expired session: usabl filed the sign-in page's barriers under the requested screen ids, disclosed
nothing, and reported all twenty-nine barriers on the committed evidence floor as resolved. The
run was red only because that page carried barriers of its own; a clean one would have returned
pass, with a run record, and a claim that the accepted debt was gone.

That application never leaves the requested address. It renders a blank shell for over five
seconds, then swaps a login form in at the same URL, so neither the address nor the presence of a
password field is reliable on its own. Its own API calls to identity endpoints answer 401.

Two layers now stand against this, and neither closes the hole completely.

**Where the session comes from.** In order: a storage state path a library caller passes, then the
file the `USABL_STORAGE_STATE` environment variable names, then the file `usabl session` saved at
`.usabl/session/storage-state.json`, when it exists. `buildDeps` resolves it, so the CLI, the dev
overlay, and the Stop hook all use the same one. `usabl session` opens a headed Chromium at the
origin of `appBaseUrl` (never its path or query), waits for the person to press Enter or close the
tab, and saves the Playwright storage state. It refuses with exit 2 before the browser opens, and
again right before the write, unless git ignores the path, and the refusal names the line to add to
`.gitignore` (`.usabl/`) or, for a tracked file, `git rm --cached`. The folder is made 0700 and the
file 0600, written to a temporary name and renamed. It saves nothing, and says so, when the browser
quits before usabl can read the session or the browser holds no cookies and no site storage. That
browser follows `browserSandbox` as a scan does (section 22). It prints only the path and how many cookies and sites the file holds. A run uses the saved file only
when git ignores it: a file git tracks or would commit stops the run with no verdict (exit 4) and
the fix. So does a file usabl cannot read, and one git gives no answer about, such as a file in a
submodule at `.usabl` or `.usabl/session`. A file git tracks under a name in another letter case, such as
`.USABL/session/storage-state.json`, counts as tracked on a file system that ignores letter case. This
holds for a run, for `usabl session`, and for doctor. The step is then `git rm --cached` with `:(icase)`,
because git finds nothing under the usual name. For a name that step does not match, such as one below a
package folder whose own name differs in letter case, the message says to list the names from the top
folder of the repository and remove that one there. usabl keeps the session in real folders. So a file or
a symbolic link at `.usabl` or `.usabl/session` stops the run too, whoever made it, wherever the link
leads, and whether or not a session is behind it. A link at the session file itself that leads nowhere
stops the run the same way. usabl uses a saved session only when it is the person's own, and it never
reads something else in its place as no session: git may delete an ignored file or folder to put a
committed one there, with no message. usabl asks this before it reads the session, and does not ask git,
because git's index does not always hold what is there. The message names the path, and says to remove
what is there and to run `usabl session` again. A link at the session file that leads to a real session
file, and that git ignores, is used.

The Stop hook refuses the same things. A check with no session says nothing about a screen that needs a
sign-in, so the stop loads no page, uses and saves no run record, and blocks once (section 11.2). It refuses
them with the `CI` variable set too, where `usabl check` goes on, and it also refuses any saved session in
CI. With nothing at the path, every run scans signed out.

**A session file git tracks that the variable names.** A file no repository tracks is used as it is, and so
is one that only an unrelated repository tracks. A file this repository tracks, in the index or in HEAD, is used only when it
is the same as at the base: the trusted ref when the run has one, and otherwise the commit where the branch
checked out in that working tree left the default branch git records for origin. So a team can commit a test
session on purpose. The same holds in every working tree of the repository, for each link git tracks on the
path, and for a name in another letter case on a file system that ignores letter case.

The bytes compared are the bytes the run signs in with, line endings aside. A git LFS file is compared by the
content its pointer names. usabl runs no git filter, so it refuses a file whose bytes on disk come from any
other filter. It compares only the files of this repository. A file tracked in a repository inside this one,
or in a repository this one is a submodule of, is refused. A file an unrelated repository tracks is used as
it is.

When a file is refused, the run stops with no verdict (exit 4), and the Stop hook blocks once. The message
gives the cause: the file differs, a git filter is set for it, there is no base, another repository tracks
it, or git gave no clear answer. Each is fixed text and prints no path. A trusted ref git cannot read ends
the run with the same message as any other run with that ref. `src/deps/session-source.ts` holds the rule,
`src/deps/session-base.ts` finds the base, and every command that signs in follows them.

Two limits remain. usabl sees only what is at the path now: when git deleted a saved session and nothing
is in its place, the run scans signed out, as when nobody saved one. And when git does not track a session
file, or a link to one, usabl reads it as the person's own, also when it came with a branch.

The saved file is never loaded when a trusted ref is set or in CI (the `CI` variable),
because there the code under review can write it and ignore it; only `USABL_STORAGE_STATE` signs
in, and the run says once on stderr that it skipped the file. A saved file other users can read
is used, with a warning on stderr that names `chmod 600`. `buildDeps` reads the session file once,
the one a library caller passes included, and every browser context gets the parsed contents,
never the path. So Playwright does not read the file again for each page, and a file changed after
usabl read it never reaches a context. A path a library caller passes that cannot be read, or that
is not JSON, stops the run, and the message names no path.

**Before the browser opens.** When the session file, named by the variable or saved by `usabl session`, is one in which every cookie carries
an expiry, every one of those is already past, no origin holds local storage or IndexedDB, and
there are no stored credentials, there is nothing left in it that could authenticate. The run stops
with no verdict (exit 4). The bar is deliberately "nothing here could possibly work" rather than
"probably dead": one session cookie, one undated cookie, one IndexedDB entry, one local storage
entry, or one virtual authenticator credential means the file cannot be judged and is not refused.
Playwright restores all four of those stores, so any of them could be carrying the session. A
missed dead session is caught below; a false refusal has no backstop.

**At scan time.** Three rules, each producing a `not-covered` coverage gap on that screen. A gapped
screen contributes no findings, records no keyboard walk, and is excluded from the cleanly-scanned
set the gate is given, so no floored barrier on it can be reported as resolved.

- **Rule A, refused data requests.** A storage state is configured and at least one of the page's
  own `fetch` or XHR requests to the application's own hostname had answered 401 at either of two
  reads: the first when readiness settles, the second after the walk, the checks, the source
  attachment, and the reachability measurement have run. A refusal that arrives after the second
  read is not seen. This is the primary signal, because it needs nothing from the address or the
  DOM. Two reads, not one: readiness needs four equal DOM counts 500 ms apart plus 500 ms of
  network quiet, so a stable shell settles in about 1.5 s, and an application that sends its
  identity request later than that has sent nothing yet. Measured with the real adapter, a page
  fetching its identity endpoint at three seconds recorded nothing at the first read. The second read deliberately includes traffic the
  providers caused, because a request a provider click triggered is still the application answering
  this session. 401 only; 403 means authenticated and not permitted, which a correct signed-in scan
  can legitimately meet.

  One thing stands a refusal down, a token refresh, and it takes all of these together:

  - The screen's readiness signal (below) declares a `response` path. A selector on its own, which
    is what the string form of `reachedWhen` is, never stands Rule A down. That is the behaviour
    from before recovery was read at all.
  - That path was answered with a 2xx that is not an HTML page, by a request sent before the walk
    began, at an address that was never refused in this record.
  - A declared selector did not fail when the page settled.
  - The last answer the page recorded for each refused address was a 2xx that is not an HTML page.

  The address is compared without its fragment and with its query, so a retry with a different
  query does not count, and a success on a different address, such as the refresh call itself,
  never recovers a refusal. No one fact is enough. A 401 followed by a 200 can be an application
  that dropped its stale token and was answered as an anonymous visitor. The "never refused" part
  stops one 200 from doing two jobs: a wall that refuses `/api/users?page=1` and then answers the
  anonymous retry of that same address would otherwise hold a `/api/users` signal and recover the
  refusal with the same answer. So on a screen with no response path, a refusal followed by a
  success is still a gap, exactly as before.

  What this still cannot catch: an application that answers an anonymous visitor with a 2xx, not
  HTML, both on the refused address and on the declared data path. To usabl that reads the same as
  a token refresh. Pick a response path that only a signed-in session can get a success from.

  The host match. A refused request counts when its hostname equals the `appBaseUrl` hostname, or
  ends with a dot followed by it, regardless of scheme and port. So `api.example.com` counts for
  `example.com` and `notexample.com` does not. Comparing origins instead was too narrow in three
  ways that all happen in practice, and each was measured flowing through a real run to a
  run record with a paid-down entry: a different port, a different scheme, and an API subdomain. When
  `appBaseUrl` does not parse there is no hostname to compare against, and then every
  page-initiated 401 counts. That is deliberate: a base URL usabl cannot read is a configuration it
  cannot reason about, and `not_covered` is the honest outcome where counting nothing would hand
  back a verdict.
- **Rule B, a password field anywhere.** A storage state is configured and a password input exists
  anywhere in the page, in any frame or inside an open shadow root. The address is not consulted.
  Overridden by `reachedWhen`: when the surface declares a readiness signal and every part of it
  holds at the time of the check, this rule does not fire. A change-password screen, or a settings
  page with a re-authentication prompt, is exactly the case the override exists for.
- **Rule C, redirected to a sign-in page.** The browser ended on a different address than the one
  requested and that page carries a password input. This applies whether or not a storage state was
  configured, because a redirect to a sign-in page is the wrong page either way.

**After the checks, the address again.** Rules A to C judge how the page loaded, so the address and
the password count they read are taken once, when readiness settles. The keyboard walk and the
providers press keys and click, and a click can navigate, so a later read could not tell what the
application did on load from what usabl did to it afterwards. A page can still leave its screen
after load: a focus handler navigates, or an auth timer sends it to a sign-in page with no refused
identity request. The checks then measure the other page. Its accessibility barriers would be
reported against the screen, or a clean other page would show a pass though the screen was
never checked. So the CLI reads the address again and compares it with the address the page
reported at load. This read runs on every screen, with or without a `reachedWhen` selector,
because a selector that a shared header or shell matches is on the other page too. A redirect the
application ran on load to its own canonical address is not a move, because the comparison is with
the address at load, not the configured one.

**When it is read.** At the read point: after the keyboard walk and every other provider, right
before the first provider that may move the page on purpose and that applies to this screen. Those
are the flows and voice contracts, the providers marked `navigatesOnPurpose`. They run after every
other provider, the PatternFly probes included. The probes click and press Escape but never mean
to leave the page, so a move while they run, such as a sign-in timer that fires then, is leaving
the screen. A flow or contract written for another screen still runs and reports nothing, so it
does not move the read point. A flow may move the route on purpose, and its own rules judge that:
a flow step that changes the path is already a `navigated` gap, and the silent change rule reads
each step. So a move after the read point does not drop what was measured on the screen before it.
When no flow or voice contract runs on this screen, the read point is the very end of the scan,
next to the second Rule A read, after the row and source reads and the readiness measure. There is
no whole-screen read at the end when a flow or voice contract ran: it could not tell an intended
move from a timer, and any gap it raised would make the whole screen not covered. The gap names the
read point it used: right before a named flow or contract, or at the end of the scan.

**The readiness selector at the same point.** A `reachedWhen` selector is measured at the read
point too, so a flow that moves the route on purpose and leaves the screen's own content behind
does not make the whole screen unseen. For the whole screen, the selector has to hold before the
walk and at the read point. The response part keeps its rule: it counts only requests sent before
the walk, read at the end.

**Later flows.** Before each later flow or voice contract that applies to this screen, the address
is read again and compared with the address at the read point, by the same rule, and the selector
is measured again. Once a read shows the page left that route, or the selector that held at the
read point matches nothing, every remaining flow and contract is skipped, each with a `not-covered`
gap that names it and the flow or contract that ran before the change, both by their requirement
id. A later flow would otherwise check its requirement on a page an earlier flow moved to and count
it for this screen. The findings and gaps taken before the change stay. To check both, end the
first flow on the route and the content it started on, or give the later requirement its own
screen. A flow that moves away and comes back within its own run is not seen, so the next flow
runs.

**The last flow.** When a flow or voice contract ran, the selector is measured again at the end of
the scan. When it held at the read point and matches nothing at the end, the last flow or contract
that ran gets a `not-covered` gap that names it and the selector, and its own drafts are dropped:
its result may come from a page that is not this screen, such as a sign-in form swapped in at the
same address. Every draft taken before it stays. The cost, and a gate effect: on a screen with a
selector only it has, a last flow that leaves the selector unmatched cannot verify, whether it
moves the route on purpose or only removes that content, such as a flow that empties a table. It
gets the gap. Point `reachedWhen` at content the flow does not remove, end the flow on the route
and the content it started on, or check its requirement on the screen it moves to.

**What it does.** When the two addresses name different screens, or an address cannot be read, the
screen is a `not-covered` gap. The gap names both addresses: origin, path, and the route of a hash
route, without credentials, query, or any other fragment. When those printed parts are equal, it
says the addresses differ only in a part that is not shown. An address the page reported that does
not parse is said to be unreadable, not a move. The gap says what to do: sign in again if a session
expired; find the script that navigates on focus or on a timer; for an app that routes with the
query or a plain fragment, configure the screen's `url` with that part; and remove a plain anchor
that is not a route from the `url`. The drafts, the keyboard stops, the applicability, the notes,
and every gap from the checks go, as they do for a late refusal. A refusal found at the late Rule A
read is reported instead, because it names an endpoint.

The comparison is its own rule, used for this read and for `checkPage`'s read after the checks.
The landing rules, and `checkPage`'s read before the checks, keep `sameScreenPath`.

- The origin (scheme, host, and port) always counts. Both addresses come from the same browser in
  the same scan, so the origin changes only when the page moved, for example to an SSO portal at
  its root or to a `www.` home page, which have the same path as the app root.
- The path, with one trailing slash removed, always counts. A change of path is leaving the
  screen.
- The query counts only when the screen's configured `url` has one, such as
  `/admin.php?page=clusters`. That app routes with the query, so on that screen any change to the
  query is leaving, compared as written. The query is never printed. Without a query in the
  configured `url`, the query is a filter or a page number and never counts.
- A fragment counts only when it names a route. A fragment that starts with `#/` or `#!` is a hash
  route and is read like a path: the part before its own `?` or a second `#`, with one trailing
  slash removed, so `#/clusters#tab-2` is `#/clusters`. A change to it is leaving the screen, and so
  is gaining or losing one. A plain fragment, such as `#tab-2` or `#section`, is a place on the page
  that a tab panel or an anchor sets. Gaining, losing, or changing one is not leaving.
- The exception: when the screen's configured `url` has a plain fragment, such as `/app#clusters`,
  that app routes with plain fragments, so on that screen any change to the fragment is leaving. A
  `url` with an anchor that is not a route, such as `/docs#install`, then makes a tab panel's
  `#tab-2` a gap, so take the anchor out of the `url`.
- When the address could not be read at load either, nothing confirms the checks ran on the
  screen, so the screen is the same gap. That is the safe direction. The real browser reports the
  committed address of every open page, so a real scan never meets it; only a broken page does.

What this read does not catch:

- a screen configured without a fragment, in an app that routes with plain fragments, that moves
  from `/app` to `/app#login`. The read counts the fragment as a place on the page;
- a screen configured without a query, in an app that routes with the query, that moves from
  `/admin.php?page=clusters` to `/admin.php?page=login`;
- a page that leaves its screen and comes back to the same address before the read;
- a page that changes its content without changing its address;
- a move made by the last flow or voice contract that runs on the screen, or by a timer that fires
  while it runs, unless the screen's `reachedWhen` selector is gone at the end (see "The last
  flow"). The flow's own rules see a flow step's path change; nothing here sees the rest;
- a flow that moves away and comes back within its own run.

For the first two, configure the screen's `url` with its query or fragment. For the first four, a
`reachedWhen` selector that the other page lacks is measured again at the read point, and one that
did not hold at both moments makes the screen a gap in `coverage/unseen.ts`. For the fifth, the
same selector gaps the last flow, as above.

`checkPage` reads its address after the checks with the same `stayedOnScreen` rule, against the
address the page reported when it passed the check before the checks, with the expected address in
the place of the configured `url`. When the screen has no `reachedWhen` selector that is measured
again after the checks, it also keeps its earlier rule, `sameScreenPath` against the expected
address, which compares the whole fragment, so on such a screen it is never weaker than before.
With a selector, a plain fragment route move is left to the selector, as in the CLI. See "The page's
address" under `checkPage` (section 11) for what each case gives. `checkPage` output drops every
fragment and query from the addresses it prints, so a move in a hash route or a query prints two
equal addresses, and the gap says they differ in a part that is not shown.

The two session rules require a configured storage state because only that is an assertion that the
run is signed in. Without it a 401 and a login form are ordinary things for a signed-out visitor to
meet, and firing on them would turn every deliberate signed-out scan into a gap.

**The operator chooses the readiness signal.** On a page with script markup, a
selector must match a visible element outside navigation. The document root,
body and hidden placeholders do not count. A container such as a div or section
that reserves space for the app needs rendered text, a visible control or media,
or an open shadow root. Prefer a specific control over its container.
These checks cannot tell whether the operator chose a unique marker. A persistent heading or footer can still
appear on a sign-in page and let Rule B pass the wrong page.

That is also why the override does not extend to Rule A. A same-host 401 with a configured session
is the application itself saying the session was refused, which is stronger evidence than any
selector an operator wrote. Only the application later answering that same address stands it down,
and only with the signal held.

**Scripted app screens.** The CLI and `checkPage` require a `reachedWhen` signal
when they detect scripts on an app screen. A missing signal or an unreadable
script check produces a coverage gap with ref `readiness:<screenId>`. The scan
keeps no findings from that screen. The docs profile and static pages can run
without a signal. A configured signal still applies to them.

Use a selector for content that appears only after the screen finishes loading.
For example, use `#orders-table, #orders-empty` if the orders screen shows one
of those elements after its request completes. A link in shared navigation, an
early heading or a permanent container cannot show that the orders loaded.
For a standalone Playwright page, use
`await checkPage(page, { reachedWhen: '#orders-table, #orders-empty' })`.
When you pass a `screenId`, its configured signal takes precedence over that option.

**The readiness signal.** `reachedWhen` on a surface is positive evidence that the screen really
rendered. It is general: it answers "did this screen render", not "is the session alive", so it
applies with or without a configured storage state. It takes one of two shapes:

```json
"reachedWhen": "table#users"
```

```json
"reachedWhen": { "selector": "table#users", "response": "/api/users" }
```

The string is a CSS selector on its own. The object declares a `selector`, a `response`, or both,
and every part it declares has to hold.

- `selector` holds when it matches at least one element in the rendered page. A selector the
  browser rejects matches nothing, so it does not hold.
- `response` is a URL path. It holds when one of the page's own `fetch` or XHR requests to the
  application's own host answered with a status from 200 to 299, and the request path is that path
  or continues it after a slash. The host match is the one Rule A uses: the `appBaseUrl` hostname
  or a subdomain of it, on any scheme and port. The query string is never compared. So `/api/users`
  holds for `/api/users?page=2` and `/api/users/42`, and not for `/api/users-archive`. A document,
  stylesheet, image, font, or script response never counts, because an authentication wall answers
  200 to those too. When `appBaseUrl` cannot be read, nothing counts. The config loader refuses a
  `response` that does not start with one slash, that starts with two, that is `/` alone (every
  data request on the host would satisfy it), or that carries a query, a fragment, whitespace, a
  control character, a backslash, or a `.` or `..` segment, plain or percent-encoded. URL parsing
  reads a backslash as a slash, resolves dot segments, and strips a trailing control character, so
  each of those is compared as a different path from the one written, and most of them as `/`. It
  also refuses any path that URL parsing turns into `/`. The message does not repeat the value. It
  refuses an unknown key in the object, so a misspelled part is not silently dropped.
- Two more things decide whether an answer counts toward `response`. An answer whose
  `Content-Type` is `text/html` or `application/xhtml+xml`, with any parameters and in any case,
  never counts: a sign-in page, an SSO or proxy login, and a development server's history
  fallback all answer a data call with an HTML page and a 200. An API that really answers with
  HTML therefore never satisfies the signal, and the screen becomes a gap, which is the safe
  direction. An answer with no `Content-Type` counts. And only a request sent before the walk
  began counts. usabl marks that moment just before the first key press, so traffic a key press
  or a check caused never counts. A redirected request is dated by the request that started the
  chain.

**Readiness waits for service workers.** A service worker's requests are reported on the browser
context, not on the page, and its install and activation steps only through the browser's
debugging protocol. Content that waits for `navigator.serviceWorker.ready` mounts only after those
steps finish, and they can wait on a fetch. So the network counts as quiet only when the page's
own requests and its service workers' requests have all finished or failed, and no worker is
installing, waiting, or activating, or starting its script. A worker whose script was never
fetched, or failed to fetch, does not count, because the browser reports nothing more about it.
Measured through a real browser against a page whose button with no accessible name mounts only
after a worker's install step waits 20 seconds on a fetch: before, readiness read the page as
quiet and the shell was walked and checked with no finding and no gap; now readiness waits and
the button is reported. When the worker does not finish inside `readyTimeoutMs`, readiness runs
out on a busy network, and the screen is a `not-covered` gap whose reason names the service
worker request or install still running. A browser that cannot report its workers fails the open,
which is also a gap.

**Readiness waits for the selector.** A page can mount a small shell, do nothing at all for a
while (no request in flight and no change to the DOM), and only then fetch and mount its real
content. During that pause the DOM and network can both be quiet. This is why a
scripted app screen without a signal gets a gap. When a surface declares a `reachedWhen`
selector, readiness does not stop at the first moment the page is still and quiet. It checks the
selector at each such moment and keeps waiting until it matches at one of them, for at most
`signalTimeoutMs` (15000 by default) counted from the first moment the page settled, and always
inside `readyTimeoutMs`. The cap never restarts, and it is checked on every pass whether or not the
page has settled since, so a page that keeps changing cannot stretch it.
A match only ends the wait when the page reads the same after the check as before it: the same
element count, with the network still quiet. Checking the selector takes several reads of the live
page, and a page can mount its content during them. Then the moment the check started from was not
the page the selector matched on, so readiness keeps waiting, inside the same cap and budget, until
the page holds still again. Measured through a real browser against a page whose table mounts
during that check and, in the same task, sends a request that later mounts a button with no
accessible name: ending the wait on that match walked and checked the page before the button
existed, and the screen came out clean with no gap.
Readiness stops waiting early when the page is plainly not this screen, by the rules above (a
refused data request under a configured session, a password field with no signal that holds, or a
redirect to a sign-in page), so those gaps cost no more than before.

When the cap runs out before the selector matched at a settled moment, the screen is not walked and
not checked. It ends as a `not-covered` gap that names the selector and the cap and says to raise
`signalTimeoutMs` if the screen needs longer. The wait reports how it ended, and that outcome
decides, not a second read of the selector: an element can appear after the cap ran out on a page
that is still changing, and walking that page would grade something that had not settled. The cap
running out while the page is still changing is the same gap, never the `readyTimeoutMs` error.

Only the selector can end the wait. A response stays seen once its answer arrived, so it cannot tell
the screen's content from a page that replaced it a moment later. Measured through a real browser
against a page that pauses three seconds, fetches its data (200, JSON), mounts its table, and 800 ms
later replaces itself with a magic-link sign-in form: waiting on the response would end the wait
when the sign-in form settled, and the walk and the checks would grade the sign-in form as the
screen. So a screen that declares only a `response` waits exactly as a screen with no signal does.
What changed for it is when the response must arrive. Before this, both parts were read once, after
the walk and the checks, so a request sent before the walk and answered during it counted. Now a
declared response must have arrived before the walk began, and one that arrives during the walk
makes the screen a gap, because the screen's data was not there when the walk and the checks began.
After a pause long enough to end readiness, the screen's data request is sent after the walk began,
it never counts, and the screen is a gap. That is the honest outcome, and the fix is to add a
selector. That sign-in form page is a gap with a response alone, and a gap with a selector once the
cap runs out.

Measured through a real browser against a shell with one link that pauses for 1.5, 1.8, 2.1, and
4.0 seconds before it mounts its content: with a selector declared, the walk and the checks ran on
the content in all four cases. Before this, the 1.5 second pause was graded on the content and the
three longer ones ended as gaps, because the content arrived after the scan. With only a response
declared, the 1.5 second pause is graded on the content and the longer ones are gaps.

Both parts are then measured twice: once just before the walk, after that wait, and once after the
walk and the checks, while the page is still open. A part holds only if it held both times. The
walk and the checks are only evidence about the screen if its content was there when they began, so
a selector that first matches during them, because the content arrived late or a check opened it,
does not count, and neither does a response whose answer first arrived during them. The second
measurement catches a walk that navigated away from the screen. A part that does not hold marks the
screen unseen: its findings and applicability are dropped and it gets a `not-covered` gap that names
the selector or the path. The same signal, measured when the page settles and before usabl touches
it, is what overrides Rule B and what lets a recovered refusal stand under Rule A.

The cost is time, and only on a screen whose selector does not match: a sign-in page the session
rules cannot see, or a selector that names the wrong element. Such a screen now spends the signal
cap after it first settles before it ends as a gap. Measured through a real browser with the default
cap, a page whose selector never matched ended after about 17.1 seconds with no walk. Before, it
settled in about 1.5 seconds and ended as the same gap after a walk and the checks. A screen whose
selector matches pays nothing extra.

**Earlier runs without a signal.** Before usabl required a readiness signal for
scripted app screens, the browser checked the loading screen during pauses of
1.8, 2.1 and 4.0 seconds. None of those runs reported a gap. Raising
`readyTimeoutMs` could not help because the loading screen had already settled.
Since 0.3.0, a scripted app screen without a signal leaves a coverage gap.
Choose a `reachedWhen` signal that only the intended screen can satisfy.

`usabl init` recommends a signal for every surface it drafts when the application looks
login-gated: when `USABL_STORAGE_STATE` is set while init runs, when `usabl session` has saved a
session (init checks only that the file exists), or when a discovered route has a
sign-in path segment such as `login`, `sign-in`, `logout`, `auth`, or `sso`. It writes none itself,
because only the operator knows what each screen shows, and a guessed selector that a sign-in page
also matches would read as proof.

**What the signal catches.** Measured through a real browser against three sign-in pages served at
the address the scan asked for: a passkey prompt with one button, a magic-link form, and an
authentication wall that answers 200 to every request under it, including its own status call.
None makes a refused request and none has a password field, so the three rules say nothing, and
each has a real control to focus, so the body-only floor says nothing either. Each is scored as the
screen when the surface declares no signal. If the evidence floor holds barriers for that screen,
the run claims none of them fixed and shows a notice that names the screen (see "Absent is a fix
only with evidence" in section 9), but the verdict does not change. Each is a gap when the surface declares a selector for
the screen's own table, and each is a gap when it declares the screen's own data path, because
none of them renders that table or asks for that data. The same signal holds on the real screen.

**What is still not caught.** Without a signal: a server-rendered sign-in page that makes no API
calls and carries no password input (a passkey prompt, a magic-link page, an email-first identity
provider, a consent screen); an authentication wall that answers 200 to every request and renders a
branded landing page; a password field inside a closed shadow root or a cross-origin frame; a
sign-in wall whose API lives on an unrelated hostname; a sign-in page served at the very address
that was requested, with no storage state configured. The body-only detector catches only the
subset of these that render nothing focusable.

With a signal, these remain:

- A selector that a sign-in page also matches, per the paragraph above.
- A `response` the wall itself satisfies. If the application shell is public and runs its own
  script, its request for the screen's data reaches the wall, and a wall that answers that request
  with a 200 that is not HTML, such as an empty JSON body, satisfies the path. A wall is caught
  when its own page does not request the declared path, or when it answers that path with an HTML
  page. Pair the path with a selector for content that only real data renders.
- Content that mounts in two bursts with a still, quiet pause between them, when the signal names
  content from the first burst. Readiness returns once that content is there, and the walk grades
  the page without the second burst. Name content that only the finished screen has.
- A 401 that arrives after the second read, which is the last observation of the page before it
  is closed, so a response still in flight at that moment is never recorded.

A miss leaves exactly the behaviour that was there before, so none of this manufactures a new false
green of its own. Each rule can also fire on a screen that was genuinely reached: a same-host
endpoint that answers 401 where it means 403, every page-initiated 401 when `appBaseUrl` cannot be
parsed, a refusal the application recovered from on a screen with no `response` path, a signed-in screen
with a password field and no signal that holds, a stale configured URL. A signal that does not hold
on a genuinely reached screen is a gap too: a selector for content that loads only after the
signal cap runs out or only on interaction, a
`response` path whose data comes from a host that is neither the `appBaseUrl` hostname nor a
subdomain of it, which never counts, a `response` path an API answers with HTML, or one the page
requests only after the walk began, such as a poll. The cost of each is a coverage gap, so the run reports `not_covered` rather than a verdict it
should not have minted.

What an operator can do. Declare `reachedWhen` on the surface, naming content only that screen has,
a data request only that screen makes, or both. It is the answer for a screen these heuristics miss,
for a screen Rule B fires on wrongly, and for a screen whose identity call is refused once before a
token refresh. It is only as good as what it names: see the paragraphs above on what a shell
selector and a public shell cost.

#### A credential in a configured surface URL is refused, and a query is dropped where it is published

Text that comes off the page is sanitized before it is published. A coverage gap reason strips the
userinfo, the query, and the fragment from every address it names, and shortens a refused request
to the front of its path, because any of those can carry a token.

Exactly what a refused request discloses, so a reader can judge the risk rather than trust the word
"shortened": the scheme; the complete hostname, as punycode when it was written in unicode; the
numeric port when the address carries one that is not the scheme default; and either of the first
two path segments, and only while a segment starts with an ASCII letter, is at most 24 characters,
and contains nothing but lowercase ASCII letters, digits, dot, underscore, and hyphen. Everything
from the first segment that fails those tests is dropped and the tail is marked with an ellipsis. A
unicode path segment fails the character test and is cut. The consequence to take on board: a
secret that is short, lowercase, and sitting in either of the first two path segments WILL be
printed. `/reset/<token>` is cut because a token is normally mixed case or long, not because the
position is protected.

Configured surface URLs are not page text. `gap.ref`, `ScreenScan.url`, and
`coverage.affected[].url` carry the operator's own `usabl.config.json` value verbatim into the
Result, and from there into the overlay and the stop hook. That is deliberate: the overlay
attributes a gap to a screen by comparing these values exactly, so rewriting one would silently
orphan the gap it belongs to. The surfaces CI publishes are different. The CLI text, the JSON
Result that `usabl check --json` writes, and the pull request comment drop the userinfo, the
query, and the fragment from every URL in the Result outside its identity fields, the same way
`checkPage` output does. Nothing reads those surfaces back to match a gap to a screen, so
dropping them costs no match. The identity fields (`screenId`, `layer`, `rule`, `rules`,
`elementKey`, `elementPath`, and `surfaces`) keep their URLs as written, because floor and waiver
keys are matched against them byte for byte. The `usabl docs` report (JSON and `--html`) has no
such exception: nothing matches keys against it, so after generation every string in every docs
artifact, element paths included, loses the userinfo, the query, and the fragment of each URL in
it, and so does a content requirement's `selector` and `expectedText`. A docs element path that
held a URL is therefore not a working selector.

So the loader keeps the value and refuses what must not be published. A `surfaces[].url` or an
`appBaseUrl` that carries userinfo (`https://user:pass@host/screen`, or a user name alone) is
refused when the config is read, because every discovered route url is built from `appBaseUrl`.
The message names the field, such as `surfaces[1].url`, and never prints the value. Userinfo is
found three ways, and any one refuses the value. URL parsing finds it the way a browser does,
through a backslash for a slash or a tab inside the name. Two shape checks then run on every value,
with backslashes read as slashes: an `@` in the authority after `//`, and an `@` before the first
`/`, `?`, or `#`. The second catches a value with no `//`, such as `admin:secret@localhost:3000/x`,
where URL parsing reads `admin:` as a scheme and finds no password. An `@` later in the path, the
query, or the fragment is accepted.

A query string or a fragment is accepted, because applications select screens by both. The CLI,
the stop hook, and the dev-server plugin print a warning on stderr when they load the config,
once per process for each field and URL, so the dev-server plugin does not repeat it on every
save. The CI judge (`check --isolated-browser` with a trusted ref) runs on the config it reads from
the trusted ref, and it prints the same warning on stderr for that config, through the same
function. It names the field, never the value, and says where the query and the fragment are still
printed. The warning never refuses a config and never changes the verdict.
The residual an operator has to know about: a preview token in the query, or anything in the
fragment, is still echoed by the overlay and the stop hook, and so reaches an agent transcript.
Do not put one in `usabl.config.json`. Reach a protected environment with a storage state, which
never enters committed config, instead.

### Documentation coverage

When a `usabl.docs.json` manifest is present, coverage extends to documentation the same
way it extends to UI. The manifest lists each page with its published `url`, its owning
`assemblyFile`, and the full `sources` closure of AsciiDoc files that render into it:

1. A changed `.adoc` file maps to every page whose `sources` include it.
2. A file matching the manifest `sharedGlobs` is a wide blast across all pages.
3. An `.adoc` file that maps to nothing becomes an `unresolvedFiles` gap and forces
   `not_covered`, exactly like an unmapped UI file.

The source closure is built by following real `include::` transclusions
(`asciidoc-include-graph.ts`). It over-approximates (it does not evaluate `ifdef`/`ifeval`)
rather than guessing narrow, and it ignores includes shown as code blocks or comments.
Manifest paths are validated: a page `url` must start with `/`, reject `@` and
percent-encoded traversal, and `assemblyFile`/`sources` are `..`-rejecting repo-relative
paths. `docsBaseUrl` is refused when it carries a user name or password, found by URL parsing,
by an `@` in the authority after `//`, or by an `@` before the first `/`, `?`, or `#`, with
backslashes read as slashes for the last two, the same readings `usabl.config.json` URLs get. Every
docs screen url is built on it and printed in the results, so the refusal names the field and
never the value.

### Source-aware findings

A finding on a rendered documentation page is mapped back to its AsciiDoc source after
the gate, presentation-only, by `mapFindingToSource` (`src/docs/source-map.ts`) in three
tiers:

- **renderer:** a `data-source-file` attribute (plus optional line) emitted by a
  cooperating Asciidoctor pass gives an exact file and line.
- **content:** match the rendered image, link, or heading text back to source for the
  file and construct (`image::`, `link:`, a `=` heading marker), without a line.
- **fallback:** attribute to the page's assembly file and disclose the whole source
  closure as candidates.

The mapping never throws and never gates. A writer sees the fix phrased in their own
markup, not a DOM selector; if the tool cannot place a finding, it says so.

---

## 9. Gate (verdict authority)

The single module that constructs a Verdict. No other module can. Overlay, mid-task
check, CI, and the Playwright helper present the Result; they never mint a verdict of
their own.

### Verdict computation

1. **Guard check first.** If any guarded path differs from the trust anchor, the
   verdict is `approval_required`. Affected UI still scans unless intake is
   malformed (the harness stays closed for unreadable requirements). A
   requirements file that does not load is also `approval_required`, even when
   it did not change. The summary names the two reasons apart:
   `approval required: N guarded path(s) changed` counts changed paths only, and
   `the requirements could not be loaded` is added when the load failed. Findings
   stay on the Result. No run record. The gate also mints `accessibilityVerdict`
   and `accessibilityExitCode` (never 2) so CI can split policy approval from
   accessibility enforcement.

   In CI the judge loads the requirements only at the base and never applies the head's. A
   requirements file that does not load therefore does different things at the base and at the
   head of a pull request:

   - **At the base.** No screen is scanned. A pull request that changes a UI file is
     `not_covered` and blocks, whatever else it changes. A pull request that changes no UI file
     is idle: it has no accessibility verdict, and `usabl-policy` asks only for approvals of the
     guarded paths the pull request changed. So the GitHub gate passes a pull request that
     changes no UI file and no guarded file, even though its verdict is `approval_required`. Its
     comment says what is true: the requirements at the base do not load, nothing was checked,
     the pull request changed no guarded file, and every pull request that changes a UI file is
     blocked until the base is repaired. It does not say that policy changed, that the merge needs
     an approval, or that this change blocks it. A pull request that repairs the requirements is a
     guarded change: it needs a code owner's approval, and its head must load (below).
   - **At the head.** When a pull request changes the `requirements` entry of
     `usabl.config.json`, or adds, removes, or changes a requirement file under that folder,
     `usabl enforce policy` loads the requirements at the head from git objects, with the loader
     and the size limit the judge uses at the base. It reads them only to see whether they load,
     never to apply them, so it can only add a block and a pull request still cannot grade itself.
     When they do not load, it exits 3 before it reads any review, and prints
     `blocked: the design requirements do not load at the head of this pull request.`, then one
     line for each file with its error (up to 20, then a count), scrubbed, and says the fix is in
     the pull request. No approval clears it, because once merged, requirements that do not load
     stop usabl from checking any later change that touches a UI file. Exit 2 stays the code an
     approval clears. A pull request that leaves the requirements as the base has them is decided
     as before, even when they do not load at the base. A head `usabl.config.json` that is not a
     JSON object with a string `requirements` entry is not loaded: it is a changed guarded file,
     and it needs an approval as before.
2. **Coverage.** If `nothingToCheck`, return `verdict: null`, exit 0, no browser, and
   a summary like "nothing to check (no UI-touching files)."
3. **Run checks.** For every affected surface, run providers, collect Drafts. Do not
   sample. If any affected surface cannot be fully exercised, `not_covered` - never
   mint a `verified` run record on a partial scan.
4. **Filter by evidenceClass.** Only Drafts with `evidenceClass === 'deterministic'`
   participate in the verdict. Preview, model-judgment, and human-confirmed findings are
   surfaced in the Result but do not block or enable `verified`.
5. **Identity, dedup, differential, waivers.**
6. **Verdict priority order:**
   - Any new deterministic failure (`confidence: 'fail'`): `regression`.
   - Anything unverifiable (unreachable surface, incomplete check, unmapped file, or a
     new deterministic finding at `confidence: 'unverified'`): `not_covered`. Unverified
     is not a silent pass and is not a regression.
   - Everything else: `verified`.

   Status decides on both finding clauses, not just the failing one. A finding the
   evidence floor already accepted is `carried` and does not gate, whether it fails or
   could not be confirmed. Blocking on carried uncertainty would hold every large
   application at `not_covered` forever, because any real UI has some results a checker
   declines to judge and no work clears them. What stands between several barriers and one
   accepted entry is the recorded count, not the confidence, and it is a partial guard: see
   the residual section under Evidence floor. The floor
   stores how many barriers it accepted at an identity, and more than that comes back as
   `new` and blocks.
7. **Summary line.** The summary opens with the verdict word and then the blocking count,
   split by confidence. A new failing finding is counted as `N accessibility barrier(s)
   found`. A new finding usabl could not decide, such as an axe incomplete result, is counted
   as `1 check undecided, needs a person to review`, or `N checks undecided, need a person to
   review` for more than one. Each part is printed only when its count is above zero,
   failures first, with the plural written out (`1 check`, `2 checks`).
   When neither has a finding the clause is `nothing blocking`. So a run held back only by a
   check axe could not decide reads `not_covered: 1 check undecided, needs a person to
   review`, not as one accessibility barrier found. The split changes words only: the verdict
   is still decided from the whole blocking set. The recorded, floor and coverage clauses
   follow as before. The terminal report and the overlay print the blocking count with the
   same words, and the terminal lists each blocking finding under the part it belongs to,
   under a `blocking this run:` heading for each part. The overlay marks each undecided row
   "Check undecided, needs a person to review".

   The verdict line says which cause held a `not_covered` run. When coverage failed (a gap or
   an unmapped file) it keeps "usabl could not check all of this change, so it is blocked as
   unproven." When the only cause is a new undecided check it says "Checked, but some checks
   could not decide. A person must review them to pass." When both hold it says "usabl could
   not check all of this change, and some checks could not decide." The overlay follows the
   same rule: it says it could not check the affected screens only when coverage failed, and
   otherwise names the undecided checks on the screen. A Result that shows neither cause keeps
   the coverage sentence. Neither surface chooses the verdict.

### Identity

Every Finding gets `{ screenId, layer, rule, elementKey, identityBasis }`.

Priority:

0. **row** - a control inside a keyed table row: the row's key, the control's role, and its
   place in the row. It comes first because repeated controls are exactly the ones a name or a
   count cannot tell apart: "Edit" in every row shares one name, and an unnamed icon button in
   every row has none. Only a version 3 floor is compared this way; see below.
1. **name** - a stable accessible name from evidence (survives markup churn).
2. **structural** - role plus the element path with nth-child indexes stripped.
   Weaker than a name; stronger than a volatile CSS path. The path never holds a source file or
   line. axe does not select on the `data-source-file` and `data-source-line` attributes (section
   7), and a path from anywhere else that does, such as one from an optional engine, gets the
   placeholder `[{source-marker}]` in their place. A floor entry saved with one of them in its key
   matches no finding. `usabl baseline` leaves it out and records what the scan found, `usabl floor
   prune` keeps it and names baseline, and the debt history records no observation for it and
   follows none an older record holds. Two paths that differ only in one of these attributes get one
   key, so an engine whose paths come from outside usabl's axe run must not gate until that is settled.
3. **count** - identity-weak. No per-element key. Compare `{screenId, rule}` by
   count. The floor key omits layer so axe and PatternFly reports of the same
   defect can collapse.

Identity-weak rules are an allow-list of "this element has no accessible name" checks
(`button-name` from axe, `pf-icon-button-name`). You cannot honestly key an unnamed
element by name. A count increase is a regression. A named rule catches a swap that a
count cannot, but only when the two barriers key differently; one fixed and one newly broken
at the SAME collapsed identity leaves the count unchanged and is not caught. See the residual
section under Evidence floor.

Every basis can collapse several barriers onto one key, not just `count`. Two dialogs at
the same neutralized path share a structural key; two controls with the same accessible
name share a name key. So the floor records the observed barrier count for every entry and
the gate compares it for every basis: more than the floor accepted is `new`, equal or fewer
is `carried`. Fewer is never a regression. It is also not proof of progress: the same reading
comes from a page rendering fewer rows, which is why the surfaces report both counts and let
the operator say which happened.

#### Row keys

usabl reads, on the live page, the table row each finding's element sits in (`Page.rowContext`).
The finding's selector must name exactly one element.
A selector the page cannot parse, one that matches no element (the element left the page after the
scanner saw it), and one that matches more than one element are unreadable, and are handled like a
row that cannot be told apart, below. Only an element that was found, outside every body row of a
keyed table, keeps its old key with no gap. A finding with no selector at all is about the page or
the walk, not an element, and has no row. A preview draft (from an optional engine) is not read either: it never
blocks, so it gets no row key and no gap (section 7.7). A table is a `table` or an element with role
`table`, `grid`, or `treegrid`. Its rows are the `tr` and `role="row"` elements whose nearest table
is that table, so a row of a nested table is never one of the outer table's rows. Header and footer
rows (inside `thead` or `tfoot`, or holding a column header) are not body rows.

**When the row is read.** On the page the check judged, before a later check, click, or step
changes it. axe and the PatternFly rulepack name an element by its place among its siblings
(`tr:nth-child(3) > td > button`). The PatternFly dialog probe clicks every disclosure control and
can leave one open, a dialog can move its row when it closes, and a flow or a voice contract can
sort, add, or delete rows. After that, the same selector can name the control one row up or down. A
row read then would give a new accessibility barrier in one row the key of an accepted one in
another, and the run would read as a pass. So:

- Every provider has the row of each of its drafts read as soon as it returns, before the next
  provider runs. A draft that already carries a row keeps it.
- The providers that declare no page change run first: axe, the RHDS rulepack, the docs rulepack,
  the keyboard walk, the content and design requirement checks, and the optional engines. Not all
  of them only read the page. The keyboard walk and the focus order check press Tab, and the target
  size check scrolls. None of them clicks, but a page script that reacts to focus or to a scroll can
  move rows. Each one's rows are read on the page as it left it, which is the page it judged.
- The PatternFly rulepack reads the rows of each static check's drafts as soon as that check
  returns, before the probes act. The dialog and menu probes read the row of each control before
  activation and carry that row on deterministic drafts. When a probe skips
  activation, the row of each draft about it is read by the draft's element path when
  the drafts are made, before the next control. That happens for a menu toggle that already
  reports aria-expanded as true, which the probe does not click. It also happens when a page call
  before the row read throws, such as the read of the control's accessibility node or of one of
  its attributes. The probe then makes a draft that says it could not check the control, and that
  draft carries the row read then, or the reason that read failed.
- The keyboard walk reads the row of the element it focused at the stop itself (below).
- A voice contract reads a row at each stop, right after the stop is read. It reads the focus path
  again, then reads the row of the element that path names. These are two page calls. A draft
  about a stop carries that row only when the path read again is the path the stop recorded. When
  the two paths differ, or the focus path cannot be read, the draft carries a failed read. When the
  path no longer names exactly one element, the row read fails. Either way it is a failed read and
  a gap, as below. A path names a place, not an element. So a page that moves rows between the stop
  and the row read can give another row's key with no failure, and the run can then read as
  carried (see Still read after the check). That happens when the path read again still matches:
  the page rewrites rows in place without moving focus, focuses another control at the same place,
  or moves rows between the two page calls. A draft about the whole contract (focus never reached
  the target, or the tab path is too long) names no element in a row, and is read when the
  contract returns.
- A flow judges the page as its last step left it. Its drafts are read when it returns, before a
  later flow or voice contract runs.
- The optional Deque and Evinced engines give preview findings by default, and a preview draft is
  not read at all. When a team promotes them (Deque's evidence class, or Evinced issue types),
  their drafts gate and are read when the engine returns, like axe's, on the page the engine
  judged. Deque names an element the way axe does. Evinced names it by its own selector, and a
  selector usabl cannot use is a failed read.

A draft read when its provider returns costs one page call, the same as one read per draft after
every provider. A probe adds one page call for each control it clicks, whether or not it makes a
draft about it. A voice contract adds two page calls per stop: the focus path and the row.

A read that fails is carried as its reason, as below: the finding is unverified and the screen gets
a not-covered gap. It is never read again later, and never guessed.

**Still read after the check.** In these cases the row is read after the page may have moved its
rows. The read can then name another row's control, and if the floor accepts the same rule in that
row, a new accessibility barrier reads as carried and the run can read as a pass:

- A library provider that clicks or types between its checks and carries no row on its drafts. Its
  drafts are read when it returns, after its own later actions. A draft whose `evidence.extra` is
  not a record is read after every provider.
- `makeVirtualSrProvider`, the exported voice contract provider, when its caller passes no
  `stopRows`. Its drafts are then read when it returns, after the contract's later steps, so a
  step that adds, removes, or sorts rows can give a draft another row's key. A scan always passes
  `stopRows`.
- A page script that adds, removes, or sorts rows between a check and its row read, for example on a
  timer, on focus, or on scroll. The time between the two is now short: up to the end of that
  provider's run, and only the reads after a stop for a voice contract, not the whole scan.
- A voice contract stop whose place holds a control of another row by the time its row is read. The
  row is read by the stop's path. After the stop's path is read, the path still matches when the
  page rewrites rows in place without moving focus, or focuses another control at the same place.
  It also matches when the page moves rows between the two page calls of the row read itself: the
  page interface has no call that reads the focus path and the row at once. The draft then carries
  another row's key with no failure.

On a page that holds still, each read finds the same element by the same path as the read after
every provider did, so the row key, and every floor entry written from it, is the same as before.

**Shadow roots, frames, and focus stops.** The row is read on the tree the element is drawn in. The
walk goes up from an element in a shadow root to its host, and up out of a same-origin frame to the
frame element, so a button in a web component, or in a frame, that sits in a keyed row belongs to
that row. Searches for rows and tables go down into every open shadow root and every same-origin
frame. axe names an element past a boundary with one selector per boundary, and its joined element
path names nothing, or more than one element, in the top document, so the axe provider keeps the
parts and the row read follows them: the host, then into its shadow root, or the frame, then into
its document. The element path stays as it was. A frame from another origin cannot be looked inside,
so a finding in one is unreadable. The keyboard walk reads the row of the element it focused at the
stop itself, through open shadow roots and same-origin frames, instead of going back through the
stop's path later: a stop whose path could not be computed has only a placeholder, which names
nothing. The stop role rule, when promoted, reads the row once the walk ends, from the element it
has just confirmed by key, before later providers can change the page (section 7.5.2). A step out
of a shadow root or a frame is marked in the path from the row to the control,
so the path of an element in a web component never reads as one in the same light tree.

**Layout tables.** A `table` whose first role token is `presentation` or `none` is a layout table
and is not a table here. Its rows are not rows, so a data table inside a layout table is not nested
in an unkeyed row, and a control in a layout row looks for a row further up. A layout table whose
own rows carry a key source is still a table: rows a user can tell apart are a list, whatever the
role says, and leaving them out would key their controls the old way.

**How a table keys its rows.** The table's key source is the first of these that any of its body
rows has:

1. A key attribute: `data-row-key`, `data-key`, `data-id`, `data-ouia-component-id`, or `id`. An
   id a framework mints per mount (React `useId`, `pf-random-id-`, `OUIA-Generated-`) does not
   count.
2. A row header: a `th` that is not a column header, or `role="rowheader"`. Its text is the key.

A table none of whose body rows has any of these is not keyed, and its controls key as they did
before. In a keyed table, every body row must have the table's key source with a value no other row
of the table holds. Values are compared exactly, as they are hashed: the full string, with case and
spaces. A row's position is never used: rows move when a list is sorted or grows.

**How a table is named.** By its own key attribute (`id`, `data-ouia-component-id`,
`data-table-key`), else its accessible name in the order a browser uses (`aria-labelledby`, then
`aria-label`, then the caption), with white space collapsed, after the identity of the table and row
it is nested in, if any. Its position is never used. An unnamed table is fine when it is the only
table on the screen with its identity. Two tables whose names are the same once white space is
collapsed cannot be told apart. A name that holds live data, such as a count or a time ("Jobs (12)"
or "Updated 10:42"), changes between scans, so the table's rows key differently each time and their
barriers come and go: a baseline lists them as intermittent and floors none of them. Give such a
table a stable `id` or `data-table-key`.

A nested table's identity is valid only when the row and the table it sits in are valid. So a table
inside a row that cannot be told apart, inside a table that cannot be told apart, or inside a row
of a table that keys none of its rows, is ambiguous, and so is every row under it. It is never keyed
with an empty part in place of the identity it is missing.

**Rows that cannot be told apart.** A row in a keyed table that has no key of the table's kind, a
key another row of the table holds exactly, a key or a table identity over 65,536 characters, or a
table whose identity another table on the screen shares, is ambiguous. So is a row under an
ambiguous nested identity, a row whose hash another row of its table or another table on the screen
shares (see What is kept), a row the page could not be read for, and an element whose selector is
unreadable. Such a finding keeps its old key and is marked unverified, and the scan adds a
not-covered gap for the screen that names the screen and the rule, never a key, and says why and
what to change. Under the old key a new barrier in one row could fill a count accepted for another
and read as carried, so the run cannot prove it is not hiding there. Calling the finding new would
be a guess, so it is unverified: it blocks as not covered, never as carried. A finding outside any
body row of a keyed table is not ambiguous: it keeps the old key with no gap, as before.

**What is kept.** The row key and the table identity are page text, often customer data such as a
host or user name, and a nested table's identity includes the key of the row around it. Each is
hashed with SHA-256, exactly and in full, at once, and only the first 16 hex characters are kept,
in `evidence.extra.rowScope`. Hashing the exact value is what keeps two rows the page reader told
apart from sharing a hash; folding case or cutting a long key did not. Sixteen hex characters can
still collide, so the page reader also returns the keys of the table's other rows and the identities
of the screen's other tables, which are hashed and dropped at once. When a row's token matches
another row's, or its table's token matches another table's, the row is ambiguous. To bound what one
read carries, a table whose other keys and the screen's other table identities add up to more than
4 MiB is treated as too long to read. So no row key or table name
reaches a finding's identity or the committed floor. The rest of the row scope is the control's
role folded to a token and the tag and child-position path from the row down to the control. The
child positions are kept inside the row, so two unnamed buttons in one row stay apart, and they do
not depend on the row's position in the table. A finding's `elementPath` is the scanner's selector,
which tells a developer where the element is; it is not part of the identity and is printed only
through the scrubber.

The element key is `screenId|rule|row:` followed by the JSON encoding of those four values, so a
separator inside one cannot make two rows share a key. A row scope on a draft that is not four
strings is ignored, because a library caller can hand the gate any draft.

The row read runs in an isolated world, so page script cannot change the DOM reads a row key or a
table identity comes from (see Threat 10 in the threat model).

Declare `reachedWhen` on a screen with keyed tables. A row identity names no element a keyboard stop
or element path can meet, so a fixed row barrier is paid down only when the screen's readiness
signal held.

What row keys do not cover: a control outside any table row, a control in a table none of whose
rows has a key, a grid built without row roles, rows inside a closed shadow root, and a row in a
shadow tree that a light element is slotted into. A finding inside a frame from another origin is
a not-covered gap. Those keep the name, structural, or count key
and the residual described under Evidence floor.

#### Which keys a comparison uses

A floor is compared with the keys it was written with. `usabl baseline` writes version 3, with
row keys. A version 1 or 2 floor recorded a repeated control as one identity across rows, so the
gate compares it with the old keys: nothing reads as new or fixed only because the keys changed.
An empty floor has nothing to compare, so it takes row keys. `usabl floor prune` counts with the
same scheme as the floor it prunes. See the version rule under Evidence floor for the gap a
version 2 floor gets.

The built-in layer ids are stable (`axe`, `pf`, `walk`) so dedup and identity do not churn.
The field stays `string` so a later provider can add a layer without a gate change.

### Dedup

Collapse Drafts that share `rule` + identity across layers. Keep one Finding. Prefer
deterministic evidence. For failures of equal severity prefer the PatternFly explanation and fix. Evidence class outranks layer because only deterministic evidence gates,
so a preview Draft must never be the survivor that represents a deterministic barrier.
Ranking by class first also makes the choice independent of the order Drafts arrived in.
The later tie-breaks (element path, layer name, and the rest of the Draft) compare UTF-16 code
units, never the machine's locale. A locale compare sorts "a" before "B", where code units put
"B" first, and it reads two spellings of one accented letter as equal, which would leave the
choice to arrival order. The tracked identities of the debt history are ordered the same way.

Within one evidence class, a failing Draft comes before one usabl could not decide, ahead of the
layer. Among failures the highest severity comes first, ahead of layer and path.
For saved entries and `findingKey()`, the layer still follows evidence class, PatternFly
preference, element path, then layer name. It can differ from the layer that measured the failure.
The Finding fails exactly when a Draft of its class does, and its element, name, words,
fix, and evidence come from a Draft that has the confidence it reports. For example, two
paragraphs in one container share a structural identity. When axe measured a failure on one and
could not measure the other because of a gradient, the Finding points to the measured one.

The undecided Drafts of that class are kept whole on the failing Finding, in `needsReview`, sorted
the same way. Each keeps its own element, words, and evidence. They are not Findings of their own,
because one more Finding at the identity would add to the counts, the receipt, and what a waiver
covers. They share the status and waiver of the Finding. The floor count already includes them,
as it includes every deterministic Draft. When the failure is fixed and the other check still
cannot decide, the next run reports that check as the Finding.

Evidence from another Draft is merged into the Finding only when that Draft is about the same
element and has the same evidence class and confidence. Failures of that class on other elements
keep their own paths and evidence in `otherFailures`. Every Draft stays in `screens[].drafts`.
JSON keeps every such failure, with no limit on the length of `otherFailures`. For example,
if 300 distinct elements fail under one identity in the same class, one supplies the Finding
and the other 299 appear in that list. The JSON grows with the number of failures. The list
adds no Findings to the totals.

Only an observed failure can carry either list. The Result reader checks that each attached
Draft has the same class, screen and rule as its parent. It requires `unverified` for
`needsReview` and `fail` for `otherFailures`. The gate groups Drafts before publication.
The reader cannot rebuild the key from published text because removing credentials and URL
parameters can change a selector, an accessible name or a table path.

Every surface shows `needsReview` with its own element, reason, and check, beside the element that
failed. The terminal lists up to 20 under the finding, after `not in the counts above:`. The
inspector marks the row "Also here: 1 check undecided, needs a person to review" and lists up to 20
when the row is open. The host bounds the fields and sends up to 20 checks and the full count.
The inspector groups elements with the same advice in a list. The pull request comment, the
Stop hook, and the self-check name the first check per finding and count the rest inside the
untrusted frame: `failing element:`,
`also needs a person to review:`, `review reason:`, `review check:`, and `more to review:`. A
printed rule group names up to three failing elements with checks to review. Each check stays
beside its own failing element and repair. When the group limit or the message size leaves out
review details, a line counts the undecided checks omitted and points to `usabl check --json`.
The Stop hook leaves review details out of its advisory group, which prints no fix.

Printed selectors omit URL queries and fragments, including those in quoted attributes with
relative URLs or URLs starting with `//`. The inspector uses the full scrubbed selector to
locate the element. JSON identity fields stay available for matching.

Only deterministic Drafts are counted against the floor, because only deterministic Drafts
are what `usabl baseline` counted when it wrote the floor.

### Evidence floor

`.usabl-evidence.json` is the accepted deterministic finding set for a surface. A code
owner writes it in an `approval_required` accept commit. Advisory findings are never
written to the floor. Nor is a keyboard walk that was cut short: it is a coverage gap, not a
finding, and an old floor entry for one is read as a gap that asks for the floor to be
rewritten (section 7.3). The accept loop converges: after the acceptance commit lands, the
next unchanged run sees the same floor and settles to `verified` (or `not_covered` only if
coverage cannot be re-established). Every count must be a safe whole number, and a floor whose
counts add up past the largest whole number a JavaScript number holds exactly is refused, because a
total past it depends on the order the counts are added in.

The count comparison runs in both directions, and both are gate decisions:

- **Above the recorded count** is new debt. More barriers at a known identity than the floor
  accepted is `new`, which gates: `regression` for a definite failure, `not_covered` for one
  usabl could not confirm. A brand new identity is `new` the same way.
- **Below the recorded count** is not a regression. The findings present stay `carried` and the
  verdict does not move. The run discloses the difference on the summary line, which gains a
  `N floor entries ahead of this run` clause, and on the terminal and the overlay, which both
  print the screen, the rule and both numbers under the recorded group. An entry saved with a source
  file or line attribute in its key (see Identity) is listed apart, by screen and rule, with a
  sentence that names `usabl baseline` and not prune, and the line that counts floor entries not
  observed is split the same way there and on the pull request comment (`src/output/source-marked.ts`).
  On a screen usabl cannot confirm rendered, the `floorUnconfirmed` notice does not tell such an entry
  apart and still names `usabl floor prune --unconfirmed`. This is disclosure, not a coverage gap, because a gap
  makes a run `not_covered` by definition.

  The disclosure states the observation and never the cause. usabl counted two numbers and cannot
  tell a paid-down barrier from a page rendering fewer rows today, so it says both readings and
  leaves the operator to pick: if the barriers were fixed, `usabl floor prune` re-arms the floor to
  what is present; if the page simply shows less content today, nothing needs to change.

**Absent is a fix only with evidence the barrier's part of the page rendered.** A floored identity
is absent when this run has no deterministic draft at it. An advisory draft at the identity does not
make it present, because the floor counts deterministic barriers only; the gate, prune, and baseline
all read absence through one shared function. A floored barrier
missing from this run's drafts was either fixed or was on content that never rendered, and the two
leave the same absence. A screen in the cleanly scanned set had no gap, but that is not enough: a
screen whose header and navigation mount and whose content fails to mount has a real control to
walk and no provider error, so it has no gap, and every floored barrier in the missing content is
absent. That run used to report the barriers paid down. So the gate marks an absent floored
identity `fixed` only when one of these holds:

- the screen's readiness signal (`reachedWhen`) was declared and every declared part held, or
- the identity's own element was met this run: a keyboard stop or a draft on that screen whose
  neutralized path matches, for a structural identity, or whose slugged name matches, for a name
  identity. A counted identity names no element, so only the signal can confirm it. Neither
  does a row identity: its row and table are kept only as hashes, which no keyboard stop or
  element path carries, so an absent row is confirmed only by the signal.

The match is on the same reduced forms the keys are written in (`elementSlots` and
`identitySlot` in `src/primitives/identity.ts`), not on the identical element path. The
neutralized path replaces generated ids with placeholders and drops every `:nth-of-type()` and
`:nth-child()` position, so one button in a list confirms the floored path of another button in
the same list. The slugged name is lowercased with every run of characters other than `a` to
`z` and `0` to `9` folded to one hyphen, so names that differ only in case or punctuation match,
and a name written only in other scripts slugs to nothing and matches any other such name.

The limit to know: the readiness signal confirms every absent identity on its screen. When
`reachedWhen` matches only the app shell, such as a header or navigation that mounts while the
content fails to mount, the floored accessibility barriers in the missing content are marked `fixed`, and the
run can pass. The accessibility barrier is not lost. Once its floor entry is pruned, or the debt
history confirms the fix and frees its slot, nothing carries it any more, so when the content
renders again it comes back as a new finding. It blocks a later change only when that change's
coverage reaches the screen, and that change may be one that did not touch the content. It never reads as a pass of that accessibility barrier for good. Point
`reachedWhen` at an element of the content itself, not the shell, so a screen whose content did
not mount never holds its signal.

A floor entry with count 0 accepts no accessibility barrier, so its absence pays nothing down: it
is never claimed `fixed`, it is not listed in `floorUnconfirmed`, and an accessibility barrier seen
there is `new`.

Otherwise the identity is not claimed `fixed`. It gets no finding, which is what a floor entry on a
screen the run did not scan already gets, so it is not paid down, it is not counted fixed in the
run record, it is not reported as headroom, and the floor keeps its full count as debt. The verdict
does not change and no gap is raised. Instead the run shows a notice for each such screen. It names
the screen, the rules, and the number of barriers, and gives the fix, for example: "3 recorded
accessibility barriers on screen orders (button-name, link-name) were not seen in this run, so they are not
claimed fixed. If they are fixed, add a reachedWhen signal for this screen or run usabl floor prune
--unconfirmed." It never names an element key, because a key carries page text. The summary line
gains a `N recorded accessibility barriers not seen, not claimed fixed` clause that counts barriers, not entries,
and the notice itself is printed by the terminal, the pull request comment, the Stop hook (on a
passing stop too), the self-check, and the overlay. The text is written once, in
`src/output/floor-notice.ts`. The data is `floorUnconfirmed` on the gate output and on the Result,
one entry per screen.

Both tests are presence tests on sets, decided inside `gate()`, so they do not depend on order.
`run()` builds the evidence from the scans with `renderEvidenceOf`, and a caller of the exported
`gate()` that passes none gets the safe reading: no evidence, so no `fixed`. `usabl floor prune`
and `usabl baseline` read the same rule, `paydownConfirmed`, through `src/floor/unconfirmed.ts`.
Prune keeps such an entry by default and says so; `usabl floor prune --unconfirmed` removes it on
purpose and says how many it removed and why. Both read absence with the keys the floor was written
with, as the gate compares it, so a version 2 floor's collapsed row entries are not read as absent
while their barriers are on the page. Baseline, with or without `--partial`, carries such an entry
into the new floor at its recorded count and says so. It scans twice, and an entry either scan
could not confirm is carried; a carried identity is not recorded again or listed as intermittent.
That holds when the floor being replaced is version 3. Three cases refuse instead, and write
nothing. If the floor being replaced is version 1 and a carried entry is a name or structural
entry, its count is a placeholder the run cannot replace with a real one, and writing it into a
current-version floor would present it as measured, so baseline exits 3, names the screens and rules, and
gives the two ways forward: a `reachedWhen` signal and a re-run, or `usabl floor prune
--unconfirmed` and then baseline. If the floor being replaced is version 1 or 2 and any entry would
be carried, of any basis, baseline refuses the same way, with exit 3, the screens and rules, and the
same two ways forward. Such a floor counted a control repeated in every table row as one identity,
and the run did not see the accessibility barriers, so it cannot tell how many were in rows. A version 3 floor
keys each row apart, so the same entry there accepts only accessibility barriers outside table rows: carried as
written, a count of 2 for `pf-icon-button-name` that stood for two rows would accept two icon
buttons outside any row that nobody recorded, and a new one would read as carried. This refusal is
checked after the version 1 placeholder one, which names the more specific reason. If the floor being replaced exists and does not parse, baseline
exits 4 before it scans, names the file and the reason without quoting it, and says to fix or
delete it first, because replacing it would lose its debt. `usabl doctor` names every screen that
holds floored debt and declares no `reachedWhen` signal.

**A credential-like URL parameter name in an identity is refused when a baseline is written.**
Screen ids and element keys keep URL queries as written, so floor keys match byte for byte; hashing
the query would break every existing floor. The floor is a committed file, so `usabl baseline`
(with or without `--partial`) refuses to write any entry, recorded or carried, whose `screenId`, or
whose `elementKey` after its screen id and rule, holds a URL parameter whose name looks like a
credential. The refusal is whole: no floor is written, and the exit code is 2, as for the other
refusals the operator clears by changing an input.

The message prints only three things for each identity: the field, the screen with everything from
its first `?`, `#`, `;`, `&`, `=`, `%`, or backslash removed, and the words of the rule that
matched, such as `"token"` (plus the rule, for an element key). It never prints the parameter name
as written or any value, because a name with an escaped `=` or no `=` at all carries the value with
it. The screen and the rule go through `scrub.ts`.

Where a parameter name is read (`src/primitives/credential-query.ts`): after `?` and `&`, with or
without a value after it; after `#` (the fragment, where the OAuth implicit flow puts
`access_token`) and `;` (a path parameter such as `;jsessionid=`), only when `=` follows it, so a
CSS id in a selector such as `input#session-timeout` is not read as one. Each identity is read as
written, with selector backslashes removed, and after each pass of percent decoding, until the text
stops changing or four passes are done. A value that is itself a URL is read the same way, because
its own marks start new names in the same text, so `?next=%2Fcb%3Ftoken%3D...` matches.

Two rules, one constant each, case-insensitive. **Screen ids** (`SCREEN_ID_KEY_RULE`), which a team
writes in its own config: a name matches when, with every character other than a letter or digit
removed, it contains `token`, `session`, `secret`, `password`, `passwd`, `apikey`, `signature`, or
`credential` (`access_token`, `sessionid`, `api_key`), or when `key`, `sig`, `code`, `auth`, `sid`,
or `jwt` is a whole word of it, with words split at any character other than a letter or digit and
at a lower-to-upper case change (`key`, `apiKey`, `sort_key`, `promo_code`). `keyboard`, `zipcode`,
and `design` do not match. A team that hits a false refusal renames its own screen id. **Element
keys** (`ELEMENT_KEY_RULE`), which come from page markup through axe selectors: the long words only.
axe puts an attribute into a selector only when its value is short, so a short word there mostly
matches an ordinary link such as `?sort_key=name` or `?code=AB12`, while a long real token rarely
fits. A refusal there would force a team to change its markup before it could write any baseline.

What the message tells the person to do depends on the entry:
- A screen id: give the screen an id with no URL parameters, and reach a protected screen with a
  storage state. If the floor has entries under the old id, replace the old id with the new one
  everywhere in `.usabl-evidence.json` in the same change. Renaming the id only in the config makes
  the next baseline drop that screen's entries it cannot confirm were fixed, because the old id is no
  longer scanned.
- An element key this run recorded: fix that accessibility barrier, give the element an accessible
  name or an id so its key no longer holds the URL, or stop the page from writing the credential.
- An element key carried from the existing floor: the run did not see that element, so a change to
  the page does not clear it. Either declare a `reachedWhen` signal for the screen, so the scan shows
  the screen rendered: a gone accessibility barrier is then dropped as fixed, and one still there is
  recorded by the run and needs the markup change above. Or delete that one entry from
  `.usabl-evidence.json` by hand. Removing a floor entry makes the gate stricter, never weaker, and
  no other entry changes. The floor is a guarded file, so a code owner reviews that change.
  `usabl floor prune --unconfirmed` is not the way: it removes every unconfirmed entry on every
  screen.

The gate does not change: an existing floor that holds such a name is still read and compared as
before, in every check run. The refusal applies only when a baseline writes a floor. So **a floor
that already holds such a name blocks every later baseline until that entry is removed or
renamed**, whenever the entry is seen again or carried. A credential already committed stays in the
git history, so revoke it.

**How messages print an identity.** The floor keeps a screen id, a rule, and an element key whole,
because keys match byte for byte, and nothing here changes that. Only the printed copy changes:
- A screen id that baseline, `usabl floor prune`, `usabl debt`, or the debt ledger table prints is
  scrubbed and cut to 80 characters (`TEXT_CAPS.screenId` in `src/output/bounded-text.ts`), and an
  element key in the debt ledger table is cut to 400 (`TEXT_CAPS.elementKey`), each marked
  `[shortened, N characters omitted]` as any other long field is. The ledger's JSON keeps both
  whole.
- Each of them, apart from the refusals named next, prints a screen id, and baseline a coverage
  gap ref, without its URL parameters when one of them looks like a credential under the screen id
  rule above (`printedScreen` in `src/surfaces/scrub.ts`). The scrub alone reads only the long
  words, so `orders?code=<value>` would print its value; it prints as `orders`. That covers the
  lines for floor entries kept or removed because a run could not confirm them, which baseline and
  floor prune both print for entries carried from the committed floor. The credential key refusal
  and the refusals for old floor entries print each screen cut at its first URL parameter mark, as
  before.
- Baseline, floor prune, `usabl debt`, and the debt ledger table print a rule id through one check
  (`shownRuleId` in `src/surfaces/scrub.ts`): only when the rule id has the shape of one (letters
  and digits with `-`, `_`, `.`, `/`, or `:` between them, at most 120 characters).
  A credential-like part followed by `/` or `:` can name a value. In that case the line says
  "a rule id that is not shown" and gives the reason. This hides `api_key/<value>` and keeps
  requirement names such as `intake:auth-login` visible.
- `usabl floor prune` scrubs and cuts the summary of a run that ended with exit 4, and the message
  of its own crash, before it prints them, as baseline does with the same summary.

**The blind spot, stated plainly.** A screen whose content fails to mount reads `verified` until it
declares a signal. With floored debt on it, the run shows the notice and claims nothing fixed. With
no floored debt, there is nothing to compare and nothing to say, the same as before this rule. A
notice is not a gap, so the verdict does not tell the two cases apart; the notice does. Declaring a
`reachedWhen` signal for content only that screen has is what turns a missing mount into a gap.

No change to the floor format was needed: the element is read off the identity key the floor
already stores. The cost falls on a genuinely fixed barrier the run cannot place. A counted barrier
(`button-name`, `pf-icon-button-name`) on a screen with no signal, and a fixed barrier on an element
the walk does not focus and no check reports, such as an image whose alternative text was added,
stay on the floor with the notice until the operator declares `reachedWhen` for content only that
screen has, or runs `usabl floor prune --unconfirmed` and reviews the diff. Measured on a real
Chromium scan of an axe-sourced floor: axe names a structural element with a short unique selector,
such as `tr>td>img` or `a[href$="#A-100"]`, which is not the path a keyboard stop records, so in
practice a structural axe entry is confirmed by a held signal, not by the walk. Name identities are
confirmed by a stop whose accessible name has the same slug.

What this still cannot catch. A path or a name that something else on the screen also has: another
element at the same path once the position numbers are removed, or a header button with the same
accessible name as the missing one. A signal that names the shell, which already lets a wrong page
through (section 8). Content that is missing and held no floored barrier, which leaves nothing to
compare.

### The residual hole, and why it is open

The recorded count is a high-water mark. `usabl baseline` writes it, `usabl floor prune` lowers it,
and nothing else moves the committed file. Between a pay-down and a prune the floor claims more
barriers at an identity than are present, and that difference is headroom. The debt history (see
the next section) closes most of that window without a human step: once two scans of main confirm
a fix, a run accepts only what they saw.

**A new barrier arriving at an identity with headroom is counted as `carried` until main confirms
the fix or `usabl floor prune` re-arms the floor.** It fills the slot the fixed barrier left, the tally stays
at or under what was accepted, and no comparison of counts can separate it from the debt that was
accepted. The same is true, without even the headroom, of a single change that fixes one barrier
and adds another at the same collapsed identity: the tally never moves at all. usabl discloses the
headroom on every run where it exists so an operator can re-arm, and it cannot disclose the
same-run swap because nothing about it is visible to a count.

usabl does not block on headroom, and that is a deliberate trade measured against a real
brownfield floor. Several collapsed identities on that application count icon buttons in table
rows, one entry standing at 15. The count therefore tracks how many rows the live application
renders, and a jobs list or a user list changes size on its own. Blocking on "below the recorded
count" would fail an unchanged codebase whenever a list came back one row shorter, the operator
would prune, and the next run with one more row would report a new barrier. A verdict that flaps
with row counts is worse than a disclosed hole, because a gate that cries wolf stops being read.

This is the price of collapsing several barriers onto one identity on pages whose content changes
size. Two things shrink it, and neither is a better count rule. **Strong element keys**: an
identity that keys each barrier separately never collapses and needs no count, so a name-basis or
count-basis identity is weaker here than a structural one, and a structural one is weaker than a
key that survives per element. **Prompt pruning**: headroom only exists between a pay-down and a
re-arm, so the window is as short as the operator makes it, which is why a run that observes one
says so and names the command. Headroom is not only left behind by a pay-down: a page that renders
fewer rows than the floor recorded opens the same window, and usabl reports it the same way
because it cannot tell the two apart.

Row keys (see Identity) are the strong element keys for the case that measured worst: a control
repeated in every table row. Each row's control is its own identity with a count of one, so a row
that is fixed or not shown today leaves headroom only at its own identity, and a barrier that
arrives in another row has an identity the floor never accepted and blocks as new. The proven case,
a floor of two, one fixed, a new one in another row, is a regression now. A row that the page does
not show today is reported as `fixed` and as headroom, and does not move the verdict, so a list
that comes back shorter does not flap, as long as nobody prunes it: `usabl floor prune` removes
an absent row, and that row then blocks as new when it returns, so prune after a real fix and not
after a short list. The residual stays open for every control that does not sit
in a keyed row, and for a barrier swapped in at the same row, control, and rule in one change.

`usabl baseline` scans the application twice, one scan after the other on the same tree, and
records only what both scans found. An identity both found is recorded at the smaller of its two
counts. Everything else is intermittent: a row the page showed in one scan only, or a tooltip the
scanner opened that was still fading out. Recording it would leave headroom on every run without
it, so it is left off the floor and listed in the baseline report by screen and rule, never by
element key, because a key can carry page text. An intermittent barrier is not accepted debt, so it
blocks as new on any later run where it appears. The report says so and names the ways out: fix
it, check the screen against fixed data, or waive the rule on that screen with an expiry. Coverage
must be complete in both scans; a partial baseline floors only the screens both scans saw cleanly.
The gaps the gate raises because the committed floor is old, the version 1 placeholder counts and
the version 1 or 2 floor that predates row keys, do not count against completeness here: they say
to regenerate the floor, and this is the command that does it. The gate hands those gaps to
baseline as a list of its own, and baseline drops exactly those. It never drops a gap for its ref or
its reason, because a check runner can return a gap whose ref is the floor file name. Every other
gap still counts.

The file carries a `version`. Version 1 wrote a placeholder count of 1 for every name and
structural entry, so those counts are not observations and the gate must not compare them.
Version 2 writes the observed count for every entry. Reading a version 1 floor that holds
name or structural entries produces a coverage gap, so the run reports `not_covered`
instead of a green it cannot support. Version 3 also keys controls in keyed table rows per row.
A version 1 or 2 floor is compared with its own keys, and when this run found barriers in keyed rows
on a screen the floor holds entries for, the gate adds a coverage gap: the floor recorded those
controls as one identity across rows, so a barrier fixed in one row and a new one in another leave
its count unchanged, and the run cannot prove no new barrier is hiding. The run reports
`not_covered` until `usabl baseline` regenerates the floor at version 3 and the diff is merged. A
version 1 or 2 floor with no barrier in a keyed row on its screens gets no gap. A version 1 or 2
floor that holds a row entry is refused, because no baseline wrote one. Waivers scoped to one
element key name the old key, so a waiver for a control in a keyed row must be rewritten with the
row key after the floor moves to version 3; until then the finding is not waived and blocks.
Both floor disclosures are decided inside `gate()`, not in the run path, because `gate()` is
exported and CI, the overlay and the page helper reach it directly. A check that lived only in
`run()` made the verdict depend on which door the caller came through. The gate weighs its own
gaps and names them in its summary; `run()` appends them to the Result's coverage so the gaps a
reader sees are the gaps the verdict was reached from.

Two floor entries may not share an identity (the same `screenId`, `rule`, and `elementKey`; the
layer is not part of it). The gate indexes the floor by that identity, so a second entry would
replace the first, and which one survived would decide whether a barrier reads as new or carried.
The floor is refused instead, with both entries named by position and never by key, because a key
carries page text. One parser reads the floor everywhere: in `usabl check`, in `usabl floor
prune`, in `usabl doctor`, and, again, inside `gate()` on the floor it is handed, so a library
caller that builds a floor by hand gets every check the file gets: the version, each entry's
fields and count, the screen id grammar, and the duplicate check. A refusal is an
`InputRefusedError` naming the field, for example `floor.entries[1]`.

`gate()` checks every other input it reads the same way, because a field of the wrong type is
read in a way that looks like a pass. A `nothingToCheck` of "false" is truthy and read as idle,
an `evidenceClass` of "Deterministic" never gates, and a `gaps` value with no length reads as no
gaps. So the gate reads each input field once, checks what it read, and decides the verdict from
that checked copy only. A getter that returned one value to the check and another to the gate
would otherwise put an unchecked value in the verdict. What it checks:

- `coverage` and every draft against the Result contract, with the reader `usabl comment`
  uses: `nothingToCheck` is a boolean, every list is a list, every closed set holds one of its
  values (evidence class, confidence, severity, gap state, provenance, profile), every text
  field is a string, and a draft's evidence has the shape the contract gives it. A layer only has
  to be a string, because the contract leaves layers open.
- The floor with the floor parser, and every waiver with the waiver parser the ledger file goes
  through, so a waiver's `created` and `expires` must be ISO-8601 UTC. The gate compares
  `expires` with its clock as text, which is only a date comparison in that format.
- `guardDivergedPaths` is a list of strings, and `now` is an ISO-8601 UTC timestamp.
- `cleanlyScannedScreens` is a real `Set`. Its members are read through `Set`'s own iterator
  and copied into a new set, and only that copy decides which floored identities may be marked
  `fixed`, so an object or a subclass that answers `has` for screens it does not hold cannot
  mark a barrier fixed on a screen nobody scanned.
- Every screen and surface id against the id grammar, as above.

### Debt history: a confirmed fix closes its slot

The floor's count is a high-water mark, so a fixed barrier used to leave headroom that a new
barrier could take, and read as carried, until someone ran `usabl floor prune`. The debt history
closes that slot after two confirming observations. If later scans of the same tree give
different counts, the allowance returns to its committed value. The committed floor sets the
maximum even when earlier records had reduced the allowance. A missing history uses that floor. A history that exists and cannot be read fails the run instead, and a local
history ref that moves during a session is drift; a record that goes away would give its slot
back. The code is in `src/history/`.

**Where it lives.** A branch in the team's own repository, `usabl/history`, holding append-only
JSON Lines files, one per month (`2026-10.jsonl`). Only the default-branch workflow that `usabl
install --ci` writes appends to it, after a scan of main. Its `history-scan` job runs `usabl history
record`, which scans every screen, the way baseline does, and writes one record to a file. Its
`history-append` job, which runs no application code, runs `usabl history append`, which commits the
record on top of the fetched branch with git plumbing, and the job pushes without force. No server
and no telemetry. A run reads the branch as git objects at `origin/usabl/history`, never from a
working tree, so a pull request cannot write its own history. The gate job already checks out with
`fetch-depth: 0`, which fetches every branch, so pull requests need no new step.

**What a record holds.** The schema version, the time, the commit, the run record bindings of the
scan (source tree, policy hash, runner version, scanner versions), the hash of the floor it was
compared with, and per screen its coverage: `full` when every scan of the screen had no gap,
`partial` otherwise. The source tree here is HEAD's tree when the working tree walk (section 8)
reads no change against HEAD, and otherwise the tree of the bytes on disk that a run record binds. A
fresh checkout reads unchanged whatever its line endings or LFS content, so one commit keeps one tree
id on every runner. It no longer runs `git add -A`, which ran the repository's clean filter program. Records are written by CI on main, where no
agent runs. For each floored identity on a full screen it holds the first 16 hex
characters of the SHA-256 of the identity key, the rule, the basis, and the observed count. A
count at or above the floor's count is recorded as seen. A count below it needs evidence that the
identity's part of the page rendered; otherwise the record holds no observation for it. An absent
identity is recorded as zero only when the gate's own rule (`paydownConfirmed`) shows that. A
nonzero count below the floor's is recorded only when the screen's readiness signal held: the
barriers the scan drew are themselves elements at the identity, so seeing them does not show that
the rest of the content rendered. Without this, a screen whose header mounted and whose content did
not would record a lower count, two such scans would release debt that was never fixed, and the
next pull request that renders everything would block as a regression. No element key and no page
text. The parser refuses any field it does not know, so a record cannot carry text the writer
did not put there.

**Confirmed fixed.** Two consecutive observations of an identity, each from a full scan of main and
each written against the same floor, below its accepted count. The accepted count then becomes the
higher of the two, so a page that shows either reading again is not a regression. A scan that holds
no observation of the identity (the screen was partial, or its count was below the floor's with no
render evidence) is skipped. It neither confirms nor breaks the pair. A further pair below the new count
lowers it again.

**Intermittent.** Two observations of one identity on the same source tree with different counts.
The code did not change and the reading did, so the barrier comes and goes with the page content.
It gets its full floor count back, is labelled intermittent, and is never released again under this
floor. This covers a confirmed fix that reappears on an unchanged tree, and a row that shows in one
scan of main and not the next. Each identity is judged on its own, so a row identity is judged by
its own row and never by how many rows the table showed. A fix that comes back after the code
changed stays closed, because that is a regression. Unrelated pull requests are not affected
either way: they do not scan the screen.

**How a run is judged.** Against the effective floor: the floor as committed (read from the trusted
ref in CI), with each identity lowered by the fixes confirmed in records written at the base commit
or one of its ancestors. A record on a commit the base does not contain, for example one from a
newer main, does not apply. The base is not the same commit in CI and locally. The generated
workflow, and this repository's gate, pass `github.event.pull_request.base.sha`, which is the tip of
main when the event fired, so CI reads the floor there and applies every record on main up to that
tip. The Stop hook and `usabl check --branch-scope` judge against the commit the branch started
from and, when the tip of the trusted branch is ahead of it, against that tip too (`RunOptions.mainTip`).
The history is read once, the floor is lowered by the fixes confirmed at each, and the gate judges
with the stricter of the two: the lower count at each identity, so never more than the floor at
the starting commit accepts (`stricterFloor` in `src/trust/stricter-floor.ts`). An identity whose
lower count is zero is left out, and an entry for a keyboard walk that was cut short is kept as it
is. So a branch that is behind main, where a record on a newer main commit confirmed a fix, reads
REGRESSION locally as it does in CI, and the block adds "This branch is behind the trusted
branch. CI judges a pull request against the tip of the trusted branch, and main confirmed fixes
there after this branch left it ..." with the step to merge in the trusted branch, which it names
under `trusted branch:` inside the untrusted frame.
`Result.debt.mainTip` gives the tip, whether it was judged, how many identities it lowered, and
why it was not judged. When the history cannot be read at the tip, the floor at the starting
commit is used, the verdict line says "tip of the trusted branch not judged" in its brackets, a
notice gives the reason, and no run record is saved. Only records with the same floor hash count toward a release or an
intermittent label, because a floor written again by `usabl baseline` or `usabl floor prune` is a
new acceptance by a person and starts a new history. The effective floor has the floor's version
and scope, never an identity the floor lacks, and never a count above the floor's. An identity whose
accepted count reaches zero is left out, so a barrier that returns there is new. `run()` builds it
with `loadDebtTracking` and hands it to `gate()` in place of the committed floor; the gate itself is
unchanged. Only a version 3 floor is tracked. A version 1 or 2 floor counts the rows of a table
together, so an observation cannot say which row was fixed, and the gate already asks for a new
baseline when such a floor meets a keyed row.

**Missing or unreadable history.** No history reader (a library call), no branch, a floor before
version 3, or a base commit usabl cannot resolve: the run is judged against the floor as
committed, exactly as a run without history, and `Result.debt` says tracking is off and why
(`no-reader`, `no-history`, `old-floor`, `no-base`). A local run cannot tell a history ref that was
deleted from one that was never fetched, so with no branch the pull request comment and `usabl
debt` say that, and `usabl check` prints a `debt tracking:` note that says it too, when the floor
holds debt. CI reads the history ref it fetches.

**A shallow clone.** A history branch exists and git reports the clone as shallow (`git rev-parse
--is-shallow-repository`): tracking is off with its own cause, `shallow`, checked before the base
is resolved. git cannot list every commit of main there, so usabl cannot tell which records apply.
The run is not judged quietly with the committed floor, because that floor may still accept an
accessibility barrier main confirmed fixed. When the change shows an accessibility barrier the
committed floor accepts (a carried finding), the gate raises a not-covered gap on
`.usabl-evidence.json` that says the clone is shallow and to fetch the full history with `git
fetch --unshallow` or check out with `fetch-depth: 0`. A run with no carried finding is judged as
it would be with the history, because the history can only lower the floor, and a lower floor only
turns carried findings into new ones. With no history branch, a shallow clone is `no-history` as
before, with no gap. The generated workflows check out with `fetch-depth: 0`.

This holds on every path that reads the history: a plain run, the CI judge (`usabl check
--trusted-ref`), and the Stop hook. The judge and the Stop hook read the history through readers
that wrap the git one, and each passes every method of the reader on, `isShallow` included; a test
fails when a method added to the reader is not passed on. A history reader that cannot say whether
the clone is shallow is read as shallow, never as a full clone, and the gap then says the reader
does not answer `isShallow` and to give `run()` one that does; a reader whose answer fails makes
the history unreadable. So two setups now end as this
gap until the full history is fetched: the Stop hook in a shallow clone, and a hand-written CI
workflow that checks out with a short depth (`actions/checkout` defaults to depth 1) and fetches
`usabl/history`. The gap tells each to run `git fetch --unshallow`, or to check out with
`fetch-depth: 0`. The generated judge fetches the base commit only when its full clone lacks it,
as when the base branch was rewritten after the event. That fetch has no depth, so the clone stays
complete.

A branch that exists and cannot be read fails the run: no verdict, exit 4, and a summary that names
the cause and says to run `git fsck` and fetch the history again. Before, it turned tracking off,
which gave back every slot the history had closed, so an agent that overwrote one record object in
`.git/objects`, or appended a line that does not parse, made a regression read as carried debt.
The history is read through the checked reader in `src/deps/worktree.ts`: the commit the ref
names, its tree, and each record blob are hashed and compared with their ids, whether git keeps
them loose or in a pack. A missing object, an object of another type, bytes that do not hash to
their id, a month file that is a folder, a link, or a submodule, and a ref that names a commit git
cannot find each fail the run. Before, git returned the stored bytes, and a ref to a missing
commit read as no branch at all. `usabl debt` reports such a history as `unreadable` and does not
fail, because it decides nothing. A history with one line usabl cannot read is unreadable as a
whole, because skipping the line could skip the observation that keeps two absences from being
consecutive. The reason names the file, the line, and the field, never the value. In a blobless
partial clone the record blobs stay on the remote, and usabl never fetches, so a local run there
fails with the command that fetches them.

**How history compares with the committed floor.** History can reduce the allowed counts on floor identities. A lower
count can turn a carried finding into a new one, and can take away a `fixed` finding, a headroom
line, or an unconfirmed notice. It cannot add a carried finding. It cannot remove a gap a screen
needs: a version 3 floor raises neither of the floor version gaps, and the one other floor gap,
for an old `keyboard-walk-truncated` entry (section 7.3), only asks for the floor to be
rewritten. If the history drops such an entry, that gap goes with it, but a walk that is still
cut short gives its screen its own gap on every run. A conflicting count for the same source tree can restore an allowance that
earlier records had lowered. Removing a record can also restore that allowance. Neither can
raise it above the committed floor. Records naming identities outside that floor are ignored. In CI the history is the ref the job fetches, and git checks every object
it fetches. Locally an agent can move `origin/usabl/history` or overwrite its objects: a damaged
object fails the run, and the session pins catch a move during a session (see the debt history
head under the session pins). A move before the first stop of a session, or a run with no pins
such as `usabl check`, cannot be caught locally, because no trusted local copy exists to compare
with; CI is not affected. Which records apply is read by walking the base's commits with `git
rev-list`, which reads parents as git stores them. Grafts, replace refs, and the commit-graph file
are turned off for that walk. A `.git/shallow` file that names a commit of main between the base
and the scanned commit, or a loose main commit overwritten without its parent line, still stops
the records applying, and a forward move that appends a forged record, such as one that marks a
fixed identity intermittent, still gives the slot back. The history pin sees none of them, because
the history head does not move or moves forward. During a session the accepted debt pin catches
all three (see the accepted debt under the session pins): the count the floor accepts at an
identity rises, and a later stop blocks as drift. Before the first stop, and in `usabl check`, they
still turn a regression into a pass locally. A `.git/shallow` file is the exception: git then
reports the clone as shallow, so the run has tracking off with cause `shallow`, and a change that
shows an accessibility barrier the committed floor accepts is a coverage gap, not a pass (see A
shallow clone, above). A forged history can still lower
counts and block pull requests. Protecting the branch with a ruleset (no force push, no deletion,
updates only from the default-branch job) is the hardening for that, and it is optional.

**Determinism.** The fold is pure over the floor and the records in append order, and ages count
whole days from the run's clock, so the same tree, floor, history, and date give the same verdict.

**What a run reports.** `Result.debt` carries the counts: barriers the floor accepts, barriers this
run accepted, fixes main confirmed, barriers this run did not see (counted as fixed in this change
until main confirms them), what remains, the age in days of the oldest remaining barrier, and how
many are intermittent. The pull request comment prints them as one line, and `usabl debt` lists the
remaining debt by screen and rule (section 11.4).

**What this still cannot catch.** Between a fix landing and its second confirming scan, the slot is
still open, as it was before. A barrier swapped in at the same collapsed identity in the same change
never moves a count. A history that starts with two absences of a floored row on an unchanged tree
releases the row, and a pull request that shows the row before the next scan of main blocks once;
that scan then marks it intermittent. First-seen dates start with the history, so debt older than
the first record shows the first record's date. An identity hash of a short name can be guessed by
someone who can read the branch, but such a reader can already read the floor, which holds the key
itself. A release in the middle of the history is never flagged when the two absences came from
different trees: the fold sees two clean scans of main and releases the slot, even if one tree
rendered the screen differently. A record appended twice with the same content counts once.

### The overdue debt policy

Accepted debt can have a deadline. The policy is off unless `usabl.config.json` holds
`"debtPolicy": { "enforce": true }`; `usabl debt policy on` and `usabl debt policy off` set it.
With it absent or off, nothing about a run changes: the gate gets no deadlines, and the Result,
the run record, the pull request comment, and the summary are the bytes they were. A test runs the
golden scenarios with the policy absent, off, and off with `maxAgeDays`, and compares them byte
for byte.

**Deadlines.** Two sources give an accepted identity a deadline, and the earlier one applies:
- `debtPolicy.maxAgeDays` (a whole number from 1 to 36500): the first-seen date from the debt
  history plus that many days. It needs the history workflow. An unknown age is never read as
  "not overdue" (see Unknown age, below).
- `due` on an evidence floor entry, written by `usabl baseline --due <date>`. The date is
  `YYYY-MM-DD` (midnight UTC) or a full ISO-8601 UTC time. A date in year 0000, a day that does
  not exist, and a date that has already passed are refused with exit 2 before anything is
  scanned: debt due in the past would block every pull request on its screens at once. "Already
  passed" is judged in UTC, and the refusal says so: west of UTC in the evening, today's date in
  UTC is already tomorrow's. A plain
  `usabl baseline` keeps the due date an identity already had. `due` is not part of the floor
  hash. With only due dates, no history is needed.

With the policy on and neither set, nothing is overdue, and `usabl debt` and `usabl doctor` say
so and how to set a deadline.

**What the gate does.** The run computes the deadlines (`src/history/policy.ts`) from the policy,
the floor, and the debt history, and passes them to the gate as an input, with the run's injected
clock. The gate checks them once on input like every other field. Debt is overdue when its
deadline is at or before the clock. Overdue debt on a screen the change touches, with a count
above zero, sets the blocking failure and gives a regression; the meaning line says the change
touches a screen with overdue accessibility debt. Debt the change fixes, or that a live waiver
covers (the gate's own `waiverMatchesFinding` rule), does not block. Overdue debt on any other
screen gives one warning line and never blocks. The policy only adds a reason to block. It never
removes one, never lowers a floor, and never turns a gap into a pass. The policy is read from the
same config the run uses, so in CI and under the guard it is the trusted config when a change
edits it, and a change cannot turn the policy off for itself. In CI, the policy and the
`overdue-debt` job need an engine pin from this version or later; an older pinned engine drops
`debtPolicy` without an error, so CI does not apply the policy while the local CLI and the Stop
hook do.

**Unknown age.** With `maxAgeDays` set, the run also hands the gate the accepted identities whose
first-seen date it does not have, with the real cause: tracking is off (no reader, no history
branch, a floor before version 3, a base usabl cannot resolve, or a shallow clone), or tracking
is on and no full scan of main in the history has seen that debt on its screen. Such debt on a
screen the change touches, that the change does not fix, that no live waiver covers, and that is
not already overdue by a due date, may be overdue. The gate raises one not-covered gap on
`.usabl-evidence.json` that says the policy is on with `maxAgeDays`, that usabl could not tell
how old that accepted debt is, why, what to do about the cause, and that fixing those
accessibility barriers or waiving the rule also clears it. On a screen the change does not touch it gives
nothing: that debt never blocks, and the tracking line already says why ages are missing. With
only due dates, or with the policy off, nothing changes.

**Waivers.** A live waiver over debt with a deadline or an unknown age keeps it from blocking. On
a screen the change touches, the end of the earliest such waiver is a time the run record binds (see
`debtDueAt`), because when it ends a run would block or have a gap, even when the run did not see
that debt.

**What it shows.** `Result.overdueDebt` lists the blocking and the warning entries by screen and
rule, with counts, due dates, ages, and the source of each deadline. It carries no element key
and no page text. The pull request comment adds an "Overdue accessibility debt" section that
frames each line as untrusted data, and the summary lists the same lines with the next step. The
Stop hook lists each blocking line under its step, inside the untrusted frame and at most ten,
and says that a person accepts the debt again with `usabl baseline --due`, `maxAgeDays`, or a
waiver, each a reviewed change to a guarded file. The overlay lists the same lines and next step
after the current screen's findings.

Overdue debt notices use the same screen and rule labels in the CLI, pull request comment,
terminal summary, Stop hook, and overlay. They hide credential-like URL parameters and rule
identifiers before they print the entry. The floor keeps the identifiers it uses for matching.

**On main.** `usabl debt overdue` lists overdue debt on the trusted branch. It exits 0 when the
policy is off or nothing is overdue, 1 when something is overdue, and 4 when the history cannot
be read. The history workflow runs it in its `overdue-debt` job after each append, as its own
check. It decides no pull request. With `maxAgeDays` set and tracking off, it and `usabl debt` say
that only due dates were checked, even when the floor holds no debt. With `maxAgeDays` set and
tracking on, they say how many accessibility barriers no full scan of main has seen on their
screen, and that `maxAgeDays` was not checked for them.

**What this still cannot catch.** Tracking issues for overdue debt are not built: they need the
`issues: write` permission in the history workflow. A deadline from `maxAgeDays` moves when the
history moves, so a forged history that resets first-seen dates can delay a block (Threat 13). A
change of finding identity, for example when a change to usabl forms a row key another way,
restarts the `maxAgeDays` age, because first-seen dates are kept by identity, and a re-baseline
drops the due date unless `--due` is given again, because due dates are kept by identity too.
Until the next scan of main records the new identity, the policy gives the unknown age gap on a
touched screen, so nothing passes; after it, old debt reads as new. The floor diff shows the due
date removed, but nothing shows the age reset.

### The ledger: how long accessibility barriers stay open

`usabl debt ledger` lists every identity that was ever in the evidence floor on the trusted branch:
when it was first seen, whether it is open, fixed, left the floor, or reopened, and how many days
it was or has been open, with the way each number can be wrong. It is measurement only. It scans
nothing, mints no verdict and no run record, never blocks, and writes a file only when `--out` names
one. No verdict path loads it: the gate, the run, the stop hook, the CI enforce step, and
`checkPage` are checked by a test that walks their imports and fails if any of them, or the
overlay host, reaches `src/cli.ts`. The CLI, which CI runs for `check` and `enforce`, loads the
ledger only by a dynamic import inside the `debt ledger` command, and the same test fails if a
static import comes back. The code is `src/history/ledger.ts` (the pure builder), `ledger-git.ts`
(the two readers), and `ledger-report.ts` (the command).

**Sources, in this order of trust.** First, the floor file's own history on the trusted branch:
every commit on the first-parent line of `--trusted-ref` (default `HEAD`) that changed
`.usabl-evidence.json`, read as committed objects. A merged branch counts at its merge commit. The
commit where an identity enters the floor opens a span, and the commit where it leaves ends it.
Second, the debt history at `origin/usabl/history`: records that confirm a floored accessibility
barrier fixed, and records that show it seen again. History records are replayed in the order of
the commits they scanned on the first-parent line, never in the order they were appended. Run records
are not a source, because a run record holds counts and no identities. Nothing is read from the
working tree. On `HEAD` of a feature branch, the floor history includes that branch's own floor
commits.

**One row per identity.** The identity is the one the floor keys on: screen, rule, and element
key, row scope included. A row holds the screen, the rule, the element key as the floor stores it,
first seen (commit and committer date), state, last change (commit and date), its open spans, days
open, the two bounds below with their reasons, and the last full scan of main that saw it.

- **Fixed.** Only the history shows a fix: two consecutive full scans of main, written against the
  same floor, that both see no accessibility barrier at the identity. The fix is dated at the
  second scan's commit. A scan with a gap on the screen is skipped and neither confirms nor breaks
  the pair. A scan that still sees some accessibility barriers there keeps the row open. A record
  the ledger cannot place in time blocks a fix for every identity it observes, because it may sit
  between the two scans.
- **Left the floor.** An identity that leaves the floor with no such pair of scans before it. A
  fix, a floor reset, a re-baseline, a prune, a renamed screen, and a changed accessible name all
  look the same here, and usabl cannot tell them apart without the history. Both bounds are set.
- **Reopened.** An identity that closed, by a fix or by leaving the floor, and came back: a later
  scan sees it after a fix, or a later floor holds it again. It is one row with every span listed
  and days open as the sum of the spans. The text follows how the last span ended: "reopened, open
  now", "reopened, fixed again" (a fix the history showed), "reopened, left the floor again", or
  "reopened, open until a gap".
- **Intermittent.** Two scans of the same source tree that see different counts show the
  accessibility barrier comes and goes with the page content. The ledger then withdraws every fix
  the history confirmed on that row, whether or not the row reopened since, and labels the row
  intermittent. A withdrawn span ends where the floor alone says it ends. Debt tracking never
  releases such an identity again either.

**Which way a number can be wrong.** Every row carries two facts, each with its reasons.

- `mayBeMore`: the true number could be larger. The row was already in the floor the first time
  its screen was floored (the first baseline, a screen floored for the first time, or a partial
  floor that was widened), it was in the oldest floor a shallow clone holds, it entered or ended at
  a gap in the floor history, it left the floor, or commit dates go backwards along it.
- `mayBeLess`: the true number could be smaller. There is no usable history for it (no history, an
  unreadable one, or a history hash it shares with another identity), the history is on but no
  full scan of main saw it during one of its spans, a span is counted past its last sighting (see
  below), a record that touches it could not be placed in time, it left the floor, or commit dates
  go backwards along it.

The table prints "N days" when neither holds, "at least N" for `mayBeMore` only, "at most N" for
`mayBeLess` only, and "not known (N by the floor)" for both. N is always the sum of the spans. The
floor is accepted debt, not proof that an accessibility barrier is still on the page, so a span no
scan saw is never called a lower bound. A row still open also shows the date of the last scan that
saw it, when one did. The part of a span after its last sighting is such a stretch too
(`not-seen-since`). It applies to three kinds of span that a scan saw. A span open now counts to
the head commit, and it is exact only when the scan of the head commit saw it. A later scan that
sees none is not a fix on its own (a fix needs two in a row), but the row is no longer exact. A
span that ended at a gap in the floor history counts to that gap, and no scan sees a row at the
commit where it left the floor, so such a span is never exact. A span the history fixed counts to
the second clean scan, and the fix may have landed at any commit after the last sighting, so a
fixed row is never exact either: it prints "at most N", or "not known" when it may also be older,
and the fixed totals have no median. A span that left the floor already carries both bounds.

**First seen is the earliest evidence.** It is never presented as the day an accessibility
barrier was introduced. One in the first floor ever committed shows that commit's date, and the row
says "seen at the first baseline; may be older".

**Dates and days.** Committer dates in UTC. A committer date marks when a commit was made, not when
it reached the branch. A span counts whole days, the floor of elapsed hours over 24, and days open
is the sum of the spans, so a reopened row can lose up to a day per span. An open span ends at the
committer date of the commit the trusted ref names, and the output names that commit and its
date. The command reads no clock, so the same repository state gives byte-identical output, and an
old ref counts to its own date. When a later commit on the line is dated before an earlier one, the
row says that commit dates are out of order, a span that would be negative counts as 0 days, and
both bounds are set. Nothing is clamped silently.

**When history is incomplete.** The ledger names the rows a gap touches and why, never fills it
with a guess, and never drops a row.

- A shallow clone (`git rev-parse --is-shallow-repository`): rows in the oldest floor the clone
  holds may be older.
- A floor rewritten to a new version: an identity that leaves the floor there is not called fixed
  or left. Its row is "open until a gap", counted to that commit, and it may have stayed open after.
  An identity that enters there may be older under an earlier key.
- A floor that could not be read at a commit, or a floor file that was deleted: the same rules,
  counted from that commit.
- A missing or unreadable history branch: every row says a fix main confirmed would not show, and
  so may be smaller. An empty ledger says the history is missing too.
- A history record whose commit the ledger cannot place on the first-parent line: it is not used,
  it blocks fixes for what it observes, and the rows it touches say so.

**Limits.** Each floor version is cut to its version, its scope, and its identities as it is
read, and an identity held by many floors is one shared object. When the floor history holds more
than 2,000,000 floor entries across its floor commits, or one git read prints more than 256 MiB,
the command says the limit, says it did not run, and says to name a narrower ref with
`--trusted-ref`, or to run it in a full clone if the clone is shallow. The git readers pin their
output against the person's git config: `--no-show-signature`, `--no-color`, `--no-decorate`,
`log.follow=false`, replace refs off, and a format of commit ids and epoch seconds only.

**Output.** The terminal view is a table sorted by days open, longest first, then a totals line
with the number of open, fixed, left the floor, and reopened rows. The median and the longest of
each are taken over the rows where neither bound holds, the line says how many those are, and with
none there is no median. `--json` prints the full ledger and `--out <file>` writes it to a file.
Every string printed, in the table and in the JSON, goes through the published scrub first,
because an element key, a screen id, or a rule can carry page-derived text. The ledger makes no
claim about how fast a team fixes things and no claim about compliance. No result on a real
repository is claimed here: the hand count in `test/history/ledger-git.test.ts` is a scripted
history.

**Exit codes.** 0 when it ran. 2 when no commit on the trusted ref ever held a floor. 4 when the
folder is not in a git repository, the ref does not resolve, git cannot read the history, the
history is larger than the limits, or the ledger's own check finds spans that overlap or count more
days than have passed since first seen (a bug, so it prints no numbers).

### Failure taxonomy

- No UI-touching files: nothing to check (`verdict: null`, exit 0). Not `not_covered`.
- UI files changed that do not map to a screen: `not_covered`.
- A screen fails to load or CDP disconnects: `not_covered` with reason.
- A change edits rules, config, evidence, or waivers: `approval_required`.
- A scanner version cannot be read: `not_covered`.
- Any unhandled error: fail open with disclosure, never silent.

---

## 10. Guard and trust model

Two-tier, honestly scoped.

### Local (tamper-evident)

The trust anchor is git HEAD. Every guarded path must exactly match its committed
content. A divergence forces `approval_required`. This is tamper-evident, not
tamper-proof: an agent with shell access can edit and commit anything. The guard
catches the change and refuses to issue a trusted verdict, but it cannot prevent the
edit.

### CI (trusted-ref policy read)

CI requires `--trusted-ref` (a forge-supplied base revision). Config, evidence,
waivers, and rules are read from the trusted base's git objects, each checked against its id
(see "Reads at a ref"), never from the PR working tree. Combined with CODEOWNERS + branch protection (when the host allows it), a PR author
cannot influence what policy they are judged against.

`usabl check --trusted-ref <name>` finds the commit the name gives once, when it starts, before
anything else reads it, and every trusted read of the check is at that commit: the guard, the
change listing, the config, the requirements, the floor, the waivers, the judge's config, and the
debt history's base. Each read found the name again before, so moving `origin/main` to a commit
with a live waiver just before the waivers read made the check read that waiver, which the guard
never compared, and a barrier that should fail the check read as No new accessibility barriers found by automated checks. (exit 0, where the honest
answer is 1). What the check prints still names the ref as typed. A name that names no commit when
the check starts is read by name as before, and the change listing, its first read, fails with
git's error for it. The Stop hook and `--branch-scope` already pass a commit id.

`usabl enforce policy` lists the PR head and the trusted ref once each, with `-z`, and selects
the guarded files with the same matcher the local guard uses (see "Guarded path matching"). For
each guarded file that differs, the owners come from the last `CODEOWNERS` rule that matches it.
The check refuses a path no rule matches, a path whose last rule names no owner, and a path whose
last rule names an org team or an email, because usabl cannot resolve team membership or match
an email to a login. It refuses the whole file on a pattern it cannot parse (`**`, `!`, `[ ]`,
`\`, or a wildcard before the last segment), on an owner that is not a `@user`, an `@org/team`, or
an email, and on a `#` inside a pattern or owner (one that does not follow whitespace), because
GitHub may read such a line another way, so the last match is unknown. A `#` at the start of a
line or after whitespace starts a comment. A team or email line that is not the last match for a
changed guarded path does not block. Every other path needs an approval of the current head from
one of its users who is not the author. The approval counts only when GitHub reports that user's
permission on the repository as `admin` or `write`, read from
`GET /repos/{owner}/{repo}/collaborators/{login}/permission` once for each approving code owner.
On a public repository anyone can submit an approving review, so a login in `CODEOWNERS` that lost
its access, or a name someone else registered, would otherwise pass. An approval from a user with
`read` or `none` does not count, and the output names the reviewer and the permission. A read that
fails for any reason (network, an error answer, a body usabl cannot read, a value outside the
four) never counts as write, and the output names the reviewer and the cause: for a 404, GitHub
has no readable user by that login on this repository; for a 401 or 403, the job's token needs
read access to repository metadata; otherwise, the permission could not be read. A code owner
login is asked about only when it holds letters, digits, hyphens, and underscores, starts with a
letter or a digit, and has at most 100 characters, so a managed user login such as `mona_acme` is
read. A login in another form is not asked about and does not count. A later request for changes still retracts an approval. The permission is the
one GitHub reports when the check runs, not when the review was given. GitHub maps the maintain
role to `write` and the triage role to `read`. `usabl doctor` reports the same limits in the same
words under policy scope.

For the forms GitHub's CODEOWNERS documentation shows, a pattern matches the way the
documentation says, and a test holds every documented example usabl supports. A leading slash
anchors at the root, a slash-free pattern matches at any depth, and a trailing slash owns
everything under the folder. A wildcard in the last segment of a pattern with a slash does not
match through a parent folder: `docs/*` matches `docs/a.md` and not `docs/b/c.md`. A form the
documentation does not show is read every way it could be read, and the check refuses a path when
those readings disagree for it and that rule could be its last match. The open readings are: a
pattern with an inner slash and no leading slash (`src/gate/`) may anchor at the root or not; a
slash-free pattern with no trailing slash, a name (`gate`) or a wildcard (`*.js`), may or may not
own a folder whose name it matches, such as `src/lib.js/`; and `?` may be a wildcard or a literal.
The refusal names the pattern. Doctor reads a present workflow file whose last match is unknown as
unknown. The policy check and doctor read each line with one line reader.

### Guarded path matching

Every `guardedPaths` entry is first read in one canonical form, the form git prints a path in. A
leading `./` and every `.` segment are dropped, repeated `/` are collapsed, a trailing `/` is
dropped, a `..` segment takes away the segment before it, and `.` alone is the whole tree. So
`./src/gate/`, `src/gate//`, and `src/gate` guard the same files. Every later step reads that
form. Nothing compares the raw entry text with git output.

A brace group is expanded before anything else, as Node's glob does, and each expansion is put
through the canonical form and the matcher on its own. So a `.` or `..` inside a brace alternative
is read as the path it names: `{.,b}/y.json` guards `y.json` and `b/y.json`, and
`{policy,b/..}/rules.json` guards `policy/rules.json` and `rules.json`.

The guard never throws because of what an entry says, and never guards less because it cannot
read one. An expansion in a form the matcher cannot evaluate the way Node's glob does is read wide:
a brace range such as `{1..3}` or `{a..c}`, `?`, `[ ]`, `( )`, a `\` escape, or a nested or
unbalanced brace guards the literal folder above the first segment the matcher cannot evaluate, so
`policy/rule{1..3}.json` guards `policy/`. An expansion with no such folder guards the whole tree:
one that starts with `/`, one with a `..` that leaves the root, and one with a `..` anywhere after
a wildcard, since a wildcard can stand for any number of folders and a later `..` can climb above
any of them, so `policy/*/../../x.json` guards the whole tree. A brace expansion that is empty or
names the root, as in `{,}`, guards the whole tree too. An entry with more than 256 brace
expansions is not expanded, because the local guard lists the working tree once for each
expansion. At 256 a local check took about 0.4 seconds on an idle machine and up to 1.5 seconds
on a heavily loaded one, and at 65,536 it took about 31 seconds, long enough for a Stop hook to
time out. The time depends on the machine. Such an entry guards the literal folder above its first
brace group, so `policy/` followed by nine `{a,b}` groups guards `policy/`. It guards the whole
tree when there is no such folder, or when an expansion can join two dots into a `..` that climbs
out of it. The count is taken before anything is expanded, so an entry of any size is read at
once. The same reading is used at the trusted ref, at HEAD, and on the working tree, so a change
there needs a code owner's approval, and the pull request that repairs the entry can merge with
one. `usabl enforce policy` names each
entry read this way, in every outcome, and says how to write it; `usabl doctor` does too. A local
run has no field for that sentence, so its Result names only the changed files.

Config load refuses every form the guard can only read wide, so a new config never holds one. It
refuses the glob forms above in every glob list and says to list the alternatives of a range with
commas. In `guardedPaths` it also refuses an entry that starts with `/` (and shows the same path
without it), one with a `..` that leaves the root, one with a `..` after a wildcard or a brace
group, one with a `.` or `..` segment inside a brace alternative, one with a brace alternative that
leaves the path empty, and one with more than 256 brace expansions, and says how to write each. It
reads a segment as a pattern with the guard's own test, so a `..` after a segment with any pattern
character, a stray `}` included, is refused, as in `a}/../x.json`. Entries that loaded and
worked before still load and read in canonical form: `./src/gate/`, `src/gate//`, `.`, and
`a/../b` outside braces and before any wildcard. An entry with more than 256 brace expansions
loaded before and no longer does; split it into several entries. An older config, or a trusted
ref's config, can hold a refused form, and the guard reads it wide as above. An empty entry is the
whole tree.

The same cap holds for `uiFileGlobs`. The matcher builds one pattern for each brace expansion of
an entry and tests every file against each, so a short entry with many brace groups can take a long
time or exhaust memory. Config load refuses a `uiFileGlobs` entry with more than 256 brace
expansions, names the entry, and says to split it or use a wildcard for the part that varies. The
entry is never cut to fewer patterns, so no UI file it names drops out of the check. The count is
taken before anything is expanded. The cost of matching also grows with the length of each
pattern and with every entry together, and a pattern of about 100,000 characters made the regular
expression engine throw. So config load also refuses an entry that expands to a pattern longer
than 1024 characters, a list whose entries expand to more than 4096 patterns in all (sixteen
entries at the cap), and a list whose patterns hold more than 262,144 characters in all (at 4096
patterns of 1024 characters, each changed file took about 20 ms to match). Each entry's pattern
is built and run once at load, so one the engine cannot build is a config refusal, never a crash
in a run. The planner builds each entry's matcher once per run, not once per changed file.

Every other policy glob list is matched the same way and has the same bounds: the 256 cap on each
entry, 1024 characters for each pattern, 4096 patterns and 262,144 characters in all, and the build
at load. The lists are `discovery.wideBlastGlobs` and `guardedPaths` in `usabl.config.json`, and
`sharedGlobs` in `usabl.docs.json`. Each refusal names the list and the entry, as
`discovery.wideBlastGlobs entry "..." has brace groups that expand to more than 256 patterns`. A
`guardedPaths` entry past the 256 cap keeps its own message, which says the guard would read it
as a wider folder. No other list in either file is a glob: `surfaces[].files`, `localFiles`, and
the docs page `sources` are exact paths.

The `requirements` value names a folder, and the requirements loader accepts any folder name, such
as `requirements (v2)`. The guard reads it, and the always-guarded ledgers, as literal paths: no
glob rule applies to them. A `guardedPaths` entry with the same text as `requirements` is read both
ways, as that path and as a glob, and the guard guards what either reading matches, so
`requirements: "policy/*"` with `guardedPaths: ["policy/*"]` guards `policy/rule1.json`.

Config load refuses a `guardedPaths` entry with white space at the start or end, and shows the
entry in quotes. The limit that remains: an entry that is a valid path but names nothing, such as
a typo or a look-alike letter, guards nothing, in CI and locally. `usabl doctor` is where it
shows: it reports a literal entry that matches no file in the last commit as guarding nothing
today. An entry that differs from its folder only in letter case or accent form guards that folder
(see the folded lookup below), though on a file system that keeps case doctor still reports it as
guarding nothing.

One matcher selects the guarded files from a list of paths. A literal entry matches itself and
every file under it, as a folder; the whole tree matches every file. A glob entry (one that holds
`*` or a brace group) matches the files it names and every file under a folder it names, with
Node's dot rule: a wildcard does not match a name that starts with a dot, as `fs.glob` does. A dot
written in the pattern still matches. So a dot-named file under a glob entry, such as
`policy/.override.json` under `policy/*.json`, is not guarded, locally or in CI. Under a literal
entry a dot-named file is guarded, in CI because git lists it, and locally also when it is new
and untracked, because the local guard lists the dot names there.

The two places select from different lists:

- `usabl enforce policy` lists the trusted ref and the PR head once each, recursively, from
  checked trees (see "Reads at a ref"), and the matcher selects from those two listings. It reads
  no working tree.
- The local guard lists the trusted ref and HEAD the same way and selects with the same matcher.
  It then adds, as found, what `fs.glob` finds on the working tree for each entry and for
  everything under it. That adds files on disk that no commit holds, such as a new untracked file
  under a guarded folder. The HEAD listing holds a file deleted locally, so that file is still
  compared. For a literal entry and for an entry read wide, it also lists the dot-named files and
  the files in dot-named folders under the folder it guards, which `fs.glob` skips under `**`, so
  such an entry guards them on the working tree as the git listings do. It leaves out `.git/` in
  that dot listing, because git never tracks it.
- A literal entry, such as the requirements folder, is listed on the working tree by its name,
  never through a pattern: the files under it with the entry as the walk's start. Its path is also
  looked up one part at a time from the root with `lstat`, the way the file system opens it, so a
  volume that ignores case finds a name written in another case. The first part that is a link, a
  file, or anything but a real folder is listed by its own name: the entry itself when it is a
  file or a link, or a folder above it that is now a link or a file, since a path below a link
  reads as nothing on both sides. A link committed above a literal entry is therefore reported on
  every check: every local stop blocks as approval required and `usabl check` exits 2, while the
  CI policy check reports the link only when the link or the folder it points at changes, or when
  the link does not resolve (below), and `usabl doctor` does not name it, so on a pull request
  that leaves a resolving link and its folder alone no approval clears it. Name the real folder the
  link points at in the entry instead.
- The same lookup runs for the literal part of a glob entry, the folders before its first
  wildcard (`a/policy` for `a/policy/*.json`), on the working tree and at both refs. Before, only a
  literal entry's path was looked up, so a link above the literal part of a glob entry hid every
  file the entry matches, and the stop, `usabl check --trusted-ref`, and the CI policy check all
  passed. A committed link above a glob entry now blocks every local stop as it does for a literal
  entry.
- Each part is matched against the names in its folder with letter case and accent forms folded:
  each character lower-cased from its upper case from its lower case, and the name in canonical
  decomposed form. This joins every pair Unicode simple case folding joins, and a few more, such as
  `ss` and the sharp s, so it can only guard more. On the working tree, each folder on the path is
  listed by name; listings of one folder that run together share one read, and its names are
  folded once. So on a file system that keeps case, a link `POLICY`, or a folder `Policy` and the
  files under it, is listed for the entry `policy`, as a checkout that ignores case opens them and
  as the CI policy check finds them in the tree. A repository that holds two names that differ only
  in case, such as `a/policy` and `A/policy`, on purpose: both are guarded, locally and in CI, and
  an edit under either needs approval. The local guard finds the folder in the other case on the
  working tree, and lists each entry's literal part at the trusted ref with names folded, so it
  also finds each file the ref holds in such a folder. It compares each file there with what the
  trusted ref stores at its own exact path, so an unchanged twin is no change and an honest stop
  verifies, while a new file, an edit, or a deletion there needs approval, and so does removing
  the whole folder from disk. An entry whose case differs from its folder's guards that folder
  the same way, and so does an entry in composed form (NFC) over a folder in decomposed form (NFD),
  as a tree committed without composing names holds it, such as `Policy/*.json` for the folder
  `policy`: an honest stop verifies as before, and a change there needs approval. Before the
  lookup by exact path, the local guard read nothing at the trusted ref for those files, so each
  read as changed on every check and every local stop blocked. A link inside such a folder is in
  the folded listing, so it is compared as any guarded link is: an unchanged link to a file is no
  change, and an unchanged link to a folder reads as changed on every local check, as it does in
  the folder spelled as the entry. A link above an entry is not looked
  up at the ref, so the guard never follows its chain there. The limit that remains: a message
  names such a file by the folder's own path, and a name in decomposed form prints as it is, so it
  can look the same as an entry in composed form. It is not escaped, because the CI policy check
  matches CODEOWNERS rules against the printed name. Write the entry the way the folder is written.
- The CI policy check makes that lookup in the tree at each ref, with names folded, and compares
  each part that is a link, a submodule, or a file as a guarded link is compared: its text, the
  path it resolves to, and what is there. git stores nothing below a link, so before, a pull
  request that added the link `a -> stuff` and `stuff/policy/p.json`, with nothing at `a/policy`
  on the base, passed the check, and after the merge `a/policy` resolved to the new file. The same
  link with the same target on both sides is no change; an edit in the folder it points at is
  one. Each link on the way is also followed inside the repository: its text is joined to its
  folder and the rest of the literal part, and that path is looked up again from the root, so a
  link inside the target folder is followed too. The folder the literal part resolves to, through
  a link or a name in another case, is listed at both refs, and each file there is selected when
  the entry would match it under the entry's own path, and compared by its own path. Before, with
  `a -> stuff` and `stuff/policy/p.json -> ../../other/p.json` on the base, a pull request that
  edited `other/p.json` passed. A link the lookup cannot follow, because it leads outside the
  repository or to its root, the chain passes 8 links in all, as a loop does, or its text has a
  `..` after a name taken from that text (see "Guarded file comparison"), has no target to
  compare, so it reads as changed even against itself, and the CI policy check reports it on every
  pull request, whatever the pull request changes. That fails closed: each such pull request needs
  a code owner's approval, and none passes unseen. A link to a folder outside the repository, or to
  one that holds no file the walk hashes, also stops `usabl check` locally with no verdict, since
  the walk refuses such a link. Three bounds keep the lookup finite, and each fails closed: at most
  8 links in one walk; at most 64 paths at one step, past which paths whose names fold alike stop
  the lookup with an error, locally and in CI; and at most 128 lookups of a part in one walk, for
  one entry at one ref. Each link sends the walk back to the root with its text, so without the
  last bound a few links with long texts made the CI check look up thousands of parts. Past it, the
  walk stops, the entry's literal part is reported as changed, and the check's message names the
  entry and says why. Each listing is read once per check. The parts of every entry are read in one folded
  listing per ref, and a link or a name in another case that leads elsewhere adds a listing per
  ref. The local guard looks up a link above an entry on the working tree only, so such a link
  that the trusted ref holds and the working tree no longer does is not reported locally; the CI
  policy check reports its removal. A folder in another case is also listed at the trusted ref, so
  its removal is reported locally. Node's glob has no escape, so a name such as `reqs[1]` put into a pattern would
  list `reqs1`, and a name past the glob reading bound would list nothing. A file reader that
  cannot list a folder that way, or cannot look a path up, lists a name with no glob syntax
  through the patterns, and throws for a name with glob syntax, so the guard fails closed. An
  entry read wide as the whole tree, and every glob entry, keep their patterns.

A link inside the glob part of an entry, the part from its first wildcard on, is followed, locally
and in CI. The matcher selects a link only when the link's own path matches the entry, and git
stores nothing below a link, so before, for the entry `policies/**/*.json`, a pull request that
added `evil/p.json` and the link `policies/sub -> ../evil` passed the CI policy check, `usabl
check --trusted-ref` exited 0, and a stop said Pass, though after the merge
`policies/sub/p.json` read the new file. The same held for `*/policy.json` with `x1 -> deep/er`,
and for an edit to the target of such a link the base already held. The rule now:

- At each ref and on the working tree, the guard walks the entry's literal part and selects each
  link and each submodule below it that the pattern could pass through: some path below it, of
  one part or more, could match the entry. The pattern is read one path part at a time with
  Node's dot rule, as the matcher reads it, so `policies/sub` counts for `policies/**/*.json` and
  `x1` for `*/policy.json`, while `policies/sub/x` does not count for `policies/*.json` and
  `policies/.hidden` does not count for `policies/**/*.json`. A link whose own path matches the
  entry, such as one inside `design/reqs/**`, is not one of these: it keeps the handling of a
  guarded link (see "Guarded file comparison").
- Such a link compares by its text and by where it leads inside the repository: the path, and
  whether a folder, a file, or a submodule at a commit is there. Nothing is below a file, so a
  file's bytes do not count. A submodule compares by its commit; the local guard, whose file reader
  has no git, compares the commit HEAD records with the trusted one and needs a folder or nothing
  on the working tree there.
- A link to a folder is followed. Each path in that folder that the entry matches under the link's
  path is selected and compared by its own path, as a guarded file is. A link inside that folder
  is read the same way, up to 8 such links in a row; past that, the link reads as changed. Each
  folder the walk reaches is listed at every ref and on the working tree, so a file one side
  holds and the other lacks is compared, and its deletion is reported. A folder is listed once at
  each side for each state of the pattern it is reached in, whatever link or path reaches it, and
  each working tree folder is read once per check, whatever entry reaches it. So links that lead
  into the same folders, and entries that share a prefix, do not list those folders again, and a
  loop ends.
- The walk lists at most 200,000 folders behind followed links in one check, over every entry, at
  the refs and on the working tree together. Past that, it stops, and the entry's literal part, or
  the entry itself when it has none, reads as changed, so a code owner must approve; the CI check
  also names the entry. Folders under the literal part that no followed link leads to
  do not count: at a ref, the walk reads the links and submodules there from the guard's own
  listing. So a repository with no link inside a glob part never reaches the bound, whatever its
  size or number of entries. Only links reach it: a link into a folder that holds more than
  200,000 folders, or links under several entries into large trees that add up to more. When the
  folders behind such a link are tracked, git's listing size limit can stop the check before the
  bound. The check then fails as a guard error, which also fails closed, but its message names a
  guardedPaths entry that starts with a wildcard even when the cause is the link.
- So adding such a link, pointing it elsewhere, turning the file it leads to into a folder, and
  adding, editing, or deleting a matched file behind it each need approval, locally and in CI. An
  unchanged link needs none, and neither does an edit behind it to a file the entry does not
  match. A link that leads outside the repository or to its root reads as changed on every check
  and pull request, as a guarded link does.
- On the working tree, the walk skips a folder or a link that no ref holds and that git ignores,
  asked in one `git check-ignore` for each level of folders, for every followed link together. So
  a pnpm `node_modules` folder full of links under `**/*.json` is no change on any stop, and costs
  one git process. A link added to the index is not ignored, so it is reported before it is
  committed.
- The CI policy check also starts the walk in each folder a link above the entry, or a name in
  another case, leads to. The local guard starts it in each folder whose name differs from the
  literal part only in case or accent form.

The limits that remain: a link inside the glob part that leads to a submodule reads as changed on
every local check, and so does each file in the submodule's checkout that the entry matches, since
the working tree holds a folder there and the ref a submodule; the CI policy check compares the
commit. A folder or a link after a wildcard whose name matches a literal part of the pattern only
in another letter case or accent form, such as `policies/x/Rules` for `policies/*/rules/*.json`,
is not followed, and a file below it is not selected. git and the CI check read names exactly, and
no usabl loader reads policy through such a path, but a checkout that ignores case or accent form
opens it as the entry's spelling; the guard folds names in the literal part only. A link that git
ignores and does not track is not reported
locally; git does not carry it, and `git add -f` puts it in the index, where it is reported. The
approval for a file behind such a link goes to the owner of the file's own path. Session pins gain
these paths, so a repository that holds such a link reads as drift once after the upgrade; the
run record policy hash does not change. Each link and each file behind one is read on every check, so
1,000 committed links to folders that each hold a matched file take a local guard call from about
0.27 s to about 0.85 s, and the CI policy check from about 0.25 s to about 0.42 s; with no link,
10,000 tracked files under `**/*.json` add about 0.1 s locally and in CI. The worst trees measured,
1,000 links shared by 21 entries and 60 links into a chain 1,500 folders deep under 5 entries, take
about 3 to 4 s locally and 1 to 1.4 s in CI. With no link, 40,202 tracked folders under five `**`
entries take about as long as at main, locally and in CI. The 200,000-folder bound keeps the walk
behind links to about 3 s of CI time (see the threat model for each measurement).

For each glob form config load accepts (`*`, `**`, `{a,b}`, a comma-less brace read as text, and
mixes of them), a test shows that the matcher on a git listing selects the same files `fs.glob`
selects on the working tree. For a literal folder the matcher also selects the dot-named files
under it, which `fs.glob` skips under `**`, and the local guard lists them with patterns that name
the dot.

A literal entry that matches nothing is compared as its own canonical path, so a guarded file
absent everywhere is still checked. A glob entry is never compared as a path, and neither is the
whole tree. A glob entry that starts with a wildcard, such as `**/x.json`, lists the whole tree at
each ref. If that listing passes the read limit, the run stops with no verdict and says to start
the entry with a folder name. For a clean tree in a repository whose names are plain ASCII, the
policy hash in a run record is the same as before this matcher.

### Guarded file comparison

The local guard, `usabl enforce policy`, and the session pins compare each guarded path's content
as git stores it, never as decoded text. File names are kept by their bytes too; see the end of
this section.

At a ref, each guarded path is its tree entry from one listing per ref, read from checked
objects (see "Reads at a ref"): the mode and the object id, as `git ls-tree -r --full-tree` gives
them. The mode is 100644 or 100755 for a file, 120000 for a symbolic link, and 160000 for a
submodule. Two refs store the same thing at a path when the mode and the id are equal, so no file
is compared by its content at a ref. The text read at a ref is a link's text, the config's text,
and the policy text the run reads, which the local guard reads first; each is read by the id the
listing gave and checked against it, never by the path at the ref again, so the text and the id
always come from one tree.

On the working tree, the file reader's `readBytes` uses `lstat` and `readlink` and reads what git
would store: a regular file's bytes, with mode 100755 when its owner may run it and 100644
otherwise, as git maps it, or a link's text. A folder, nothing, and a path below a file or below a
link are nothing to compare. The local guard computes the blob id of those bytes, as
`git hash-object` does, with the hash the trusted id uses, and compares it with the trusted id.

So a guarded file whose byte `0xFE` became `0xFF` is a change, though both decode to U+FFFD. A
file whose executable bit changed is a change. A file swapped for a symbolic link whose link text
equals the old content is a change, and no file is ever equal to a submodule, whatever the file
holds. The guard decodes the config for parsing from the same working tree read it compared, as a
UTF-8 read of the file would.

Every git command the reader runs reads a path by its exact name, with `GIT_LITERAL_PATHSPECS=1`.
A guarded file named `:(top)x.json` or `:(literal)x.json` is read by that name, never as
pathspec magic.

A guarded symbolic link is compared by its link text and by what it resolves to inside the
repository, followed from the link's own folder through each folder and link on the way, at most
8 links in all, the guarded link included. Two sides are equal only when the link text is equal
and both resolve to the same path with the same mode and id. A link that resolves outside the
repository, to an absolute path, into a loop, past 8 links, past 128 lookups of a path, or to
nothing compares as changed, even against itself. So does a link whose text has a `..` after a
name taken from that text, such as `../stuff/../evil/p.json`: the file system follows `stuff`
before it reads the `..`, so when `stuff` is a link, `stuff/..` is the folder above where that
link leads. Before, the guard joined the `..` as text, so turning the folder `stuff` into a link
changed what the guarded link read with no change the guard saw. A `..` that only climbs the
link's own folder, such as `../shared/policy/p.json`, resolves as before. Locally, a link that
resolves to a folder compares as changed too.

A guarded file name is kept by its bytes. A listing at a ref and the file reader's folder listing
key a name by its text when it is valid UTF-8, and read each byte that is not part of a valid
sequence as one lone surrogate (U+DC80 to U+DCFF), which no valid name decodes to, so two names
never share a key, and the file reader opens a key by those exact bytes. Before, each bad byte
decoded to U+FFFD, so two such names in one folder shared a key and a pull request that added the
second passed the CI policy check, and the local guard could not open such a file, so it reported
it as changed on every run. Node's glob lists such a name as U+FFFD text, and the local guard
lists the folders on that path again by bytes and takes each name whose lossy text matches.
Node's glob cannot open a folder whose name is not valid UTF-8 and lists nothing below it, with no
error, so the local guard walks each guarded folder for such folders and lists every file below
them by bytes. For a pattern without `**`, such as `*.json`, the walk enters a folder only above
the pattern's depth or when the pattern matches the folder, since no file the entry matches can be
anywhere else; a literal entry, the whole tree, and a pattern with `**` walk every folder below
them. A folder the walk may not read is passed over when git ignores it, as `git check-ignore`
says, locally and in `usabl check --trusted-ref`; any failure of that question reads as not
ignored. `git check-ignore` reports a folder that holds any file in the index as not ignored, so
a folder that holds a committed or force-added file still blocks when it cannot be read. Any
other folder it may not read makes the guard fail, which blocks the stop, with a message that
names the folder, says usabl checked nothing, and says to make the folder readable or add it to
`.gitignore`. A name is printed with each bad byte as `\x` and two hex digits, and each backslash
in the name as `\x5c`, in the CI policy check, the summary, and the Stop hook message, so two
different names never print the same. The CI policy check matches CODEOWNERS rules against the
printed name, and GitHub reads the real name, so for a name with an escape it tries each rule with
a wildcard, or with a character that is not ASCII, against each way GitHub may read each escape:
as printed, as the real character, and as one, two, or three characters of any kind. When those
readings disagree, as for `/policy/a?b.json` and `policy/a\b.json`, it cannot tell which rule
matches last, and it stops with exit 2. The reason names the escape as the cause and says to
write a rule for that path without a wildcard, or rename the file. A rule that no reading
matches, or that every reading matches, routes as before. A reading that turns a bad byte into
specific characters, such as `%FE`, is not tried (see the threat model for this limit and the
cost).

A guarded file of any size is compared. A text read of a file over 10 MiB, such as a config that
large, stops with a refusal that names the file and says to keep it under that size.

The local guard follows `core.fileMode`. With it false, git ignores the executable bit on disk and
keeps the mode it recorded, so the local guard compares two regular files by their bytes only. A
file system with no executable bit then does not read every guarded file as changed. A content
change is still a change, and a link is still its own entry. `core.symlinks` false is not
followed: a link git checked out as a plain file reads as changed on every run, which fails safe.

The run record policy hash is built from each guarded path's mode and blob id at HEAD, as
`<mode> <id>`, so a mode change alone changes it.

The file reader has no git, so on the working tree a guarded submodule is a folder or nothing.
The local guard reports it as changed on every run, whether or not it moved. That fails safe. In
`usabl enforce policy`, which compares two refs, a guarded submodule is changed exactly when its
recorded commit changed.

`usabl enforce policy` requires the tree entry read: `PolicyGit` names `listEntries` as a required
member, and a reader built without it is refused, never compared as text. The local guard still
compares text on both sides for a file reader without `readBytes`, such as a test's own. Every
file reader usabl builds for the guard has it.

### Config-guards-itself

Check the config file's own integrity against the anchor before trusting its contents
to build the guarded set. The `ALWAYS_GUARDED` list in `src/trust/guard.ts`
protects five files even when the config omits them. They are `usabl.config.json`,
`.usabl-evidence.json`, `.usabl-waivers.json`, `usabl.docs.json` and
`usabl.routes.json`. Setting `requirements` also protects that directory.

### Session pinning

At the first stop of a session, record sha256 pins of every guarded path keyed by session id
and repository, stored outside the repo in the OS temp dir. There is no session start hook
(the installer writes only a Stop hook), so the pins are taken from HEAD as it is at that first
stop, and a policy change committed before it is already in them. The repository key is derived
from the resolved working directory the hook runs in, so pins recorded in one repository
are never compared against another. The stop hook checks pins at each later stop to catch a
committed tamper that git-status-clean cannot see. A policy change committed before the first
stop is caught by the starting commit compare instead (section 11.2, "Policy on a stop with a
starting commit"), when the stop has a starting commit.

Each pin is `v4:` and a sha256 over a fixed label and what HEAD stores at the path, read as
described under "Guarded file comparison", as JSON of short strings: nothing, or the mode and
the id, and for a link also the path it resolves to and the mode and id there. So no two
different entries pin the same, and a missing guarded file pins differently from an empty one.
A link that does not resolve pins the same on every stop; the local guard reports it as changed
on each stop instead.

The pins also hold the local checkout state, from `git.checkoutState()`, because the changed list
reads a missing file under it as left out on purpose:

- `.git/info/sparse-checkout`: for the repository and each submodule the walk reads, whether
  `core.sparseCheckout` is true, `core.sparseCheckoutCone` as git reads it from every scope, and
  what the pattern file is: missing, a regular file by the sha256 of its bytes (empty included), a
  link by its text, or another kind such as a folder.
- `.git/modules`: the submodule folders that are empty, which the walk reads as never set up. A
  submodule is a gitlink of the commit the walk reads the repository against, of its HEAD, or of
  its index. For the top repository that commit is HEAD. For a submodule it is the commit the
  outer repository records, when the submodule has it, because that is the commit the walk reads
  the submodule against, so a nested submodule that the submodule's own HEAD and index drop is
  still named.

git never stores a path with a `.git` part, so neither name is a committed file. A guarded path
with one of those names pins both texts. A name in its default state (no sparse checkout and no
pattern file, or no empty submodule folder) has no pin, so a repository that uses neither pins
what it pinned before.

The first stop of a session also stores the facts of that state from the same read
(`git.checkoutFacts()`), under `.git/usabl/checkout-start`: `v4:`, the sha256 of the facts, a
colon, and the facts in base64. For each repository the walk reads, the facts hold its path, the
commit the walk reads it against, whether sparse checkout is on, cone mode, the pattern file state,
and the pattern file's bytes. For each submodule folder they hold whether it held its repository,
nothing, files, or no folder. Every later stop keeps that pin as it is. When a state pin differs
from the stored one, `checkoutDrift()` in `src/trust/checkout-drift.ts` judges the change from the
stored facts and the facts of this stop. The git reader collects the facts and makes the git
reads it asks for (`git.sparseRepository()`); every decision is made in that file. A change is
drift only when it can make more tracked files read as left out on purpose:

- sparse checkout turned on in any repository the walk reads, a submodule set up during the
  session included;
- cone mode turned on or off in any repository the walk reads while sparse checkout stays on. git
  reads one pattern file in two ways: in cone mode it keeps every file at the root of the
  repository even when the file has no `/*` line, and without cone mode the same file leaves those
  files out. `core.sparseCheckoutCone` is compared by whether git reads it as true (true, yes, on,
  or a number other than 0, in any case), so unset and `false` are the same mode;
- patterns that leave out a file they did not leave out at the start. Both sets of patterns are
  applied to the same files, every file of the commit the walk reads each repository against now,
  each in the mode git reads it in, with `core.ignorecase` false and true. git reads only the
  pattern file in place, so at a later stop usabl reads the start patterns itself: it skips a
  byte order mark at the start, empty lines, and comments, and drops a carriage return and
  trailing spaces. In cone mode, every root file is inside, a folder line keeps its whole tree, a
  parent folder line keeps its direct files, `/*` keeps every file, and the cone folders are
  matched by prefix. A folder line counts once for each time it is written, as in git's table, so
  a folder written twice keeps its whole tree after one parent line. A file git does not read as
  cone patterns (git warns and reads it as full patterns), and every file outside cone mode, goes
  to `git sparse-checkout check-rules --no-cone --rules-file`. That reading is checked, not
  assumed: git finds cone folders by a 32-bit hash and compares names only up to the shorter
  length, so a line whose hash matches a real folder's makes git keep that folder, and usabl's
  reading does not. So the first stop stores the facts only after `startReadingMatchesGit()`
  finds usabl's reading of the start patterns equal to git's own reading of the same pattern
  file, for each repository with sparse checkout on, on every file of the commit the walk reads it
  against, with both case readings. On any difference, or a read that fails, it stores no facts,
  and any change to the state is drift for that session. When usabl's reading of the current
  patterns at a later stop differs from git's own reading of them, the change is drift;
- a pattern file that is not a regular file with a pattern line now, or was not at the start,
  while sparse checkout is on;
- a submodule folder that held anything other than nothing at the start and is empty now;
- facts or state usabl cannot read, and a git that cannot answer.

Not drift: sparse checkout turned off; patterns that only select more, such as `git
sparse-checkout add` or `set` with the same folders and more; pattern text that selects the same
files; `git submodule update --init` of a folder that was empty at the start; and a submodule a
merge, pull, rebase, or branch switch brings in whose folder is empty and that the facts do not
hold. A change that is not drift keeps the stored pin and the stored facts, so every later stop
judges from the start of the session again. Stored pins with no facts, stored facts that do not
match their hash, a state name that is also a guarded path, and a judgment that cannot decide
keep the older rule: any change is drift. Without a session, `computeSessionPins` stores no facts
and its pins are what they were before.

Some honest commands still block: `git sparse-checkout set` with fewer folders, turning sparse
checkout on, a switch of cone mode while sparse checkout stays on (such as `git sparse-checkout
set --no-cone` after a cone start), and `git submodule deinit` of a submodule that was set up at
the start. Pins are kept on drift, so after any of these every later stop of that session blocks
(once each, with the continuation allowed as for any drift) until the state is put back, the pin
file is deleted, or a new session starts. When the drift holds a state name, the block reason says
`the sparse checkout or submodule state changed` instead of counting it as a guarded file, says
which changes are drift and that every later stop of the session blocks, and tells the agent to
have the user review what changed since the session started: if the change was meant, the user
deletes the pin file named under "pin fix"; otherwise the user puts the state back. It tells the
agent not to delete the pin file or change the state itself to clear the block. Deleting the pin
file starts a new baseline with no message (see "What this does not cover" below), and the next
stop records new pins. A pin file from before the state was pinned lacks those names, so in a
repository that uses either, the first stop after the upgrade reads as drift for the rest of that
session. A pin file from before the facts were stored keeps the older rule for the rest of its
session. Reading the state costs a few short git processes per stop (about 90 to 150 ms in a small
repository under load; with 20,000 files, 280 to 640 ms for the read without the facts and 280 to
380 ms with them, in one run at a load of about 9).
A state that does not change adds no git call. After a change that is not drift, each later stop
applies both sets of patterns again. Cone patterns are matched in usabl, so the cost grows with
the number of files. Full patterns go to git, which tests every file against every line, so the
cost grows with the number of pattern lines times the number of files. With 20,000 files, at a
load of 6 to 8: 0.55 to 0.65 s with 100 cone folders, 1.4 to 2.2 s with 1,000 cone folders, and
12.6 to 13.8 s for 2,000 full pattern lines that match nothing (about 6.5 ms for each line). The
judgment runs inside the stop's deadline: one that runs past it gets the out-of-time answer, which
blocks (one continuation is let through with the same NO PASS text) and saves no run record and
no pins. The check at the first stop of a session with sparse checkout on reads the same files
once more for each repository, about the cost of one later-stop judgment. With 20,000 files, at a
load of 11 to 14: 0.7 to 1.3 s with 100 cone folders, 1.3 to 1.7 s with 1,000 cone folders, and
17.7 to 19.5 s for 2,000 full pattern lines. It runs inside the same deadline. A first stop past
the deadline saves no pins, so the next stop is a first stop again: on such a repository every
stop of the session blocks the same way, with one continuation let through as NO PASS, until
one finishes in time. It is never a pass. The check covers the files of the commit the walk reads
at the first stop; a file a later commit or pull brings in was not read by that stop, so the start
reading of it is usabl's alone. The same holds for a submodule whose recorded commit arrives after
the first stop: the check skips it, because the first stop had no files of it to read.

**The debt history head.** With a history reader, which every stop has, the pins also hold the
head of the debt history under `.git/usabl/history-head`: `v4:`, the sha256 of the head and the head
it was judged from, then both after a colon each. Each is the commit id `origin/usabl/history`
names, read and checked against its id, or `none` when the ref does not exist. Records on that ref
close slots in the accepted debt, and an agent can move the local ref or write commits under it,
so a record that went away gave its slot back and a new accessibility barrier at that identity read
as carried. A later stop reads the head again and judges it in `src/trust/history-pin.ts`:

- the pinned head, `none` then `none`, and any head after `none` (the history fetched for the first
  time) are not drift;
- a head that descends from the pinned head one parent at a time, within 1,000 commits, and whose
  month files each still start with what they held at the pinned head is not drift. That is how CI
  moves the branch: it appends one record per scan of main. Each commit on the way is read from
  objects and checked against its id, because git reads parents as stored, so an overwritten
  commit could name the pinned head as its parent;
- everything else is drift: a ref that is gone, a rewind, a head on another line, a merge on the
  way, a record dropped or changed, a walk past 1,000 commits, or a head or commit usabl cannot
  read.

A head judged as not drift is pinned with the stored head as the head it was judged from, and the
compare reads such a pin as unchanged, so the pins move forward with what CI appends and a later
rewind to the earlier head is drift too. Any other history pin is drift, even one whose value equals
the stored one: every stored pin that is not a history pin gets the same drift value. A stop with no
drift then checks its stored run record and runs against the head its pins judged, never the ref as it
is later. The run reads the history after the scan, so before this a ref rewound during the run and
put back before the next stop gave a pass that no later stop saw. Drift blocks as for any drift,
with `NO PASS - debt history drift during this session`, a next step (fetch the history again,
or, if it was meant to change, delete the pin file), and the name under `drifted files:`. A head
that cannot be read at the first stop throws, so that stop blocks as a guard failure. A guarded path
with the same name pins both texts and any change to either is drift; the pins then hold no head the
run can read back, so the run fails with no verdict and says to remove that path from
`guardedPaths`. Every later stop of that session blocks with its own message: `NO PASS - a
guarded path has the name .git/usabl/history-head, which usabl keeps for a session pin`, and a next
step to remove the path from `guardedPaths`, which is a guarded change, then delete the pin file. It
no longer says the history was deleted, rewound, or rewritten. Pins an older usabl wrote have no history pin; the next stop pins the head as it is
then, as a first stop would. The history pin adds one name to the pins of an honest repository and
changes no other pin. It costs one `git rev-parse` and one checked commit read per stop, about 30 ms
at a load of about 8 (26 to 65 ms measured at a load of 5 to 7). A move adds the walk and about one
read of each month file at each head, so its cost grows with the number of month files: at a load of
5 to 7, three new records on a history of 300 records in 10 month files took 282 to 308 ms, and on
1,000 records in 36 month files 1.24 to 1.79 s. A walk of 300 commits that does not reach the pinned
head took 86 to 100 ms, and a walk of 1,000 commits about 0.5 to 0.6 s.

The walk of the base's commits that decides which records apply no longer reads the commit-graph
file, so git parses each commit object. On a main of 100,000 commits that read took about 1.2 s
against about 0.25 s with the file, at a load of about 9. A run reads it once, and only when the
history holds records. The walk ends once it has found the commit of every record, which gives the
same answer whenever the full walk could finish: a commit git lists before the walk ends is on the
base's line. Where an object deep in main is missing, the full walk failed the run, and the early
walk now answers with the records it found; that answer matches what a full clone in CI applies.
Records
name commits of main near the base, so in CI, and on a branch that starts at the tip of main, the
walk reads only the commits back to the oldest record. On the same main of 100,000 commits with 30
records in the last 300 commits, at a load of about 21, it took 59 to 115 ms against 5.3 to 7.4 s
for the walk of all of main. When a record names a commit that is not on the base's line, such as a
scan of main newer than the starting commit of a branch, the walk still reads all of main, so its
cost grows in step with the number of commits on main: 4.9 to 5.3 s in the same measure. A stop
on a branch behind main walks from the tip of the trusted branch instead, looking for the base as
well, and takes the records at the base as those at the tip minus the ones on commits main gained
after the base (`git rev-list <tip> ^<base>`). The records are the same, and the walk ends early
again: on the same main with 30 records in the last 300 commits and the base 50 or 500 commits
behind, the read took 77 to 90 ms against 1.6 to 2.0 s for the walk from the base, at a load of
about 4. When the base is not on the tip's line, the base is walked on its own, as before.

**The accepted debt.** The history head pin does not see a record that stops applying while the
head stays, or a forward record that marks an identity intermittent. Each raises the count the
floor accepts at an identity, so a new accessibility barrier there reads as carried. So the pins
also hold the accepted debt under `.git/usabl/accepted-debt`: `v4:`, the sha256 of the text, then
the text in base64. The text is the sha256 of the committed floor (`floorHashOf`) and, for each
identity of the effective floor, the identity key and the count the run accepted there, sorted by
code unit. The run reports the committed floor and the effective floor it judged with
(`RunOptions.onEffectiveFloor`), so the stop compares the very debt the gate judged with, never a
second reading of the history. The run reads the floor and the debt before its scan, so a run
whose scan fails still reports the debt. A stop with no debt pin yet records it as soon as the run
reports it, before the scan, so a first stop that runs out of time while it scans still leaves it
pinned: the pin store refuses writes once the deadline has answered. The pin is the debt the gate
then judges with, so the judgment after the run finds it kept, and no write is added. A first stop
the stored run record answers records the debt the run record carries. A later stop keeps
the stored pin through the pin compare and judges the debt its own run reported in
`src/trust/debt-pin.ts`:

- the same floor hash and no identity that accepts more than the pin keeps the session; an identity
  the pin does not hold counts as zero there. A lower count is a fix CI confirmed, and it becomes the
  pin, so a later stop cannot rise back to the first count;
- a higher count, an identity the pin did not hold, another floor hash, and a pin or a debt that
  cannot be read are drift. A run that reached a verdict and reported no debt is drift too. A run
  that failed before the floor was decided reported no debt and reached no verdict, so it changes
  nothing. A run that failed after that, such as one whose scan failed, reported the debt, so it is
  judged like any other: it can block as drift and it can lower the pin.

When the first stop of a session cannot read the debt at all, because its run failed before the
floor was decided (for example, the debt history could not be read), it pins the marker
`v4:accepted-debt-not-read` under the same name in place of the debt. Every later stop whose run
reaches a verdict then blocks with `NO PASS - the first stop of this session could not read
the accepted debt, so usabl cannot rule out that it rose during this session`, the pin name under
`drifted files:`, and a next step: fetch the history again, run `git fsck`, then delete the pin file
to start again. A later stop whose run fails again allows as RUN FAILED, as before. So a session
whose first stop reaches its run cannot start with no debt pinned and pin a raised debt later.

Drift blocks with `NO PASS - accepted debt drift during this session`, a cause, the pin name
under `drifted files:`, and a next step: fetch the history again and run `git fsck`, and if the
change was meant, such as an intermittent record CI pushed, delete the pin file. If the user switched
to a branch that is behind main, the next step is to merge main into it instead of deleting the pin,
because CI judges against the tip of main. It saves no run record
and keeps the pin, so every later stop blocks the same way; one continuation is let through with the
same NO PASS text. Only a record that marks an identity intermittent raises a count honestly,
so an honest intermittent record CI pushes during a session blocks, by design. A changed floor is a
guarded change already, so it blocks before the run. `usabl check` and the Stop hook save the
accepted debt in the run record (`acceptedDebt`); `verifyReceipt` does not read it. A stop whose pins
hold the accepted debt answers from a stored run record only when the run record carries a debt that keeps
the pin, so a run record `usabl check` saved while the debt was raised does not answer it, unless the
run record is edited: run records are not signed (Threat 4 in the threat model). A stop of a session that
has not pinned the debt yet answers from a stored run record only when the run record carries a debt that
reads, and the stop pins it. A run record without one, such as one an older usabl saved, does not
answer: the stop runs the check, which pins the debt, so an honest older run record costs one full run
in each session. A guarded
path with the same name keeps its own pin, the debt is never pinned, and every later stop blocks
with the message for a guarded path that has a pin name. Pins an older usabl wrote hold no debt pin
and no marker, nor do the pins of a session whose first stop ended before its run (one that blocked
on a scope gap, or the exit for a branch that started before usabl was set up) or ran out of time
before its run reported the debt. The next stop that reports the debt pins it then, so a rise before
that stop is not caught locally; CI still catches it, as it does a change before the first stop. The pin adds one name to the pins of an honest repository and changes no
other pin. It adds work in proportion to the floor: making the pin and judging it took 4 to 11 ms
for 100 identities, 38 to 85 ms for 1,000, and 0.28 to 0.47 s for 10,000, at a load of about 20,
and the pin holds about 116 bytes for each identity. It writes the pin file once more at the first
stop and when a count lowers.

**The tip of the trusted branch.** CI judges a pull request against the tip of the trusted branch,
both for the debt (above, "How a run is judged") and for guarded policy, which it compares between
that tip and the head of the pull request. A stop whose starting commit is behind the tip of the
trusted branch judges both there too:

- The guard runs once more, against the tip. A path it reports that the guard against the
  starting commit did not is a guarded file main changed after the branch left it. The stop
  blocks with "NO PASS - the trusted branch changed N guarded policy file(s) after this
  branch left it, ...", then "CI compares guarded policy with the tip of the trusted branch, so it
  reads these files as changed by this pull request, asks a code owner to approve them, and judges
  accessibility with the trusted branch's versions of them.", the files inside the untrusted frame
  under `changed on the trusted branch:`, and the step to merge in the trusted branch named under
  `trusted branch:` in the same frame (the ref the stop found, such as `origin/main`), never to
  edit those files. One continuation is let through with the same text. `usabl check
  --branch-scope` prints it and exits 2. Such a stop ends before its run, so a first stop that
  blocks here pins no accepted debt yet; it pins the tip before it returns (below).
- The merge the block asks for changes guarded files during the session, which the session pins
  would report as guarded policy drift. A drifted guarded file whose new identity is the one the
  session's start tip holds is that merge, and is not drift (`src/trust/merge-drift.ts`). The start
  tip is the tip the stop that created the session pins found, kept in the main tip pin. The rule
  applies only when every drifted name is a guarded file path, the pin holds a start tip, and git
  answers that the start tip is an ancestor of HEAD (`merge-base --is-ancestor`, with
  `core.commitGraph=false`). The identities at the start tip are read with the same expansion and
  the same identity text as the session pins (`guardedFilePinsAt`), and an absent file matches only
  an absent file. The pins then take the merged values, so the next stop's baseline is the merged
  policy, and the stop judges as CI does at that tip. Everything else still drifts: the checkout
  state names, the checkout start, the history head, the accepted debt and the main tip; a guarded
  file at any other value; every file when the start tip cannot be read; a tip first pinned at a
  later stop, which has no start tip; and files copied in on a branch that does not hold the start
  tip. On a branch that already holds the start tip, such as a level session, a commit that sets a
  guarded file back to its value at the start tip is accepted too. That file then equals the trusted
  policy at the starting commit, so the stop judges as CI does.
  A merge of a later tip, after a fetch, still drifts on the guarded files main changed after the
  start tip, until the user reviews them and deletes the pin file. A merge that keeps a file at its
  old value does not drift there, but the starting commit is now the start tip, so the guard at the
  starting commit reports the file and the stop asks for approval, as CI does.
- The run gets the tip as `RunOptions.mainTip`, and judges the debt with the stricter floor.
- The pins hold the tip under `.git/usabl/main-tip`: `v4:`, the sha256 of a fixed label and the
  text, then the text in base64. The text is `["main tip", <commit>, <policy compared>, <start
  tip>]`, where the start tip is a commit id or null. The stop that creates the session pins sets
  the start tip to the tip it found; every later pin carries it unchanged, and a tip first pinned at
  a later stop has null. Every
  stop that finds a trusted branch writes it as soon as it judges the tip, before the policy block
  and before the run, so a first stop that blocks on policy main changed pins it too. That is one
  more write of the pin file at a first stop with a trusted branch. A later stop judges its own tip in
  `src/trust/main-tip-pin.ts`: the same tip keeps the session; a tip the pinned one is an ancestor
  of (git answers with `merge-base --is-ancestor`, asked only when the tip moved) is a fetch, and
  is written to the pins at once. A tip that moved back or was rewritten, a trusted branch that is
  gone, a pin that cannot be read, a move git cannot answer, and a stop that cannot compare policy
  with the tip when an earlier stop of the session could are drift. The stop blocks with "NO
  PASS - drift of the trusted branch during this session: ...", the pin name under `drifted
  files:`, and the steps to fetch again and run `git fsck`, or to delete the pin file under "pin
  fix" when the move was meant. It keeps the pins, so every later stop blocks the same way; one
  continuation is let through. The pin is written only when the stop found a trusted branch.
- When usabl cannot compare policy with the tip, or cannot read the history there, the check is
  judged at the starting commit as before. The verdict line says "tip of the trusted branch not
  judged" in its brackets, so it never reads as a plain Pass, and a notice says "NO PASS
  against the tip of the trusted branch", with the reason inside the frame and the step to fetch
  the trusted branch again and run `git fsck`. No run record is saved and the stored run record is not
  used, so every such stop runs the check and says so. With no trusted branch, the note for that
  case also says the branch was not judged against the tip of a trusted branch.
- The run record carries the tip it was judged against (`mainTip`). A stop answers from a stored
  run record only when its own tip is the same, or both have none, so each fetch that moves main
  costs one full run on a branch behind it, and a run record from an older usabl, which has no tip,
  does not answer a stop on such a branch.

A branch level with main, or with main merged in, has no tip ahead of its starting commit: neither
check runs, and the stop reads as before, with one more pin name. Cost on a branch behind main: one
more guard, 85 to 175 ms on a clone of this repository (84 to 151 ms on a small repository), and
the history read above, which is faster than the walk from the base it replaces when the records
sit after the base. Limits: the tip is the one this clone records for origin, so an old fetch
judges an older tip than CI, which judges the tip when the pull request event fired. A tip moved
before the first stop of a session cannot be caught locally. An agent that can write refs can point
origin's branch at a commit of its own on top of the tip that puts the branch's policy back: it
reads as a fetch forward, the guard there finds nothing, and the policy block clears locally. It
cannot take back a fix main confirmed, because the tip it sits on still holds the records. usabl
cannot tell such a commit from a fetched one without asking the remote; CI reads the real base and
still fails it. `usabl check` without `--branch-scope` and `usabl check --trusted-ref` judge only
the ref they are given.

A pin file from an earlier release holds bare hashes with no version. Those say nothing this
usabl can compare, so usabl cannot tell whether policy was weakened and committed earlier in the
session. A full check would run under that policy and could pass, and replacing the pins would
take it as the baseline. So the stop blocks through the drift path: it keeps the stored pins,
runs no check, and takes no run record fast path. The block reason starts `NO PASS - the session
pins were written by an older usabl, so usabl cannot tell whether guarded policy files changed
during this session.` It tells the user to review the guarded policy files changed since the
session started, then delete the pin file named under "pin fix" to go on. It never says that
policy files changed. On an active continuation the stop is let through once with the same
message, as for drift.

The temp dir is shared by every local user, so pins are kept private to the user:

- They live in one directory per user. When `$XDG_RUNTIME_DIR` is set, is absolute, and
  passes the checks below, that is `usabl-pins` inside it. On Linux with systemd this is
  `/run/user/<uid>`, which the system creates at login for that user alone. Otherwise it
  is `usabl-pins-<uid>` under the temp dir. Some hosts set `$XDG_RUNTIME_DIR` to a
  directory that fails the checks, such as one owned by root with mode 0755; the temp
  dir is then used.
- The pin directory is created with mode 0700. Before any read or write it is checked
  with `lstat`: it must be a real directory, not a symlink, owned by this user, with no
  permission bits for group or others.
- A pin file, `<session id>-<repository key>.json`, is opened with `O_NOFOLLOW` after an
  `lstat` check, so a symlink at the path is refused, never followed. The open handle is
  then checked with `fstat`: a regular file, owned by this user, with no permission bits
  for group or others.
- A pin file is never changed in place. New pins are written to a temp file in the same
  directory, created exclusively (`O_CREAT` with `O_EXCL`, plus `O_NOFOLLOW`) with mode
  0600. That file is then renamed over the pin file, or for the first pins of a session
  linked to the pin file name, which fails if anything is already there. A process killed
  part way leaves the old pins whole, never an empty file.

Any failed check refuses with a plain reason and a fix, and writes nothing. A pin file of
ours that does not parse is refused the same way: it is never read as "no pins yet",
because recording fresh pins over it would take whatever is committed now, a tamper
included, as the baseline. The stop then goes on without the drift comparison. It does
not block, because a block would trap the session behind a file another user may
control; this is the same fail-open choice as the exit 4 decision in the threat model.
It is never silent. The decision line carries a note, for example `No new accessibility barriers found by automated checks. (exit 0,
session drift not checked): ...`, and stderr ends with a notice: `NO PASS - usabl did
not use session pins for this stop because the pin store refused to read them ... Guarded
policy drift, a moved debt history, and a rise in the accepted debt during this session were
not checked. ... To fix:
see "pin fix" in the untrusted text below.`, then an untrusted frame with `pin reason:` and
`pin fix:`. The reason and fix name directories and files from the environment, so they are
carried values and are printed only inside the frame. The same note and notice appear when
the hook input has no session id, or one usabl cannot use as a file name; that id is printed
only inside the frame too.

Drift blocks with `NO PASS - guarded policy drift during this session: N guarded file(s)
changed ...`, a next step, and the paths under `drifted files:` inside the frame, because a
file name under a guarded directory is chosen by whoever adds the file. A hook error prints
fixed text outside the frame and the error message inside it.

What this does not cover:

- Pins are best-effort against an agent with a shell. Deleting the pin file, as the same
  user, resets the session baseline with no message: the next stop records new pins
  from what is committed then. Any process running as the user can do that, so pins
  catch a committed tamper only from an agent that does not also remove the pins.
- Where the temp dir is used, another local user can deny the drift check by creating
  `usabl-pins-<uid>` first. The check is then skipped on every stop, loudly. Under
  `$XDG_RUNTIME_DIR` on systemd Linux this denial goes away, because no other user can
  create anything in that directory.
- On Windows the platform reports no user id, so the directory has no id in its name and
  the owner and mode checks are skipped. Windows reports modes such as 0o666 that say
  nothing about who can read a file. The per-user temp dir Windows gives each account is
  what keeps it private.
- The checks assume the temp dir only lets an entry's owner remove or rename it, which
  the sticky bit on `/tmp` provides.

### Run record binding

Six bindings are compared on re-verification, plus the waiver end below:
- `sourceTree`: the tree id of the bytes on disk (the working tree walk, section 8: every file
  hashed with no filter, attribute, or index flag, and the tree written from a temporary index),
  read before the run plans. In a repository whose filters change bytes, such as LFS or line
  ending rules, it is not HEAD's tree id, and it stays the same from one read to the next while
  the bytes do. The run reads it again after the scan and every policy read, before the gate. If
  the two reads differ, a file changed during the check: the run carries a not-covered gap
  (ref `working tree`), never passes, and saves no run record. The run record binds the first
  read, so an edit after the second read moves the tree away from it. An idle run is left idle.
  Every run reads the tree first, so a repository with no commits, where git has no HEAD to read
  the tree against, ends with no verdict and exit 4, and the summary says to make a first commit.
  Known limits: two reads see the tree only at those two moments. An edit made during the scan
  and undone before the second read leaves the reads equal, so the run passes and the
  run record binds a tree the scan did not see as it was. A dev server that still serves an older
  build than the tree is scanned, and the run record binds the newer tree. Both still pass today.
- `baseRevision`: the commit the run's changed list was taken from, or null when the run listed
  only changes that are not committed. `run()` records it only when the caller passed
  `changedFiles`; a starting commit passed with no list records null. The Stop hook lists every change since the branch left
  the trusted branch (section 11.2) and passes that starting commit, and `verifyReceipt` compares
  it with the starting commit of the stop that reads the run record. The same tree checked from
  another starting commit, or from none, is a different set of changes, so the run record does not
  verify and the stop runs a full check. Before this was compared, a run record minted while the
  hook checked only uncommitted changes matched on a later stop of the same tree that also
  checked committed work, so that work was never scanned. A plain `usabl check` passes no
  starting commit, so its run record lists null and is not used by a stop that has one. `usabl
  check --branch-scope` lists the changes through the same function as the hook and passes the
  same starting commit, so its run record answers the next stop of the same tree and starting
  commit (section 11.2). A run record minted
  before this comparison records null too, so it verifies only where a stop still checks
  uncommitted changes alone; anywhere else it costs one full check. The schema version stays 2,
  because a null value read under the new rule can only fail to verify where the scope widened.
- `mainTip` (optional): the tip of the trusted branch the run also judged against, saved by the
  Stop hook and `usabl check --branch-scope` on a branch behind that tip. A stop answers from the
  run record only when its own tip is the same, or both have none ("The tip of the trusted branch").
  `verifyReceipt` does not read it.
- `sessionHash` (optional): the session the run used. It is `none`, or the sha256 of the canonical JSON of
  the storage state contents the browser was given, from `USABL_STORAGE_STATE` or from the file `usabl
  session` saved. `usabl check` and the Stop hook add it when they save the run record, and the file is not
  read a second time for it. A stop answers from the run record only when its own session has the same value,
  because the same tree can show other pages to another session. So a run record from a run with no session
  does not answer once a session is saved, one from a signed-in run does not answer once the session is
  gone, and one account does not answer for another. A run record without the field, such as one an older
  usabl saved, does not answer and costs one full run. A value that is neither `none` nor a sha256 makes
  the file read as no run record. A session with no hash, such as JSON with a number too large for a double,
  still runs, and its run record has no field. When this is why a run record for the same tree was not used, the
  note after the decision says so. The hash is only in the local run record file: it is never in a Result, a
  message, a log, or a page. `verifyReceipt` does not read it. The schema version stays 2, because an
  absent value never answers.
- `policyHash`: sha256 over sorted guarded-path modes and blob shas at the anchor.
- `runnerVersion`: package version + sha256 over the engine's own shipped files
  (first-party `dist/*.js` in the installed package, or the `src` tree when run from
  source). A change to any shipped engine file moves this hash, so a run record minted by
  one engine build cannot re-verify under a tampered or upgraded engine.
- `scannerVersions`: the axe-core, Playwright, and Chromium versions the run scanned with.
  `verifyReceipt` compares these too, so a swapped or upgraded scanner
  invalidates the run record. The package versions come from each package's `package.json`.
  The Chromium version is that of Playwright's headless shell (`chrome-headless-shell`),
  because a run launches Chromium headless with no channel and Playwright starts the headless
  shell for that, not the full browser `chromium.executablePath()` names. usabl finds the
  headless shell in the full browser's browsers folder, at the revision the
  `chromium-headless-shell` entry names in the `browsers.json` of the installed `playwright-core`
  package, with Playwright's layout. It checks the file exists and binds what it prints for
  `--version` (for example `151.0.7922.34`). This holds for Playwright's download and a custom
  `PLAYWRIGHT_BROWSERS_PATH`. The revision never comes from the full browser's folder name, and
  no other shell folder on disk is used. When the headless shell prints none, it is the revision
  in the name of its folder (`revision-1234` from `chromium_headless_shell-1234`), a form no real
  version has. When the list cannot be read, names no single revision, or gives the entry a
  per-platform override, or the shell's folder is missing, or neither read gives a value, the
  version is `unknown`; the full browser's version is never bound in its place. Such a run carries a not-covered gap (ref `scanner versions`) that names the fix,
  saves no run record, and `usabl doctor` reports the browser as drifted with the same fix. An
  unreadable version never matches on verify, on either side.
  When an optional commercial engine is on, `scannerVersions.engines` maps its id to the
  installed package version, and `verifyReceipt` compares that map too: a version change,
  or an engine turned on or off, invalidates the run record. An absent map and an empty one
  both mean no engine (section 7.7).

- `historyHead`: the commit of the debt history branch the run read, or null. The history can
  lower the debt a run accepts, so a run record minted before the history moved stops matching,
  and the Stop hook's fast path falls back to a full run. Added in run record schema version 2. A
  stored version 1 run record is not read, which costs one full run.
- `waiverExpiresAt`: the earliest expiry among the waivers the run applied, or null when it
  applied none. A waiver applied when it was live at the run's clock and matched a finding the
  gate marked waived. Once the injected clock reaches this time the gate counts the waived
  accessibility barrier again, so `verifyReceipt` fails the run record and the Stop hook's fast
  path runs a full check from that moment, and not before. The run record finds the waivers it
  binds with the gate's own match rule (`waiverMatchesFinding`), so there is one rule. If a
  waived finding still matches no live waiver, the earliest live waiver is bound instead, which
  can only bind an earlier time. A run record that counts a waived finding but
  binds no time, or binds a value that is not an ISO-8601 UTC time, does not verify. A run record
  minted before this field existed has none; it verifies only when it counted no waived finding.
  The schema version stays 2, because that absent value is read safely.
- `debtDueAt`: present only when the overdue debt policy was on for the run (section 9, The
  overdue debt policy). It is the earliest time still ahead at which accepted debt on a screen the
  run checked would change the verdict, or null when there is none: a deadline not yet reached,
  or the end of a live waiver that covers debt with a deadline or an unknown age, including debt
  the run did not see. Once the injected clock reaches it, a run would block or have a gap, so
  `verifyReceipt` fails the run record from that moment. With the
  policy on, a run record that has no `debtDueAt`, or one that is not an ISO-8601 UTC time, does not
  verify: it was minted with the policy off, so a stop runs a full check once. With the policy off
  the field is not read, so turning the policy on or off never makes an old run record verify where
  it did not. The schema version stays 2.
- `localFilesHash`: a hash over the files the app reads that git does not see. `sourceTree` comes
  from git, which skips ignored files, so before this an edit to `.env.local` (Vite loads it, and
  the Vite templates ignore it) changed neither the tree nor the status, and a stored run record kept
  answering the stop. The hash covers, sorted by path: every file in the root and in each app
  folder whose name, in lower case, starts with `.env`, whatever its case on disk, so `.ENV.local`
  and `.Env` count (each app folder is a folder that holds one of the app's `package.json` files, from the folder of
  the router file, of each `uiFileGlobs` pattern, and of each surface file, up to the root, as
  section 8 finds them for dependency changes), every path in config `localFiles` (section 22),
  and the bytes of `usabl.config.json` at the root, the file the Stop hook reads. The root is the
  folder usabl runs from: the repository root for the Stop hook, and the current folder for
  `usabl check`. Each entry is the path, its kind (missing, file, or other), and the sha256 of
  its bytes, never the bytes, and the run record holds only the hash over the entries, never a path
  or a value. A listed path that is missing is an entry too, so a file that appears or
  disappears changes the hash. A path usabl cannot read as a file of the repository (a symbolic
  link, wherever it points, a folder, a path below a link, or a file it may not open) makes the
  whole value `unreadable`, and `unreadable` never matches, on either side: such a stop checks
  again every time, and the reason it prints says so. A config byte change that parses to the
  same policy, such as white space, changes the hash too. A run record minted before this binding
  has no `localFilesHash` and does not verify, so every stored run record costs one full check
  once. The schema version stays 2, because the absent value never verifies.
  Every stop reads each bound file whole, on the fast path too, so each file has a size cap: 1 MiB
  for a `.env` file, and 16 MiB for a path in `localFiles` and for `usabl.config.json`. The size is
  read before any byte, so a sparse file of any size is refused at once. A file over its cap, or
  one that gives more bytes than its size said (it grew while usabl read it), is `other`, so the
  value is `unreadable` and the stop runs the full check. Across all bound files usabl reads at
  most 64 MiB, and a file that would pass that total makes the value `unreadable` too. Hashing
  takes about 5.5 seconds per GiB here, so one hash of a file at the 16 MiB cap takes about a
  tenth of a second, and one hash at the 64 MiB total about half a second as measured. A stop
  that runs the full check hashes the local files three times (the fast-path verify, then the two
  reads in the run), and an idle run pays one read, so the worst case is about 1.5 seconds per
  stop at the caps.
  A `.env` file outside the root and the app folders is bound only when it is listed in
  `localFiles`, for example one in a folder that Vite's `envDir` names, or a `config/.env` a
  server loads. A `usabl check --ci` run binds no local files: CI has no ignored files, and its
  Result is an artifact that others read, where a hash with no key of a short secret in `.env`
  could be guessed offline. Its run record has no `localFilesHash`, so a local stop never matches it.
  A team's own CI job that runs `usabl check` should pass `--ci` for the same reason: without it
  the Result carries the hash with no key.
  The run reads this hash before it plans and again at the second tree read, with the same config
  both times. If the two differ, a bound file changed during the check: the run carries a
  not-covered gap (ref `local files`) that names no path, never passes, and mints no
  run record. The run record binds the first read, and the mint in `run()` reads no bound file, so an
  edit after the second read moves the files away from it. A library caller of the exported
  `mintReceipt` that passes no hash still makes mint read the files itself. `unreadable` at
  either read leaves no run record that matches. An idle run is left idle. Known limits: an edit
  made during the scan and undone before the second read leaves the reads equal, so the run
  passes. When the binding is `unreadable` at both reads (a link, a file over its cap, a total
  past the cap, or more than 256 paths), the reads are equal and cannot be compared, so an edit
  to such a file during the scan is not seen and the run can pass; its run record binds
  `unreadable` and never matches a later stop. A config edit after the Stop hook parsed
  `usabl.config.json` is caught by the guard, because the config is a guarded path, so that run
  reads `approval_required` and saves no run record.

A source-tree change or committed policy change invalidates the run record, and so does a
different starting commit, an engine or scanner change, a move of the history branch, the
end of a waiver it applied, or a change to a local file it binds. A stop with another session than
the run had does not use it either.

Scope and limits, stated plainly so the proof is not oversold:
- The engine hash covers usabl's files. For dependencies, the run record lists versions.
  `scannerVersions` identifies axe-core, Playwright and Chromium. The engine identity
  in `runnerVersion` includes the versions of two parsers. `@babel/parser` reads routes
  and imports. `js-yaml` reads requirements and workspace manifests. The same input
  files can produce different results when a parser changes.
- `runnerVersion` is `<package version>+<hash>`. The hash combines the engine file
  hash and both parser versions (`engineIdentityHash` in `src/deps/build.ts`).
  If either version changes, the old run record no longer matches. If usabl cannot
  read either version, it stops before scanning. After upgrading, run the check
  again to replace run records that used the previous format. A change to dependency
  contents under the same version remains outside this check.
- The hash keys on relative paths normalized to `/`, so it is identical across
  operating systems. Mint and verify must use the same deployment shape: a run record
  minted from a source run and one minted from the built package carry different engine
  hashes for the same version.
- The binding fingerprints on-disk bytes, not the bytes Node ultimately executes
  (`NODE_OPTIONS`, loaders, and module redirection can still alter runtime behavior).
  It is defense-in-depth that complements the root-owned read-only engine mount and the
  trusted-ref pin; it is not a standalone cryptographic proof that a specific engine ran.

### CODEOWNERS + branch protection

Every guarded path and the CI workflow require code-owner review before merge under
branch protection. Whether admins can bypass depends on the ruleset's bypass list.
This is the single highest-value security item. On this repository the `usabl-required`
check is required by the main-branch ruleset.

---

## 11. Surfaces

The command line, browser integrations and CI share the gate. Each has
its own inputs and enforcement behavior. A pull request comment displays an
existing result. The Playwright helper starts with a page the test has opened.

### 11.1 CLI (foundation)

`usabl check` maps the change to screens, runs the applicable checks and
reports the gate's result. Use `--json` for the full `Result`. Use `usabl baseline`
to record existing barriers for review. Running `usabl check` alone does not
accept them.

**Command surface.** `main` recognizes these commands: `check`, `brief`, `comment`, `bypass`,
`init`, `baseline`, `floor`, `drift`, `enforce`, `install`, `stop-hook`, `doctor`, `docs`,
`session`, `debt` (with its `ledger` subcommand), `history`, `serve-build`, `extract-build`,
`verify`, `import`, and `help`. `check` is the default
when no command is given, so `usabl` alone runs a check. `usabl --help`, `usabl -h`, `usabl help`, `usabl <command> --help`, and
`usabl help <command>` print help and exit 0 before anything else runs: no config is read, no
browser opens, stdin is not read, and no file is written. The top-level help lists every
command with one line each. A command's help lists every flag it takes. Both come from one
command table in `src/surfaces/cli-commands.ts`, and a flag the table does not list for that
command is refused with exit 2 and a pointer to `usabl <command> --help`, instead of being
ignored. An unknown command exits 2 and points to `usabl help`. There is no `--version`.

A command that needs `usabl.config.json` and finds no file at the path it reads refuses with exit
2, the code for a request that cannot be run as asked, and says to run `usabl init` or pass
`--config`. The error comes from the one config loader, so every command whose config read
escapes to the entry point gives it, among them `check` (with or without a command, and with
`--self-check` or `--json`), `brief`, `baseline`, `floor prune`, `drift`, `docs`,
`history record`, and `session`. `verify sensitivity --app`
already refused that way. A config that is there but cannot be read or parsed, and every other
error a command does not handle, still exits 4. Both codes are failures: no workflow, hook, or
helper treats either as a pass. `doctor` reports a missing config as a missing surface and exits
0, and `comment` falls back to the default noise budget, as before.

A local `usabl check` that ends in `approval_required` also prints the next step: commit the
guarded files (a code owner approves them on a pull request). When no UI file changed, it
says no screen was scanned and that `usabl baseline`, after the commit, scans every mapped
screen. When every touched screen opened and was measured, it says their accessibility
barriers are listed above. A screen that did not open, or was not fully measured, is still in
`screens`, as a scan with a gap. Only a scan with no gap counts as measured. When some touched
screens were measured and some were not, it gives both counts and points to the "not evaluated"
lines. When none was measured, it says no screen was measured and points to the same lines. The
verdict and the exit code do not change. A run with `--trusted-ref` or `--json` prints no such
lines.

When standard error is a terminal, `usabl check` and `usabl baseline` print one line there as
each screen finishes. It gives the screen number, total, id and what the automated checks saw.
`baseline` labels each of its two scans. Redirecting standard error to a pipe or file turns
these lines off, so a log in the repository receives no progress during the scan. `--json`,
`--self-check`, the Stop hook and the overlay also show no progress.

The count of accessibility barriers observed includes any already recorded or waived. It counts
each identity once and leaves out advisory findings. Undecided checks have a separate count.
Only the gate decides what blocks. A screen with a gap says "not fully checked". A listed region
the keyboard walk could not read adds "with known limits". A screen usabl never saw contributes
no findings. A zero count describes only what the automated checks could confirm.

`RunOptions.onScreen` works with or without a terminal. It gets the planned screen id, number
and total at the start and finish. The finish adds counts, `hasGap` and `knownLimits`. No page
text is passed. Calls run in order. If a callback returns a promise, later events wait for it,
but the scan continues. A throw or rejection stops further calls, including queued events and
the rest of both baseline scans. The run gives one Node warning with a scrubbed error and keeps
its result. Errors in usabl's own count follow the usual run error path.

**Typical uses:**

- Local: `usabl check` (the default) on changed files or named surfaces.
- Local with the Stop hook's scope: `usabl check --branch-scope` checks every change since the
  branch left the trusted branch, plus uncommitted changes, reads policy at the starting commit,
  and binds that commit into its run record. It is the way to finish a check a stop could not
  finish; a plain `usabl
  check` run record is not used by a stop with a starting commit (section 11.2). It is refused next
  to `--ci`, `--trusted-ref`, `--isolated-browser`, or `--config` naming a file other than the
  root `usabl.config.json`.
- First-run policy drafts: `usabl init` infers and writes `usabl.config.json` and
  `usabl.routes.json` only. `--app <dir>` drafts one app folder in a repository that holds
  several (see section 12). It never calls the gate and never consumes the files it just
  wrote, and it refuses to overwrite existing files unless `--force` is given (`--force`
  is init-only draft overwrite, not a gate bypass).
- Integration wiring: `usabl install <target>` wires exactly one integration surface per
  run. The targets are `--overlay`, `--claude`, `--claude-skill`, `--cursor`, `--codex`, `--codex-skill`, `--ci`,
  `--docs-ci`, and `--branch-rule`; zero or more
  than one refuses with exit 2. `init` scaffolds policy; `install` wires integrations; they
  are different commands (see section 12).
- Sign in once: `usabl session` opens a browser at the app, the person signs in, and it saves the
  Playwright storage state to `.usabl/session/storage-state.json` (0600, in a 0700 folder) only
  where git ignores it. Later runs sign in with it (see "Where the session comes from").
- Baseline drafts: `usabl baseline` runs two full UI scans and writes `.usabl-evidence.json`
  as a reviewable working-tree diff, holding only what both scans found. It lists the rest as
  intermittent, by screen and rule, and says how to handle them (see Evidence floor). A floored
  entry either scan did not see and cannot confirm was fixed is carried into the new floor at its
  recorded count, with or without `--partial`. It refuses, writing nothing, when such an entry is
  a version 1 placeholder count (exit 3); when such an entry comes from a version 1 or 2 floor,
  whose count may stand for accessibility barriers in table rows (exit 3); when the floor it would
  write holds a screen id or element key with a URL parameter whose name looks like a credential
  (exit 2, see Evidence floor); when `.usabl-evidence.json` is a symbolic link to an empty file
  (exit 2, section 12); and when the floor it would replace exists and does not parse
  (exit 4). `--due <date>` gives every entry it writes from its scans that due date for the
  overdue debt policy (section 9). An entry it carries from the floor it replaces, because the
  scans did not see it, keeps the due date it had, or none, and the report says how many entries
  got the date and how many kept theirs. A date it cannot read, a date in year 0000, or a date
  that has already passed in UTC exits 2 before anything is scanned. Without `--due`, an entry keeps the
  due date it had.
- Debt policy: `usabl debt policy [on|off]` prints the overdue debt policy, or sets
  `debtPolicy.enforce` in `usabl.config.json`, or the file `--config` names, and keeps
  `maxAgeDays`. The message names the file it wrote. It rewrites the file as two-space JSON and
  says to review the whole diff when that changed its layout. The config is a guarded path, so
  the change goes through review like any policy edit.
- Debt overdue: `usabl debt overdue` lists accessibility debt past its deadline on the trusted
  branch. Exit 0 when the policy is off or nothing is overdue, 1 when something is overdue, 4 when
  the history or the floor cannot be read. The history workflow's `overdue-debt` job runs it.
- Floor prune: `usabl floor prune` re-arms the gate on cleanly scanned screens. It removes
  entries whose identity is gone, and lowers the recorded count on entries whose identity is
  still present but now holds fewer barriers. An absent entry the run cannot confirm was fixed,
  because nothing shows its part of the page rendered (section 9), is kept and named;
  `--unconfirmed` removes those too and says how many and why. An entry saved with a source file or
  line attribute in its key matches no finding (section 9), so its absence shows no fix: prune always
  keeps it and names `usabl baseline`. The report says it kept entries on
  screens the run did not scan cleanly only when it kept some. It scans every docs page source in
  the manifest as well as uiFileGlobs, the same way baseline does, so a docs entry can be confirmed
  or removed. It never raises a count and never adds an
  identity: accepting new debt is what `usabl baseline` does, under review. It leaves version 1
  name and structural counts alone, because those are placeholders the gate does not compare and
  writing a real number under them would present a placeholder as an observation. It keeps the
  version it read and writes every other top-level field back as it was, in its place, so a
  `scope: "partial"` floor stays partial and a field from a newer floor survives. `prune` is the
  only subcommand; anything else exits 2. With debt tracking on, prune is an escape hatch rather
  than a routine step: a fix that two scans of main confirm already closes its slot (section 9).
- Debt: `usabl debt` lists the remaining accessibility debt by screen and rule, with the date
  each was first seen on main, its age in days, its trend (falling, rising, steady, or no data),
  and how many barriers are intermittent. It reads the floor (at `--trusted-ref` when given) and
  the history branch, scans nothing, and decides nothing. With tracking off it lists the floor
  and says why the dates are missing and how to turn tracking on. With the overdue debt policy on
  it also says what overdue means and lists overdue debt by screen and rule. `--json` prints the
  same data.
  `--out` is refused there, because plain `usabl debt` writes no file.
- Debt ledger: `usabl debt ledger [--json] [--out <file>] [--trusted-ref <ref>]` is the ledger of
  how long accessibility barriers stay open (section 9, The ledger). It reads the floor history of
  the trusted ref (default `HEAD`) and the history branch as committed objects, prints a table
  sorted by days open with a totals line, and writes the full ledger as JSON only when `--out`
  names a file. Each row is open, fixed (two clean scans), left the floor, or reopened, and its days
  say which way they can be wrong. Open rows count to the commit the ref names; it reads no clock.
  It decides nothing. Exit 0 when it ran, 2 when no floor was ever committed, 4 when git cannot
  run there or the history is larger than its limits.
- History: `usabl history record --out <file>` scans every screen of main and writes one history
  record to the file; `usabl history append <file>` adds it to the local `usabl/history` branch
  on top of `origin/usabl/history` and never pushes. Both run only in the default-branch
  workflow (section 9, Debt history). Record refuses a run that never saw the application, a run
  with nothing to check, and a checkout whose guarded files differ from HEAD. Append refuses a
  record or a history it cannot read and writes nothing then.
- Judge build: `usabl extract-build --archive <file> --into <dir>` reads every tar header first
  and unpacks only regular files and directories into a new, empty directory, refusing the whole
  archive on a link, a device, an absolute path, a `..` segment, or an archive over its bounds:
  2 GiB of archive, 64 KiB for one long-name or pax record, 100,000 members, and 2 GiB of
  extracted files, each checked on the declared sizes before anything is allocated or written
  (exit 1; exit 2 on bad arguments). `usabl serve-build --dir <dir>` serves it with GET and HEAD only, realpath
  containment, nosniff, and the root `index.html` for an extensionless path that has no file.
  With `--trusted-ref <ref>` it binds the loopback origin of `appBaseUrl` at that ref and refuses
  any other; with `--port` (and `--host`, default `127.0.0.1`) it binds what it was given. Both
  run only in the generated CI judge (section 11.4).
- Routes drift: `usabl drift routes` compares `usabl.routes.json` against the app router.
- Design drift: `usabl drift design` lists the approved requirements whose Figma design file
  changed after they were recorded (section 13.2). It exits 0 with no drift, 1 with drift, and 2
  when it could not check. `routes` and `design` are the only drift subcommands; anything else
  exits 2.
- Design import: `usabl import figma <file key> --frame <Frame name>=<surface id> [--frame ...]
  --out <file> [--owner <name>] [--min-target <css px>]` writes draft requirements, each with
  `approved: false`, from the accessibility stamps in a Figma file (section 13.2). It never
  overwrites a file. It exits 0 when it wrote the file and 2 otherwise. `figma` is the only source.
- Health check: `usabl doctor` is a read-only projection over the wired surfaces and always
  exits 0 (see section 11.9).
- Task brief: `usabl brief [--files <path> ...] [--json]` prints what an agent reads before it
  starts a task (see section 11.5). With no `--files` it uses the changed files git reports, the
  same way a local `usabl check` does.
- Sensitivity evidence: `usabl verify sensitivity [--app] [--screen <id> ...] [--json]` puts each
  declared defect in its catalog on a page in the scan browser and records whether the real checks
  and the real gate catch it, in `.usabl/sensitivity.json` (see section 25). It is measurement: it
  mints no verdict and no run record. It exits 0 whenever it ran and wrote the file, 2 when a flag or
  the config is wrong, and 4 when it could not run.
- Voice calibration: `usabl verify calibration [--transcripts <file> ...] [--json]` compares
  usabl's voice transcript of a fixed corpus with screen reader captures and writes
  `.usabl/calibration.json` (see section 26). It is measurement: it mints no verdict and no
  run record. It exits 0 when it wrote the report, 2 when a flag or a capture file is wrong, 3 when no
  screen reader capture is available (nothing is measured or written), and 4 when it could not run.
- CI: the workflow invokes `usabl check --ci --trusted-ref <base>`. On `check`, `--ci` is
  the CI-mode boolean and forces `--trusted-ref` (without it, `check --ci` refuses with
  exit 2). The same `--ci` token is the CI *install target* under `usabl install`; the two
  meanings are disambiguated only by the command.
- Comment: `usabl comment` reads a Result from stdin and prints the PR comment Markdown.
- Enforce: `usabl enforce accessibility` and `usabl enforce policy --trusted-ref` read
  Result JSON from stdin. They project CI status. They never call the gate and never mint a
  verdict. GitHub stays out of `run()`. `enforce accessibility` exits 0 on no accessibility
  verdict only when the Result also says nothing was to check (`coverage.nothingToCheck` is
  exactly true), which is the idle run. No verdict with exit 0 on any other Result exits 4 with
  "accessibility: no verdict", the way the comment and the Stop hook read it. `enforce policy`
  exits 3 when a pull request changes the design requirements and they do not load at its head
  (section 9, Verdict computation, step 1). No approval clears exit 3.
- Both read the Result as a document someone else wrote, so both check the whole document against
  the Result contract before they use any of it: every list is a list, every count is a whole
  number, every enum value is one of its values, and every nested object has the fields the
  contract gives it. A field the contract does not name is dropped. A document that does not
  match, or text that is not JSON, exits 4 with a plain reason on stderr that names the field by
  its path, for example `findings[0].severity`, and never repeats the value. `usabl comment`
  prints no comment in that case. The check is of shape, plus two agreements. Each verdict must
  carry the exit code the engine writes for it (pass 0, regression 1, approval_required 2,
  not_covered 3), and a Result with no verdict must exit 0 or 4. The same holds for
  `accessibilityVerdict` and `accessibilityExitCode`. A document that shows one outcome and exits
  with another exits 4 and names the exit code field. And `verdict` and `accessibilityVerdict`
  must be a pair the engine writes: without a policy hold the two are the same verdict, or both
  null with the same exit code, and `approval_required` sits over any accessibility outcome,
  an idle scan included (`accessibilityVerdict` null, exit 0), but never over exit 4. Any other
  pair exits 4 and names `verdict`. The check does not test whether the other
  values agree with each other, so a well-formed document is still only as true as whoever wrote
  it, and the run record, not the document, is what proves a run happened.
- `usabl enforce policy` reads the pull request from the event file that `GITHUB_EVENT_PATH`
  names. The head SHA in it, `pull_request.head.sha`, goes to git as a ref, so the command
  refuses a value that is not a full commit id, exactly 40 or 64 lowercase hex characters, before
  any git call. A shorter value can also be a branch name, which git would read as that branch.
  It exits 2, the code it uses for an event file it cannot use, and the message names the field
  but not the value.
- The stop hook and overlay call the library's `run()` function directly.
  Section 11.5 describes the proposed MCP integration.

`usabl init` leaves the evidence file and waivers alone. Run
`usabl baseline` to draft the evidence file as a working-tree diff for review and merge.

### 11.2 Stop hook (headline)

When upgrading from 0.3.1, `usabl doctor` recognises the installed hooks and skills.
Run the matching `usabl install` command to update the wording in place.
The Codex Stop command stays the same so the update preserves its trust.

Fires on the assistant's Stop lifecycle event. Behavior matrix:

- The repository root, then the config, before anything is parsed. The hook finds the
  repository root with `git rev-parse --show-toplevel` from the folder it starts in, because
  that folder follows the assistant when it changes directory. When `CLAUDE_PROJECT_DIR` is set
  and names a folder inside a git work tree, the hook starts there; Claude Code sets it to the
  project root. When it names a folder in no work tree, for example a parent folder the session
  was started in, and the hook's own folder is in one, the hook uses its own folder's work tree.
  That folder follows the assistant, so it may not be the repository the session changed, and
  every decision says so: each verdict line from a run, the stored run record line included, carries
  "checked the repository the assistant stopped in" in its brackets, and every decision, blocks
  and the lines that open "NO PASS -" included, is followed by "Note: the project folder
  (CLAUDE_PROJECT_DIR) is outside any git repository, so usabl checked the repository the
  assistant was in when it stopped ... If the work was in another repository, run usabl check
  there.", with the top-level folder name of that repository under "repository checked" inside
  the untrusted frame. After a block that note is on stderr, as the other notes are.
  When neither is in a work tree, the hook gives the outside-work-tree note below, naming
  `CLAUDE_PROJECT_DIR`. The rule is the same in Cursor mode. In Codex mode the hook never reads
  `CLAUDE_PROJECT_DIR`: Codex sets no project folder variable, so a value in its environment was
  left by another tool and names another project. Codex runs the hook in the session's working
  directory, and the hook works in the repository root above it, so a Codex stop never gives the
  `CLAUDE_PROJECT_DIR` note. The
  config, the run record, the bypass file, the scan, and the session pin key all use the root. The
  hook then compares the raw bytes of
  `usabl.config.json` in the working tree with HEAD:
  - HEAD has the config and the working copy is the same bytes: the hook parses it and goes on.
  - HEAD has the config and the working copy differs, is missing, or cannot be read, or the
    config does not parse: block as approval required, before anything parses the working
    copy. The reason opens "NO PASS - approval required:", says what happened and that
    nothing was checked, tells the model not to edit the file to clear it, says what clears it,
    and names `usabl bypass`. Read and parse errors go inside the untrusted frame.
  - Neither HEAD nor the working tree has the config, and no session pins for this root (below):
    the hook asks the trusted branch, as a stop with a starting commit does (see "What a stop
    checks"). Nothing runs in any of these cases.
    - The starting commit holds `usabl.config.json`: this branch removed it, which CI reads as a
      policy change. Block as approval required: "NO PASS - approval required:
      usabl.config.json is in the commit where this branch left the trusted branch, but it is
      missing from the working tree and from the last commit ...", with the next step to restore
      the file as it is at that commit, or to have a code owner approve the removal on the pull
      request. This holds at the first stop of any session, whatever the session id. When the tip
      of the trusted branch has no config either (usabl was dropped there too), the next step
      adds: "The trusted branch has no usabl.config.json either. If usabl was removed there,
      update this branch from the trusted branch (merge it or rebase onto it), then stop again."
    - Only the tip of the trusted branch holds it: the branch is older than the setup, the block
      under "A branch made before usabl was set up" below.
    - Neither holds it: allow with "NO PASS - usabl is not configured here: ..." and the step
      to run `usabl init`.
    - The hook found no starting commit (no trusted branch, or one it cannot use) or the lookup
      failed: the same allow, and the note adds that usabl could not tell whether the trusted
      branch has a `usabl.config.json` that this branch removed.
  - The working tree has the config and HEAD does not, but HEAD exists (a new, uncommitted
    setup): the guard reports `usabl.config.json` as a changed guarded file, as it does for any
    new guarded file, so the run goes on and ends `approval_required`, which blocks. A new
    config that does not parse blocks as approval required before the run.
  - A repository with no commits yet, or an orphan branch with no commit yet, has no HEAD. The
    hook parses the working config and goes on, and the guard then fails to read HEAD. The stop
    fails open with disclosure: "NO PASS - stop hook error: ...", with git's "make a first
    commit" step inside the untrusted frame. It does not block.
  - The guard or the session pin computation fails for any other reason, such as a git listing
    past the read limit: the hook cannot tell whether guarded policy changed, so it blocks with
    "NO PASS - approval required: usabl could not tell whether guarded policy files changed,
    because the guard failed ..." and the error's first line inside the untrusted frame, as it
    blocks for diverged guarded files. Before, such a failure fell to the internal error allow
    below.
  - Reading or checking the stored run record fails: the run record only offers a fast allow, so the
    hook drops the fast path and runs the full check, and the decision is the run's.
  - Neither HEAD nor the working tree has the config, but this session already recorded pins for
    this repository root: an earlier stop read a committed config, so the config was removed and
    committed during the session. That is drift, and the stop goes through the drift block, with
    `drifted files: usabl.config.json` inside the frame.
  - The hook found no git work tree from the folder it started in, for example `.git`: allow
    with "NO PASS - the stop hook ran in a folder outside any git work tree, or git could
    not run there ... so it could not find the repository and checked nothing on this stop.",
    the folder inside the untrusted frame, and the step to run `usabl check` from the project
    root. "usabl is not configured here" is only for a work tree with no config in the working
    tree or the last commit, and none at the starting commit or on the trusted branch, or no
    starting commit to ask (then the note says so).
  Each of these blocks lets one continuation through while `stop_hook_active` is set (Cursor:
  `loop_count` above 0; Codex sends `stop_hook_active` as Claude Code does), marked NO PASS, as every other block does. A continuation that
  goes through tells the model not to edit the file to make a later stop pass; only a block
  speaks of clearing it.
- What a stop checks: what CI will check. CI checks every file changed since the pull request
  left its base branch, so a stop checks every file changed since this branch left the trusted
  branch, plus staged, unstaged, and untracked changes. The trusted branch is the default branch
  git records for origin in `refs/remotes/origin/HEAD` (a clone sets it; `git remote set-head
  origin --auto` sets it later). The starting commit is the merge base of that branch and HEAD,
  and it must be an ancestor of HEAD. The committed part is listed by `listChangedFiles`, the
  function `usabl check --trusted-ref` uses in CI, from the starting commit, with `-z`. So an
  agent that commits a UI change and then stops is checked; before, the hook checked only
  uncommitted changes and said there was nothing to check. The hook passes the list and the
  starting commit to `run()`, and the run record lists the commit (Run record binding).
- Policy on a stop with a starting commit. CI reads policy at the base of the pull request, so a
  stop with a starting commit reads it at that commit. The hook runs the guard twice: against
  HEAD, as before, and against the starting commit. Both run before the run record fast path, and a
  guarded file either one reports is a changed guarded file. The hook also passes the starting
  commit to `run()` as its trusted ref, so the run guards against it, reads the floor and the
  waivers from it, and plans from the config at it when `usabl.config.json` differs from it. A
  waiver, a floor entry, a narrower `uiFileGlobs`, or a routes edit committed on the branch
  before the first stop is then a guarded change, as it is in CI: the stop says NO PASS,
  APPROVAL REQUIRED, names the files inside the untrusted frame, and blocks once. The message
  adds "usabl compared guarded policy files with the commit where this branch left the trusted
  branch, as CI compares them with the base of the pull request. A guarded file committed on
  this branch still counts as changed, and CI will ask for a code owner approval for it. To clear
  this without approval, put the file back as it is at that commit." A guarded file changed only
  in the working tree is still reported, by both compares. The session pins are unchanged: they
  catch policy that changes between stops of one session. Deps are still built without a trusted
  ref, so a saved session (`usabl session`) still signs the scan in.
  - A stop with no starting commit (no trusted branch, or a port with no way to find one) reads
    policy as before: compared with HEAD by the guard and the session pins, with the floor and
    the waivers read from the working tree. A policy change committed before the first stop is
    then taken as policy on that stop, and only CI sees it.
  - Where policy is read depends on where `usabl.config.json` is. The hook asks git whether the
    starting commit and the tip of the trusted branch each hold it. For each commit it first runs
    `git cat-file -e <commit>^{tree}`, so a missing or broken tree object is a git failure, then
    `git ls-tree --full-tree --name-only -z <commit> -- usabl.config.json`: the name in the listing
    means held, an empty listing with exit 0 means absent, and any other answer is a git failure.
    A git failure is the not-covered gap below, never "no config". A starting commit that holds
    anything at that path reads policy there, as above. Every git call usabl makes, this step
    included, runs with `GIT_NO_LAZY_FETCH=1` and `GIT_ALLOW_PROTOCOL=none` in its environment
    (section 8, "Programs the repository names"), so in a partial clone no git call of a stop
    fetches from origin: git 2.45 and later do not try, and an older git tries with no transport
    allowed, so the fetch fails and is a git failure. When neither commit holds it, the hook also asks the
    tip of every other branch of origin, from local objects only, in two git calls. The first is
    one `git for-each-ref
    --format=%(objectname)%09%(refname)%09%(HEAD)%09%(upstream) refs/remotes/origin/ refs/heads/`,
    which lists the branches of origin and the local branches, with the branch checked out here
    and each local branch's upstream. The second is one `git cat-file --batch` that reads the root
    tree of each distinct tip (`<commit>^{tree}`), read one character per byte. Whether the
    config is there comes from the entry names in that tree, never from the config's own object,
    which a blob-less partial clone does not have. A config found at any tip is the answer, even
    when other trees are missing. An answer git was not expected to print (a second branch
    checked out here, a header that is not a tree, a size or an entry cut short), or a call that
    fails, is a git failure, and anything at the config path counts as held. git may print up to
    64 MiB on each call; past that the gap's error says git printed more than usabl reads.
  - A tree the clone does not have, at the starting commit, at the trusted tip, or at another
    branch of origin: the hook asks git for each object's type (one `git cat-file --batch-check`)
    and whether this is a partial clone (`git config -z --get-regexp` for `extensions.partialclone`
    or a `remote.<name>.promisor`). A commit whose tree is missing in a partial clone, which is
    what a treeless clone (`--filter=tree:0`) leaves after a fetch, is the not-covered gap below
    with the reason "this is a partial clone that does not have the tree of a commit usabl needs
    to read ...". Its next step is "Next: run git ls-tree once with each name under "tree not in
    this clone" in the untrusted text below ...", not a fetch: `git fetch` does not load trees in
    a treeless clone, and `git ls-tree <name>` reads the tree, so git loads it. The names go
    inside the untrusted frame as "tree not in this clone: ...": the full ref of a branch with a
    plain name, such as `refs/remotes/origin/main`, else the commit id, at most 10 and then the
    count of the rest. The full ref is named because git looks a short name such as `origin/main`
    up under `refs/heads/` and `refs/tags/` first, so a local branch or a tag of that name would
    take the step, load its own tree, and leave the gap. In a treeless clone this gap can
    follow every `git fetch` that moves the trusted branch, and on the setup path it follows
    while any other branch of origin has a tree that is not local, until those trees are loaded.
    A branch of origin that names a blob is a git failure that says "<branch> names a blob, not a
    commit, so it has no tree to read". git reads a branch of origin that names a tree as that root
    tree, so a tree that holds `usabl.config.json` counts as held. A missing commit, or a missing
    tree outside a partial clone, is a git failure that says so.
  - A branch that sets usabl up: neither the starting commit nor the tip of any branch of origin
    holds `usabl.config.json`. There is no trusted policy to read, so the stop checks the same
    changes (every change since the starting commit, and the run record binds that commit), reads the
    branch's own policy, and guards it against HEAD only, as a stop with no trusted branch does.
    The verdict line says so in its brackets, "No new accessibility barriers found by automated checks. (exit 0, policy from this branch, not
    approved yet)" (the stored run record line and an idle line too), and every decision is followed
    by "Note: this branch sets usabl up. ... That policy is not approved yet: a code owner must
    approve it in CI before it counts ...". CI is unchanged: the policy check still asks a code
    owner to approve the new config. Before the config is committed, the guard reports it against
    HEAD, so the stop reads approval required until the commit. Before, every stop on such a
    branch read approval required until the branch merged.
  - A stale `origin/HEAD`: neither the starting commit nor the tip of the trusted branch holds
    `usabl.config.json`, but the tip of another branch of origin does. After a project moves its
    default branch (for example from `master` to `main`), `origin/HEAD` can still name the old
    branch, and a fetch does not move it. So the stop does not read this branch as one that sets
    usabl up. It is the not-covered gap below, with the reason "... another branch of origin has
    one at its tip, so origin/HEAD may be stale ..." and the `git remote set-head origin --auto`
    step first. The first such branch in name order whose name is a plain name (letters, digits,
    and `. _ - /`, the rule `usabl install` uses for a branch name) is named inside the untrusted
    frame as "branch with usabl.config.json: origin/<name>"; a branch with any other name is not
    named. This branch's own copy on origin does not count, so a branch that sets usabl up still
    reads as one after it is pushed: from the listing above (so no branch name is passed to git),
    the lookup skips the branch of origin with the name of the branch checked out here and that
    branch's upstream when it is a branch of origin (git's reading of `branch.<name>.remote` and
    `branch.<name>.merge`). A branch of origin named `main`, `master`, `trunk`, or `develop` is
    never skipped. With a detached HEAD nothing is skipped. Known limits: a setup branch named
    one of those four, once pushed, is this gap until the setup merges. When the project renamed
    its default branch to a name outside the four and `origin/HEAD` is stale, a branch named
    after the new default branch, or one that tracks it (git sets that upstream by default for a
    branch made from `origin/<name>`), skips that branch, so a configured repository still reads
    as a setup branch there. CI still reads policy at the real base of the pull request and
    blocks. Only the branches of origin are asked. When origin is a fork made before the setup
    and never synced, and the branch starts from another remote's branch that has the config
    (for example `upstream/main`), no branch of origin has a config, so the branch reads as a
    setup branch. CI reads policy at the real base of the pull request there too.
  - A branch made before usabl was set up: the tip of the trusted branch holds
    `usabl.config.json` but the starting commit does not, whether or not this branch has a config
    of its own. The stop checks nothing and blocks once with "NO PASS - usabl is set up on
    the trusted branch but not on this branch ...", the branch name inside the untrusted frame,
    and "Next: update this branch from the trusted branch (merge it or rebase onto it), then stop
    again." It lets one continuation through with the same text, as the drift block does. A
    stored run record is not used, because this is decided before the fast path. After the update the
    starting commit holds the config, and the stop reads policy there.
  - A detached HEAD, a rebased branch, and a branch that changed since an earlier stop all have a
    merge base, so each stop checks every change since that commit. After a rebase that is the
    rebased commits; the changes the branch took in from the trusted branch are not rechecked.
  - HEAD on the trusted branch itself: when the local branch is level with origin's, the starting
    commit is its tip and the stop checks uncommitted changes only. When the local branch is
    ahead, the stop also checks the commits not on origin yet.
  - A trusted branch is named but its starting commit cannot be used: `origin/HEAD` names a ref
    that is not `refs/remotes/origin/<name>` (a local branch under `refs/heads/`, a tag, a branch
    of another remote, or `origin/HEAD` itself), git has no commit for the
    branch, the branch and HEAD share no commit in this clone (a shallow clone, or unrelated
    history), the commit is not an ancestor of HEAD, `origin/HEAD` may be stale (above), a
    partial clone does not have a tree it needs (above, with its own `git ls-tree` step), git
    fails while it looks, or git cannot list the files changed since it. The stop is a not-covered
    gap: it checks nothing and blocks with
    "NO PASS - not covered: usabl could not find where this branch left the trusted branch
    ...", the reason, "It did not fall back to the uncommitted changes alone or to the whole
    history.", and the step to fetch the branch with its history (`git fetch origin`, or `git
    fetch --unshallow` in a shallow clone). When `origin/HEAD` names a ref that is not a branch
    of origin, a branch this clone has no commit for, or a branch that may be stale, the step
    names `git remote set-head origin --auto` first: after a default branch rename `origin/HEAD`
    still names the old branch, and a fetch does not move it. The branch name and git's error are inside the
    untrusted frame, and changed guarded files are named there too. It never reads as nothing
    to check, and it lets one continuation through, marked NO PASS.
  - No trusted branch at all (`refs/remotes/origin/HEAD` is not set, for example a repository with
    no remote, or a single-branch clone): the stop keeps the uncommitted scope, and every
    decision, a block, an idle line, and a stored run record allow included, is followed by "Note:
    usabl found no trusted branch to compare this branch with ... Work already committed on this
    branch was not checked on this stop." and the `git remote set-head origin --auto` step. In
    Claude Code the note reaches the person through `systemMessage`. A note after the decision is
    easy to miss, so an allow line also says it inside its parentheses: "No new accessibility barriers found by automated checks. (exit 0, no
    trusted branch found to compare policy with; see the note below): ...", the stored run record
    line ("Stored run record (exit 0, not re-scanned, no trusted branch found ...)"), and
    the idle line ("NO VERDICT: IDLE (exit 0, no trusted branch found ...)") alike. When an allow
    line carries more than one note, they come in a fixed order after the exit code (and after
    "stored run record, not re-scanned" on the stored run record line): "session drift not checked",
    then "policy from this branch, not approved yet", then "checked the repository the assistant
    stopped in", then the no trusted branch warning. Each note appears whenever its condition
    holds, so a line never drops one for another.
  - Limit: any process in the session can move `origin/HEAD`, or the branch it names, with
    ordinary git commands such as `git update-ref refs/remotes/origin/main HEAD`. That shrinks
    the stop's scope to the uncommitted changes, and usabl cannot tell this from a fetch. CI,
    which checks the pull request against its real base, is the backstop. Pointing `origin/HEAD`
    at a ref outside `refs/remotes/origin/` is the gap above, so that form does not shrink it.
    Moving it, or the branch it names, to a commit from before usabl was set up, while the tip of
    another branch of origin still holds the config, is the stale `origin/HEAD` gap above. When no
    other branch of origin that counts holds one, for example after the session moves or deletes
    those refs too, or, for a branch with a name other than `main`, `master`, `trunk`, or
    `develop`, names its local branch after it or sets its branch's upstream to it, the move makes a configured branch read as a branch that sets usabl up: the stop then
    reads the branch's own policy, and its verdict line says "policy from this branch, not
    approved yet". Rebuilding the
    branch on such a commit while the trusted branch keeps its config is the older-branch block
    above. Moving the ref to a commit the session made, one that holds a weakened config, waiver,
    or floor, also chooses the policy the stop reads: the guard against that commit is clean, and
    the stop can read a plain Pass on weakened policy. Moving it to a commit from before the
    setup on a branch that removed its config turns the approval-required block back into the
    "not configured" allow. Only CI, which reads policy at the real base of the pull request, is
    authoritative.
- `usabl check --branch-scope` is the way to finish a check a stop could not finish, for example a
  stop that ran out of time. It finds the starting commit and lists the changes with
  `resolveBranchScope`, the function the hook calls, so it checks the same changes and passes the
  same `changedFiles` and `baseRevision` to `run()`. With a starting commit it also passes that
  commit as the trusted ref, so policy is read and guarded at it, as on the stop (above). A
  guarded file that differs from it, committed or not, exits 2 (approval required), and the next
  step says the files were compared with the commit where this branch left the trusted branch,
  that a committed file still counts, that a code owner approves it on the pull request, and that
  putting the file back as it is at that commit clears it. Without a starting commit the policy
  reads are the plain local check's. Output and exit codes are the plain local check's. Its
  run record verifies on the next stop of the same
  tree with the same starting commit. One more UI edit changes the tree, so the next stop runs the
  full check. A commit that only records changes already checked leaves the tree and the starting
  commit as they were, so the run record still stands. A merge or a rebase that moves the starting
  commit makes the stop run the full check. A plain `usabl check` run record is not used by a stop
  with a starting commit.
  - No trusted branch: it checks the uncommitted changes and prints the same note as the hook on
    stderr, with the `git remote set-head origin --auto` step.
  - A branch that sets usabl up: it checks the same changes with the branch's own policy, as the
    stop does. The verdict line of the text output says "policy from this branch, not approved
    yet" in its brackets, and stderr gets the hook's "Note: this branch sets usabl up. ..." line.
    The exit code is the run's. Known limit: the JSON output is unchanged and has no field that
    says where policy came from, so with `--json` a setup branch whose run passed reads
    `"verdict": "verified"` with exit 0, the same as a check under approved policy. The policy
    note is only on the text verdict line and on stderr.
  - A branch made before usabl was set up on the trusted branch: it scans nothing, saves no
    run record, prints "usabl: NO PASS - usabl is set up on the trusted branch but not on this
    branch ..." with the branch name inside the untrusted frame and the step to update the branch
    and run it again, and exits 4.
  - A starting commit it cannot find or use: it scans nothing and saves no run record. It prints the
    hook's reason on stderr, "usabl: NO PASS - not covered: usabl could not find where this
    branch left the trusted branch ...", with the branch name and git's error inside the untrusted
    frame and the step to fetch the branch and run it again, and exits 4, the code of a run that
    could not check. It never exits 0, `--self-check` included.
  - It is refused with exit 2 next to `--ci`, `--trusted-ref`, or `--isolated-browser`, and the
    message names the flag to drop. `check` takes no named surface or file list.
  - It is refused with exit 2 next to `--config` naming any file other than `usabl.config.json`
    at the project root (`--config usabl.config.json` and `--config ./usabl.config.json` run),
    because the hook plans from that file and the run record answers the hook. The message says to
    drop `--config`. The path is resolved against the folder the command runs in and must match
    `usabl.config.json` at the repository root (git's top level) twice: as written, without
    following links, and by the real path the operating system opens, which follows a link
    before the `..` after it. So from a subfolder, `--config ../usabl.config.json` names the
    root file and runs. A path that opens any other file is refused: a link elsewhere that points
    at the root file, a file outside the repository, and a spelling such as
    `x/../usabl.config.json` where `x` is a link out of the repository, which matches on paper
    and opens a file outside. A run that passes then reads the root file by its plain name. A
    check from a subfolder runs at the repository root, as the hook does, so it reads the same
    guarded files and saves its run record where the next stop looks. From a subfolder with no
    `--config`, the default name means a file in that folder, so it is refused with exit 2 and
    the message says to run from the project root or pass `--config` with the path to the root
    file. The run record does not bind the config bytes, so any `usabl check` saves a run record only
    when the config it planned with is the root `usabl.config.json` by real path. A plain check
    with `--config` naming another file, and a run through `--isolated-browser`, save none and
    say so on stderr, so no stop answers from a scan planned with a config it does not read.
- Advice names that check. On a stop with a starting commit, each hook message that tells the
  reader to run a check says `usabl check --branch-scope`: the step after a verdict usabl does not
  recognize (block and continuation), the continuation steps for a regression and for gaps, a run
  that did not finish, a hook error after the scope was found, and a run record that could not be
  saved. A stop with no starting commit keeps `usabl check`. The messages written before the stop
  finds its scope keep `usabl check`: a guard failure, a folder outside a work tree, input the
  hook could not read, and the scope gap itself. Which stops block and which allow does not
  change.
- Stop time. A wider scope scans more screens on a long branch. A stored run record still answers
  a stop of an unchanged tree with the same starting commit without a scan. When an assistant
  ends a hook at its time limit, it reads no answer from it and lets the stop go on, so a stop
  that ran past the host's limit would not be a block. So the hook keeps a deadline of its own,
  shorter than the host's limit (`src/surfaces/stop-hook-deadline.ts`):
  - The host's limit. The Claude Code hook `usabl install --claude` writes has `"timeout": 600`,
    and its command sets `USABL_STOP_HOOK_TIMEOUT=600` in front of `npm exec`, so the runner
    reads the same number from its environment. An environment variable, not a flag, so a usabl
    older than the command ignores it instead of refusing an unknown flag. The Cursor hook has
    `"timeout": 300` in `.cursor/hooks.json`, and the adapter script `usabl install --cursor`
    writes sets `USABL_STOP_HOOK_TIMEOUT` to the usabl stop entry's timeout (the smallest one
    when there are several, in whole seconds of at most six digits). A Claude Code hook command
    that sets no variable, such as the one earlier releases wrote, makes the runner plan to 600
    seconds, the default Claude Code's hooks documentation gives for a command hook with no
    `timeout` (the Stop event keeps it), so its deadline is 570 seconds. An adapter script that
    sets none, such as the one earlier releases wrote, makes the runner plan to 300 seconds. The
    Codex hook `usabl install --codex` writes has `"timeout": 600` in `.codex/hooks.json`, and its
    command sets `USABL_STOP_HOOK_TIMEOUT=600` the same way. A Codex hook command that sets no
    variable, which only a person's edit makes, makes the runner plan to 600 seconds, the timeout
    Codex's hooks documentation gives a hook with no `timeout`. A
    variable that is set always wins. A value that is not whole seconds from 1 to 999999 with no
    leading zero is ignored, and the out-of-time message then says it was set to a value that is
    not a whole number of seconds and was ignored. The message never prints the value.
  - Limit: the Claude Code command and the Cursor script earlier releases wrote set no variable,
    so a value the assistant's process inherits from its environment wins. A value larger than
    the host's limit lets the host end the hook first, and the stop goes on. `usabl doctor`
    cannot see the environment, but it reports both older forms as drifted, and
    `usabl install --claude` or `usabl install --cursor` closes the gap. The hooks it writes set
    the variable themselves, so an inherited value does not reach the runner.
  - Limit: on an older Claude Code release whose default for a command hook was 60 seconds, a
    hook that states no limit can still be ended by Claude Code before usabl answers, and the
    stop then goes on, as in earlier releases of usabl. This lasts until `usabl install --claude`
    runs again and the hook states its limit. `usabl doctor` reports such a hook as drifted.
  - The stop-hook command runs the checks in a worker thread, and its own thread keeps the
    deadline. That thread reads nothing and checks nothing, so the deadline fires even while the
    checks run for minutes without a break, such as a slow pattern on a long line. The worker reads
    for itself and sends each write of the answer here: the output, the run record, the bypass file it
    removes, and the session pins. This thread writes each one through the same claim as before, so
    only one answer reaches the host, a run record or pin the worker sends after the deadline took the
    answer is not written, and an answer the worker started first stands. At the deadline this
    thread blocks with the out-of-time message, asks the worker to close the browser, waits at most
    the browser close wait, ends the worker, and ends the process. A real stop held by the old slow
    pattern on a long line answered 15.06 seconds after it started against a 15 second deadline,
    and ended at 20.1 seconds against a 30 second limit; before, the same stop answered at 38.0
    seconds. The worker starts before the rest of usabl loads, so
    both load at once, and it gets the hook's own environment and nothing more: an idle stop took
    about 4.3 seconds against 3.75 before, on a loaded 8-core machine. A worker that ends or fails
    before it answers gets the answer a failed check gets, `NO PASS - stop hook error`, which
    does not block, as before. Ports a test builds run the checks in the test's own thread.
  - No working-tree read can keep the process from ending. A plain read of a named pipe waits for
    a writer and holds a thread of Node's shared pool, and a process with such a read pending does
    not exit: one `mkfifo .usabl/bypass-once` kept a stop running past 40 seconds against a 30
    second limit, after its deadline answered at 15 seconds. Every read from the working tree (the
    source files the import graph reads, the config, the route and docs manifests, the
    requirements, the run record, the bypass file, the saved session) now checks that the path is a
    regular file, opens it with `O_NONBLOCK`, and checks the opened file again, so a pipe, a
    device, or a socket is refused at once, never read as an empty file. The Stop hook writes down
    each refused path. While one is written down, every answer says so first: an allow becomes the
    block "NO PASS - usabl did not read 1 path(s) in this repository", naming the paths,
    once, with no run record saved, and an active continuation is let through with the same words.
    A pipe at a session pin file is a pin refusal, which the stop states and goes on from, as
    before. Each of these stops ended in 3 to 7 seconds on a loaded machine.
  - git waits on a pipe it reads, in the git folder (`.git/HEAD`, `.git/config`, a ref) or in
    the working tree (a `.gitignore`), and usabl cannot refuse those paths, because git opens them.
    So no git command holds one of usabl's threads past the deadline. The three commands that find
    the repository run in the hook's own thread before the deadline's timer, so each gets the time
    left before the deadline, is killed when it runs out, and the stop then gives the deadline's
    answer; before, a pipe at `.git/HEAD` gave no answer at all. The command that checks for a last
    commit, and the checks' other git commands, run in processes the worker waits for without
    holding its thread. At the deadline the hook kills every direct child process of the stop,
    found with `pgrep -P`, before it ends, so no git it ran waits on after the stop. That `pgrep` is
    found as git is, never in a `node_modules/.bin` folder or in the repository (section 8, "How it
    works"). A process one of those children started is not killed. A pipe at `.git/HEAD`,
    `.git/config`, a ref, or `.gitignore` each gave the block "NO PASS - usabl ran out of
    time" at about 15.4 seconds against a 15 second deadline and a 30 second limit, with no git
    left running. The block does not name the pipe, and with the default limit the stop takes the
    full 570 seconds. usabl reads the saved session file once, refusing a pipe, and hands
    Playwright the parsed contents, so the browser never reads the file again by its path, and a
    pipe put there after usabl's check, by a process running during the stop, is never read.
  - The checks also carry their own bounds, for `usabl check` and CI, where no host limit applies
    but a stall is still a failure. The import reader reads in time that grows with the length of
    the text: the static import pattern took time that grew with the square of a line's length
    (80,000 characters took 20.9 seconds), and the loader call readers, the comment check, and the
    lists of loads and edges grew with the square of a file's calls (10,000 calls took 13.4
    seconds). A hand-written reader gives the pattern's answers, and a test compares the two on
    30,000 generated texts. A file longer than 4,194,304 characters, or with a line longer than
    1,048,576, is not read for imports: it is a load that may load any file, never a file with no
    imports. So a screen whose imports reach such a file is checked for every changed UI file, and
    its import chain names the file. A changed file that no import usabl read reaches, and that no
    surface lists, is still an unresolved gap, and the gap's reason names the unread file: that it
    may load the file is a guess, and a wrong guess is a gap, never a pass. The vite alias reader reads its entries in time linear in the text too; the pattern
    it replaced took 14.5 seconds on 340,000 characters of `k: path.resolve(` lines. Test-file
    placement finds the loads that could reach each file in an index, by name, by folder, or
    because they may load any file, with the answers `importMayLoad` gives for each pair, so
    20,000 test files against 4,000 unresolved imports took 0.6 seconds instead of 25. The globs
    and dynamic imports it still tests file by file, the walk from each load, and the tests of a
    package folder's targets are charged to the placement budget, and a glob call with no pattern
    to match costs one step for each file. Past the budget, the files left are gaps. usabl's own glob
    matcher does not backtrack, so one match takes at most the pattern's length times the path's
    length. Many matches can still add up: a list inside the policy bounds took about 24 seconds
    to rule out one changed path of 3999 characters. So the app planner and the docs planner each
    carry a budget of 100,000,000 matching steps for the changed files, test-file placement
    carries 1,000,000,000 of its own (an app of 20,000 test files and 40 ordinary calls used 0.51
    billion), and `import.meta.glob` patterns have a budget of 65,536 characters for the run. All
    the step budgets together are at most about 60 seconds of matching on a loaded 8-core machine.
    Each planner tests the changed files in one fixed order, sorted by UTF-16 code units, so the
    same set of changed files gives the same gaps in any order. A changed file left untested when
    a budget runs out is a gap whose reason names the budget, never nothing to check. The guard's own matching carries no budget: a
    `guardedPaths` list inside the bounds took 9.2 seconds against one committed path of 3999
    characters. On a stop, the deadline now ends such a run with the out-of-time block; in `usabl
    check` and CI it is slow, never a pass (threat model, Threat 8). Node's `fs.glob`,
    which lists files on the working tree for the guard, test-file placement, and the
    `workspaces` patterns, never gets a part that can backtrack. The file system adapter reads
    `\` as `/`, expands brace groups, and rewrites and merges the parts as Node does. When no part
    holds more than one run of `*`, Node runs the written pattern itself. Otherwise each such part
    is listed as `*`, every other part stays as written, and usabl's own matcher filters what Node
    lists, so `src/` then `*a` twelve times then `*b` against a file name of 30 letters takes about
    50 milliseconds instead of 11 seconds. Expansions that cannot clash in Node's walk cache share
    one walk. On macOS and Windows fixed parts stay as written, as on Linux, a wildcard part Node
    was given as written keeps Node's answer, and a part listed as `*` is folded the way Node's
    regular expressions fold letter case, so one guard expansion costs about what it costs on
    Linux. Where the filter cannot match Node exactly it lists more (a file reached through a link
    to a folder, a file named before a trailing `/**`, a listing that ends with `.`, and a file
    Node's walk cache skips). Other syntax, such as a character class or an extglob group, runs in
    Node only inside a bound: at most 1024 characters, no extglob group, at most one run of `*` in
    any part, and at most 256 brace expansions. A pattern that names a path outside the folder is
    past the bound too, itself or in a brace expansion: one that is empty or starts with `/`, such
    as `{,zz}/**`; one that climbs above the folder with `..`, such as `..\outside\*`; and, on
    Windows, one that starts with a drive such as `C:` (elsewhere `x:` is a plain folder name). So
    is a pattern with a `..` after a wildcard part, such as `src/{a,**/..}/*.tsx`, since Node's walk
    of it depends on which expansions it walks together. Past the bound
    the pattern is not run. Config load refuses that syntax and those patterns in every policy
    glob list, and a `workspaces` pattern past the bound makes the workspace root unreadable, so
    every changed file the workspace check tests is a gap. The file reader that runs the pattern
    answers whether it is past the bound, for the platform it reads as, so a reader a test sets to
    Windows makes `C:/**` a gap on any host. A reader that cannot answer, such as a wrapper that
    does not pass the question on, is answered for the platform Node runs on. A folder whose name
    usabl does not control (a workspace package folder, the requirements folder the loader reads,
    and each literal entry the local guard lists on the working tree) is listed with the folder as
    the walk's start, so its name is read as plain text, never as a pattern. One limit remains, in
    a guarded path: when `usabl.routes.json` or `usabl.docs.json` diverged, coverage reads the
    working tree through a wrapper in `src/run.ts` that cannot list a folder with the folder as
    the walk's start, so a workspace package folder named with glob syntax has unknown sources:
    its test files keep their gaps, but another unreached test file that only that package loads
    can be excluded. That run's verdict is `approval_required`, never a pass. Node's own walk can
    also hold the worker's thread for seconds in one deep folder with many files; on a stop the
    deadline still fires (threat model, Threat 8).
  - The deadline is the host's limit less 30 seconds (570 seconds for Claude Code and Codex, 270 for
    Cursor). The 30 seconds cover npm starting the hook before the runner's clock starts, up to
    10 seconds to finish or write the answer, up to 10 seconds to close the browser, and the
    exit. Below a host limit of 60 seconds the runner keeps half the limit instead. Each wait
    after the deadline takes at most a third of the time between the deadline and the host's
    limit, so with a 40 second limit each wait is 6.666 seconds. The clock counts from the start
    of usabl's process, and the timer is injected, so tests never wait. Limit: npm's own start
    is not counted, and for a host limit of a few seconds starting npm and node can use the whole
    limit, so usabl cannot answer inside it. `usabl doctor` reports any limit below 60 seconds.
    Limit: the hook reads its input and finds the repository with git before the deadline's
    timer starts, so a git that does not return there holds the answer, as before.
  - When the deadline comes before the check starts its answer, the runner closes the browser,
    which stops the scan, saves no run record, and blocks once: "NO PASS - usabl ran out of
    time: this stop took longer than usabl's own limit of 570 seconds, so usabl stopped the
    check before it could check the change. Nothing is proven about this change, and no run record
    was saved.", then the limit it used and where it came from, then "Next: narrow the change
    and stop again, or run usabl check by hand, or raise the limit in the hook settings." and
    how to raise it for that assistant: for Claude Code, set the hook's `timeout` and the number
    in its command; for Cursor, set the stop entry's `timeout`, then run
    `usabl install --cursor` again so the adapter script passes it; for Codex, set the hook's
    `timeout` in `.codex/hooks.json`, then run `usabl install --codex` so the command matches it,
    and the message adds "Codex treats a changed hook as a new one: it skips the hook until each
    developer trusts it again with /hooks in Codex." When a Claude Code hook
    command set no limit, the message ends with "Run usabl install --claude again so the hook
    states its time limit." When a Codex hook command set no limit, it is not the command
    `usabl install --codex` writes, and that command does not change it. The hook that ran may
    come from a file other than the project's `.codex/hooks.json`, so the step names no file for
    it. The step for Codex is instead "The command that ran this hook does not set
    USABL_STOP_HOOK_TIMEOUT, so it is not the command usabl install --codex writes, and
    usabl install --codex will not change it. Replace it with that command, and set the hook's
    "timeout" to the number of seconds in the command. To get the command, run
    usabl install --codex. When it refuses, it prints the command, except when the refusal is for
    a Stop entry with no hooks: remove that entry, then run it again. When it does not refuse, the
    command is in .codex/hooks.json when it finishes." and the sentence about trust, which each
    Codex deadline message gives once. When `USABL_STOP_HOOK_TIMEOUT` was set to a value usabl
    ignored, the first sentence says "does not set USABL_STOP_HOOK_TIMEOUT to a value usabl can
    use" instead.
    In Codex mode no message names `.claude/settings.json`, `.cursor/`, Claude Code, Cursor,
    `CLAUDE_PROJECT_DIR`, `usabl install --claude`, or `usabl install --cursor`. The check named is `usabl check --branch-scope` once the stop found a starting
    commit. On an active continuation it lets the stop through once with the same notice and
    "usabl let this stop through without blocking again (continuation already active).", as the
    drift and older-pins blocks do, so a slow app cannot loop the agent. Pins the check would
    still write after the deadline are not written. Then the process ends, so the assistant
    reads the answer inside its limit.
  - Only one answer reaches the host. The check claims the answer with its first write of it
    (saving the run record, removing the bypass file, or a line of output), and the deadline claims
    it when it comes first. Only a stop that successfully removes the one-time bypass file
    skips the checks. A stop that finds it already gone continues checking. If the deadline
    expires while removal is pending, the deadline answers and the file may already be gone.
    When the deadline comes after the check claimed it, the check's
    answer stands, run record included, and the deadline writes nothing. The runner waits for that
    answer, then closes the browser and ends the process, each wait bounded as above. After a
    check answered, a browser close still running at the deadline is not waited for.
  - Limit: an answer still unfinished when its wait ends is cut short when the process ends.
    Claude Code then reads only what was written by then. The answer is a few small writes, so
    this needs a write that hangs.
  - `usabl doctor` reports a hook usabl cannot plan to (section 11.9).
  - `npm run measure:stop-time -- 1 5 20` measures a cold and a warm stop on the demo app for each
    number of changed screens, beside usabl's deadline for each assistant. It runs the generated
    Claude Code command, so the Claude Code deadline applies to it. It needs a built engine, the
    demo app (`USABL_FIXTURE_APP_CWD`), and Chromium, so it runs by hand on a quiet machine and
    is not part of `npm run check`. A signal while its fixture server is still starting stops
    that server once the start ends, and a signal while a stop runs stops the stop's whole
    process group.
- Input that is not JSON: allow with "NO PASS - the stop hook got input it could not read, so the stop went through and nothing was checked on this stop.", then the step to check the hook command in `.claude/settings.json` or `.cursor/hooks.json`, run `usabl doctor`, and run `usabl check` before calling the change accessible. In Codex mode the step names only `.codex/hooks.json` and adds "If you change the hook, Codex skips it until each developer trusts it again with /hooks in Codex." The notice about a session id usabl cannot use names Codex's `session_id` and `usabl install --codex` in Codex mode.
- An internal error: fail open with disclosure. The runner prints "NO PASS - stop hook error: ..." and allows, never a silent allow. Git failing to read the config at HEAD is such an error. A run that started and failed with no verdict, and with no diverged guarded file, prints "NO VERDICT: RUN FAILED (exit 4): usabl is not blocking this stop, but the run did not finish, so it proved nothing about this change." followed by "Next: run usabl check again, or check the change by hand, before you call this change accessible." and allows.
- A saved session usabl refuses to use: block once. The stop loads no page, and uses and saves no run record. The message opens "NO PASS - usabl did not use the saved session at .usabl/session/storage-state.json", then gives the reason, the fix, what clears it, and `usabl bypass`. When a file or a link is where the session's folder belongs, it opens "NO PASS - something other than a real folder is where usabl keeps the saved session" and says to remove what is there. It names `usabl bypass` only when `.usabl` is a real folder, because the command writes its file there. For a link at the session file that leads nowhere, the first words stay and the step is to remove the link. A refused file that `USABL_STORAGE_STATE` names blocks the same way: the message opens "NO PASS - usabl did not use the session file USABL_STORAGE_STATE names", and says not to unset the variable to clear the block. A continuation goes through with the same words. "Where the session comes from" lists what usabl refuses. A saved session that is expired or not JSON is an internal error instead, as above.
- Where a person sees an allow's notice. Every allow writes its lines to stderr. Claude Code
  does not show the stderr of a Stop hook that exits 0, and sends its plain stdout to the debug
  log. So in the Claude protocol, an allow also writes one JSON object to stdout,
  `{"systemMessage": "..."}`, with the same text stderr gets, and Claude Code shows that field to
  the person. It is shown for every allow except a passing stop and an idle stop that carry no
  notice. So it covers every "NO PASS" allow, the "not configured" and "outside a work tree"
  allows, a run that failed, bypass, every continuation, the pin notices, the "NOT saved" run record
  notice, the note about a bypass file usabl did not take, and the invalid input message, and a passing or idle stop that carries a notice gets
  the whole text. A clean pass with no notices stays quiet on Claude Code and Codex.
  Excluded files, unconfirmed floor entries, provider notes (including known limits)
  and advisory findings all count as notices. An idle stop means no
  UI file changed; it is not a failure to check, and a message on every such stop would be
  noise. Carried values in it are scrubbed and framed as on stderr. A passing or idle stop with no notice writes nothing to stdout. A block is sent
  as before, as one decision object, and its notices follow on stderr. Cursor's stop hook
  answer has no field for the person: usabl answers `{}` and writes the notice to stderr, which
  Cursor does not show in the chat. It is in Cursor's hook output log (the Hooks output
  channel), which a person has to open. Codex speaks Claude Code's protocol: an allow writes the
  same `systemMessage`, which Codex shows as a warning, and a block is the same decision object,
  whose reason Codex turns into a new prompt that continues the turn as if the user sent it.
  Codex marks a hook as failed when its stdout is anything but one JSON object, and a block with
  no reason as failed too, so in Codex mode stdout is always empty or exactly one object whose
  keys are among `decision`, `reason`, and `systemMessage`, and a block always carries a reason.
  Codex has no limit of its own on how often a Stop hook continues a turn, so the one
  continuation usabl lets through rests on `stop_hook_active` alone.
- Diverged guarded policy on a run with no verdict: block, whatever the exit code. `run()`
  ends a run where every screen was unseen with no verdict and exit 4, and the guard still
  reported the diverged files on it. The hook counts those and the ones its own guard found
  before the run, so a crash that carries none still blocks. The line opens with the run's
  own verdict word, for example "NO VERDICT: RUN FAILED (exit 4): NO PASS. Guarded policy
  files changed, so this change needs approval whatever the run found.", then the approval
  step and the guarded file lines, with the paths inside the untrusted frame. During an active
  continuation it allows once, marked NO PASS.
- usabl not installed: the generated hooks run `npm exec --no -- usabl stop-hook`, which never
  downloads a package. It runs a local or global install, or a copy already in npm's own cache,
  and with none of those it makes one registry request and fails. The generated Claude command is
  a POSIX shell line (`USABL_STOP_HOOK_TIMEOUT=600 npm_config_loglevel=silent npm exec --no --
  usabl stop-hook || { ...; exit 1; }`), and the hook beside it has `"timeout": 600` (see Stop
  time). On Windows it needs Git Bash, which is the shell Claude Code uses there by default.
  When usabl cannot run, the hook prints one line, "NO PASS - the
  usabl Stop hook did not run, so nothing was checked on this stop. ...", with how to install
  it, and exits 1. Claude Code treats exit 1 from a Stop hook as a hook error that does not
  block: the stop goes on and the user sees the line. Cursor treats it as a failed hook and lets
  the agent finish. The generated Codex command is
  `USABL_STOP_HOOK_TIMEOUT=600 npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo '{"systemMessage":"NOT verified - usabl failed. Run npm install, then usabl doctor."}'`, and the hook beside it has
  `"timeout": 600` and `"statusMessage": "usabl accessibility check"`. Codex takes a hook's name
  from its `statusMessage`, so `/hooks` lists the hook as `usabl accessibility check`, not as
  "Unnamed hook". In a session with a detected shell, Codex runs it as
  `<that shell> -c <command>` for bash, zsh, and sh, which is not a login shell. Only when the
  session has no detected shell does Codex run `$SHELL -lc <command>`, or `/bin/sh -lc` when
  `SHELL` is unset. So
  the command holds one level of single quotes and no backslash, which bash, zsh, and sh read the
  same way, and it does not depend on a login profile.
  When the command before the `||` exits with a code other than 0, the command prints that notice
  as one `systemMessage` object and exits 0: Codex shows no stderr of a failed hook, only "hook
  exited with code N", and it shows a `systemMessage` as a warning. The `||` sends each such
  failure to that one notice: npm not found in the hook's shell, usabl not installed in the
  project, an older usabl that does not know `--codex` (it exits 2), and a usabl that started and
  then failed. In each cause usabl did not do its check, so the notice says usabl failed. When npm
  is not found, usabl never started. The notice then says to run `npm install`, which fixes a
  usabl that is missing or too old when the project lists a usabl that knows
  `usabl stop-hook --codex`, which is 0.3.1 or later, and then `usabl doctor`. Doctor's row for a
  wired Codex hook covers the other causes: it says to check that the project lists usabl 0.3.1 or
  later and that `npm ls usabl` shows it installed, to check that npm is found in the shell Codex
  runs hooks in, and then to run `usabl check --self-check` in a terminal (section 11.9). That
  step also covers a project that does not list usabl at all, where `npx usabl doctor` downloads
  usabl and reports the hook as wired. One case stays open: a project that pins an older usabl.
  npm install keeps that usabl, `usabl doctor` from it has no row for the Codex hook, and the
  person has to raise the pin to 0.3.1 or later. The notice is short so the
  whole command fits the screen where Codex shows a hook for review. That screen shows at most
  three lines of the command, wrapped at word boundaries, and cuts the rest. At 80 columns each
  line holds 66 characters, and the command takes three lines, with the default limit of 600
  seconds and with the largest limit usabl accepts, 999999. The notice holds only letters, spaces,
  commas, periods, and hyphens, so every shell reads the command the same way and the echoed text
  is valid JSON. The stop goes on. None of the three reads as a pass, and none is a block a person
  must clear.
- Limits of the Codex hook that usabl cannot remove. A shell startup file that runs in the mode
  Codex uses can print before usabl's answer. With `-c`, zsh reads `~/.zshenv`, and bash reads no
  startup file unless `BASH_ENV` is set. A login profile runs only in the `-lc` case. Stdout is
  then not one JSON object, Codex shows `Hook failed` with "hook returned invalid stop hook JSON
  output", and the stop goes on with nothing checked. The shell must also find npm. With `-c` it
  has the PATH Codex was started with. When it does not find npm, the command prints its notice.
  A failed hook is not silent: Codex shows `Hook failed` in the transcript with "hook exited with
  code N", "hook timed out after Ns", or "hook returned invalid stop hook JSON output". A hook
  that Codex skips because it is not trusted shows nothing.
- `usabl stop-hook --cursor --codex`: the hook cannot tell which protocol to answer in. It writes
  one line on stderr that says so and that nothing was checked, reads no input, and exits 1, which
  is a failed hook that does not block in Claude Code, Cursor, or Codex. It never exits 2.
- Codex trust. Codex runs a project hook only after each developer reviews it and trusts it with
  `/hooks` in Codex, once for each clone of the repository. Until then it skips the hook, shows
  nothing when the stop fires, and nothing is checked. Codex prints a warning when it starts if a
  hook needs review. In `/hooks` a person can also switch one hook off. Codex loads a project's
  hooks only in a project the person trusts. Codex ties that trust to the hook's place among the
  Stop hooks in `.codex/hooks.json` and to the whole hook entry, which holds its command, its name
  (`statusMessage`), and its timeout, not to the rest of the file or to what the command runs. The
  stored trust is keyed by the file's path, so a clone in another folder, or the same repository
  moved to another folder, needs trust again. So the command `usabl install --codex` writes is
  fixed: a new usabl release does not change it, and trust lasts across upgrades. Trust is asked
  again when the command, the name, or the timeout changes, when the hook's place among the Stop
  hooks in the file changes, or when the repository moves to another folder.
  usabl never writes Codex's trust state, which is the person's own review of a command a
  repository brings, and it cannot read it, so `usabl doctor` cannot say whether the hook runs.
- Where Codex reads the hook. Codex reads `.codex` folders from the project root to the working
  directory. So a person runs `usabl install --codex` in the folder they start Codex in, usually
  the repository root; a hooks file in a subfolder is not read when Codex starts above it. The
  hooks page says: "In a linked Git worktree, a project layer can read hooks from the
  corresponding directory in the main checkout." Codex does not read a linked worktree's own
  `.codex` hook declarations. It reads them from the same folder in the main checkout, and its
  trust key holds that path. So the hook runs in a linked worktree only when the main checkout's
  working tree has `.codex/hooks.json` with the hook. usabl learns whether the folder is in a
  linked worktree from git: it runs `git rev-parse --git-dir --git-common-dir` and compares the
  two folders git prints, with links resolved. It reads no file outside the project, and no path
  git prints reaches any output. In a linked worktree, the message of a write, an update, or an
  already-wired file adds the line "Note: this folder is a linked Git worktree. Codex does not
  read a linked worktree's own hooks file. It reads the one in the main checkout. So Codex runs
  the hook in this worktree only after the main checkout has .codex/hooks.json with the hook.
  Commit the file and bring it into the main checkout." before any hooks-off warning, and
  `usabl doctor` reports a right file as unknown (section 11.9). When git cannot tell, as outside
  a repository, usabl adds no note. In Codex's default sandbox, `.codex` is read-only for
  commands the agent runs, so a person runs `usabl install --codex` in their own terminal.
- Turning Codex hooks off. `[features]` with `hooks = false` in `config.toml` turns Codex hooks
  off; `codex_hooks` is the older name for the same key. The installer does not take that line
  for a hook declaration. TOML reads a quoted key as the same key, so the line test reads each
  key segment as written: bare, single-quoted, or double-quoted. A line counts when its key is
  `hooks` or `codex_hooks`, alone or after `features`, and its value is false, or when
  `features` is given an inline table that holds such a key set to false. A double-quoted
  segment that holds a backslash counts too, since an escape in it can spell the name. When the
  project's `.codex/config.toml` sets `hooks` or `codex_hooks` to false, the installer still writes the hook, and its message ends with "Warning:
  .codex/config.toml sets hooks or codex_hooks to false. Under [features], that setting turns
  Codex hooks off, and Codex then does not run the usabl Stop hook. Remove the line, or set it to
  true.". The test reads lines, so it cannot tell which table the line is in. usabl does not read
  a person's own `~/.codex/config.toml`.
- The Codex installer. `usabl install --codex` follows the rules of `usabl install --claude`: no file, it writes one; a
  file that does not parse, or whose top level, `hooks`, or `hooks.Stop` has the wrong shape, a Stop
  hook it does not recognize, or more than one usabl Stop hook, it refuses with the manual step; a
  usabl hook whose timeout is missing, below 60 seconds, or different from the limit in its
  command, it rewrites so both match, and a timeout it cannot match it refuses. A new hook gets
  the name `usabl accessibility check`. A hook it rewrites gets the name too when it has no
  `statusMessage`, and keeps the one it has. A hook that is right except for the name is already
  wired: the installer never rewrites a hook only to add or change the name, since that would make
  every developer trust it again, and `usabl doctor` does not report on the name. It refuses to
  add the hook to a `Stop` list that has an entry with no hooks: Codex ties trust to a hook's
  place in that list, so a usabl hook added after such an entry would move, and be switched off,
  once the entry is removed. That refusal says to remove the entry and run the installer again,
  and it gives no manual step, since a hook added by hand after the entry would recreate the case
  it refuses. An empty `Stop` list gets the hook, and a file that already holds the
  usabl hook is handled as before, whatever comes before it. Every other key,
  a top-level `description` included, keeps its value, and the file is written back with two-space
  indentation. Only the exact command for a whole number of seconds is usabl's own. When
  `.codex/config.toml` declares hooks inline (a table header or a key at the start of a line that
  starts with `hooks`, other than the `[hooks.state...]` trust tables and a line whose whole key
  is `hooks`, bare or quoted, set to true or false, which is the switch above and not a
  declaration; a double-quoted first
  key segment that holds a backslash counts, since an escape in it can spell `hooks`, and a
  single-quoted one is a literal string with no escapes, so it counts only when its text is
  exactly `hooks`), it refuses,
  because Codex
  loads hooks from both files and usabl cannot read TOML, and prints the hook as a
  `[[hooks.Stop]]` table with a `[[hooks.Stop.hooks]]` sub-table to add by hand. Both by-hand
  forms, JSON and TOML, hold the name. Each message after a write or an update says how to trust
  the hook, that Codex loads project hooks only in a trusted project, that each developer does it
  once for each clone, and when Codex asks again; an update says it switched the hook off until
  each developer approves it again.
- Nothing to check (no UI files among the changes the stop checks, see What a stop checks):
  allow with explicit "nothing to check" message. Not `not_covered`.
- Valid run record on an unchanged tree with the same starting commit: fast allow with no browser
  and no scan. The session
  pins are read and compared first, with every refusal described under Session pinning, so a
  stored run record never allows a stop that the pin comparison would block. A run record binds the
  committed policy as it was when usabl saved the run record. A policy weakened and committed
  during the session, then checked under the weaker policy, saves a run record that matches, and
  only the pins see that drift. The fast path records or replaces pins exactly as a full run
  does. The first line says "Stored run record (exit 0, not re-scanned)".
  It names the bindings, explains how to see known limits and gives the fixed
  manual checks. It makes no claim about the number of new barriers.
  When this stop compared the pins and found no drift, "Guarded policy files match the
  session pins." comes before the sentence on known limits. When the pins were not used, the parentheses also carry the
  `session drift not checked` note and the pin notice follows on stderr, as on a full run.
  A run record is a local file with no signature. A user with a shell on the same machine can
  write one that verifies, so the line says where the result came from (threat model, Threats
  1 and 4).
  Detected drift prevents the fast allow: the stop blocks whether or not a run record matches,
  and during an active continuation it allows once, marked NO PASS, with the pins kept.
  The run record's `sourceTree` follows inside the untrusted frame, because it was read from a
  file in the work tree.
- A stored run record that does not verify: the hook runs the full check, as before. When the
  run record's tree still matches, so something other than an edit stopped it, a notice follows
  the decision line: "Note: The stored run record for this tree did not verify, so this stop ran a
  full check instead of using it. Why: ..." with one plain reason per failed binding, for
  example that a waiver the run record relied on ended at a given time. The reasons are usabl's
  own sentences, each bounded. A run record that did not verify because the files changed adds no
  notice, so a passing stop after an edit stays quiet. The notice appears only when the full
  check reached a verdict: an idle run checked nothing, and a run that failed proved nothing, so
  those stops read as they would with no stored run record.
- Saving the run record: only a local run that passed saves one, at `.usabl/receipt.json`. The Stop
  hook reads and writes it under the repository root; `usabl check` writes it in the folder it
  runs in. `usabl check --ci` saves none. A run record behind a symbolic link at `.usabl` or at the
  run record file, inside the repository or out, reads as no run record, so the stop runs the full check.
  The write refuses a link at the same two places, writes a temp file opened with no-follow and
  exclusive create, and renames it into place, as the session pin store does. A save that fails for any reason, a
  refused link or an error such as `EACCES`, changes no verdict: the hook says "NOT saved -
  usabl did not save the run record ..." after the decision line, and the next stop runs the full
  check. For an error, the first line of the error follows inside the untrusted frame under
  `reason:`.
- The config a run record binds is the config the run planned with. `usabl check` and the Stop hook
  keep the raw bytes of `usabl.config.json` they planned from and read the root file again just
  before the save. They save the run record only when the bytes are the same and the run record's local
  files hash is the hash of the planned bytes, with the other bound files read as they are now.
  The bytes are compared as read from disk, never as text decoded and encoded again, so a stable
  config with a byte that is not valid UTF-8 still gets a run record.
  Otherwise they save none and print "usabl: saved no run record for this run." with the reason:
  "usabl.config.json at the repository root changed while usabl was checking", or that the files
  the run record binds changed. The verdict of the run is not changed, and the next stop runs its own
  check. A check from a subfolder compares the bytes only: its run record binds that folder's files
  and is saved there, where no stop reads it.
- On a fresh pass the Stop hook allows the stop. It gives the same result and
  manual checks as the terminal. A record is created only after every affected
  screen was scanned. The hook shows its `sourceTree` inside the untrusted frame.
  When there are advisory findings, a notice counts them and names the command
  that lists them. The hook still reports known accessibility barriers.
- Advisory findings never block a stop. A block message lists them after the blocking list, in
  their own labeled group. The blocking message is fitted first, and the advisory findings get
  only the room that is left (section 16).
- `regression`: block.
- `approval_required`: block.
- The next step names the work that is there. A new check usabl could not decide is a
  person's call: the step says "Each check undecided below needs a person to review it, so tell
  the user. Do not change code to make an undecided check pass, and do not mark one as reviewed
  yourself, for example by adding a waiver or recording it in the evidence floor." (during an
  active continuation, "Tell the user that each check usabl could not decide needs a person to
  review it." and the same prohibitions). On a regression with such checks the barrier step
  reads "fix each accessibility barrier below" and the review sentence follows. On
  `not_covered` held only by such checks the verdict line already says the change was checked,
  so the step is the action alone: "Next: tell the user that each check undecided below needs a
  person to review it." and the prohibitions. It never points at Not evaluated, which is empty
  then. In the collapsed pull request view, a blocking group of such checks is headed
  "check undecided, needs a person to review:", so it reads apart from a failing group on the
  same rule. When coverage gaps also hold the run, the coverage step comes
  first and the review sentence follows. The same rule holds for the accessibility half of
  `approval_required`. A run with no undecided check keeps the steps as before.
- A regression outranks a gap, so a run with both is a regression. Its step names the gaps the
  way a `not_covered` step does: "Next: fix each accessibility barrier below, and resolve every
  reason under Not evaluated below: make each unreachable screen reachable, ... Then stop
  again." During an active continuation it reads "Next: fix each accessibility barrier usabl
  reported and resolve every reason usabl reported under Not evaluated, then run ..." The same
  holds when the accessibility half of `approval_required` is such a regression, and the
  guarded-file step follows. An undecided check adds the review sentence after it.
- A verdict that is not one of the contract's words, on any exit code, exit 4 included, or a
  null verdict on a run that was neither idle (`nothingToCheck`) nor a crash (exit 4): block. The line reads, for example,
  "UNRECOGNIZED VERDICT (exit 1): NO PASS. usabl does not recognize the verdict this run
  reported, so the run proved nothing about this change." or "NO VERDICT (exit 0): NO PASS.
  usabl did not reach a verdict for this change, so the run proved nothing about it.", followed by
  a next step to run the check again and the gate's summary inside the untrusted frame. The
  carried verdict is never printed. During an active continuation it allows once, marked NO
  PASS, like every other blocking state. The self-check prints the same words. The stop hook
  and the self-check both read a run as idle only when `nothingToCheck` is the boolean `true`; a
  null verdict with any other value, such as `1` or `"true"`, blocks.
- `not_covered`: default block. Recalibrate from real-repo measurement
  (section 25) if this drives persistent bypass behavior.
- Policy mismatch against git anchor: block.
- One-continuation escape: at most one forced continuation, then a loud disclosed
  allow marked "NO PASS."
- Hook error: fail open with disclosure, never a wedge.
- Sealing is by carrier, the same rule the pull request comment follows. Every value the
  Result carries is printed inside the untrusted frame or is type-checked first, whoever
  wrote it. Outside the frame the stop hook and the self-check print only usabl's own words,
  counts and exit codes checked to be whole numbers, and a finding's status and severity
  checked to be one of the contract's words ("unknown" otherwise). A barrier's rule, layer,
  and screen id, the guarded file paths, and the run record's `sourceTree` are inside the frame.
  An accessibility barrier's headline outside the frame reads
  `- accessibility barrier 1: [new serious] (×3)` under the heading `Accessibility barriers:`,
  and its pieces inside the frame carry the same number:
  `accessibility barrier 1: axe/color-contrast`, `screen (1): ...`, `element (1): ...`,
  `selector (1): ...`, `source (1): ...` or `candidates (1): ...`, `experience (1): ...`,
  `fix (1): ...`. One reads `Accessibility barrier: [new serious] (×3)` with
  `accessibility barrier: <layer>/<rule>` and `screen: <id>` inside, then the same pieces with no
  number. See "How a report names the element" below.
  A group of new findings usabl could not decide is not an accessibility barrier found:
  its headline reads `- check undecided 2, needs a person to review: [new serious]` (or
  `Check undecided, needs a person to review: [new serious]` alone), and its rule piece
  `check undecided 2: axe/color-contrast`. A group never mixes a failing finding with an
  undecided one, and failing groups are listed first. The heading names what the list holds:
  `Accessibility barriers:`, `Checks undecided, need a person to review:`, or
  `Findings that block this run:` when it holds both. When guarded files changed,
  the scaffold line gives their count, for example `Guarded files changed: 2, named under
  "guarded files" in the untrusted text below`, and the piece `guarded files: <paths>`
  follows the gate's summary and is never dropped when the message is shortened. A field
  that should be a list and is not is reported as unreadable rather than walked. A verdict
  that is not one of the contract's words is printed as an unrecognized verdict on every
  surface, including a name every object inherits, such as `toString`, which a plain table
  lookup used to find and print as the source of a function.
- When a message is over its budget, the checks a finding carries in `needsReview` are dropped
  first, from the last barrier, and the barrier stays. Next, each barrier takes a short form, from
  the last one back: what a user experiences and the fix are cut to 120 characters, and the other
  elements of a repeated rule are left out. The element, its selector, and its file stay. The
  closing note then reads "[shortened to fit the message budget, N line(s) omitted (K finding
  group(s) cut to shorter text); run usabl check --json for the full list]". K counts only groups
  whose text changed. When that is not enough, whole barriers are dropped, from the last one back.
  A barrier's headline goes with its pieces in the frame, so no headline is left whose rule is
  nowhere in the message. Coverage gap lines go only after every barrier is gone. The note
  says how many lines and how many barriers were left out, in the form "[shortened to fit
  the message budget, N line(s) omitted (K accessibility barrier(s) left out); run usabl check --json for
  the full list]", and the show-all hint counts only the barriers still shown. Left-out groups of
  checks usabl could not decide are counted as `undecided check(s)`, never as barriers, and when
  both kinds go the note reads `(K accessibility barrier(s) and M undecided check(s) left out)`.
- A findable single-run bypass (the "usabl bypass" command writes a one-shot .usabl/bypass-once file) so a wrong block means "bypass once and
  file it," not "delete the hook." The hook takes only a real file in a
  real folder that git does not track, submodules included. When `.usabl` or the file is a symbolic
  link, inside the repository or out, when git tracks the file, or when git cannot answer inside a
  repository, the hook leaves the file, runs the checks, and adds a note that opens "Note: usabl
  ignored .usabl/bypass-once on this stop" with the reason and the step. The note goes where every other
  notice goes and changes no verdict. `usabl bypass` exits 2 and writes nothing in the same cases.
  A bypass file usabl cannot read is no bypass, and the checks run. `.usabl` as a regular file is no
  bypass either. A file or a link at `.usabl` itself then blocks the stop for the saved session, unless
  `USABL_STORAGE_STATE` signs in ("Where the session comes from").

### 11.3 Overlay (dev-server)

On save, the overlay client requests a scan from the same engine as the stop hook
(single-flight per repo so hook and overlay do not storm browsers). It renders
`Result`. It never constructs a Verdict and never blocks the page. It is advisory: the
client runs inside the tested page's own JavaScript realm, so the page can interfere with
what the overlay shows; the gate computes the verdict and the CLI and CI enforce it. Oracle-preserving:
mounts only when `navigator.webdriver` is false and `?usabl=off` is not present.

The panel lists the findings on the current screen in up to three groups: "Findings that block
this run", "Recorded, not blocking", and "Advisory (non-gating)", in that order, with the floor
notices after the recorded group. The client carries `isBlockingBarrier` and `isAdvisoryFinding`
into the page as their own source, so it sorts findings by the same rules as every other surface.
Advisory findings are never counted as recorded, here or in the list of other screens (section
16).

Each finding in the panel has a short title: the element in words, then the problem, then the
severity, such as "Dashboard link: contrast 2.05 to 1". `src/output/finding-title.ts` makes it from
what the check recorded: the role and the name, or the tag and the text of the markup. A rule whose
own text is long has a few words of its own there. Any other rule shows the first sentence of what a
user experiences, and the full text is inside the finding. Findings with the same title get a number,
as "Button (2 of 3): no accessible name". The title is presentation only. It is in the overlay
projection and not in the Result, and nothing keys or compares it. When a check recorded no name, the
panel does not say that the name is missing, because the element can have one.

The title uses the input type when it has no role. It skips comments, styles and scripts. It reads
the original markup before scrubbing, separates words at tag boundaries and decodes character
references once. It also checks the text with the tags removed and no spaces added. If joining
the words reveals a secret, the title omits the whole label. The title is shortened after scrubbing.

The panel is a region with headings: its title at level 2, its parts at level 3, each group of
findings at level 4, each finding at level 5, and the parts of an open finding at level 6. Messages
name the element in words. The selector is text in the open finding.

The panel uses English, left to right, and the system font at the browser's default text size.
Its controls wrap in a narrow window. At 520 CSS pixels wide or high and below, the panel scrolls
as one piece. In larger windows, Page Down and End can scroll from the findings into the rest of
the panel. When the results contain text but no controls, Tab reaches a group named Results.
Escape closes the panel and returns focus to the badge. The key does not bubble up to the app.

If the Results group has focus when the first finding appears, focus moves to the results heading.
If the results become empty, focus moves to the panel heading. Following a screen link moves focus
to the new results heading, even if a save arrives while the page loads. The panel checks the
destination path and ignores a trailing slash. A cancelled link leaves focus alone. A change of
screen during a scan is announced once when the result arrives. The next result clears that message.

When the app changes screens, focus in the app stays there. Focus in the panel stays on the
same control when it is still present. A save preserves the scroll position in the findings on the same screen. If the rows
already shown are unchanged, the panel keeps any extra pages the reader opened.

The panel announces the verdict, the first line of the explanation and the counts of recorded
and advisory findings here, when present. While approval is pending, the message includes the
separate accessibility verdict, even if the list of guarded files is too long to read aloud.
A run without a verdict includes the reason. After 300 characters the message points to the panel
for the rest. A save repeats no unchanged message. Only Check again announces "Scanning" and
repeats the result even if it stayed the same. "No result yet" is silent. Unhighlight announces
that the highlight is gone. The count beside Show more is plain text. Only pressing Show more
announces how many findings are now shown.

The Vite plugin adds the overlay loader to the page only in `vite serve`. In `vite build`, and
before Vite has resolved its config, `transformIndexHtml` returns the HTML unchanged, so a
production bundle never carries a loader for `/__usabl/client.js`, a module only the dev server
answers.

The overlay and the CLI start the scan browser through the same shared browser in
`src/deps/real.ts`, so both ask for Chromium's sandbox, fall back the same way, and honor
`browserSandbox` (section 22). When a scan ran without the sandbox, the dev server output says so
once per dev session, and the Result carries the note on each screen.

In `vite serve` only, the plugin adds `data-source-file` and `data-source-line` to each component
and HTML element opening tag in the application's `.tsx` and `.jsx` files, so a finding can name
the line that rendered the element. The plugin runs before the host's JSX transform
(`enforce: 'pre'`), so it reads raw TSX. It parses each file with `@babel/parser` and puts the
attributes after the tag's last attribute, or right after the tag name and any type arguments
when the tag has none, so an element such as `<PageWizard<Data>>` stays valid and a
`data-source-file` carried in a spread such as `{...rest}` cannot replace the element's own
location. Legacy decorators are read, and a `.js` or `.jsx` file that does not parse is tried
again with Flow types. Strings, comments, types, and generic arrow functions are not
tags in the syntax tree and are never touched. The attributes are never part of a finding's key
(section 9). A namespaced tag such as `<svg:rect>` is left as
written. A file the parser cannot read is served unchanged, with one warning in the dev server log
that names the file. Its elements carry no source line, and the application still runs.

The webpack plugin (`usabl/webpack`, `UsablWebpackPlugin`) serves the same overlay to an app
that `webpack serve` (webpack-dev-server 5) runs. Both plugins sit on one shared host
(`src/surfaces/overlay-host.ts`), so the client, the result projection, the cached run, the
Host and Origin checks, and the source transform are the same code. The webpack plugin acts only
when webpack's mode is `development`. In `production`, in `none`, and with no mode at all (which
webpack treats as production), it adds nothing: no loader, no entry, no dev server hook, so the
built bundle carries no source attributes and no overlay loader. In development it adds a
pre-loader for `.tsx` and `.jsx` files outside `node_modules` that applies the same transform,
before ts-loader or babel-loader rewrite the JSX. It adds an entry to every bundle that loads
the client as a module script, with the same `navigator.webdriver` and `?usabl=off` rules. It
wraps `devServer.setupMiddlewares` so the overlay paths answer before the app's own middleware.
`webpack serve` reads the dev server options from the compiler after plugins are applied, which
is why one plugin entry is enough. A dev server started from code must be given
`compiler.options.devServer` for the same reason. webpack-dev-server has no channel a plugin can
send its own event on, so the plugin serves `/__usabl/events`, a server-sent event stream that
carries the refresh event name and nothing else, under the same Host and Origin checks. A change
webpack reports (`invalid`) drops the cached result. webpack watches only the module graph, so
the plugin also adds `usabl.config.json`, `usabl.routes.json`, `.usabl-evidence.json`, and
`.usabl-waivers.json` to each compilation's file dependencies. webpack is an optional peer
dependency: usabl imports nothing from it, and `require('usabl/webpack')` from a CommonJS
config needs Node.js 22.12 or later. rspack, Next.js, and other bundlers are not supported.

A read of `/__usabl/result` can start an engine run: `?fresh=1` ("Check again") always does, and a
plain read does when no result is cached. So on both hosts a read must also carry the header
`x-usabl-overlay: 1`, which the overlay client sends, or it gets 403 and starts nothing. A
same-origin GET sends no Origin header, so the Origin check alone let a GET from another site
through when it had none: an image tag, a link, a form, or a no-cors fetch. None of those can add a
header. A page on another site can add one only through a CORS request, and a CORS request always
carries an Origin header, which the Origin check refuses. `Sec-Fetch-Site` was not chosen, because
browsers send it only to secure or local origins, and a dev server on a plain http host name would
lose the overlay. A read without the header is refused even with a matching Origin, so `curl` or a
script must send the header to read the result. The client script and the webpack event stream start nothing and are served
under the Host and Origin checks alone, as before.

`usabl install --overlay` first works out which bundler the app uses. It counts a Vite config
(`vite.config.*`) or a `package.json` script that runs the `vite` command as Vite, and a webpack
config (`webpack.config.*` or `webpack.*.*` at the root, or a config a script names with
`--config`) or a script that runs `webpack` or `webpack-dev-server` as webpack. `vitest` and
`vite-node` are not Vite. When it finds both or neither it refuses with exit 2 and names
everything it saw, or everything it looked for. It never writes a `vite.config.ts` into an app
that does not run Vite. A Vite app with no config gets the draft, which Vite then loads. A webpack
app always has a config, and install never edits one: it names the dev config (the one a
`webpack serve` script names, else a `webpack.dev.*` file, else `webpack.config.*`) and prints
the two lines to add, in `require` or `import` form to match the file.

**How a report names the element.** The terminal report, the pull request comment, the Stop hook,
and the self-check take these words from one place, `src/output/finding-element.ts`, so they agree.

- `element:` is the role and the accessible name, such as `button "Save"`. When the check read the
  element and found no name, or a rule that fails only for a missing name failed, it reads
  `button, no accessible name`. axe records no role and no name on a finding, so an axe finding gives
  the tag from the markup, such as `<button>`, and the text inside it, as `<button> with the text
  "Save"`. The report skips quoted attributes and reads `Save &amp; close` as `Save & close`.
  When there is no name or text to show, as when axe supplies only an opening tag, the line says
  the name was not recorded by this check. It says a name is missing only when a check showed that.
- `selector:` is the element's selector. For a long selector the report keeps the end, so a reader
  can tell sibling elements apart. A note at the start says how many characters were left out.
- `source:` is the file, with the line when usabl read one from the rendered page. A file usabl worked
  out from the changed files says `(inferred from the changed files)`. When usabl has only candidate
  files, `candidates:` lists them and no file is named as the source. When it has neither, the line
  reads `source: not known. usabl could not tell which file this element comes from.`

These lines come before what a user experiences and the fix. Where one entry stands for several
findings of one rule, in the comment's collapsed list, the Stop hook, and the self-check, it names up
to five elements, as `element (2 of 7): ...`. The name, the role, the selector, and the file are page
text, so each report scrubs, cuts, and frames them like any other value the Result carries.

The terminal report also lists the screens the run scanned: `screens checked: 2 (orders, people)`,
and `screens not fully checked: 1 (team)` for a screen with a gap. Each line names at most 20 and
counts the rest.

### 11.4 CI/PR comment (trusted-ref policy read)

Reads policy from the protected branch (or the trusted ref), never the working tree.
Refuses to run without a base ref. The comment leads with the headline
(`## usabl report: <VERDICT>`), then the manual checks for a pass or the policy split for approval, then the
run record (`_No run record for this result._` when none), then `### Result summary`
(whose `deterministic:` entry splits new into failing and unconfirmed when any is new),
then `### Accessibility debt` when the floor holds debt or the change fixed some, for example
"This PR fixes 2 accessibility barriers. 14 remain; the oldest has been open 41 days. 1 is
intermittent.", followed, when automatic tracking is off, by why and how to turn it on,
then the finding sections `### New accessibility barriers` (new failing findings),
`### New checks that need a person to review` (new findings usabl could not decide, and a line that
points to the undecided checks a failing finding carries),
`### Known (recorded debt)`, and `### Advisory (non-gating)`, or `### Findings (collapsed by rule)` for the deterministic lane
when the noise budget collapses it, then `### Coverage gaps`, then
`### Disclosed, does not block` when any screen carries a provider note, and
`### Keyboard stops (current run)`. The transcript names Chromium as the source of names, roles and states. It labels live region changes separately. The notes section is disclosure only and never changes
the verdict. The advisory section lists preview and model-judgment findings, a preview voice
finding among them, and when it holds one, the shared advisory note follows its heading in
italics (section 16). The terminal summary, the self-check, and the Stop hook print the same notes
after the gaps under `disclosed, does not block`. The known section lists carried and waived deterministic
findings, each with its status, the same recorded debt the terminal and the overlay list. A
collapsed group holds findings of one status and one confidence, failing groups first, and names its screen id and rule once, in its
headline. Its hint calls the findings gating only when every one of them gates. All page-derived text passes through `neutralize()`. The sticky comment
step updates only a comment that GitHub Actions wrote (`github-actions[bot]`) and that starts with
`<!-- usabl-report -->`, which the renderer always writes as the first line. The token can edit
any comment, so a comment by another app that quotes the marker is left alone, and the step writes
a new comment instead. Every workflow in the repository posts under the same login, so the step
cannot tell its own comment from another workflow's that starts with the marker; one that quotes
the marker further down is left alone. On
`approval_required` the comment stays loud after the policy check is green. When the requirements
did not load (section 9, Verdict computation, step 1), the headline adds `, the requirements at the
base do not load`, and a line under it says what that means for this run: on an idle run, that
nothing was checked and every pull request that changes a UI file is blocked until the base is
repaired; on a run that changed a UI file, that no screen was checked and this pull request is
blocked with the others. The policy line ("Policy changed ... needs a CODEOWNERS user approval")
is printed only when the summary also counts changed guarded paths. On an idle run with no
changed guarded path, the conformance line reads `blocked: not by this change` and says the
requirements at the base block every pull request that changes a UI file. The comment reads these
reasons from the gate's approval line in the summary and decides nothing from them.

**Size bound.** GitHub refuses a comment body over 65,536, and the required check then fails
with no comment. The comment body, counted with the newline the CLI writes after it, is at most
60,000 UTF-8 bytes (`COMMENT_BODY_LIMIT` in `src/surfaces/pr-comment.ts`). Whether GitHub counts
characters, UTF-16 code units, or bytes has not been checked live. A text is never fewer bytes
than code units, or fewer code units than characters, so the body is under 65,536 in each.
Every carried value is cut to a fixed length, marked `[shortened, N characters omitted]`.
Coverage gaps are named up to 20 per state, and one line counts the rest of each state, as the
transcript names up to 20 stops per screen. Optional review details go first, starting at the end.
The notice for new checks reports how many checks remain visible or points to the total in JSON.
When the body is still over the bound, whole items
are cut, lowest priority first: announcements, disclosed notes, excluded files (one group of
files that share a reason at a time), advisory findings, recorded debt and other findings that
do not gate, notices for floored accessibility barriers not seen, gaps after the first of each
state, the framed detail under a gating finding, and last a gating finding's first line. A
comment with advisory findings follows that order only while the rest of it fits without its
advisory section: the cut then stops before recorded debt, and the advisory findings take the
room that is left. When the rest does not fit even without them, the advisory findings are cut
first (section 16). The marker, the verdict
line, the approval line, the judge line, the run record, the conformance counts, the debt lines,
and the first coverage gap of each state are never cut, so every gap state the run had stays
named. Each section that lost items says how
many, and one note under the verdict says how many in all and that the full Result is
`usabl-result.json` in the `usabl-result` artifact. A gating finding's first line is cut only
when those first lines alone pass the bound, which needs an operator to raise the noise budget
until hundreds of gating findings are listed one by one; the comment then keeps as many as fit,
in the gate's order. The bound changes what the comment shows, never the verdict.

**Two shapes.** `usabl install --ci` and `usabl install --docs-ci` *generate* a six-job
workflow in the consuming repo. `usabl-engine` checks out the public `usabl-dev/usabl` at the
engine pin (see "The engine pin and the install report" below), with no token, builds it, and hands it on as an archive with an `engine_digest` output.
`build-app`, fenced to `pull_request`, is the only job that runs head code and holds no secret;
it packs the build output (repository variables `USABL_APP_BUILD_COMMAND`, default
`npm run build`, and `USABL_APP_BUILD_DIR`, default `dist`) with a `build_digest` output.
`usabl-scan`, the trusted judge, runs on both events: it unpacks the build with
`usabl extract-build`, serves it with `usabl serve-build` on the loopback origin of the trusted
`appBaseUrl`, runs `check --ci --trusted-ref <base SHA> --isolated-browser`, and publishes
`verdict` and `result_digest` outputs. Its Enforce accessibility step fails for every verdict
other than `pass`, never with exit 2, and prints one line that says what holds the merge. It reads
only the verdict step's own outputs: `verdict` and `enforce_exit`, the exit code of
`usabl enforce accessibility`, which is empty when the judge produced no valid Result. Exit 1 (a
regression) says to see the usabl comment for the accessibility barriers. Exit 3 (`not_covered`)
says usabl could not check or decide all of the change. Any other code says the run reached no
accessibility verdict. An empty code says there is no valid Result and so no usabl comment, and a
missing verdict says the judge did not publish one. Only the regression line names accessibility
barriers. `enforce_exit` is a step output, not a job output, so no other job reads it and it
decides nothing. `gate-comment` posts the comment from the digest-checked
Result, or writes it to the run summary on a pull request from a fork. `usabl-policy` runs
`usabl enforce policy --trusted-ref <base SHA>` with the head read only as git objects.
`usabl-required` (`if: always()`, needs all five) sets the required status. Serving, scanning,
policy, and the comment all read the one base commit the event names, never a branch ref.
Each gate triggers on pull requests into one branch, written quoted in its `pull_request`
trigger. The installer takes it the way it takes the history workflow's branch (below): from
`refs/remotes/origin/HEAD`, a plain name only, main and a printed step when git names none, and
the branch already in usabl's own file kept on a re-run. That trigger line is the only line of a
gate that changes with the branch, and the file then names the branch: doctor and the installer
recognise usabl's own draft for whichever plain branch the trigger names, and any other trigger
form is drifted. The branch filter applies to the `pull_request` event only. GitHub takes no
branch filter on `pull_request_review`, so a review on a pull request into any branch starts the
gate. The judge then looks for the `pull_request` run that built this exact pull request, head,
and base (below). A pull request into another branch normally has none, so the judge fails closed
and `usabl-required` reports red on it; that red check blocks nothing on a branch that does not
require it. When the gate, the docs gate, and the history workflow on disk name different
branches, the installer prints one step naming each file and its branch, and changes none of
them. A gate, docs gate, or history workflow that is byte for byte the unedited draft an earlier
0.3.0 build wrote (a gate triggering on an unquoted `[main]`, and older comment text) is rewritten
to this draft with the engine pin it held, if it held one. The rewrite line says when the trigger
moved, from which branch to which, and the line to change to put it back (`origin/HEAD` can be
stale after a rename), and says to commit the file. Doctor reads such a file as drifted and says
to run the installer; it says the pin is kept only when the file has one. On every install run, the
report names the build commit only for the files that hold it, and says which pin each rewritten
file kept when that pin is not the build commit. When every file holds the build commit, the note
names no file. When install refused a file, or a file kept another pin, the note names each file
that holds the build commit, and it says the gate blocks if that commit cannot be fetched only
when one of those files is a gate; for the history workflow alone it says the history scan does
not run. A file that holds another pin, rewritten or left alone, can get one more line, for what
its own file does with an older engine. For the gate or the docs gate, and only when
`debtPolicy.enforce` in `usabl.config.json` is true, the line says that gate applies the policy
only with an engine at the build commit or later, because an older engine drops `debtPolicy`
without an error. After `usabl debt policy off` the key stays with `enforce` false, and there is
no such line. For the history workflow, with the policy on or off, the line says the
`overdue-debt` job runs `usabl debt overdue`, which an older engine does not have, so with an older
pin it fails after each scan of the default branch. Each line says to move the pin if it is older.
A gate
or docs gate that is byte for byte the draft a build from before the Enforce accessibility step named what holds the
merge wrote, for any branch and either submodule form, decides the same verdict. Doctor reads it
as this draft: wired when pinned, and drifted only for the placeholder or a missing submodule
setting. The installer rewrites it to this draft, keeps its pin and branch, and says the earlier
step named accessibility barriers on every result that is not a pass. Every job in every
workflow the installer writes has a time limit (`timeout-minutes`, written on the line after
`runs-on`). Each job reads its limit from a repository variable when the variable starts with a
digit from 1 to 9 and is a whole number from 1 to 360, and uses usabl's number otherwise, as
`${{ fromJSON((startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '1') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '2') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '3') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '4') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '5') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '6') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '7') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '8') || startsWith(vars.USABL_SCAN_TIMEOUT_MINUTES, '9')) && vars.USABL_SCAN_TIMEOUT_MINUTES > 0 && vars.USABL_SCAN_TIMEOUT_MINUTES <= 360 && !contains(vars.USABL_SCAN_TIMEOUT_MINUTES, '.') && !contains(vars.USABL_SCAN_TIMEOUT_MINUTES, 'e') && vars.USABL_SCAN_TIMEOUT_MINUTES || '60') }}`:
`USABL_ENGINE_TIMEOUT_MINUTES` (15) for `usabl-engine` in all three workflows,
`USABL_BUILD_TIMEOUT_MINUTES` (30) for `build-app`,
`USABL_SCAN_TIMEOUT_MINUTES` (60) for `usabl-scan`, `USABL_POLICY_TIMEOUT_MINUTES` (10) for
`usabl-policy`, `USABL_COMMENT_TIMEOUT_MINUTES` (5) for `gate-comment`,
`USABL_REQUIRED_TIMEOUT_MINUTES` (5) for `usabl-required`, `USABL_HISTORY_SCAN_TIMEOUT_MINUTES`
(90) for `history-scan`, which installs, starts, and scans the app in one job where the gate
splits that work across two, `USABL_HISTORY_APPEND_TIMEOUT_MINUTES` (10) for
`history-append`, and `USABL_OVERDUE_DEBT_TIMEOUT_MINUTES` (10) for `overdue-debt`. The value is only a job setting and never reaches a shell. GitHub cancels a job
that hits its limit, and `usabl-required` runs on `always()` and takes nothing but the exact
shape, so a job that ran out of time blocks. A history scan that runs out of time leaves
`history-append` skipped, so no record is written. A team changes a limit by setting the
variable, so the file stays usabl's own draft and later upgrades still apply. GitHub does not
document what a job does with a limit that is not a positive whole number, and a skipped
`usabl-required` would count as a passed check. So the expression passes the variable on only
when it starts with a digit from 1 to 9 and is a whole number from 1 to 360. For an empty value,
text, zero, a negative number, a sign, a leading zero, hex, octal, white space before the number,
a fraction, an exponent, or a number above 360, the job uses the default. That holds by the rules
GitHub documents and by the source of GitHub's open-source runner; it has not run on a real
GitHub runner. White space after the number does not change the result: `10 ` gives 10.
GitHub's documentation does not say whether a pull request from a fork sees repository
variables; when a variable is not visible, the default applies. A team that edits a limit in
the file instead gets a file the installer refuses and doctor reads as drifted. A workflow that is byte for byte usabl's draft from before the limits, for any branch and either
submodule form, is read by doctor as this draft and rewritten by the installer with its pin and
branch kept; so is each earlier draft above, which also had no limits. The step that places
the engine at `../usabl` skips the unpack when that path is the checkout itself (a repository
named usabl). It prints one line that also says an app installing usabl from `file:../usabl`
cannot build there, and that renaming the repository fixes it.

**Submodules in CI.** When the repository has a `.gitmodules` file at its root when
`usabl install --ci` or `usabl install --docs-ci` runs, every checkout step usabl reads or builds
from sets `submodules: recursive`, with no token: "Checkout pull request head" in `build-app` and
"Checkout pull request head as data" in `usabl-scan`, in each gate, and "Checkout the default
branch" in `history-scan`. A comment above each setting says why. No other checkout gets it: the
engine checkout is usabl itself, `gate-comment` reads one config file, `usabl-policy` reads
guarded files as git objects, and `history-append` only writes the history branch. Without
`.gitmodules` each workflow is the same bytes it was before.

The judge's step and the history scan's step already set `fetch-depth: 0`, and actions/checkout
passes the step's fetch depth to `git submodule update` as `--depth` when it is above 0, so at 0
each submodule is cloned with full history and normally holds both the commit the base records and
the one the head records. That is the smallest setting that works for the judge: a shallow
submodule clone lacks the base commit, so a bump there keeps the folder a gap, and actions/checkout
has no input that sets the submodule depth apart from the outer one. So in that checkout a pull
request that bumps or adds a submodule plans the screens of the files that changed, a nested
submodule included, and passes when they pass. `build-app` builds what the judge serves and scans,
so its tree must hold the same submodule files the judge reads at the head. Without them, the judge
could plan a screen from a submodule file the build never had, and a build that tolerates a missing
file (a documentation include, or a glob import of a folder of components) would pass that screen
without the changed file. `build-app` needs only the head commit, so it keeps the default depth of
1. A submodule whose `.gitmodules` entry sets `shallow = true` is still cloned shallow, so it stays
a gap when a glob can reach its folder. A removed submodule a glob can reach stays a gap too,
because the head no longer names it, so no checkout fetches it. A repository that adds its first
submodule after install has no setting until `usabl install --ci` runs again, and `usabl doctor`
reports usabl's draft without the setting as drifted in a repository with a `.gitmodules` file,
with that step. Until then such a pull request reads NOT COVERED (exit 3) when a glob, a named
file, a workspace package, or a docs manifest can reach its folder (see the folder path rule in
"How it works"), and nothing to check otherwise.

The setting has limits. The install report states them in a four-sentence note when it writes a
file that has it: which jobs' checkouts set `submodules: recursive` with no token, that a private
submodule fails them and keeps the gate red, that usabl never adds a token because `build-app`
runs pull request code, and to read "Submodules" in the CI gate guide before adding one by hand.
A refused file's jobs are left out of the list, and the docs gate has no history scan. A
submodule in a private repository fails each checkout that cannot read it. usabl adds no token
input anywhere, because a token the person did not choose would widen what the job can read. So
with the generated workflow a private submodule the build checks out fails `build-app`, the judge
is skipped, and `usabl-required` fails: the gate stays red, never green. The guide documents
adding `token: ${{ secrets.<its name> }}` by hand to `build-app`, the judge's checkout and the
history scan's checkout, which is what makes a private submodule pass, and the risks. `build-app`
runs pull request code, which can read that token, so it is given to anyone who can push a branch
here. It must be a fine-grained, read-only token scoped to this repository and the submodule
repositories, because it fetches this repository too. Anyone who can push a branch can then read
every repository the token reads, from build code or by naming one in `.gitmodules`: with one
commit id from it, usabl lists that commit's file names for the added submodule in the Result and
the pull request comment. In a public repository with private submodules, an honest pull request
already shows the names of the private files it changes there. By default, GitHub gives Actions
secrets only to workflows run from branches of this repository, so forks still fail the checkout,
unless the repository's setting to send secrets to fork pull requests is on; keep it off, because
then fork code in `build-app` gets the token too. Dependabot pull requests fail too unless the
token is also a Dependabot secret. The judge's job comment
says the job references no secret unless a token is added to its checkout for a private
submodule. The token line is a hand edit, so `usabl doctor` reports the workflow as different
from the draft and a later install refuses the file; on each upgrade the operator merges the new
draft by hand. The pull request's `.gitmodules` names the URLs the runner
fetches, so any pull request, from a fork too, can make the build and the judge fetch from an
address it chooses. That costs time and makes network requests the pull request controls. The
build already runs pull request code, which can fetch anything, so this gives it no new reach.
actions/checkout sends its token only to the GitHub server, git runs no hook from fetched content,
git refuses an `update = !command` from `.gitmodules`, so that checkout fails, and an
`update = none` leaves the submodule unset, a gap. Each of these fails closed. Cost: every run
clones every submodule, changed or not, in `build-app` at depth 1 and in the judge at full
history. With real git over the file protocol at a load average of 9 to 12, the submodule step for
20 submodules of 20 files and 51 commits each took 3.2 to 3.9 seconds at full history and 2.9
seconds at depth 1, and for one submodule of 1,000 files and 1,001 commits it took 1.5 seconds
(652 KiB) at full history and 0.6 seconds (268 KiB) at depth 1. A runner adds the network time,
which grows with each submodule's history.

A later `install --ci` or `install --docs-ci` keeps the rule. A file that is usabl's unedited draft
in the other form, pinned or not, is rewritten to the form that fits the repository now, keeps
the branch it names and the engine pin it holds, and the report says so. A file with any other
edit is still refused. `usabl doctor` reads either form as usabl's own draft, except that the
form without the setting is drifted in a repository with a `.gitmodules` file.

**The engine pin and the install report.** `npm run build` ends with
`scripts/write-build-info.mjs`, which writes `dist/build-info.json`: the package version, the
commit (`git rev-parse HEAD`, or null outside git), and whether the tree was clean (no
uncommitted change and no untracked file). The package carries the file. `install --ci` and
`install --docs-ci` read it next to the running code (`src/install/build-info.ts`) and write the
commit as the engine ref only when it is a full 40-character lowercase SHA and the tree was
clean. Otherwise the ref is the `PIN_TO_A_TRUSTED_USABL_COMMIT` sentinel, the report says why,
and it names the line to edit in each file. Nothing reads the network. A sentinel, or a commit
that cannot be fetched from `usabl-dev/usabl`, makes the engine checkout fail, so the gate blocks. Each
workflow file is written when absent, left alone when identical, filled in when it is the
unedited sentinel draft and the build has a commit, left alone with its commit named when it is
the draft pinned to another commit, rewritten with its pin kept when it is the unedited draft in
the other submodule form (see "Submodules in CI"), and refused when anything else differs. `usabl doctor`
still reads a workflow that holds the sentinel as not wired: the gate on its `ci` line, the docs
gate on its own `docs-ci` line, and the history workflow on its own `history-ci` line, each
recognised for whichever branch its trigger names and labelled with that branch (no docs gate
and no history workflow read as missing, since both are optional). The report lists the outcome for
each file, then the facts once, then the steps still needed: pin the engine (only with the
sentinel), run `usabl init` or fix `appBaseUrl` (only when `usabl.config.json` has no loopback
http `appBaseUrl` with a port), add a `dev` script (`install --ci` only, when `package.json` has
none), merge `usabl.config.json` (and `usabl.routes.json` when the working tree has one) to the
default branch first in their own pull request (for `install --docs-ci` the files are
`usabl.config.json` and `usabl.docs.json`, and `usabl.routes.json` when the working tree has one;
left out when git shows that `refs/remotes/origin/<default branch>` already holds the same
bytes; the judge reads them at the base commit, so a pull request that adds them with the
workflows cannot pass), check the branch name (when git names no default branch) or make the
files name the same branch (when they differ), and, when a file
was written, commit, add the branch rule, and open a pull request. Before
init, the report reads the port from a `--port` in the `dev` script, `server.port` in the Vite
config, or `devServer.port` in the webpack dev config (a literal, a module-level binding to one,
or `process.env.NAME || <literal>`), and otherwise lists every place it looked. No workflow takes
a port from the installer.

No trusted job extracts an artifact with `actions/download-artifact`, whose zip extraction
follows a `..` in the middle of an entry name. Each writes usabl's own fetcher
(`FETCH_ARTIFACT_SCRIPT` in `src/install/artifact-fetch.ts`, Node builtins only) and runs it with
the job's token (`actions: read`): it lists the run's artifacts through the REST API, downloads
the newest under the name with a size bound (engine 512 MiB, build 2 GiB, Result and history
record 64 MiB), accepts only the exact expected file as a regular file, refuses any other entry,
path, link, duplicate, encryption, or zip64 before it writes, and writes into a new directory
outside the workspace. The file is then checked against the producing job's digest output. The
engine job also publishes `engine_tree_digest`, and every trusted step that runs the engine
checks the unpacked tree against it first. Every `setup-node` sets
`package-manager-cache: false`. On `pull_request_review` the judge takes the build from a
`pull_request` run named, through `run-name`, after this event's pull request number, head
repository, head SHA, and base SHA, in this repository and workflow file, whose latest
`build-app` job succeeded; it pages through every completed run, and finds none after the base
moved, so that review fails closed until the pull request runs again.

What the required check is worth. Any pull request, from a branch or a fork, runs the workflow as
the pull request changed it, so one that edits `.github/workflows/` can make `usabl-required` pass
whatever the judge found. The verdict on a pull request that edits the workflow is not evidence. The
protection is a branch rule or ruleset that requires review from code owners, with
`.github/workflows/` and the guarded paths owned in `CODEOWNERS`, so such a pull request cannot
merge without an owner's approval. `usabl install --ci` and `usabl install --branch-rule` say so;
`usabl install --branch-rule` verifies the required check, code-owner review, at least one required
approving review (a count of 0 requires no review at all), and dismissal of stale approvals on push,
each by classic protection or by an active ruleset, on the branch the gate workflow on disk names in
its trigger. The trigger is read two ways, and both must agree. The lines are read for the one form
usabl writes: after the first line that is exactly `on:` and before the next line that starts with
text other than a comment, the line `  pull_request:` with `    branches: ["<name>"]` straight below
it. The whole file is also read as YAML with the failsafe schema, which reads every value as text
and builds no custom type, and its `on.pull_request.branches` must be exactly that one name. A file
that holds U+0085, U+2028 or U+2029 anywhere, even in a comment, is a trigger it cannot read: a YAML
1.1 reader counts each as a line break, js-yaml and the line reader do not, so a comment could hide
a second trigger from both. So is a file with a top-level key named `true`, `yes`, `y`, or `on` in
any case, quoted or not, other than `on` itself, such as `True:`, `ON:`, `"true":` or `tRuE:`. A
YAML 1.1 reader reads some of these as the same key as `on`; usabl refuses them all, so it refuses
more than that reader would mix up, never less. So is a
file YAML cannot read (such as one with a duplicate key, a second `on:`), any other shape, or a
different name. So text shaped like a trigger in a `run-name: |` block, in a quoted value that runs
over several lines, in a comment behind one of those characters, or under one of those keys does not
name the branch. `usabl install --ci` and the doctor lines for each workflow read the lines only. A
lone CR counts as a line break for the line the steps name, as an editor shows it. A branch name
over 255 characters is a trigger it cannot read, so no long name is printed. With no gate workflow,
it reads the branch the docs gate workflow names, since the docs gate requires the same check, and
its advice names `install --docs-ci`. With neither, a trigger it cannot read, or a file it cannot
read (a folder, or no permission), it checks `main` and says it assumed it in each line that names
it. An assumed `main` is confirmed only when there is no gate file and GitHub reports `main` as the
default branch. When GitHub reports another default branch, or cannot say which one it is, the
result is "cannot verify": it names both branches when it can, and the next step. A default branch
name from GitHub that is not a plain name is neither trusted nor printed. A ruleset on
`~DEFAULT_BRANCH` counts only when the repository's default branch is that branch. A branch a gate
names is confirmed only when GitHub reports it as the default branch. When GitHub reports another
default branch, pull requests into it are not gated; when usabl cannot read the default branch (the
read failed, or its answer named no plain branch), it cannot confirm they are. In both cases the
result is "cannot verify" (exit 2) whatever the protection on the gate's branch reads. Its first
line says that, and whether the branch rule on the gate's branch is set; the next lines say what
that protection reads, the line of the gate file on disk to change, and how to gate both branches
instead. When the docs gate runs on the default branch and the app gate does not, it says the app's
pull requests into it are not gated. Otherwise each part that is off is "not applied", and each it
cannot read is "cannot verify". `usabl doctor` reports the same facts and the same next step. It
reads the gate path the way `install --branch-rule` does, with a reader every caller must pass, so a
folder or a file it cannot read there is never a missing gate. Both read the gate only inside the
folder they run in: a gate behind a link that leads out is a file usabl cannot read, and the step
names the link. Its branch protection line is wired
only when `install --branch-rule` passes. When the default branch is not the gate's branch, or
cannot be read, it is drifted (protected, other default branch), unknown (protected, default branch
not read), missing (not protected), or unknown (protection not read). It also reports
`workflow-owners`: wired only when the last `CODEOWNERS` rule that matches each `.yml` or `.yaml`
file in `.github/workflows/`, and the last rule for any such file a pull request could add, names
valid owners (`@user`, `@org/team`, or an email). A later rule with no owner takes ownership away,
and a pattern usabl cannot evaluate reads as unknown. Only an organization-required workflow takes
the workflow out of the pull request's hands. See `docs/threat-model.md` (Threat 15 and "CI trust
boundary") for what each job holds. The engine's own repo checks in the generated gate, byte for
byte as the pinned commit writes it, pinned to a commit on main. `usabl doctor` built at the pin
reads it as `wired`; a build whose gate template changed after the pin reads it as `drifted` until
the pin moves. Its judge serves `fixtures/live` (repository variables `USABL_APP_BUILD_COMMAND=true`
and `USABL_APP_BUILD_DIR=fixtures/live`), and its config names one screen, `self-gate`
(`fixtures/live/self-gate-screen.html`, a page made to pass every check). The pin moves only
forward, to a commit on main, by the rule in `docs/threat-model.md`. The `engine-pin` job in
`usabl.yml` runs `scripts/check-engine-pin.ts` from the base commit to hold it there, and reads the
head's gate only as data. The required status check named in branch protection is `usabl-required`
(the workflow *file* is named `usabl-gate`), and the protected branch is the one the gate's trigger
names (`main` in this repository). Both `enforce` commands read Result JSON from stdin and never
call the gate.

In the generated gates, `usabl-required` reads seven values and nothing else: the event name,
the five job results, and the judge's `verdict` output. Every job result is an event-shape
check: on `pull_request` all five must be `success`; on `pull_request_review` `build-app` and
`gate-comment` must be `skipped` and the other three `success`. The verdict is a job output,
which only the judge's own steps can set, so code that replaces artifacts in the run cannot
change it. Anything else, an unknown event, a cancelled job, or any verdict that is not exactly
`pass`, blocks. The rule is one string, `REQUIRED_GATE_SCRIPT` in `src/install/ci.ts`, embedded
verbatim in both generated workflows and in the engine's own gate.

**The judge's browser.** `check --isolated-browser` reads the origins the browser may reach from
the trusted ref: the `appBaseUrl` origin, the `docsBaseUrl` origin when `usabl.docs.json` exists,
and `judge.allowOrigins` in `usabl.config.json` (bare http or https origins, dropped when the
trusted config cannot be read). With a trusted ref the judge runs on `usabl.config.json` at that
ref, the readiness budget and every other setting included; the head's copy is never parsed, only
compared by the guard, so an invalid or rewritten head config is a policy change and does not
stop or steer the scan. When the trusted ref has no readable config, the head's copy plans the
run with `readyTimeoutMs`, `signalTimeoutMs`, `browserSandbox`, and `judge` removed, and no origin
is allowed. It requires Chromium's sandbox whatever `browserSandbox` says, and aborts every
request and WebSocket to any other origin. Service workers are allowed, and their requests pass
the same filter. Readiness waits for their requests and their install and activation, as for any
scan (see "Readiness waits for service workers"). It also catches what the route cannot stop: a redirect hop to an origin outside
the allowed set, or a redirect response whose Location points there, a response whose server address the URL should not reach (an IP origin answered
by another address or port, `localhost` off loopback or on another port, another hostname
answered by a loopback, private, or link-local address), and a WebSocket a worker opens outside
the allowed origins. Two worker paths pass no filter yet, so each makes the screen a gap whatever
origin it reaches: a shared worker starting, seen through target discovery on a browser session,
and a WebSocket a service worker opens, seen through the page's own debugging session, which
attaches to each service worker paused at start and turns its network events on before its script
runs. A service worker discovery saw that the session never watched is a gap too. Playwright
reports a shared worker's script request and never its end, so readiness also runs out on such a
page. A screen on which anything was blocked or caught gets a `not-covered` gap
that names the origins, never the path or query, and keeps its drafts. The Result gains a `judge` block (`isolatedBrowser: true`,
`blockedRequests`, and `buildDigest`, the sha256 from `USABL_BUILD_DIGEST` or null). It is
disclosure only: the gate never reads it, the Result reader refuses a malformed one, and the
summary and the comment show it in one line.

**The history workflow.** `usabl install --ci` also writes `.github/workflows/usabl-history.yml`,
the default-branch workflow that feeds the debt history (section 9). It runs on a push to the
default branch, once a day, and by hand, one run at a time. The installer reads the default branch
from `refs/remotes/origin/HEAD` in the app's clone and writes it, quoted, into the `push` trigger
and the `history-scan` job's `if:`; the report names it. A name with any character outside
letters, digits, and `. _ - /`, or no such ref, means not found: the installer writes main and
prints a step to change it on those two lines. A re-run keeps the branch its own file already
names. Those two lines are the only ones that carry the name; comments and step names say
"the default branch". It builds the engine with the same `usabl-engine` job
as the gate, and each later job fetches the archive and the record with usabl's own fetcher,
checks the archive against `engine_digest`, and checks the unpacked tree before each engine run. Its
`history-scan` job checks out the default branch, reads `appBaseUrl` from its `usabl.config.json`, starts
the application with `npm run dev -- --host <host> --port <port>` on that origin, runs
`usabl history record`, and uploads the record. An `appBaseUrl` that is missing, unreadable, or
not an http loopback origin with an explicit port fails the job before the application starts. It runs application code, so it reads only. Its `history-append` job needs
the scan, runs only the checked engine and no npm, appends the record with
`usabl history append`, and pushes `usabl/history` without force, fetching and trying again when
a push loses a race. It is the one job that holds `contents: write`, the one permission tracking
needs. This permission applies to the repository. Checkout removes its credentials before the
artifact steps. The append step passes its token to Git for fetch and push. The engine command
does not inherit that variable. Block force pushes and deletion on `usabl/history`. Protect other
branches and tags separately. A team that cannot grant write access leaves the file out. Each run
then uses the committed floor and reports that tracking is off. This repository's own workflows do not run it.

**Other CI systems.** `ci/usabl-gate.sh` is the gate for a CI other than GitHub Actions: a POSIX
shell script a team runs from the engine checkout at the commit it pins, so the script matches
the engine and a change under review cannot edit it. It is not written by `usabl install`. It
takes the base commit, the head commit, the trusted ref, the engine folder, the build archive,
and a new folder for the result, each as a plain environment variable or an argument, and an
optional sha256 for the archive. It runs the judge's steps in the judge's order: it unpacks the
build with `usabl extract-build`, serves it with `usabl serve-build --trusted-ref <base>`, runs
`usabl check --ci --trusted-ref <base> --isolated-browser --json`, checks the Result the way the
judge's verdict step does, runs `usabl enforce accessibility`, and renders the report with
`usabl comment`. If accessibility passes, `usabl enforce policy-refs` checks both commits and
the checkout. It uses the same requirements loader as the GitHub policy check. An idle run
can pass with broken base requirements if no guarded file changed. The script exits 0 on a
pass, 1 on a regression, 2 when a guarded change needs approval, 3 for incomplete coverage
or changed requirements that do not load, and 4 when it could not run. The base must be
the commit the trusted ref names, the target branch's tip, as on GitHub, where the change's
author cannot choose the base; an older commit such as the merge base could miss a policy change
made since. A trusted ref given as a name must be a ref of exactly that name
(`git show-ref --verify`), because git reads a full ref name that does not exist as a tag of the
same name. The script does not trust the environment it inherits for anything that changes which
code runs: its first command, with special shell builtins only, runs it again under
`/usr/bin/env -i` and `/bin/sh` with only its inputs, `PATH`, `HOME`, `TMPDIR`,
`PLAYWRIGHT_BROWSERS_PATH`, and the locale, marked by `USABL_GATE_PID`, so no `LD_` variable,
`NODE_OPTIONS`, `NODE_PATH`, `GIT_` variable, shell setting, or exported function from the job
reaches a program it runs. A slash in a locale value stops the check. Read from standard
input, it has no path to run again and exits 4. Before it runs any program, the script checks with
shell builtins that every `PATH` entry is absolute and outside the checkout and the result folder,
also through links, because git and usabl find programs through the same `PATH`, and that `HOME`,
`TMPDIR`, and `PLAYWRIGHT_BROWSERS_PATH`, when set, are absolute, not empty, and outside both
folders the same way: node reads an empty `HOME` as no home folder, and Playwright then looks for
Chromium in the checkout, and Playwright runs the Chromium it finds in `PLAYWRIGHT_BROWSERS_PATH`,
which Playwright's own container image sets. It then checks the real path of each program it runs, node, git, mkdir, grep, cat, and
sleep, and refuses one inside either folder, such as a link from an outside folder into the
checkout. It reads node's own link with a `readlink` that is no link itself, asks node for its path
from the root folder so a version manager shim picks nothing from the checkout, and runs its own
git calls with no settings from the home folder, no fsmonitor, hook, or fetch program, and
`GIT_NO_REPLACE_OBJECTS=1`. `usabl check` reads guarded files from the checkout, while the GitHub
policy check reads them from the commits, so the script judges only a checkout that holds exactly
the head commit's files. git status trusts the time and size it recorded for each file, so after it
makes the result folder, the script has git read every tracked file again from disk into a new
index made from the head commit, with `GIT_NO_REPLACE_OBJECTS=1`, and names up to ten files whose
bytes differ, each as a JSON string of printable ASCII. The script accepts a hydrated Git LFS file only when the size and SHA-256 match
its committed pointer. It checks line endings with the checkout settings. Custom filter programs
must come from the runner's system configuration. The gate checks local settings in the clone and
each populated submodule before it compares files. It checks each populated submodule against the commit
recorded by its parent. The same size and SHA-256 checks apply to its hydrated LFS files.
A missing submodule directory stops the check. Temporary index writes disable Git's index-change hook.
The policy check still compares guarded files
byte for byte. A change from LF to CRLF at checkout can return exit 2 and name the file. A wrong guess is exit 4, never 0: an input that is missing or malformed,
a commit id whose length is not the repository's hash length, a run outside the top of the
checkout, a run it cannot start again in a clean environment, a `PATH` entry that is empty,
relative, or inside the checkout or the result folder, a `HOME`, `TMPDIR`, or
`PLAYWRIGHT_BROWSERS_PATH` that is empty, relative, or inside either folder, a program whose real
path is inside either folder, a shallow or sparse clone, a file marked skip-worktree or assume-unchanged, a checkout that is not
at the head or holds a change or a file git ignores, a tracked file whose bytes on disk are not the
head commit's, a trusted ref that names no ref of that
exact name, names no commit, or is a short name git could read as a tag, a base commit missing
from the clone or not the commit the trusted ref names, an engine or a result folder inside the
checkout, a build that does not match the digest given, an archive `usabl extract-build` refuses,
a server that did not start, and a Result that fails the checks or gives no policy answer all
exit 4 before any verdict is read. Exit 2 is only ever given when accessibility passed, and it
prints each path in the Result's `dirtyGuardedPaths`, as a JSON string of printable ASCII, so a
team checks those paths against its owner rules. The script cannot read approvals. The CI gate
guide says when a team may let exit 2 through and lists what else the generic recipe lacks
(the comment, the branch rule checks, the forge's choice of base,
job isolation on a fresh machine and artifact digests, the installer's pin, the sandbox
setting, the time limits, and the history workflow) and what a team sets up in its own CI for
each. `.github/CODEOWNERS` names an owner for the script, and this repository's
`usabl.config.json` lists it in `guardedPaths`. Settings bash reads before the first line
(`SHELLOPTS` with `onecmd` or `noexec`, tracing with an exported `PS4` that runs a command, and
under `bash` `BASH_ENV` and a function named `exec`) are not closed, and the script compares paths
by their letters as written, so a file system that ignores letter case is not covered; the guide
and the threat model say so. A replace ref the CI's clone fetched is closed by the check of every
file.

### 11.5 Mid-task self-check (CLI; MCP optional)

**What problem this solves.** The agent can verify its own work while context is warm,
before the Stop hook fires. The value is self-correction mid-task. The value is **not**
"MCP."

**How it works (default).** The agent runs `usabl check` through the host's
shell (Bash in Claude Code). Same `run()` → `Result` as every other surface. The Stop
hook remains the gate; this path only advises the agent. A CLI call works just as well
as an MCP call, so MCP is not required.

**MCP wrapper (optional transport).** Same engine, thin protocol adapter. Decide MCP
vs Bash-only on discoverability, not capability.

| | **CLI via Bash** | **MCP tool** |
|---|---|---|
| **Pros** | No server, protocol, or registration work. Same Result. Zero extra transport to test. No page text flowing into agent context as structured tool output (lower prompt-injection surface than MCP). | First-class tool with description in Claude Code; model more likely to call at the right moment. Structured content the model handles natively instead of stdout to parse. |
| **Cons** | Model may forget to self-check without prompting. Parses CLI text output. | Fourth transport over one engine (integration + test surface). Page-derived text (aria-labels, headings, errors) returns as tool output - prompt-injection surface the Stop hook does not open. Requires `neutralize()` and untrusted-data framing (section 17). |

**Sequencing.** The CLI mid-task check ships first. Add the MCP wrapper only if
reliable agent self-correction needs it. If MCP is added, it is for discoverability,
not because the loop requires it.

The gate stays at Stop. Neither path lets the agent grade its own work.

**Task brief (`usabl brief`).** Before it starts a task, the agent runs
`npm exec --no -- usabl brief --json --files <paths>` with the files the task will edit. At that point the
tree is usually clean, so a brief of the changed files would have nothing to check. The
installed `/usabl-check` skill and the Cursor rule open with that step, and the skill's
`allowed-tools` lists `Bash(npm exec --no -- usabl brief --json --files:*)`. The Codex
usabl-check skill opens with the same step and has no `allowed-tools` line. The brief
names the screens the task's files reach and how each is reached, one entry per check the scan
would run on each screen, and what counts as done. A check entry says whether it applies and,
when that is not plain, why: an intake requirement (any kind but doc) applies only to
the screen it names, the
docs rulepack only to docs pages, an engine only when the config turns it on, and a check that
can only tell on a live page, such as the PatternFly rulepack looking for its marker, says
"decided on the page". The screens come from the planners `run()` calls, with the inputs a local
run gives them and joined in the same order, so for the same changed files the brief names
exactly the screens a local `usabl check` scans. Like a local run, it checks the guarded files
against HEAD and reads a `usabl.routes.json` or `usabl.docs.json` that differs from HEAD as
missing, and it adds a disclosure line for each such manifest. The checks come from the provider list the check runner is built with. The done list
restates the gate rules (section 9): no new deterministic failure, no new deterministic finding
usabl could not confirm, no coverage gap, approval for any changed policy file, and a live scan
when a screen needs one. When nothing is left to check, it says the scan gives no verdict and
points at the approvals line, because a changed policy file still makes the result
`approval_required`.

The brief is measurement. It opens no browser, so no page text is involved, mints no verdict and
no run record, never calls the gate, and never reads a verdict. It reads policy from the working
tree and takes no trusted ref. CI judges a pull request on the trusted ref (section 10), so when
a task edits policy the brief can differ from what the gate decides. Every string it prints goes
through `scrub.ts` and loses credentials, query strings, and fragments. It exits 0 whenever it
printed a brief; a config or requirements file it cannot read fails the command with the reason,
the same way `usabl check` does.

### 11.6 Playwright helper (seam)

A passing page check names the single screen, the viewport size when Playwright
reports it and the axe-core version. It lists checks for a person to do next.
Teams can call the same check
from the tests they already run. A starting point, not the main surface.

`checkPage(page, options)` and the CLI use `makeScanProviders` in
`src/providers/core-stack.ts` for the core providers and design checks.
The helper leaves out the optional Deque and Evinced integrations. A `doc`
requirement describes output and does not add a scan provider (section 13).
`checkPage` reads `usabl.config.json` from
`options.projectRoot` (default: the working directory) and loads the requirements directory it
names through the same loader as the CLI. It reads the working tree; it does not apply a
trusted ref. It never searches parent directories. When the caller passes `projectRoot` and
there is no `usabl.config.json` in it, that is a `not-covered` gap with ref
`usabl.config.json` whose reason names the root, because the caller pointed at a folder with no
config and nothing would be checked. When the root is the default and there is no config, that
adds no gap, because a project that does not use usabl config has none. Either way the result's
`project` field holds the absolute root that was read and whether a config was found there, so
a caller can tell an empty project from the wrong folder. A config or requirements directory
that is present and cannot be read is a gap. A requirements file that does not load is a gap
whose ref is that file, the same ref `usabl check` gives it.

`checkPage` is not a merge gate. Its verdict is advisory output for a test suite; the gate is
the only verdict authority. It also acts on the caller's page: the keyboard walk presses Tab,
the PatternFly probes open and close dialogs and menus, and each flow and voice requirement on
the page's surface runs its authored steps, clicks and key presses, on that page. A voice
requirement also waits for the page to settle after each step (section 7.5).

Time. After the keyboard walk, the stop role rule (section 7.5.2) can add up to about 10.3 seconds
per screen: one 300 ms wait and at most 10000 ms of reads, on a page with many stops that have no
useful role. Playwright gives each test 30 seconds by default, so a `checkPage` call on such a page
can run past that and time out. A timeout is a failed test, never a pass. To give the check more
time, raise the test's timeout: call `test.setTimeout(120_000)` in the test, or set `timeout` in
`playwright.config.ts`.

Only deterministic drafts decide the page verdict, as in the gate: a deterministic `fail` is in
`failures`, and a deterministic `unverified` is in `needsReview`. Any other draft, such as a voice
requirement's preview finding, is listed in `advisory` and never counted. `advisory` and its
summary line, `advisory: N preview finding(s), shown for review and never counted in the
verdict`, appear only when there is at least one such draft, so a page with only deterministic
drafts gets the result it got before. N counts the `fail` drafts only. When some advisory drafts
are `unverified`, the line says so apart, as `advisory: N preview finding(s) and M preview
check(s) usabl could not judge, shown for review and never counted in the verdict`, so a gap is
never called a finding.

The result's `notes` holds the provider notes for the page, such as design-system markup a
rulepack did not read. They are disclosure only and do not change the verdict. A page that
did not render as the screen it claimed returns no notes, as it returns no drafts.

`checkPage` scrubs its result before it returns it, because the result leaves usabl there. Every
string passes through the scrubber, and every URL in it, the page address in a gap ref included,
loses its sign-in credentials, query string, and fragment.

The browser behind that page is the caller's. usabl did not launch it and does not change it, so
`browserSandbox` does not apply, and whether that browser runs with Chromium's sandbox is the
caller's choice and the caller's exposure. Playwright's own launch leaves the sandbox off unless
the caller passes `chromiumSandbox: true`. The screens of a `checkPage` result never carry the
sandbox note, because usabl cannot tell how the caller launched the browser.

`adoptPage` installs the same live-region capture the CLI installs, from one shared source in
`src/deps/real.ts`. So a flow requirement that expects an announcement hears the same text in both.
On an adopted page the capture starts at adoption, not at document start, and it also starts in
any document the page navigates to afterwards.

When `checkPage` is done with the page, it releases what adoption added and nothing else: it
detaches its CDP session, which also ends the live-region capture and the accessibility domain
that session started, and removes its network listeners. The caller's page and context stay
open, so a test can go on using the page, and repeated checks on one page do not pile up
sessions or listeners.

The capture hears a change only when the region it falls in is live. It resolves the effective
live value with the same resolver `pf-toast-live-region` uses, carried into the browser as that
resolver's own source, so the two cannot disagree: the nearest element that sets a value wins,
an explicit `aria-live` beats the role, only the exact tokens `polite` and `assertive` are live,
and roles match without regard to case. A change inside `aria-live="off"`, inside an off wrapper
within a polite region, or inside a region whose token is `POLITE` or `banana` is not heard. Nor is
a change inside content hidden from assistive technology: anything on the walk with `inert`, with
`hidden`, with an `aria-hidden` value Chromium reads as true, or a closed `dialog` element. That is
every non-empty `aria-hidden` value except `false` and `undefined` in any case. A `dialog` is
closed when it has no `open` attribute: the browser renders none of its content and leaves it out
of the accessibility tree. The observer runs after the task that made the change, so a Save button
that writes `Saved` into a polite region inside its dialog and closes the dialog in the same task
is not heard: by the time the change is read, the dialog is closed, and no screen reader speaks the
text. The hidden state is read again at drain, the way the modal state is, so a region whose
dialog closes one task later, or after a promise that follows the write, is not heard either.
Anything that hides the region by the drain decides, which can only make the capture hear less.
Inside a live region, the capture records only text in the accessibility tree. A change whose
added nodes are all out of it is not recorded, and the text recorded for the region leaves out
every part under `aria-hidden`, `inert`, `hidden`, a closed `dialog`, `display: none`, or
`visibility: hidden`. So text written into a polite region only under an `aria-hidden` child, which
no screen reader speaks, cannot satisfy a flow's expected announcement. Text hidden only on
screen stays in the tree and every screen reader speaks it, so it is still recorded: PatternFly's
screen-reader class, a clip rectangle, a box of zero size, opacity 0, and a `display: contents`
wrapper. Visibility is read on the element that holds each text node, so a child that sets
`visibility: visible` inside a hidden wrapper is heard. It covers a region inside `aria-hidden="true"`, an
`aria-hidden` wrapper between the region and the change, and a region that is itself hidden. Orca
says nothing for a polite status inside `aria-hidden="true"`. `aria-hidden="false"` does not bring
back content an ancestor hides. A `hidden` attribute that page CSS overrides still counts as
hidden, which can only make the capture hear less. The walk climbs through a slot the way the
rule's walk does, but it runs in page script, so it sees only slots in open shadow roots. When
the live region it reaches sits inside a shadow root and the changed element is slotted into it
from outside, the change is not recorded. That region's own text leaves out the slotted text that
changed and holds text the change did not make speakable, such as slot fallback text, so recording
it could pass a flow requirement on words no screen reader spoke.

Nor is a change outside an open modal dialog heard. While a dialog opened with `showModal()` is
open, Chromium leaves everything outside the top one out of the accessibility tree, with the
ignored reason `activeModalDialog`, so a screen reader says nothing for a live region there. The
capture reads the open modal dialogs when it observes the change, by the browser's own
`dialog:modal` state, in the document and in every open shadow root. A change is heard only when
it sits inside every open modal dialog on the flat tree walk. Which open modal is on top is not in
the DOM, so with two sibling modals open nothing is heard, while the browser still exposes the top
one. That can only make the capture hear less. A dialog opened with `show()` hides nothing, and
once the modal closes, the content outside it is heard again.

An ARIA modal dialog counts as an open modal too: an element whose first recognized role is
`dialog` or `alertdialog`, with `aria-modal` true, while it is connected and shown. Shown means
rendered and not hidden by `visibility` (`checkVisibility({ visibilityProperty: true })`), and
not under `aria-hidden`, `inert`, or `hidden` on the flat tree. `aria-modal` is read as Chromium
reads an ARIA boolean: true for any value but empty, `undefined`, or `false`, in any ASCII case.
The role and attribute rule is Chromium's `AXObject::IsModal`. Whether content outside such a
dialog is spoken depends on the platform:

- Safari with VoiceOver, on macOS and iOS, hides content outside a shown `aria-modal` dialog.
- Chromium prunes the accessibility tree for `aria-modal` only on Mac and Android
  (`content/renderer/accessibility/render_accessibility_impl.cc` sets
  `SetAriaModalPrunesAXTree(true)` under `BUILDFLAG(IS_MAC) || BUILDFLAG(IS_ANDROID)`; the
  setting is off by default in `third_party/blink/renderer/core/frame/settings.json5`). It
  prunes only while focus is on an element inside the dialog
  (`AXObjectCacheImpl::UpdateActiveAriaModalDialog` and `AncestorAriaModalDialog` in
  `third_party/blink/renderer/modules/accessibility/ax_object_cache_impl.cc`).
- Chromium on Linux and Windows does not prune, so a screen reader there may still speak a
  region outside the dialog.

The capture applies the rule whenever the dialog is shown, wherever focus is. A requirement met
only by a region outside such a dialog fails for VoiceOver users, so hearing it would pass on
words some users never get. Hearing less on the other platforms can only fail a requirement,
never pass one.

The modal state is read again when the announcements are drained. A page can write a region and
open a modal in a later task, before the browser updates the accessibility tree, so a screen
reader likely hears nothing. A change outside a modal open at drain is dropped, so the answer
does not depend on which task ran first. When a modal is open at drain and a recorded change sits
on an element that has left the document, the drain cannot check it and says so
(`changed-element-removed`). A modal dialog inside a closed shadow root cannot be found from the
capture's world. When a flow requirement drains, usabl also reads the document through the
browser's own DOM read over CDP and asks each `dialog` element and each element with
`aria-modal` inside a closed shadow root, in the live world, whether it is an open modal by the
same rule. If one is open, the drain says so (`closed-shadow-modal`). Either way,
the flow requirement emits an `unverified` draft that names the cause instead of a pass or a fail,
unless the focused control's own name is the expected text. A modal inside a frame blocks only
that frame, and frames are not drained, so it changes nothing here.

The capture and the element path function run in isolated worlds, which share the DOM with the
page but not its globals or prototypes. Page script cannot define, replace, or read either one. A
page that defines `window.__usablDrain` or `window.__usablPathFor` before adoption, or replaces
them after load, changes nothing usabl reads, and neither does a page that redefines
`textContent`, `querySelectorAll`, or `CSS.escape` in its own world. The focus and style reads
(`focusBody`, `activeElementIs`, `activeElementWithin`, the focused element behind `activeNode`,
and `getComputedStyle`) run in an isolated world as well, so a page that redefines
`querySelector`, the `activeElement` getter, `contains`, `focus`, or `getComputedStyle` cannot
make a focus check report what it wants. A document where the capture
is not running is an error, which the check runner turns into a coverage gap, never an empty list
of announcements. An element is named by its id only when that id's selector matches exactly the
element in hand, so two ids that escape to one selector, such as a NUL and a literal U+FFFD, give
two identities.

A requirement is matched to the page by `options.screenId`, the surface id the page is. Each
runtime requirement is checked on the page when its surface is the page's surface, and is out
of scope when its surface is another configured or discovered surface and the page's id is a
surface the project or a requirement names. Every other requirement is a `not-covered` gap with
ref `requirement:<id>`: the page is labeled with no known surface, or the requirement names a
surface that matches no configured or discovered surface. A call with no `screenId` is an
unlabeled page. Its findings carry the label `page`, but it counts as no surface, even in a
project that has a surface named `page`, so every runtime requirement is a gap and none is
judged on it. A `screenId` the shared id grammar refuses, such as one with a space or an
invisible character, throws `InputRefusedError` before `checkPage` reads the project or touches
the page. The error names the field and never repeats the id. So a page that regresses on a requirement in the CLI also regresses in
`checkPage` when it is labeled with its surface id, and is `not_covered`, never `verified`,
when it is not.

**The page's address.** A test whose session expired lands on a sign-in page, and the page
handed to `checkPage` is then not the screen it is labeled with. So when `options.screenId`
names a surface that `usabl.config.json` lists, `checkPage` holds the page to that surface's
`url`. The caller can pass `options.expectedUrl` instead, as a full address or a path such as
`/clusters` read against the page's own address. Before the checks, only the path, with one
trailing slash removed, and the fragment are compared. The origin and the port are set aside, because a test often runs
on its own base URL, on another port, or on `localhost` where the config says `127.0.0.1`. The
query is set aside too, as in the CLI's Rule C. The fragment is compared because a hash router
keeps the whole route there. A hash route, a fragment that starts with `#/`, is read the way a
path is: only the part before its first `?` is compared, with one trailing slash removed, so
`#/clusters?page=2` and `#/clusters/` match `#/clusters`. Any other fragment is compared whole.
An `expectedUrl` that is not an http or https address, such as `about:blank`, is the same
`landing:<screenId>` gap, with a reason that says so, and `checkPage` does not throw. When the
screen declares no readiness signal, `checkPage` first waits for the page to settle, as the CLI
does, and then reads the address. A page that does not settle is a `landing:<screenId>` gap that
keeps only the first line of the browser's error, neutralized, because its later lines can be a
call log that quotes the page's markup. It reads the address again after the checks, and a page that
left its screen while they ran is the same gap, with its findings dropped. That read uses the CLI's
rule for its own read after the checks (`stayedOnScreen`; see "After the checks, the address again"
in section 8), against the address the page reported before the checks: the origin and the path always
count, so a move to the same path on another host or port is leaving; the query counts only when
the expected address has one; the fragment counts only when it names a route (`#/` or `#!`), or
any fragment when the expected address has a plain one. That rule leaves a plain fragment change
to a `reachedWhen` selector, as the CLI does, so it is the whole rule only on a labeled screen
whose config declares a selector, which `checkPage` measures again after the checks. On any other
page, including one checked with only `expectedUrl`, the read also keeps the rule `checkPage` used
before: the path and the whole fragment against the expected address (`sameScreenPath`, with a
hash route `#/` cut at its own `?`). So `checkPage` catches every move it caught before, and also
a move to another host or port and, when the expected address has a query, a query change. What
each case gives:

- With no selector measured after the checks: a plain fragment route move, such as `/app` to
  `/app#login`, is a gap. So is a tab panel that sets `#tab-2`, an anchor set inside a hash route
  (`#/clusters` to `#/clusters#tab-2`), and a change of the query inside a `#!` route
  (`#!/a?x=1` to `#!/a?x=2`), because the read cannot tell any of them from a route move. That is
  the cost of being never weaker. To let a fragment that is not a route change, declare a
  `reachedWhen` selector for the screen in `usabl.config.json` and pass its `screenId`.
- With a selector measured after the checks: those four stay covered while the selector holds.
  The selector is then what catches a plain fragment route move: a page that moved to a view
  without the selector's content is a `readiness:<screenId>` gap. A move to a view that still
  matches the selector is not caught, as in the CLI. The whole fragment rule caught it before, so
  that is the cost on a screen with a selector. Point the selector at content only this screen
  has.

An address that cannot be read after the checks is the same gap. When the page left, the keyboard
walk's gaps from that run go with its findings: the gap for a walk that was cut short and the gap for each region it
could not read describe the other page, so the landing gap alone names the cause. The same holds
when Rule A, read again after the checks, finds a refused request. Other gaps the checks made are
kept. Before the checks, a page at another path or fragment is a `not-covered` gap with ref
`landing:<screenId>` that names both addresses, without their credentials, query, or fragment,
and no provider runs. Then the CLI's landing rules A to C from `providers/redirected.ts` are
applied to the page, with the expected address moved onto the page's own origin, so Rule C
compares only the path and the fragment. Rules A and B fire only when the run asserts a session,
because they are claims about a session that was asserted and did not work. A test asserts one
with `options.signedIn: true`, or the CLI's way, with `USABL_STORAGE_STATE` set. A Playwright test
usually signs in through its context's storage state, which usabl cannot see, so it says so with
`signedIn`. Without `signedIn` or the variable, a sign-in page served at the screen's own path,
as a sign-in proxy can serve it, is not caught: the path matches and Rules A and B are off. An adopted page records only the requests sent after `checkPage` was
called, so Rule A sees a refusal only from those, and it is read again after the checks, as in the
CLI. A rule that fires is the same `landing:<screenId>` gap. An unlabeled page, and a page whose id
names no configured surface, claims no address, so it is not held to one unless the caller passes
`expectedUrl`. The address check runs after the readiness wait described next. A page that the
test opened with `setContent` is at `about:blank`, so a labeled one is a gap; serve it at the
screen's address or leave it unlabeled. An in-page anchor changes the fragment, so a page whose
test followed one is a gap until the caller passes `expectedUrl` with that fragment.

When `options.screenId` names a configured surface that declares `reachedWhen`, `checkPage`
holds the page to that signal the way the CLI does, with the CLI's own wait and rule. It waits
for the page to settle and for the selector to match, for at most `signalTimeoutMs` after the
page first settled, within `readyTimeoutMs`. If the selector did not hold, or a declared
response was not seen, the result is a `not-covered` gap with ref `readiness:<screenId>` that
names the part, worded as the CLI words it, and no provider runs. A page that does not settle
during that wait is the same gap, and it keeps only the first line of the browser's error,
neutralized, as the settle gap does. Each part is measured again
after the checks, and a part that no longer holds drops the drafts and becomes the same gap. An
adopted page records only the requests sent after `checkPage` was called, so a response the page
received while it loaded is not seen, and a screen that declares a response is always a gap
here. That screen is checked with the CLI.

**Watching a test's own actions.** `watchActions(page)` starts a watch of the actions the test
performs on the page, for the silent change rule (section 7.5.1, "An additional step source"). Start
it before `page.goto`. Between actions, wait for a visible result and then for `watch.settled()`.
Pass the watch to `checkPage` as `options.watch`, or call `watch.stop()` to end it without a report.
Each page supports one active watch. After it stops, a new watch can observe the same document.
`checkPage` stops the watch before any provider runs, so its own Tab presses, probes, and flow
steps are never read as the test's actions. A watch from another page, or a value `watchActions`
did not return, throws. So does a watch already passed to an earlier `checkPage` call that
returned a result, because a second report would count each of its actions twice; start a new
watch for the next actions. A call that threw returned nothing, so a retry with the same watch
reports the records the watch kept when it stopped, once. A watch that another `checkPage` call is
still using throws too.
Each action the rule finds silent, and each it could not judge, is one
preview draft in `advisory`; none is ever in `failures` or `needsReview`, and none changes the page
verdict. With a watch, the result also has `observed: { actions, judged, gaps }` and one more
summary line:

- `watched actions: 0 actions observed, so the silent change rule judged nothing the test did`,
  when the watch observed none, so a test that performed no trusted action never reads as clean;
- `watched actions: N action(s) observed, J judged, G not judged; preview, never counted in the
  verdict`, otherwise. `G` counts every action that was a gap, the actions past the limit of 50
  among them.

On a page that was not confirmed as its screen, the watch's drafts are dropped with every other
draft, `observed` is still reported, and the line adds `; their drafts were dropped with every
other draft, because the page was not confirmed as the screen`. The summary is scrubbed like the
rest of the result, which joins its lines with spaces. Without a watch, `checkPage` returns what it
returned before: no `observed` field and no extra line. The watch's output never reaches the gate,
a run record, or CI.

### 11.7 Other coding assistants (seam)

The reference integration uses Claude Code's Stop lifecycle event. The architecture does not
depend on Claude specifically. Any assistant that can run a subprocess or call MCP
can integrate the same gate:

| Assistant | Integration shape | What we ship |
|---|---|---|
| **Claude Code** | Stop hook → `usabl check`; mid-task via Bash (built) or MCP wrapper (optional) | Shipped |
| **Codex** | `usabl install --codex` writes a Stop hook in `.codex/hooks.json` that runs `usabl stop-hook --codex`, which answers in Claude Code's protocol. Codex runs it only after each developer trusts it with `/hooks`. `usabl install --codex-skill` writes the advisory `usabl-check` and `usabl-fix` skills to `.agents/skills` | Shipped |
| **Cursor** | `usabl install --cursor` writes the stop hook (`hooks.json` plus an adapter script) that loops the agent through Cursor's `followup_message` protocol, the `/usabl-check` command for advisory mid-task scans, and a UI-scoped rule | Shipped |
| **GitHub Copilot** | Extension calls CLI on save or on "agent done" if/when that event exists | Seam documented |
| **Any MCP host** | Optional on-demand tool; gate stays at task-complete lifecycle event | Not built; MCP wrapper is optional |

Implementation is always the same three pieces: (1) detect UI-touching diff or
surface list, (2) invoke `run()` → `Result`, (3) enforce or display per that host's
rules. No second gate, no forked rulepack. A new assistant is a new **surface
adapter**, not a new product.

**Codex skills (`usabl install --codex-skill`).** The command writes
`.agents/skills/usabl-check/SKILL.md` and `.agents/skills/usabl-fix/SKILL.md`, where Codex reads a
repository's skills. A person runs one by typing `$usabl-check` or `$usabl-fix` in Codex, or with
`/skills`. The skills hold the same steps as the Claude Code skills, with these differences.
They have no `allowed-tools` line, because Codex documents only `name` and `description`. Each
skill says what to do when the check ran in the Codex sandbox and could not start a browser or
reach the app: such a run proves nothing about the change, and the assistant asks the user to
approve a run outside the sandbox or with network access, then runs it again. When the user does
not approve, the assistant stops, tells the user that the check did not run, and reports no
verdict or findings from that run. In usabl-check, the closing paragraph names Codex and says
that Codex runs the Stop hook only after the user has trusted it. By default Codex
runs commands with network access off, and the check starts a browser and loads the app from its
local address. The skills are advisory: the usabl Stop hook decides whether Codex can finish. In
Codex's default sandbox, `.agents` is read-only for commands the agent runs, so a person runs
`usabl install --codex-skill` in their own terminal. The installer follows the rules of
`usabl install --claude-skill`: it writes a file that is absent, changes nothing when the file
matches, and refuses a file that differs, with the manual step. No earlier release wrote Codex
skills, so no other file is taken as usabl's own.

### 11.8 Later surfaces (documented, not built)

**Storybook addon.** Run `usabl check` per story URL; pairs with discovery item 4
(section 24) that auto-generates surface-map entries from stories. Value: component-level
checks without booting the full app router. Same `Result`, story URL as `screenId`.

Not built. Add only if teams using Storybook ask for it and discovery from routes
is insufficient.

### 11.9 Doctor (onboarding health check, built)

`usabl doctor` is a read-only projection that reports the state of each wired
integration surface. It always exits 0, because a missing surface is information, not a
failure; its filesystem port throws on any write so an accidental write fails loudly. It
reports these surfaces: config, authenticated session, playwright chromium, chromium sandbox, git,
route manifest, evidence floor, readiness signals, waivers, overlay, stop-hook, the usabl-check
and usabl-fix skills, cursor, the codex stop hook, the codex usabl-check and usabl-fix skills, ci, branch-rule, workflow owners, and policy scope, each with a state such as wired,
missing, drifted, or unknown. With the overdue debt policy on, it also reports that policy: wired
when it sets a deadline, missing when it sets none, with the sentence that says nothing is overdue
and how to set one. With the policy off the report is the one it was before. When more than one
`.yml` or `.yaml` file in `.github/workflows/` defines a job named `usabl-required`, or one named
`usabl-policy`, by its key or its `name`, it also reports the required check as drifted, names each
file, and says to remove an old gate: GitHub runs every workflow file there, and branch protection
matches the required check by name, so the job in one file can stand in for the one in another.
`usabl-policy` counts because it was the required job of a usabl 0.2.0 gate, which has no
`usabl-required` job; the current gate has a `usabl-policy` job too, so the old one can stand in
for its check. When a file has the 0.2.0 shape, a `usabl-policy` job and no `usabl-required` job,
the next step names it and says so. The app gate at `.github/workflows/usabl-gate.yml` and the docs
gate at `.github/workflows/usabl-docs-gate.yml` both define both jobs, and a repository may run
both, so that pair alone is not reported; any other file that defines either job beside either of
them is. The file at the docs gate path is that docs gate only when it is a docs gate draft this
version recognises, wired or still holding the placeholder, for any branch and either submodule
form. Any other file there, such as an old app gate, an old docs gate, an earlier 0.3.0 docs gate
draft, a docs gate edited by hand, or a copy of the app gate, counts as a second gate. Branch
protection still matches either of that pair's jobs by the one name, and doctor does not report
that. A file the failsafe YAML reader refuses counts when its text holds either name, and a file
usabl cannot read makes the report unknown when it could be the second one. With one such file, the
report is the one it was before. Doctor reads a job's key and a `name` that is plain text, so some
job shapes are read differently from GitHub. A job whose key is `usabl-required` counts even when
its `name` is something else, though GitHub reports it under that name. A matrix job with that key
counts, though GitHub reports each of its jobs as `usabl-required (<value>)`, and so does a job that
calls a reusable workflow, which GitHub reports as `usabl-required / <job>`. A job whose `name` is
an expression, such as `${{ 'usabl-required' }}` or a matrix value, does not count. No usabl draft
has any of these shapes. The chromium sandbox surface starts Chromium with its sandbox the way
a scan does, opens one blank page, and closes it. It is wired when that works, missing with the fix
when Chromium reports that it cannot start its sandbox, and unknown when the launch failed for
another reason, such as a missing Chromium. It writes nothing to the repository. The git surface
runs `git --version` and names the version in its label. usabl needs git 2.30 or later, because it
runs `git rev-parse --verify --quiet --end-of-options <ref>` so a ref that starts with a dash is
never read as an option, and git learned `--end-of-options` for rev-parse in 2.30. An older git is
drifted, and the next step names its version, says those reads fail, and says to install 2.30 or
later. No git is missing, and output usabl does not recognize is unknown and is never printed.
Doctor reads every file at a fixed path in the project the way install reads its files: the files
`usabl install` writes, every workflow file, `.github/CODEOWNERS`, the evidence floor, the waivers,
the route and docs manifests, the saved session, and the default `usabl.config.json`. A row whose file is a symbolic link, or sits below one,
that leads out of the folder doctor runs in, or that names a path that does not exist or cannot be
followed, is unknown. So is a row whose file leads into a Git folder. Its next step names the path and the link, says usabl does not read it, and
says to replace the link with a real file or folder inside the folder. Every row that depends on the
file is unknown: the workflow owners and policy scope rows for CODEOWNERS, and the config, readiness
signals, cursor, and policy scope rows for the config. No text from the outside file is printed. The
branch rule row reads the gate workflow the way `usabl install --branch-rule` does, inside the
folder too. When `.github/workflows` itself leads out, the required check and workflow owners rows
are unknown, and no name from the outside folder is printed. A config named with `--config`, and a
session file named in `USABL_STORAGE_STATE`, are read as named.
The readiness signals surface is missing when a screen holds floored debt and
declares no `reachedWhen` signal, and its next step names those screens. A floored barrier the run
does not see is claimed fixed only with evidence its part of the page rendered: a readiness signal
that held is one way, and a matching element seen on the run is the other (section 9). A docs page
cannot declare a signal, and a surfaces entry with its id is refused, so doctor names docs pages
with floored debt in a note of their own that points to `usabl floor prune --unconfirmed` for a
barrier known to be fixed. The session surface reads the
`USABL_STORAGE_STATE` environment variable, which names a Playwright storage state file, and
when it is unset, the file `usabl session` saved at `.usabl/session/storage-state.json`:
neither is missing, a readable JSON file that still holds something which could authenticate
is wired, and a path that names no file, names a file that is not JSON, or names a state
holding nothing that could authenticate (no unexpired or undated cookie, no local storage,
no IndexedDB, and no stored credential) is drifted. It is also drifted when git would commit
the file (`git ls-files` and `git check-ignore`, and a name in another letter case on a file system that
ignores letter case; a file outside the repository cannot be
committed) or when its group or other permission bits are set, and the next step names every
fix at once: the `.gitignore` line, `git rm --cached`, `chmod 600`, or `usabl session`. For a
file the variable names, doctor first asks whether a run would refuse it (see "Where the session comes
from"). When it would, the row is drifted and gives that refusal alone. Doctor
reads the same expiry rule `usabl check` refuses on, so the two surfaces cannot disagree about
one file. Doctor reports whether a session is set and never prints the variable's path or the
file contents. The saved file's fixed path is printed, because usabl chose it. The CI state is classified by `classifyGateWorkflow`: `missing`, `wired` (two
engine-ref lines, both the same real 40-hex SHA), `unpinned` (both lines are the pin
sentinel), or `drifted` (any other shape).
The stop-hook surface is drifted when the usabl Stop hook in `.claude/settings.json` has no
`timeout` that is a number, when the timeout or the `USABL_STOP_HOOK_TIMEOUT` value in its
command is below 60 seconds, when the timeout is one usabl cannot match (not whole seconds, or
above 999999), or when the command sets no value or one that differs from the timeout. A command
that sets no value makes the runner plan to Claude Code's default of 600 seconds, not to the
timeout. The cursor surface is drifted when the usabl stop entry in `.cursor/hooks.json` has no
`timeout` that is a number or one below 300 seconds, when the adapter script passes no limit
(the script earlier releases wrote), or when it passes a limit other than the stop entry's
timeout. Each next step says the stop goes on with nothing checked when the assistant ends the
hook, and names the install command, which writes the timeout and the matching value.
A Claude Code reinstall keeps a timeout of 60 seconds or more and makes the command match it. A
timeout usabl cannot match is left as the person wrote it, and the reinstall refuses with the fix.
A Cursor reinstall that fixes a missing or low timeout changes only that key in `.cursor/hooks.json`
and keeps every other key, `loop_limit` included. A higher Cursor timeout is kept, and the
reinstall makes the adapter script pass it. A first Cursor install into an existing
`.cursor/hooks.json` with no usabl stop entry adds that entry and keeps every other top-level key,
every other event's hooks, and the key order as written.
The codex stop hook surface reads `.codex/hooks.json` the way `usabl install --codex` does. It is
wired when the file holds usabl's hook, and it is the one wired surface with a next step: "usabl
cannot see whether Codex trusts this hook, or whether a setting outside this folder turns Codex
hooks off. Codex skips a hook it does not trust and shows nothing when it stops. It loads project
hooks only in a project you trust. To check, run /hooks in Codex. If Codex still shows "usabl
failed" after npm install, check that this project lists usabl 0.3.1 or later and that npm ls usabl
shows it installed. The hook runs a usabl that is already installed and never downloads one. Check
that npm is found in the shell Codex runs hooks in. Then run usabl check --self-check in a terminal
and read what it prints." The hook's notice says to run npm install, then usabl doctor, and this
step covers what npm install does not fix. Doctor may be a usabl that npx downloaded, not the one
the hook runs, so the step asks whether this project lists a usabl new enough to know
`usabl stop-hook --codex`. A right hook is wired with or without a name.
When the file is right but `.codex/config.toml` sets `hooks` or `codex_hooks` to false, the row is
unknown, never wired, with "usabl cannot confirm that Codex runs this hook: .codex/config.toml sets
hooks or codex_hooks to false. Under [features], that setting turns Codex hooks off. Remove the
line, or set it to true." When the file is right, hooks are not turned off, and the folder is a
linked Git worktree, the row is unknown, never wired, with "usabl cannot confirm that Codex runs
this hook here: this folder is a linked Git worktree. Codex does not read a linked worktree's own
hooks file. It reads the one in the main checkout. Run usabl doctor in the main checkout, and run
/hooks in Codex to check that the hook is trusted." When hooks are turned off too, the hooks-off
step is the one shown. It is missing with no file or no usabl Stop hook, and missing when the
`Stop` list has an entry with no hooks, with ".codex/hooks.json has no usabl Stop hook, and its
Stop list has an entry with no hooks. usabl adds its hook only to an empty Stop list. Remove the
entry, then run "usabl install --codex", and trust the hook with /hooks in Codex.",
drifted for the time limit problems the Claude Code row reports, each step adding that Codex treats
a changed hook as a new one that each developer trusts again, and unknown for a Stop hook usabl does
not recognize, for anything else the installer refuses, or when `.codex/config.toml` declares hooks.
In a linked Git worktree, a missing or drifted row keeps its state, and its step ends with "This
folder is a linked Git worktree. Codex reads the hooks file of the main checkout, so run usabl
doctor there to see what Codex runs." Doctor never mints a verdict or a run record.
The codex usabl-check and usabl-fix skill surfaces read `.agents/skills/usabl-check/SKILL.md` and
`.agents/skills/usabl-fix/SKILL.md` the way `usabl install --codex-skill` does, one row each, right
after the codex stop hook. Each is wired with no next step when the file holds the canonical
skill, missing with no file, and drifted when the file differs, and each next step names
`usabl install --codex-skill`. The Claude Code skill rows are read the same way and name
`usabl install --claude-skill`.

After the surfaces, doctor prints an `optional engines` section (section 7.7). It opens with the line
"Tested against the vendor's documented result format. Not yet run on a licensed SDK. Engine findings
are preview: shown, never blocking." Each engine is `off`, `unknown` when the config cannot be read,
or `on` with its package version (or `package not installed`, with any missing dependency named) and
its credentials state (`credentials: none needed` for Deque, `credentials present: yes` or `no` for
Evinced). The note under each names the next step, or every outside switch that would make a scan
refuse. The section never prints a credential or switch value, and it never changes the surface
counts in the header.

---

## 12. Adoption model

### Installing and configuring usabl

Use Node.js 22 or later and Git 2.30 or later. In the app repository, install
the package and the matching browser.

```bash
npm install --save-dev --save-exact usabl@0.3.1
npx usabl install --browser
```

Run the app's development server. Use `npx usabl init` for an app or
`npx usabl init --app packages/web` for a particular app in a monorepo.
Review the generated configuration and any route manifest. Match the URLs to
the server. Set `reachedWhen` for each scripted app screen. Choose a selector
for content unique to the loaded screen (section 8). Commit the configuration
and routes before running `npx usabl baseline`. Review the new
`.usabl-evidence.json` before accepting it.

`usabl init --docs` drafts a documentation manifest. After installation, use
`usabl install` with one target per invocation. Pick the integrations you need.
They use the same decision rules.

| Target | What it does |
|---|---|
| `--browser` | Installs the Chromium revision used by the package. |
| `--overlay` | Sets up the Vite overlay or gives the webpack configuration steps. |
| `--claude` | Adds the Claude Code Stop hook. |
| `--claude-skill` | Adds the `/usabl-check` and `/usabl-fix` skills. |
| `--cursor` | Adds the Cursor stop hook, command and rule. |
| `--codex` | Adds the Codex Stop hook. |
| `--codex-skill` | Adds the `$usabl-check` and `$usabl-fix` skills for Codex. |
| `--ci` | Writes the GitHub Actions gate and debt history workflows. |
| `--docs-ci` | Writes the documentation gate workflow. |
| `--branch-rule` | Checks the repository's branch rules without changing them. |

Every target that writes a file reads and writes only inside the folder it runs in, by its real
path. usabl resolves each path one part at a time, split only at the platform's separator, so on
Linux and macOS a backslash is part of a name. A symbolic link at the path, or at a folder above
it, is followed while its real location stays inside that folder, so a link such as
`.agents/skills` to `../.claude/skills` works as a real folder does. A link that leads out of the
folder, a link to a path that does not exist, a link usabl cannot follow to its end, and a path
whose text holds a `..` part stop the command with exit 2. So does a path whose real location is in
a Git folder: a part named `.git`, in any letter case, also in a nested repository. usabl writes in
a Git folder only through git commands. The command writes nothing through that path,
names it, and says what to change. A target that writes several files lists the files it wrote
before it stopped. `--cursor` reads the config for its rule globs the way every command reads
config.

The other commands that write a fixed path in the project keep the same rule for that path, with the same
refusal message. `usabl init` and the two `usabl verify` commands keep a stricter rule, because each
replaces a whole file and does not read it as its own format first, so it cannot tell whether the file
behind a link is one usabl wrote. They write only to a real file in real folders, so a link that stays
inside is refused too, with a message that says so. `usabl init` checks `usabl.config.json` and
`usabl.routes.json` before it writes either one, and `usabl init --docs` checks `usabl.docs.json`. A link
at one of them exits 2, with or without `--force`, and is never reported as a file that already exists.
`usabl baseline` and `usabl floor prune` check `.usabl-evidence.json` before the scan starts and exit 2.
`usabl debt policy on` and `off` check the default `usabl.config.json` and exit 2; a file named with
`--config` is used as named. `usabl bypass` exits 2 and sets no bypass. `usabl verify sensitivity` checks
`.usabl/sensitivity.json` before the run, and `usabl verify calibration` checks `.usabl/calibration.json`
before the captures run. Both check again at the write, refuse a link at the file or at `.usabl`, exit 4,
and say nothing was written. `usabl session` checks the `.usabl/session` folder before it opens the
browser and again before it saves, and exits 2 with nothing saved. The bypass file and the run record are
never read or written through a link: when `.usabl` or the file is a link of any kind, inside or out, the
stop takes no bypass, finds no run record, and removes nothing. With a link at the file, the stop runs its
checks. With a link at `.usabl` or `.usabl/session` it blocks, and `usabl check` stops with no verdict,
because usabl keeps the saved session there (see "Where the session comes from"). With
`USABL_STORAGE_STATE` set, both go on. In CI or with a trusted ref, `usabl check` goes on too, because it
uses no saved session there. `usabl bypass` exits 2 and names a link at `.usabl` or the file, and a
run record save says NOT saved. A `.usabl` link into a Git folder is refused the same way by each of them. A
path the person names, such as `--out`, is used as named. `usabl doctor` reads each fixed path only inside
the folder too (section 11.9), and so does `--branch-rule`. Other reads follow links. For `usabl install`,
`usabl baseline`, `usabl floor prune`, and `usabl debt policy`, a link to another existing file inside the
project folder and out of every Git folder still works, and a write through it changes that file. Each of
them reads the file as its own format first and refuses another one, so a file with another purpose stays
as it was. A file already in that format, such as a JSON settings file under `node_modules`, is changed.
An empty file behind a link, or one that holds only blank space, fails that read, so it stays as it was.
`usabl baseline` writes through a link only when the file there is already an evidence floor. For a link
to an empty file, or to a path that is not a file, it exits 2 before the scans start, writes nothing, and
says to replace the link with a real file or remove it. It asks again right before the write. A real empty
file with no link still gets the floor. `usabl floor prune` keeps the same rule right before its write:
exit 2 for a link to an empty file or to a path that is not a file, exit 4 for a link to a file that is
not a floor, and nothing written.

Run `npx usabl doctor` to inspect the setup. See the [CI guide](guides/ci-gate.md)
for engine pinning, code owner review and required checks. Other CI systems
can use [the shell script](../ci/usabl-gate.sh) from the pinned engine checkout.

`usabl init` looks for the router in `src/App.tsx`, `src/App.jsx`, `src/routes.tsx`,
`src/router.tsx`, `src/app/routes.tsx`, and `src/app/routes.jsx`, in that order, under the app
folder (below), and takes the first that holds route code. It reads routes from it as described
in [Reading routes out of router source](#reading-routes-out-of-router-source). The draft's
`wideBlastGlobs` list the router file and whichever of `src/main.tsx`, `src/main.ts`,
`src/index.tsx`, `src/App.tsx`, `src/App.jsx`, `index.html`, `src/index.html`, the Vite config (any of `vite.config.ts`, `.js`, `.mts`, `.mjs`, `.cts`, or `.cjs`), and
the CSS files under `src/` exist in the app folder, because a change to any of them can reach
every screen. To attribute a route import written through an alias, `init` reads the
`tsconfig.json`, `tsconfig.app.json`, and Vite config in the app folder only. A route whose
import goes through an alias set anywhere else stays unattributed, which `init` counts in its
report; it does not guess the entry file.

**Which app `init` drafts.** `usabl init --app <dir>` drafts the app in that folder, written
relative to the repository root, such as `usabl init --app packages/web`. A folder outside the
repository, one with no files, and one written with a glob character (`*`, `?`, `[`, `]`, `{`,
`}`, or `!`) are refused, because a glob could name several apps at once. A folder written
inside the repository whose real path, through symbolic links, is outside it is refused too,
with exit 2, because its draft would check files the repository does not hold. A folder whose
real path is another folder inside the repository, such as `apps/web` linked to `packages/web`,
is drafted from the real path, and a `Review:` note says the folder is a link and names the
folder the draft uses. git reports a changed file at its real path and tracks the link as one
entry, so a draft under the link path would match no changed file. When the real path cannot
be read, because of a link loop or a path through a file, `init` gives the same refusal as a
folder with no files, with exit 2. With no flag, `init`
drafts the root app when the root has a Vite config, a router file, or `src/**/*.tsx` or
`src/**/*.jsx` files. Otherwise it
looks below the root: a folder with a Vite config two levels down anywhere, or three under
`packages/` or `apps/`, and a folder under `packages/` or `apps/` with a router file. It skips
`node_modules`, `dist`, `build`, `coverage`, and hidden folders. When it finds one app, it drafts
that app and says so in a `Review:` note. When it finds more than one, it refuses, writes
nothing, lists every app it found, sorted, and names the `--app` flag to use, because a config
drafted for the wrong app checks the wrong files. With `--app`, when `init` finds other apps the
same way, a `Review:` note says the config checks only that app and names the others, sorted.

Every path `init` writes stays relative to the repository root: `uiFileGlobs`, the router file,
`wideBlastGlobs`, and each entry file carry the app folder, such as `packages/web/src/**/*.tsx`.
`usabl.config.json` and `usabl.routes.json` are written at the root, and `guardedPaths` names
them there, so CODEOWNERS and the trusted-ref guard still match them. A config drafted for one
app treats a change in another app as no UI change. A workspace package the app depends on is
different, because the app may render components from it. When the app's `package.json` depends
on a package found under `packages/` or `apps/`, or in a folder the root `workspaces` field or
`pnpm-workspace.yaml` lists, a `Review:` note names it and says to add its
files to `uiFileGlobs`. `init` does not add them itself, because it cannot tell which of the
package's files the app renders.

**Workspace packages at check time.** `check` does not rely on that note. When the root
`package.json` declares `workspaces` (a list, or Yarn's `{ "packages": [...] }`), or
`pnpm-workspace.yaml` lists `packages`, the planner reads every pattern, with `!` patterns
excluded, and each workspace package's `package.json`. The configured app is the package the
router file, the `uiFileGlobs` folders, and the surface files sit in, which is the root package
for a root app. A changed file in a workspace package the app depends on, directly or through
another workspace package, is a `not-covered` gap and an unmapped file when it is outside
`uiFileGlobs`. A package depends on another when any of these holds:

- Its `dependencies`, `devDependencies`, `peerDependencies`, or `optionalDependencies` name it,
  by key, or by an alias value: `workspace:<name>@<range>`, `npm:<name>@<range>`, or a
  `file:`, `link:`, `portal:`, or `workspace:` path that points at its folder, read from the
  declaring package's folder.
- One of its source files names it, or a subpath of it, as a quoted module specifier. npm,
  Yarn classic, and Bun hoisting let a package import another it does not list. Any quoted
  match counts, on one line or several, so the check can over-count but not miss an import
  written in source. A source file that cannot be read counts every package.
- A path alias in its own `tsconfig.json`, `tsconfig.app.json`, or Vite config, or in the
  repository root's, points into its folder.

The source and alias checks run only for a package that leaves a changed package unreached by
its declarations. For the root package, a reader that can list a folder lists the root's own
files and each folder in it apart, and never enters `node_modules`, where an install keeps
thousands of source files that were listed and then dropped. Like the glob it replaces, it enters
no folder whose name starts with a dot and follows no link to a folder. The gap names the package and the fix: add the package's source to
`uiFileGlobs` and list the file in the files of each surface that renders it. Test files and
Markdown files are left out, as are files in the app's own package. Leaving Markdown out is an
accepted miss: a package can ship Markdown the app renders, and a change to it reads as nothing
to check. A workspace package that declares its own `workspaces` is not read as a nested root. A package whose
`package.json` cannot be read counts as one the app depends on. A file belongs to the deepest
workspace package folder it sits in. A change in a package the app does not depend on, and any
change in a repository with no workspaces, reads as before.

When the root `package.json` or `pnpm-workspace.yaml` exists and does not parse, or holds its
workspace field in a shape no package manager reads, or lists a pattern past the file system
adapter's glob bound (such as one with an extglob group, which Node can take minutes to match, or
one that starts with `/` or has a brace expansion that does, such as `{,zz}/**`), the workspace
packages are unknown. Every
changed file that is not a test, not UI, and not Markdown is then a `not-covered` gap whose
reason names the file usabl could not read. A workspace pattern with `..` in a brace group is
refused, and a glob result that is absolute or leaves the repository is never read.

The workspace patterns and every package's dependencies are read from the trusted ref as well
as from the tree, and the union counts. A change that removes `workspaces` from the root
`package.json`, or the app's dependency on a package, in the same change that edits the
package, still gaps that edit. A `package.json` the trusted ref does not have adds nothing, and
a trusted root manifest that does not parse makes every such file a gap.

The change is not mapped to screens through imports. The import graph follows relative and alias
imports only. A package import resolves through the package's own manifest, its `exports`
conditions and `main` field, often to built output that is not in the repository, so usabl
cannot resolve it soundly from source, and a wrong guess would scan fewer screens than render the
change while the run reads as covered.

**The dev server URL.** `init` parses the app's Vite config, without running it, and reads
`server.port` and `server.https` from the exported config: `export default { ... }`,
`defineConfig({ ... })`, a function that returns the config, or a `const` that holds one. The
port counts when it is a number literal. https counts when `server.https` is `true` or an options
object, or when the plugins list calls `basicSsl()`. A setting that is absent takes Vite's
default, port 5173 over http. A setting written as code, such as `Number(process.env.PORT)`, or a
`server` block it cannot see into, such as a spread or a variable, is never guessed: `init` uses
the default and a `Review:` note names the setting it could not read. In `usabl.config.json`,
set `appBaseUrl` to the dev server's origin (protocol, host, and port). If the draft lists
surfaces, use that origin in each `surfaces[].url` and keep its route path.
A port in another block, such as `preview.port`, or in a comment or a
string, is never read as the dev server port.

An app folder with no Vite config and a webpack config gets its port from `devServer.port` in that
config, read the same way: the file is parsed, never run, and only a number literal counts. init
reads the config whose name says dev, such as `webpack.dev.js`, then `webpack.config.*`, then the
first by name. The exported config is `module.exports = ...` or `export default ...`: an object, a
`const` that holds one, a function that returns one, or a webpack-merge `merge(...)` call whose
last part is an object. A config that sets no port takes the webpack dev server default, port 8080
over http, with a `Review:` note. A port set by code, a string port, a list of configs, or a merge
whose last part is not an object takes that default too, and the note says usabl could not read
the port. init does not read `devServer.https` or `devServer.server`, so the drafted origin is
always http. `usabl install --ci` reads the same field with its own, wider rule (a string port, a
module-level binding, or `process.env.NAME || <literal>`), so the two can name different ports for
one config.

**Drafts that would read as idle.** A config with empty `uiFileGlobs` treats no change as a UI
change, so every run reads as nothing to check and no run can ever produce a verdict. `init`
drafts `src/**/*.tsx` and `src/**/*.jsx` under the app folder when those files exist. When
neither exists, it refuses, writes nothing, and says to use `--app` or to set `uiFileGlobs` by
hand. When it derives no route at all, it writes `usabl.config.json` but not
`usabl.routes.json`, because an empty sidecar takes precedence over the router and lists no
screens. It says so and points to the manual mapping: a surface in `surfaces` with its id, url,
and files, or routes written into `usabl.routes.json`. Until then a changed UI file is
reported as not covered. When no route is derived and a `usabl.routes.json` already exists,
`init` refuses even with `--force` and writes nothing, because usabl reads that sidecar instead
of the router: the new config would be checked against routes `init` did not derive, possibly
another app's after `--app` names a different folder. The refusal names the file to review, and
says to delete it and run `init --force` again if it does not list this app's screens.

A config with empty `uiFileGlobs`, such as one written by hand or by an older `init`, is
refused on every path that reads a config to decide what to check. One rule decides it, and
each path prints the same sentence, which says why and names the fix:

- The CLI's config loader. `usabl check` and every other command that loads the config file
  through it, the dev-server overlay included, stop with exit 4 before they run, the same way
  they stop on any other config error.
- The CI judge, `check --ci --trusted-ref <ref> --isolated-browser`. It reads the config at the
  trusted ref and never calls the loader, so it applies the rule itself, with exit 4. Its
  message adds that the config is read from the trusted ref, which is the base branch in the
  workflow `usabl install` writes, so a pull request that fixes the list is still refused, and
  the fix takes effect once it is merged there.
- The Stop hook. It never says idle for such a config. It blocks the stop as approval
  required, as it does for a config that does not parse, and lets one continuation through.
  The guard runs first, so the block also names the guarded files that changed, such as a
  waiver or floor weakened in the same session, inside the untrusted frame. A guard failure
  blocks as a guard failure. Any other failure before the guard, such as a repository with no
  commits, still blocks on the empty list, so the stop never fails open there.
- `usabl doctor` reports the config as drifted, with the same sentence as its next step.

A documentation-only repository has no UI files, so the config loads when `usabl.docs.json`
loads and names at least one page: the docs manifest says what to check. A manifest that is
only there, with no pages or that does not load, does not count. Each path reads the manifest
from where its run reads files, so the manifest that lets the config load is the one the run
then checks. The loader reads it from the folder usabl runs in for the CLI, even when
`--config` names a file in another folder, and from the plugin's `cwd` for the dev server
overlay. Doctor reads it from the folder usabl runs in, the CI judge at the trusted ref, and the
Stop hook at the repository root. The Playwright helper reads the
config only for its design requirements and checks the one page a test hands it, so a run of
it never reads as idle and it does not apply this rule.

### Adding usabl to an existing app

1. Review the screen map and readiness signals. Fix gaps before recording a
   baseline. The [screen mapping guide](guides/map-screens.md) covers apps
   where discovery cannot identify a route.
2. Run `usabl baseline`. By default it scans twice and refuses to record a
   baseline with coverage gaps. `--partial` records only cleanly scanned
   screens. It does not make a partially checked change pass.
3. Review the baseline with a code owner. It records accepted barriers.
   A change to a guarded file requires review even if it touches no UI.
4. Edit a mapped file and run `usabl check`. A new deterministic failure can
   block the change. A gap can leave the result `not_covered`. The result
   distinguishes both from an idle run.

### Existing barriers and deadlines

`usabl floor prune` can lower the committed floor after a clean scan shows
fewer barriers. `usabl baseline` can replace it under review. If debt history
is available, two confirming scans of the default branch can lower what the
gate accepts without editing the committed file (section 9).

A team can enforce deadlines on accepted barriers. Overdue debt on a screen
known to be affected can block a change. Debt on an additional screen checked
for shared code produces a warning. See section 9 for the rules on missing
history, fixed barriers and active waivers.

### Waivers

A waiver records the rule, surface, scope, owner, reason, approver and creation
and expiry dates. After expiry, the gate applies the current floor and any
enforced deadlines again. A waiver never edits the floor. A waiver whose scope is
an element key that holds a source file or line attribute, such as
`p[data-source-line="15"]`, matches no finding, so the accessibility barrier
blocks until the waiver names the key `usabl check --json` prints now.

### What adoption is NOT

- Per-surface severity dials.
- "Legacy surfaces are exempt from checks until a team claims them."
- Design declaring in-scope epics or journeys.
- A way to make usabl quieter on some screens.

---

## 13. Design intake

### What Design/UX sends

Design adds intent the engine cannot infer. It does not restate WCAG or PatternFly
rules (those are built in). It does not set enforcement level.

| Kind | Example | Runtime effect |
|---|---|---|
| `content` | Alt text for topology.svg must be "Cluster network topology showing three nodes" | Content matcher assertion on that element |
| `flow` | After failed save, error is announced before focus moves | Declarative interaction script added to the walk |
| `doc` | Publish alt-text manifest for the Clusters surface | Output module generates the artifact |
| `voice` | Deleting a row announces the deletion | Interaction contract run by the virtual screen reader provider (section 7.5) |
| `name` | A button is named "Refresh" | Exactly one element with that role and accessible name (section 13.1) |
| `heading` | The heading "Users" is level 1 | One heading with that name, at that level |
| `landmark` | The screen has a main landmark | The landmark exists, by role and, when given, name |
| `focus-order` | Focus reaches "Create user", then "Refresh" | A Tab walk from the top of the page reaches the names in that order |
| `target-size` | The "Refresh" button is at least 24 CSS pixels | The laid-out size of that one element |

### Many shapes in, one RequirementBundle

```
Figma file ──────> usabl import figma ──> YAML in repo ──> normalize() ──> RequirementBundle
YAML by hand ──────────────────────────────────┘
```

The normalizer produces one `RequirementBundle` from the YAML files in the requirements folder.
Hand-authored YAML is one source. `usabl import figma` (section 13.2) writes YAML from the
accessibility stamps in a Figma file, and that YAML goes through the same loader and the same
review as any other.

### Guarded

Requirement files are guarded paths. Changing them triggers `approval_required`. Design
cannot weaken checks; only engineering + code owners change rule modules. Design can
add content and flow assertions that the engine enforces alongside the default stack.

### Size limits

A requirement file, and every list in it, has a size limit. A real file is far below each one: the
largest in this repository's tests and docs is a few KiB, with at most 5 requirements, 4 steps, and
1 obligation of 1 word.

| What | Limit |
|---|---|
| One requirement file | 128 KiB |
| `requirements` in one file | 1,000 requirements |
| `steps` in one flow | 1,000 steps |
| Fields in one flow step | 100 fields |
| `steps` in one voice contract | 1,000 steps |
| `obligations` in one voice contract | 100 obligations |
| `requiredTokens` in one obligation | 100 words |
| `sequence` in one focus order | 200 names |

The byte limit is checked before the file is parsed, and it counts the bytes of the file as stored.
The loader reads a file on disk only when its size is within the limit, so the loader never reads a
huge file whole. A file at the trusted ref is sized by git from the stored object first, and read
only when it is within the limit. The trusted ref is turned into its commit id once, and every
listing, size, and text of the requirement files is read at that id, so a branch that moves during
the run cannot pair one file's size with another file's text. A ref that names no commit is read by
its name, as before. A file with bytes that are not valid UTF-8, such as Latin-1 letters, is counted
by those bytes too, as it is stored. The message is `a requirement file can be at most 128 KiB;
split it into smaller files`. A caller that hands the normalizer text it holds in memory, such as
`usabl import figma` with the file it drafts, gets the same limit counted as the UTF-8 bytes of that
text, which are the bytes it writes. Known limit: in a local run the guard (section 10) still reads
every guarded file whole to compare it, requirement files included, before the loader runs. A 512
MiB requirement file costs the guard about 2 seconds and 570 MB, and the loader then refuses it. A
size check in the guard is a separate change to a guarded path.

The limit was picked by measurement: the densest bad file the list limits allow holds about 1.1
problems for each byte, so a file at 128 KiB holds about 143,000 problems, and refusing it took
about 0.9 seconds and 203 MB of peak memory on the build machine. At 256 KiB the same file took
about 1.9 seconds and over 360 MB.

A list past its limit is refused on its length alone, before any entry is read, so a huge file
is refused fast and with one message. The file is `approval_required`, like every file that does
not load, and the message names the list and its limit, such as `requirements: requirements can
list at most 1,000 requirements; put the rest in another file`. It quotes no text from the file.
A file over a limit is never cut short or read in part.

Obligations and words are limited to 100 each because one requirement holds both lists, so a bad
requirement can hold obligations times words problems. The schema library collects the problems
of one list entry in a single call, and that call fails past about 123,000 problems. With these
limits, one requirement holds at most about 12,500, so with Node's default settings no file within
the limits reaches that point: the library's compiled object check adds the problems up one at a
time. When code generation is turned off (for example `node --disallow-code-generation-from-strings`),
the library checks objects another way, which collects every problem of the file's requirements in
one call, and the densest files within the limits do reach it. Such a file is still refused, with
the reason `this file has too many problems to check, so it is refused; shorten or fix its longest
list` in place of the first 100 problems.

A refusal lists the first 100 problems, in the order the schema reports them, then says how many
more the file has, such as `; and 900 more problems`. An unknown-key message names the first five
unknown keys, then says how many more, such as `Unrecognized key(s) in object: 'a', 'b', 'c', 'd',
'e', and 3 more`. Each key name is file text, so its secrets are taken out first, and it is then
cut to 60 characters, with `...` after a cut name. A voice step's unknown fields are listed the
same way.

### Mapping to checks

- `content` requirements become content-matcher providers (compare element text or
  aria-label against the approved string).
- `flow` requirements become declarative interaction probes (same step runner as the
  keyboard walk probes). The silent change rule watches their click and activate steps
  (section 7.5.1). A flow with a step the driver cannot run, such as a click with no selector,
  runs none of its steps and is a `not-covered` gap that names the step (section 7.5.1). Its
  verdict reads only what was announced after its first step ran.
- `doc` requirements are not runtime checks; they feed the output module.
- `voice` requirements become interaction contracts, one virtual screen reader provider each
  (section 7.5).

A `voice` requirement looks like this:

```yaml
version: 1
requirements:
  - id: delete-row-announces
    kind: voice
    surface: clusters
    description: Deleting a row announces the deletion
    approved: true
    assertion:
      type: voice
      steps:
        - do: click
          selector: '[data-row="a"] button[aria-label="Delete"]'
      obligations:
        - class: live-polite
          afterStep: 0
          requiredTokens: [deleted]
          mustAnnounce: true
      maxTabPath: 20   # optional
```

The requirement id becomes the contract id, the surface the contract surface, and the
description the contract task. A step is `tab`, `activate` (Enter), `press` with a `key`, or
`click` with a `selector`, and takes no other field. Each obligation names a `class`, the step
window it is checked in (`afterStep`), the `requiredTokens` the announcement must hold, an
optional `focusedRole`, and `mustAnnounce`. `class` and `focusedRole` are stored trimmed.
Parsing refuses the file, as `approval_required` with a message that names the field and what
to write, when: `steps` is empty; a step is another kind, a `press` has no key, a `click` has no
selector, or a step has a field it does not use; `obligations` is empty; an `afterStep` is not a
whole number from 0 to one less than the number of steps; `requiredTokens` is empty, or a token
has no letter or digit in any script once invisible format characters are removed, because such
a token compares as empty and would match
any announcement; `class` is empty after trimming; `focusedRole` is not a string or is empty
after trimming; `maxTabPath` is not a positive whole number; `kind` does not match
`assertion.type`; or any field is unknown.

A requirement of any kind but `doc` runs only on a screen whose id is its surface. When a run
scans anything, each such requirement whose surface matches no configured surface, no screen
in the route manifest, and no page in the docs manifest becomes a `not-covered` gap with ref
`requirement:<id>` that names the surface. No run would ever plan that screen, so nothing
checks the requirement, and a misspelled surface would otherwise turn it off while the run
read as a pass. A requirement on a known screen that the change did not touch is out of
scope for that run, not a gap. The surfaces are read through the same trusted view the run
plans coverage with. `checkPage` applies the same rule through the same code.

Drafts of an approved content, flow, name, heading, landmark, focus order, or target size
requirement carry `evidenceClass: 'deterministic'` (the assertion is hard and repeatable).
`mapRequirementsToProviders` emits them with rule id `intake:<id>`; there is no code path that
marks an intake draft as model-judgment. Voice requirement drafts carry the `voicing/` rule ids of
the two tiers, with the requirement in place of `voicing/`, and are `preview` unless their
obligation class is promoted (section 7.5). A flow or voice provider can also return
`voicing/silent-change` drafts, which are always `preview` (section 7.5.1).

**Approval.** A requirement with `approved: false` never blocks, whatever its kind. This is a
change in 0.3.0: before it, `approved` was not read on the check path, so a content, flow, or voice
requirement with `approved: false` blocked like an approved one, and a check of it that could not
run was a coverage gap. A run that was `regression` or `not_covered` only because of such a
requirement now reads `verified`. Its provider
runs, and every draft it returns is `preview`, with a sentence that says the requirement is not
approved yet. A check that returns a gap, or that throws, is shown as one `preview` draft that
gives the reason, so an unapproved requirement cannot hold a run at `not_covered` either. A
thrown provider keeps the partial drafts that were already `preview`. This is done where the
providers are built (`src/intake/requirement-approval.ts`), not in the gate: the gate already
ignores `preview`. Two gaps still apply to an unapproved requirement, because they say nothing
checked it: a surface that matches no known screen (above), and a capability the run did not
grant. Approving a requirement is a change to a guarded file, so it needs owner review.

### 13.1 Design checks: name, heading, landmark, focus order, target size

These five kinds find an element the way a screen reader user does: by role and accessible name.
A requirement never holds a CSS selector. The roles are `button`, `link`, `heading`, `img`,
`textbox`, `checkbox`, `menuitem`, `tab`, and the landmark roles `main`, `navigation`, `banner`,
`contentinfo`, `complementary`, `region`, `search`, and `form`.

```yaml
  - id: users-refresh-name
    kind: name
    surface: users
    description: The icon button is named "Refresh", as in the design.
    approved: true
    assertion: { type: name, target: { role: button, name: Refresh } }
    source: { tool: figma, file: AbC123, node: "2:7", version: "4242" }
```

The other assertions are `{ type: heading, name, level }` with a level from 1 to 6;
`{ type: landmark, role, name? }`; `{ type: focus-order, sequence: [name, ...] }` with 2 to 200
names; and `{ type: target-size, target: { role, name }, minCssPx }` with a size from 2 to 200
(the hit test needs a box at least 2 pixels on each side, see below). Names are stored the way
the browser reports an accessible name: each run of ASCII white space is one space, with none at
either end, and they are compared with the page's names the same way, so "Create  user" matches
"Create user". Case and every other character must match. The
loader refuses, as `approval_required`, an empty name, a
heading level that is not a whole number from 1 to 6, a focus order that repeats a name, an
unknown role, an unknown field, and a `source` whose file key, node id, or version does not fit
its grammar.

**How the element is found.** For each role usabl queries a fixed CSS list of the elements that
can have it (for a button: `button`, `[role~="button"]`, button-type inputs, and so on). A role
attribute is matched by token, because the browser uses the first role token it knows, so
`role="button menuitem"` is a candidate. usabl reads each candidate's role and computed name from
Chromium's accessibility tree, and keeps the ones whose role matches and whose name equals the
requirement's name once white space is collapsed on both: each run of ASCII white space (tab, line
feed, form feed, carriage return, space) is one space, and none is left at either end. Any other
character, a no-break space too, is part of the name. The focus order check reads names by the
same rule. It then compares how many candidates the page has in all,
inside open shadow roots and in every frame too, with how many it read. Last, it counts the nodes
of the page's whole accessibility tree that are not ignored and have the role and the name. The
browser builds that tree from every role source, so it also sees an element in a closed shadow
root, a role set by script through ElementInternals, and a candidate whose own read came back
empty. When the tree has two or more, the answer is more than one match. When its count differs
from the document search, the tree has more than 20000 nodes, or the browser's answer holds no list
of nodes (the field is missing or is not a list), usabl cannot tell. The search
gives one of five answers: one match, no match, more than one match, some candidates out of reach,
or cannot tell. Only "one match" is used as the element. Two matches is never resolved by picking
the first: a wrong guess is reported as unknown, never as a finding or a pass. A landmark
requirement with no name that the document search does not find is unknown, not missing, when the
tree has a landmark of that role or has more than 20000 nodes. The tree does not cover child
frames; the frame count above does. Known limit: an element in a closed shadow root inside a child
frame is seen by neither count. The frame count reads only open shadow roots, and the tree covers
only the main frame. So on a page with child frames, a second match there goes unseen, and the one
match usabl reads can count as the only one.

**How the tree is read.** The design checks read the whole tree with one
`Accessibility.getFullAXTree` call. The read has no time limit and no timer, so no clock decides a
design check. Its only bound is the node count: a tree with more than 20000 nodes is not read, and
each check that needs it is needs review with a reason that names the limit. An answer with no
list of nodes is not read as a tree with no nodes: it is unreadable, and each check that needs it
is needs review with a reason that says so. A read that never returns is bounded by nothing in
usabl. In CI, the job's own time limit ends it (a workflow that `usabl install --ci` writes gives
the judge 60 minutes and the history scan 90 minutes unless a repository variable sets another
limit), and GitHub cancels the job, so the required check is not green.
In the Stop hook, usabl's own deadline ends it before the agent's hook timeout, and the stop
blocks once as out of time (section 11.2, Stop time). It never reads as a pass.
Measured in Chromium,
the largest fixture page returns 172 nodes, and the `usabl-app` screens measured for the silent
change rule return 179 to 300. The read keeps every node that has a DOM node and every name as
the browser gives it, with none of the silent change rule's field rule: a node inside an
editable field is kept, and a node that holds a field keeps a name built from its contents. The
design checks only count these names and test whether one is empty, and none of them reaches a
draft, whose element is read with the document search. A name left out would let a second
element with the design's name drop out of the count, so the check would read one match. An
element inside an editable region counts as the browser exposes it: Chromium gives a heading
inside a `contenteditable` region, or inside a `role="textbox"` region, its role, name, and level,
so a design check can pass on it. Some screen readers treat an editable region as one field in
browse mode, the `role="textbox"` case most of all, and may not stop at that heading. No design
check proves screen reader navigation for any element, and this one does not either. It
reads no sort state, which no design check uses. It is read once per page state: every design
check on a screen shares one read. The focus order check, which presses Tab, and the target size
check, which scrolls, each drop it when they end, so the next check reads the page again. The silent change rule keeps its own read, with its
500 ms and 5000 node budget.

**What each check reports.** A check that passes returns no draft. Each failure and each unknown
is one draft with rule `intake:<id>`, a layer per kind (`intake-name`, `intake-heading`,
`intake-landmark`, `intake-focus-order`, `intake-target-size`), and the screen as its element.

| Kind | Fails (`confidence: 'fail'`) | Unknown (`confidence: 'unverified'`, needs review) |
|---|---|---|
| `name` | No element has that role and name, and none has it once all white space is collapsed | More than one does, a candidate is out of reach, usabl cannot tell, or no element has the name but one has it once all white space is collapsed (the reason names the character and where it is) |
| `heading` | No heading has that name, and none has it once all white space is collapsed, or it has another level, or no heading has the name and every heading that has it once all white space is collapsed has another level | More than one does, a candidate is out of reach, usabl cannot tell, its level cannot be read, or no heading has the name but one has it once all white space is collapsed, at the design's level or at a level it cannot read |
| `landmark` | No landmark of that role (and name, when given, and none has that name once all white space is collapsed) | A named landmark matches more than once, a candidate is out of reach, usabl cannot tell, or no landmark has the name but one has it once all white space is collapsed; with no name, none is found and a candidate is out of reach, the tree has one, or the tree has more than 20000 nodes |
| `focus-order` | In a walk whose end was confirmed: a name is never reached, and no stop that no other name took has it once all white space is collapsed, or no choice of stops reaches the names in order | A stop cannot be read, the walk hits its cap of 200 stops, or the walk was cut short; or the rest of the check passes and a name is on more than one stop, or a name is never reached but a stop has it once all white space is collapsed |
| `target-size` | The element is smaller than the size in either direction | No element, more than one, a candidate is out of reach, usabl cannot tell, its size cannot be read, or it has a shape usabl does not measure (below) |

A missing element is unknown for `target-size`, not a failure, because the check is about size and
the size of nothing cannot be measured. The `name` check reports the same missing element as a
failure, with one exception, which the `heading`, named `landmark`, and `focus-order` checks share.
When no element or focus stop has the name, but one has it once white space of any kind is
collapsed and trimmed on both sides, the check is needs review, never a failure, because a person
looking at the page sees the name the design gives. The reason names the character and where it
sits, for example: a button on this screen is named "Refresh" followed by a no-break space. One
list in `src/primitives/hidden-white-space.ts` says which characters count: every character the
JavaScript `\s` class matches, plus the zero width space (U+200B) and the word joiner (U+2060),
which `\s` does not match. The zero width ones (those two and U+FEFF) are removed for this
comparison, and every other run is read as one space. This rule never makes a name match.

The rule only stands in for the name. The rest of each check still runs, so a hidden white space
never hides a failure elsewhere. A heading that has the name once white space is collapsed still
fails when its level differs, because the check fails whichever heading the design means. In the
focus order check, each such stop is a tentative position for its name. A stop already matched
exactly to another name is never one, so one control never stands for two names. A name with no
stop at all fails as never reached, and when no choice of stops gives the design's order, the order
fails. A name on more than one stop is the same: each of its stops is a possible position, so a
name that is on two stops never hides another name that focus never reaches. The result is needs
review only when every other part of the check passes. The reason then names every open question,
in design order: each design name on more than one stop, with how many stops it is on, and each
design name that only a near stop matches, with the stops that could be it. Each list holds at most
15 names, with at most 3 near stops for each name, and says how many it left out. The evidence keeps
the counts: `sameButForWhiteSpace` is the number of distinct near stops (a stop near two design
names counts once), and `nearDesignNames` the number of design names they stand for.

The focus order check presses Tab from the top of the page and uses the keyboard walk's end rule,
from the same code (`src/providers/keyboard-walk/walk-end.ts`). When focus reaches the body, it
presses Tab once more. The walk is complete only when that Tab lands on a stop it already walked,
matched by element when the browser gives a node id for both and by path otherwise, or stays on the
body when no stop was walked. Then focus goes back to the body. A walk that ends any other way was
cut short, and the check is unknown, never a failure: a handler that blurs a control or stops Tab
(the extra Tab lands on a new control, or focus stays on the body), and focus that comes back to a
stop it already walked without passing the body (a focus trap, or a list that rendered again with
no node id to tell the elements apart). With node ids, a new element at a walked path is a new stop,
and the walk goes on. The check needs the page as it loaded: it is skipped as a gap if a check that
changes the page ran first, the same as the keyboard walk. The target size check reads the
element's laid-out border box with `getBoundingClientRect` in an isolated world, and compares the
size as read; the message shows it to one decimal, rounded down, so 23.95 reads as 23.9 and never
as 24. It measures only the border box of an element laid out in one box, when none of the
shapes below holds. Each of them is unknown (needs review, with the reason), never a pass, because
the box it reads can be larger than the area a pointer can hit:

- the element is laid out in more than one box, such as an inline link that wraps onto two lines
  (`getClientRects` gives more than one);
- the element, or an element above it, has a transform that rotates or skews it, or a `rotate`
  value: a computed `transform` matrix with a nonzero `b` or `c`, a `matrix3d` that is not a 2D
  scale and translate, or one usabl cannot parse. A translate, a scale, or both is measured;
- the element, or an element above it, has a `clip-path`, a `clip`, or a mask image;
- an element above it has overflow other than visible on an axis (hidden, clip, auto, scroll, or
  overlay), or a `contain` value that holds paint, and the element reaches past that element's
  padding box on that axis, so only part of it can be on screen at once. On the root and the
  body, only hidden and clip count, because their scrolling is the viewport's. The padding box is
  read in the same units as the element's box: its layout sizes (`clientLeft`, `clientWidth`, and
  the rest) are scaled by the ratio of the element above's box on screen to its layout box
  (`offsetWidth`, `offsetHeight`), so a scale on that element or above it moves the clip edge with
  the box. When that ratio cannot be read, as for a layout size of 0, the axis counts as clipped;
- the element, or an element above it, is fixed or sticky, and the element reaches past the
  viewport;
- the walk up passes 512 elements;
- bringing the control fully into view needs a scroll of an element above whose overflow is
  hidden or clip on that axis, or of the window while the root or the body hides overflow on that
  axis. A person cannot make that scroll, so what it shows is not what a pointer user meets. This
  counts as the overflow limit. Before the hit test, usabl first scrolls with `nearest`, which moves
  a box only when the control is not fully inside its scrollport, and judges only that scroll; the
  centered scroll after it is not judged, so a fully visible control that is not centered in such
  a box, as in a carousel, is not counted. Each overflow value is read before any scroll, and a
  value usabl does not know counts as hidden;
- the hit test misses (below);
- the box read again after the scroll into view differs from the first read in width or height by
  more than 0.01 pixels, so the size that was measured may not be the size a person meets, for
  example under a scroll-driven animation.

The walk up follows the flat tree, through slots and out of shadow roots, and skips inline
elements and elements with no box for overflow. A fixed element that escapes an ancestor that
clips is still read as clipped, which only ever asks for review. The box read and the check share
one list of limit names (`src/primitives/box-limits.ts`), and the check asks for review whenever
the read names any limit, even one it has no words for.

The list above cannot name every shape, so a pass also needs a hit test, read last in the same
browser function. usabl scrolls the control into view (centered, with instant scrolling), then
puts every box, and the window, back where it was on each axis a person cannot scroll (overflow
hidden or clip, or a value usabl cannot read), so the points are read only at a position a person
can bring the control to. It reads the box again, and asks `document.elementFromPoint` what is
at five points: the center, and the middle of each edge, 1 CSS pixel in. Edge middles are used,
not corners, so a round or
pill-shaped control is not flagged. A box under 2 CSS pixels on either side cannot hold these
points, and a box with no area has no point inside it, so the hit test does not run on such a box
and adds no limit. The size compare then fails it, because no requirement with a minimum under 2
loads. A point is a hit only when the answer is the control or an
element inside it; an answer of null, outside the viewport, is a miss. Any miss is needs review,
with the reason that part of the control's box cannot be hit: something clips it or covers it, it
does not take pointer events, or it is partly off the page. The real-browser tests in
`test/intake/roles.real.integration.test.ts` hold that each of these is needs review, with a box
large enough to pass: a clipping element that is itself scaled, or sits inside a scaled element
(the overflow limit names both too, since its clip edge is read in scaled units);
`content-visibility: auto` on a short element above; a control
partly left of the page; `pointer-events: none`; and a control half covered by another element.
They also hold that a button below a scaled box that hides its overflow, shown only by the read's
own scroll, is needs review, and that a plain button, a round one, one in a box that scrolls
without cutting it off, and one far down a long page still pass. A button past the bottom of a box
that scrolls is needs review already, through the overflow limit read before the scroll. Before
the function returns, it puts back the scroll position of the window and of each element on the
walk up whose position changed. It has no timer and does not wait. The size it reports is the
first read, before the scroll. A pass proves that the box is large enough and that these five
points land on the control. A cover or clip anywhere else, at a corner or between the points, is
not seen, so such a control can still pass. The check does not measure the spacing between
targets. A target size check drops the design checks' shared tree read when it ends, as the focus
order check does, because page script can answer its scroll by changing the page. This narrows
the window for a stale read; it does not remove it. The page's `scroll` handler runs at the next
frame, and the next design check's tree read can start before that, so a change the handler
makes can still be missed. usabl does not wait for it, because nothing that reaches the gate may
depend on timing.

The check measures the control alone: a label that makes the real target larger, such as the
label of a checkbox, is not counted, so a small checkbox can fail although its real target is
larger. The importer drafts target size checks for buttons only.

These checks cover the sizes, names, and order that a design states. They do not check every
control on the page. axe's own `target-size` rule is a separate question: it runs in the docs
profile, and it does not run in the app profile (see the WCAG table, 2.5.8).

### 13.2 Design input from Figma

`usabl import figma <file key> --frame <Frame name>=<surface id> [--frame ...] --out <file>
[--owner <name>] [--min-target <css px>]` reads one Figma file with `GET /v1/files/<key>` and
writes a new requirements file. It reads accessibility annotation stamps: component instances
whose component name ends in "Stamp" or "Details", placed over the design element they describe. A
stamp is linked to the element whose own area it covers most, preferring text, with ties broken by
document order. The element's text is the accessible name, except for a Button stamp, whose name
comes from the Button Details card with the same note number.

- A Heading stamp with level h1 to h6 gives a `heading` requirement.
- A Landmark stamp gives a `landmark` requirement.
- A Button stamp with a Button Details card gives a `name` requirement, and, with `--min-target`, a
  `target-size` requirement at that size.
- Two or more Ordering stamps, each with its own whole number and its own name, give one
  `focus-order` requirement per frame.

Every note it cannot turn into a check is printed with the reason and left out of the file: a speech
note, an image stamp, any other kind of kit note, a Dev Mode note, a relative heading level, an
ordering stamp with no number, a card that matches no stamp, a card whose name is a slot, a name
that is empty, longer than 200 characters, or that the scrubber would change. Nothing is dropped
without a line.

Each requirement is written with `approved: false`, an id `figma-<surface>-<kind>-<n>`, the
`--owner` value, and a `source` with the file key, the stamp's node id, and the file version. The
command checks that the text it is about to write loads through the normal loader with every
requirement unapproved, and writes it with an exclusive create, so it never overwrites a file. It
refuses an unknown option, a frame given twice, a frame the file does not have, and an id a
surface cannot have, before it writes anything. It exits 0 when it wrote the file and 2 otherwise.
Both commands read an answer from Figma up to 256 MiB; an answer that states or reaches a larger
size is a fetch failure that says so. The cap bounds the size of the answer, not peak memory:
reading, joining, decoding, and parsing one answer under the cap can need several times its size.
Each list and map in the answer has a size limit too: `components`, `componentSets`, and the
`componentProperties` of one node hold at most 100,000 entries each, the `children` of one node
at most 100,000 nodes, and the `annotations` of one node at most 1,000 notes. An answer past a
limit is refused on its size, before any entry is read, and the failure names the limit, such as
`Figma returned a file usabl cannot read: components can list at most 100,000 entries.` A file
that `usabl import figma` drafts must load like any other, so it holds at most 1,000
requirements and 128 KiB, about 330 drafted requirements; import the frames of a larger design
into more than one file. A draft over 128 KiB is not written, and the command says so. One frame
that drafts more than about 330 requirements cannot be imported yet.

`usabl drift design` loads the requirements, keeps the approved ones that have a `source`, and reads
the current version of each of their files, once per file, in sorted order. It lists the
requirements whose recorded version differs from the current one, grouped by file and recorded
version, and says when a requirement's node is no longer in the file. Unapproved drafts are left
out. With no `requirements` path in the config, it says no requirements folder is configured and
exits 0 without a network call. It exits 0 with no drift, 1 with drift, and 2 when it could not check: a missing token, a
refused address, any fetch failure, or a file it has no version for. Exit 2 always says "Design
drift was not checked." and never reads as no drift. It compares whole-file versions, so a change
anywhere in a file lists every approved requirement drafted from that version.

Both commands read the token from `FIGMA_TOKEN` only, never print it, and send it only in the
`X-Figma-Token` header to `https://api.figma.com`, or to `FIGMA_API_BASE` when that is https or
loopback http. They do not follow redirects. Both are loaded by a dynamic import inside their own
command, and a test pins that no check, gate, or hook entry point can reach their code
(threat model, Threat 18).

A component property can be a slot, whose value is an id object, not text. The reader accepts a
file that uses one, and a slot property never reads as text. A Button Details card whose
Accessible Name is a slot, or is empty, is listed with the reason. When no other card with its note
number has a name usabl can read, the Button stamp with that number is listed too, and so is an
Ordering stamp on the same element: the layer text is never used in place of the name the card
was meant to give. When a readable card and an unreadable card share a note number, which name the
designer meant is a guess, so no requirement is drafted from either: both cards are listed, and so
are the Button stamp with that number and an Ordering stamp on the same element, whichever card
comes first in the layers.

A name is copied from design text after the characters that make a display lie are removed, and
with the white space rule the page match uses: each run of ASCII white space is one space, with
none at either end. A no-break space stays where it is, as the page keeps it. Text that is only
white space, of any kind, is no name.

This was tested end to end with a mock file written by hand to match Figma's published file
format; not yet run on a real design file. The local Figma types are written the same way, and
nothing in the repository checks them against Figma's own package yet.

### Requirement ids are waiver identities

A requirement id becomes the rule `intake:<id>`, and a waiver matches on that rule plus the
surface. Two requirements that share an id therefore share a rule, and one waiver would cover
a requirement its author never saw. The loader refuses a repeated id across every requirement
file at once, since each file can be valid on its own, and names both files and both list
positions. A requirement id, and the surface it names, follow the same character grammar as a
surface id (section 22). A refused character is reported by position and code point, never
printed back. Either failure is `approval_required`, returned from the loader rather than
thrown, and every reason the loader returns is scrubbed before it leaves, including the file
path, because it can carry file bytes. A YAML syntax error names the file, the line, and the
parser's problem, such as `intake YAML is invalid at line 5: unexpected end of the stream within
a flow collection`. The parser's own message is never used, because it quotes the source line,
and a problem that carries source text after its fixed wording, such as an alias name, is cut
before that text.

Any loader failure stops every scan, and the run shows the loader's reason as a `not-covered`
coverage gap whose ref is the refused file, or the configured root when the loader named none.
So a broken requirements file is visible on every surface. When a UI file changed, the
accessibility half of the Result reads `not_covered` rather than `verified`, because no screen
was scanned.

---

## 14. Reports (accessible docs output)

`usabl docs` generates a report from a run. It can produce output even when
the run has no run record. Use `usabl check` to assess a change, including
changes to documentation pages listed in `usabl.docs.json`.

### What it generates

- **Alt-text manifest.** Content requirements supply the text and approval
  state. For screens without those requirements, usabl can draft entries
  from images it found. A page-derived entry always remains a draft.
  Coverage of a screen alone cannot prove the text matched one selector.
- **Announcement snippets.** Each entry contains the tokens recorded at a
  keyboard stop. These are previews generated from browser observations.
- **Keyboard paths.** Each path records the order of the stops, the elements
  and the observations at those stops.

### Drafts and approvals

The report can contain both draft and approved entries. A person reviews
content requirements before marking them approved. The transcript entries
remain drafts. An evidence reference on a keyboard stop links it to a
covered screen in a passing run. It cannot establish what a particular
screen reader spoke.

### Bound to evidence

An artifact can link to a run record through `boundToReceipt`.
If the report links to a run record, the `sourceTree` field identifies the source
files that run record covers. Otherwise it identifies the files `usabl docs`
read before the run. A report is marked stale wherever it is listed or read
against a tree other than its own, and also when it records no tree or the current tree cannot
be read: the artifact gets `stale: true` and a `staleReason` that names both trees and says to
run `usabl docs` again. `usabl docs` reads the tree before and after the run, so a file saved
while the scan ran marks the report stale in its JSON and on its `--html` page, with or without
a run record. A run whose files changed during the scan is not covered and saves no run record, so
the report records the tree read before, and the tree read after differs from it. A run record
binds the tree the run read before it planned. If that differs from the tree `usabl docs` read
before the run, the report also records the earlier tree in `startTree`, and a report whose two
trees differ is stale against every tree, the run record's tree included. On the page a stale
card reads "Out of date", never "Evidence recorded", and the overview counts the stale cards. A report
saved earlier and read again is checked with `markStaleDocArtifacts(artifacts, currentTree)`
from `usabl/docs`. All of these use one check, `markStale` in `src/docs/evidence-binding.ts`.
No usabl command reads a saved report back; a static HTML page saved to disk cannot mark
itself, so regenerate a page before publishing it.

The tree is the tree id of the bytes on disk (`writeTree` in `src/deps/git.ts`, the same function
the run record uses; the working tree walk in section 8). So staged, unstaged, and untracked edits all
change it. A caller of `markStaleDocArtifacts` can compute `currentTree` with git: build a
temporary index from `git read-tree HEAD`, run `git add -A` into it, and run `git write-tree`,
with `GIT_INDEX_FILE` set to a temporary file for all three commands. That recipe gives the same
id only in a repository where git changes no bytes as it adds them: no LFS or other filter, no
line ending rule, and no `ident` or `working-tree-encoding` attribute. In any other repository
every report reads as stale. A plain `git write-tree` reads the real index, and `HEAD^{tree}`
leaves out every edit not committed, so with a dirty work tree either gives another tree and every
report reads as stale. Each fails safe, but no report ever reads as current. The walk skips files
git ignores, so an edit to an ignored file, such as a generated asset the app serves, does not
change the tree and does not mark a report stale.

### How to run it

`usabl docs` runs checks and prints an `{ artifacts: [...] }` JSON envelope on
stdout, or, with `--html`, renders the same artifacts as one accessible, self-contained
HTML page. It is a generator, not a gate: it always exits 0 and never mints a verdict.
Announcement snippets and keyboard paths come from the run transcript; the alt-text
manifest comes from configured content requirements or the images on a
page. Surfaces the run did not verify
carry no `evidenceRef`, so unverified state cannot masquerade as proof. The same
projection is available to library callers as `projectDocs` and `collectDocArtifacts`
from the `usabl/docs` export.

By default `usabl docs` documents the surfaces the working-tree change touched, the same
scope `usabl check` uses, so a clean tree yields an empty `artifacts` list. `usabl docs
--all` documents every in-scope surface instead. It plans the run from every file the
`uiFileGlobs` match, every file a surface names, and every source of a docs page, so every
screen the planners can reach is scanned, whatever git status says. Nothing else about
coverage changes: a file no screen owns is still a coverage gap, and that gap still stops
the run from minting a run record. It is still a generator. It exits 0, mints no verdict of
its own, and takes every honesty state from run record binding, exactly as the per-change
mode does. In practice that means `--all` saves no run record in most apps: one UI file that no
route or surface reaches, such as a shared layout imported through an alias usabl cannot
follow, is a coverage gap, so every card reads as an observation. Map those files, as the gap
reasons say, to get bound cards.

When no content requirement covers a scanned screen, the alt-text manifest for that
screen is drafted from the page instead. The docs run reads each image on the screen
(`img`, `role="img"`, `role="image"`, and `input type="image"`) and its accessible name
and role from the accessibility tree. Gating runs never read them. Each entry is the
image's element path and the text it has now. An image with no name reads `Marked
decorative on the page.` when its own `alt` is empty or its role is `none` or
`presentation`, and `No text alternative on the page.` otherwise. An `input type="image"`
with no `aria-labelledby`, `aria-label`, `alt`, `value`, or `title` gets a name from the
browser, "Submit" in English. That name is not text the page wrote, so it is drafted as
`No text alternative on the page.`, read from the attributes and never from the name, so the
browser's language does not change it.
That text is untrusted page text. It passes the published scrub, which also drops the query and
the fragment of any URL the page repeats, element paths included. Each string is cut to a fixed
number of characters, never inside a character, and marked `(shortened)` when cut, and at most
200 images are listed per screen, with one more entry that counts the rest. Every drafted entry
has `origin: 'page'` and `status: 'draft'`, and never an `evidenceRef`. The manifest itself
carries `origin: 'page'` too, so a screen that showed no images still reads as drafted from the
page, and its card says the page showed no images. It never becomes a check, a
requirement, or an approval. The HTML page labels such a card "Drafted from the page" and
says a person must review every entry. A screen that has content requirements keeps the
manifest built from them, and a screen whose images could not be read, or that usabl did
not see, gets no drafted manifest.

### Not v1

- Full VPAT automation.
- Auto-merge doc PRs without review.
- Real-time sync to a docs portal.

---

## 15. Proposed checks

These are ideas for additional checks. Section 13.1 describes the target size
check that already runs for approved design requirements. The proposal here
would measure interactive elements without a written requirement.

A provider can return `Draft[]` or a `ProviderOutput` with additional evidence.
The gate uses `evidenceClass` to decide which findings can block a change.

### Sketches

| Check | Layer name | What it does | Page capability used |
|---|---|---|---|
| Text resize | `resize` | Set viewport to 320px width or zoom to 200%, assert no content loss or overlap | `setViewport`, `setZoom`, `screenshot` |
| Target size | `target-size` | Measure interactive element bounding boxes, flag anything below 24x24 CSS px | `getComputedStyle`, `queryAll` |
| Visible focus | `focus-indicator` | Tab through; at each stop compare focused vs unfocused outline/box-shadow/border | `tab`, `getComputedStyle` |
| Consistent navigation | `nav-consistency` | Compare navigation landmarks across surfaces, flag structural differences | `axAt` across multiple pages |
| Captions | `media-captions` | Find video/audio elements, assert track[kind=captions] present | `queryAll` |
| Reduced motion | `motion` | Enable prefers-reduced-motion; flag elements with active animation/transition | `setReducedMotion`, `getComputedStyle` |

---

## 16. Advisory lane

Findings with `evidenceClass: 'model-judgment'` or `'preview'` are advisory: they are surfaced
but never block. These sources make `preview` findings:

- the voice lane, unless a team promotes the obligation class (section 7.5);
- the silent change rule, always;
- the optional engines, Deque and Evinced, whose findings are all `preview` in this release
  (section 7.7);
- a requirement no person has approved yet: its checks, and the one finding that says it could
  not be checked (`src/intake/requirement-approval.ts`).

Nothing in usabl makes a `model-judgment` finding yet; one can only arrive in a Result document
that usabl reads. None of these checks is approved to block a run. The shared predicate
`isAdvisoryFinding` in `src/output/disclosure.ts` names them. It picks the group a
finding is shown in and nothing else: whether a finding blocks still comes from
`isBlockingBarrier`, which is false for every advisory finding. A promoted voice finding is
`deterministic`, so every surface shows it as blocking, in the blocking group.

### How they appear

Every surface shows advisory findings in a group of their own, never beside the findings that
block and never beside recorded debt, which the gate accepted after a check that can block. The
group is named "Advisory (non-gating)" and carries the same note everywhere: "usabl does not block
on these. They come from checks that are not approved to block a run. usabl has not confirmed
them as accessibility barriers." The last two sentences are worded to be true for every source
above. Some advisory findings are definite failures, such as a Deque or Evinced violation or a
failing check in a requirement a person wrote, so the note never says they are not accessibility
barriers. It says usabl has not confirmed them.
A voice finding carries page text, so each surface seals it exactly as it seals any other finding.
With no advisory finding in a Result, every surface prints what it printed before this group
existed.

- **Overlay:** a third group, "Advisory (non-gating)", after the blocking group, the recorded
  group, and the floor notices, with the note under its heading. The header names the advisory
  findings on the current screen in their own sentence, and the badge counts them as "advisory
  findings", never as recorded. A row's fix is headed "A possible fix". On the list of other
  screens, each screen with advisory findings has a chip that counts them, and the lead sentence
  on a passing run no longer calls them recorded.
- **PR comment:** grouped under `### Advisory (non-gating)` below the gating sections, with the
  note in italics under the heading when the section holds a finding. Near the size bound there
  are two cases. When the rest of the comment fits as it is, the items outside the section are
  cut as they were for the same Result before advisory findings carried the note:
  announcements, disclosed notes, and excluded files, in that order, as many as went then. The
  cut never goes on to recorded debt or anything above it, and if those cuts cannot bring the
  comment under the bound, nothing outside the section is cut. The section then takes the room
  that is left: all of the advisory findings when they fit, else as many from the front as fit
  and a line that counts the rest. The note shows while at least one of them shows and is not
  counted as an item. When none fits, the section is its heading and that line; when those two
  lines do not fit either, the section is left out whole. When nothing outside the section was
  cut, the note under the verdict is not printed; when something was, it counts the advisory
  findings left out with every other item. When the rest does not fit as it is, every advisory
  finding is left out first, as the lowest tier, and the cut goes on through the other tiers in
  order. The section is then its heading and the line that counts them, and the note under the
  verdict counts them with every other item left out. The cut then reaches each later tier at the
  same point as when advisory findings were cut after announcements, notes, and excluded files,
  so a gating finding keeps its line and its frame wherever it kept them then. The heading never
  shows alone. At a limit far below the real one, where the comment is over even with everything
  cut, the section is left out whole and the note under the verdict still counts its findings.
  The conformance line counts advisory findings by class, as it always did.
- **CLI:** `advisory (non-gating): N finding(s)` after the blocking and recorded groups and the
  floor lines, then the note, one sentence per line, then each finding printed and bounded like
  any other, with its fix labelled `possible fix`. At most 20 are named; the rest are counted, and
  `usabl check --json` lists every one. The verdict line and the exit code do not change.
- **Stop hook:** a block message lists the advisory findings after the blocking list, under a
  scaffold line with the heading, the note, and "They are not part of the next step.", one group
  per rule within the noise budget. Each headline names the number, the class, the status, and
  the severity; the rule, the screen, and what a user experiences go inside the untrusted frame,
  under labels that start with "advisory", so none reads as a piece of a numbered accessibility
  barrier.
  The message is first fitted to its budget without the advisory groups, so the blocking part
  is exactly what it would be with no advisory finding. Advisory groups take only the room left:
  all of them when they fit, else as many as fit, and the closing note counts the rest. A
  message already shortened shows none of them. When not even the note's mention of them fits,
  the message is the blocking message alone. Advisory findings alone never make the hook block
  and never ask the agent to keep working: the decision comes from the verdict, which they
  cannot move. Two allows carry one line after the decision when the run had advisory findings:
  the allow that follows the verdict, and the continuation let through after accepted debt
  drift. The line reads "Advisory (non-gating): usabl also reported N findings from checks that
  are not approved to block a run. usabl does not block on these. Run usabl check to see them."
  (with the check the stop names). In Claude Code and Codex it reaches the person through
  `systemMessage`; the agent does not see it. In Cursor it goes to the hook output log only, as
  every allow notice does, because Cursor's stop answer has no field for the person and a
  `followup_message` would make the agent keep working. Other allows carry no such line, even
  after a run that reached a result. A stored run record allow scans nothing. The continuation let
  through after a guard failure stops before the run, so there is no result to count. The
  fail-open allow after a hook error does not carry it, and that includes an error after the
  run, such as a run record that could not be written. When the stop refused to read a path because
  it is not a regular file, that refusal replaces the allow and its notices.
- **Gate:** explicitly excluded from verdict computation.

### Sketches

| Check | What it does | Why model-judgment |
|---|---|---|
| Plain language | Assess reading level of user-facing text | Meaning is subjective |
| Alt-text quality | Judge whether alt text is descriptive enough | Quality vs presence |
| Link text clarity | Flag "click here" or vague link labels | Context-dependent |
| Heading quality | Assess whether headings describe content | Semantic judgment |
| Error message clarity | Judge whether errors help the user | Intent-dependent |

### A person decides

Advisory findings are presented as suggestions. The developer (or a reviewer) decides
whether to act on them. They are never written to the evidence floor. They do not
appear in run records. They cannot produce waivers (there is nothing to waive; they are
not blocking).

---

## 17. Security controls

### Must ship

1. CODEOWNERS on every guarded path and the workflow. Branch protection or a ruleset
   that requires the `usabl-required` check (in place on this repository).
2. Config-guards-itself (integrity check before reading contents).
3. CI reads policy from trusted ref, refuses without base ref.
4. Run record binding (four bindings, run record store excluded from version control).
5. `neutralize()` on all page-derived text at every egress.
6. Localhost-only binds by default.
7. Pinned scanner versions; unreadable version degrades to `not_covered`.
8. Sticky-comment bot-author filter and NUL-delimited git plumbing.
9. Untrusted-data framing on every surface a model reads. The stop hook and the
   self-check print every value the Result carries inside one untrusted frame or
   type-check it first (section 11.2), and an MCP wrapper must do the same when it
   ships. `neutralize()` at every egress.
10. Requirement files (design intake) added to the guarded set.
11. The scan browser, and the browser `usabl session` opens, start with Chromium's sandbox.
    Without one, the command says so, or refuses with exit 4 when `browserSandbox` is `"require"`
    (section 22, threat model Threat 14).

### What the scrub reads

`src/surfaces/scrub.ts` removes, from every string that leaves usabl: values under a credential
key (`token=`, `password: "..."`, `Authorization: Bearer ...`, `storageState`), JWTs, the userinfo
of an address, and GitHub tokens by their prefix. A quoted password or secret value runs to its
first quote that no backslash escapes, and with no closing quote on its line, to the end of the
line. A URL parameter whose name holds a long credential word (`token`, `session`, `secret`,
`password`, `passwd`, `apikey`, `signature`, `credential`) loses its value, read the way the
baseline refusal reads names (`src/primitives/credential-query.ts`): after `?`, `&`, `#`, or `;`,
after percent decoding, and with `=`, `\=`, or `/` after the name, so `orders?token%3D<value>`,
`app;jsessionid=<value>`, and `orders?api_key/<value>` lose the value. Only the first 1,024
characters after a mark are read for the name. Each new rule removes some ordinary text too, and
the threat model lists examples of each; the word is found anywhere in a name, so
`?secretary=bob` loses its value as well. The overlay receives a screen URL and a coverage gap ref
scrubbed, so `?session=demo` reaches it as `?session=[REDACTED]` while the live page still holds
the value. It reads each `[REDACTED]` in a URL-shaped ref or screen URL as one run of characters
other than `&` and `#`, and matches the rest exactly, so the gap is still shown on that screen. A
literal match takes priority. If several marked paths match, the one with the most literal characters wins.
When an affected URL names a matching query or fragment, the overlay uses it to distinguish screens.
If none matches, it uses the best pathname. A gap attributed to a different affected URL stays on that screen.

It does not read a credential under an ordinary or short parameter name (`?state=`, `?code=`), in
a path (`/reset/<token>`), in an accessible name or other text with no key word before it, under a
parameter name longer than 1,024 characters, after an escaped separator beyond that limit, or in base64, unless the value has a shape the
patterns know. A text the patterns cannot finish, such as a URL user name of millions of backslash
pairs, is replaced by one fixed note and is never printed in part. Threat 6 in the threat model has
the full list.

### Documented seams

- Cryptographic run record signing via CI OIDC identity.
- Structural identity tier.
- Local tamper-proofing (impossible by design; keep the disclosure).
- MCP mid-task wrapper: optional transport over CLI; adds discoverability and
  prompt-injection surface the Bash path avoids (section 11.5).

---

## 18. Performance

### What the scan waits for

A quiet network cannot show that a scripted app screen is ready. The CLI and
`checkPage` require a `reachedWhen` signal for these screens. A missing signal
leaves a coverage gap. Section 8 explains how to choose a signal.

In the isolated CI check, usabl limits browser requests to allowed origins.
A font, image or analytics request can still load from an allowed origin.

### Proposed optimizations

The design calls for reusing a warm browser with a fresh context per screen,
checking run records before launching a browser, caching results per screen and
running independent screens in parallel. A hook and an overlay in the same
repository could share work. A hook could stop early on a confirmed regression.
A partial scan must never produce a run record.

### Performance targets

These times are targets. Actual scan times depend on the app and the runner.

- Run record hit under 20 ms.
- One warm screen without a cached result under 1.5 seconds.
- All affected screens under 30 seconds for fewer than 10 screens.
- One cold screen in 1 to 4 seconds.
- CI under 3 minutes with the browser binary cached.

### Measurements

- Scrubbing page text: time in proportion to its length on the input shapes measured, through
  every exported function in `src/surfaces/scrub.ts` that takes page text, with no cut to a length.
  This is measured on those shapes, not proven for every input. The dense 1 MB page in
  `test/surfaces/scrub-redaction-time.test.ts` took 0.6 to 0.9 s through `scrubString` on
  2026-12-09, on a shared eight-core machine under a load of 11 to 19. With the quoted value and
  URL parameter shapes added to it later that day, it took 0.8 to 1.8 s under a load of 27 to 30,
  and with runs of escaped marks and of short parameters added on 2026-12-10, 0.8 s under a load
  of 17. The slowest single shape at 1 MB is credential-like parameters back to back, 1.5 to 1.9 s.
  The test holds the growth ratio, a 10 s limit for that page, and the ratio of short parameters at
  1 MB, and runs each timing in a worker thread with a 90 s deadline. The shapes and the functions
  are listed in the threat model, Threat 9, "Credential-dense input".

### Accessibility tree lookups

`Page.axAt` finds the element for a selector with the browser's own document query, which
reaches what `document.querySelector` reaches: the light DOM of the top document, never inside a
shadow root or a frame. The query needs only the document node, so the lookup fetches that node
and its direct children (depth 1, the smallest depth the protocol documents), again on every
lookup, and keeps no node id between lookups. The browser discards node ids when a page replaces
its document, so a kept id could name the wrong element.

Before 0.3.0, each lookup fetched the whole document tree. On one large app, about 45 lookups
accounted for 16 percent of a 55-second scan.

The [Chromium test](../test/deps/selector-lookup.real.integration.test.ts) ran 20 lookups
with each method on a page with 7,206 elements. Both methods found the same elements.
The test converted browser replies and `DOM.setChildNodes` events to JSON and added up
the lengths of the strings. JavaScript measures string length in UTF-16 code units.
The average fell from 1,683,595 to 137,637 code units per lookup. The test did not measure
network traffic.

In a separate timing run on that page, a lookup took about 205 ms before and 29 ms after.
These times came from a shared eight-core machine with a load average of about 11.

---

## 19. Fixture app and oracle

The [sample app at the tested commit](https://github.com/usabl-dev/usabl-app/tree/238f2e6d0f8e88fab66df825a6d032e61ba2d210)
has four screens. The [demo integration test](../test/integration/hero-bug-flip.test.ts)
defines the expected results, also called the test oracle. The
[sample app guide](guides/proof-loop.md) shows how to reproduce the check
using the published package.

In the sample app, `npm run demo:break` edits `src/demo/scenarios.ts`. All four
screens depend on that file. A preview URL by itself leaves the tracked
source unchanged. Run `npm exec --no -- usabl check` after the edit.

### Current demo check

With the demo at `238f2e6`, the broken source gives five blocking findings, the first five
in the historical table below. The three repeated row actions share one preview finding.
The form and the toolbar have two preview findings. Only one has a toolbar role. The
repaired source verifies with no findings and a valid receipt.

### Expected results for 0.3.0

The broken state returned `regression`, exit 1 and no run record. These were the
ten new findings. Several rules can flag the same control.

| Screen | Rule | Count |
|---|---|---|
| Clusters | `pf-focus-into-dialog` | 1 |
| Deployments | `button-name` | 1 |
| Deployments | `keyboard-walk-unnamed-interactive` | 1 |
| Deployments | `pf-icon-button-name` | 1 |
| Deployments | `pf-kebab-expanded-state` | 1 |
| Deployments | `pf-row-action-name-unique` | 3 |
| Deployments | `pf-toolbar-labeled-when-repeated` | 2 |

Overview and Settings had no findings. After `npm run demo:repair`, the same
check returned exit 0 and a run record. The repair keeps the demo
label changed so usabl still has a change to check. Both runs reached all
four screens without coverage gaps.

Compare the affected and scanned screens, gaps, rule names and counts. A
matching total alone can hide a missed rule. These results describe this
fixture and version. Section 25 covers the separate sensitivity catalog.

---

## 20. Build priorities

The original build plan prioritized the gate, run record checks, policy review,
four verdicts, announcement preview, overlay, reports and command-line
self-check. It allowed fewer PatternFly checks if time ran short. The 0.3.0
release includes all eight rules listed in section 7.2.

[The release notes](releases/v0.3.0.md) describe the shipped changes.
Pilot work still includes independent onboarding, manual keyboard and
screen reader testing, adoption on another project, voice calibration and
measuring outcomes. The demo results in section 19 do not settle those
questions.

---

## 21. Honest limits

### What usabl cannot do

- Certify compliance. It supports the work, it does not sign it off.
- Detect seizure-risk flashing. Frame-by-frame signal analysis is a different tool.
- Prove time-based logic (session timeouts, timed interactions).
- Replace a screen-reader user or an accessibility expert.
- Claim "accessible for everyone." It verifies what its checks cover, on the screens
  it checked, and says which is which.

### What it honestly discloses

- The announcement preview is an approximation from the accessibility tree, not a
  screen reader. It is labeled as a preview everywhere.
- CDP does not serialize aria-sort; that one fact is read from the DOM attribute. The
  exception is documented at the read site and disclosed in this document.
- Local enforcement is tamper-evident, not tamper-proof. CI reads policy from the trusted
  base ref, so a pull request cannot change the policy it is judged against; the head code
  it scans is still the pull request's own.
- Discovery reads supported TypeScript paths and Vite aliases. Computed
  imports and routes can still leave gaps. Check the screen map and the
  coverage report. Section 8 lists what the discovery code can infer.
- Identity-weak rules (missing accessible name) use count-based identity because you
  cannot honestly key an unnamed element by name.
- Session pinning is best-effort (stored in a private per-user dir, clearable by the OS
  or by the same user with no message, and skipped with a disclosure when that dir is not
  private).

---

## 22. Config file

This is the [sample app configuration](https://github.com/usabl-dev/usabl-app/blob/238f2e6d0f8e88fab66df825a6d032e61ba2d210/usabl.config.json)
used for the release test in section 19. Each scripted screen has a
`reachedWhen` selector. For your app, run `usabl init` and choose selectors
specific to your screens. The sample's selectors depend on its own markup.

```json
{
  "appBaseUrl": "http://127.0.0.1:5173",
  "uiFileGlobs": [
    "src/App.tsx",
    "src/index.css",
    "src/pages/*.tsx",
    "src/components/DemoControls.tsx",
    "src/components/DemoModal.tsx",
    "src/components/PageHeader.tsx",
    "src/components/StatusBadge.tsx",
    "src/demo/scenarios.ts",
    "src/lib/variant.ts"
  ],
  "discovery": {
    "routerFile": "src/App.tsx",
    "wideBlastGlobs": [
      "src/App.tsx",
      "src/main.tsx",
      "src/**/*.css",
      "index.html",
      "vite.config.ts"
    ]
  },
  "surfaces": [
    {
      "id": "overview",
      "url": "http://127.0.0.1:5173/",
      "reachedWhen": "#environment-title",
      "overridesDiscoveredRoute": true,
      "files": [
        "src/App.tsx",
        "src/index.css",
        "src/pages/Overview.tsx",
        "src/components/DemoControls.tsx",
        "src/components/PageHeader.tsx",
        "src/components/StatusBadge.tsx",
        "src/demo/scenarios.ts"
      ]
    },
    {
      "id": "deployments",
      "url": "http://127.0.0.1:5173/deployments",
      "reachedWhen": "#deployment-search",
      "overridesDiscoveredRoute": true,
      "files": [
        "src/App.tsx",
        "src/index.css",
        "src/pages/Deployments.tsx",
        "src/components/DemoControls.tsx",
        "src/components/PageHeader.tsx",
        "src/components/StatusBadge.tsx",
        "src/demo/scenarios.ts"
      ]
    },
    {
      "id": "clusters",
      "url": "http://127.0.0.1:5173/clusters",
      "reachedWhen": "#cluster-list-title",
      "overridesDiscoveredRoute": true,
      "files": [
        "src/App.tsx",
        "src/index.css",
        "src/pages/Clusters.tsx",
        "src/components/DemoControls.tsx",
        "src/components/DemoModal.tsx",
        "src/components/PageHeader.tsx",
        "src/components/StatusBadge.tsx",
        "src/demo/scenarios.ts",
        "src/lib/variant.ts"
      ]
    },
    {
      "id": "settings",
      "url": "http://127.0.0.1:5173/settings",
      "reachedWhen": "#notification-email",
      "overridesDiscoveredRoute": true,
      "files": [
        "src/App.tsx",
        "src/index.css",
        "src/pages/Settings.tsx",
        "src/components/DemoControls.tsx",
        "src/components/PageHeader.tsx",
        "src/demo/scenarios.ts"
      ]
    }
  ],
  "guardedPaths": [
    "usabl.config.json",
    "usabl.routes.json",
    ".usabl-evidence.json",
    ".usabl-waivers.json",
    ".github/workflows",
    ".github/CODEOWNERS"
  ]
}
```

Each `surfaces[].id` is the key coverage is tracked under. It must be unique across the list
and it must satisfy the one id grammar the product has, which is stated here exactly. The
grammar excludes the empty string, whitespace, invisible characters (control characters, format
characters, lone surrogates, private use, every `Default_Ignorable_Code_Point`, and the assigned
characters that render as blank: U+2800, U+13441, U+13442, and U+16FE4), and it requires
Unicode NFC form. Ids are compared exactly, which is the comparison the planner, the floor, and
the run record already make, so the grammar is what keeps two ids from looking alike rather than
the comparison folding them together. Everything else a font draws is allowed, so a
discovery-derived id such as `users-:id` stays valid. A refused id is reported by index, with
the position and code point of the offending character, because printing an invisible character
back would show nothing.

The grammar does not claim more than it delivers. It refuses whitespace, control and format
characters, surrogates, private use, default-ignorable characters, and the known assigned blank
glyphs; it accepts everything else, including unassigned code points, standalone combining
marks, and cross-script confusables. It does not claim that an accepted id never reorders text:
visible right-to-left letters reorder the run they sit in without any control character, and
they are accepted, because Hebrew and Arabic ids are real ids. It does not claim that every
accepted character has a glyph in every font. Confusables across scripts are accepted, so a
Latin `a` and a Cyrillic `a` are both valid and stay distinct ids: the two never fold into one
entry, each is scanned when a change affects it, and waiver matching is exact, so neither screen
is hidden behind the other. What the grammar does not do here is stop a reader from mistaking one
for the other.
Unassigned code points are accepted, because rejecting them would make an id's validity depend
on which Unicode version the running Node build carries.

The same grammar governs every operator-authored and derived id on the `usabl` command path:
`surfaces[].id`, `usabl.routes.json` `screenId`, the screen id the router fallback derives from a
route path in application source, `usabl.docs.json` `pageId`, requirement ids and the surface a
requirement names (section 13), the keys of `noiseBudget.perSurface` and of
`keyboardWalk.perSurface`, which are screen ids matched against one by exact comparison, and
every id that `usabl init` and `usabl init --docs` derive. An
authored id that fails is refused at parse. A derived id that fails is never minted. At run time
the router fallback sets such a route aside and the planner records it as a `skipped` coverage
gap whenever a wide-blast change would have queued it, so the gate reads it as not covered
rather than as absent. `usabl init` and `usabl init --docs` refuse the whole draft: a written
sidecar takes precedence over router fallback, the planners queue every route or page in the
sidecar or manifest on a wide-blast or shared-file change, and neither records a gap for an
entry that is not there, so a draft written without the refused route or page would let such a
change read as fully checked while that screen is never scanned. The refusal names every
unusable route or page by file (and line, for a route), with the position and code point when a
character was refused and the grammar reason otherwise (an empty id, or one not in NFC form,
which must be normalized), and the fix, never the id or the path it came from, and writes
nothing.

What that covers, and what it does not. The grammar holds for every id these commands actually
derive, and the line in a route refusal is the line of the path the parser read. It says nothing
about a route the parser found but could not read: no id is derived for it, so nothing refuses
it. `usabl init` names it in a `Review:` note with its file and line, and it is absent from the
draft until the operator adds it. What the router reader reads, reports, and still does not see is
listed under the documented limits in section 8.

The boundary, stated exactly. The grammar is also checked on the evidence floor, the waiver
ledger, and the inputs of the two exported functions that take ids, so it holds whichever door a
caller comes through:

- Reading `.usabl-evidence.json` checks `entries[].screenId`. Reading `.usabl-waivers.json`
  checks `waivers[].surface`.
- `gate()` checks `coverage.affected[].screenId`, `drafts[].screenId`,
  `floor.entries[].screenId`, `waivers[].surface`, and every member of `cleanlyScannedScreens`.
  A member of the set is named by its position in the order the set yields it, counting from 0.
- `mintReceipt()` checks `args.checked[]`, `args.applicability[].screenId`, and the id fields of
  the `UsablConfig` it is handed, `surfaces[].id` and the keys of `noiseBudget.perSurface`. A key
  is named by its position, counting from 1, in the order the config parser counts them.

A refusal is an `InputRefusedError`, exported from the package entry. Its `field` is the path of
the refused value with its position, for example `floor.entries[2].screenId`, and its message
names the same path, the grammar's reason, and the position and code point of a refused
character. Neither ever contains the id. On the command path every one of these ids already
passed a reader, so nothing that was accepted before is refused now, with one exception: a floor
entry or waiver whose id the grammar refuses used to be read and match nothing, and now the file
is refused by every command that reads it, because they share one parser. `usabl check` ends as
an unhandled error (exit 4) whose summary names the entry by position. `usabl floor prune`
refuses with exit 4 and writes nothing. `usabl doctor` reports the evidence floor or the waiver
ledger as drifted.
The grammar governs screen and surface ids only. It does not govern rule ids, element keys,
waiver scopes, run record `notCovered` entries (file references), or run record `surfaces` (output
channels).

A blank or repeated id is refused when the config is read. Left in, it would collapse two
screens into one entry: the second screen is dropped from the scan while its changed files
still count as mapped, and the run would report both screens as covered when only one was
ever opened.

### Three sources share one screen id space

Screen ids come from three places: `surfaces[].id` in `usabl.config.json`, `screenId` in
`usabl.routes.json`, and `pageId` in `usabl.docs.json`. App coverage and docs coverage are
concatenated into one run, and downstream the id alone keys floor identity, finding identity,
waiver matching, applicability, and source lookup. Each source already checked itself for
duplicates. Nothing checked across them, so one id could stand for two screens.

That is worse than losing a scan. Two screens under one id collapse to one map entry, so one is
never opened while its changed files still count as mapped. It also lets a floor entry belonging
to one screen absorb a genuinely new barrier on the other, which reads as carried debt and mints
a run record over a real failure.

usabl refuses any id that could stand for more than one screen, checked when coverage is planned,
before the idle return, because a docs page can be scanned in a run where no app file changed.

The router fallback joins the segments of a path with `-`, so two paths can give one id: `/a-b`
and `/a/b` both give `a-b`. Neither route is named. Both are set aside like a route whose derived
id fails the grammar, so a wide-blast change records each as a `skipped` gap, and every other
route still runs. Only a wide-blast change names them. A narrow change, one whose files match no
wide-blast glob, maps a changed file to screens through route entry files, and a route read from
the router has none, set aside or not. So, unless a surface lists it, the changed file maps to no
screen and is reported as an `unresolved` gap that names the file, and the routes set aside are
not mentioned. `usabl drift routes` still counts every route set aside as a route the router
declares: a sidecar that names it reports no removal, and a sidecar that omits it reports it as
added, so drift never says "No drift detected" for a route check never scans. `usabl init` refuses the whole draft in that case, names the file and line of
each route that shares an id, and says to write `usabl.config.json` and `usabl.routes.json` by
hand, with a screen id of its own for each route, then run `usabl drift routes` to check the
sidecar against the router file. Running `init` again would refuse again, because it reads the
router before any file on disk.

**A surface and a discovered route may share an id, but the config has to say so.** Set
`"overridesDiscoveredRoute": true` on the surface. That is how a surface controls the scan URL for
a screen discovery already owns, which is what makes query variants and deep links possible.

usabl does not compare the two URLs and does not infer the relationship from them, because a URL
does not determine which screen renders:

- Applications select screens by query, fragment, trailing slash, and userinfo.
- Servers do not treat percent spellings as interchangeable. `/users/%61lice` and `/users/alice`
  are delivered as written.
- A redirect can send two requests for the same URL to two different screens, depending on session,
  server state, feature assignment, or time.

So even an identical URL proves only that the same address was requested. The declaration is the
only evidence usabl will accept, and `usabl init` writes it on every surface it derives from a
route.

Setting `overridesDiscoveredRoute` on a surface whose id matches no route in an authored
`usabl.routes.json` is refused, since the declaration would override nothing while reading as
though it were wired up. That check runs only against an authored sidecar. Router-text discovery
recovers paths but not ownership, so an id missing from it proves nothing, and the same shape is
what the trust guard leaves behind when it suppresses a diverged manifest. Refusing there would
throw away the findings of a run that can still report honestly.

**A docs page id may never equal a surface id or a route screen id.** There is no override
relationship between documentation and an application screen, so any overlap is refused outright.

Upgrading an existing config: a surface whose id matches a discovered route screen id will now be
refused until it declares the override or takes a different id. There is no safe way to infer the
answer, which is why usabl asks instead of guessing. Configs written by `usabl init` before this
change need `"overridesDiscoveredRoute": true` added to their surfaces.

`guardedPaths` adds paths to the five files usabl always protects.
Those files are `usabl.config.json`, `usabl.docs.json`, `usabl.routes.json`,
`.usabl-evidence.json` and `.usabl-waivers.json`. Setting `requirements`
also protects that directory. Changes to protected paths need approval.

Set `surfaces[].reachedWhen` for each scripted app screen. The config accepts
a missing field, but a scripted app screen without a signal leaves a coverage
gap. Static pages and documentation screens can omit the signal.
Use a CSS selector string or an object with a `selector`, a `response` path
or both. Every signal you specify must match. Section 8 explains how usabl
checks the signals and what they can establish.

`readyTimeoutMs` is optional and defaults to 60000. It is the whole budget for one screen
to navigate, for its network to go quiet, for its DOM to stop changing, and, when the surface
declares a `reachedWhen` selector, for that selector to match.

`signalTimeoutMs` is optional and defaults to 15000. It caps how long readiness waits for a
surface's `reachedWhen` selector, counted from the first moment the page settled, and it never
extends `readyTimeoutMs`. A screen whose selector does not match within it is not walked or
checked and is disclosed as `not-covered`, with a reason that names the selector and the cap. The
value must be a positive whole number of milliseconds, at most 600000 (ten minutes); anything else,
including a number too large to hold exactly, is refused when the config is read, and the refusal
names the field and the limit. How long that
takes is a property of the application, so a heavy authenticated app on a loaded lab may
need more: an Ansible Automation Platform screen measured 25.7 seconds. A screen that runs
out of budget is disclosed as `not-covered` with a reason naming which of the two phases
ran out, never scanned as if it had finished rendering. The value must be a positive whole
number of milliseconds; anything else is refused when the config is read, before a run
opens a browser.

`browserSandbox` is optional and is `"auto"` or `"require"`; absent means `"auto"`. usabl always
asks Chromium for its sandbox when it starts the scan browser. When Chromium reports that it cannot
start the sandbox on this system, as on Ubuntu 23.10 and later with restricted unprivileged user
namespaces or in many containers, `"auto"` starts the browser again without it and discloses that
in three places: a line in the `usabl check` output, a `browserSandbox: "off"` note on each screen
in the Result, and the chromium sandbox surface of `usabl doctor`, which gives the fix. The
fallback changes no verdict. `"require"` refuses to scan instead: the run ends with no verdict and
exit 4, and the summary says how to enable the sandbox. Only a launch failure whose text is
Chromium's own sandbox message (for example `No usable sandbox!` or
`Running as root without --no-sandbox is not supported`) counts; a missing Chromium, a missing library, or a crash is
reported as it is and never triggers the fallback. The decision is made once per browser process,
when it starts, so every page of that process shares it. The CLI and the overlay share this launch
path. The browser `usabl session` opens follows the same rule through the same function,
`launchWithSandbox` in `src/deps/sandbox.ts`. With `"auto"` and no sandbox, the terminal says that the
sandbox is off, and names `usabl doctor`, before the app opens. With `"require"` it opens no page,
saves nothing, and exits 4. With a trusted ref, `"require"` in either the working tree or the trusted-ref
`usabl.config.json` wins, so a pull request cannot turn a required sandbox off for its own scan.
Any other value is refused when the config is read, and the refusal names the field.

`keyboardWalk` is optional. It sets the keyboard walk of each screen, keyed by screen id under
`perSurface`, the same way `noiseBudget.perSurface` is keyed, so it works for a configured
surface and for a screen from routes:

```json
"keyboardWalk": {
  "perSurface": {
    "jobs": { "tabCap": 600, "wallClockMs": 60000 },
    "support": { "unreadableRegions": [{ "frameOrigin": "https://chat.example.com" }, { "shadowHost": "chat-widget" }] }
  }
}
```

- `tabCap` is the most presses of Tab the walk makes on the screen, a whole number from 1 to 2000.
  Each press that reaches a readable control is one tab stop, so on most screens it is the most
  tab stops. Internal sub-stops inside one browser user-agent shadow root (such as date/time fields
  or media controls) do not count toward `tabCap` and have a separate limit of 30 per control. A
  press inside a region the walk cannot read counts toward `tabCap` and is not a new stop.
  The default is 200. A screen with more than 2000 tab stops is better split into several screens.
- `wallClockMs` is the most time the walk takes on the screen, a whole number of milliseconds
  from 1 to 300000 (five minutes). The default is 15000.
- `unreadableRegions` lists the regions the team accepts the walk cannot read on this screen, at
  most 20. Each entry is `{"frameOrigin": "<bare http or https origin>"}` or
  `{"shadowHost": "<lowercase tag name>"}`, exactly one key. Section 7.3 says how a region is
  named, what a listed region shows, and when a listing is reported as stale.

A walk that runs out of its stop cap or time cap is cut short, which is a `not-covered` gap on
the screen, and the gap names the setting to raise (section 7.3). Each value outside its bounds,
an unknown key, an entry that names two regions or none, and a screen key the id grammar refuses
is refused when the config is read, and the message names the field. A refused origin or tag is
never printed back. `checkPage` takes `tabCap` and `wallClockMs` as options with the same
bounds, and an option wins over the config for that call. These settings are in the guarded
config, so a pull request that changes them needs approval, and in CI they are read from the
trusted ref. With a trusted ref that has no readable config they are left out, and the judge
leaves them out of the head copy it plans from.

`localFiles` is optional. It lists files the app reads that git does not see, such as a
git-ignored generated file or a `.env` file outside the app folders, so the run record binds them
(section 10, Run record binding):

```json
"localFiles": ["public/generated-theme.js", "config/.env.shared"]
```

Each entry is an exact path from the repository root to one file, at most 512 characters, and the
list holds at most 64 entries. A glob, an empty entry, white space at either end, a leading `/`, a
drive letter, a backslash, a control character, a `.` or `..` segment, and an empty segment (a
doubled or trailing slash) are refused when the config is read, and the message names the field.
The `.env` files of the root and the app folders are bound without being listed, whatever the
case of their names. A listed file over 16 MiB binds nothing that matches, so every stop runs the
full check while it is that large. Listing a tracked file does
no harm: it is bound twice, once by the tree and once by its hash. `localFiles` can only make a
stored run record stop matching, never make one match, so it is not a trusted-only field.

There is no `notCovered` mode key. When usabl is on, `not_covered` blocks. Idle
(nothing to check) is an explicit informational allow. That is code, not a config dial.

---

## 23. Rule validation and prioritization

This section proposes a study of real bugs. It has no measured detection
rate yet. The demo and the sensitivity catalog use deliberate defects.

### Data sources

- PatternFly GitHub issues labeled accessibility or a11y.
- Product bugs from issue trackers, anonymized and used only with permission.
- The PatternFly accessibility team's known problems list.
- WCAG failure patterns from public audits of PatternFly-based products.

A sample of 20 to 50 real bugs is enough to start. Use only public or
explicitly allowed data. No customer names in the repo.

### Method

1. Collect the sample of real accessibility bugs.
2. For each bug, determine which usabl rule (or rules) would have caught it.
3. Run the current rule set against reproductions of the bugs where possible.
4. Count: of N real bugs, the rules catch M. Report that number honestly.

### How to use the results

Report which bugs the tests reproduced and which they missed. Keep cases
that could not be tested separate. Use recurring misses to prioritize new
rules. Compare checks on the same input because different rules can find
the same barrier.

### Rule selection rationale

The eight PatternFly rules cover how components work together. Six inspect
the rendered page. Two interact with it to check focus (section 7.2).
For example, the Clusters test in section 19 checks whether focus moves
into a dialog when it opens.

---

## 24. Discovery improvement roadmap

### Current limits

usabl follows relative imports and supported path aliases. It reads TypeScript
paths and Vite `resolve.alias` entries without running the app's configuration.
It can also read static route arrays. Section 8 lists the supported forms and
explains how usabl handles imports and routes it cannot resolve.

### Possible improvements

1. Compare the routes registered by a running app with the routes found in
   source. This could reveal routes built from data at run time.
2. Explain why each unresolved import could not be mapped. For example, show
   which configuration files usabl checked for a missing alias.
3. Generate screen entries from Storybook stories. A Storybook addon could
   then run the CLI check for each story URL (section 11.8).

### The trust cliff

If too many files are `not_covered`, teams lose trust in the tool. Mitigations:

- Discovery diagnostics (above) tell the developer exactly what to fix.
- Wide-blast ensures shell/CSS/config changes always check all known routes.
- Manual surface globs in config let teams bridge gaps immediately.
- The pass rate metric (section 25) makes coverage visible, so the
  team can see it improving over time.
- The product never hides the gap. `not_covered` is loud on purpose.

---

## 25. Metrics and success criteria

### Pass rate

This proposed measure asks how often usabl can verify a UI change on a real
project. Exclude idle runs. Report the number of UI changes, the outcome
counts and which changes lacked coverage. A regression and a gap have
different causes. The [PatternFly example](releases/v0.3.0.md#a-button-loses-its-name)
checked one deliberate edit. It provides no estimate of that rate.

### Stop-hook policy gate for `not_covered`

The current hook can block a first stop on `not_covered` (section 11.2).
The following thresholds were proposed for a future review. The hook does
not switch behavior based on a measured rate.

- If `not_covered` is rare (for example, <=10% of UI-touching runs), keep hard block.
- If `not_covered` is common, switch to the existing one-continuation loud allow path
  for `not_covered` while discovery hardening lands.

Either way, keep `not_covered` loud, visible, and tracked in PR comment and overlay.

### Other metrics to track

| Metric | What it shows | Target |
|---|---|---|
| Time to first finding (new repo) | Adoption friction | Under 5 minutes |
| Violations prevented per PR | Value delivered | Track, report whatever it is |
| Re-check time (block to pass) | The "re-check after the fix" claim | Under 2 minutes for one screen |
| False positive rate (clean screen findings) | Trust | Zero on clean PatternFly markup |
| Rule coverage vs real bugs | Rule quality | Track against the sample (section 23) |

### How we report coverage to teams

The Result object includes `coverage.unresolvedFiles`. The overlay and PR comment
surface these as "files usabl could not map to a screen." The fleet view (later)
can aggregate coverage percentage across surfaces. The tool never hides a gap.

The fleet view's data source is runnable today as a measurement-only harness.
`npm run measure:fleet-insights` (from a repository clone) and the `usabl/measure`
export (`runMeasurementOnly`) walk the configured surfaces and report how many
screens surfaced draft findings and how many drafts in total. This harness never
mints a verdict, writes a run record, or gates, and it is deliberately not a `usabl`
subcommand, so measurement can never be mistaken for a proof. The later fleet view
aggregates this measurement across repos; verdict authority stays with the gate.

### Sensitivity evidence (`usabl verify sensitivity`)

**What it measures.** Whether the shipped checks and the gate catch a declared set of defects, on
pages where usabl put each defect itself. It answers "does usabl see this kind of accessibility
barrier when it is there", one defect at a time. It says nothing about any other defect, and nothing about whether
a screen is accessible.

**The catalog.** `src/measure/sensitivity/catalog.ts` is a typed, versioned list. Each entry has a
stable id, one plain sentence, the related WCAG 2.2 success criterion, the rule ids expected to
report it, the evidence class expected (deterministic or preview), where the rule is expected to
report it (on the changed element, inside it, on it or its shadow host, or anywhere on the
screen), and a mutation. A mutation is data: a target finder and one edit. The target finder reads the page only
through `Page.queryAll`, `Page.axAt`, and `Page.hostMarkup`, the reads the checks use. The edit is
one of eight fixed kinds: remove attribute, set attribute, remove text name, set style, remove
element, replace role, swallow selected keys, and make `focus()` calls do nothing. The two page functions
that carry them out are written once in `edits.ts`, and an entry's values reach the page only as
JSON arguments. They run in the page's own world, because two kinds change how the page's script
behaves. An edit that changes markup reads its change back at once, and again after the last
provider has run. The two script kinds count what they did: a swallowed key counts the keys aimed at
the element that reached the page first, and a stubbed `focus()` counts focus that reached the
element some other way, such as on an element the page added later or by autofocus. Focus by Tab or
by a pointer press is not counted, because the edit leaves both working on purpose. An entry that no
shipped rule claims carries the place where a claim to catch it is made.

**The run.** For each entry and screen: load the page and scan it with the real provider stack,
then gate the scan with the real `gate()` against an empty floor. Load the page again, make the
edit after readiness and before the transcript walk and every provider, scan it, and gate it
against a floor of what the clean scan found. Each finding the gate calls `new` and deterministic
is located on the mutated page, through every draft the gate collapsed into it, against the
elements the edit changed.

A new finding is dropped when every draft behind it has a rule and element path the clean scan
already reported: that is a finding the page already had, moved to a new identity because the edit
changed the name it was keyed on. Only a finding with confidence `fail` counts as a catch. An
`unverified` finding is the checks saying they could not tell.

The outcome, in this order:

- `unreadable` before anything loads: the entry needs a flow or voice requirement and the design
  requirements could not be loaded. The reason is the load error.
- `not applicable`: the screen cannot carry the defect. The entry needs a flow requirement, a voice
  requirement, or a documentation page the screen does not have; no element matches the target
  finder; the defect needs more elements than the page has (one toolbar needs no label); or a
  finding from an expected rule was already on a target element in the clean scan, so the defect
  was there before the edit.
- `unreadable`: the scans cannot say. Either scan had a coverage gap, including a screen marked
  unseen. The edit was not made, or did not take hold when it was read back at once. The gate did
  not verify the mutated scan, and no new finding explains it. Every new gating finding is
  `unverified`. Or no definite new finding is where it can count below: the two loads differ, so
  they prove nothing about the defect. For most entries that means every definite new finding is
  away from the change. For an entry reported on the screen, it means every one is from another
  rule and not on the changed element itself (for a removed element, not on the element that held
  it).
- `caught`: a new gating finding with confidence `fail` from an expected rule, where the entry says
  it reports. For an entry reported on the screen (`heading-one-removed`, `page-title-removed`,
  `dialog-focus-not-moved-in`, `flow-live-region-broken`, and `voice-live-region-broken`), that is
  anywhere on the screen.
- `caught by another rule`: a new gating finding with confidence `fail` from another rule, where
  the entry says it reports. For an entry reported on the screen, that is only on the changed
  element itself, never inside it and never elsewhere on the screen. A live region or a dialog
  (`flow-live-region-broken`, `voice-live-region-broken`, `dialog-focus-not-moved-in`) can be a
  large container, such as a results list with `aria-live`, and one more row in the second load is
  not the change. When the edit removed an element (`heading-one-removed`, `page-title-removed`),
  the element that held the removed one counts as the changed element: the rest of it, such as all
  of `main` for a heading that sits straight in it, is not the change. Counted apart from caught.
- `preview only`: nothing new gates, and a preview finding is new.
- `missed`: nothing new gates. When the edit cancels a key the checks never pressed on the element,
  the reason says so.

The second read comes last. It finds that the change did not hold through the scan when an element
the edit changed is no longer on the page, a markup change is gone, a key aimed at the element got
past the swallow, or focus reached the element in a way the edit does not stop. The first of these
covers a page that drew the element again as a new one, for the key and focus edits too: the new
element does not carry the change. For a removed element, the element that held it must still be on
the page. Then `caught` and `caught by another rule` stand, because a new definite failure, where
the entry says it reports, was measured while the defect was there.
The row's reason notes that the change did not hold to the end of the scan, and why. Every other
outcome becomes `unreadable` with that reason, because a miss or a preview finding then proves
nothing: the checks may never have seen the defect.

**Two levels.** Level 1 runs each entry on its own fixture page, served on loopback from strings
in `level1.ts`, with no app and no config. The flow and voice pages bring their own requirements.
The RHDS page defines small stand-in elements with the tag names and shadow structure the RHDS rules
read; it does not load `@rhds/elements`. Level 2, only with `--app`, runs every entry on every
surface in `usabl.config.json` (or the ones `--screen` names), through `buildDeps`, so the provider
stack, the requirements, and the session are the team's own. Only the flow and voice entries scan
with the team's requirements; every other entry scans with none, so the team's flow and voice steps
run only for those two entries. It needs the app running and the `live` capability. Before it
starts it prints the real counts for the screens chosen: each load uses the team's saved session;
the probes can click dialog triggers and use keys and clicks on menu toggles on each load; for the flow
and voice entries the screen's flow and voice steps run on each of their loads, so a step that
saves or deletes data runs that many times. Both levels go into one file, kept apart.

**The attestation.** `.usabl/sensitivity.json` holds the schema version, the engine version and
scanner versions a run record binds, the catalog version and hash, the date (an input), each entry's
outcome, rules, screen, and reason per level, the totals per outcome, and every rule of the
deterministic checks (axe, PatternFly, RHDS, keyboard walk, docs) the catalog does not exercise,
with the reason. A rule that only gives preview findings, such as `voicing/silent-change` or
`voicing/stop-no-role`, is not in that list. The same tree, versions, and pages give the same bytes
apart from the date. It is scrubbed on the way out. The terminal summary says "caught N of M catalog
defects" per level, where M counts the entries that were made and read, lists every outcome other
than caught by name with what was expected, and reports a level where nothing could be made and read
as measuring nothing, not as a pass.

**Isolation.** The mutation browser is built only by the verify command, which the CLI loads by a
dynamic import inside that command. No config field or environment variable selects it. `buildDeps`
never builds it; Level 2 hands it in through the `browserFor` option. No module that run(), the gate,
the stop hook, the overlay, the CI judge, the pull request comment, checkPage, or the library entry
imports reaches it, and nothing on those paths reads the attestation.
`test/measure/sensitivity/isolation.test.ts` pins both.

**Level 1, measured.** Catalog version 2 caught 25 of 28 changes. It missed
`control-out-of-tab-order`. Two changes gave preview evidence only,
`row-actions-share-a-name` and `voice-live-region-broken`. The menu case removes
Enter, Space and Arrow Down activation while leaving a click available. The table
case removes `scope="colgroup"` from a header over two columns. The toast sits in a
toast group. For `menu-toggle-state-removed` the static rule catches missing
state before keyboard activation restores it. The row records that the change did
not hold to the end. `test/measure/sensitivity/level1.real.integration.test.ts`
pins every outcome.

**Limits.** A catch on the fixture pages is a catch on that markup. On a team's app, a mutation
can land on an element where it creates no accessibility barrier for users, for example a live
region the flow does not use, and that reads as missed; read a Level 2 miss with the screen in
hand. The edits run in the page's own world, so page script can see them and could undo one. The
second read catches a markup change that is gone by the end of the scan, not one the page undid and
then made again in between. A page key listener on the window that ran before the edit was made is
not seen by the key count. Edits reach the top document only. A page with no focusable element
cannot be measured: the keyboard walk never leaves the body, so the screen reads as unseen and
every entry on it is unreadable. Pages listed in `usabl.docs.json` are not measured on Level 2:
it reads only the surfaces in `usabl.config.json`, and a surface carries no documentation profile,
so the documentation entry is not applicable on any Level 2 screen. A finding is located after every provider has acted, so a path such as
`nth-child(5)` can name another element by then, for example after a toast was added. A defect the
catalog does not declare is not measured, and every rule of the deterministic checks that no entry expects is listed in
the file. Preview rules are not listed.

---

## 26. Screen-reader validation

**Reference reader.** The initial experiment used Orca on Linux. It read
`SPEECH OUTPUT` lines from Orca's debug log without recording audio. That
experiment ran outside usabl. The npm package does not start Orca, NVDA or
VoiceOver. To compare recorded captures, supply them to
`usabl verify calibration --transcripts`.

**The calibration harness (`usabl verify calibration`).** It lives in
`src/measure/calibration/` and is measurement only: nothing on the run or gate path
imports it, and a test proves that. What exists:

- A fixed corpus of 22 small pages with their steps, in the code so the package ships
  it. Each case names an obligation class and carries a label, written before any run,
  saying whether the page should satisfy it. Every class has at least one page that
  should fail: `focus-name`, `focus-role`, `heading-level`, `state`, `description`,
  `live-polite`, `live-assertive`, `dialog-context`, and the rule classes
  `silent-change` and `stop-role`. The corpus hash is in every report. The first 14
  pages are the Phase 0 spike pages under the same ids. All but one are unchanged: page
  f14 now shows "Open menu" beside its unnamed icon button, not tied to it, so its
  focus-name case, which should fail, can fail (corpus version 2).
- One capture source shape for every reader: the reader name and version, the
  speech-dispatcher version or null, whether the words are usabl's, a real reader's, or
  synthetic, the machine, and per step the utterances with their timing. Two sources
  work today: usabl's own transcript, driven in Chromium by the voice requirement step
  runner with the silent change rule watching; and recorded capture files given with
  `--transcripts`. Every recorded file names the corpus it was made for, by version and
  hash (`corpusVersion`, and `corpusHash`, the full SHA-256 as 64 lowercase hex
  characters). A file that names another corpus is refused with exit 2, and the message
  names both corpora. A file that names no corpus is refused with exit 2, and the
  message names the current corpus only. A file whose hash is malformed, shorter than
  64 characters included, is refused with exit 2, and the message says so without
  repeating the value. Like the two-run
  bound, this check rests on whoever made the file: it catches a capture taken on older
  pages by mistake, not a forgery. A file with the current version and hash typed in is
  scored, whatever pages it was captured on. The summary for recorded files says the
  corpus check rests on whoever made them. A recorded file that claims a real reader
  must name the reader
  version, when it ran, the operating system, and the browser, and must carry a
  speech-dispatcher field, which may be null when there was none. A synthetic file is
  labeled so in the file and on every line of output. A capture file is read only when
  it is a regular file of at most 5 MB, so a pipe or a device is refused at once.
- The token comparison: both sides normalized with `normalizeToken`, phrases matched on
  word boundaries, no phrase counted where the voice lane's negation rule (`NEGATION` in
  `src/voicing/normalize.ts`, section 7.5) says it is negated, and role words read through a
  fixed word list per reader (Orca's today; a reader with no list is read literally and the
  report says so). Each utterance is normalized on its own, so the rule reads up to three words
  before a phrase inside one utterance and one clause: "not yet checked" does not count as
  checked, and only English is handled. Utterances carry no kind, so a bare "on" or "off" is read
  from every word here, not only from a state as in the lane; no corpus case names either word.
  Before a switch case is added to the corpus, the capture must keep which utterance is a state.
  The matcher is still calibration's own: it
  reads scripts written without spaces more strictly than the voice lane, so "USBメモリ" does
  not count as "メモリ" here while it meets it in the lane. Per class and per reader it counts, in cases,
  both directions: the reader said it and usabl did not, and usabl said it and the
  reader did not (the false green). A usabl gap or a missing reader step never counts
  as agreement. For the rule classes, usabl's side is the rule's outcome. The JSON
  field `directions` holds these counts in cases, with `both` and `neither` beside
  them. A case counts under every category it had in any run, so a case that changed
  between runs counts twice and the four can add up to more than the case total. The
  summary prints each direction as a share of the case total, and the should-fail
  cases decided as a count of their own. Four JSON fields count (case, run) pairs, not
  cases: `labels.usablMatches`, `labels.readerMatches`, `usablGaps`, and
  `readerMissing`. The summary prints none of them.
- The report, `.usabl/calibration.json` and a plain summary: per class, the share of
  cases that agree in every run, with a one-sided 95% lower bound computed from the
  case count, not the run count. The bound treats cases as independent, although
  several share a page (f05, f06, f07, f10) and the pages were chosen by hand; the
  summary says so beside it. usabl runs the corpus twice. A live reader source runs it
  twice too; recorded files give one run each, run 1 or run 2, so a third is refused,
  never dropped. A file with the same content as another apart from its run number is
  refused as a copy. Only an exact copy is caught: a copy with one field edited, such
  as `capturedAt`, `environment.os`, or a timing, is read as a second run (the threat
  model lists every field). usabl cannot see how a recorded file was made, so for recorded
  files the two-run bound rests on whoever made them, and the summary says so. usabl's
  side must be identical across runs, and at most one
  case per class may change category between a reader's two runs (a case missing in
  one run counts as changed); past that, the class gets no number.
- A class gets a number only on complete, decided evidence: every case decided on both
  sides in every run, at least one should-fail case among them, and no case where both
  sides agree against the label in any run. Otherwise its status says why (`incomplete`,
  `no-should-fail-case`, `agreement-against-label`, `not-repeatable`, `one-run`,
  `no-reader-data`, or `no-usabl-data`), and the summary prints how many cases were not
  decided and why, in cases: reader missing, usabl undecided, or no usabl data. It also
  lists every case where both sides agreed against the label, with the run when it
  was not every run. Only a real reader capture that passes all of
  this gets a reference line, the text a promoted finding will name. A reference line
  from recorded files says so and carries the first 12 characters of each file's
  SHA-256. The command mints no verdict and no run record.

### What remains open

- **Live capture.** The [reader sources](../src/measure/calibration/source.ts)
  report live Orca, NVDA and VoiceOver capture as unimplemented. With no capture
  files, `usabl verify calibration` exits 3 without writing a report or giving
  an agreement score.
- **Keyboard stop roles.** The [keyboard walk](../src/providers/keyboard-walk/stop-role.ts)
  includes the `stop-role` check (section 7.5.2). It is advisory by default.
  The [calibration source](../src/measure/calibration/usabl-source.ts) records
  `silent-change` outcomes and does not yet record `stop-role` outcomes.
  The corpus has stop-role cases, but that comparison reports `no-usabl-data`.
- **Human validation.** The release evidence contains no measured
  agreement from a real reader using this command. The repository's
  `promotedObligations` list is empty.

The in-run announcement preview comes from browser observations. The
`makeVirtualSrProvider` export checks a team's voice requirements. It does
not capture a screen reader's speech. See section 7.5 for promotion rules.

If text-to-speech is used in a recording, label it "synthesized from the announcement
transcript" and never imply it is live screen-reader output.

Disclose any attribute-read exception (aria-sort) wherever results are presented. In an
accessibility honesty claim, an undisclosed "we read the DOM here" undercuts the claim.
Disclosing it proactively reinforces it.

Credibility checks before publishing a recording:

- Verify AX-tree preview text is a fair approximation of what a real screen reader
  announces for the broken and the fixed state; compare separately with Orca output
  for the validation pass.
- Sweep for any other CDP serialization gaps so `aria-sort` is truly the only
  disclosed attribute-read exception.

---

## 27. Settled decisions

| Topic | Status in 0.3.1 |
|---|---|
| Distribution | [usabl on npm](https://www.npmjs.com/package/usabl/v/0.3.1), Apache-2.0, Node.js 22 or later. |
| Development | [Public repository](https://github.com/usabl-dev/usabl). [Outside contributions](../CONTRIBUTING.md) are welcome. |
| Stack | TypeScript, Vitest, Playwright, Chromium and axe-core. |
| Design systems | Eight PatternFly rules and seven RHDS rules. Sections 7.2 and 7.2.1 describe when they run. |
| Enforcement | Section 1 lists the verdicts. An incomplete scan cannot verify a change. Advisory findings do not decide a verdict. |
| Integrations | Teams choose the command line, Playwright, browser overlay, pull request checks and assistant integrations they need. Claude Code, Cursor and Codex have stop hooks. |
| Mid-task check | The command line supports `usabl check --self-check`. An MCP server, editor extension and Storybook add-on remain outside the release. |
| Design input | YAML requirements and a Figma importer that produces drafts for review. |
| Documentation | A manifest adds rendered pages to a scan. `usabl docs` generates reports with evidence references when available. |
| Screen reader validation | The calibration command accepts recorded captures. Live capture and measured agreement remain open (section 26). |

### Still to decide

- Which real bugs to include in the validation study (section 23).
- Which project and measurement period to use for the pilot metrics (section 25).
- Whether a separate MCP integration would help beyond the current command line.

---

## 28. WCAG 2.2 coverage map

This map links checks to [WCAG 2.2](https://www.w3.org/TR/WCAG22/). Each row describes
a limited observation. A passing check cannot establish that a whole criterion is met.

- **Built (deterministic)** means a shipped check can identify a specific barrier.
- **Manual review** means a person needs to evaluate the criterion. A rule in
  axe-core only contributes evidence if the selected profile runs it.
- **Stretch (deterministic):** A candidate check to prove the architecture. Not built
  yet.
- **Planned (deterministic):** Easy to add as a provider. The Page capabilities
  and provider interface support it. We just have not built the provider yet.
- **Advisory (model-judgment):** usabl can surface a suggestion via the advisory lane
  but cannot verify it mechanically. A person decides.
- **Not applicable:** The criterion does not apply to a rendered web UI component check
  (e.g. time-based media for a PatternFly admin console).
- **Never:** usabl will never satisfy this. The criterion requires something outside
  the tool's scope (human judgment, application logic, or signal analysis).

### Principle 1: Perceivable

| SC | Name | Level | usabl | How |
|---|---|---|---|---|
| 1.1.1 | Non-text Content | A | Built (axe, partial) | axe checks for text alternatives on images. A person must decide whether each alternative conveys the intended meaning. |
| 1.2.1 | Audio-only/Video-only (Prerecorded) | A | Not applicable | PatternFly admin consoles rarely have prerecorded media. If present, this is a content decision outside the component library. |
| 1.2.2 | Captions (Prerecorded) | A | Planned | Check for `<track kind="captions">` on video elements. Simple DOM query. |
| 1.2.3 | Audio Description or Media Alternative | A | Not applicable | Same as 1.2.1. |
| 1.2.4 | Captions (Live) | AA | Never | Live captioning is a runtime service decision, not a component property. |
| 1.2.5 | Audio Description (Prerecorded) | AA | Not applicable | Same as 1.2.1. |
| 1.3.1 | Info and Relationships | A | Built (axe + PF rulepack) | axe checks semantic structure. PF rulepack checks table header association, toolbar labeling, live regions. |
| 1.3.2 | Meaningful Sequence | A | Manual review | Compare the reading sequence with the order needed to understand the content. |
| 1.3.3 | Sensory Characteristics | A | Advisory | Requires understanding whether instructions rely on shape/color/location. Model-judgment. |
| 1.3.4 | Orientation | AA | Planned | Set viewport to portrait/landscape, assert no content loss. Uses `setViewport`. |
| 1.3.5 | Identify Input Purpose | AA | Built (axe) | axe checks autocomplete attributes on common input types. |
| 1.4.1 | Use of Color | A | Built (axe, partial) | `link-in-text-block` checks whether links in text can be distinguished from nearby text. Review other uses of color separately. |
| 1.4.2 | Audio Control | A | Not applicable | PatternFly admin consoles do not auto-play audio. |
| 1.4.3 | Contrast (Minimum) | AA | Built (axe) | axe owns color contrast checking. usabl does not reimplement it. |
| 1.4.4 | Resize Text | AA | Planned | Set zoom to 200%, assert no content loss or overlap. Uses `setZoom`. Not a stretch goal. |
| 1.4.5 | Images of Text | AA | Manual review | Inspect text embedded in images and whether live text could replace it. |
| 1.4.10 | Reflow | AA | Planned | Set viewport to 320px CSS width, assert no horizontal scroll. Uses `setViewport`. |
| 1.4.11 | Non-text Contrast | AA | Manual review | Check contrast for controls, their states and meaningful graphics. |
| 1.4.12 | Text Spacing | AA | Planned | Inject increased spacing via CSS, assert no content loss. Uses `getComputedStyle` + `setViewport`. |
| 1.4.13 | Content on Hover or Focus | AA | Planned | Trigger hover/focus content, assert dismissable + hoverable + persistent. Declarative probe. |

### Principle 2: Operable

| SC | Name | Level | usabl | How |
|---|---|---|---|---|
| 2.1.1 | Keyboard | A | Built (keyboard walk + PF rulepack) | The keyboard walk tabs through interactive elements and reports a focus trap. No shipped rule reports a visible control that is not on the Tab path (section 25 measures this). PF rules check dialog focus and keyboard access to menus. |
| 2.1.2 | No Keyboard Trap | A | Built (keyboard walk) | Cycle detection in the walk. A Tab cycle that never reaches the body is `keyboard-walk-trap`, plus a truncation gap. A cycle inside one open modal dialog is a truncation gap only. See 7.3. |
| 2.1.4 | Character Key Shortcuts | A | Never | Requires knowing whether single-character shortcuts exist in application logic. |
| 2.2.1 | Timing Adjustable | A | Never | Time limits are application logic. usabl does not run over time. |
| 2.2.2 | Pause, Stop, Hide | A | Planned | Detect auto-updating/moving content and assert a pause mechanism exists. Partially possible with animation detection. |
| 2.3.1 | Three Flashes or Below | A | Never | Seizure detection requires frame-by-frame photosensitivity analysis. A different tool. |
| 2.4.1 | Bypass Blocks | A | Built (axe) | axe checks for skip links and landmark regions. |
| 2.4.2 | Page Titled | A | Built (axe) | axe checks document title presence. |
| 2.4.3 | Focus Order | A | Built (keyboard walk) | The walk records focus order. PF rulepack checks focus-into-dialog and focus-return. "Illogical" order is visible in the transcript; the check does not judge meaning. |
| 2.4.4 | Link Purpose (In Context) | A | Advisory | Whether link text is descriptive requires understanding intent. Model-judgment. |
| 2.4.5 | Multiple Ways | AA | Never | Whether there are multiple ways to find a page is an IA decision, not testable per screen. |
| 2.4.6 | Headings and Labels | AA | Manual review | Decide whether each heading and label describes its topic or purpose. |
| 2.4.7 | Focus Visible | AA | Stretch | Tab through, compare focused vs unfocused computed styles. The stretch-goal check that *is* a 2.2 A+AA criterion. |
| 2.4.11 | Focus Not Obscured (Minimum) | AA | Planned | At each focus stop, check whether the element is obscured by sticky/fixed positioned elements. Uses `getComputedStyle` + position checks. |
| 2.5.1 | Pointer Gestures | A | Never | Whether multi-point or path-based gestures have single-pointer alternatives is application logic. |
| 2.5.2 | Pointer Cancellation | A | Never | Up-event firing behavior is application logic. |
| 2.5.3 | Label in Name | A | Manual review | Compare each visible label with the accessible name. The experimental axe rule `label-content-name-mismatch` is inactive in both profiles. |
| 2.5.4 | Motion Actuation | A | Never | Whether motion-triggered actions have alternatives is application logic. |
| 2.5.7 | Dragging Movements | AA | Never | Whether drag operations have non-dragging alternatives is application logic. |
| 2.5.8 | Target Size (Minimum) | AA | Planned | Measure bounding boxes of interactive elements, flag below 24x24 CSS px. Uses `getComputedStyle`/bounding box. Today a `target-size` requirement measures each control a design names (section 13.1), and axe's own `target-size` rule runs only in the docs profile: the docs profile passes the `wcag22aa` tag, and axe runs a rule that is off by default when a tag selects it. The app profile passes no tags, so axe runs only its default rules there, and `target-size` is off by default in axe-core 4.13. |

### Principle 3: Understandable

| SC | Name | Level | usabl | How |
|---|---|---|---|---|
| 3.1.1 | Language of Page | A | Built (axe) | axe checks for `lang` attribute on `<html>`. |
| 3.1.2 | Language of Parts | AA | Built (axe, partial) | `valid-lang` checks language codes where supplied. A person must identify unmarked changes of language. |
| 3.2.1 | On Focus | A | Built (keyboard walk) | The walk flags observable context changes on focus (document URL change, or focus moving to a different control than the one just focused). It does not judge "unexpected" in the WCAG sense. |
| 3.2.2 | On Input | A | Planned | Declarative probe: change an input value, assert no unexpected context change. |
| 3.2.3 | Consistent Navigation | AA | Planned | Compare nav landmarks across surfaces, flag structural differences. Multi-page check. |
| 3.2.4 | Consistent Identification | AA | Planned | Same function = same label across surfaces. Multi-page comparison. |
| 3.2.6 | Consistent Help | A | Planned | Check that help mechanisms appear in the same relative order. Multi-page. |
| 3.3.1 | Error Identification | A | Advisory | Whether errors are identified clearly requires semantic understanding of error states. Partially checkable via aria-invalid + aria-describedby. |
| 3.3.2 | Labels or Instructions | A | Built (axe, partial) | `form-field-multiple-labels` flags fields with multiple labels for review. A person must check that labels and instructions explain the required input. |
| 3.3.3 | Error Suggestion | AA | Advisory | Whether error messages suggest a fix requires understanding content. Model-judgment. |
| 3.3.4 | Error Prevention (Legal/Financial) | AA | Never | Whether a submission is legal/financial is application context. |
| 3.3.7 | Redundant Entry | A | Never | Whether previously entered info is auto-populated is application logic. |
| 3.3.8 | Accessible Authentication (Minimum) | AA | Never | Authentication flow design is application architecture. |

### Principle 4: Robust

| SC | Name | Level | usabl | How |
|---|---|---|---|---|
| 4.1.2 | Name, Role, Value | A | Built (axe + PF rulepack + walk) | The core of what usabl checks. axe validates ARIA usage. PF rulepack checks PF-specific name/role/value patterns. The walk reads actual name, role, and state from the accessibility tree. |
| 4.1.3 | Status Messages | AA | Built (PF rulepack, partial) | `pf-toast-live-region` checks whether a PatternFly toast sits in a live region. It cannot confirm a screen reader spoke the update. |

### Summary

Run `usabl verify sensitivity` to see which deliberately introduced defects the
checks detect. Section 25 lists the two misses and the advisory result from the
28-case catalog. That measurement applies only to those fixtures. A WCAG assessment
also needs review of the content, interaction and complete user journeys.

### Stretch goals (prove the architecture)

Two candidate checks that would prove the provider interface extends without touching
the gate. Neither is built yet.

1. **Visible focus indicator** (`focus-indicator` provider, WCAG 2.4.7)

   Tab through the page. At each stop, compare computed styles (outline, box-shadow,
   border) between focused and unfocused state. Flag any interactive element where
   focus produces no visible style change. Uses the keyboard walk + `getComputedStyle`.

   Why this one: it is genuinely non-trivial (not just a DOM query), it combines two
   Page capabilities (walk + style inspection), and it catches a WCAG AA criterion
   that axe handles poorly (axe only checks `outline: none` statically).

2. **Reduced motion** (`motion` provider, related to WCAG 2.3.3/2.2.2)

   Enable `prefers-reduced-motion: reduce` via `setReducedMotion(true)`. Inspect
   computed `animation-name` and `transition-duration` on all elements. Flag any
   element with active animation under the reduced-motion preference.

   Why this one: it exercises preference injection (proving the tool can test
   user-preference scenarios), it catches a real user harm (vestibular disorders),
   and it is deterministic (no screenshots, no timing).

Rules for stretch goals:
- Only attempt once the core loop is solid.
- Do NOT add them to the fixture oracle. Run on a real-repo smoke pass.
- If they cause any instability, delete them. They are never on the "never cut" list.
