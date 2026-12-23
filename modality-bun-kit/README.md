# `modality-bun-kit`

> Test helpers for `bun:test`: module mocking with restore, controllable timers, and quiet console output.

## Repository

-   `GIT`
    -   https://github.com/react-atomic/modality
-   `NPM`
    -   https://www.npmjs.com/package/modality-bun-kit

## Usage

### `bunMockModule` — mock a module and restore it afterwards

```ts
import { afterAll, afterEach, beforeEach, test } from "bun:test";
import { bunMockModule, clearAllMocks } from "modality-bun-kit";

let reset: (() => void) | undefined;

beforeEach(async () => {
  reset = await bunMockModule(
    "../lib/api",
    () => ({ getUser: () => Promise.resolve({ id: 1 }) }),
    import.meta.dir, // resolve relative paths from this test file
  );
});
afterEach(() => reset?.());
afterAll(() => clearAllMocks()); // releases the saved originals; does not un-mock
```

- Accepts relative paths, absolute paths, and package names. Extensionless paths and directories resolve to the real file (`.ts`, `.js`, `index.ts`, …), so the mock also reaches modules that import the dependency.
- The first mock of a module saves its real exports; every reset restores them, even after the module has been mocked again.
- If the real module can't be imported (for example, it needs `vscode`), the mock still applies and reset replaces it with an empty module.

**Known Bun limitation:** if two modules import each other (A ↔ B), another test file has already loaded them, and you mock both, only the first mock reaches the modules that import them. Raw `mock.module()` behaves the same way. Break the import cycle (for example, move the shared helper into its own file).

### `TimerMockManager` — control `setTimeout` and `Math.random`

```ts
import { afterEach, beforeEach } from "bun:test";
import { TimerMockManager } from "modality-bun-kit";

const timers = new TimerMockManager();
beforeEach(() => timers.setup()); // callbacks run on the next microtask
afterEach(() => timers.restore());
```

- `setup(executeImmediately = true, mockRandomValue = 0)`. Pass `false` to keep real timing while still tracking timers.
- `getVirtualClock()` returns the sum of scheduled delays; `getActiveTimerCount()` returns the number of pending timers.
- `suppressTimeoutExecution()` / `resumeTimeoutExecution()`: while suppressed, new timers use the real `setTimeout` instead of running on the next microtask.
- `expectSetTimeoutCalled(times, delay?)` checks how often `setTimeout` was called, and with what delay.

### `ConsoleMock` — silence console output

```ts
import { ConsoleMock, withConsole } from "modality-bun-kit";

const quiet = new ConsoleMock();
quiet.mock();      // log, error, warn, info, debug, group*, dir, table, time* become no-ops
quiet.restore();
```

`setupConsoleMock()` / `cleanupConsoleMock()` do the same with one shared instance. `withConsole(fn)` and `withConsoleAsync(fn)` turn the console back on while `fn` runs.
