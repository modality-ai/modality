/**
 * Console Mock Utility
 * 
 * Provides utilities for mocking console output during testing to keep test output clean.
 * Can be used across multiple test files for consistent console mocking.
 */

const MOCKED_METHODS = [
  "log",
  "error",
  "warn",
  "info",
  "debug",
  "group",
  "groupEnd",
  "groupCollapsed",
  "dir",
  "table",
  "time",
  "timeEnd",
] as const;

type MockedMethod = (typeof MOCKED_METHODS)[number];
type ConsoleMethods = Pick<Console, MockedMethod>;

const noop = () => {};

export class ConsoleMock {
  private originalMethods: ConsoleMethods | null = null;
  private isMocked = false;

  /**
   * Mock all console methods to prevent output during tests
   */
  mock(): void {
    if (this.isMocked) {
      return;
    }

    const originals = {} as Record<MockedMethod, unknown>;
    for (const name of MOCKED_METHODS) {
      originals[name] = console[name];
      console[name] = noop;
    }
    this.originalMethods = originals as ConsoleMethods;
    this.isMocked = true;
  }

  /**
   * Restore original console methods
   */
  restore(): void {
    if (!this.isMocked || !this.originalMethods) {
      return;
    }

    Object.assign(console, this.originalMethods);
    this.originalMethods = null;
    this.isMocked = false;
  }

  /**
   * Check if console is currently mocked
   */
  get isActive(): boolean {
    return this.isMocked;
  }

  /**
   * Temporarily restore console methods for debugging purposes
   * Returns a function to re-mock console methods
   */
  temporaryRestore(): () => void {
    if (!this.isMocked) {
      return noop;
    }

    this.restore();
    return () => this.mock();
  }
}

// Shared instance behind the setup/cleanup/withConsole helpers.
const consoleMock = new ConsoleMock();

/**
 * Setup console mocking for a test suite (use in beforeAll)
 */
export function setupConsoleMock(): void {
  consoleMock.mock();
}

/**
 * Cleanup console mocking for a test suite (use in afterAll)
 */
export function cleanupConsoleMock(): void {
  consoleMock.restore();
}

/**
 * Higher-order function to run a function with console temporarily restored
 * Useful for debugging specific tests
 */
export function withConsole<T>(fn: () => T): T {
  const restoreMock = consoleMock.temporaryRestore();
  try {
    return fn();
  } finally {
    restoreMock();
  }
}

/**
 * Higher-order function to run an async function with console temporarily restored
 * Useful for debugging specific async tests
 */
export async function withConsoleAsync<T>(fn: () => Promise<T>): Promise<T> {
  const restoreMock = consoleMock.temporaryRestore();
  try {
    return await fn();
  } finally {
    restoreMock();
  }
}