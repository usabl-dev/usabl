/**
 * Every direct call in the .ts files of src/ to a Node.js file system function that creates, writes,
 * renames, changes the mode of, or removes a file or folder is on the list below, with how its path
 * is kept bounded. A plain write to a fixed project path follows a symbolic link, also to a file usabl
 * does not own. So a new direct call fails this test until someone decides how it is
 * bounded and adds it here: through the project boundary in src/install/project-files.ts, a temporary folder the code
 * made, a path the person named, or a place outside the project by design.
 *
 * The calls are read from the syntax tree of each file. A call counts when its callee is a name
 * imported from node:fs or node:fs/promises (or fs, fs/promises), or a property of a namespace,
 * default, or promises import of them. A call to a method of an object, such as a file handle's
 * writeFile or a port's mkdir, is not counted: the object it belongs to was made by a counted call
 * or is a port whose real side is counted where it is made. A require or a dynamic import of the
 * file system module by its plain name fails the test, because the test cannot follow what it binds.
 * Text inside a string, such as the script a generated workflow runs, is not code here and is not
 * counted.
 *
 * The test does not see a call made in another way, such as a function taken out of the module
 * object, passed on as a value, or loaded with createRequire, and it does not see a write by a child
 * process. It compares counts, so a bounded call swapped for an unbounded one with the same name in
 * a listed file passes. A review has to catch those.
 */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const FS_MODULES = new Set(['node:fs', 'node:fs/promises', 'fs', 'fs/promises']);

const BASE_CHANGING = [
  'appendFile',
  'chmod',
  'chown',
  'copyFile',
  'cp',
  'createWriteStream',
  'fchmod',
  'fchown',
  'ftruncate',
  'futimes',
  'lchmod',
  'lchown',
  'link',
  'lutimes',
  'mkdir',
  'mkdtemp',
  // open can create and write a file, so every open is listed, also one that only reads.
  'open',
  'rename',
  'rm',
  'rmdir',
  'symlink',
  'truncate',
  'unlink',
  'utimes',
  'write',
  'writeFile',
  'writev',
];

const CHANGING = new Set([...BASE_CHANGING, ...BASE_CHANGING.map((name) => `${name}Sync`)]);

interface Writer {
  // How many calls the file makes, by function name.
  calls: Record<string, number>;
  // How each path is kept bounded, in one line.
  reason: string;
}

const WRITERS: Record<string, Writer> = {
  'src/cli.ts': {
    calls: { writeFile: 3 },
    reason:
      'paths the person named: history record --out, debt ledger --out, and debt policy --config when it names a file other than the default. Every fixed path goes through the project boundary',
  },
  'src/deps/fs.ts': { calls: { open: 3 }, reason: 'opens for reading only, with O_RDONLY' },
  'src/deps/regular-file.ts': { calls: { open: 1, openSync: 1 }, reason: 'opens for reading only, with O_RDONLY' },
  'src/deps/worktree.ts': {
    calls: { mkdir: 1, mkdtemp: 3, rm: 3, writeFile: 2 },
    reason: 'temporary folders from mkdtemp under the system temp folder, removed after use',
  },
  'src/history/git.ts': { calls: { mkdtemp: 1, rm: 1 }, reason: 'a temporary folder from mkdtemp, removed after use' },
  'src/import/figma/cli.ts': { calls: { writeFile: 1 }, reason: 'the path the person named with --out, created new with wx' },
  'src/install/project-files.ts': { calls: { mkdir: 1, open: 1 }, reason: 'the project boundary itself' },
  'src/judge/extract-build.ts': {
    calls: { mkdir: 3, open: 2 },
    reason: 'the fresh, empty folder the workflow names with --into, and the archive it names, opened to read',
  },
  'src/session/index.ts': {
    calls: { chmod: 2, mkdir: 1, rename: 1, rm: 1, writeFile: 1 },
    reason: 'the session folder resolved through the project boundary; the file is created new and renamed into place',
  },
  'src/surfaces/receipt-store.ts': {
    calls: { mkdir: 1, open: 1, rename: 1, unlink: 1 },
    reason: 'the .usabl folder and receipt; any link at the folder or the file is refused with lstat, and the file opens with O_NOFOLLOW',
  },
  'src/surfaces/session-pin-store.ts': {
    calls: { link: 1, mkdir: 1, open: 3, rename: 1, unlink: 1 },
    reason: 'outside the project by design: a per-user folder under XDG_RUNTIME_DIR or the temp folder, checked with lstat before every use',
  },
  'src/surfaces/stop-hook-runner.ts': { calls: { unlink: 1 }, reason: 'the bypass file, whose folder goes through the project boundary' },
};

