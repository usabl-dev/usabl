# UX policy: findings and first-run

Design policies for finding fatigue, noise budget, and first-run experience. Implements
checklist section 5 items that are spec-ready before code ships.

---

## Surfaced-text principle (shipped in harness v0)

Every finding includes:

1. **What the user experiences** - announcement excerpt or interaction outcome.
2. **Why it matters** - one plain sentence tied to WCAG or PF rule.
3. **The fix** - PF-idiomatic guidance, not generic "add aria-label."

---

## Dedupe policy

**Rule:** One finding per identity, where identity is `screen + rule + element key`. The
element key comes from the accessible name or a structural path. Two layers that fire on
the same identity collapse into one finding, and the PatternFly rulepack why and fix win
over axe on the merge.

**Count-based rules:** Rules with no per-element key (identity basis `count`) collapse to
one group per screen and rule. The group carries a count, and a count higher than the
evidence floor gates as a new regression. There is no `nodeCount` field on a finding; the
count lives in the gate's grouping, not on the surfaced record.

**Rationale:** Reviewers see "icon-only buttons on this screen" as one actionable group,
not one card per node.

**Exception:** Different rules on the same node stay separate findings (for example
`button-name` and a keyboard-unreachable walk finding).

**Status:** Identity-based collapsing is implemented in the gate (`buildFindings`).

---

## Severity ordering

Severity is display metadata, not the gate input. The four severities are `critical`,
`serious`, `moderate`, and `minor`. What actually gates is separate: a deterministic
finding with `confidence: 'fail'` at `new` status is a regression, and a coverage gap or a
deterministic `unverified` finding at `new` status is `not_covered`. Status decides on both
sides, so a finding the evidence floor already accepted does not gate whether it fails or
could not be confirmed. Severity orders the list; it does not decide the verdict.

Display order:

1. **Blocking findings** - deterministic findings at `new` status, whether they fail or
   could not be confirmed. These are what turn the verdict to `regression` or
   `not_covered`, whatever their severity label.
2. **Carried findings** - shown as recorded debt. They do not gate, whether they fail or
   could not be confirmed, because the evidence floor accepted the identity. Adding more
   barriers at an accepted identity is what gates: the count passes what the floor recorded
   and the finding comes back as `new`.
3. **Waived and fixed findings** - visible for context; they never gate.

Within a group, findings sort by `screen | layer | rule | element key` for stable diffs
across runs.

There is no wired model-judgment lane in v0.2.0. Every provider that runs emits
`deterministic` evidence. The `model-judgment` and `human-confirmed` classes exist in the
type system but no producer feeds them into a run, so no finding currently reaches the
operator as advisory-only.

---

## Noise budget per surface

**Target:** At most **5 distinct findings** shown in overlay and stop-hook summary per
run on a typical touched surface. The full list is available via the CLI `--json` output
and the PR comment expander.

**Calibration:** Initial target; calibrate on an OpenShift measurement pass. If
real surfaces routinely produce >5 findings, raise the threshold or tighten collapse
rules - do not ship a budget that fires on every run.

**If over budget:** Collapse by rule with counts; show top 5 by severity; link to full
JSON.

**Measurement:** Fixture app clean pass = 0 findings. Fixture broken = exactly 3 (one per
layer). OpenShift measurement pass: track findings per surface for calibration.

**Rip-out tie-in:** Exceeding budget without collapse is a top disable trigger (see
[journeys.md](./journeys.md)).

---

## First-run experience

**Goal:** One command to first finding in **under five minutes**, no custom config.

**Path (target):**

1. Add usabl to the app as the README describes. For 0.3.0, run
   `npx usabl install --browser` in the app root to install the matching Chromium build.
