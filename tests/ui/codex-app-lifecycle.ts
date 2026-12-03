/**
 * Product Quit, process exit and test cleanup of the runner's own Electron
 * app, kept as three separate facts (P3 R2, review I5a). Used by the G2
 * synthetic acceptance and the prepared G3 entry; unit-tested with stubs.
 *
 * - productQuit: a product Quit succeeds only when (1) the app had not
 *   already exited, (2) main answered the request with QUIT_RECEIPT, which
 *   it returns before it schedules app.quit() (so the reply cannot be lost
 *   to a closing channel), and (3) the runner's own child then exited with
 *   code 0 and no signal within the limit. A request that throws or never
 *   answers, a wrong receipt, a non-zero code, a signal, an earlier exit or a
 *   timeout is reported with every observed fact and is never a product Quit.
 * - cleanupOwnedApp: test cleanup only. It kills the runner's own child,
 *   waits for that child's exit event, closes the automation handle, and
 *   reports whether the exit was actually observed.
 * - launchOwned: once the app has started, any readiness failure (no first
 *   window, the page never ready) reclaims the handle the launcher already
 *   holds and throws PartialLaunchError carrying that cleanup outcome, so a
 *   started instance can never leak because the caller never received it.
 */

/** What main returns from the Quit request before scheduling app.quit(). */
export const QUIT_RECEIPT = "agent-workbench-quit-scheduled";

export interface ExitFacts {
  code: number | null;
  signal: string | null;
}

/** The runner's own handle on its Electron child. */
export interface OwnedApp {
  /** Ask main to schedule Quit; resolves with main's receipt. */
  requestQuit(): Promise<unknown>;
  /** The runner's own child process exit event. */
  exited: Promise<ExitFacts>;
  hasExited(): boolean;
  /** Test cleanup only: SIGKILL the runner's own child. */
  kill(): void;
  /** Test cleanup only: close the automation connection. */
  close(): Promise<void>;
}

export interface QuitOutcome extends ExitFacts {
  productQuit: boolean;
  reason:
    | "ok"
    | "already-exited"
    | "delivery-failed"
    | "bad-receipt"
    | "abnormal-exit"
    | "timeout";
  requestDelivered: boolean;
  exited: boolean;
}

export interface CleanupOutcome extends ExitFacts {
  exitObserved: boolean;
}

const pending = Symbol("pending");
function within<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | typeof pending> {
  return Promise.race([
    promise,
    new Promise<typeof pending>((resolve) =>
      setTimeout(() => resolve(pending), ms).unref?.(),
    ),
  ]);
}

export async function productQuit(
  app: OwnedApp,
  ms: number,
): Promise<QuitOutcome> {
  if (app.hasExited()) {
    const facts = await app.exited;
    return {
      productQuit: false,
      reason: "already-exited",
      requestDelivered: false,
      exited: true,
      ...facts,
    };
  }
  let receipt: unknown;
  try {
    receipt = await within(app.requestQuit(), ms);
  } catch {
    receipt = pending;
  }
  const delivered = receipt !== pending;
  const exit = await within(app.exited, ms);
  if (exit === pending)
    return {
      productQuit: false,
      reason: delivered ? "timeout" : "delivery-failed",
      requestDelivered: delivered,
      exited: false,
      code: null,
      signal: null,
    };
  const reason: QuitOutcome["reason"] = !delivered
    ? "delivery-failed"
    : receipt !== QUIT_RECEIPT
      ? "bad-receipt"
      : exit.code === 0 && exit.signal === null
        ? "ok"
        : "abnormal-exit";
  return {
    productQuit: reason === "ok",
    reason,
    requestDelivered: delivered,
    exited: true,
    ...exit,
  };
}

export async function cleanupOwnedApp(
  app: OwnedApp,
  ms: number,
): Promise<CleanupOutcome> {
  if (!app.hasExited()) {
    try {
      app.kill();
    } catch {
      // The exit event below decides.
    }
  }
  const exit = await within(app.exited, ms);
  try {
    await within(app.close(), ms);
  } catch {
    // Closing the automation handle is best effort.
  }
  return exit === pending
    ? { exitObserved: false, code: null, signal: null }
    : { exitObserved: true, ...exit };
}

export class PartialLaunchError extends Error {
  // Plain fields: Node's type stripping does not support parameter properties.
  readonly cleanup: CleanupOutcome;
  readonly failure: unknown;

  constructor(cleanup: CleanupOutcome, failure: unknown) {
    super("The app started but never became ready; it was reclaimed.");
    this.cleanup = cleanup;
    this.failure = failure;
  }
}

export async function launchOwned<A extends OwnedApp, T>(
  start: () => Promise<A>,
  ready: (app: A) => Promise<T>,
  ms: number,
): Promise<{ app: A; ready: T }> {
  const app = await start();
  try {
    return { app, ready: await ready(app) };
  } catch (error) {
    throw new PartialLaunchError(await cleanupOwnedApp(app, ms), error);
  }
}
