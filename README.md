# usabl

![Version](https://img.shields.io/badge/version-0.3.0-blue?style=flat-square)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![CI](https://github.com/usabl-dev/usabl/actions/workflows/usabl.yml/badge.svg?branch=main)](https://github.com/usabl-dev/usabl/actions/workflows/usabl.yml)

usabl checks the screens a code change affects for new accessibility barriers.

In a local test of the PatternFly React seed, removing the refresh button’s accessible
name blocked the change. usabl named the rule and source line. Restoring the name
returned a verified result. [See the example](https://usabl-dev.github.io/usabl/#example).

[Product page](https://usabl-dev.github.io/usabl/) · [Version 0.2.2 walkthrough](https://usabl-dev.github.io/usabl/usabl-walkthrough.html)

## Install

Use Node.js 22 or later and Git 2.30 or later. From your app directory, install usabl
as a development dependency and install its browser.

```bash
npm install --save-dev --save-exact usabl@0.3.0
npx playwright install chromium
```

## Quick start

Start your app’s dev server. Run each command after you review and commit the files from the previous step.

1. Run `npx --no usabl init` to draft the configuration and routes. If the server address differs, update the protocol, host and port in both `appBaseUrl` and each `surfaces[].url` in `usabl.config.json`. Keep the route paths.
2. Run `npx --no usabl baseline` to scan each mapped screen twice. If it names an unmapped shared file, add that file to the affected screens and run the baseline again. Review and commit the evidence file.
3. Change a file that renders a mapped screen. Run `npx --no usabl check` to check that change. An unchanged app returns `IDLE`.

## How it works

- **Repeatable checks only.** Results come from axe-core, a PatternFly rulepack, and a
  keyboard walk in a real Chromium browser. usabl calls no AI model. An AI assistant can
  fix a barrier, but it cannot decide the result.
- **One verdict.** A run that checked something returns `verified`, `regression`,
  `approval_required`, or `not_covered`. A run that had nothing to check, or that could
  not finish, returns no verdict. No verdict is not a pass.
- **Existing debt does not block.** usabl records the barriers already in your app as an
  evidence floor. Only new barriers block, so you can adopt it without fixing everything
  first. When two consecutive observations of a finding on the default branch fall below its
  allowance, usabl lowers that allowance. The history workflow trusts the app on that branch.
  If two scans of the same source tree record different counts for the finding, usabl restores
  its allowance to the count in the committed baseline.
  `usabl debt` lists the findings that remain and their age.
- **One engine, many places.** The same engine runs in the command line, a browser
  overlay, an AI assistant's Stop hook, a pull request check, and your Playwright tests.
  It can also check your product documentation.
- **A pull request cannot grade itself.** In CI, policy is read from the trusted base
  branch, so a change cannot weaken the rules it is checked against.

A team that sets usabl up on a branch can use the Stop hook there: once the config is
committed, each stop checks the branch with the branch's own policy, its verdict line
says that policy is not approved yet, and CI asks a code owner to approve it on the pull
request.

Then set up the other places usabl runs, one per command:

```bash
npx usabl install --overlay       # browser overlay in the Vite or webpack dev server
npx usabl install --claude        # Claude Code Stop hook
npx usabl install --claude-skill  # /usabl-check and /usabl-fix skills
npx usabl install --cursor        # Cursor stop hook, command, and rule
npx usabl install --ci            # pull request gate and debt history for GitHub Actions
npx usabl session                 # sign in once, for screens behind a login
npx usabl doctor                  # reports what is set up and what is missing
npx usabl brief                   # lists the screens a task reaches, its checks, and what done means
```

In a webpack app, `install --overlay` does not edit your config. It prints the two lines
to add to the development config, for example:

```js
const { UsablWebpackPlugin } = require('usabl/webpack');
// in the plugins array of the development config:
new UsablWebpackPlugin({ cwd: __dirname }),
```

The plugin does nothing unless webpack runs in development mode.

`install --ci` writes the workflows with the engine pinned to the commit your usabl copy
was built from, so a clean build of a release tag needs no hand edit. The build records
that commit in `dist/build-info.json`. A dirty tree is one with an uncommitted change or
any untracked file that git does not ignore. If the copy was built from a dirty tree, or
outside git, the record has `clean: false` or no commit, the pin stays a placeholder, and
the command names the line to edit. A publish from such a build stops: `prepublishOnly`
fails unless the record holds a full commit SHA and `clean: true`. The workflows need no secret, and they take the app's host and port from
`appBaseUrl` in `usabl.config.json`. The command ends with only the steps still needed. See
the [CI gate guide](docs/guides/ci-gate.md).

To try usabl on an app with known barriers first, use the
[usabl-app](https://github.com/usabl-dev/usabl-app) sample.

## What usabl does not do

- It does not claim an app is accessible or compliant. Its checks follow WCAG 2.2 AA,
  and many criteria need a person to judge.
- It does not replace expert audits or testing with people who use assistive
  technology.
- It does not judge quality. It can prove an image has alternative text. It cannot
  prove the text is useful.
- The virtual screen reader check is built and tested, but it is not part of the result
  yet.

## Status

[Version 0.3.0 release notes and upgrade steps](docs/releases/v0.3.0.md).

What has been proven, and on what:

- Unit tests for the engine, the gate, and every surface, and integration tests in a
  real Chromium, run in CI on every pull request.
- The full loop (break, block, repair, verify) has been run on the
  [usabl-app](https://github.com/usabl-dev/usabl-app) sample, a PatternFly 6 app with
  known barriers.
- usabl mechanically checks 21 of the 55 WCAG 2.2 Level A and AA criteria.

Known limits:

- Route discovery is built for React apps. The development overlay supports Vite and
  webpack-dev-server; rspack, Next.js, and other bundlers are not supported yet.
- usabl has not been load tested against a large fleet of applications.
- Screens behind a login need a stored session. Run `npx usabl session` once to sign in
  and save one (it needs `.usabl/` in `.gitignore`), or set `USABL_STORAGE_STATE`. usabl
  detects many sign-in pages and reports them as gaps, but not every kind.
- The CI workflow that `usabl install --ci` writes builds the engine from a commit of
  this repository, pinned to the commit your copy was built from. It builds the pull
  request in a job with no secrets and judges the built app in a separate job. So the app
  must build to static files, and `appBaseUrl` must be a loopback http address with a
  port, such as `http://127.0.0.1:5173`. The workflow as this version writes it has not
  yet run on a GitHub runner with no edits.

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
