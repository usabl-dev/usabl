# usabl

![Version](https://img.shields.io/badge/version-0.3.0-blue?style=flat-square)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![CI](https://github.com/usabl-dev/usabl/actions/workflows/usabl.yml/badge.svg?branch=main)](https://github.com/usabl-dev/usabl/actions/workflows/usabl.yml)

usabl checks the screens affected by a code change for accessibility barriers.
It compares what it finds with the barriers your team has already recorded.

A `verified` result means the checks found no blocking issues on the screens they
tested. The result applies only to those screens and checks. Review the coverage
report to see which screens usabl checked and which it could not check.

[Read the 0.2.2 walkthrough](https://usabl-dev.github.io/usabl/usabl-walkthrough.html) to see a sample check.

[0.3.0 release notes and upgrade steps](docs/releases/v0.3.0.md)

## How it works

- **Repeatable checks.** usabl runs checks in Chromium. They include axe-core,
  rules for PatternFly components and a keyboard test. An AI assistant can help
  fix a barrier. usabl runs these checks without calling an AI model.
- **One verdict.** A completed check returns `verified`, `regression`,
  `approval_required` or `not_covered`. A run that checks nothing or cannot finish
  returns no verdict. It gives you no evidence of a pass.
- **Existing barriers.** usabl records accepted barriers in a baseline called the
  evidence floor. By default, these barriers do not block a change.
- **Where checks run.** Run usabl from the command line, a browser overlay,
  Playwright tests or a pull request. A Stop hook can also run checks when an
  AI assistant finishes a task.
- **Pull request policy.** Continuous integration (CI) reads policy from the
  trusted base branch. A change cannot weaken the rules used to check it.

## Install

Check [npm](https://www.npmjs.com/package/usabl?activeTab=versions) for `0.3.0`.
Until npm lists it, use `usabl@0.3.0-rc.1` in the command below. An install
without a version selects the `0.0.0` placeholder until `latest` changes.
For the previous source release, see the
[0.2.2 instructions](https://github.com/usabl-dev/usabl/tree/v0.2.2#readme).

Use Node.js 22 or later and Git 2.30 or later. In your app directory, run

```bash
npm install --save-dev --save-exact usabl@0.3.0
npx usabl install --browser
```

The second command installs the Chromium version usabl uses. Install any missing
system libraries it lists, then run `npx usabl doctor`.

## Quick start

1. Start your app's development server. Run `npx usabl init` to draft
   `usabl.config.json` and `usabl.routes.json`. In a monorepo, use
   `npx usabl init --app packages/admin` with your app's directory.
2. Review the routes and files. Match `appBaseUrl` and each screen URL to the
   running server. For each app screen that runs scripts, set `reachedWhen` in
   `usabl.config.json`. Choose content unique to the loaded screen. For example,
   use `"reachedWhen": "#orders-table, #orders-empty"` if one of those elements
   appears only after the orders load. Shared navigation and empty containers can
   appear too early. Commit the configuration and routes.
3. Run `npx usabl baseline`. If a screen has a coverage gap, fix the cause before
   recording the baseline. Review and commit `.usabl-evidence.json`.
4. Edit a file that renders a mapped screen. Run `npx usabl check` with the change
   in your working tree. An unchanged app returns `IDLE`.

Choose the integrations you need. Run `doctor` to check your setup.

```bash
npx usabl install --overlay       # browser overlay in Vite
npx usabl install --claude        # Claude Code Stop hook
npx usabl install --claude-skill  # /usabl-check and /usabl-fix skills
npx usabl install --cursor        # Cursor stop hook, command and rule
npx usabl install --ci            # pull request checks in GitHub Actions
npx usabl doctor
```

To try usabl on an app with known barriers, use the
[usabl-app](https://github.com/usabl-dev/usabl-app) sample.

## More commands

```bash
npx usabl session             # save a sign-in session for protected screens
npx usabl brief               # list affected screens and checks
npx usabl debt                # list recorded barriers and their age
npx usabl verify sensitivity  # test the checks on sample pages
```

### What the checks found

On the [sample pages](src/measure/sensitivity/catalog.ts), 25 of 28 deliberate
defects produced findings that would block a change. The checks missed a control
removed from the Tab order and a menu that failed to open with Enter. A broken
live region produced only an advisory finding. A live region is part of a page
that can report updates to assistive technology. The counts apply only to the
sample pages.

The [sensitivity guide](docs/guides/how-sensitive-is-usabl.md) explains how to
read each result and see which rules the samples leave untested.

### When a finding blocks a change

- **Overdue barriers.** If you enable `debtPolicy.enforce` and set deadlines,
  overdue barriers can block a change on affected screens. On extra screens
  checked only because they share code, overdue barriers produce warnings.
- **Voice requirements.** usabl can check what the browser exposes after an
  interaction. These checks are advisory by default. List the requirement
  classes that should block a change in `promotedObligations` in the trusted
  configuration.

The history workflow trusts the app on the default branch. When two consecutive
scans find fewer instances of a barrier than the baseline allows, usabl lowers the
allowed count. If two scans of the same source tree disagree about that barrier,
usabl restores its count from the committed baseline.

### Integrations

Once you commit the configuration on a setup branch, you can use the Stop hook
there. It reports that the policy still needs approval. The pull request check
asks a code owner to approve it.

For webpack, `install --overlay` prints the two lines to add to your development
configuration.

```js
const { UsablWebpackPlugin } = require('usabl/webpack');
// Add this instance to the plugins array.
new UsablWebpackPlugin({ cwd: __dirname }),
```

The plugin does nothing unless webpack runs in development mode.

In a clean build, `install --ci` uses the commit recorded in
`dist/build-info.json` for the engine and writes a debt history workflow.
If the build had uncommitted changes, untracked files that Git includes or no Git
history, the installer leaves a placeholder and tells you which line to edit.
The package release check requires a full commit ID and `clean: true` in the build
record. The generated workflows need no checkout token. They use `appBaseUrl`
from `usabl.config.json`. See the [CI gate guide](docs/guides/ci-gate.md).

## What usabl does not do

- A passing run cannot establish conformance with the Web Content Accessibility
  Guidelines (WCAG). Many criteria need human judgment. For example, a check can
  detect missing alternative text for an image. A person must decide whether the
  description is useful.
- The keyboard transcript reports what Chromium exposed at each stop.
  Live region text alone cannot tell you what someone heard. Test with screen
  readers and people who use them.

## Status

Version 0.3.0 is intended for team pilots. CI runs unit tests and integration
tests in Chromium. On the [usabl-app](https://github.com/usabl-dev/usabl-app)
sample, the checks blocked a change that introduced a barrier and verified the repair.

### Known limits

- Route discovery supports React apps. The overlay supports Vite and
  webpack-dev-server. Other bundlers are unsupported.
- usabl has not been load tested against a large fleet of applications.
- Screens behind a login need a stored session. Run `npx usabl session` once to sign in
  and save one (it needs `.usabl/` in `.gitignore`), or set `USABL_STORAGE_STATE`. usabl
  detects many sign-in pages and reports them as gaps, but not every kind.
- The generated CI workflow builds the pull request in a job with no secrets and
  checks the built app in a separate job. The app must build to static files.
  Set `appBaseUrl` to a local HTTP address with a port, such as
  `http://127.0.0.1:5173`. The unedited workflow still needs a GitHub runner test.

## Documentation

- [0.2.2 walkthrough](https://usabl-dev.github.io/usabl/usabl-walkthrough.html) shows a sample check.
- [How usabl works in 0.2.2](https://usabl-dev.github.io/usabl/how-usabl-works.html) explains the verdicts and trust model.
- [0.2.2 code walkthrough](https://usabl-dev.github.io/usabl/code-walkthrough.html) describes the source code.
- The [guides](https://github.com/usabl-dev/usabl/tree/main/docs/guides) cover setup,
  screen mapping, design requirements, testing and pull request checks.
- [Changelog](CHANGELOG.md)

## Contributing

usabl is not accepting pull requests yet. Bug reports and feedback are welcome through
the [issue forms](https://github.com/usabl-dev/usabl/issues/new/choose).

- [CONTRIBUTING.md](CONTRIBUTING.md): what the project accepts today.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): how people in this project treat each other.
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.

## License

Apache License 2.0. See [LICENSE](LICENSE).
