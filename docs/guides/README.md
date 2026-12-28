# Guides

Start with the [README](../../README.md) for setup and the
[0.3.1 release notes](../releases/v0.3.1.md) for upgrade steps. To upgrade from 0.2.2,
read the [0.3.0 release notes](../releases/v0.3.0.md) first.

The [walkthrough](https://usabl-dev.github.io/usabl/usabl-walkthrough.html),
[system guide](https://usabl-dev.github.io/usabl/how-usabl-works.html) and
[code walkthrough](https://usabl-dev.github.io/usabl/code-walkthrough.html) describe version 0.2.2.

## Choose the job you are doing

- [Try usabl on the sample app](proof-loop.md) to see how a change introduces
  accessibility barriers and how usabl reports the repair.
- [Test and report](test-and-report.md): test with keyboard, assistive technology,
  and product judgment, then file a report that someone else can reproduce.
- [How sensitive is usabl](how-sensitive-is-usabl.md): put declared defects on pages and
  see which ones the checks catch, with `usabl verify sensitivity`.
- [Check the built page against the design](design-input.md): turn the accessibility
  stamps in a Figma file into requirements, and check them on the built page.
- [Map screens when init writes no route manifest](map-screens.md): add surfaces or write
  `usabl.routes.json` yourself when your router gives init no route.
- [Set up the CI gate](ci-gate.md): what `usabl install --ci` writes and fills in, and
  the steps it leaves to you.
- [Make a contribution](make-a-contribution.md) explains how to set up a fork,
  test a change, sign off commits and open a pull request.

You do not need to complete every guide. Choose the one that matches the work you
are taking on.
