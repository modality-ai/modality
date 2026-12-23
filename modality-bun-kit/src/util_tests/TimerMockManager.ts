import { mock, expect } from "bun:test";

/**
 * Timer Mock Utilities
 * 
 * Centralized setTimeout/clearTimeout and Math.random mocking for tests that need to control time.
 */

type TimerCallback = (...args: unknown[]) => void;
type TimerId = ReturnType<typeof setTimeout> | number;
type PendingTimer = { run: () => void; real: boolean };

/**
 * Centralized timer mock manager for controlling time in tests
 * 
 * Features:
 * - Mock setTimeout with virtual clock advancement
 * - Mock Math.random for deterministic jitter elimination
 * - Track virtual time progression
 * - Immediate callback execution for fast tests
 * 
 * Usage:
 * ```typescript
 * import { TimerMockManager } from "modality-bun-kit";
 * 
 * let timerMock: TimerMockManager;
 * 
 * beforeEach(() => {
 *   timerMock = new TimerMockManager();
 *   timerMock.setup();
 * });
 * 
 * afterEach(() => {
 *   timerMock.restore();
 * });
 * ```
 */
export class TimerMockManager {
  private originalSetTimeout?: typeof setTimeout;
  private originalClearTimeout?: typeof clearTimeout;
  private originalMathRandom?: () => number;
  private mockSetTimeout?: ReturnType<typeof mock>;
  private mockClearTimeout?: ReturnType<typeof mock>;
  // Pending timers by the id handed back to the caller, so clearTimeout(id)
  // always finds them. `real` marks ids from the original setTimeout: only
  // those may be passed to the original clearTimeout, because fake ids are
  // small numbers that can match an unrelated real timer.
  private activeTimers = new Map<TimerId, PendingTimer>();
  private timerIdCounter = 0;
  private virtualClock: number = 0;
  private isDestroyed = false;
  private suppressTimeouts = false;

  /**
   * Setup timer mocks
   * @param executeImmediately - Whether to execute callbacks immediately (default: true for fast tests)
   * @param mockRandomValue - Fixed value for Math.random (default: 0 to eliminate jitter)
   */
  setup(executeImmediately: boolean = true, mockRandomValue: number = 0) {
    // A second setup() would save the mocks as the "originals" and restore()
    // could never bring back the real timers.
    if (this.originalSetTimeout) {
      this.restore();
    }

    this.originalSetTimeout = globalThis.setTimeout;
    this.originalClearTimeout = globalThis.clearTimeout;
    this.originalMathRandom = Math.random;

    Math.random = mock(() => mockRandomValue);

    this.mockSetTimeout = mock(
      (callback: TimerCallback, delay: number = 0, ...args: unknown[]) => {
        this.virtualClock += delay;
        const run = () => callback(...args);

        if (executeImmediately && !this.suppressTimeouts) {
          return this.scheduleImmediate(run);
        }
        return this.scheduleReal(run, delay);
      }
    );

    this.mockClearTimeout = mock((timerId: TimerId) => {
      const pending = this.activeTimers.get(timerId);
      this.activeTimers.delete(timerId);
      // Unknown ids may be real timers created before setup(): forward them too.
      if (!pending || pending.real) {
        this.originalClearTimeout?.(timerId as ReturnType<typeof setTimeout>);
      }
    });

    globalThis.setTimeout = this.mockSetTimeout as unknown as typeof setTimeout;
    globalThis.clearTimeout = this.mockClearTimeout as unknown as typeof clearTimeout;
  }

  /** Run the callback on the next microtask, unless it is cleared first. */
  private scheduleImmediate(run: () => void): number {
    const timerId = ++this.timerIdCounter;
    this.activeTimers.set(timerId, { run, real: false });
    // queueMicrotask lets the caller's synchronous code finish first.
    queueMicrotask(() => {
      // Ids restart after restore(): only act on the entry if it is still ours.
      if (this.activeTimers.get(timerId)?.run !== run) return;
      this.activeTimers.delete(timerId);
      if (!this.isDestroyed && !this.suppressTimeouts) {
        run();
      }
    });
    return timerId;
  }

  /** Use the real setTimeout, for tests that need real timing. */
  private scheduleReal(run: () => void, delay: number): TimerId {
    const timerId = this.originalSetTimeout!(() => {
      this.activeTimers.delete(timerId);
      run();
    }, delay);
    this.activeTimers.set(timerId, { run, real: true });
    return timerId;
  }

  /**
   * Restore original timer functions
   */
  restore() {
    // Mark as destroyed so queued callbacks don't run after restore
    this.isDestroyed = true;
    this.cancelRealTimers();

    if (this.originalSetTimeout) {
      globalThis.setTimeout = this.originalSetTimeout;
    }
    if (this.originalClearTimeout) {
      globalThis.clearTimeout = this.originalClearTimeout;
    }
    if (this.originalMathRandom) {
      Math.random = this.originalMathRandom;
    }
    this.originalSetTimeout = undefined;
    this.originalClearTimeout = undefined;
    this.originalMathRandom = undefined;

    this.virtualClock = 0;
    this.timerIdCounter = 0;
    this.suppressTimeouts = false;
    this.clearAllActiveTimers();
    this.mockSetTimeout?.mockClear();
    this.mockClearTimeout?.mockClear();
    this.isDestroyed = false;
  }

  /** Real timers would otherwise fire after restore(), inside a later test. */
  private cancelRealTimers() {
    for (const [timerId, pending] of this.activeTimers) {
      if (pending.real) {
        this.originalClearTimeout?.(timerId as ReturnType<typeof setTimeout>);
      }
    }
  }

  /**
   * Get the current virtual clock time
   */
  getVirtualClock(): number {
    return this.virtualClock;
  }

  /**
   * Reset virtual clock to zero
   */
  resetClock() {
    this.virtualClock = 0;
  }

  /**
   * Get the mock setTimeout function for assertions
   */
  getMockSetTimeout() {
    return this.mockSetTimeout;
  }

  /**
   * Clear all active timers
   */
  clearAllActiveTimers() {
    this.activeTimers.clear();
  }

  /**
   * Get the number of active timers
   */
  getActiveTimerCount(): number {
    return this.activeTimers.size;
  }

  /**
   * Suppress timeout execution temporarily
   */
  suppressTimeoutExecution(): void {
    this.suppressTimeouts = true;
  }

  /**
   * Resume timeout execution
   */
  resumeTimeoutExecution(): void {
    this.suppressTimeouts = false;
  }

  /**
   * Verify that setTimeout was called with expected parameters
   */
  expectSetTimeoutCalled(times: number, delay?: number) {
    if (!this.mockSetTimeout) {
      throw new Error("Timer mock not setup. Call setup() first.");
    }
    
    if (delay !== undefined) {
      expect(this.mockSetTimeout).toHaveBeenCalledWith(expect.any(Function), delay);
    }
    expect(this.mockSetTimeout).toHaveBeenCalledTimes(times);
  }
}