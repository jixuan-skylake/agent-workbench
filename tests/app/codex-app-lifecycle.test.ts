/**
 * Product Quit, process exit and test cleanup are three different facts
 * (P3 R2, review I5a). Pure stubs only: no Electron, no process.
 *
 * A product Quit succeeds only when the app was alive, main answered the
 * request with the expected receipt before scheduling Quit, and the app's
 * own process then exited with code 0 and no signal within the limit.
 * Everything else (delivery failure, a wrong receipt, an already exited
 * process, a non-zero code, a signal, a timeout) is reported with its
 * observed exit facts and never as a product Quit.
 */
import { describe, expect, it, vi } from "vitest";
import {
  PartialLaunchError,
  QUIT_RECEIPT,
  cleanupOwnedApp,
  launchOwned,
  productQuit,
  type OwnedApp,
} from "../ui/codex-app-lifecycle.ts";

type Exit = { code: number | null; signal: string | null };

function stub(options: {
  receipt?: () => Promise<unknown>;
  exit?: Exit | "never";
  exitedBefore?: Exit;
  exitAfterKill?: Exit | "never";
}) {
  let resolveExit!: (exit: Exit) => void;
  const exited = new Promise<Exit>((resolve) => (resolveExit = resolve));
  let done = options.exitedBefore !== undefined;
  if (options.exitedBefore) resolveExit(options.exitedBefore);
  const app: OwnedApp & { kills: number; closes: number } = {
    kills: 0,
    closes: 0,
    requestQuit: vi.fn(async () => {
      const value = await (options.receipt?.() ??
        Promise.resolve(QUIT_RECEIPT));
      if (options.exit && options.exit !== "never") {
        const exit = options.exit;
        setTimeout(() => {
          done = true;
          resolveExit(exit);
        }, 5);
      }
      return value;
    }),
    exited,
    hasExited: () => done,
    kill: () => {
      app.kills++;
      const after = options.exitAfterKill ?? { code: null, signal: "SIGKILL" };
      if (after !== "never")
        setTimeout(() => {
          done = true;
          resolveExit(after);
        }, 5);
    },
    close: async () => {
      app.closes++;
    },
  };
  return app;
}

describe("productQuit", () => {
  it("signs only a delivered receipt followed by exit code 0 without signal", async () => {
    expect(
      await productQuit(stub({ exit: { code: 0, signal: null } }), 500),
    ).toEqual({
      productQuit: true,
      reason: "ok",
      requestDelivered: true,
      exited: true,
      code: 0,
      signal: null,
    });
  });

  it("never signs a failed delivery, whatever the exit", async () => {
    for (const exit of [
      { code: 0, signal: null },
      { code: 1, signal: null },
      { code: null, signal: "SIGTERM" },
    ]) {
      const settled = await productQuitWithExit(exit);
      expect(settled.productQuit, JSON.stringify(exit)).toBe(false);
      expect(settled.reason).toBe("delivery-failed");
      expect(settled.exited).toBe(true);
      expect(settled.code).toBe(exit.code);
      expect(settled.signal).toBe(exit.signal);
    }
  });

  it("never signs a non-zero code, a signal, a wrong receipt, an exited app or a timeout", async () => {
    expect(
      await productQuit(stub({ exit: { code: 7, signal: null } }), 500),
    ).toMatchObject({ productQuit: false, reason: "abnormal-exit", code: 7 });
    expect(
      await productQuit(stub({ exit: { code: null, signal: "SIGTERM" } }), 500),
    ).toMatchObject({
      productQuit: false,
      reason: "abnormal-exit",
      signal: "SIGTERM",
    });
    expect(
      await productQuit(
        stub({
          receipt: async () => "something else",
          exit: { code: 0, signal: null },
        }),
        500,
      ),
    ).toMatchObject({ productQuit: false, reason: "bad-receipt", code: 0 });
    const before = stub({ exitedBefore: { code: 0, signal: null } });
    expect(await productQuit(before, 500)).toMatchObject({
      productQuit: false,
      reason: "already-exited",
      requestDelivered: false,
    });
    expect(before.requestQuit).not.toHaveBeenCalled();
    expect(await productQuit(stub({ exit: "never" }), 50)).toMatchObject({
      productQuit: false,
      reason: "timeout",
      exited: false,
    });
    // A request that never answers is a delivery failure, not a success.
    expect(
      await productQuit(stub({ receipt: () => new Promise(() => {}) }), 50),
    ).toMatchObject({ productQuit: false, exited: false });
  });
});

/** A stub whose request fails while the process exits with `exit`. */
async function productQuitWithExit(exit: Exit) {
  let resolveExit!: (value: Exit) => void;
  let done = false;
  const app: OwnedApp = {
    requestQuit: async () => {
      setTimeout(() => {
        done = true;
        resolveExit(exit);
      }, 5);
      throw new Error("channel closed");
    },
    exited: new Promise<Exit>((resolve) => (resolveExit = resolve)),
    hasExited: () => done,
    kill: () => {},
    close: async () => {},
  };
  return productQuit(app, 500);
}

describe("cleanupOwnedApp and launchOwned", () => {
  it("reports whether the test cleanup actually saw the exit", async () => {
    const app = stub({});
    expect(await cleanupOwnedApp(app, 500)).toEqual({
      exitObserved: true,
      code: null,
      signal: "SIGKILL",
    });
    expect(app.kills).toBe(1);
    expect(app.closes).toBe(1);
    const stuck = stub({ exitAfterKill: "never" });
    expect(await cleanupOwnedApp(stuck, 50)).toEqual({
      exitObserved: false,
      code: null,
      signal: null,
    });
  });

  it("reclaims an app that started but never became ready", async () => {
    const app = stub({});
    const ready = vi.fn(async () => {
      throw new Error("no window");
    });
    const error = await launchOwned(async () => app, ready, 500).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PartialLaunchError);
    expect((error as PartialLaunchError).cleanup).toEqual({
      exitObserved: true,
      code: null,
      signal: "SIGKILL",
    });
    expect(app.kills).toBe(1);
    const stuck = stub({ exitAfterKill: "never" });
    const unproven = await launchOwned(async () => stuck, ready, 50).catch(
      (caught: unknown) => caught,
    );
    expect((unproven as PartialLaunchError).cleanup.exitObserved).toBe(false);
    const ok = stub({});
    expect(
      await launchOwned(
        async () => ok,
        async () => "page",
        500,
      ),
    ).toEqual({ app: ok, ready: "page" });
    expect(ok.kills).toBe(0);
  });
});
