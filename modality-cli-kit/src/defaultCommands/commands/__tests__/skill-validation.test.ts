import { afterAll, afterEach, beforeEach, describe, test, expect } from "bun:test";
import { bunMockModule, clearAllMocks } from "modality-bun-kit";
import { createSkillCommand } from "../skill";
import { createCliRunner } from "../../../lib/createCliRunner";
import { createCommandRegistry } from "../../../lib/registry";
import { setNoColor } from "../../../help/colors";
import type { CLICommand } from "../../../help/types";

// INFO: Counter is mocked, while `createSkillCommand`, `buildMethodParamsSchema` and
// `parseCounterParams` are real. `bunMockModule` stores the original module and returns a reset
// function; each test registers the mock again.

// REASON: Colour is disabled so help strings are deterministic.
setNoColor(true);

// REASON: `beforeEach` resets these mutable fields, so the mock factory keeps a stable shape and
// reads the current state on each call.
const counter = {
  items: [] as { id: string; filePath: string }[],
  /** INFO: Every argv array passed to `toCounterCLI`, in order. */
  cliCalls: [] as string[][],
  /** INFO: The options passed to `toCounterCLI`, parallel to `cliCalls`. */
  cliOptions: [] as unknown[],
};

// INFO: State behind the mocked `@modality-counter/core/mdx` subpath, which owns `readMdxYaml`.
const mdx = {
  yaml: undefined as unknown,
  /** INFO: When set, `readMdxYaml` rejects with it, like a malformed file on disk. */
  throwOnRead: undefined as Error | undefined,
};

/** REASON: Not core's real name, so a name that is fixed anywhere in the kit fails these tests. */
const REFERENCE_ARG = "cite";

const counterMock = () => ({
  REFERENCE_CLI_ARG_NAME: REFERENCE_ARG,
  getAllCounterItems: async () => counter.items,
  toCounterCLI: (_baseDir: string, options?: unknown) => async (args: string[]) => {
    counter.cliCalls.push(args);
    counter.cliOptions.push(options);
    return { success: true };
  },
  toCounterCLIHelp: () => async () => false,
});

const mdxMock = () => ({
  readMdxYaml: async () => {
    if (mdx.throwOnRead) throw mdx.throwOnRead;
    return mdx.yaml;
  },
});

/** INFO: The default MDX declares one required object parameter. */
const DEFAULT_YAML = {
  method: { usage: { parameters: { trigger: { type: "object", required: true } } } },
};

const alpha = {
  name: "alpha",
  description: "First command",
  execute: async () => ({ success: true }),
} as unknown as CLICommand;

/**
 * REASON: The command refuses a missing methods directory, so the tests need a path that exists.
 * Only the mocked Counter is read, so the directory's contents do not matter.
 */
const METHODS_DIR = import.meta.dir;

/** INFO: A path that does not exist, for the missing-directory behavior. */
const MISSING_DIR = "/repo/methods";

const makeRunner = (methodsDir = METHODS_DIR) =>
  createCliRunner({
    cliName: "demo",
    tagline: "Demo CLI",
    registry: createCommandRegistry([alpha]),
    methodsDir,
    envFile: false,
  });

const cmd = createSkillCommand({ cliName: "demo", methodsDir: METHODS_DIR });

