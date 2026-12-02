# Contributing to usabl

usabl is not accepting pull requests yet. The maintainer is taking the project to a
stable point first. A pull request from outside the project will be closed without
review.

You can still help:

- **Report a bug.** Use the
  [bug report form](https://github.com/usabl-dev/usabl/issues/new?template=bug_report.yml).
  A wrong verdict, a missing gap, or a confusing message counts as a bug.
- **Request a feature.** Use the
  [feature request form](https://github.com/usabl-dev/usabl/issues/new?template=feature_request.yml),
  and describe the problem before the solution.
- **Ask a question or give feedback.** Use the
  [question form](https://github.com/usabl-dev/usabl/issues/new?template=question.yml).
- **Report a security problem privately.** Do not open an issue. Follow
  [SECURITY.md](SECURITY.md).

Contributions will open later. This file will say when.

## Rules for everyone

- Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- usabl is licensed under [Apache-2.0](LICENSE).
- Every commit from a contributor is signed off under the Developer Certificate of Origin.
  See below.

## Developer Certificate of Origin (DCO)

Every commit in a pull request from a contributor must be signed off. Pull requests opened
by the maintainer are not checked.

A sign-off is a line at the end of the commit message:

```text
Signed-off-by: Your Name <you@example.com>
```

With it, you state that you agree to the
[Developer Certificate of Origin 1.1](https://developercertificate.org/). In short: you
have the right to submit the change under the project's license, because you wrote it
or because it comes from work under a compatible open source license, and you understand
that the contribution and your sign-off are kept in the public record. Read the full text
before your first sign-off.

- **Add it with `git commit -s`.** Git takes the name and email from your Git settings.
  The email must match the commit's author email.
- **Fix commits you already made.** Run `git fetch origin` first, so `origin/main` is
  current, then `git rebase --signoff origin/main` and `git push --force-with-lease`.
  The rebase signs off as you, so use it only on your own commits. Each author signs off
  their own commits.
- **The `dco` check in CI** fails a contributor's pull request that has any commit without a
  sign-off from its author. Merge commits are not checked, and neither are pull requests
  opened by the maintainer. The maintainer answers for every commit in a pull request they
  open, including commits taken from a contributor, and checks those sign-offs by hand.
- **Only a person signs off.** If an AI coding assistant helped with a commit, the
  person who submits the change signs off and answers for all of it. Do not add a
  sign-off or a co-author line for an AI tool.

## How this project is developed

These documents describe how the maintainer develops usabl. They are published so the
process is open to read. They are not an invitation to send pull requests.

- **By hand:** [docs/guides/make-a-contribution.md](docs/guides/make-a-contribution.md)
  covers setup, the commands to run, the trust-critical paths, and what review checks.
- **With an AI coding agent:** [AGENTS.md](AGENTS.md) holds the rules that Codex,
  Cursor, Copilot, Claude Code, and other agents read in this repository.

Every change is reviewed and approved by the maintainer, @eparenti, who is the only
code owner. CI must pass before a change can merge.
