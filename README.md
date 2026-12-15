# usabl

![Version](https://img.shields.io/badge/version-0.2.2-blue?style=flat-square)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![CI](https://github.com/usabl-dev/usabl/actions/workflows/usabl.yml/badge.svg?branch=main)](https://github.com/usabl-dev/usabl/actions/workflows/usabl.yml)

usabl checks the screens affected by a code change for accessibility barriers.
It compares what it finds with the barriers your team has already recorded.

A `verified` result means the checks found no blocking issues on the screens they
tested. The result applies only to those screens and checks. Review the coverage
report to see which screens usabl checked and which it could not check.

[Read the walkthrough](https://usabl-dev.github.io/usabl/) to see a sample check.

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

Use Node.js 22 or later and Git 2.30 or later. These commands build version 0.2.2
from source in a folder next to your app. The [development features](#development-features)
below require a build from `main`.

```bash
git clone --branch v0.2.2 https://github.com/usabl-dev/usabl.git
cd usabl
npm ci
npm run build
npx playwright install chromium
```

On Linux, if Playwright reports missing system libraries, run
`npx playwright install --with-deps chromium` instead.

Add the release to your app.

```bash
cd ../your-app
npm install --save-dev file:../usabl
```

## Quick start

Start your app's development server. Run these commands one at a time. Review
and commit each draft before you run the next command. usabl requires committed
policy files.

```bash
npx usabl init       # draft usabl.config.json and usabl.routes.json
npx usabl baseline   # record existing barriers in .usabl-evidence.json
npx usabl check      # check a change against the baseline
```

Choose the integrations you need. Run `doctor` to check your setup.

```bash
npx usabl install --overlay       # browser overlay in Vite
npx usabl install --claude        # Claude Code Stop hook
npx usabl install --claude-skill  # /usabl-check and /usabl-fix skills
npx usabl install --cursor        # Cursor stop hook, command and rule
npx usabl install --ci            # pull request checks in GitHub Actions
npx usabl doctor
```

In version 0.2.2, `install --ci` writes `.github/workflows/usabl-gate.yml`.
Replace both occurrences of `PIN_TO_A_TRUSTED_USABL_COMMIT` with the full
40-character ID of a trusted usabl commit. Follow the installer's instructions
for the checkout token and the required status check.

To try usabl on an app with known barriers, use the
[usabl-app](https://github.com/usabl-dev/usabl-app) sample.

## Development features

These examples use the development build for 0.3.0. To try it, use `main` in
place of `v0.2.2` in the clone command above. Skip `npx playwright install chromium`.
After adding usabl to your app, run `npx usabl install --browser` from the app root.
This installs the Chromium version usabl uses, even when your app uses a different
Playwright version. Install any missing system libraries it lists and run
`npx usabl doctor`.

Before baseline, set `reachedWhen` on each app screen that runs scripts. For example,
add `"reachedWhen": "#orders-table, #orders-empty"` to the orders surface in
`usabl.config.json` if those elements appear only once its data has loaded. Choose
something unique to the loaded screen. Shared navigation can appear too early.
Without a signal, usabl reports a coverage gap on scripted app screens.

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

### Development integrations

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

In a clean development build, `install --ci` uses the commit recorded in
`dist/build-info.json` for the engine and writes a debt history workflow.
If the build had uncommitted changes, untracked files that Git includes or no Git
history, the installer leaves a placeholder and tells you which line to edit.
The package release check requires a full commit ID and `clean: true` in the build
record. The development workflows need no checkout token. They use `appBaseUrl`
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

Version 0.2.2 is an early release. On the development branch, CI runs unit tests
and integration tests in Chromium. On the [usabl-app](https://github.com/usabl-dev/usabl-app)
sample, the checks blocked a change that introduced a barrier and verified the repair.

### Known limits of the development build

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

- [Walkthrough](https://usabl-dev.github.io/usabl/): the whole product in one page.
- [How usabl works](https://usabl-dev.github.io/usabl/how-usabl-works.html): result
  rules, the trust model, and the surfaces.
- [Code walkthrough](https://usabl-dev.github.io/usabl/code-walkthrough.html): the
  source, system by system.
- [Guides](https://github.com/usabl-dev/usabl/tree/main/docs/guides): run the proof
  loop, test and report, and how the project is developed.
- [Changelog](CHANGELOG.md)

## Contributing

usabl is not accepting pull requests yet. Bug reports and feedback are welcome through
the [issue forms](https://github.com/usabl-dev/usabl/issues/new/choose).

- [CONTRIBUTING.md](CONTRIBUTING.md): what the project accepts today.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): how people in this project treat each other.
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.

## License

Apache License 2.0. See [LICENSE](LICENSE).