// The calls a file makes to the file system functions above, by name.
function changingCalls(file: string, text: string): { calls: Record<string, number>; problems: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  // Local name to the file system function it is bound to.
  const named = new Map<string, string>();
  // Local names bound to the whole module or to its promises object.
  const namespaces = new Set<string>();
  const problems: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!FS_MODULES.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause === undefined) continue;
    if (clause.name !== undefined) namespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === 'promises') namespaces.add(element.name.text);
      else if (CHANGING.has(imported)) named.set(element.name.text, imported);
    }
  }
  const calls: Record<string, number> = {};
  const count = (name: string): void => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loaded = node.arguments[0];
      const loadsFs = loaded !== undefined && ts.isStringLiteral(loaded) && FS_MODULES.has(loaded.text);
      if (loadsFs && (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require'))) {
        problems.push(`${file} loads ${loaded.text} with ${callee.getText(source)}(), which this test cannot follow. Use a named import.`);
      }
      if (ts.isIdentifier(callee)) {
        const name = named.get(callee.text);
        if (name !== undefined) count(name);
      } else if (ts.isPropertyAccessExpression(callee) && CHANGING.has(callee.name.text)) {
        // fs.writeFile, fsp.writeFile, and fs.promises.writeFile.
        let owner: ts.Expression = callee.expression;
        if (ts.isPropertyAccessExpression(owner) && owner.name.text === 'promises') owner = owner.expression;
        if (ts.isIdentifier(owner) && namespaces.has(owner.text)) count(callee.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { calls, problems };
}

async function sourceFiles(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await sourceFiles(path)));
    else if (entry.isFile() && entry.name.endsWith('.ts')) found.push(relative(ROOT, path).split('\\').join('/'));
  }
  return found.sort();
}

function sorted(calls: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(calls).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const WHAT_TO_DO =
  'A call that creates, writes, renames, changes the mode of, or removes a file at a fixed path in the project must not follow a ' +
  'symbolic link out of it. Write through makeProjectFiles, or resolve the path with resolveInsideProject or ' +
  'resolveFolderInsideProject, from src/install/project-files.ts. When the path is a temporary folder the code made, a path ' +
  'the person named, or a place outside the project by design, add the file and its calls to WRITERS in ' +
  'test/structure/project-writes.test.ts with the reason in one line.';

// Every file in src/ is parsed, which takes a few seconds on a busy machine.
describe('file system calls that change something in src/', { timeout: 60_000 }, () => {
  it('are exactly the ones on the list, each with a reason', async () => {
    const found: Record<string, Record<string, number>> = {};
    const problems: string[] = [];
    for (const file of await sourceFiles(join(ROOT, 'src'))) {
      const scanned = changingCalls(file, await readFile(join(ROOT, file), 'utf8'));
      problems.push(...scanned.problems);
      if (Object.keys(scanned.calls).length > 0) found[file] = sorted(scanned.calls);
    }
    for (const [file, calls] of Object.entries(found)) {
      const listed = WRITERS[file];
      if (listed === undefined) {
        problems.push(`${file} calls ${JSON.stringify(calls)} and is not on the list.`);
      } else if (JSON.stringify(sorted(listed.calls)) !== JSON.stringify(calls)) {
        problems.push(`${file} calls ${JSON.stringify(calls)}, but the list says ${JSON.stringify(sorted(listed.calls))}.`);
      }
    }
    for (const file of Object.keys(WRITERS)) {
      if (found[file] === undefined) problems.push(`${file} is on the list but makes no such call. Remove it from the list.`);
    }
    expect(problems, problems.length === 0 ? '' : `${problems.join('\n')}\n${WHAT_TO_DO}`).toEqual([]);
  });

  it('gives every entry a reason', () => {
    for (const [file, writer] of Object.entries(WRITERS)) {
      expect(writer.reason.trim().length, `${file} needs a reason`).toBeGreaterThan(0);
    }
  });

  it('counts a named, a renamed, a namespace, and a promises import, and refuses a require', () => {
    const text = [
      "import { writeFile, mkdir as makeFolder, readFile } from 'node:fs/promises';",
      "import * as fs from 'node:fs';",
      "import { promises as fsp } from 'node:fs';",
      'await writeFile("a", "b");',
      'await makeFolder("c");',
      'await readFile("d");',
      'fs.writeFileSync("e", "f");',
      'fs.promises.rm("g");',
      'await fsp.rename("h", "i");',
      'handle.writeFile("not counted");',
      'const text = "writeFile(\'not code\')";',
      "const other = require('node:fs');",
    ].join('\n');
    const scanned = changingCalls('example.ts', text);
    expect(sorted(scanned.calls)).toEqual({ mkdir: 1, rename: 1, rm: 1, writeFile: 1, writeFileSync: 1 });
    expect(scanned.problems).toHaveLength(1);
  });
});
