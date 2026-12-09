import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

// The publish workflow holds the identity npm trusts to stage usabl. These tests pin the
// properties that keep that identity away from repository code and away from manual runs, and
// that keep every release behind the owner's approval on npm.

const PATH = ".github/workflows/publish.yml";

type Step = {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Job = {
  if?: string;
  needs?: string | string[];
  environment?: string | { name?: string };
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  steps: Step[];
};
type Workflow = {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: { build: Job; stage: Job; verify: Job; [name: string]: Job };
};

function read(): { text: string; workflow: Workflow } {
  const text = readFileSync(PATH, "utf8");
  return { text, workflow: load(text) as Workflow };
}

function stepIndex(job: Job, pattern: RegExp): number {
  return job.steps.findIndex((step) => pattern.test(step.run ?? ""));
}

function allSteps(workflow: Workflow): Array<{ job: string; step: Step }> {
  return Object.entries(workflow.jobs).flatMap(([job, value]) =>
    value.steps.map((step) => ({ job, step })),
  );
}

// Reads shell text from `start`. Quoted text becomes STR, so the words of a message or an
// inline program are not read as commands. Each command substitution, also one inside double
// quotes, is pushed to `chunks` and becomes SUBST. Comments are dropped. With `inner`, the scan
// stops at the parenthesis that closes the substitution.
function scan(
  src: string,
  start: number,
  inner: boolean,
  chunks: string[],
): [string, number] {
  let out = "";
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      out += src[i + 1] === "\n" ? " " : src.slice(i, i + 2);
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end + 1;
      out += "STR";
    } else if (c === '"') {
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          i += 2;
        } else if (src[i] === "$" && src[i + 1] === "(") {
          const [body, next] = scan(src, i + 2, true, chunks);
          chunks.push(body);
          i = next;
        } else {
          i += 1;
        }
      }
      i += 1;
      out += "STR";
    } else if (c === "$" && src[i + 1] === "(") {
      const [body, next] = scan(src, i + 2, true, chunks);
      chunks.push(body);
      i = next;
      out += "SUBST";
    } else if (c === "#" && (i === 0 || /\s/.test(src[i - 1] ?? ""))) {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
    } else if (c === "(") {
      depth += 1;
      out += c;
      i += 1;
    } else if (c === ")" && inner && depth === 0) {
      return [out, i + 1];
    } else {
      if (c === ")") {
        depth -= 1;
      }
      out += c;
      i += 1;
    }
  }
  return [out, i];
}

// Splits a run script into the simple commands it runs. Command substitutions count as
// commands. Redirections are dropped. Shell keywords and leading variable assignments are
// skipped.
function commands(run: string): string[] {
  const chunks: string[] = [];
  const [top] = scan(run, 0, false, chunks);
  chunks.push(top);
  const found: string[] = [];
  for (const chunk of chunks) {
    const bare = chunk.replace(/\s*\d?>>?&?\s*[^\s;|&]+/g, "");
    for (const piece of bare.split(/\n|;|&&|\|\||\|/)) {
      let words = piece.trim().split(/\s+/).filter(Boolean);
      while (
        words.length > 0 &&
        ["if", "then", "else", "elif", "do", "while", "until", "!"].includes(
          words[0] ?? "",
        )
      ) {
        words = words.slice(1);
      }
      while (
        words.length > 0 &&
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? "")
      ) {
        words = words.slice(1);
      }
      if (words.length > 0) {
        found.push(words.join(" "));
      }
    }
  }
  return found;
}

// A tar entry for the crafted tarballs below. `name` and `prefix` are written as raw bytes, so a
// test can put any byte in them.
type TarEntry = {
  name: string;
  data?: string;
  type?: string;
  prefix?: string;
  linkname?: string;
  pax?: Record<string, string>;
  badChecksum?: boolean;
};

