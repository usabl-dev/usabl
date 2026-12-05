import { describe, expect, it } from 'vitest';
import {
  makeRealBrowserDriver,
  makeSharedBrowser,
  redactStorageStatePath,
  type LaunchedBrowser,
} from '../../src/deps/real.js';

/**
 * A browser process stand-in. It is connected until a test says otherwise, records the options of
 * every context it opens and how many contexts were closed, and can be told to fail the next
 * context, page, or navigation. The page and CDP session behind it do nothing, which is enough:
 * the shared browser only wires them up on open.
 */
function fakeLaunched(): {
  browser: LaunchedBrowser;
  contextOptions: unknown[];
  contextCloseCalls: () => number;
  setConnected(value: boolean): void;
  failNextContext(error: Error, options?: { dies: boolean }): void;
  failNextPage(error: Error): void;
  failNextGoto(error: Error): void;
  closeCalls: () => number;
} {
  let connected = true;
  let nextContextError: { error: Error; dies: boolean } | null = null;
  let nextPageError: Error | null = null;
  let nextGotoError: Error | null = null;
  let closed = 0;
  let contextsClosed = 0;
  const contextOptions: unknown[] = [];
  const page = {
    addInitScript: async () => {},
    on: () => page,
    goto: async () => {
      if (nextGotoError !== null) {
        const error = nextGotoError;
        nextGotoError = null;
        throw error;
      }
      return null;
    },
  };
  const context = {
    newPage: async () => {
      if (nextPageError !== null) {
        const error = nextPageError;
        nextPageError = null;
        throw error;
      }
      return page;
    },
    newCDPSession: async () => ({ send: async () => ({}), on: () => undefined }),
    // The open listens for service-worker requests on the context.
    on: () => undefined,
    close: async () => {
      contextsClosed += 1;
    },
  };
  const browser = {
    newContext: async (options?: unknown) => {
      contextOptions.push(options ?? {});
      if (nextContextError !== null) {
        const { error, dies } = nextContextError;
        nextContextError = null;
        if (dies) {
          // The process died in the middle of this call: it reports disconnected from here on.
          connected = false;
        }
        throw error;
      }
      return context;
    },
    isConnected: () => connected,
    close: async () => {
      closed += 1;
      connected = false;
    },
  } as unknown as LaunchedBrowser;
  return {
    browser,
    contextOptions,
    contextCloseCalls: () => contextsClosed,
    setConnected: (value) => {
      connected = value;
    },
    failNextContext: (error, options = { dies: false }) => {
      nextContextError = { error, dies: options.dies };
    },
    failNextPage: (error) => {
      nextPageError = error;
    },
    failNextGoto: (error) => {
      nextGotoError = error;
    },
    closeCalls: () => closed,
  };
}

