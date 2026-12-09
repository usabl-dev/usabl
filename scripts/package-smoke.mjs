import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    input: options.input,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (result.error) throw result.error;
  return result;
}

function failure(label, result) {
  return `${label} failed with exit ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

const workspace = await mkdtemp(join(tmpdir(), 'usabl-package-smoke-'));

try {
  const packed = run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', workspace]);
  assert.equal(packed.status, 0, failure('npm pack', packed));
  const report = JSON.parse(packed.stdout);
  const filename = report[0]?.filename;
  assert.equal(typeof filename, 'string', 'npm pack did not report an archive filename');

  // The packed package must survive its own lifecycle scripts, so these steps leave scripts on.
  // The tarball carries only dist and the changelog, so any script that points at a repository
  // file breaks them. A consumer met that as a failed pack in CI, and had to delete the script.
  const cleanApp = async (name) => {
    const dir = join(workspace, name);
    await mkdir(dir);
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: `usabl-${name}`, version: '1.0.0', private: true }, null, 2) + '\n',
    );
    return dir;
  };

  const tarballApp = await cleanApp('tarball-app');
  const tarballInstall = run('npm', ['install', '--no-audit', '--no-fund', join(workspace, filename)], {
    cwd: tarballApp,
  });
  assert.equal(tarballInstall.status, 0, failure('tarball install with scripts', tarballInstall));

  const version = run('npm', ['exec', '--no', '--', 'usabl', '--version'], { cwd: tarballApp });
  assert.equal(version.status, 0, failure('installed usabl version', version));
  assert.equal(version.stdout, report[0].version + '\n');

  const extracted = join(workspace, 'extracted');
  await mkdir(extracted);
  const untar = run('tar', ['-xzf', join(workspace, filename), '-C', extracted]);
  assert.equal(untar.status, 0, failure('tarball extract', untar));
  const unpacked = join(extracted, 'package');
  const repackDir = join(workspace, 'repack');
  await mkdir(repackDir);
  const repacked = run('npm', ['pack', '--json', '--pack-destination', repackDir], { cwd: unpacked });
  assert.equal(repacked.status, 0, failure('npm pack of the unpacked package with scripts', repacked));

  const folderApp = await cleanApp('folder-app');
  const folderInstall = run('npm', ['install', '--no-audit', '--no-fund', '--install-links', unpacked], {
    cwd: folderApp,
  });
  assert.equal(folderInstall.status, 0, failure('folder install of the unpacked package with scripts', folderInstall));

  const consumer = join(workspace, 'consumer');
  await mkdir(consumer);
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({ name: 'usabl-package-consumer', private: true, type: 'module' }, null, 2) + '\n',
  );

  const installed = run(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', join(workspace, filename)],
    { cwd: consumer },
  );
  assert.equal(installed.status, 0, failure('package install', installed));

  await writeFile(
    join(consumer, 'usabl.config.json'),
    JSON.stringify(
      {
        appBaseUrl: 'http://127.0.0.1:5173',
        uiFileGlobs: ['src/**'],
        discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
        surfaces: [],
        guardedPaths: [],
      },
      null,
      2,
    ) + '\n',
  );

  const setupCommands = [
    ['git', ['init', '--quiet']],
    ['git', ['config', 'user.name', 'usabl package smoke']],
    ['git', ['config', 'user.email', 'package-smoke@usabl.invalid']],
    ['git', ['add', 'package.json', 'package-lock.json', 'usabl.config.json']],
    ['git', ['commit', '--quiet', '-m', 'test: seed package consumer']],
  ];
  for (const [command, args] of setupCommands) {
    const result = run(command, args, { cwd: consumer });
    assert.equal(result.status, 0, failure(`${command} ${args.join(' ')}`, result));
  }

  const cli = join(consumer, 'node_modules', 'usabl', 'dist', 'cli.js');
  const checked = run(process.execPath, [cli, 'check', '--json'], { cwd: consumer });
  assert.equal(checked.status, 0, failure('installed usabl check', checked));
  assert.notEqual(checked.stdout.trim(), '', 'installed usabl check produced no Result JSON');

  const result = JSON.parse(checked.stdout);
  assert.equal(result.schemaVersion, 'usabl.result.v1');
  assert.equal(result.verdict, null);
  assert.equal(result.coverage.nothingToCheck, true);
  assert.equal(result.exitCode, 0);

  const checkedWithNpx = run('npx', ['--no-install', 'usabl', 'check', '--json'], { cwd: consumer });
  assert.equal(checkedWithNpx.status, 0, failure('installed npx usabl check', checkedWithNpx));
  assert.deepEqual(JSON.parse(checkedWithNpx.stdout), result);

  const commented = run(process.execPath, [cli, 'comment'], {
    cwd: consumer,
    input: checked.stdout,
  });
  assert.equal(commented.status, 0, failure('installed usabl comment', commented));
  assert.match(commented.stdout, /<!-- usabl-report -->/);
  // An idle run is a run that had nothing to check, and this proves the installed command still
  // says so and cannot be read as a pass. The heading now comes from the shared verdict line, so
  // it opens with NO VERDICT and carries the exit code, and the body is the one sentence that
  // states what idle means. The whole heading is matched, and so is that sentence, rather than a
  // fragment: a fragment would keep passing if the heading lost the words that make it honest.
  // The word verified must not appear at all, which is the property the old IDLE headline was
  // there to hold, and there is no receipt line, because a receipt exists only for a verified run.
  assert.match(commented.stdout, /^## usabl report: NO VERDICT: IDLE \(exit 0\)$/m);
  assert.match(
    commented.stdout,
    /^No UI files changed, so there was nothing to check\. No pass, no fail\.$/m,
  );
  assert.doesNotMatch(commented.stdout, /verified/i);
  assert.doesNotMatch(commented.stdout, /No receipt/);

  // The build record ships in the package, and the installed CLI pins the engine from it. With a
  // clean commit the workflows carry that commit; without one they keep the placeholder. Either
  // way the pin in the written gate is exactly what the record says, never a guess.
  const buildInfoPath = join(consumer, 'node_modules', 'usabl', 'dist', 'build-info.json');
  assert.equal(existsSync(buildInfoPath), true, 'dist/build-info.json is missing from the package');
  const buildInfo = JSON.parse(await readFile(buildInfoPath, 'utf8'));
  assert.equal(buildInfo.schemaVersion, 'usabl.build-info.v1');
  assert.equal(buildInfo.version, JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')).version);
  assert.ok(buildInfo.commit === null || /^[0-9a-f]{40}$/.test(buildInfo.commit), 'build-info.json commit is not a full SHA or null');
  const installedCi = run(process.execPath, [cli, 'install', '--ci'], { cwd: consumer });
  assert.equal(installedCi.status, 0, failure('installed usabl install --ci', installedCi));
  const pinned = buildInfo.commit !== null && buildInfo.clean === true;
  const expectedRef = pinned ? buildInfo.commit : 'PIN_TO_A_TRUSTED_USABL_COMMIT';
  for (const workflow of ['usabl-gate.yml', 'usabl-history.yml']) {
    const text = await readFile(join(consumer, '.github', 'workflows', workflow), 'utf8');
    const refs = text.split('\n').filter((line) => /^\s+ref: (?!\$)/.test(line));
    assert.deepEqual(refs, [`          ref: ${expectedRef}`], `${workflow} does not pin the engine to ${expectedRef}`);
  }
  if (pinned) {
    assert.match(installedCi.stdout, new RegExp(`commit ${buildInfo.commit}`));
  } else {
    assert.match(installedCi.stdout, /still the placeholder/);
  }

  const refused = run(process.execPath, [cli, 'check', '--ci'], { cwd: consumer });
  assert.equal(refused.status, 2, failure('installed usabl CI refusal', refused));
  assert.match(refused.stderr, /CI mode requires --trusted-ref/);

  // The docs surface must be reachable from the installed CLI, not just as a library import.
  // With no surfaces or requirements configured it emits an empty, well-formed artifact envelope.
  const docs = run(process.execPath, [cli, 'docs'], { cwd: consumer });
  assert.equal(docs.status, 0, failure('installed usabl docs', docs));
  const docsResult = JSON.parse(docs.stdout);
  assert.ok(Array.isArray(docsResult.artifacts), 'usabl docs did not emit an artifacts array');
  assert.equal(docsResult.artifacts.length, 0, 'usabl docs invented artifacts with no config');

  // usabl/docs is a library subpath export too, so prove it resolves from the installed package.
  const docsProbe = [
    "const m = await import('usabl/docs');",
    "for (const name of ['generateDocs', 'collectDocArtifacts', 'projectDocs']) {",
    "  if (typeof m[name] !== 'function') throw new Error(name + ' not exported');",
    '}',
    "process.stdout.write('docs-ok');",
  ].join('\n');
  const docsImport = run(process.execPath, ['--input-type=module', '-e', docsProbe], { cwd: consumer });
  assert.equal(docsImport.status, 0, failure('usabl/docs import', docsImport));
  assert.match(docsImport.stdout, /docs-ok/);

  // The Fleet Insights measurement harness ships as a library subpath export, deliberately
  // separate from the gate CLI. Prove usabl/measure resolves from the installed package.
  const measureProbe = [
    "const m = await import('usabl/measure');",
    "if (typeof m.runMeasurementOnly !== 'function') throw new Error('runMeasurementOnly not exported');",
    "process.stdout.write('measure-ok');",
  ].join('\n');
  const measure = run(process.execPath, ['--input-type=module', '-e', measureProbe], { cwd: consumer });
  assert.equal(measure.status, 0, failure('usabl/measure import', measure));
  assert.match(measure.stdout, /measure-ok/);

  // The webpack overlay plugin ships as usabl/webpack, and webpack stays the app's own dependency.
  // This consumer has no webpack installed, so both probes also prove the plugin loads without it.
  // The require form is the one a CommonJS webpack config, such as patternfly-react-seed's, uses.
  assert.equal(
    existsSync(join(consumer, 'node_modules', 'webpack')),
    false,
    'webpack was installed with usabl; it must stay an optional peer dependency',
  );
  const webpackImportProbe = [
    "const m = await import('usabl/webpack');",
    "if (typeof m.UsablWebpackPlugin !== 'function') throw new Error('UsablWebpackPlugin not exported');",
    "process.stdout.write('webpack-import-ok');",
  ].join('\n');
  const webpackImport = run(process.execPath, ['--input-type=module', '-e', webpackImportProbe], { cwd: consumer });
  assert.equal(webpackImport.status, 0, failure('usabl/webpack import', webpackImport));
  assert.match(webpackImport.stdout, /webpack-import-ok/);
  const webpackRequireProbe = [
    "const { UsablWebpackPlugin } = require('usabl/webpack');",
    "if (typeof UsablWebpackPlugin !== 'function') throw new Error('UsablWebpackPlugin not exported');",
    "process.stdout.write('webpack-require-ok');",
  ].join('\n');
  const webpackRequire = run(process.execPath, ['--input-type=commonjs', '-e', webpackRequireProbe], { cwd: consumer });
  assert.equal(webpackRequire.status, 0, failure('usabl/webpack require', webpackRequire));
  assert.match(webpackRequire.stdout, /webpack-require-ok/);
  // The plugin loads its loader from the file next to it, so the loader must be in the package.
  assert.equal(
    existsSync(join(consumer, 'node_modules', 'usabl', 'dist', 'webpack-loader.js')),
    true,
    'dist/webpack-loader.js is missing from the package',
  );

  const installedPackage = join(consumer, 'node_modules', 'usabl');
  const installedStopHook = join(installedPackage, 'dist', 'stop-hook-runner.js');
  const directHook = run(process.execPath, [installedStopHook], {
    cwd: consumer,
    input: '{invalid-json}',
  });
  assert.equal(directHook.status, 0, failure('installed Stop hook', directHook));
  assert.match(directHook.stderr, /NOT verified - the stop hook got input it could not read, so the stop went through and nothing was checked/);
  // Claude Code does not show that stderr on exit 0, so the same line goes out as a systemMessage.
  assert.equal(JSON.parse(directHook.stdout.trim()).systemMessage, directHook.stderr.trim());

  const linkedPackage = join(consumer, 'linked-usabl');
  await symlink(installedPackage, linkedPackage, 'dir');
  const linkedHook = run(process.execPath, [join(linkedPackage, 'dist', 'stop-hook-runner.js')], {
    cwd: consumer,
    input: '{invalid-json}',
  });
  assert.equal(linkedHook.status, 0, failure('linked Stop hook', linkedHook));
  assert.match(linkedHook.stderr, /NOT verified - the stop hook got input it could not read, so the stop went through and nothing was checked/);

  // The stable command wired into .claude/settings.json is `usabl stop-hook`. Prove it
  // resolves through the installed CLI and stays always-exit-0 with the same disclosure as
  // the raw runner, so the install --claude draft points at a real entry point.
  const stopHookCommand = run(process.execPath, [cli, 'stop-hook'], {
    cwd: consumer,
    input: '{invalid-json}',
  });
  assert.equal(stopHookCommand.status, 0, failure('installed usabl stop-hook', stopHookCommand));
  assert.match(stopHookCommand.stderr, /NOT verified - the stop hook got input it could not read, so the stop went through and nothing was checked/);

  // The generated hooks run `npm exec --no -- usabl stop-hook`, which runs the local bin and never
  // downloads a package. Prove that form resolves the local bin and behaves identically.
  const stopHookNpmExec = run('npm', ['exec', '--no', '--', 'usabl', 'stop-hook'], {
    cwd: consumer,
    input: '{invalid-json}',
  });
  assert.equal(stopHookNpmExec.status, 0, failure('installed npm exec --no -- usabl stop-hook', stopHookNpmExec));
  assert.match(stopHookNpmExec.stderr, /NOT verified - the stop hook got input it could not read, so the stop went through and nothing was checked/);

  // A stop that reaches the checks runs them in a worker, from the file beside the runner. So the
  // package must hold that file, and the command and the linked runner must both start it.
  assert.equal(
    existsSync(join(installedPackage, 'dist', 'stop-hook-worker.js')),
    true,
    'dist/stop-hook-worker.js is missing from the package',
  );
  for (const [label, args] of [
    ['installed usabl stop-hook', [cli, 'stop-hook']],
    ['linked Stop hook', [join(linkedPackage, 'dist', 'stop-hook-runner.js')]],
  ]) {
    const checkedStop = run(process.execPath, args, { cwd: consumer, input: '{}' });
    assert.equal(checkedStop.status, 0, failure(`${label} with a stop to check`, checkedStop));
    assert.match(checkedStop.stderr, /^NO VERDICT: IDLE \(exit 0[,)]/, failure(`${label} with a stop to check`, checkedStop));
    assert.doesNotMatch(checkedStop.stderr, /stop hook error/, failure(`${label} with a stop to check`, checkedStop));
  }

  // The published loader, run by webpack. A development build with the installed plugin adds the
  // loader from the file next to the plugin, dist/webpack-loader.js, and webpack loads it from
  // there. One JSX module must come out with its source attributes. webpack comes from this
  // repository, so the consumer above still proves usabl installs without it. A second loader
  // turns the module into a string, so the build needs no JSX compiler.
  //
  // Only webpack itself not being found skips this step. The name is resolved first, and only a
  // failure to find the package counts as not installed. A webpack that is found but fails to load
  // throws from the import below and fails the step. In CI webpack is a pinned dependency, so a
  // missing webpack there fails the step too: a skip would hide that it was removed.
  let webpackUrl = null;
  try {
    webpackUrl = import.meta.resolve('webpack');
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') {
      throw error;
    }
  }
  if (webpackUrl === null && process.env.CI !== undefined && process.env.CI !== '') {
    throw new Error('webpack is not installed, so the published webpack loader cannot be checked; CI must install it');
  }
  let loaderLine = 'usabl package smoke: skipped the published webpack loader: webpack is not installed in this checkout.';
  if (webpackUrl !== null) {
    const { default: webpack } = await import(webpackUrl);
    const webpackApp = join(workspace, 'webpack-app');
    await mkdir(join(webpackApp, 'src'), { recursive: true });
    await writeFile(join(webpackApp, 'src', 'App.jsx'), 'export const App = () => <button type="button">Save</button>;\n');
    const asString = join(webpackApp, 'as-string-loader.cjs');
    await writeFile(asString, 'module.exports = (source) => `export default ${JSON.stringify(source)};`;\n');
    const pluginModule = await import(pathToFileURL(join(installedPackage, 'dist', 'webpack-plugin.js')).href);
    const compiler = webpack({
      mode: 'development',
      context: webpackApp,
      entry: './src/App.jsx',
      devtool: false,
      output: { path: join(webpackApp, 'out'), filename: 'main.js' },
      module: { rules: [{ test: /\.jsx$/, loader: asString }] },
      plugins: [new pluginModule.UsablWebpackPlugin({ cwd: webpackApp })],
    });
    const loaderRules = compiler.options.module.rules.filter((rule) => rule.enforce === 'pre');
    assert.deepEqual(
      loaderRules.map((rule) => realpathSync(rule.loader)),
      [realpathSync(join(installedPackage, 'dist', 'webpack-loader.js'))],
      'the installed plugin did not add the published loader',
    );
    const stats = await new Promise((resolveRun, rejectRun) => {
      compiler.run((error, value) => (error ? rejectRun(error) : resolveRun(value)));
    });
    await new Promise((resolveClose, rejectClose) => {
      compiler.close((error) => (error ? rejectClose(error) : resolveClose()));
    });
    assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }));
    const bundle = await readFile(join(webpackApp, 'out', 'main.js'), 'utf8');
    assert.match(
      bundle,
      /<button type=\\"button\\" data-source-file=\\"src\/App\.jsx\\" data-source-line=\\"1\\">/,
      'the published webpack loader did not add source attributes to src/App.jsx',
    );
    loaderLine = 'usabl package smoke: the published webpack loader transformed a module in a webpack build.';
  }

  process.stdout.write('usabl package smoke: installed CLI, stop-hook command, and direct or linked Stop hooks executed.\n');
  process.stdout.write(`${loaderLine}\n`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}
