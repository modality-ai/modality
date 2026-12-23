/**
 * bunMockModule - A utility for mocking Bun modules in tests
 * Leverages Bun's native mock.module() functionality with simplified lifecycle management
 */

import { mock } from "bun:test";
import { isAbsolute, resolve } from "node:path";
import { statSync } from "node:fs";
import { createRequire } from "node:module";

export type MockFactory<T = unknown> = () => T;
export type ResetFunction = () => void;

type ModuleExports = Record<string, unknown>;

// Real exports of each mocked module, keyed by resolved path. Only the first
// mock of a path saves an entry: saving again would store an active mock as
// the "original" and reset would bring the mock back instead of the module.
const moduleStore = new Map<string, ModuleExports>();

// Probe order mirrors Bun's resolver precedence.
const PROBE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Normalize a module path to the real file on disk. Bun's module-mock
 * registry keys by exact resolved path, so an extensionless specifier (the
 * common TS style, e.g. "../../lib/candle-cache") must be probed against the
 * standard extensions (.ts/.tsx/.js/...) — otherwise mock.module() only
 * intercepts direct imports and transitive importers keep hitting the real
 * module. An existing file path (dotted names included, e.g. "foo.config")
 * is returned unchanged; directory specifiers ("./lib") resolve to their
 * index file.
 */
function resolveToFile(p: string): string {
  const candidates = [
    p,
    ...PROBE_EXTENSIONS.map((ext) => p + ext),
    ...PROBE_EXTENSIONS.map((ext) => p + "/index" + ext),
  ];
  return candidates.find(isFile) ?? p;
}

function isFile(p: string): boolean {
  return statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * Resolve a bare package name (e.g. "modality-ai") to its actual entry-point
 * file path.  Bun's `mock.module()` registers mocks by file path, so passing
 * a bare specifier only intercepts direct imports of that specifier — it does
 * NOT intercept imports in transitive dependencies that Bun resolves to the
 * real file on disk.  Resolving first ensures the mock applies everywhere.
 */
function resolveModulePath(modulePath: string, callerDir?: string): string {
  if (isAbsolute(modulePath) || modulePath.startsWith(".")) {
    return resolveToFile(resolve(callerDir || process.cwd(), modulePath));
  }

  // Bare package name — resolve to the real entry-point on disk.
  // Use createRequire from the caller's directory so locally-linked
  // packages (file: …, workspace:) resolve correctly.
  try {
    const require = createRequire(resolve(callerDir || process.cwd(), "noop.js"));
    return require.resolve(modulePath);
  } catch {
    // Fallback: return as-is if resolution fails (graceful degradation)
    return modulePath;
  }
}

/**
 * Mock a Bun module with automatic lifecycle management
 * @param modulePath - Relative or absolute path to the module to mock, OR a
 *                     bare package name (e.g. "modality-ai"). Package names are
 *                     automatically resolved to their entry-point file so that
 *                     the mock intercepts imports in transitive dependencies.
 * @param mockFactory - Function that returns the mock object
 * @param callerDir - Optional directory context for resolving relative paths (defaults to current working directory)
 * @returns A reset function that restores the real module. If the real module
 *          couldn't be imported, reset replaces the mock with an empty module.
 *
 * Known Bun limitation: when two modules import each other (A ↔ B), another
 * test file has already loaded them, and both are mocked one after the other,
 * only the first mock reaches modules that import them. Raw mock.module()
 * behaves the same way. Break the import cycle to fix it.
 * @throws Error if path is invalid or mockFactory is not a function
 */
export async function bunMockModule<T>(
  modulePath: string,
  mockFactory: MockFactory<T>,
  callerDir?: string
): Promise<ResetFunction> {
  if (!modulePath || typeof modulePath !== "string") {
    throw new Error("Invalid module path: path must be a non-empty string");
  }

  if (typeof mockFactory !== "function") {
    throw new Error("Invalid mock factory: mockFactory must be a function");
  }

  const resolvedPath = resolveModulePath(modulePath, callerDir);

  if (!moduleStore.has(resolvedPath)) {
    await storeOriginal(resolvedPath);
  }

  const mockObject = mockFactory();
  mock.module(resolvedPath, () => mockObject);

  return () => {
    const original = moduleStore.get(resolvedPath);
    // No original (import failed or clearAllMocks ran): mock as empty so the
    // previous mock is at least cleared.
    mock.module(resolvedPath, () => ({ ...(original ?? {}) }));
  };
}

/**
 * Save the module's real exports so reset can bring them back.
 *
 * Best-effort: a module whose transitive dependencies can't load (vscode,
 * side-effect imports) still gets mocked, it just can't be restored. This
 * swallows every import error, real defects included, which is the accepted
 * trade-off for mocking such modules.
 */
async function storeOriginal(resolvedPath: string): Promise<void> {
  try {
    const original = await import(resolvedPath);
    moduleStore.set(resolvedPath, { ...original });
  } catch {
    // Original unavailable: the mock still applies, reset clears to {}.
  }
}

/**
 * Clear all stored mock originals from the module store.
 * Useful in test teardown when you want to wipe all tracked mocks.
 * Does NOT un-mock modules — it only clears the restore cache.
 * Call individual reset functions first to restore originals, then
 * call this to release references.
 */
export function clearAllMocks(): void {
  moduleStore.clear();
}