/** A launch port that records every launch and can hold the launch open until released. */
function launcher(options: { deferred?: boolean } = {}): {
  launch: () => Promise<LaunchedBrowser>;
  processes: ReturnType<typeof fakeLaunched>[];
  release: () => void;
  launches: () => number;
} {
  const processes: ReturnType<typeof fakeLaunched>[] = [];
  let pending: Array<(browser: LaunchedBrowser) => void> = [];
  let launches = 0;
  return {
    launch: async () => {
      launches += 1;
      const next = fakeLaunched();
      processes.push(next);
      if (!options.deferred) {
        return next.browser;
      }
      return new Promise<LaunchedBrowser>((resolve) => {
        pending.push(resolve);
      });
    },
    processes,
    release: () => {
      const waiting = pending;
      pending = [];
      waiting.forEach((resolve, index) => resolve(processes[index]?.browser as LaunchedBrowser));
    },
    launches: () => launches,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// A session as usabl read it. The browser gets only the contents; the path is for redaction.
const SESSION_CONTENTS = { cookies: [], origins: [] };
const SESSION = { path: '/tmp/session.json', contents: SESSION_CONTENTS };

describe('makeSharedBrowser', () => {
  it('launches once and opens every context with the options of its own run', async () => {
    const launched = fakeLaunched();
    let launches = 0;
    const shared = makeSharedBrowser({
      launch: async () => {
        launches += 1;
        return launched.browser;
      },
    });

    const signedOut = shared.driver({});
    const signedIn = shared.driver({ storageState: SESSION, readyTimeoutMs: 1000 });
    await signedOut.open('http://127.0.0.1:1/a');
    await signedIn.open('http://127.0.0.1:1/b');
    await signedOut.open('http://127.0.0.1:1/c');

    expect(launches).toBe(1);
    // The session is per run, applied on each open, not fixed at launch.
    expect(launched.contextOptions).toEqual([{}, { storageState: SESSION_CONTENTS }, {}]);

    // A run's driver cannot close the process. Only the shared browser can, and it does so once.
    await signedIn.close();
    expect(launched.closeCalls()).toBe(0);
    await shared.close();
    expect(launched.closeCalls()).toBe(1);
    await shared.close();
    expect(launched.closeCalls()).toBe(1);
  });

  it('shares one launch between two concurrent first opens', async () => {
    // Two opens land before any process exists. Without a shared launch promise each launches a
    // process, only one is kept, and the other runs on with nothing to close it.
    const ports = launcher({ deferred: true });
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({});

    const first = driver.open('http://127.0.0.1:1/a');
    const second = driver.open('http://127.0.0.1:1/b');
    await tick();
    expect(ports.launches()).toBe(1);
    ports.release();
    await Promise.all([first, second]);

    expect(ports.launches()).toBe(1);
    expect(ports.processes[0]?.contextOptions).toEqual([{}, {}]);
    await shared.close();
    expect(ports.processes[0]?.closeCalls()).toBe(1);
  });

  it('closes the process a launch produces when close() races that launch', async () => {
    // close() arrives while the first launch is still in flight. It must wait for the process and
    // close it, not look, see nothing, and leave the process running once the launch lands.
    const ports = launcher({ deferred: true });
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({});

    const opening = driver.open('http://127.0.0.1:1/a');
    await tick();
    const closing = shared.close();
    ports.release();
    await closing;

    expect(ports.processes[0]?.closeCalls()).toBe(1);
    // The open that was waiting on the launch does not get a page from a closed browser.
    await expect(opening).rejects.toThrow('shared browser is closed');
  });

  it('rejects an open after close instead of launching a new process', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({});
    await driver.open('http://127.0.0.1:1/a');
    await shared.close();

    await expect(driver.open('http://127.0.0.1:1/b')).rejects.toThrow('shared browser is closed');
    await expect(shared.driver({}).open('http://127.0.0.1:1/c')).rejects.toThrow('shared browser is closed');
    expect(ports.launches()).toBe(1);
  });

  it('closes the context when setup after newContext fails', async () => {
    // Once a context exists, a failure making the page must close that context, or a page opened
    // from the run's storage state stays alive with nothing holding it.
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({ storageState: SESSION });
    await driver.open('http://127.0.0.1:1/a');
    const process = ports.processes[0];

    process?.failNextPage(new Error('page could not be created'));
    await expect(driver.open('http://127.0.0.1:1/b')).rejects.toThrow('page could not be created');
    expect(process?.contextCloseCalls()).toBe(1);
    // The process itself is fine and stays.
    expect(ports.launches()).toBe(1);
    await driver.open('http://127.0.0.1:1/c');
    expect(ports.launches()).toBe(1);
  });

  it('closes the context when navigation fails', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({ storageState: SESSION });
    await driver.open('http://127.0.0.1:1/a');
    const process = ports.processes[0];

    process?.failNextGoto(new Error('net::ERR_CONNECTION_REFUSED'));
    await expect(driver.open('http://127.0.0.1:1/b')).rejects.toThrow('ERR_CONNECTION_REFUSED');
    expect(process?.contextCloseCalls()).toBe(1);
    expect(ports.launches()).toBe(1);
  });

  it('relaunches when the process died between runs', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({});

    await driver.open('http://127.0.0.1:1/first');
    expect(ports.launches()).toBe(1);

    // The process is gone: crashed, killed, or closed from outside. The reference must not be
    // reused, or every later open in the dev session fails against a dead browser.
    ports.processes[0]?.setConnected(false);
    await driver.open('http://127.0.0.1:1/second');
    expect(ports.launches()).toBe(2);
    expect(ports.processes[1]?.contextOptions).toEqual([{}]);
    // The dead one was released on this side.
    expect(ports.processes[0]?.closeCalls()).toBe(1);

    // A connected process is kept.
    await driver.open('http://127.0.0.1:1/third');
    expect(ports.launches()).toBe(2);
  });

  it('forgets a process that died during an open, so the next open relaunches', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({});
    await driver.open('http://127.0.0.1:1/first');

    // The process dies in the middle of an open: it was connected when the open began, the context
    // call fails, and the browser reports disconnected afterwards.
    ports.processes[0]?.failNextContext(new Error('Target page, context or browser has been closed'), {
      dies: true,
    });
    await expect(driver.open('http://127.0.0.1:1/second')).rejects.toThrow('has been closed');
    expect(ports.launches()).toBe(1);

    await driver.open('http://127.0.0.1:1/third');
    expect(ports.launches()).toBe(2);
  });

  it('replaces a process that stays connected but keeps refusing contexts', async () => {
    // A wedged process can keep its connection up while every newContext fails. Kept forever, it
    // would fail every later scan in the dev session. After a few failures in a row it is replaced.
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch, maxContextFailures: 2 });
    const driver = shared.driver({});
    await driver.open('http://127.0.0.1:1/first');
    const process = ports.processes[0];

    process?.failNextContext(new Error('context refused'));
    await expect(driver.open('http://127.0.0.1:1/a')).rejects.toThrow('context refused');
    expect(ports.launches()).toBe(1);
    process?.failNextContext(new Error('context refused'));
    await expect(driver.open('http://127.0.0.1:1/b')).rejects.toThrow('context refused');
    // Second failure in a row: the process is dropped even though it says it is connected.
    expect(process?.closeCalls()).toBe(1);

    await driver.open('http://127.0.0.1:1/c');
    expect(ports.launches()).toBe(2);
  });

  it('keeps a live process when one open fails for a page reason', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({});
    await driver.open('http://127.0.0.1:1/first');

    // One context could not be made and the process is fine. A single failure does not cost a
    // relaunch, and a success in between resets the count.
    ports.processes[0]?.failNextContext(new Error('net::ERR_CONNECTION_REFUSED'));
    await expect(driver.open('http://127.0.0.1:1/second')).rejects.toThrow('ERR_CONNECTION_REFUSED');
    await driver.open('http://127.0.0.1:1/third');
    ports.processes[0]?.failNextContext(new Error('net::ERR_CONNECTION_REFUSED'));
    await expect(driver.open('http://127.0.0.1:1/fourth')).rejects.toThrow('ERR_CONNECTION_REFUSED');
    await driver.open('http://127.0.0.1:1/fifth');
    expect(ports.launches()).toBe(1);
  });
});