function tarHeader(entry: TarEntry, size: number): Buffer {
  const header = Buffer.alloc(512);
  const put = (text: string, offset: number) =>
    Buffer.from(text, "utf8").copy(header, offset);
  const octal = (value: number, width: number) =>
    value.toString(8).padStart(width - 2, "0") + " \0";
  put(entry.name, 0);
  put(octal(0o644, 8), 100);
  put(octal(0, 8), 108);
  put(octal(0, 8), 116);
  put(octal(size, 12), 124);
  put(octal(499162500, 12), 136);
  put(entry.type ?? "0", 156);
  put(entry.linkname ?? "", 157);
  put("ustar\u000000", 257);
  put(entry.prefix ?? "", 345);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  if (entry.badChecksum) sum += 1;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return header;
}

function tarBody(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const add = (entry: TarEntry, data: Buffer) => {
    blocks.push(tarHeader(entry, data.length), data);
    blocks.push(Buffer.alloc((512 - (data.length % 512)) % 512));
  };
  for (const entry of entries) {
    if (entry.pax) {
      const records = Object.entries(entry.pax).map(([key, value]) => {
        const body = ` ${key}=${value}\n`;
        let length = body.length + 1;
        while (`${length}${body}`.length !== length) length += 1;
        return `${length}${body}`;
      });
      add(
        { name: "PaxHeader/entry", type: "x" },
        Buffer.from(records.join(""), "utf8"),
      );
    }
    add(entry, Buffer.from(entry.data ?? "", "utf8"));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const GOOD_MANIFEST = JSON.stringify({
  name: "usabl",
  version: "1.2.3",
  publishConfig: { access: "public" },
});
const CRAFTED_MANIFEST = JSON.stringify({
  name: "usabl",
  version: "1.2.3",
  publishConfig: { tag: "crafted", registry: "https://registry.example.com/" },
});
const manifestEntry: TarEntry = {
  name: "package/package.json",
  data: GOOD_MANIFEST,
};

// Runs one stage job step from the workflow with bash, the way a GitHub-hosted runner does, in a
// folder that holds only the given tarball.
function runStageStep(
  name: string,
  tarball: Buffer,
): { status: number | null; output: string } {
  const { workflow } = read();
  const step = workflow.jobs.stage.steps.find((item) => item.name === name);
  const root = mkdtempSync(join(tmpdir(), "usabl-publish-step-"));
  const folder = join(root, "package");
  mkdirSync(folder);
  writeFileSync(join(folder, "usabl-1.2.3.tgz"), tarball);
  writeFileSync(join(root, "step.sh"), step?.run ?? "exit 1");
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", join(root, "step.sh")],
    {
      cwd: folder,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        TARBALL: "usabl-1.2.3.tgz",
        GITHUB_REF_NAME: "v1.2.3",
      },
    },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const MANIFEST_STEP = "Package manifest matches the tag";

describe("publish workflow: the tarball check before staging", () => {
  const accepted: Array<[string, Buffer]> = [
    [
      "a tarball shaped like npm pack output",
      gzipSync(
        tarBody([
          { name: "package/LICENSE", data: "license" },
          { name: "package/dist/index.js", data: "export {};" },
          manifestEntry,
          { name: "package/README.md", data: "# usabl" },
        ]),
      ),
    ],
    [
      "a long path split into the ustar prefix field",
      gzipSync(
        tarBody([
          manifestEntry,
          { prefix: "package/dist/deep", name: "file.js", data: "1" },
        ]),
      ),
    ],
  ];

  it.each(accepted)("accepts %s", (_label, tarball) => {
    const result = runStageStep(MANIFEST_STEP, tarball);
    expect(result.output, result.output).not.toMatch(/nothing is staged/);
    expect(result.status, result.output).toBe(0);
  });

  const second = (name: string): Buffer =>
    gzipSync(tarBody([manifestEntry, { name, data: CRAFTED_MANIFEST }]));
  const plain = gzipSync(tarBody([manifestEntry]));
  const refused: Array<[string, Buffer]> = [
    ["a second manifest named package/./package.json", second("package/./package.json")],
    ["a second manifest named package//package.json", second("package//package.json")],
    ["a second manifest named package/x/../package.json", second("package/x/../package.json")],
    ["a second manifest that differs only by letter case", second("package/Package.json")],
    ["the same name twice", second("package/package.json")],
    ["a file outside package/", second("other/index.js")],
    ["a name with a leading slash", second("/package/index.js")],
    ["an empty segment", second("package/dist//index.js")],
    ["a . segment", second("package/./index.js")],
    ["a .. segment", second("package/dist/../index.js")],
    ["a trailing slash", second("package/dist/")],
    ["a backslash", second("package/dist\\index.js")],
    ["a control character", second("package/dist/a\u0001b.js")],
    ["a newline", second("package/dist/a\nb.js")],
    ["a character outside ASCII", second("package/dist/é.js")],
    ["bytes after the end of a name", second("package/a.js\u0000package.json")],
    ["a . segment in the ustar prefix", gzipSync(tarBody([manifestEntry, { prefix: "package/.", name: "package.json", data: CRAFTED_MANIFEST }]))],
    ["a symbolic link", gzipSync(tarBody([manifestEntry, { name: "package/link", type: "2", linkname: "../outside" }]))],
    ["a hard link", gzipSync(tarBody([manifestEntry, { name: "package/hard", type: "1", linkname: "package/package.json" }]))],
    ["a folder entry", gzipSync(tarBody([manifestEntry, { name: "package/dist/", type: "5" }]))],
    ["an extended header that renames an entry", gzipSync(tarBody([manifestEntry, { name: "package/readme.md", data: CRAFTED_MANIFEST, pax: { path: "package/package.json" } }]))],
    ["a header with a wrong checksum", gzipSync(tarBody([manifestEntry, { name: "package/a.js", data: "1", badChecksum: true }]))],
    ["an entry after the end of the archive", gzipSync(Buffer.concat([tarBody([manifestEntry]), tarBody([{ name: "package/package.json", data: CRAFTED_MANIFEST }])]))],
    ["a second gzip stream", Buffer.concat([plain, gzipSync(tarBody([{ name: "package/package.json", data: CRAFTED_MANIFEST }]))])],
    ["bytes after the gzip stream", Buffer.concat([plain, Buffer.alloc(16)])],
    ["no package.json", gzipSync(tarBody([{ name: "package/index.js", data: "1" }]))],
    ["a manifest that sets the registry", gzipSync(tarBody([{ name: "package/package.json", data: CRAFTED_MANIFEST }]))],
    ["a manifest for another version", gzipSync(tarBody([{ name: "package/package.json", data: JSON.stringify({ name: "usabl", version: "9.9.9" }) }]))],
  ];

  it.each(refused)("refuses %s", (_label, tarball) => {
    const result = runStageStep(MANIFEST_STEP, tarball);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/nothing is staged/);
  });
});

describe("publish workflow", () => {
  it("pins every action to a full commit SHA", () => {
    const { workflow } = read();
    const uses = Object.values(workflow.jobs).flatMap((job) =>
      job.steps.flatMap((step) => step.uses ?? []),
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      expect(ref).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
    }
  });

  it("runs only on a version tag push or a manual run with two optional text inputs", () => {
    const { workflow } = read();
    expect(Object.keys(workflow.on).sort()).toEqual([
      "push",
      "workflow_dispatch",
    ]);
    expect(workflow.on.push).toEqual({ tags: ["v*"] });
    const dispatch = workflow.on.workflow_dispatch as {
      inputs?: Record<string, { type?: string; required?: boolean }>;
    } | null;
    const inputs = dispatch?.inputs ?? {};
    expect(Object.keys(inputs).sort()).toEqual(["integrity", "version"]);
    for (const [name, input] of Object.entries(inputs)) {
      expect(input.type, name).toBe("string");
      expect(input.required, name).toBe(false);
    }
  });

  it("gates each job with an exact condition", () => {
    const { workflow } = read();
    expect(Object.keys(workflow.jobs).sort()).toEqual([
      "build",
      "stage",
      "verify",
    ]);
    // A manual run with no input is a dry run of the build job.
    expect(workflow.jobs.build.if).toBe(
      "github.event_name == 'push' || inputs.version == ''",
    );
    // A pushed version tag only. A manual run never reaches this job, whatever ref it names.
    expect(workflow.jobs.stage.if).toBe(
      "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
    );
    // A manual run with a version checks the live registry and changes nothing.
    expect(workflow.jobs.verify.if).toBe(
      "github.event_name == 'workflow_dispatch' && inputs.version != ''",
    );
    expect([workflow.jobs.stage.needs].flat()).toEqual(["build"]);
    expect(workflow.jobs.verify.needs).toBeUndefined();
  });

  it("reads contents only, and gives id-token write to the stage job alone", () => {
    const { text, workflow } = read();
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.build.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.stage.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(workflow.jobs.verify.permissions).toEqual({ contents: "read" });
    expect(text.match(/^\s*id-token:/gm) ?? []).toHaveLength(1);
  });

  it("bounds every job with timeout-minutes", () => {
    const { workflow } = read();
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job["timeout-minutes"], name).toBeGreaterThan(0);
    }
  });

  it("checks out only in the build job, without keeping the credential", () => {
    const { workflow } = read();
    const checkouts = (job: Job) =>
      job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts(workflow.jobs.build)).toHaveLength(1);
    expect(
      checkouts(workflow.jobs.build)[0]?.with?.["persist-credentials"],
    ).toBe(false);
    expect(checkouts(workflow.jobs.stage)).toHaveLength(0);
    expect(checkouts(workflow.jobs.verify)).toHaveLength(0);
  });

  it("never publishes directly: every npm publish in the file is a dry run", () => {
    const { text, workflow } = read();
    for (const line of text.match(/\bnpm\s+publish\b[^\n]*/g) ?? []) {
      expect(line).toContain("--dry-run");
    }
    for (const { job, step } of allSteps(workflow)) {
      for (const command of commands(step.run ?? "")) {
        if (/^npm (publish|stage)\b/.test(command)) {
          expect(command, `${job}: ${step.name}`).toMatch(
            /^npm (publish .*--dry-run|stage publish )/,
          );
        }
      }
    }
  });

  it("passes --ignore-scripts wherever npm installs, packs, publishes, or stages", () => {
    const { workflow } = read();
    for (const { job, step } of allSteps(workflow)) {
      for (const command of commands(step.run ?? "")) {
        if (!/^npm (install|i|add|ci|pack|publish|stage)\b/.test(command)) {
          continue;
        }
        // The build job installs the dev dependencies with their scripts. It runs repository
        // code anyway and holds no publishing identity.
        if (job === "build" && command === "npm ci") {
          continue;
        }
        expect(command, `${job}: ${step.name}`).toContain("--ignore-scripts");
      }
    }
  });

  it("puts no expression inside any run script", () => {
    const { workflow } = read();
    for (const { job, step } of allSteps(workflow)) {
      expect(step.run ?? "", `${job}: ${step.name}`).not.toContain("${{");
    }
  });

  it("keeps repository code out of the stage job: an allowlist of commands", () => {
    const { workflow } = read();
    const stage = workflow.jobs.stage;
    const environment =
      typeof stage.environment === "string"
        ? stage.environment
        : stage.environment?.name;
    expect(environment).toBe("npm");
    const actions = stage.steps.flatMap((step) =>
      step.uses ? [step.uses.split("@")[0]] : [],
    );
    expect(actions.sort()).toEqual([
      "actions/download-artifact",
      "actions/setup-node",
    ]);

    // A new command fails here until someone adds it on purpose.
    const allowed = new Set([
      "[",
      "[[",
      "base64",
      "cut",
      "done",
      "echo",
      "exit",
      "fi",
      "find",
      "for",
      "grep",
      "mkdir",
      "node",
      "npm",
      "openssl",
      "sha256sum",
      "wc",
    ]);
    const npmForms = [
      /^npm --version$/,
      /^npm pack --ignore-scripts --pack-destination STR npm@\d+\.\d+\.\d+$/,
      /^npm install --global --ignore-scripts STR$/,
      /^npm stage publish STR --access public --provenance --ignore-scripts --json$/,
    ];
    const found = stage.steps.flatMap((step) => commands(step.run ?? ""));
    expect(found.length).toBeGreaterThan(0);
    for (const command of found) {
      const word = command.split(" ")[0] ?? "";
      expect(allowed.has(word), command).toBe(true);
      if (word === "npm") {
        expect(
          npmForms.some((form) => form.test(command)),
          command,
        ).toBe(true);
      }
      if (word === "node") {
        // Inline code only. Never a file, so nothing from the tarball runs.
        expect(command, command).toMatch(/^node -e STR( |$)/);
      }
    }
    const runText = stage.steps.map((step) => step.run ?? "").join("\n");
    expect(runText).not.toMatch(/require\(\s*["'][./]/);
    expect(runText).not.toMatch(/\bimport\(/);
  });

  it("checks the package, its manifest, and the pinned npm before it stages", () => {
    const { workflow } = read();
    const stage = workflow.jobs.stage;
    const steps = stage.steps;

    const digest = stepIndex(stage, /sha256sum/);
    expect(digest).toBeGreaterThan(-1);
    expect(steps[digest]?.env?.EXPECTED_SHA256).toBe(
      "${{ needs.build.outputs.tarball_sha256 }}",
    );
    expect(steps[digest]?.run).toContain("usabl-${GITHUB_REF_NAME#v}.tgz");

    const manifest = stepIndex(stage, /package\/package\.json/);
    const manifestRun = steps[manifest]?.run ?? "";
    expect(manifest).toBeGreaterThan(digest);
    expect(steps[manifest]?.name).toBe(MANIFEST_STEP);
    // The step reads the raw tar headers itself. The tests above run it on crafted tarballs.
    expect(manifestRun).toContain("zlib.gunzipSync");
    expect(manifestRun).toContain("bytesWritten");
    expect(manifestRun).toContain('"usabl"');
    expect(manifestRun).toContain("GITHUB_REF_NAME#v");
    expect(manifestRun).toContain("publishConfig");
    expect(manifestRun).toContain('"access"');

    const install = stepIndex(stage, /npm install --global/);
    const installRun = steps[install]?.run ?? "";
    expect(install).toBeGreaterThan(manifest);
    const pinned = /npm@(\d+)\.(\d+)\.(\d+)\b/.exec(installRun);
    expect(pinned, installRun).not.toBeNull();
    const [major, minor, patch] = (pinned ?? []).slice(1).map(Number);
    // npm stage needs npm 11.15.0 or later.
    expect(
      (major ?? 0) * 1e6 + (minor ?? 0) * 1e3 + (patch ?? 0),
    ).toBeGreaterThanOrEqual(11_015_000);
    // The packed npm tarball is checked against a fixed integrity before it is installed.
    expect(steps[install]?.env?.NPM_INTEGRITY).toMatch(
      /^sha512-[A-Za-z0-9+/]{86}==$/,
    );
    expect(installRun.indexOf("NPM_INTEGRITY")).toBeGreaterThan(-1);
    expect(installRun.indexOf("npm pack")).toBeLessThan(
      installRun.indexOf("NPM_INTEGRITY"),
    );
    expect(installRun.indexOf("NPM_INTEGRITY")).toBeLessThan(
      installRun.indexOf("npm install --global"),
    );
    expect(installRun).toContain("npm --version");
  });

  it("stages the built tarball with provenance, then checks what npm took", () => {
    const { workflow } = read();
    const stage = workflow.jobs.stage;
    const steps = stage.steps;

    const stageAt = steps.findIndex((step) => step.id === "stage");
    const stageRun = steps[stageAt]?.run ?? "";
    expect(stageAt).toBeGreaterThan(stepIndex(stage, /npm install --global/));
    // The argument is the tarball file the build job packed, never a directory.
    expect(stageRun).toMatch(
      /\bnpm stage publish "\.\/\$\{TARBALL\}" --access public --provenance --ignore-scripts --json\b/,
    );
    expect(steps[stageAt]?.env?.TARBALL).toBe(
      "${{ needs.build.outputs.tarball }}",
    );

    const readBack = steps.findIndex((step) => step.id === "readback");
    const readBackRun = steps[readBack]?.run ?? "";
    expect(readBack).toBe(stageAt + 1);
    expect(readBackRun).toContain("openssl dgst -sha512");
    expect(readBackRun).toContain("stageId");
    expect(readBackRun).toContain("integrity");
    expect(readBackRun).toContain("Do not approve it");
    expect(readBackRun).toContain("stage_id=");
    expect(readBackRun).toContain("GITHUB_OUTPUT");
  });

  it("tells the approver what to check, and what to do after a failed run", () => {
    const { workflow } = read();
    const steps = workflow.jobs.stage.steps;
    const summary = steps.find(
      (step) =>
        /GITHUB_STEP_SUMMARY/.test(step.run ?? "") && step.if === undefined,
    );
    const summaryRun = summary?.run ?? "";
    expect(summary?.env?.STAGE_ID).toBe("${{ steps.readback.outputs.stage_id }}");
    for (const fact of [
      "GITHUB_REF_NAME",
      "GITHUB_SHA",
      "EXPECTED_SHA256",
      "INTEGRITY",
      "STAGE_ID",
      "npm stage view",
      "npm stage download",
      "sha256sum",
      "npm stage approve",
      "gh workflow run publish.yml",
    ]) {
      expect(summaryRun, fact).toContain(fact);
    }
    expect(summaryRun).not.toContain("`");

    const last = steps[steps.length - 1];
    expect(last?.if).toBe("failure() && steps.stage.outcome != 'skipped'");
    expect(last?.run).toContain("npm stage list usabl");
    expect(last?.run).toContain("npm stage reject");
    expect(last?.run).toContain("Do not approve it");
  });

  it("checks the live package and its provenance in a manual run that changes nothing", () => {
    const { workflow } = read();
    const verify = workflow.jobs.verify;
    expect(verify.environment).toBeUndefined();
    const actions = verify.steps.flatMap((step) =>
      step.uses ? [step.uses.split("@")[0]] : [],
    );
    expect(actions).toEqual(["actions/setup-node"]);
    const runs = verify.steps.flatMap((step) => commands(step.run ?? ""));
    for (const command of runs) {
      expect(command).not.toMatch(/^(npm|npx|git)\b/);
    }
    const check = verify.steps.find((step) =>
      /attestations/.test(step.run ?? ""),
    );
    expect(check?.env?.VERSION).toBe("${{ inputs.version }}");
    expect(check?.env?.EXPECTED_INTEGRITY).toBe("${{ inputs.integrity }}");
    const run = check?.run ?? "";
    for (const fact of [
      "https://registry.npmjs.org/usabl/${VERSION}",
      "https://registry.npmjs.org/-/npm/v1/attestations/usabl@${VERSION}",
      "https://slsa.dev/provenance/v1",
      ".github/workflows/publish.yml",
      '"refs/tags/v" + version',
      "gitCommit",
      "/commits/tags/v${VERSION}",
      "/compare/${commit}...main",
      "^sha512-[A-Za-z0-9+/]{86}==$",
    ]) {
      expect(run, fact).toContain(fact);
    }
  });

  it("holds no token, and no setup-node step writes a registry token file", () => {
    const { text, workflow } = read();
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("NODE_AUTH_TOKEN");
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter((step) =>
        step.uses?.startsWith("actions/setup-node@"),
      )) {
        expect(step.with?.["registry-url"], step.name).toBeUndefined();
      }
    }
  });

  it("checks the tag, its ancestry, and the build record before it packs", () => {
    const { workflow } = read();
    const build = workflow.jobs.build;
    const tag = build.steps.find(
      (step) =>
        /GITHUB_REF_NAME/.test(step.run ?? "") &&
        /package\.json/.test(step.run ?? ""),
    );
    expect(tag?.if).toBe("github.ref_type == 'tag'");
    const ancestry = build.steps.find((step) =>
      /git merge-base --is-ancestor/.test(step.run ?? ""),
    );
    expect(ancestry?.run).toContain("origin/main");
    expect(ancestry?.if).toBe("github.ref_type == 'tag'");

    const check = stepIndex(build, /\bnpm run check\b/);
    const release = stepIndex(build, /scripts\/check-release-build\.ts/);
    const record = stepIndex(build, /dist\/build-info\.json/);
    const pack = stepIndex(build, /\bnpm pack\b/);
    expect(check).toBeGreaterThan(-1);
    expect(release).toBeGreaterThan(check);
    expect(record).toBeGreaterThan(release);
    expect(pack).toBeGreaterThan(record);
    const recordRun = build.steps[record]?.run ?? "";
    expect(recordRun).toContain("GITHUB_SHA");
    expect(recordRun).toContain("clean");
  });
});
