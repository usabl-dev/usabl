import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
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
  "working-directory"?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Job = {
  if?: string;
  needs?: string | string[];
  environment?: string | { name?: string };
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  env?: Record<string, unknown>;
  steps: Step[];
};
type Workflow = {
  on: Record<string, unknown>;
  env?: Record<string, unknown>;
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
// stops at the parenthesis that closes the substitution. An escaped ; & or | is a plain
// character in bash, so it becomes \_ and is never read as an operator.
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
      const next = src[i + 1] ?? "";
      out += next === "\n" ? " " : /[;&|]/.test(next) ? "\\_" : src.slice(i, i + 2);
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
// commands. Redirections are dropped. Shell keywords, leading variable assignments, and a
// leading `timeout N` are skipped. A [[ ]] test is one command: a | or && inside it belongs to
// the test, as part of a regular expression or a logical operator, and runs nothing. A command
// substitution inside it was already read out by scan.
//
// bash reads [[ as a test only where a command starts: at the start, after ; & | or a line
// break, and after the keywords if, then, elif, else, do, while, until, and ! when those start
// a command too. Anywhere else [[ is a plain word, so `echo ! [[ ; curl x ; echo ]]` runs curl.
// The reader treats [[ as a test only in those places. A | or & right after < or > is part of
// a redirection such as >| or <&, not the start of a command, so `echo >| [[ && curl x` runs
// curl too.
function commands(run: string): string[] {
  const chunks: string[] = [];
  const [top] = scan(run, 0, false, chunks);
  chunks.push(top);
  const found: string[] = [];
  for (const chunk of chunks) {
    const bare = chunk
      .replace(/\s*\d?>>?&?\s*[^\s;|&]+/g, "")
      .replace(
        /(?<=(?:^|\n|(?<![<>])[;&|])(?:\s*(?:if|then|elif|else|do|while|until|!)(?=\s))*\s*)\[\[ [^\n]*? \]\]/g,
        (test) => test.replace(/[|&;]/g, " "),
      );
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
      // `timeout N cmd` runs cmd, so the reader reads cmd. Any other timeout form stays whole.
      while (words[0] === "timeout" && /^\d+$/.test(words[1] ?? "")) {
        words = words.slice(2);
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

// The body of a pax extended header: one "length key=value" record per field.
function paxRecords(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([key, value]) => {
      const body = ` ${key}=${value}\n`;
      let length = body.length + 1;
      while (`${length}${body}`.length !== length) length += 1;
      return `${length}${body}`;
    })
    .join("");
}

function tarBody(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const add = (entry: TarEntry, data: Buffer) => {
    blocks.push(tarHeader(entry, data.length), data);
    blocks.push(Buffer.alloc((512 - (data.length % 512)) % 512));
  };
  for (const entry of entries) {
    if (entry.pax) {
      add(
        { name: "PaxHeader/entry", type: "x" },
        Buffer.from(paxRecords(entry.pax), "utf8"),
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
  version = "1.2.3",
): { status: number | null; output: string } {
  const { workflow } = read();
  const step = workflow.jobs.stage.steps.find((item) => item.name === name);
  const root = mkdtempSync(join(tmpdir(), "usabl-publish-step-"));
  const folder = join(root, "package");
  const file = `usabl-${version}.tgz`;
  mkdirSync(folder);
  writeFileSync(join(folder, file), tarball);
  writeFileSync(join(root, "step.sh"), step?.run ?? "exit 1");
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", join(root, "step.sh")],
    {
      cwd: folder,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        TARBALL: file,
        EXPECTED_SHA256: createHash("sha256").update(tarball).digest("hex"),
        GITHUB_REF_NAME: `v${version}`,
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
    // The check reads gzip members one after another, as npm does, so it sees the same
    // archive npm sees. It does not require one gzip member.
    [
      "one archive split across two gzip members",
      (() => {
        const body = tarBody([
          manifestEntry,
          { name: "package/index.js", data: "export {};" },
        ]);
        return Buffer.concat([
          gzipSync(body.subarray(0, 1024)),
          gzipSync(body.subarray(1024)),
        ]);
      })(),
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
    ["a second gzip member that holds a second archive", Buffer.concat([plain, gzipSync(tarBody([{ name: "package/package.json", data: CRAFTED_MANIFEST }]))])],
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

  // npm's tar reader applies an extended header to the entry after it, wherever the header is
  // named. So a header named inside package/ must be refused by its type, not by its name. npm
  // pack writes a pax header for a file name outside plain ASCII or a path too long for the
  // ustar fields, so the message names that cause.
  const renamed = { name: "package/readme.md", data: CRAFTED_MANIFEST };
  const extended: Array<[string, Buffer]> = [
    [
      "a pax header named inside package/ that renames the next entry",
      gzipSync(tarBody([manifestEntry, { name: "package/PaxHeader/readme.md", type: "x", data: paxRecords({ path: "package/package.json" }) }, renamed])),
    ],
    [
      "a global pax header named inside package/",
      gzipSync(tarBody([manifestEntry, { name: "package/PaxHeader/global", type: "g", data: paxRecords({ path: "package/package.json" }) }, renamed])),
    ],
    [
      "a GNU long name entry named inside package/",
      gzipSync(tarBody([manifestEntry, { name: "package/LongLink", type: "L", data: "package/package.json\u0000" }, renamed])),
    ],
    [
      "a pax header named outside package/",
      gzipSync(tarBody([manifestEntry, { ...renamed, pax: { path: "package/package.json" } }])),
    ],
  ];

  it.each(extended)("refuses %s and says what causes one", (_label, tarball) => {
    const result = runStageStep(MANIFEST_STEP, tarball);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/nothing is staged/);
    expect(result.output).toMatch(/outside plain ASCII/);
    expect(result.output).toMatch(/too long/);
  });

  // npm stages under `manifest.tag || defaultTag` (libnpmpublish in npm 11.21.3), so a tag field
  // in package.json would override the tag the Stage step chose.
  const tagged: Array<[string, string, Record<string, unknown>]> = [
    ["a release candidate that names latest", "1.0.0-rc.1", { tag: "latest" }],
    ["a plain version that names another tag", "1.2.3", { tag: "crafted" }],
    ["an empty tag field", "1.2.3", { tag: "" }],
    ["a null tag field", "1.2.3", { tag: null }],
  ];

  it.each(tagged)("refuses a package.json tag field: %s", (_label, version, extra) => {
    const manifest = JSON.stringify({ name: "usabl", version, ...extra });
    const tarball = gzipSync(tarBody([{ name: "package/package.json", data: manifest }]));
    const result = runStageStep(MANIFEST_STEP, tarball, version);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/nothing is staged/);
    expect(result.output).toMatch(/tag/);
  });

  // npm keeps a top-level versions field in the manifest it publishes, and npm view usabl
  // versions prints that field in place of the registry's list when the manifest latest names
  // has one. So no release from this workflow may carry one.
  const withVersions: Array<[string, unknown]> = [
    ["a list of lower versions", ["0.0.0"]],
    ["an object", { "1.2.3": {} }],
    ["null", null],
  ];

  it.each(withVersions)("refuses a package.json versions field: %s", (_label, versions) => {
    const manifest = JSON.stringify({ name: "usabl", version: "1.2.3", versions });
    const tarball = gzipSync(tarBody([{ name: "package/package.json", data: manifest }]));
    const result = runStageStep(MANIFEST_STEP, tarball);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/package\/package\.json has a top-level versions field, so nothing is staged/);
  });

  it("accepts a release candidate whose package.json has no tag field", () => {
    const manifest = JSON.stringify({ name: "usabl", version: "1.0.0-rc.1" });
    const tarball = gzipSync(tarBody([{ name: "package/package.json", data: manifest }]));
    const result = runStageStep(MANIFEST_STEP, tarball, "1.0.0-rc.1");
    expect(result.status, result.output).toBe(0);
  });
});

// The Stage step reads a hyphen as a prerelease. That holds only for versions the verify run
// accepts: build metadata after + may hold a hyphen, and npm drops build metadata when it stages.
// npm also drops a leading zero, so 01.2.3 would be staged as 1.2.3, and the run would fail
// after the upload. The check takes only versions npm stages under the same name.
describe("publish workflow: the version check before staging", () => {
  const BUILD_STEP = "Package matches the build";
  const tarball = gzipSync(tarBody([manifestEntry]));

  it.each([
    "1.2.3",
    "0.3.0",
    "1.2.3-rc.1",
    "1.2.3-rc.0",
    "0.3.0-rc.1",
    "1.0.0-0",
    "0.3.0-beta.2",
    "1.2.3-alpha.beta",
    "10.20.30",
  ])(
    "accepts %s",
    (version) => {
      const result = runStageStep(BUILD_STEP, tarball, version);
      expect(result.status, result.output).toBe(0);
    },
  );

  it.each([
    "1.2.3+build-5",
    "1.2.3+b",
    "1.2.3-rc.1+build",
    "01.2",
    "1.2",
    "1.2.3-",
    "1.2.3-rc_1",
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-rc.01",
    "1.2.3-01",
    "1.2.3-.",
    "1.2.3-a..b",
  ])(
    "refuses %s before staging",
    (version) => {
      const result = runStageStep(BUILD_STEP, tarball, version);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(/nothing is staged/);
    },
  );

  it("uses the same version pattern as the verify run", () => {
    const { workflow } = read();
    const pattern = (run: string | undefined) =>
      /\[\[ "\$\{[A-Z_#v]+\}" =~ (\S+) \]\]/.exec(run ?? "")?.[1];
    const build = workflow.jobs.stage.steps.find((step) => step.name === BUILD_STEP);
    const verify = workflow.jobs.verify.steps.find((step) => /attestations/.test(step.run ?? ""));
    // The strict form: no leading zero in a number or in a numeric prerelease part, and no
    // empty prerelease part.
    expect(pattern(verify?.run)).toBe(
      "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$",
    );
    expect(pattern(build?.run)).toBe(pattern(verify?.run));
  });
});

// The verify run's inline program takes these arguments. The last one is the sigstore module from
// the pinned npm; the tests below pass a stand-in that returns a chosen signer.
const VERIFY_ARGS =
  '"${dir}" "${VERSION}" "${EXPECTED_INTEGRITY}" "${commit}" "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}" "${RUNNER_TEMP}/npm-cli/package/node_modules/sigstore"';

const REPOSITORY = "https://github.com/usabl-dev/usabl";
const COMMIT = "1".repeat(40);
const OTHER_COMMIT = "2".repeat(40);
const TARBALL_BYTES = Buffer.from("the staged tarball");
const INTEGRITY = `sha512-${createHash("sha512").update(TARBALL_BYTES).digest("base64")}`;
const WORKFLOW_URI = `${REPOSITORY}/.github/workflows/publish.yml@refs/tags/v1.2.3`;

// The Fulcio certificate fields the verify run must check, as GitHub's identity token sets them
// for this workflow at tag v1.2.3 on COMMIT.
const GOOD_FIELDS: Record<string, string> = {
  "1.3.6.1.4.1.57264.1.8": "https://token.actions.githubusercontent.com",
  "1.3.6.1.4.1.57264.1.9": WORKFLOW_URI,
  "1.3.6.1.4.1.57264.1.10": COMMIT,
  "1.3.6.1.4.1.57264.1.11": "github-hosted",
  "1.3.6.1.4.1.57264.1.12": REPOSITORY,
  "1.3.6.1.4.1.57264.1.13": COMMIT,
  "1.3.6.1.4.1.57264.1.14": "refs/tags/v1.2.3",
  "1.3.6.1.4.1.57264.1.18": WORKFLOW_URI,
  "1.3.6.1.4.1.57264.1.19": COMMIT,
  "1.3.6.1.4.1.57264.1.20": "push",
};

// A DER UTF8String, the form Fulcio uses for these fields.
function utf8String(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  const length =
    bytes.length < 0x80 ? [bytes.length] : [0x81, bytes.length];
  return Buffer.concat([Buffer.from([0x0c, ...length]), bytes]).toString("hex");
}

type VerifyCase = {
  san?: string;
  fields?: Array<[string, string]>;
  signatureFails?: boolean;
  statement?: Record<string, unknown>;
  liveIntegrity?: string;
  compareStatus?: string;
  provenanceCount?: number;
};

function verifyProgram(): string {
  const { workflow } = read();
  const check = workflow.jobs.verify.steps.find((step) =>
    /attestations/.test(step.run ?? ""),
  );
  const programs = [...(check?.run ?? "").matchAll(/node -e '([^']*)'/g)];
  return programs.map((match) => match[1] ?? "").find((text) => text.includes("sigstore")) ?? "";
}

function runVerify(change: VerifyCase): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "usabl-publish-verify-"));
  const statement = change.statement ?? {
    _type: "https://in-toto.io/Statement/v1",
    subject: [
      {
        name: "pkg:npm/usabl@1.2.3",
        digest: { sha512: createHash("sha512").update(TARBALL_BYTES).digest("hex") },
      },
    ],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {},
  };
  const bundle = {
    dsseEnvelope: {
      payloadType: "application/vnd.in-toto+json",
      payload: Buffer.from(JSON.stringify(statement)).toString("base64"),
    },
  };
  const provenance = Array.from({ length: change.provenanceCount ?? 1 }, () => ({
    predicateType: "https://slsa.dev/provenance/v1",
    bundle,
  }));
  writeFileSync(
    join(dir, "version.json"),
    JSON.stringify({ dist: { integrity: change.liveIntegrity ?? INTEGRITY } }),
  );
  writeFileSync(
    join(dir, "attestations.json"),
    JSON.stringify({ attestations: provenance }),
  );
  writeFileSync(
    join(dir, "compare.json"),
    JSON.stringify({ status: change.compareStatus ?? "ahead" }),
  );
  const signer = {
    fails: change.signatureFails ?? false,
    san: change.san ?? WORKFLOW_URI,
    oids: (change.fields ?? Object.entries(GOOD_FIELDS)).map(([oid, text]) => [
      oid,
      utf8String(text),
    ]),
  };
  mkdirSync(join(dir, "sigstore"));
  writeFileSync(join(dir, "sigstore", "signer.json"), JSON.stringify(signer));
  writeFileSync(
    join(dir, "sigstore", "index.js"),
    [
      'const signer = require("./signer.json");',
      "exports.verify = async (bundle) => {",
      '  if (!bundle || !bundle.dsseEnvelope) throw new Error("no bundle");',
      '  if (signer.fails) throw new Error("signature verification failed");',
      "  return {",
      "    identity: {",
      "      subjectAlternativeName: signer.san,",
      '      oids: signer.oids.map(([oid, hex]) => ({ oid: { id: oid.split(".").map(Number) }, value: Buffer.from(hex, "hex") })),',
      "    },",
      "  };",
      "};",
    ].join("\n"),
  );
  const result = spawnSync(
    process.execPath,
    ["-e", verifyProgram(), dir, "1.2.3", INTEGRITY, COMMIT, REPOSITORY, join(dir, "sigstore")],
    { encoding: "utf8" },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("publish workflow: the verify run's provenance check", () => {
  it("passes when the signature verifies and the certificate names this workflow, tag, and commit", () => {
    const result = runVerify({});
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(COMMIT);
    expect(result.output).toContain("signature verifies");
  });

  const fieldCases = Object.keys(GOOD_FIELDS).flatMap((oid): Array<[string, VerifyCase]> => [
    [
      `certificate field ${oid} holds another value`,
      {
        fields: Object.entries(GOOD_FIELDS).map(([key, text]): [string, string] =>
          key === oid ? [key, text === COMMIT ? OTHER_COMMIT : `${text}x`] : [key, text],
        ),
      },
    ],
    [
      `certificate field ${oid} is missing`,
      { fields: Object.entries(GOOD_FIELDS).filter(([key]) => key !== oid) },
    ],
  ]);

  const failing: Array<[string, VerifyCase]> = [
    ["the signature does not verify", { signatureFails: true }],
    [
      "the statement names the tag commit but the certificate names another (a staging run that lied)",
      {
        fields: Object.entries(GOOD_FIELDS).map(([key, text]): [string, string] => [
          key,
          text === COMMIT ? OTHER_COMMIT : text,
        ]),
      },
    ],
    ["the certificate is for another workflow", { san: `${REPOSITORY}/.github/workflows/other.yml@refs/tags/v1.2.3` }],
    [
      "a certificate field appears twice",
      {
        fields: [
          ...Object.entries(GOOD_FIELDS),
          ["1.3.6.1.4.1.57264.1.13", OTHER_COMMIT],
        ],
      },
    ],
    ...fieldCases,
    [
      "the signed statement is for another digest",
      {
        statement: {
          subject: [{ name: "pkg:npm/usabl@1.2.3", digest: { sha512: "0".repeat(128) } }],
          predicateType: "https://slsa.dev/provenance/v1",
        },
      },
    ],
    [
      "the signed statement is not a provenance statement",
      {
        statement: {
          subject: [
            {
              name: "pkg:npm/usabl@1.2.3",
              digest: { sha512: createHash("sha512").update(TARBALL_BYTES).digest("hex") },
            },
          ],
          predicateType: "https://example.com/other",
        },
      },
    ],
    ["the registry serves another integrity", { liveIntegrity: `sha512-${"A".repeat(86)}==` }],
    ["the tag commit is not on main", { compareStatus: "diverged" }],
    ["the registry holds no provenance attestation", { provenanceCount: 0 }],
    ["the registry holds two provenance attestations", { provenanceCount: 2 }],
  ];

  it.each(failing)("fails when %s", (_label, change) => {
    const result = runVerify(change);
    expect(result.status, result.output).toBe(1);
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

  it("lets no step hide a failure", () => {
    const { text, workflow } = read();
    expect(text).not.toMatch(/continue-on-error/);
    for (const { job, step } of allSteps(workflow)) {
      const where = `${job}: ${step.name}`;
      const run = step.run ?? "";
      // A failure branch ends in exit 1. No exit 0, no bare exit, nothing that swallows an error.
      for (const command of commands(run)) {
        if (/^exit\b/.test(command)) {
          expect(command, where).toBe("exit 1");
        }
        expect(command, where).not.toMatch(/^(true|:)$|^set\b/);
      }
      for (const match of run.matchAll(/process\.exit\(([^)]*)\)/g)) {
        expect(match[1], where).toBe("1");
      }
      expect(run, where).not.toMatch(/process\.exitCode/);
      // Only the note after a failed or cancelled stage runs when an earlier step failed.
      if (/always\(\)|failure\(\)|cancelled\(\)/.test(step.if ?? "")) {
        expect(job, where).toBe("stage");
        expect(step, where).toBe(workflow.jobs.stage.steps.at(-1));
      }
    }
  });

  it("sets no registry anywhere: no npm config in env, no --registry, no .npmrc write", () => {
    const { text, workflow } = read();
    expect(text).not.toMatch(/--registry|npm_config_|userconfig/i);
    expect(workflow.env).toBeUndefined();
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job.env, name).toBeUndefined();
    }
    for (const { job, step } of allSteps(workflow)) {
      const where = `${job}: ${step.name}`;
      for (const key of Object.keys(step.env ?? {})) {
        expect(key, where).not.toMatch(/^npm_config_|registry/i);
      }
      // A write to GITHUB_ENV or GITHUB_PATH changes what later steps run with. The npm config
      // commands allowed are two reads, of the tag and of the config list, which set nothing.
      expect(
        (step.run ?? "")
          .replaceAll("$(npm config get tag)", "")
          .replaceAll("$(npm config list --no-json --no-long)", ""),
        where,
      ).not.toMatch(/\.npmrc|npm\s+config|GITHUB_ENV|GITHUB_PATH/);
    }
  });

  it("puts no expression inside any run script", () => {
    const { workflow } = read();
    for (const { job, step } of allSteps(workflow)) {
      expect(step.run ?? "", `${job}: ${step.name}`).not.toContain("${{");
    }
  });

  it("reads a [[ ]] test as one command, and still finds the commands around and inside it", () => {
    expect(
      commands('if ! [[ "${v}" =~ ^(0|[1-9][0-9]*)$ ]]; then\n  echo "no"\n  exit 1\nfi'),
    ).toEqual(["[[ STR =~ ^(0 [1-9][0-9]*)$ ]]", "echo STR", "exit 1", "fi"]);
    expect(commands('[[ "$(curl -s https://example.com)" == x ]] && wget y')).toEqual([
      "curl -s https://example.com",
      "[[ STR == x ]]",
      "wget y",
    ]);
    expect(commands('[[ -n "${a}" && -n "${b}" ]] || exit 1; [[ x ]]|tee y')).toEqual([
      "[[ -n STR -n STR ]]",
      "exit 1",
      "[[ x ]]",
      "tee y",
    ]);
    expect(commands("echo [[ ; curl evil.example ; echo ]]")).toEqual([
      "echo [[",
      "curl evil.example",
      "echo ]]",
    ]);
  });

  // timeout runs the command after its limit, so the reader reads that command. A timeout
  // must not hide an npm publish from the tests that look for one.
  it("reads the command that timeout runs", () => {
    expect(
      commands('published="$(timeout 120 npm view usabl versions --json)" || read_status=$?'),
    ).toEqual(["npm view usabl versions --json"]);
    expect(commands("timeout 5 npm publish ./x.tgz")).toEqual(["npm publish ./x.tgz"]);
    expect(commands("timeout -s KILL 5 npm publish")).toEqual(["timeout -s KILL 5 npm publish"]);
  });

  // The stage job's allowlist. A new command fails the test below until someone adds it on
  // purpose.
  const stageAllowed = new Set([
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
    "mkdir",
    "node",
    "npm",
    "openssl",
    "sha256sum",
    "wc",
  ]);
  const stageNpmForms = [
    /^npm --version$/,
    // A read of the dist-tag npm's config gives, and a text list of every config layer without
    // npm's defaults, to find a refused key. They set nothing.
    /^npm config get tag$/,
    /^npm config list --no-json --no-long$/,
    /^npm pack --ignore-scripts --pack-destination STR npm@\d+\.\d+\.\d+$/,
    /^npm install --global --ignore-scripts STR$/,
    // Two exact forms: --tag next for a prerelease, and no --tag for a plain version.
    /^npm stage publish STR --tag next --access public --provenance --ignore-scripts --json$/,
    /^npm stage publish STR --access public --provenance --ignore-scripts --json$/,
  ];

  // The commands in these run scripts that the stage job's allowlist does not allow.
  function notAllowed(runs: string[]): string[] {
    return runs
      .flatMap((run) => commands(run))
      .filter((command) => {
        const word = command.split(" ")[0] ?? "";
        if (!stageAllowed.has(word)) return true;
        if (word === "npm") return !stageNpmForms.some((form) => form.test(command));
        // Inline code only. Never a file, so nothing from the tarball runs.
        if (word === "node") return !/^node -e STR( |$)/.test(command);
        // find runs a command with -exec, so it has one form: list the folder.
        if (word === "find") return command !== "find . -mindepth 1";
        return false;
      });
  }

  // Every command substitution in the workflow's run scripts, as scan reads it: quoted text is
  // STR. Any other form fails the test below, so a new one is read and added on purpose.
  const substitutions = new Set([
    "node -p STR",
    "sha256sum STR | cut -dSTR -f1",
    "find . -mindepth 1 | wc -l",
    "openssl dgst -sha512 -binary STR | base64 -w0",
    "npm --version",
    "npm config get tag",
    "npm config list --no-json --no-long",
    "node -e STR STR STR STR",
    "node -e STR STR",
  ]);

  // The text bash reads as shell in a run script: quoted text is STR and comments are dropped,
  // so the JavaScript of a node -e program and the words of a message do not count. Each
  // command substitution's body is on a line of its own.
  function shellText(run: string): string {
    const chunks: string[] = [];
    const [top] = scan(run, 0, false, chunks);
    return [top, ...chunks].join("\n");
  }

  // Shell forms the reader does not read. A backtick and <( and >( run a command the way $( does,
  // eval and exec run their arguments, xargs and find -exec run a command for each input, and
  // source or . runs a file. The test does not try to parse them: it fails on any run script in
  // the workflow that holds one, and names the form. A $( is allowed only in the forms above.
  // JavaScript's .exec( and find's -exec are not the shell's exec.
  //
  // bash also runs a command that no $( or backtick in the text shows. In arithmetic it
  // evaluates an array index inside a variable's value, and a $( in that index runs. Arithmetic
  // happens in $[ ], (( )), let, declare -i and typeset -i, the test operators -eq -ne -lt -le
  // -gt -ge and -v, and the expansions ${x:offset}, ${x[index]}, and ${!x}. Prompt expansion,
  // ${x@P}, runs a $( in a value too. A function can take the name of an allowed command such
  // as echo, and node -e "..." runs code from a variable. These forms are refused outright too.
  // The ${ forms are matched in the whole script, since bash expands them inside double quotes.
  // The others are matched in the shell text alone.
  function forbiddenForms(run: string): string[] {
    const found: string[] = [];
    const shell = shellText(run);
    if (run.includes("`")) found.push("backtick");
    for (const match of run.matchAll(/\$\(/g)) {
      const [body] = scan(run, (match.index ?? 0) + 2, true, []);
      const form = body.replace(/\s+/g, " ").trim();
      if (!substitutions.has(form)) found.push(`$(${form})`);
    }
    if (run.includes("<(")) found.push("<(");
    if (run.includes(">(")) found.push(">(");
    if (/(?<![\w.$-])eval\b/.test(run)) found.push("eval");
    if (/(?<![\w.$-])exec\b/.test(run)) found.push("exec");
    if (/\bxargs\b/.test(run)) found.push("xargs");
    if (/(?<!\w)-(?:exec|execdir|ok|okdir)\b/.test(run)) found.push("find -exec");
    if (
      /(?:^|[;&|(!{]|\b(?:if|then|elif|else|do|while|until)\b)[ \t]*(?:source|\.)[ \t]+\S/m.test(run)
    ) {
      found.push("source or . of a file");
    }
    if (/\$\{[#!]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])\s*:(?![-=+?])/.test(run)) {
      found.push("${name:offset}");
    }
    if (/\$\{[#!]?[A-Za-z_][A-Za-z0-9_]*\[/.test(run)) found.push("${name[index]}");
    if (run.includes("${!")) found.push("${!name}");
    if (/@[A-Za-z]\}/.test(run)) found.push("${name@op}");
    if (run.includes("$[")) found.push("$[");
    if (shell.includes("((")) found.push("((");
    if (/(?<![\w.$-])let\b/.test(shell)) found.push("let");
    if (/(?<![\w.$-])(?:declare|typeset)\b/.test(shell)) found.push("declare or typeset");
    for (const operator of ["-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-v"]) {
      if (new RegExp(`(?<![^\\s!(])${operator}(?![^\\s;&|)])`).test(shell)) found.push(operator);
    }
    if (/\(\s*\)/.test(shell) || /(?<![\w.$-])function\b/.test(shell)) {
      found.push("function definition");
    }
    if (/\bnode\s+(?:-e|--eval)\s+"/.test(run)) found.push('node -e "..."');
    return found;
  }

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

    const runs = stage.steps.map((step) => step.run ?? "");
    expect(runs.flatMap((run) => commands(run)).length).toBeGreaterThan(0);
    expect(notAllowed(runs)).toEqual([]);
    const runText = runs.join("\n");
    expect(runText).not.toMatch(/require\(\s*["'][./]/);
    expect(runText).not.toMatch(/\bimport\(/);

    // The reader cannot see a command in these forms, in any job, so none may appear.
    for (const { job, step } of allSteps(workflow)) {
      expect(forbiddenForms(step.run ?? ""), `${job}: ${step.name}`).toEqual([]);
    }
  });

  // bash reads [[ as a test only where a command starts. After another word it is a plain
  // word, so each line below runs three commands, and the one in the middle must not hide
  // inside a test that is not there.
  const hiddenCommands = [
    "echo [[ ; npm run build ; echo ]]",
    "echo ! [[ ; npm run build ; echo ]]",
    "echo if [[ ; npm run build ; echo ]]",
    "echo then [[ ; npm run build ; echo ]]",
    "echo a![[ ; npm run build ; echo ]]",
  ];

  it.each(hiddenCommands)("reads three commands, not one test, in: %s", (line) => {
    const [first, , last] = line.split(" ; ");
    expect(commands(line)).toEqual([first, "npm run build", last]);
  });

  // In these lines the ; & or | before [[ is escaped or part of a redirection such as >| or <&,
  // so [[ does not start a command, and bash runs npm run build.
  const hiddenAfterEscapeOrRedirection = [
    "echo >| [[ && npm run build ; echo ]]",
    "echo <& [[ || npm run build ; echo ]]",
    "echo \\; [[ ; npm run build ; echo ]]",
    "echo \\& [[ && npm run build ; echo ]]",
    "echo \\| [[ && npm run build ; echo ]]",
    "echo x\\;[[ ; npm run build ; echo ]]",
  ];

  it.each(hiddenAfterEscapeOrRedirection)("reads npm run build as a command in: %s", (line) => {
    expect(commands(line)).toContain("npm run build");
    expect(commands(line).at(-1)).toBe("echo ]]");
  });

  it.each([...hiddenCommands, ...hiddenAfterEscapeOrRedirection])(
    "fails the stage job allowlist for: %s",
    (line) => {
      expect(notAllowed([line])).toEqual(["npm run build"]);
    },
  );

  it("allows find in the stage job only to list the package folder", () => {
    expect(notAllowed(['[ "$(find . -mindepth 1 | wc -l)" != "1" ]'])).toEqual([]);
    expect(notAllowed(["find . -mindepth 1 -delete"])).toEqual(["find . -mindepth 1 -delete"]);
    expect(notAllowed(["find / -name x"])).toEqual(["find / -name x"]);
  });

  // Each line holds a form the reader cannot read, and the check names it.
  const forbidden: Array<[string, string]> = [
    ["backtick", "echo `npm run build`"],
    ["backtick", 'echo "`npm run build`"'],
    ["$(npm run build)", 'echo "$(npm run build)"'],
    ["$(npm config list)", 'config_list="$(npm config list)"'],
    ["$((1 + 1))", "echo $((1 + 1))"],
    ["<(", "cat <(npm run build)"],
    [">(", "echo x > >(npm run build)"],
    ["eval", 'eval "npm run build"'],
    ["exec", "exec npm run build"],
    ["exec", "echo x; exec 3>file"],
    ["xargs", "echo build | xargs npm run"],
    ["find -exec", "find . -mindepth 1 -exec npm run build ;"],
    ["find -exec", "find . -mindepth 1 -execdir npm run build {} +"],
    ["source or . of a file", "source ./steps.sh"],
    ["source or . of a file", ". ./steps.sh"],
    ["source or . of a file", 'echo x; . "${RUNNER_TEMP}/steps.sh"'],
    ["source or . of a file", "if true; then . steps.sh; fi"],
    // With x="a[$(npm run build)]", bash 5.3 runs npm run build in each line below, though none
    // holds a $( or a backtick the reader sees. Arithmetic on x evaluates the array index in it,
    // prompt expansion runs a $( in the text, a function can take an allowed command's name, and
    // node -e "..." runs code from a variable.
    ["-eq", 'x="a[${d}(npm run build)]"; [[ "${x}" -eq 0 ]]'],
    ["-v", '[[ -v "${x}" ]]'],
    ["-v", '[ -v "${x}" ]'],
    ["${name:offset}", 'echo "${TARBALL:x}"'],
    ["${name:offset}", 'echo "${TARBALL: -x}"'],
    ["${name[index]}", 'echo "${GITHUB_REF_NAME[x]}"'],
    ["${name[index]}", 'echo "${#GITHUB_REF_NAME[x]}"'],
    ["${name@op}", 'p="${d}(npm run build)"; echo "${p@P}"'],
    ["${name@op}", "p=$'\\x24(npm run build)'; echo \"${p@P}\""],
    ["${!name}", 'echo "${!x}"'],
    ["$[", "echo $[x]"],
    ["((", "(( x ))"],
    ["((", "for ((i = 0; i < x; i++)); do echo; done"],
    ["let", "let x"],
    ["declare or typeset", 'declare -i n; n="${x}"'],
    ["declare or typeset", "typeset -i n"],
    ["function definition", "echo () ( npm run build ); echo hi"],
    ["function definition", "[ () ( npm run build ); [ x ]"],
    ["function definition", "echo() { npm run build; }"],
    ["function definition", "function echo ( npm run build ); echo hi"],
    ['node -e "..."', "CODE='require(\"child_process\").execSync(\"npm run build\")'; node -e \"${CODE}\""],
  ];

  it.each(forbidden)("finds %s in: %s", (name, line) => {
    expect(forbiddenForms(line)).toEqual([name]);
  });

  it("finds no forbidden form in the shapes the workflow uses", () => {
    for (const line of [
      'if [ "$(find . -mindepth 1 | wc -l)" != "1" ]; then',
      'node -e \'const match = /^([0-7]+)$/.exec(text);\' "${TARBALL}"',
      'echo "Tag ${GITHUB_REF_NAME} does not match. Run it again."',
      'actual="$(sha256sum "${TARBALL}" | cut -d\' \' -f1)"',
      // JavaScript in a single-quoted program is not shell, and these expansions run nothing.
      'node -e \'let x = ((a) => a)(1); function f() {}\' -- "${GITHUB_REF_NAME#v}"',
      'echo "${A:-b} ${#A} ${A}"',
    ]) {
      expect(forbiddenForms(line), line).toEqual([]);
    }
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
    const staged = [...stageRun.matchAll(/\bnpm stage publish [^\n]*/g)].map((match) => match[0]);
    expect(staged).toEqual([
      'npm stage publish "./${TARBALL}" --tag next --access public --provenance --ignore-scripts --json > "${RUNNER_TEMP}/stage-result.json"',
      'npm stage publish "./${TARBALL}" --access public --provenance --ignore-scripts --json > "${RUNNER_TEMP}/stage-result.json"',
    ]);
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
    expect(summary?.env?.DIST_TAG).toBe("${{ steps.stage.outputs.dist_tag }}");
    for (const fact of [
      "GITHUB_REF_NAME",
      "GITHUB_SHA",
      "EXPECTED_SHA256",
      "INTEGRITY",
      "STAGE_ID",
      "DIST_TAG",
      "npm stage view",
      "npm stage download",
      "| sha256sum -c",
      "npm 11.15.0 or later",
      "npm stage approve",
      "npm stage reject",
      // A tag named main must not stand in for the branch when the owner starts verify.
      "gh workflow run publish.yml --ref refs/heads/main",
      // The summary comes from the run under review, so it points to the checklist the owner
      // runs from their own clone of main.
      "docs/guides/make-a-contribution.md",
      "This summary alone is not enough",
      "except the stage id and the sha256 digest",
      // The local build runs where no npm session exists, because npm ci runs install scripts.
      "not signed in to npm",
    ]) {
      expect(summaryRun, fact).toContain(fact);
    }
    // The tag is the one the stage step chose, never a fixed word.
    expect(summaryRun).not.toMatch(/tag latest/);
    expect(summaryRun).not.toContain("`");
    // The digest is compared by sha256sum -c, not by eye.
    expect(summaryRun).not.toMatch(/sha256sum usabl-/);

    // A cancelled or timed-out job can also stop after npm took the package.
    const last = steps[steps.length - 1];
    expect(last?.if).toBe(
      "(failure() || cancelled()) && steps.stage.outcome != 'skipped'",
    );
    expect(last?.run).toContain("npm stage list usabl");
    expect(last?.run).toContain("npm stage reject");
    expect(last?.run).toContain("Do not approve it");
    // npm can refuse a version before any upload, so the note does not say a package exists
    // in every case.
    expect(last?.run).toContain(
      "may exist on npm only if this run reached the npm stage publish command and npm took the upload",
    );
    expect(last?.run).toContain("then nothing is staged");
  });

  it("checks the live package and its provenance in a manual run that changes nothing", () => {
    const { workflow } = read();
    const verify = workflow.jobs.verify;
    expect(verify.environment).toBeUndefined();
    const actions = verify.steps.flatMap((step) =>
      step.uses ? [step.uses.split("@")[0]] : [],
    );
    expect(actions).toEqual(["actions/setup-node"]);
    // The only npm command fetches the pinned npm, for the Sigstore verifier it ships.
    const runs = verify.steps.flatMap((step) => commands(step.run ?? ""));
    for (const command of runs) {
      if (/^npm\b/.test(command)) {
        expect(command).toMatch(
          /^npm pack --ignore-scripts --pack-destination STR npm@11\.21\.3$/,
        );
      }
      expect(command).not.toMatch(/^(npx|git)\b/);
    }
    const fetch = verify.steps.find((step) =>
      /npm pack/.test(step.run ?? ""),
    );
    const fetchRun = fetch?.run ?? "";
    // The same pinned integrity as the stage job, checked before the tarball is unpacked.
    const stageInstall = workflow.jobs.stage.steps.find((step) =>
      /npm install --global/.test(step.run ?? ""),
    );
    expect(fetch?.env?.NPM_INTEGRITY).toBe(stageInstall?.env?.NPM_INTEGRITY);
    expect(fetchRun.indexOf("NPM_INTEGRITY")).toBeGreaterThan(
      fetchRun.indexOf("npm pack"),
    );
    expect(fetchRun.indexOf("tar -xzf")).toBeGreaterThan(
      fetchRun.indexOf("NPM_INTEGRITY"),
    );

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
      "/commits/tags/v${VERSION}",
      "/compare/${commit}...refs/heads/main",
      "^sha512-[A-Za-z0-9+/]{86}==$",
      VERIFY_ARGS,
    ]) {
      expect(run, fact).toContain(fact);
    }
    // The identity comes from the signed certificate, never from the statement body.
    expect(run).not.toContain("gitCommit");
    expect(run).not.toContain("externalParameters");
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

  it("names main by its full ref in every git command and every GitHub comparison", () => {
    // Git and GitHub try a tag before a branch for a short name. A tag named main or
    // origin/main would then stand in for the branch, and an off-main commit would pass.
    const { workflow } = read();
    const names: string[] = [];
    for (const { job, step } of allSteps(workflow)) {
      const run = step.run ?? "";
      expect(shortMainNames(run), `${job}: ${step.name}`).toEqual([]);
      names.push(...refNames(run));
    }
    expect(names).toContain("refs/remotes/origin/main");
    expect(names).toContain("refs/heads/main");
  });

  // Each line names main by a short name that a tag could shadow. Shell punctuation right after
  // the name must not hide it.
  const shortForms: string[] = [
    'if ! git merge-base --is-ancestor "${GITHUB_SHA}" origin/main; then',
    'git merge-base --is-ancestor "${GITHUB_SHA}" origin/main&&echo on main',
    'on="$(git rev-parse origin/main)"',
    'git diff --quiet main -- .github/workflows/publish.yml',
    'git log -1 "origin/main"',
    "git rev-parse 'heads/main^{commit}'",
    'git merge-base --is-ancestor "${GITHUB_SHA}" origin/main|| exit 1',
    'curl -o compare.json "${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/compare/${commit}...main"',
  ];

  it.each(shortForms)("finds the short name for main in: %s", (line) => {
    expect(shortMainNames(line)).not.toEqual([]);
  });
});

// The words of every git command in a run script, and both sides of every GitHub comparison.
// Quotes and shell punctuation split words, so `origin/main;` reads as `origin/main`.
function refNames(run: string): string[] {
  const names: string[] = [];
  for (const match of run.matchAll(/(?:^|[\s;&|(!])git\s[^\n]*/g)) {
    names.push(...match[0].split(/["'\s;&|()<>]+/).filter(Boolean));
  }
  for (const match of run.matchAll(/\/compare\/([^"\s]+)/g)) {
    names.push(...(match[1] ?? "").split("..."));
  }
  return names;
}

function shortMainNames(run: string): string[] {
  return refNames(run).filter((name) =>
    /^(main|origin\/main|heads\/main|remotes\/origin\/main)([\^~@].*)?$/.test(name),
  );
}

// Every value given to gh's --ref, anywhere in the text, and to its short form -r in a gh
// command. A quote before the value does not hide it. A backslash at the end of a line joins
// the next line to the command first, so a flag on a continued line does not hide it either.
function refValues(source: string): string[] {
  const text = source.replace(/\\\r?\n/g, " ");
  const values: string[] = [];
  for (const match of text.matchAll(/--ref(?:[\s=]+)["']?([^\s`"']*)/g)) {
    values.push(match[1] ?? "");
  }
  for (const line of text.matchAll(/\bgh\s[^\n]*/g)) {
    for (const match of line[0].matchAll(/(?:^|\s)-r(?:[\s=]+)?["']?([^\s`"']*)/g)) {
      values.push(match[1] ?? "");
    }
  }
  return values;
}

const CHECKLIST = "docs/guides/make-a-contribution.md";
const THREAT_MODEL = "docs/threat-model.md";

// The release section of the checklist, from its heading to the list of what is not proven.
function releaseSection(): string {
  const text = readFileSync(CHECKLIST, "utf8");
  const start = text.indexOf("## 9. Release a version");
  const end = text.indexOf("### Not yet proven", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

// A step's title is its first sentence, up to the first period or colon that ends a word.
function title(text: string): string {
  return text.split(/[.:](?:\s|$)/)[0]?.trim() ?? "";
}

// The numbered steps of the checklist. A step's text runs on in indented lines until a blank
// line.
function checklistSteps(): string[] {
  const steps: string[] = [];
  let current: string[] | null = null;
  for (const line of releaseSection().split("\n")) {
    const start = /^(\d+)\. (.*)$/.exec(line);
    if (start) {
      expect(Number(start[1])).toBe(steps.length + 1);
      current = [start[2] ?? ""];
      steps.push("");
    } else if (current && /^ {3}\S/.test(line)) {
      current.push(line.trim());
    } else {
      current = null;
    }
    if (current) steps[steps.length - 1] = title(current.join(" "));
  }
  return steps;
}

// The numbered steps the run summary prints.
function summarySteps(): string[] {
  const { workflow } = read();
  const summary = workflow.jobs.stage.steps.find(
    (step) => /GITHUB_STEP_SUMMARY/.test(step.run ?? "") && step.if === undefined,
  );
  const summaryPath = join(mkdtempSync(join(tmpdir(), "usabl-release-summary-")), "summary.md");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eu", "-c", summary?.run ?? ""], {
    env: {
      PATH: "/usr/bin:/bin",
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_REF_NAME: "v0.3.0-rc.1",
      GITHUB_SHA: "1".repeat(40),
      DIST_TAG: "next",
      EXPECTED_SHA256: "2".repeat(64),
      INTEGRITY: "example-integrity",
      STAGE_ID: "example-stage",
    },
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  const steps: string[] = [];
  for (const match of readFileSync(summaryPath, "utf8").matchAll(/^(\d+)\. (.*)$/gm)) {
    expect(Number(match[1])).toBe(steps.length + 1);
    steps.push(title(match[2] ?? ""));
  }
  return steps;
}

describe("publish workflow: the run summary follows the owner's checklist", () => {
  it("lists the checklist's steps, in the same order", () => {
    const checklist = checklistSteps();
    expect(checklist.length).toBeGreaterThanOrEqual(6);
    expect(summarySteps()).toEqual(checklist);
  });

  it("puts the workflow file check and the local build before approval", () => {
    const steps = summarySteps();
    const workflowFile = steps.findIndex((step) => /same file as on main/.test(step));
    const localBuild = steps.findIndex((step) => /^Build the commit yourself/.test(step));
    const approve = steps.findIndex((step) => /^Approve/.test(step));
    expect(workflowFile).toBeGreaterThan(-1);
    expect(localBuild).toBeGreaterThan(workflowFile);
    expect(approve).toBe(steps.length - 1);
  });

  it("starts verify on refs/heads/main everywhere, never on a short name a tag could shadow", () => {
    const sources: Array<[string, string]> = [
      [PATH, readFileSync(PATH, "utf8")],
      [CHECKLIST, readFileSync(CHECKLIST, "utf8")],
      [THREAT_MODEL, readFileSync(THREAT_MODEL, "utf8")],
    ];
    for (const [path, text] of sources) {
      for (const value of refValues(text)) {
        expect(value, path).toBe("refs/heads/main");
      }
    }
    expect(readFileSync(CHECKLIST, "utf8")).toContain(
      "gh workflow run publish.yml --ref refs/heads/main",
    );
  });

  const refForms: Array<[string, string]> = [
    ["gh workflow run publish.yml --ref main -f version=1.2.3", "main"],
    ["gh workflow run publish.yml --ref=main", "main"],
    ['gh workflow run publish.yml --ref "main" -f version=1.2.3', "main"],
    ["gh workflow run publish.yml --ref 'main'", "main"],
    ["gh workflow run publish.yml -r main -f version=1.2.3", "main"],
    ['gh workflow run publish.yml -r "main"', "main"],
    ["gh workflow run publish.yml -r=main", "main"],
    ["gh workflow run publish.yml -rmain", "main"],
    ["start it with `--ref main` on the branch", "main"],
    // A backslash at the end of a line continues the command on the next line.
    ["gh workflow run publish.yml \\\n  -r main -f version=1.2.3", "main"],
    ["gh workflow run publish.yml \\\n  -f version=1.2.3 \\\n  -r main", "main"],
    ["gh workflow run publish.yml --ref \\\n  main", "main"],
  ];

  it.each(refForms)("reads the ref in: %s", (line, value) => {
    expect(refValues(line)).toEqual([value]);
  });

  it("reads no ref from other short flags", () => {
    expect(refValues("rm -rf build && grep -r main docs && gh workflow run publish.yml -f version=1")).toEqual([]);
  });

  // Checklist step 5 compares the local build with the staged download. Two missing or empty
  // files unzip to two empty streams that cmp calls the same, so the command must check both
  // files first. These cases run the checklist's own lines with bash.
  function runCompare(
    files: Record<string, Buffer | "link">,
    env: Record<string, string>,
  ): { status: number | null; output: string } {
    const section = releaseSection();
    const start = section.indexOf("local_tgz=");
    const line = section.indexOf("same content as the staged package", start);
    expect(start).toBeGreaterThan(-1);
    expect(line).toBeGreaterThan(start);
    const script = section.slice(start, section.indexOf("\n", line));
    const dir = mkdtempSync(join(tmpdir(), "usabl-publish-compare-"));
    for (const [name, data] of Object.entries(files)) {
      if (data === "link") {
        symlinkSync(join(dir, "usabl-1.2.3.tgz"), join(dir, name));
      } else {
        writeFileSync(join(dir, name), data);
      }
    }
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  const tar = tarBody([manifestEntry, { name: "package/index.js", data: "export {};" }]);
  const other = tarBody([manifestEntry, { name: "package/index.js", data: "export { x };" }]);
  const set = { version: "1.2.3", staged: "staged.tgz" };

  it("reports a match for the same tar under different gzip bytes", () => {
    const result = runCompare(
      { "usabl-1.2.3.tgz": gzipSync(tar, { level: 9 }), "staged.tgz": gzipSync(tar, { level: 1 }) },
      set,
    );
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("same content as the staged package");
  });

  const failClosed: Array<[string, Record<string, Buffer | "link">, Record<string, string>]> = [
    ["the content differs", { "usabl-1.2.3.tgz": gzipSync(tar), "staged.tgz": gzipSync(other) }, set],
    ["both files are missing", {}, set],
    ["both files are empty", { "usabl-1.2.3.tgz": Buffer.alloc(0), "staged.tgz": Buffer.alloc(0) }, set],
    ["staged names the local file", { "usabl-1.2.3.tgz": gzipSync(tar) }, { version: "1.2.3", staged: "usabl-1.2.3.tgz" }],
    ["staged is a link to the local file", { "usabl-1.2.3.tgz": gzipSync(tar), "staged.tgz": "link" }, set],
    ["staged has bytes after the gzip data", { "usabl-1.2.3.tgz": gzipSync(tar), "staged.tgz": Buffer.concat([gzipSync(tar), Buffer.from("extra")]) }, set],
    ["staged is not gzip", { "usabl-1.2.3.tgz": gzipSync(tar), "staged.tgz": tar }, set],
    ["staged is not set", { "usabl-1.2.3.tgz": gzipSync(tar), "staged.tgz": gzipSync(tar) }, { version: "1.2.3" }],
    ["version is not set", { "usabl-.tgz": gzipSync(tar), "staged.tgz": gzipSync(tar) }, { staged: "staged.tgz" }],
  ];

  it.each(failClosed)("reports no match when %s", (_label, files, env) => {
    const result = runCompare(files, env);
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).not.toContain("same content as the staged package");
  });

  it("says in checklist step 3 which dist-tag a plain version and a release candidate get", () => {
    const section = releaseSection();
    const three = section.slice(section.indexOf("\n3. "), section.indexOf("\n4. "));
    expect(three).toContain("`latest`");
    expect(three).toContain("`next`");
  });
});

// The real npm on this machine. The stand-in below passes npm config commands to it.
const REAL_NPM = spawnSync("bash", ["--noprofile", "--norc", "-c", "command -v npm"], {
  encoding: "utf8",
}).stdout.trim();

// npm config the runner, not the workflow, could supply: environment variables, a user config
// file in the home folder, a global config file, and a project config file in the folder npm
// runs in.
type RunnerConfig = {
  env?: Record<string, string>;
  userConfig?: string;
  globalConfig?: string;
  projectConfig?: string;
};

// The address the step reads the published versions from, and the time limit on that read. The
// tests run the step against a stand-in registry on 127.0.0.1. So they put the stand-in's address
// in place of this one, and a limit of five seconds in place of this one when the stand-in
// stalls. Five seconds leaves the request time to reach the stand-in on a busy machine, so the
// stall is what the case tests.
const REGISTRY_URL = "https://registry.npmjs.org/usabl";
const READ_LIMIT = "AbortSignal.timeout(120000)";
const STALL_LIMIT = "AbortSignal.timeout(5000)";

// What the stand-in registry does with a request: answer with a status and a body, send nothing,
// send the headers and then nothing, or not listen at all.
type Registry = {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  stall?: "headers" | "body";
  closed?: boolean;
};

type RegistryRequest = { method: string; url: string; headers: IncomingHttpHeaders };

// A package document as the registry serves it at https://registry.npmjs.org/usabl: one manifest
// per version under versions, and latest on the last plain version listed. A case can add fields
// to a version's manifest.
function packageDocument(
  versions: string[],
  manifests: Record<string, Record<string, unknown>> = {},
): string {
  const plain = versions.filter((version) => !version.includes("-"));
  return `${JSON.stringify({
    _id: "usabl",
    name: "usabl",
    "dist-tags": { latest: plain.at(-1) ?? versions.at(-1) },
    versions: Object.fromEntries(
      versions.map((version) => [
        version,
        {
          name: "usabl",
          version,
          dist: { tarball: `https://registry.npmjs.org/usabl/-/usabl-${version}.tgz` },
          ...manifests[version],
        },
      ]),
    ),
  })}\n`;
}

// The versions of usabl on 2026-12-10, as the registry's package document listed them.
const TODAY_REGISTRY = packageDocument(["0.0.0-stage", "0.0.0"]);

// The steps that read the runner's npm config and the registry: the ones after npm is installed,
// up to and including the Stage step.
function stagingSteps(workflow: Workflow): Step[] {
  const stage = workflow.jobs.stage;
  const from = stepIndex(stage, /npm install --global/);
  const to = stage.steps.findIndex((item) => item.id === "stage");
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return stage.steps.slice(from + 1, to + 1);
}

// Runs a script with bash, the way a GitHub-hosted runner runs a step. It uses spawn, not
// spawnSync, so the stand-in registry in this process can answer while the script runs.
function runBash(
  script: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], { cwd, env });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

// Runs the steps from the npm config checks to the Stage step, in order, and stops after a step
// that fails, as the runner does. A stand-in npm records its arguments and prints an empty
// result. It passes npm config commands to the real npm, which reads its config from a fresh
// home folder and global config file, holding only what the case plants. The step's read of the
// published versions goes to a stand-in registry, which logs each request and answers as the
// case says, with today's versions by default. If a step ever read the versions with npm view,
// the stand-in npm would send that to the real npm and the same stand-in registry. In planted
// config, REGISTRY_HOST stands for the stand-in registry's host and port. The environment also
// holds values an attacker might hope the step reads.
async function runStageCommand(
  refName: string,
  config: RunnerConfig = {},
  registry: Registry = {},
): Promise<{
  status: number | null;
  output: string;
  args: string[];
  requests: RegistryRequest[];
  outputs: string;
}> {
  const { workflow } = read();
  const root = mkdtempSync(join(tmpdir(), "usabl-publish-stage-"));
  const bin = join(root, "bin");
  const folder = join(root, "package");
  const home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(folder);
  mkdirSync(home);

  const requests: RegistryRequest[] = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers });
    if (registry.stall === "headers") return;
    response.writeHead(registry.status ?? 200, {
      "content-type": "application/json",
      ...registry.headers,
    });
    if (registry.stall === "body") {
      response.write("{");
      return;
    }
    response.end(registry.body ?? TODAY_REGISTRY);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (registry.closed) {
    await new Promise((resolve) => server.close(resolve));
  }
  const planted = (text: string): string => text.replaceAll("REGISTRY_HOST", host);

  if (config.userConfig !== undefined) {
    writeFileSync(join(home, ".npmrc"), planted(config.userConfig));
  }
  if (config.globalConfig !== undefined) {
    writeFileSync(join(root, "global-npmrc"), planted(config.globalConfig));
  }
  // No folder above this one holds a package.json or node_modules, so npm reads this file as
  // the project config.
  if (config.projectConfig !== undefined) {
    writeFileSync(join(folder, ".npmrc"), planted(config.projectConfig));
  }
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/bin/bash",
      `if [ "$1" = config ]; then exec "${REAL_NPM}" "$@"; fi`,
      `if [ "$1" = view ]; then exec "${REAL_NPM}" "$@" --registry "http://${host}/"; fi`,
      `printf '%s\\n' "$@" > "${join(root, "npm-args")}"`,
      "echo '{}'",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(join(root, "output"), "");
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    // GitHub-hosted runners set CI, and npm then makes no update check.
    CI: "true",
    NPM_CONFIG_GLOBALCONFIG: join(root, "global-npmrc"),
    TARBALL: "usabl-1.2.3.tgz",
    GITHUB_REF_NAME: refName,
    RUNNER_TEMP: root,
    GITHUB_OUTPUT: join(root, "output"),
    dist_tag: "crafted",
    DIST_TAG: "crafted",
    INPUT_TAG: "crafted",
    TAG: "crafted",
    ...config.env,
  };

  let status: number | null = 0;
  let output = "";
  try {
    for (const [index, step] of stagingSteps(workflow).entries()) {
      const script = (step.run ?? "exit 1")
        .replaceAll(REGISTRY_URL, `http://${host}/usabl`)
        .replaceAll(READ_LIMIT, registry.stall ? STALL_LIMIT : READ_LIMIT);
      // Every read goes to the stand-in. A read of the real registry would test nothing.
      expect(script).not.toContain("registry.npmjs.org");
      writeFileSync(join(root, `step-${index}.sh`), script);
      const ran = await runBash(join(root, `step-${index}.sh`), folder, env);
      status = ran.status;
      output += ran.output;
      if (status !== 0) break;
    }
  } finally {
    server.closeAllConnections();
    if (server.listening) server.close();
  }
  const lines = (file: string): string[] => {
    try {
      return readFileSync(join(root, file), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  return {
    status,
    output,
    args: lines("npm-args"),
    requests,
    outputs: readFileSync(join(root, "output"), "utf8"),
  };
}

// Each Stage step run starts the real npm to read its config, which takes more than the default
// five seconds on a busy machine.
describe("publish workflow: the npm dist-tag", { timeout: 30_000 }, () => {
  // npm 11 refuses to stage a prerelease version without --tag (lib/commands/publish.js in npm
  // 11.21.3). A release candidate must not become the version npm installs by default. A plain
  // version gets no --tag: npm then applies latest itself, and refuses a version lower than the
  // highest plain version already published. Any explicit tag, even latest, turns that off.
  const tail = ["--access", "public", "--provenance", "--ignore-scripts", "--json"];
  const cases: Array<[string, string, string[]]> = [
    ["v1.2.3", "latest", ["stage", "publish", "./usabl-1.2.3.tgz", ...tail]],
    ["v0.3.0", "latest", ["stage", "publish", "./usabl-1.2.3.tgz", ...tail]],
    ["v1.2.3-rc.1", "next", ["stage", "publish", "./usabl-1.2.3.tgz", "--tag", "next", ...tail]],
    ["v0.3.0-beta", "next", ["stage", "publish", "./usabl-1.2.3.tgz", "--tag", "next", ...tail]],
    ["v1.0.0-0", "next", ["stage", "publish", "./usabl-1.2.3.tgz", "--tag", "next", ...tail]],
  ];

  // The step reads the package document once, and sends nothing that can carry a token.
  const readOnce = (requests: RegistryRequest[]): void => {
    expect(requests.map((item) => `${item.method} ${item.url}`)).toEqual(["GET /usabl"]);
    for (const header of ["authorization", "cookie", "proxy-authorization", "npm-auth-type"]) {
      expect(requests[0]?.headers[header], header).toBeUndefined();
    }
  };

  // These runs plant no npm config, so they also show that a runner with no tag setting stages.
  it.each(cases)("stages %s under %s", async (refName, tag, args) => {
    const result = await runStageCommand(refName);
    expect(result.status, result.output).toBe(0);
    // The exact arguments: no --force, and --tag only for a prerelease.
    expect(result.args).toEqual(args);
    expect(result.outputs).toContain(`dist_tag=${tag}\n`);
    // The step read the published versions first.
    readOnce(result.requests);
  });

  // npm also reads config this workflow does not write: an environment variable, a user config
  // file, a global config file, or a project config file in the folder npm runs in. The runner
  // image could supply any of them. A tag other than latest there would stage a plain version
  // under it. A tag of latest stages under the right tag, but npm then skips its check against
  // a version lower than one already published (lib/commands/publish.js in npm 11.21.3 skips it
  // when any config sets the tag). So the step stages nothing when any config sets the tag. The
  // real npm reads the config here.
  //
  // The step refuses these settings too. registry and scope pick another host for the upload.
  // offline, prefer-offline, cache-min, and cache can make npm's read of the published versions
  // fail or come from a cache, and npm then skips its check against a lower version, while the
  // upload, which npm never caches, still goes. A proxy carries every request and could drop
  // the read alone. strict-ssl, ca, and cafile let a host that is not the registry answer for
  // it. npm writes its logs into a cache folder, so the cache case gets a folder of its own.
  // fetch-timeout and fetch-retries can make that read time out or give up while the upload
  // still goes.
  const plantedCache = mkdtempSync(join(tmpdir(), "usabl-publish-cache-"));
  const refusedSettings: Array<[string, string]> = [
    ["registry", "https://registry.example.com/"],
    ["scope", "@example"],
    ["offline", "true"],
    ["prefer-offline", "true"],
    ["cache-min", "9999"],
    ["cache", plantedCache],
    ["proxy", "http://proxy.example.com:8080/"],
    ["https-proxy", "http://proxy.example.com:8080/"],
    ["strict-ssl", "false"],
    ["ca", "PLACEHOLDER"],
    ["cafile", join(plantedCache, "no-such-ca.pem")],
    ["fetch-timeout", "1500"],
    ["fetch-retries", "0"],
  ];
  // Environment variables the step refuses: the proxy variables npm reads, in any letter case,
  // NODE_EXTRA_CA_CERTS, which adds trusted certificates for every request, as ca does, and
  // NODE_TLS_REJECT_UNAUTHORIZED. npm ignores that one, but node's fetch, which reads the
  // published versions, accepts any certificate when it is 0.
  const refusedVariables: Array<[string, string]> = [
    ...["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "proxy"].map((name): [string, string] => [
      name,
      "http://proxy.example.com:8080/",
    ]),
    ["NODE_EXTRA_CA_CERTS", join(plantedCache, "extra-ca.pem")],
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
  ];
  const layers: Array<[string, (key: string, value: string) => RunnerConfig]> = [
    [
      "an upper case NPM_CONFIG_ environment variable",
      (key, value) => ({ env: { [`NPM_CONFIG_${key.toUpperCase().replaceAll("-", "_")}`]: value } }),
    ],
    [
      "a lower case npm_config_ environment variable",
      (key, value) => ({ env: { [`npm_config_${key.replaceAll("-", "_")}`]: value } }),
    ],
    ["a user config file", (key, value) => ({ userConfig: `${key}=${value}\n` })],
    ["a global config file", (key, value) => ({ globalConfig: `${key}=${value}\n` })],
    [
      "a project config file in the package folder",
      (key, value) => ({ projectConfig: `${key}=${value}\n` }),
    ],
  ];
  const fileLayers = layers.filter(([where]) => !where.includes("environment"));
  const userFile = (key: string, value: string): RunnerConfig => ({
    userConfig: `${key}=${value}\n`,
  });
  const runnerConfigs: Array<[string, RunnerConfig]> = [
    ...layers.flatMap(([where, make]) =>
      ["latest", "next", "crafted"].map((tag): [string, RunnerConfig] => [
        `tag "${tag}" in ${where}`,
        make("tag", tag),
      ]),
    ),
    // npm skips an environment variable with an empty value, so only a file sets an empty tag.
    ...fileLayers.map(([where, make]): [string, RunnerConfig] => [
      `tag "" in ${where}`,
      make("tag", ""),
    ]),
    // force skips npm's version checks before it stages (lib/commands/publish.js lines 128 and
    // 176 in npm 11.21.3), so a lower plain version would take latest.
    ...layers.map(([where, make]): [string, RunnerConfig] => [
      `force "true" in ${where}`,
      make("force", "true"),
    ]),
    ...refusedSettings.map(([key, value]): [string, RunnerConfig] => [
      `${key} in a user config file`,
      userFile(key, value),
    ]),
    ...refusedVariables.map(([name, value]): [string, RunnerConfig] => [
      `the ${name} environment variable`,
      { env: { [name]: value } },
    ]),
    // With json set, npm config list prints every setting, the default tag among them, as JSON,
    // where a check for a tag line finds none. So the step asks for the text form.
    [
      'json "true" in the environment and tag "latest" in a user config file',
      { env: { NPM_CONFIG_JSON: "true" }, userConfig: "tag=latest\n" },
    ],
    // With usage set, npm prints its help in place of any config. The read of the tag then
    // does not give latest, so the step stops.
    [
      'usage "true" in the environment, which prints help in place of the config',
      { env: { NPM_CONFIG_USAGE: "true" } },
    ],
  ];

  const configCases = runnerConfigs.flatMap(([label, config]) =>
    ["v1.2.3", "v1.2.3-rc.1"].map((refName): [string, string, RunnerConfig] => [refName, label, config]),
  );

  it.each(configCases)("stages nothing for %s with %s", async (refName, _label, config) => {
    expect(REAL_NPM).not.toBe("");
    const result = await runStageCommand(refName, config);
    expect(result.status, result.output).toBe(1);
    expect(result.args).toEqual([]);
    expect(result.output).toMatch(/nothing is staged/);
    // The read of the published versions comes after these checks, so a refused setting never
    // reaches it.
    expect(result.requests).toEqual([]);
  });

  // The tag check names no tag value. With usage set, npm prints its help in place of the tag,
  // and the message says so.
  it("says the tag is not latest, and prints no tag value, when npm's config sets another tag", async () => {
    const result = await runStageCommand("v1.2.3", { env: { NPM_CONFIG_TAG: "SECRETPOISON" } });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/On this runner, the dist-tag in npm's config is not latest, so nothing is staged/);
    expect(result.output).not.toContain("SECRETPOISON");
  });

  it("says npm printed its help in place of the tag when usage is set", async () => {
    const result = await runStageCommand("v1.2.3", { env: { NPM_CONFIG_USAGE: "true" } });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/On this runner, npm printed its help text in place of the dist-tag, so nothing is staged/);
    expect(result.output).not.toMatch(/is not latest/);
    expect(result.output).not.toContain("npm config set");
  });

  // The step names the refused keys and variables it found, and never their values, so the
  // owner knows what to remove, and a proxy password or a file path does not reach the log.
  const refusalLine = (output: string): string =>
    output.split("\n").find((line) => line.includes("nothing is staged")) ?? "";
  const namedKeys = (output: string): string[] | null => {
    const match = /npm reads config that sets keys this step refuses, so nothing is staged: ([a-z, -]+)\./.exec(output);
    return match ? (match[1] ?? "").split(", ") : null;
  };
  const namedVariables = (output: string): string[] | null => {
    const match = /the environment sets variables this step refuses, so nothing is staged: ([A-Za-z_, ]+)\./.exec(output);
    return match ? (match[1] ?? "").split(", ") : null;
  };

  it.each([["tag", "latest"], ["force", "true"], ...refusedSettings])(
    "names only the key %s, without its value, when a user config file sets it",
    async (key, value) => {
      const result = await runStageCommand("v1.2.3", userFile(key, value));
      expect(result.status, result.output).toBe(1);
      expect(namedKeys(result.output), result.output).toEqual([key]);
      expect(refusalLine(result.output)).not.toContain(value);
    },
  );

  it.each(refusedVariables)(
    "names only the variable %s, without its value, when the environment sets it",
    async (name, value) => {
      const result = await runStageCommand("v1.2.3", { env: { [name]: value } });
      expect(result.status, result.output).toBe(1);
      expect(namedVariables(result.output), result.output).toEqual([name]);
      expect(refusalLine(result.output)).not.toContain(value);
    },
  );

  // With long set, npm config list prints every default, the tag and the registry among them.
  // The step lists with --no-long, so long alone, which is not a refused key, stops nothing.
  it.each([
    ["a user config file", { userConfig: "long=true\n" }],
    ["the environment", { env: { NPM_CONFIG_LONG: "true" } }],
  ])("stages when %s sets long and nothing else", async (_where, config: RunnerConfig) => {
    const result = await runStageCommand("v1.2.3", config);
    expect(result.status, result.output).toBe(0);
    expect(result.args).toEqual(["stage", "publish", "./usabl-1.2.3.tgz", ...tail]);
  });

  // npm sends a token from its config with its own reads. The step's read uses node's fetch,
  // which reads no npm config, so a token in the runner's npm config never reaches the registry.
  it("sends no token from the runner's npm config with its read of the published versions", async () => {
    const result = await runStageCommand("v0.3.0", {
      userConfig: "//REGISTRY_HOST/:_authToken=SECRETPOISON\n//registry.npmjs.org/:_authToken=SECRETPOISON\n",
    });
    expect(result.status, result.output).toBe(0);
    readOnce(result.requests);
    expect(JSON.stringify(result.requests)).not.toContain("SECRETPOISON");
  });

  // npm skips its own check against a lower version without a word when its read of the
  // published versions fails or times out, and it ignores a deprecated version. So the step
  // reads the published versions itself first: the keys of the versions object in the
  // registry's package document, read with node's fetch and no token. A plain version must be
  // greater than every published plain version, compared by number, with prereleases left out
  // and deprecated versions counted. A prerelease stages under next and is not compared. A read
  // that fails, times out, answers with another status, or gives anything but a package
  // document with versions in the strict form stops the step.
  const plainArgs = ["stage", "publish", "./usabl-1.2.3.tgz", ...tail];
  const nextArgs = ["stage", "publish", "./usabl-1.2.3.tgz", "--tag", "next", ...tail];
  const listed = (...versions: string[]): Registry => ({ body: packageDocument(versions) });

  const stagedAgainst: Array<[string, string, Registry, string[]]> = [
    ["v0.3.0-rc.1", "today's registry", {}, nextArgs],
    ["v0.3.0", "today's registry", {}, plainArgs],
    ["v0.3.0", "today's registry with 0.3.0-rc.1 published", listed("0.0.0-stage", "0.0.0", "0.3.0-rc.1"), plainArgs],
    ["v1.2.3", "a lower plain version", listed("0.0.0", "1.2.2"), plainArgs],
    ["v1.2.3", "only prereleases, higher ones too", listed("1.2.3-rc.1", "1.3.0-rc.1", "2.0.0-0"), plainArgs],
    ["v1.2.3", "0.0.0 only", listed("0.0.0"), plainArgs],
    ["v1.10.0", "1.9.0, lower by number though higher as text", listed("1.9.0"), plainArgs],
    ["v1.2.3-rc.1", "a higher plain version, since a prerelease is not compared", listed("9.0.0"), nextArgs],
  ];

  it.each(stagedAgainst)("stages %s against %s", async (refName, _label, registry, args) => {
    const result = await runStageCommand(refName, {}, registry);
    expect(result.status, result.output).toBe(0);
    readOnce(result.requests);
    expect(result.args).toEqual(args);
  });

  const higher = /usabl (\S+) is already published, and (\S+) is not greater than it, so nothing is staged/;
  const again = /This step compares the version with every published version before it stages, and it stages nothing without that comparison\. Run the release again\./;
  const notDocument = /The registry gave no package document for usabl with a versions object, so nothing is staged/;
  const oddVersion = (shown: string): RegExp =>
    new RegExp(
      `The registry lists ${shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} as a version of usabl, and this step compares only versions in the strict form, such as 0\\.3\\.0 or 0\\.3\\.0-rc\\.1, so nothing is staged`,
    );
  const refusedAgainst: Array<[string, string, Registry, RegExp]> = [
    ["v1.2.3", "a higher plain version", listed("0.0.0", "1.3.0"), /usabl 1\.3\.0 is already published, and 1\.2\.3 is not greater than it/],
    ["v1.2.3", "an equal plain version", listed("0.0.0-stage", "0.0.0", "1.2.3"), /usabl 1\.2\.3 is already published, and 1\.2\.3 is not greater than it/],
    ["v1.9.0", "1.10.0, higher by number though lower as text", listed("1.10.0"), /usabl 1\.10\.0 is already published, and 1\.9\.0 is not greater than it/],
    ["v0.0.0", "today's registry, which holds 0.0.0", {}, higher],
    [
      "v1.2.3",
      "a deprecated higher plain version",
      { body: packageDocument(["0.0.0", "1.3.0"], { "1.3.0": { deprecated: "Use 1.2.2." } }) },
      /usabl 1\.3\.0 is already published, and 1\.2\.3 is not greater than it/,
    ],
    // The manifest latest names lists only lower versions in its own versions field. npm view
    // usabl versions prints that field in place of the registry's list, so it would let 0.3.0
    // through. The step reads the registry's own list.
    [
      "v0.3.0",
      "a registry whose latest manifest lists only lower versions in its own versions field",
      {
        body: `${JSON.stringify({
          ...JSON.parse(packageDocument(["0.0.0-stage", "0.0.0", "0.4.0"], { "0.0.0": { versions: ["0.0.0"] } })),
          "dist-tags": { latest: "0.0.0" },
        })}\n`,
      },
      /usabl 0\.4\.0 is already published, and 0\.3\.0 is not greater than it/,
    ],
    ...["v1.2.3", "v1.2.3-rc.1"].flatMap((refName): Array<[string, string, Registry, RegExp]> => [
      [refName, "a registry that does not listen", { closed: true }, /This step could not read the published versions of usabl from the registry \(ECONNREFUSED\), so nothing is staged/],
      [refName, "a registry that sends nothing", { stall: "headers" }, /The read of the published versions of usabl from the registry took more than 120 seconds, so nothing is staged/],
      [refName, "a registry that stops in the middle of the body", { stall: "body" }, /The read of the published versions of usabl from the registry took more than 120 seconds, so nothing is staged/],
      [refName, "a 404 answer", { status: 404, body: "{}" }, /The registry answered the read of the published versions of usabl with status 404, not 200, so nothing is staged/],
      [refName, "a 500 answer", { status: 500, body: TODAY_REGISTRY }, /with status 500, not 200, so nothing is staged/],
      [refName, "a redirect to another host", { status: 301, headers: { location: "https://registry.example.com/usabl" }, body: "" }, /with status 301, not 200, so nothing is staged/],
      [refName, "a body over 16 MiB", { body: `${TODAY_REGISTRY}${" ".repeat(16 * 1024 * 1024)}` }, /The registry sent more than 16 MiB for the published versions of usabl, so nothing is staged/],
      [refName, "an empty body", { body: "" }, notDocument],
      [refName, "text that is not JSON", { body: "0.0.0\n" }, notDocument],
      [refName, "a JSON string", { body: '"0.0.0"\n' }, notDocument],
      [refName, "a list of versions, not a package document", { body: '["0.0.0"]\n' }, notDocument],
      [refName, "a document with no versions", { body: '{ "name": "usabl" }\n' }, notDocument],
      [refName, "a document whose versions is null", { body: '{ "name": "usabl", "versions": null }\n' }, notDocument],
      [refName, "a document whose versions is a list", { body: '{ "name": "usabl", "versions": ["0.0.0"] }\n' }, notDocument],
      [refName, "a document whose versions is a string", { body: '{ "name": "usabl", "versions": "0.0.0" }\n' }, notDocument],
      [refName, "a document for another package", { body: packageDocument(["0.0.0"]).replace('"name":"usabl"', '"name":"other"') }, notDocument],
      [refName, "a document with no versions listed", { body: packageDocument([]) }, /The package document of usabl lists no versions, though usabl has published versions, so nothing is staged\. The read is wrong\. Run the release again\./],
      [refName, "a tag name listed as a version", listed("0.0.0", "latest"), oddVersion('"latest"')],
      [refName, "a version with a leading zero", listed("0.0.0", "01.0.0"), oddVersion('"01.0.0"')],
      [refName, "a version with a v in front", listed("0.0.0", "v9.0.0"), oddVersion('"v9.0.0"')],
      [refName, "a version with build metadata", listed("0.0.0", "9.0.0+build"), oddVersion('"9.0.0+build"')],
    ]),
  ];

  it.each(refusedAgainst)("stages nothing for %s against %s, and says why", async (refName, _label, registry, why) => {
    const result = await runStageCommand(refName, {}, registry);
    expect(result.status, result.output).toBe(1);
    if (registry.closed) {
      expect(result.requests).toEqual([]);
    } else {
      readOnce(result.requests);
    }
    expect(result.args).toEqual([]);
    expect(result.output).toMatch(why);
  });

  it.each([
    ["a failed read", { closed: true }],
    ["a read that took too long", { stall: "headers" }],
    ["a status other than 200", { status: 503, body: "" }],
  ] as Array<[string, Registry]>)("tells the owner to run the release again after %s", async (_label, registry) => {
    const result = await runStageCommand("v1.2.3", {}, registry);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(again);
  });

  // A registry key is text from the network. The message shows it on its own line's end, in
  // quotes, with only printable ASCII, so it cannot start a workflow command or a new line.
  it("shows an odd version from the registry only as printable text", async () => {
    const result = await runStageCommand("v1.2.3", {}, listed("0.0.0", "\n::error::x\u0007"));
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(oddVersion('"?::error::x?"'));
    expect(result.output.split("\n").some((line) => line.startsWith("::"))).toBe(false);
  });

  it("reads the published versions with fetch, with no header and no npm, within 120 seconds, after the runner checks", () => {
    const { workflow } = read();
    const steps = workflow.jobs.stage.steps;
    const stageAt = steps.findIndex((item) => item.id === "stage");
    const run = steps[stageAt - 1]?.run ?? "";
    // One read of one fixed address, with one time limit. The tests replace exactly these.
    expect(run.split(REGISTRY_URL)).toHaveLength(2);
    expect(run.split(READ_LIMIT)).toHaveLength(2);
    expect(run).toContain(`await fetch("${REGISTRY_URL}", { redirect: "manual", signal: ${READ_LIMIT} })`);
    expect(run).not.toMatch(/headers\s*:/);
    expect(run).not.toMatch(/npm view|npm_config|_authToken/);
    const readAt = run.indexOf(REGISTRY_URL);
    for (const check of ["node_extra_ca_certs", "node_tls_reject_unauthorized", "npm config get tag", "npm config list --no-json --no-long"]) {
      expect(run.indexOf(check), check).toBeGreaterThan(-1);
      expect(readAt, check).toBeGreaterThan(run.indexOf(check));
    }
  });

  // A refusal before staging must not start the note for a failure after staging. So every
  // check runs in its own step before the Stage step. When one refuses, the runner skips the
  // Stage step, its outcome is skipped, and the note's condition is false.
  it("runs every check in its own step before the Stage step, which refuses nothing itself", () => {
    const { workflow } = read();
    const steps = workflow.jobs.stage.steps;
    const stageAt = steps.findIndex((item) => item.id === "stage");
    const checks = steps[stageAt - 1];
    expect(checks?.name).toBe("Runner config and published versions allow staging");
    expect(checks?.if).toBeUndefined();
    // The same folder, so npm reads the same project config in both steps.
    expect(checks?.["working-directory"]).toBe(steps[stageAt]?.["working-directory"]);
    const stageRun = steps[stageAt]?.run ?? "";
    expect(stageRun).not.toMatch(/nothing is staged|exit|process\.exit|node -e|npm config|fetch/);
    expect(commands(stageRun).filter((command) => /^npm\b/.test(command))).toEqual([
      "npm stage publish STR --tag next --access public --provenance --ignore-scripts --json",
      "npm stage publish STR --access public --provenance --ignore-scripts --json",
    ]);
    expect(steps.at(-1)?.if).toBe("(failure() || cancelled()) && steps.stage.outcome != 'skipped'");
  });

  it("passes no --force and no -f to any npm command", () => {
    const { workflow } = read();
    for (const { job, step } of allSteps(workflow)) {
      for (const command of commands(step.run ?? "")) {
        if (/^npm\b/.test(command)) {
          expect(command, `${job}: ${step.name}`).not.toMatch(/(^|\s)(--force|-f)(\s|=|$)/);
        }
      }
    }
  });

  it("takes the dist-tag from no input and no expression", () => {
    const { workflow } = read();
    const step = workflow.jobs.stage.steps.find((item) => item.id === "stage");
    expect(Object.keys(step?.env ?? {})).toEqual(["TARBALL"]);
    const run = step?.run ?? "";
    // The only values the step ever gives the dist-tag are the two fixed words.
    const assigned = [...run.matchAll(/\bdist_tag=(\S*)/g)].map((match) => match[1]);
    expect(assigned.filter((value) => !value?.startsWith("$"))).toEqual(["next", "latest"]);
    expect(run).not.toMatch(/inputs|INPUT_|github\.event/);
  });
});
