# Contributing to usabl

We welcome pull requests for docs, tests, bug fixes and new checks. If this is
your first contribution, try a setup step, improve an example or add a test
for a missed barrier.

1. Find an [open issue](https://github.com/usabl-dev/usabl/issues) or
   [open one](https://github.com/usabl-dev/usabl/issues/new/choose).
   Describe the problem and the result you expect.
2. Follow [Make a contribution](docs/guides/make-a-contribution.md) to fork the
   repository, install dependencies and create a branch.
3. For a behavior change, show a failing test and the passing result after your
   fix. For docs, name the question and check the answer. Run `npm run check`.
4. [Sign off each commit](#developer-certificate-of-origin-dco) with
   `git commit -s`. Push to your fork and open a pull request against
   `usabl-dev/usabl` on `main`. Link the issue and include your test results.

## Report a problem

- **Report a bug.** Use the
  [bug report form](https://github.com/usabl-dev/usabl/issues/new?template=bug_report.yml).
  Use it for a missed barrier, unclear output or a docs error.
- **Request a feature.** Use the
  [feature request form](https://github.com/usabl-dev/usabl/issues/new?template=feature_request.yml),
  and describe the problem before the solution.
- **Ask a question or give feedback.** Use the
  [question form](https://github.com/usabl-dev/usabl/issues/new?template=question.yml).
- **Report a security problem privately.** Follow [SECURITY.md](SECURITY.md)
  if usabl leaks data or reports `verified` after skipping a required screen,
  scanning the wrong page or crashing. If you are unsure, report it privately.

## Rules for everyone

- Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- usabl is licensed under [Apache-2.0](LICENSE).
- Every commit from a contributor is signed off under the Developer Certificate of Origin.
  See below.

## Developer Certificate of Origin (DCO)

Sign off each commit you contribute. The automated sign-off check skips pull requests
opened by the maintainer.

A sign-off appears at the end of the commit message.

```text
Signed-off-by: Your Name <you@example.com>
```

Read the [Developer Certificate of Origin 1.1](https://developercertificate.org/)
before signing off. Your sign-off confirms that you have the right to submit
the change under the project's license. Your contribution and sign-off become
part of the public record.

- **Add it with `git commit -s`.** Git takes the name and email from your Git settings.
  The email must match the commit's author email.
- **Fix a missing sign-off.** If only your last commit needs a sign-off, run
  `git commit --amend --no-edit -s` with a clean working tree. For several commits
  that you wrote, run `git fetch upstream main` and `git rebase --signoff upstream/main`
  on your branch. Each author must sign off their own work. If you already pushed
  the branch, update your fork with `git push --force-with-lease origin HEAD`.
- **The automated `dco` check** fails a contributor's pull request that has any commit without a
  sign-off from its author. Merge commits are not checked, and neither are pull requests
  opened by the maintainer. The maintainer answers for every commit in a pull request they
  open, including commits taken from a contributor, and checks those sign-offs by hand.
- **Only a person signs off.** If an AI coding assistant helped with a commit, the
  person who submits the change signs off and answers for all of it. Do not add a
  sign-off or a co-author line for an AI tool.

## Review

GitHub may wait for a maintainer to approve a workflow run from your fork.
You can leave the pull request open while you wait. The checks must pass and
the code owner, @eparenti, reviews the change before merge.

If you use an AI coding assistant, read [AGENTS.md](AGENTS.md). Review its
changes and disclose the assistance in your pull request.
