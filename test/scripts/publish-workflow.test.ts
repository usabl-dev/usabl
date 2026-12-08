import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

// The publish workflow holds the identity npm trusts to publish usabl. These tests pin the
// properties that keep that identity away from repository code and away from manual runs.

const PATH = ".github/workflows/publish.yml";

type Step = {
  name?: string;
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
  jobs: { build: Job; publish: Job; [name: string]: Job };
};

function read(): { text: string; workflow: Workflow } {
  const text = readFileSync(PATH, "utf8");
  return { text, workflow: load(text) as Workflow };
}

function stepIndex(job: Job, pattern: RegExp): number {
  return job.steps.findIndex((step) => pattern.test(step.run ?? ""));
}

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

  it("runs only on a version tag push or a manual run, and a manual run has no inputs", () => {
    const { workflow } = read();
    expect(Object.keys(workflow.on).sort()).toEqual([
      "push",
      "workflow_dispatch",
    ]);
    expect(workflow.on.push).toEqual({ tags: ["v*"] });
    const dispatch = workflow.on.workflow_dispatch as {
      inputs?: unknown;
    } | null;
    expect(dispatch?.inputs).toBeUndefined();
  });

  it("reads contents only, and gives id-token write to the publish job alone", () => {
    const { workflow } = read();
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.jobs).sort()).toEqual(["build", "publish"]);
    expect(workflow.jobs.build.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.publish.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
  });

  it("bounds every job with timeout-minutes", () => {
    const { workflow } = read();
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job["timeout-minutes"], name).toBeGreaterThan(0);
    }
  });

  it("removes the checkout credential in the build job", () => {
    const { workflow } = read();
    const checkouts = workflow.jobs.build.steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with?.["persist-credentials"]).toBe(false);
  });

  it("keeps repository code and dev dependency code out of the publish job", () => {
    const { workflow } = read();
    const publish = workflow.jobs.publish;
    const environment =
      typeof publish.environment === "string"
        ? publish.environment
        : publish.environment?.name;
    expect(environment).toBe("npm");
    expect([publish.needs].flat()).toEqual(["build"]);
    const actions = publish.steps.flatMap((step) =>
      step.uses ? [step.uses.split("@")[0]] : [],
    );
    expect(actions.sort()).toEqual([
      "actions/download-artifact",
      "actions/setup-node",
    ]);
    for (const step of publish.steps) {
      const run = step.run ?? "";
      expect(run, step.name).not.toMatch(/\bnpm\s+ci\b/);
      expect(run, step.name).not.toMatch(/\bnpm\s+run\b/);
      expect(run, step.name).not.toMatch(/\bnpx\b/);
      expect(run, step.name).not.toMatch(/vite-node/);
      for (const install of run.match(/\bnpm\s+(install|i|add)\b.*/g) ?? []) {
        expect(install, step.name).toContain("--global");
      }
    }
  });

  it("publishes only from a pushed tag, and the build job only rehearses", () => {
    const { workflow } = read();
    const condition = workflow.jobs.publish.if ?? "";
    expect(condition).toContain("github.event_name == 'push'");
    expect(condition).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(condition).not.toMatch(/inputs|workflow_dispatch|\|\|/);
    for (const step of workflow.jobs.build.steps) {
      for (const publish of step.run?.match(/\bnpm\s+publish\b.*/g) ?? []) {
        expect(publish, step.name).toContain("--dry-run");
      }
    }
  });

  it("publishes the built tarball with provenance and an exact npm version", () => {
    const { workflow } = read();
    const steps = workflow.jobs.publish.steps;
    const publishAt = steps.findIndex((step) =>
      /\bnpm\s+publish\b/.test(step.run ?? ""),
    );
    expect(publishAt).toBeGreaterThan(-1);
    // The argument is the tarball file the build job packed, never a directory.
    const publishRun = steps[publishAt]?.run ?? "";
    expect(publishRun).toMatch(/\bnpm publish "\.\/\$\{TARBALL\}"/);
    expect(steps[publishAt]?.env?.TARBALL).toBe(
      "${{ needs.build.outputs.tarball }}",
    );
    expect(publishRun).toContain("--provenance");
    expect(publishRun).toContain("--access public");
    expect(publishRun).not.toContain("--dry-run");

    const digestAt = steps.findIndex((step) =>
      /sha256sum/.test(step.run ?? ""),
    );
    expect(digestAt).toBeGreaterThan(-1);
    expect(digestAt).toBeLessThan(publishAt);
    expect(steps[digestAt]?.env?.EXPECTED_SHA256).toBe(
      "${{ needs.build.outputs.tarball_sha256 }}",
    );
    expect(steps[digestAt]?.run).toContain("usabl-${GITHUB_REF_NAME#v}.tgz");

    const readBackAt = steps.findIndex(
      (step) =>
        /\bnpm\s+view\b/.test(step.run ?? "") &&
        /dist\.integrity/.test(step.run ?? ""),
    );
    expect(readBackAt).toBeGreaterThan(publishAt);

    const npmInstall = steps
      .map((step) => step.run ?? "")
      .join("\n")
      .match(/npm install --global[^\n]*\bnpm@(\S+)/);
    const pinned = npmInstall?.[1] ?? "";
    const exact = /^(\d+)\.(\d+)\.(\d+)$/.exec(pinned);
    expect(exact, pinned).not.toBeNull();
    const [major, minor, patch] = (exact ?? []).slice(1).map(Number);
    // Trusted publishing needs npm 11.5.1 or later.
    expect(
      (major ?? 0) * 1e6 + (minor ?? 0) * 1e3 + (patch ?? 0),
    ).toBeGreaterThanOrEqual(11_005_001);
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
