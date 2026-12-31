# Try usabl 0.3.1 on a sample app

Run the checks on four screens, introduce known barriers and see what changes
after a repair. You need Node.js 22, npm and Git 2.30 or later. Use a new copy
of the [sample app](https://github.com/usabl-dev/usabl-app). The demo commands
edit `src/demo/scenarios.ts`.

## Start the sample app

Use the [revision tested with 0.3.1](https://github.com/usabl-dev/usabl-app/commit/238f2e6d0f8e88fab66df825a6d032e61ba2d210).
This revision already includes screen mappings, readiness checks and a baseline.
It normally looks for a local copy of usabl in `../usabl`. Specifying the
version replaces that link with the package from npm.

```bash
git clone https://github.com/usabl-dev/usabl-app.git
cd usabl-app
git switch --detach 238f2e6d0f8e88fab66df825a6d032e61ba2d210
npm install --save-dev --save-exact usabl@0.3.1
npx usabl install --browser
npm exec --no -- usabl --version
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

The version command should print `0.3.1`. Keep the server running. Open
`http://127.0.0.1:5173`. If that port is in use, free it before starting
the demo. The screen URLs in `usabl.config.json` use that port.

## Introduce the barriers

Open a second terminal in `usabl-app`. Run each command separately.

```bash
npm run demo:break
npm exec --no -- usabl check
```

Expect `REGRESSION` and exit code 1. The check should flag a button without
an accessible name on Deployments and a dialog that leaves focus behind on
Clusters. In the [development test](../releases/v0.3.1.md#what-the-development-tests-showed),
usabl reported ten new findings and reached all four screens.

## Repair and check again

```bash
npm run demo:repair
npm exec --no -- usabl check
```

Expect exit code 0 and a run record. The report says "No new accessibility barriers found by automated checks." The
repair keeps a change to the demo label so usabl still has a change to check.
Follow [Check by hand](../manual-checks.html) on the screens in the report.

If you get a coverage gap, check the server address and browser installation.
Use the [test and report guide](test-and-report.md) to record what happened.
Stop the server with `Ctrl+C` in the first terminal when you finish.

For your own app, follow the [quick start](../../README.md#quick-start).
The [sample app guide](https://github.com/usabl-dev/usabl-app/blob/main/README.md)
also covers the overlay, assistant hooks and pull request checks with a local
build of usabl.