/**
 * A process whose newContext calls wait until the test settles them, one by one in call order, so
 * a test can make an old process answer after the shared browser has already replaced it.
 */
function heldProcess(): {
  browser: LaunchedBrowser;
  succeed(index: number): void;
  fail(index: number, error: Error): void;
  calls: () => number;
} {
  const inner = fakeLaunched();
  const pending: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const browser = {
    newContext: () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
    isConnected: () => inner.browser.isConnected(),
    close: () => inner.browser.close(),
  } as unknown as LaunchedBrowser;
  return {
    browser,
    succeed: (index) => {
      void inner.browser.newContext().then((context) => pending[index]?.resolve(context));
    },
    fail: (index, error) => pending[index]?.reject(error),
    calls: () => pending.length,
  };
}

describe('makeSharedBrowser counts context failures per process', () => {
  // A launch port that hands out the held process first and ordinary processes after it.
  function ports(): {
    launch: () => Promise<LaunchedBrowser>;
    held: ReturnType<typeof heldProcess>;
    later: ReturnType<typeof fakeLaunched>[];
    launches: () => number;
  } {
    const held = heldProcess();
    const later: ReturnType<typeof fakeLaunched>[] = [];
    let launches = 0;
    return {
      launch: async () => {
        launches += 1;
        if (launches === 1) {
          return held.browser;
        }
        const next = fakeLaunched();
        later.push(next);
        return next.browser;
      },
      held,
      later,
      launches: () => launches,
    };
  }

  // The held process gets three opens in flight, two of them fail, and it is replaced. The first
  // open is still waiting on it, so the test can settle it after the new process is in use.
  async function replaceHeldProcess() {
    const launch = ports();
    const shared = makeSharedBrowser({ launch: launch.launch, maxContextFailures: 2 });
    const driver = shared.driver({});
    const early = driver.open('http://127.0.0.1:1/early').then(
      () => 'opened',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const first = driver.open('http://127.0.0.1:1/a');
    const second = driver.open('http://127.0.0.1:1/b');
    while (launch.held.calls() < 3) {
      await tick();
    }
    launch.held.fail(1, new Error('context refused'));
    await expect(first).rejects.toThrow('context refused');
    launch.held.fail(2, new Error('context refused'));
    await expect(second).rejects.toThrow('context refused');
    // Two failures in a row on the held process: it is gone, and the next open launches another.
    await driver.open('http://127.0.0.1:1/c');
    expect(launch.launches()).toBe(2);
    return { launch, driver, early };
  }

  it('does not charge a late failure from a replaced process to the new one', async () => {
    const { launch, driver, early } = await replaceHeldProcess();

    launch.held.fail(0, new Error('late refusal from the old process'));
    expect(await early).toBe('late refusal from the old process');

    // One failure on the new process is one, not two, so it is kept.
    launch.later[0]?.failNextContext(new Error('context refused'));
    await expect(driver.open('http://127.0.0.1:1/d')).rejects.toThrow('context refused');
    await driver.open('http://127.0.0.1:1/e');
    expect(launch.launches()).toBe(2);
    expect(launch.later[0]?.closeCalls()).toBe(0);
  });

  it('does not let a late success from a replaced process reset the new one', async () => {
    const { launch, driver, early } = await replaceHeldProcess();

    launch.later[0]?.failNextContext(new Error('context refused'));
    await expect(driver.open('http://127.0.0.1:1/d')).rejects.toThrow('context refused');
    launch.held.succeed(0);
    expect(await early).toBe('opened');

    // The new process has now failed twice in a row, so it is replaced.
    launch.later[0]?.failNextContext(new Error('context refused'));
    await expect(driver.open('http://127.0.0.1:1/e')).rejects.toThrow('context refused');
    expect(launch.later[0]?.closeCalls()).toBe(1);
    await driver.open('http://127.0.0.1:1/f');
    expect(launch.launches()).toBe(3);
  });
});

describe('makeSharedBrowser close', () => {
  it('shares one close between two concurrent close requests', async () => {
    // Two plugin instances, or a close event and the bundle backstop, can both ask to close. The
    // second request must not report closed while the process is still closing.
    let finishClose: () => void = () => {};
    let closeCalls = 0;
    let closeFinished = false;
    const inner = fakeLaunched();
    const browser = {
      newContext: (options?: unknown) => inner.browser.newContext(options as never),
      isConnected: () => !closeFinished,
      close: () => {
        closeCalls += 1;
        return new Promise<void>((resolve) => {
          finishClose = () => {
            closeFinished = true;
            resolve();
          };
        });
      },
    } as unknown as LaunchedBrowser;
    const shared = makeSharedBrowser({ launch: async () => browser });
    await shared.driver({}).open('http://127.0.0.1:1/first');

    let secondDone = false;
    const first = shared.close();
    const second = shared.close().then(() => {
      secondDone = true;
    });
    await tick();
    await tick();
    expect(secondDone).toBe(false);

    finishClose();
    await Promise.all([first, second]);
    expect(closeFinished).toBe(true);
    expect(closeCalls).toBe(1);
  });
});

describe('makeRealBrowserDriver', () => {
  it('is the one-shot shape: same open path, and its close ends the process', async () => {
    const launched = fakeLaunched();
    const driver = makeRealBrowserDriver(
      { storageState: SESSION },
      { launch: async () => launched.browser },
    );
    await driver.open('http://127.0.0.1:1/a');
    expect(launched.contextOptions).toEqual([{ storageState: SESSION_CONTENTS }]);
    await driver.close();
    expect(launched.closeCalls()).toBe(1);
  });
});

describe('a browser error never publishes the storage state path', () => {
  // The leak this closes. usabl never puts the path in a message of its own, but the browser is
  // not usabl. Delete the session file, or take read permission off it, between the pre-check and
  // the moment a context is created, and Playwright raises its own ENOENT or EACCES naming the
  // file in full. The check runner turns a failed open into a coverage gap carrying that message,
  // and that gap is rendered by the CLI, the overlay, and the pull request comment, so a private
  // path would be published to a repository.
  const SECRET_PATH = '/home/operator/.usabl/very-secret-session.json';

  it('replaces a context error that quotes the path with a fixed sentence', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({ storageState: { path: SECRET_PATH, contents: SESSION_CONTENTS } });
    await driver.open('http://127.0.0.1:1/a');

    ports.processes[0]?.failNextContext(
      new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`),
    );
    const error = await driver.open('http://127.0.0.1:1/b').catch((err: unknown) => err);

    const message = error instanceof Error ? error.message : String(error);
    expect(message).not.toContain(SECRET_PATH);
    expect(message).not.toContain('very-secret-session');
    expect(message).toContain('USABL_STORAGE_STATE');
    expect(message).toContain('unreadable at scan time');
  });

  it('replaces a later open error that quotes the path', async () => {
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({ storageState: { path: SECRET_PATH, contents: SESSION_CONTENTS } });
    await driver.open('http://127.0.0.1:1/a');

    ports.processes[0]?.failNextGoto(new Error(`EACCES reading ${SECRET_PATH}`));
    const error = await driver.open('http://127.0.0.1:1/b').catch((err: unknown) => err);

    expect(error instanceof Error ? error.message : String(error)).not.toContain(SECRET_PATH);
  });

  it('leaves an unrelated browser failure with its own diagnosis', async () => {
    // Rewriting every error would cost the operator the one thing that tells them what went
    // wrong. Only a message that actually quotes this run's path is replaced.
    const ports = launcher();
    const shared = makeSharedBrowser({ launch: ports.launch });
    const driver = shared.driver({ storageState: { path: SECRET_PATH, contents: SESSION_CONTENTS } });
    await driver.open('http://127.0.0.1:1/a');

    ports.processes[0]?.failNextContext(new Error('net::ERR_CONNECTION_REFUSED'));
    await expect(driver.open('http://127.0.0.1:1/b')).rejects.toThrow('ERR_CONNECTION_REFUSED');
  });

  it('redactStorageStatePath passes everything through when no session is configured', () => {
    const original = new Error('some browser failure');
    expect(redactStorageStatePath(original, undefined)).toBe(original);
    expect(redactStorageStatePath(original, '')).toBe(original);
    expect(redactStorageStatePath(original, '/tmp/other.json')).toBe(original);
  });

  it('redactStorageStatePath handles a thrown non-Error that quotes the path', () => {
    const replaced = redactStorageStatePath(`open failed for ${SECRET_PATH}`, SECRET_PATH);
    expect(replaced).toBeInstanceOf(Error);
    expect((replaced as Error).message).not.toContain(SECRET_PATH);
  });
});