2. Run `npx usabl init` to scaffold `usabl.config.json` and `usabl.routes.json` for your
   app, or clone the [usabl-app](https://github.com/usabl-dev/usabl-app) sample, which
   ships `usabl.config.json`.
3. `npm run dev` to start the app the config points at, then `npx usabl check`. Targets
   come from `usabl.config.json`; `check` takes no URL argument.

**Success metric:** time from install to the first actionable finding, with no custom
configuration beyond the documented defaults.

**Stranger test:** Have someone new to usabl follow the README quickstart; record time and
blockers in an issue.

**Status:** Open until the stranger test runs on the README quickstart.

---

## Overlay and HUD (partial)

- Live HUD v1 committed; design pass and caption phrasing open.
- Caption rule: label as **accessibility preview**, not "screen reader output."
- Phrasing spike: table vs Guidepup vs Orca notes - decision open; refuse per-reader
  phrasing product either way.

---

## Docs output honesty (four states)

The `usabl docs --html` page renders artifacts; it never mints a verdict. Each artifact
reads as one of four states, and the states are separated in words, not by color:

- **Verified.** The artifact is bound to a minted receipt and its entries carry per-entry
  evidence. Only this state reads as proof.
- **Not proof (expectation).** The artifact is bound to a receipt but no per-entry evidence
  was minted, so its entries are expectations, not per-element proof. The alt-text manifest
  is the current example: it binds to a receipt but mints no per-entry evidence.
- **Not verified (observation).** The artifact is not bound to any receipt, so it is an
  observation of what the interface announced, with no receipt claim.
- **Out of date.** The artifact was made from another git tree than the current one, or it
  records no tree, so it is not proof for the code as it is now, whatever receipt it names.
  The card names both trees and says to run `usabl docs` again. This state outranks the
  other three.

An alt-text manifest drafted from the page, because no content requirement covers the
surface, also carries a "Drafted from the page" note under its state. The note says the
text came from the page, usabl did not check it, and a person must review every entry.
Such a card is never verified, because its entries carry no evidence. Its state line calls
the entries text drafted from the page, never expectations, because nobody wrote them as
what the page must say. A drafted manifest with no entries says the page showed no images,
so it reads apart from a requirement manifest with no entries.

The overlay and HUD follow the caption rule above: label live output as an accessibility
preview, never as verified proof.

---

## Self-check: dogfooding surfaces

Before a release, run the harness on:

- [ ] HUD / overlay page
- [ ] Fleet evidence view
- [ ] PR comment HTML template

Same bar as every published page. The harness has already caught a real finding on a
published presentation page.

---

## Accessibility of usabl surfaces

Every shipped surface (HUD, fleet, PR comment, docs output) must meet:

- Reduced motion: respect `prefers-reduced-motion`
- Contrast: PatternFly tokens, no hard-coded low-contrast grays
- Keyboard: all actions reachable without pointer

**Status:** Open - track per surface in build week.

---

## Error and failure UX

When usabl itself breaks (Playwright crash, page timeout, render failure, network
error), the developer must see a clear, honest outcome - never a false `verified` or a
silent pass.

**Rules:**

1. **Tool failure never mints `verified` and never mints a receipt.** A provider that
   throws or is denied a capability becomes a coverage gap, which resolves to `not_covered`
   (exit 3). An unhandled crash in `run()` fails open to exit 4 with `verdict: null`.
   Receipts carry no error field, because a receipt exists only for a `verified` run.
2. **Message to the developer:** open with the state and the exit code, say what it means,
   give the next step, then the gate summary with the crash or gap reason. On the Stop hook
   and in the pull request comment the summary sits inside the untrusted frame. The
   self-check prints no next step: it is advisory, and the Stop hook is the gate. A failed
   run reads "NO VERDICT: RUN FAILED (exit 4)" and never names the word "verified" in any
   form, so it cannot be skimmed as a pass. It says to run again or check by hand, then
   gives the reason.
3. **Timeouts:** the shipped bounds are the keyboard-walk 15s wall-clock cap and the 50-tab
   transcript cap. A timed-out scan becomes a gap and lands on `not_covered`, which blocks.
   There is no timeout-as-warn mode and no configurable per-surface budget yet; usabl is on
   or off.
4. **Overlay failure:** if the harness cannot connect to the dev server, the overlay shows
   a single-line status, "usabl could not load a result, so it can say nothing about this
   screen. Check the dev server log." No phantom findings.
5. **Partial results:** if some screens scan and others gap, the scanned findings are still
   surfaced. With no new failure, a gap holds the verdict at `not_covered` (incomplete proof).
   With a new deterministic failure, the failure outranks the gap and the verdict is
   `regression`. A gap is usually infrastructure, and a new failure is usually the change under
   test, so letting an unrelated broken screen hide "you broke this" would quiet usabl exactly
   when it has the most useful thing to say. Both verdicts block, and the summary line reports
   the gap count under either verdict, so a partial run is never presented as a whole one.
6. **Stop hook and self-check exit 0 for any result they reach.** They never block through
   an exit code. The stop hook exits 0 for every stop it answers, a failed check included,
   and blocks by emitting a `{ decision: 'block' }` object on stdout, so a wedged hook can
   never trap the operator with a non-zero exit. Self-check exits 0 for any result it
   reaches, a failed run included, and 2 or 4 when it cannot run: 2 when there is no
   `usabl.config.json`, and 4 when another error stops it before it reaches a result, such
   as a config it cannot parse. Both exit 2 when the command line is refused, such as for an
   unknown flag.

**Rip-out tie-in:** Silent failures that look like "everything passed" are worse than
noisy failures. Teams disable tools that lie about success.

---

## Adoption: brownfield path (on/off, not modes)

usabl is on or off. There are no partial modes, no per-surface strictness, and no
lasting observe mode. Teams adopt on brownfield codebases using the ratchet and waivers,
not by weakening the tool.

### How brownfield adoption works

| Step | What happens | Who decides | Rollback |
|---|---|---|---|
| **Install** | usabl on: CLI, stop hook, CI, overlay, docs output. One standard. | Morgan enables | Remove usabl |
| **First run** | Check existing surfaces; accept evidence floor for known debt | Morgan + Alex agree | Re-run with updated floor |
| **Waivers** | Known issues get waivers with owner and expiry. New, unwaived violations block. | Code owner per waiver | Remove waiver (the finding blocks again only if it is new against the floor) |
| **Steady state** | The floor comes down through `usabl floor prune`; waivers expire on their dates and become inert. The fleet-insights view (measurement-only) shows the trend. Policy changes require `approval_required`. | Team | - |

### Key points

- **No observe mode.** When usabl is on, `not_covered` blocks and regressions block.
  Existing known debt is in the evidence floor, not silently passing.
- **There is no advise mode.** No switch turns gating off. Deterministic findings gate.
  Only findings from checks that are not approved to block a run are advisory: voice lane
  findings whose class no team promoted, silent change findings, findings from the optional
  engines, and findings from a requirement no person has approved yet, including the one
  that says it could not be checked. Every surface lists them in an "Advisory (non-gating)"
  group of their own, and they never block. Nothing produces `model-judgment` findings yet.
- **Waivers are the debt path.** One finding, one owner, one expiry. Not "this page
  is advisory." An expired waiver is inert; the finding is then carried if the floor holds
  its identity and blocks only if it is new against the floor.
- **Config changes are guarded.** Changing policy triggers `approval_required` - the
  tool's own guard prevents silent weakening.
- **Coverage grows as the team works.** It does not require Design to declare epic scope.
  Most PRs that do not touch UI get "nothing to check" (idle). First UI PR on an
  unmapped page gets `not_covered` until the surface is discoverable.