/** INFO: Swaps console.log/error for capture buffers and returns them with a restore function. */
function captureConsole() {
  const logs: string[] = [];
  const errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => errs.push(a.map(String).join(" "));
  return {
    logs,
    errs,
    restore: () => {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

// REASON: The command reports failure through `process.exitCode`, so it is reset between tests. Bun
// ignores `process.exitCode = undefined`, so the reset uses a number; 0 keeps the run passing.
const realExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = realExitCode ?? 0;
});

// REASON: The package is installed here and Bun cannot un-mock a module, so a rejecting
// `importCounter` stands in for a failed load.
describe("skill command without @modality-counter/core", () => {
  const missingCmd = createSkillCommand({
    cliName: "demo",
    methodsDir: METHODS_DIR,
    importCounter: () => Promise.reject(new Error("Cannot find package")),
  });

  test("reports a failed package load instead of throwing", async () => {
    const cap = captureConsole();
    try {
      await (missingCmd.execute as (args: string[]) => Promise<void>)(["some-method"]);
    } finally {
      cap.restore();
    }
    expect(cap.errs.join("\n")).toContain("@modality-counter/core");
    expect(process.exitCode).toBe(1);
  });

  test("a --help after a method name is forwarded to the command", async () => {
    const cap = captureConsole();
    let code: number;
    try {
      // INFO: The command's own `methodsDir` error proves that the runner forwarded the args
      // instead of printing its own help. The runner builds this command itself, with the real
      // importer.
      code = await makeRunner(MISSING_DIR).run(["skill", "a-method", "--help"]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(1);
    expect(cap.errs.join("\n")).toContain("methods directory not found");
  });
});

describe("skill command with @modality-counter/core mocked", () => {
  let resetMock: (() => void) | undefined;
  let resetMdxMock: (() => void) | undefined;

  beforeEach(async () => {
    counter.items = [{ id: "create-trade-plan", filePath: "/repo/methods/create-trade-plan.md" }];
    mdx.yaml = structuredClone(DEFAULT_YAML);
    mdx.throwOnRead = undefined;
    counter.cliCalls = [];
    counter.cliOptions = [];

    // INFO: `import.meta.dir` anchors the `node_modules` lookup for the original module.
    resetMock = await bunMockModule("@modality-counter/core", counterMock, import.meta.dir);
    resetMdxMock = await bunMockModule("@modality-counter/core/mdx", mdxMock, import.meta.dir);
  });

  afterEach(() => {
    resetMock?.();
    resetMdxMock?.();
  });

  afterAll(() => clearAllMocks());

  async function executeCapturing(args: string[]) {
    const cap = captureConsole();
    try {
      await (cmd.execute as (args: string[]) => Promise<unknown>)(args);
    } finally {
      cap.restore();
    }
    return { logs: cap.logs, errs: cap.errs };
  }

  describe("skill validation", () => {
    test("forwards valid params to the method unchanged", async () => {
      const { errs } = await executeCapturing([
        "create-trade-plan",
        "--trigger",
        '{"rule":"x"}',
      ]);
      expect(errs).toEqual([]);
      expect(counter.cliCalls).toEqual([["create-trade-plan", "--trigger", '{"rule":"x"}']]);
    });

    test("takes the name of the reference flag from the installed core", async () => {
      mdx.yaml = { method: {} };
      const { errs } = await executeCapturing(["create-trade-plan", `--${REFERENCE_ARG}`, "a.md"]);
      expect(errs).toEqual([]);
      expect(counter.cliCalls).toEqual([["create-trade-plan", "--reference", "a.md"]]);

      const cap = captureConsole();
      try {
        expect(await makeRunner().run(["skill", "--help"])).toBe(0);
      } finally {
        cap.restore();
      }
      const options = cap.logs.join("\n").split("Options:")[1];
      for (const flag of [`--${REFERENCE_ARG} `, "--refs", "--json"]) expect(options).toContain(flag);
      expect(options).not.toContain("--ref ");
    });

    test("no parameters at all prints the method without validating", async () => {
      // REASON: `<cli> skill <method>` alone is the main use, so it must work even when the method
      // declares a required parameter.
      const { errs } = await executeCapturing(["create-trade-plan"]);
      expect(errs).toEqual([]);
      expect(counter.cliCalls).toEqual([["create-trade-plan"]]);
    });

    test("an unknown method is Counter's to report, not validated here", async () => {
      const { errs } = await executeCapturing(["ghost-method"]);
      expect(errs).toEqual([]);
      expect(counter.cliCalls).toEqual([["ghost-method"]]);
    });

    test("rejects an invalid value with the flag and the accepted set", async () => {
      const { errs } = await executeCapturing(["create-trade-plan", "--trigger", "not-json"]);
      expect(process.exitCode).toBe(1);
      expect(counter.cliCalls).toEqual([]);
      expect(errs.join("\n")).toContain("demo skill create-trade-plan: invalid parameters");
      expect(errs.join("\n")).toContain("--trigger — expected a JSON object");
      expect(errs.join("\n")).toMatch(/Accepted: .*--trigger/);
    });

    test("rejects an undeclared parameter by name", async () => {
      const { errs } = await executeCapturing(["create-trade-plan", "--bogus", "x"]);
      expect(process.exitCode).toBe(1);
      expect(counter.cliCalls).toEqual([]);
      expect(errs.join("\n")).toContain("--bogus — not a parameter of this method");
    });

    test("a missing required parameter is reported as such, not as a bad value", async () => {
      mdx.yaml = {
        method: {
          usage: {
            parameters: {
              mode: { type: "string" },
              trigger: { type: "object", required: true },
            },
          },
        },
      };
      const { errs } = await executeCapturing(["create-trade-plan", "--mode", "x"]);
      expect(process.exitCode).toBe(1);
      expect(errs.join("\n")).toContain("--trigger — required, but not supplied");
    });

    test("an authoring mistake in the method's MDX names the method", async () => {
      mdx.yaml = { method: { usage: { parameters: { blob: { type: "blob" } } } } };
      const { errs } = await executeCapturing(["create-trade-plan"]);
      expect(process.exitCode).toBe(1);
      expect(counter.cliCalls).toEqual([]);
      expect(errs.join("\n")).toContain(
        'demo skill create-trade-plan: Parameter "blob" declares unsupported type "blob"',
      );
    });

    test("an unreadable method file reports the method, not an unhandled error", async () => {
      // REASON: A malformed file makes `readMdxYaml` reject, which must surface as the per-method
      // message instead of a raw rejection.
      mdx.throwOnRead = new Error("YAML parse error at line 3");
      const { errs } = await executeCapturing(["create-trade-plan", "--trigger", "{}"]);
      expect(process.exitCode).toBe(1);
      expect(counter.cliCalls).toEqual([]);
      expect(errs.join("\n")).toContain(
        "demo skill create-trade-plan: YAML parse error at line 3",
      );
    });

    test("the command's own flags never count as method parameters", async () => {
      // REASON: `--refs` is stripped before params are read, so it must not trigger the check for
      // the required `trigger` parameter.
      const { errs } = await executeCapturing(["create-trade-plan", "--refs"]);
      expect(errs).toEqual([]);
      expect(counter.cliCalls).toEqual([["create-trade-plan", "--refs"]]);
    });
  });

  describe("skill → Counter call contract", () => {
    test("hands Counter the cli name and bare command, not a display string", async () => {
      // REASON: Passing a joined `${cliName} ${name}` string would make Counter render a help
      // header it never matches. `command` must be the bare name that Counter's context reports.
      await executeCapturing(["create-trade-plan"]);
      expect(counter.cliOptions).toEqual([{ cliName: "demo", command: "skill" }]);
    });
  });

  describe("skill raw-argv dispatch", () => {
    test("a failed raw-argv run does not poison the next one", async () => {
      // REASON: Without the numeric `process.exitCode` reset in `runRawArgs`, the first run's
      // failure would leak into the second run's exit code.
      const runner = makeRunner();
      const cap = captureConsole();
      let bad: number;
      let good: number;
      try {
        bad = await runner.run(["skill", "create-trade-plan", "--trigger", "not-json"]);
        good = await runner.run(["skill", "create-trade-plan", "--trigger", '{"rule":"x"}']);
      } finally {
        cap.restore();
      }
      expect(bad).toBe(1);
      expect(good).toBe(0);
      expect(counter.cliCalls).toHaveLength(1);
    });

    test("an env-injected format flag never reaches the raw command", async () => {
      // REASON: `applyEnvFormat` appends `--json` to the dispatched argv. The command must receive
      // only the tokens the user typed, or an env default would arrive as a method parameter.
      process.env.DEMO_OUTPUT = "json";
      try {
        const runner = makeRunner();
        const cap = captureConsole();
        try {
          await runner.run(["skill", "create-trade-plan", "--trigger", '{"rule":"x"}']);
        } finally {
          cap.restore();
        }
        expect(counter.cliCalls).toHaveLength(1);
        expect(counter.cliCalls[0]).toEqual([
          "create-trade-plan",
          "--trigger",
          '{"rule":"x"}',
        ]);
      } finally {
        delete process.env.DEMO_OUTPUT;
      }
    });

    test("the CLI's own global flags are stripped, not method params", async () => {
      // REASON: `--human` and `--no-cache` are the runner's global flags, so they must neither fail
      // param validation nor reach Counter as method parameters.
      const runner = makeRunner();
      const cap = captureConsole();
      try {
        const code = await runner.run([
          "skill",
          "create-trade-plan",
          "--trigger",
          '{"rule":"x"}',
          "--human",
          "--no-cache",
        ]);
        expect(code).toBe(0);
      } finally {
        cap.restore();
      }
      expect(counter.cliCalls).toHaveLength(1);
      expect(counter.cliCalls[0]).toEqual([
        "create-trade-plan",
        "--trigger",
        '{"rule":"x"}',
      ]);
    });
  });
});
