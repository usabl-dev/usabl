import { execFile } from "node:child_process";
import { mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  buildDeps,
  collectEngineFiles,
  hashEngineFiles,
  normalizeSeparators,
} from "../../src/deps/build.js";
import { makeFakePage } from "../../src/deps/fakes.js";
import type { RealBrowserOptions } from "../../src/deps/real.js";
import { registerPlaywrightPage } from "../../src/providers/engines/shared.js";
import type { BrowserDriver } from "../../src/contracts/index.js";
import { testConfig } from "../helpers.js";

const packageJsonPath = fileURLToPath(
  new URL("../../package.json", import.meta.url),
);
const execFileAsync = promisify(execFile);

function readVersion(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value;
}

describe("buildDeps", () => {
  it("builds real Deps and keeps browser launch lazy", async () => {
    const launchSpy = vi.spyOn(chromium, "launch");

    try {
      const deps = await buildDeps(testConfig());
      expect(launchSpy).not.toHaveBeenCalled();
      expect(typeof deps.checkRunner.scan).toBe("function");
      expect(typeof deps.browser.open).toBe("function");
      expect(typeof deps.git.statusZ).toBe("function");
      expect(typeof deps.fs.glob).toBe("function");
      await deps.browser.close();
    } finally {
      launchSpy.mockRestore();
    }
  });

  it("reads runner and scanner versions for receipt metadata", async () => {
    const deps = await buildDeps(testConfig());
    const packageJson: unknown = JSON.parse(
      await readFile(packageJsonPath, "utf8"),
    );
    const packageVersion =
      typeof packageJson === "object" && packageJson !== null
        ? readVersion(Reflect.get(packageJson, "version"))
        : null;

    // runnerVersion binds the engine: package version plus a sha256 over the
    // on-disk engine files, so any engine change invalidates a prior receipt (ground-truth s10).
    expect(deps.runnerVersion.startsWith(`${packageVersion}+`)).toBe(true);
    expect(deps.runnerVersion).toMatch(/^.+\+[0-9a-f]{64}$/);
    expect(deps.scannerVersions.axeCore).toMatch(/\S+/);
    expect(deps.scannerVersions.playwright).toMatch(/\S+/);
    expect(deps.scannerVersions.chromium).toMatch(/\S+/);

    await deps.browser.close();
  });

  it("exposes the loaded requirement bundle for the docs surface", async () => {
    const deps = await buildDeps(testConfig());
    try {
      // No requirements directory is configured, so intake yields the empty bundle.
      // The docs surface reads this exact bundle instead of re-deriving intake itself.
      expect(deps.requirements).toEqual({ version: 1, requirements: [] });
    } finally {
      await deps.browser.close();
    }
  });

  it("uses cwd for git and filesystem adapters", async () => {
    const fixtureRepo = await mkdtemp(join(tmpdir(), "usabl-builddeps-"));
    await execFileAsync("git", ["init"], { cwd: fixtureRepo });
    await writeFile(join(fixtureRepo, "cwd-marker.txt"), "cwd-ok", "utf8");

    const deps = await buildDeps(testConfig(), { cwd: fixtureRepo });
    try {
      await expect(deps.fs.readFile("cwd-marker.txt")).resolves.toBe("cwd-ok");
      await expect(deps.git.statusZ()).resolves.toContainEqual({
        code: "??",
        path: "cwd-marker.txt",
      });
    } finally {
      await deps.browser.close();
      await rm(fixtureRepo, { recursive: true, force: true });
    }
  });

  it("carries USABL_STORAGE_STATE into the browser context it opens", async () => {
    // The defect this locks: the adapter accepts a storage state, but no operator entry
    // point supplied one, so a login-gated application was scanned signed out and the
    // engine measured blank pages. The assertion sits at the seam that decides it, the
    // Playwright context options, so it holds for every surface that funnels through
    // buildDeps. The fake browser records those options and then stops, because the
    // question is what the context was asked for, not what the page rendered.
    const sessionDir = await mkdtemp(join(tmpdir(), "usabl-session-env-"));
    const storageStatePath = join(sessionDir, "storage-state.json");
    await writeFile(
      storageStatePath,
      JSON.stringify({ cookies: [], origins: [] }),
      "utf8",
    );
    const contextOptions: Array<Record<string, unknown>> = [];
    const launchSpy = vi.spyOn(chromium, "launch").mockResolvedValue({
      newContext: async (options: Record<string, unknown>) => {
        contextOptions.push(options);
        throw new Error("context options recorded");
      },
      // A live process. The driver checks this before reusing a browser and after a failed open,
      // so the fake has to answer it like a real one.
      isConnected: () => true,
      close: async () => {},
    } as unknown as Browser);
    vi.stubEnv("USABL_STORAGE_STATE", storageStatePath);

    try {
      const deps = await buildDeps(testConfig());
      await expect(
        deps.browser.open("http://127.0.0.1:5173/clusters"),
      ).rejects.toThrow("context options recorded");
      // The context gets the contents usabl read and checked, never the path to read again.
      expect(contextOptions).toEqual([{ storageState: { cookies: [], origins: [] } }]);
    } finally {
      vi.unstubAllEnvs();
      launchSpy.mockRestore();
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it("opens every context with the session as usabl read it, so a file changed later never reaches the browser", async () => {
    // Playwright read the file again by its path for each page, after usabl checked it. A file
    // swapped in between, such as a named pipe that holds the read, reached the browser.
    const sessionDir = await mkdtemp(join(tmpdir(), "usabl-session-swap-"));
    const storageStatePath = join(sessionDir, "storage-state.json");
    const checked = {
      cookies: [{ name: "sid", value: "SECRETPOISON", domain: "app.test", path: "/", expires: -1 }],
      origins: [],
    };
    await writeFile(storageStatePath, JSON.stringify(checked), "utf8");
    const contextOptions: Array<Record<string, unknown>> = [];
    const launchSpy = vi.spyOn(chromium, "launch").mockResolvedValue({
      newContext: async (options: Record<string, unknown>) => {
        contextOptions.push(options);
        throw new Error("context options recorded");
      },
      isConnected: () => true,
      close: async () => {},
    } as unknown as Browser);
    vi.stubEnv("USABL_STORAGE_STATE", storageStatePath);

    try {
      const deps = await buildDeps(testConfig());
      await writeFile(storageStatePath, JSON.stringify({ cookies: [], origins: [], swapped: true }), "utf8");
      for (const url of ["http://127.0.0.1:5173/a", "http://127.0.0.1:5173/b"]) {
        await expect(deps.browser.open(url)).rejects.toThrow("context options recorded");
      }
      expect(contextOptions).toEqual([{ storageState: checked }, { storageState: checked }]);
      expect(JSON.stringify(contextOptions)).not.toContain(storageStatePath);
    } finally {
      vi.unstubAllEnvs();
      launchSpy.mockRestore();
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it("refuses to build Deps from an expired session, and opens no browser", async () => {
    // The dead-session refusal, held at the seam every operator surface funnels through. The
    // point is not only that it throws: it throws before anything constructs a browser driver,
    // so no Chromium starts and no page is opened against the application's sign-in wall. The
    // CLI turns this throw into exit 4 with the message and no verdict.
    const sessionDir = await mkdtemp(join(tmpdir(), "usabl-session-expired-"));
    const storageStatePath = join(sessionDir, "storage-state.json");
    const expiredSeconds = Math.floor(Date.now() / 1000) - 86_400;
    await writeFile(
      storageStatePath,
      JSON.stringify({
        cookies: [
          {
            name: "session",
            value: "stale-value",
            domain: "app.test",
            path: "/",
            expires: expiredSeconds,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ],
        origins: [],
      }),
      "utf8",
    );
    const launchSpy = vi.spyOn(chromium, "launch");
    const browserFor = vi.fn(() => {
      throw new Error("a browser driver must never be built for a dead session");
    });
    vi.stubEnv("USABL_STORAGE_STATE", storageStatePath);

    try {
      await expect(buildDeps(testConfig(), { browserFor })).rejects.toThrow(
        /session has expired/,
      );
      expect(browserFor).not.toHaveBeenCalled();
      expect(launchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      launchSpy.mockRestore();
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it("hands each run its sandbox policy, and a trusted ref that requires the sandbox wins", async () => {
    // The policy is read from usabl.config.json, which is policy. A pull request must not be able
    // to turn a required sandbox off for its own scan, so with a trusted ref the stricter of the
    // two documents decides.
    const repo = await mkdtemp(join(tmpdir(), "usabl-sandbox-policy-"));
    const seen: Array<string | undefined> = [];
    const browserFor = (options: { browserSandbox?: string }): BrowserDriver => {
      seen.push(options.browserSandbox);
      return { open: async () => makeFakePage(), close: async () => {} };
    };
    try {
      await execFileAsync("git", ["init", "-q"], { cwd: repo });
      await writeFile(
        join(repo, "usabl.config.json"),
        JSON.stringify({ ...testConfig(), browserSandbox: "require" }),
        "utf8",
      );
      await execFileAsync("git", ["add", "usabl.config.json"], { cwd: repo });
      await execFileAsync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "base"],
        { cwd: repo },
      );

      // No policy, or auto, leaves the run on the default: sandbox on, fallback allowed.
      const auto = { ...testConfig(), browserSandbox: "auto" as const };
      const required = { ...testConfig(), browserSandbox: "require" as const };
      await buildDeps(testConfig(), { cwd: repo, browserFor });
      await buildDeps(auto, { cwd: repo, browserFor });
      await buildDeps(required, { cwd: repo, browserFor });
      await buildDeps(auto, { cwd: repo, browserFor, trustedRef: "HEAD" });
      expect(seen).toEqual([undefined, undefined, "require", "require"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
    // Four builds and a real git repository; a loaded machine needs more than the default.
  }, 30_000);

  it("gives the judge's isolated browser its filter and always requires the sandbox", async () => {
    // The judge runs a pull request's page script. A config that allows the unsandboxed fallback
    // must not weaken that, so isolation turns the sandbox policy to require on its own.
    const seen: Array<{ browserSandbox: string | undefined; isolation: unknown }> = [];
    const browserFor = (options: { browserSandbox?: string; isolation?: unknown }): BrowserDriver => {
      seen.push({ browserSandbox: options.browserSandbox, isolation: options.isolation });
      return { open: async () => makeFakePage(), close: async () => {} };
    };
    const isolation = { allowedOrigins: new Set(["http://127.0.0.1:5173"]), onBlocked: () => undefined };
    await buildDeps({ ...testConfig(), browserSandbox: "auto" }, { browserFor, isolation });
    await buildDeps(testConfig(), { browserFor });
    expect(seen).toEqual([
      { browserSandbox: "require", isolation },
      { browserSandbox: undefined, isolation: undefined },
    ]);
  });

  it("gives the judge the trusted config's readiness budget, not the head's", async () => {
    // The judge runs a pull request's page script. A head that shortens its own readiness budget
    // could turn every screen into a coverage gap on purpose, so with isolation and a trusted ref
    // the budget is the trusted config's.
    const repo = await mkdtemp(join(tmpdir(), "usabl-judge-budget-"));
    const seen: Array<number | undefined> = [];
    const browserFor = (options: { readyTimeoutMs?: number }): BrowserDriver => {
      seen.push(options.readyTimeoutMs);
      return { open: async () => makeFakePage(), close: async () => {} };
    };
    const isolation = { allowedOrigins: new Set(["http://127.0.0.1:5173"]), onBlocked: () => undefined };
    try {
      await execFileAsync("git", ["init", "-q"], { cwd: repo });
      await writeFile(join(repo, "usabl.config.json"), JSON.stringify({ ...testConfig(), readyTimeoutMs: 30_000 }), "utf8");
      await execFileAsync("git", ["add", "usabl.config.json"], { cwd: repo });
      await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "base"], {
        cwd: repo,
      });
      const head = { ...testConfig(), readyTimeoutMs: 1 };
      await buildDeps(head, { cwd: repo, browserFor, isolation, trustedRef: "HEAD" });
      // Without the judge, a local run keeps the config it was started with.
      await buildDeps(head, { cwd: repo, browserFor });
      expect(seen).toEqual([30_000, 1]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it("tells the check runner that a session was configured, and that it was not", async () => {
    // Two of the three not-reached rules are claims about a session that was asserted and did not
    // work, so they are off unless someone asserted one. This is the only place in the product
    // that knows, and every gating surface builds its Deps here, so the wiring is held at this
    // seam rather than at each surface. The probe is the behaviour itself: a page that answers
    // 401 to its own data request is a coverage gap with a session, and an ordinary scan without.
    const sessionDir = await mkdtemp(join(tmpdir(), "usabl-session-flag-"));
    const storageStatePath = join(sessionDir, "storage-state.json");
    await writeFile(
      storageStatePath,
      JSON.stringify({
        cookies: [
          {
            name: "session",
            value: "live-value",
            domain: "app.test",
            path: "/",
            expires: Math.floor(Date.now() / 1000) + 86_400,
          },
        ],
        origins: [],
      }),
      "utf8",
    );
    const refusedPage = {
      ...makeFakePage({
        currentUrl: async () => "http://app.test/users",
        unauthorizedApiRequests: async () => ["http://app.test/api/me"],
        activePath: async () => "html > body > main > button#save",
      }),
    };
    const browserFor = (): BrowserDriver => ({
      open: async () => refusedPage,
      close: async () => {},
    });

    try {
      vi.stubEnv("USABL_STORAGE_STATE", storageStatePath);
      // The refused request has to be on the appBaseUrl hostname, or a subdomain of it, because a
      // refusal from an unrelated host deliberately does not fire the rule. Scheme and port are
      // not compared, so only the host has to line up here.
      const config = testConfig({ appBaseUrl: "http://app.test" });
      const withSession = await buildDeps(config, { browserFor });
      const gated = await withSession.checkRunner.scan({
        id: "clusters",
        url: "http://app.test/users",
      });
      expect(gated.gaps).toHaveLength(1);
      expect(gated.gaps[0]?.reason).toContain("401");
      expect(gated.drafts).toEqual([]);

      vi.unstubAllEnvs();
      const withoutSession = await buildDeps(config, { browserFor });
      const ungated = await withoutSession.checkRunner.scan({
        id: "clusters",
        url: "http://app.test/users",
      });
      // No session was asserted, so a 401 is an ordinary thing for a signed-out visitor to meet
      // and raises nothing. The scan went on to the walk and the real providers, which have their
      // own opinion of a fake page; only the absence of the refused-request gap is asserted here.
      expect(ungated.gaps.some((gap) => gap.reason.includes("401"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it("never opens the saved session in a run with a trusted ref or in CI", async () => {
    // A pull request run starts the app from the code under review before the trusted judge
    // scans, so that code can write the saved session file and ignore it in its own .gitignore.
    // The seam every surface funnels through has to pass the trusted ref on and read CI itself.
    const repo = await mkdtemp(join(tmpdir(), "usabl-builddeps-saved-"));
    try {
      await execFileAsync("git", ["init", "--quiet"], { cwd: repo });
      await execFileAsync("git", ["config", "user.name", "usabl test"], { cwd: repo });
      await execFileAsync("git", ["config", "user.email", "test@usabl.invalid"], { cwd: repo });
      await writeFile(join(repo, ".gitignore"), ".usabl/\n", "utf8");
      await execFileAsync("git", ["add", "."], { cwd: repo });
      await execFileAsync("git", ["commit", "--quiet", "-m", "seed"], { cwd: repo });
      await mkdir(join(repo, ".usabl", "session"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(repo, ".usabl", "session", "storage-state.json"),
        JSON.stringify({
          cookies: [{ name: "sid", value: "SECRETPOISON", domain: "127.0.0.1", path: "/", expires: -1 }],
          origins: [],
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      const opened: Array<string | undefined> = [];
      const warnings: string[] = [];
      const browserFor = (options: RealBrowserOptions): BrowserDriver => {
        opened.push(options.storageState?.path);
        return { open: async () => makeFakePage({}), close: async () => {} };
      };
      const build = (extra: { env: Record<string, string>; trustedRef?: string }) =>
        buildDeps(testConfig(), { cwd: repo, browserFor, warn: (line) => warnings.push(line), ...extra });

      await build({ env: {} });
      await build({ env: {}, trustedRef: "HEAD" });
      await build({ env: { CI: "true" } });
      expect(opened).toEqual([join(repo, ".usabl", "session", "storage-state.json"), undefined, undefined]);
      expect(warnings).toHaveLength(2);
      expect(warnings.join("\n")).not.toContain("SECRETPOISON");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("accepts storageStatePath, reads it once, and keeps browser launch lazy", async () => {
    // The browser takes the contents, so buildDeps reads the file it is given. It needs a real
    // file now: a path that does not exist stops the run, with no path in the message.
    const launchSpy = vi.spyOn(chromium, "launch");
    const sessionDir = await mkdtemp(join(tmpdir(), "usabl-session-explicit-"));
    const storageStatePath = join(sessionDir, "fleet-insights-session.json");
    await writeFile(storageStatePath, JSON.stringify({ cookies: [], origins: [] }), "utf8");

    try {
      const deps = await buildDeps(testConfig(), { storageStatePath });
      expect(launchSpy).not.toHaveBeenCalled();
      expect(typeof deps.checkRunner.scan).toBe("function");
      await deps.browser.close();
      const missing = join(sessionDir, "absent.json");
      const refused = await buildDeps(testConfig(), { storageStatePath: missing }).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toContain("cannot read the session file");
      expect((refused as Error).message).not.toContain(missing);
      expect(launchSpy).not.toHaveBeenCalled();
    } finally {
      launchSpy.mockRestore();
      await rm(sessionDir, { recursive: true, force: true });
    }
  });
});

describe("hashEngineFiles", () => {
  it("is deterministic and independent of input order", () => {
    const forward = [
      { path: "a.ts", content: "alpha" },
      { path: "b.ts", content: "beta" },
    ];
    const reversed = [
      { path: "b.ts", content: "beta" },
      { path: "a.ts", content: "alpha" },
    ];

    expect(hashEngineFiles(forward)).toBe(hashEngineFiles(reversed));
  });

  it("changes when any engine file content changes", () => {
    const base = [
      { path: "a.ts", content: "alpha" },
      { path: "b.ts", content: "beta" },
    ];
    const tampered = [
      { path: "a.ts", content: "alpha" },
      { path: "b.ts", content: "beta-tampered" },
    ];

    expect(hashEngineFiles(tampered)).not.toBe(hashEngineFiles(base));
  });

  it("changes when an engine file is renamed", () => {
    const base = [{ path: "src/run.ts", content: "engine" }];
    const renamed = [{ path: "src/run-moved.ts", content: "engine" }];

    expect(hashEngineFiles(renamed)).not.toBe(hashEngineFiles(base));
  });

  it("changes when an engine file is added or removed", () => {
    const base = [{ path: "a.ts", content: "alpha" }];
    const grown = [
      { path: "a.ts", content: "alpha" },
      { path: "b.ts", content: "beta" },
    ];

    expect(hashEngineFiles(grown)).not.toBe(hashEngineFiles(base));
  });

  it("returns a lowercase hex sha256 digest", () => {
    expect(hashEngineFiles([{ path: "a.ts", content: "alpha" }])).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });
});

describe("normalizeSeparators", () => {
  // The engine hash keys on the relative path. `path.relative` emits `\` on win32,
  // so a receipt minted on Linux would falsely fail re-verification on Windows unless
  // the separator is normalized before hashing. We cannot exercise win32 `relative()`
  // from a POSIX test host, so the normalization is driven through this pure helper.
  it("converts backslash separators to forward slashes", () => {
    expect(normalizeSeparators("deps\\build.ts")).toBe("deps/build.ts");
    expect(normalizeSeparators("a\\b\\c.ts")).toBe("a/b/c.ts");
  });

  it("leaves forward-slash paths unchanged", () => {
    expect(normalizeSeparators("src/deps/build.ts")).toBe("src/deps/build.ts");
    expect(normalizeSeparators("build.ts")).toBe("build.ts");
  });
});

describe("collectEngineFiles", () => {
  it("hashes real on-disk files and changes when one mutates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usabl-engine-collect-"));
    try {
      await mkdir(join(dir, "sub"), { recursive: true });
      await writeFile(join(dir, "a.ts"), "alpha", "utf8");
      await writeFile(join(dir, "sub", "b.ts"), "beta", "utf8");

      const before = hashEngineFiles(await collectEngineFiles(dir, ".ts"));
      await writeFile(join(dir, "sub", "b.ts"), "beta-tampered", "utf8");
      const after = hashEngineFiles(await collectEngineFiles(dir, ".ts"));

      expect(after).not.toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("only collects files with the engine extension", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usabl-engine-ext-"));
    try {
      await writeFile(join(dir, "engine.ts"), "engine", "utf8");
      await writeFile(join(dir, "notes.md"), "ignored", "utf8");
      await writeFile(
        join(dir, "types.d.ts"),
        "declare const x: number;",
        "utf8",
      );

      const files = await collectEngineFiles(dir, ".ts");
      const paths = files.map((file) => file.path).sort();

      // `.d.ts` also ends with `.ts` today; the assertion pins current behavior so a
      // future extension filter change (e.g. excluding declarations) is a deliberate edit.
      expect(paths).toEqual(["engine.ts", "types.d.ts"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports nested paths with forward slashes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usabl-engine-nested-"));
    try {
      await mkdir(join(dir, "nested"), { recursive: true });
      await writeFile(join(dir, "nested", "x.ts"), "x", "utf8");

      const files = await collectEngineFiles(dir, ".ts");

      expect(files.map((file) => file.path)).toEqual(["nested/x.ts"]);
      expect(files.every((file) => !file.path.includes("\\"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("buildDeps engines", () => {
  const ENGINES_ON = {
    deque: { enabled: true },
    evinced: { enabled: true, mode: "online" as const },
  };
  const ENGINES_OFF = {
    deque: { enabled: false, trackUsage: true },
    evinced: { enabled: false, mode: "online" as const },
  };
  const browserFor = (): BrowserDriver => ({
    open: async (url: string) => makeFakePage({ currentUrl: async () => url }),
    close: async () => {},
  });
  const SCREEN = { id: "clusters", url: "http://127.0.0.1:5173/clusters" };

  // Which providers ran, read from the gaps a static-only scan raises: every live provider is
  // denied, and each denial names its provider.
  async function deniedProviders(engines?: typeof ENGINES_ON | typeof ENGINES_OFF): Promise<string[]> {
    const deps = await buildDeps(testConfig(engines === undefined ? {} : { engines }), {
      browserFor,
      allowedCapabilities: [],
      env: {},
    });
    const scan = await deps.checkRunner.scan(SCREEN);
    return scan.gaps.filter((gap) => gap.state === "capability-denied").map((gap) => gap.ref);
  }

  it("registers no engine provider when engines are absent or turned off", async () => {
    const today = await deniedProviders();
    expect(today).not.toContain("provider:deque");
    expect(today).not.toContain("provider:evinced");
    expect(await deniedProviders(ENGINES_OFF)).toEqual(today);
  });

  it("registers turned-on engines, and a static-only run grants them nothing", async () => {
    const deps = await buildDeps(testConfig({ engines: ENGINES_ON }), {
      browserFor,
      allowedCapabilities: [],
      env: {},
    });
    const scan = await deps.checkRunner.scan(SCREEN);
    const denied = scan.gaps.filter((gap) => gap.state === "capability-denied");
    expect(denied.map((gap) => gap.reason)).toEqual(
      expect.arrayContaining([
        "provider deque denied capability: live",
        "provider evinced denied capability: live, secrets, network",
      ]),
    );
  });

  it("grants a live run what the turned-on engines declare", async () => {
    const deps = await buildDeps(testConfig({ engines: ENGINES_ON }), { browserFor, env: {} });
    const scan = await deps.checkRunner.scan(SCREEN);
    // Nothing is denied. Each engine then fails on the fake page, which has no Playwright page
    // behind it. Its findings are preview, so the failure is a disclosed note, not a gap.
    expect(scan.gaps.filter((gap) => gap.state === "capability-denied")).toEqual([]);
    expect(scan.gaps.filter((gap) => gap.ref === "provider:deque" || gap.ref === "provider:evinced")).toEqual([]);
    expect((scan.notes ?? []).map((note) => note.ref)).toEqual(["provider:deque", "provider:evinced"]);
  });

  it("reads engine switches from the environment it was given, never from process.env", async () => {
    const live = (): BrowserDriver => ({
      open: async (url: string) => {
        const page = makeFakePage({ currentUrl: async () => url });
        registerPlaywrightPage(page, {});
        return page;
      },
      close: async () => {},
    });
    const previous = process.env.EV_SWITCH_ON;
    process.env.EV_SWITCH_ON = "false";
    try {
      const deps = await buildDeps(testConfig({ engines: { evinced: { enabled: true } } }), {
        browserFor: live,
        env: {},
      });
      const scan = await deps.checkRunner.scan(SCREEN);
      const reason = (scan.notes ?? []).find((note) => note.ref === "provider:evinced")?.reason ?? "";
      // The given environment has no switch, so the run gets as far as the absent package.
      expect(reason).toContain("is not installed");
      expect(reason).not.toContain("EV_SWITCH_ON");
    } finally {
      if (previous === undefined) {
        delete process.env.EV_SWITCH_ON;
      } else {
        process.env.EV_SWITCH_ON = previous;
      }
    }
  });

  it("registers no engine when only the branch config turns one on under a trusted ref", async () => {
    // Engines are trusted-only. The committed config has no engines block, so a branch that adds one
    // gets no vendor code, no extra capability, and no engine version in its receipt.
    const repo = await mkdtemp(join(tmpdir(), "usabl-engines-trusted-"));
    try {
      await execFileAsync("git", ["init", "-q"], { cwd: repo });
      await writeFile(join(repo, "usabl.config.json"), JSON.stringify(testConfig()), "utf8");
      await execFileAsync("git", ["add", "usabl.config.json"], { cwd: repo });
      await execFileAsync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "base"],
        { cwd: repo },
      );
      const branch = testConfig({ engines: ENGINES_ON });
      const deps = await buildDeps(branch, {
        cwd: repo,
        browserFor,
        allowedCapabilities: [],
        env: {},
        trustedRef: "HEAD",
      });
      const scan = await deps.checkRunner.scan(SCREEN);
      const refs = [...scan.gaps.map((gap) => gap.ref), ...(scan.notes ?? []).map((note) => note.ref)];
      expect(refs).not.toContain("provider:deque");
      expect(refs).not.toContain("provider:evinced");
      expect(refs).toContain("provider:axe-core");
      expect("engines" in deps.scannerVersions).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it("records engine versions only when an engine is on", async () => {
    const without = await buildDeps(testConfig(), { browserFor });
    expect("engines" in without.scannerVersions).toBe(false);
    const off = await buildDeps(testConfig({ engines: ENGINES_OFF }), { browserFor });
    expect("engines" in off.scannerVersions).toBe(false);
    const on = await buildDeps(testConfig({ engines: ENGINES_ON }), { browserFor });
    // Neither vendor package is installed in this repository.
    expect(on.scannerVersions.engines).toEqual({ deque: "not-installed", evinced: "not-installed" });
  });
});
