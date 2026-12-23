import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { TimerMockManager } from "../TimerMockManager.ts";

// Bun's fake timers sit underneath TimerMockManager: setup() saves the fake
// setTimeout as its "original", so real-timer mode and suppressed timers run
// on jest.advanceTimersByTime() instead of the wall clock. Immediate mode uses
// queueMicrotask, which fake timers leave alone.
describe("TimerMockManager", () => {
  let timers: TimerMockManager;
  let baseSetTimeout: typeof setTimeout;
  let baseClearTimeout: typeof clearTimeout;
  let baseRandom: () => number;

  beforeEach(() => {
    jest.useFakeTimers();
    baseSetTimeout = globalThis.setTimeout;
    baseClearTimeout = globalThis.clearTimeout;
    baseRandom = Math.random;
    timers = new TimerMockManager();
  });

  afterEach(() => {
    timers.restore();
    jest.useRealTimers();
  });

  describe("immediate mode (default)", () => {
    beforeEach(() => timers.setup());

    test("runs callbacks on the next microtask without scheduling a timer", async () => {
      let ran = false;
      setTimeout(() => (ran = true), 500);
      expect(ran).toBe(false);
      expect(jest.getTimerCount()).toBe(0);

      await Promise.resolve();
      expect(ran).toBe(true);
    });

    test("advances the virtual clock by each scheduled delay", () => {
      setTimeout(() => {}, 500);
      setTimeout(() => {}, 250);
      expect(timers.getVirtualClock()).toBe(750);
    });

    test("treats a missing delay as 0", () => {
      setTimeout(() => {});
      expect(timers.getVirtualClock()).toBe(0);
    });

    test("forwards extra setTimeout arguments to the callback", async () => {
      let received: unknown[] = [];
      setTimeout((...args: unknown[]) => (received = args), 10, "a", 2);
      await Promise.resolve();
      expect(received).toEqual(["a", 2]);
    });

    test("clearTimeout cancels a pending callback", async () => {
      let ran = false;
      const id = setTimeout(() => (ran = true), 10);
      expect(timers.getActiveTimerCount()).toBe(1);

      clearTimeout(id);
      await Promise.resolve();
      expect(ran).toBe(false);
      expect(timers.getActiveTimerCount()).toBe(0);
    });

    test("suppressed timers wait for real (fake) time instead of the next microtask", async () => {
      let runs = 0;
      timers.suppressTimeoutExecution();
      setTimeout(() => runs++, 100);
      await Promise.resolve();
      expect(runs).toBe(0);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(100);
      expect(runs).toBe(1);

      timers.resumeTimeoutExecution();
      setTimeout(() => runs++, 100);
      await Promise.resolve();
      expect(runs).toBe(2);
    });

    test("mocks Math.random with the given value", () => {
      expect(Math.random()).toBe(0);
    });

    test("expectSetTimeoutCalled checks count and delay", () => {
      setTimeout(() => {}, 25);
      timers.expectSetTimeoutCalled(1, 25);
    });
  });

  describe("real-timer mode", () => {
    beforeEach(() => timers.setup(false));

    test("runs the callback only once its delay has passed", () => {
      let ran = false;
      setTimeout(() => (ran = true), 1000);
      expect(timers.getActiveTimerCount()).toBe(1);

      jest.advanceTimersByTime(999);
      expect(ran).toBe(false);

      jest.advanceTimersByTime(1);
      expect(ran).toBe(true);
      expect(timers.getActiveTimerCount()).toBe(0);
    });

    test("clearTimeout with the returned id cancels and untracks the timer", () => {
      let ran = false;
      const id = setTimeout(() => (ran = true), 1000);

      clearTimeout(id);
      expect(timers.getActiveTimerCount()).toBe(0);
      expect(jest.getTimerCount()).toBe(0);

      jest.runAllTimers();
      expect(ran).toBe(false);
    });

    test("restore cancels timers that have not fired yet", () => {
      let ran = false;
      setTimeout(() => (ran = true), 1000);
      timers.restore();

      jest.runAllTimers();
      expect(ran).toBe(false);
    });

    test("still advances the virtual clock", () => {
      setTimeout(() => {}, 300);
      expect(timers.getVirtualClock()).toBe(300);
    });
  });

  describe("restore", () => {
    test("puts back the setTimeout, clearTimeout and Math.random it replaced", () => {
      timers.setup();
      timers.restore();
      expect(globalThis.setTimeout).toBe(baseSetTimeout);
      expect(globalThis.clearTimeout).toBe(baseClearTimeout);
      expect(Math.random).toBe(baseRandom);
    });

    test("still restores them after setup() was called twice", () => {
      timers.setup();
      timers.setup();
      timers.restore();
      expect(globalThis.setTimeout).toBe(baseSetTimeout);
      expect(Math.random).toBe(baseRandom);
    });

    test("drops callbacks that were still queued", async () => {
      timers.setup();
      let ran = false;
      setTimeout(() => (ran = true), 10);
      timers.restore();
      await Promise.resolve();
      expect(ran).toBe(false);
    });

    test("resets the virtual clock and suppression state", async () => {
      timers.setup();
      setTimeout(() => {}, 100);
      timers.suppressTimeoutExecution();
      timers.restore();
      expect(timers.getVirtualClock()).toBe(0);

      timers.setup();
      let ran = false;
      setTimeout(() => (ran = true), 1);
      await Promise.resolve();
      expect(ran).toBe(true);
    });
  });
});
