import { describe, test, expect } from "bun:test";
import { bunMockModule } from "../bunMockModule.ts";

describe("bunMockModule", () => {
  test("should accept path string and mockFactory function", async () => {
    const reset = await bunMockModule("./fake.import", () => ({
      fakeImport: { foo: "bar1" },
    }), import.meta.dir);
    const mod: any = await import("./fake.import");
    expect(mod.fakeImport.foo).toBe("bar1");
    reset();
    const mod1: any = await import("./fake.import");
    expect(mod1.fakeImport.foo).toBe("bar");
  });

  test("should throw on invalid path", async () => {
    await expect(bunMockModule("", () => ({}))).rejects.toThrow(/Invalid module path/);
  });

  test("should throw on invalid mockFactory", async () => {
    await expect(bunMockModule("./modalityLogger.ts", {} as any)).rejects.toThrow(
      /Invalid mock factory/,
    );
  });

  // --- Graceful fallback tests (new behavior) ---
  // When the original module has deep transitive dependencies that can't be resolved
  // (e.g. vscode, modality-kit side-effect imports), bunMockModule should catch the
  // import failure and apply the mock without throwing.
  //
  // Each test uses its own bare specifier so the mocks don't overlap. Bare
  // specifiers fail to resolve at runtime, which is the case under test;
  // a missing relative path would fail when Bun loads the test file instead.

  test("should not throw when original module cannot be imported (graceful fallback)", async () => {
    await expect(
      bunMockModule("__graceful_no_throw__", () => ({ value: 1 }), import.meta.dir),
    ).resolves.toEqual(expect.any(Function));
  });

  test("should apply mock when original module cannot be imported", async () => {
    const path = "__graceful_mock_applied__";
    await bunMockModule(path, () => ({ value: 1 }), import.meta.dir);
    const mod: any = await import(path);
    expect(mod.value).toBe(1);
  });
});

// ── resolveModulePath (tested indirectly via bunMockModule) ────────────────

describe("bunMockModule — module path resolution", () => {
  test("absolute path is mocked and restored", async () => {
    const absolutePath = `${import.meta.dir}/fixtures/absolute-dep.ts`;
    const reset = await bunMockModule(absolutePath, () => ({ depValue: () => "mocked" }));
    const mod: any = await import("./fixtures/absolute-dep");
    expect(mod.depValue()).toBe("mocked");
    reset();
    const restored: any = await import("./fixtures/absolute-dep");
    expect(restored.depValue()).toBe("real");
  });

  test("bare package name that doesn't exist returns gracefully", async () => {
    // Unknown package — should not throw, mock should apply
    const path = "__nonexistent_package_xyz__";
    await bunMockModule(path, () => ({ mock: true }), import.meta.dir);
    const mod: any = await import(path);
    expect(mod.mock).toBe(true);
  });

  test("returns a reset function for an unresolvable bare name", async () => {
    // Use a unique bare specifier to avoid conflicts with other tests
    const path = "__reset_bare_name__";
    const reset = await bunMockModule(path, () => ({ custom: "value" }), import.meta.dir);
    const mod: any = await import(path);
    expect(mod.custom).toBe("value");
    reset();
  });
});

// --- Transitive interception (extensionless relative specifier) ---
// A mock registered under an extensionless path must intercept not only direct
// imports but also modules resolved transitively (a consumer importing "./dep"
// resolves to dep.ts on disk). Regression for the case where mock.module() was
// registered under the extensionless string and only direct imports matched.
describe("bunMockModule — transitive interception", () => {
  test("mock reaches a consumer that imports the dependency extensionlessly", async () => {
    const reset = await bunMockModule(
      "./fixtures/dep",
      () => ({ depValue: () => "mocked" }),
      import.meta.dir,
    );
    const consumer = await import("./fixtures/consumer");
    expect(consumer.consumed()).toBe("mocked");
    reset();
    const restored = await import("./fixtures/consumer");
    expect(restored.consumed()).toBe("real");
  });

  test("explicit-extension registration keys the same real path as transitive importers", async () => {
    // Mocking "./fixtures/dep.ts" (with extension) must intercept a consumer
    // that imports "./dep" (extensionless) — both forms normalize to dep.ts.
    const reset = await bunMockModule(
      "./fixtures/dep.ts",
      () => ({ depValue: () => "mocked-ext" }),
      import.meta.dir,
    );
    const consumer = await import("./fixtures/consumer");
    expect(consumer.consumed()).toBe("mocked-ext");
    reset();
    const restored = await import("./fixtures/consumer");
    expect(restored.consumed()).toBe("real");
  });

  test("mock registers against a directory index file (barrel style)", async () => {
    const reset = await bunMockModule(
      "./fixtures/index-dep",
      () => ({ depValue: () => "mocked-index" }),
      import.meta.dir,
    );
    const mod: any = await import("./fixtures/index-dep");
    expect(mod.depValue()).toBe("mocked-index");
    reset();
    const restored: any = await import("./fixtures/index-dep");
    expect(restored.depValue()).toBe("real");
  });
});

// --- Restore after re-mocking ---
// Mocking a module that is already mocked must not save the mock as the
// "original": every reset has to bring back the real module.
describe("bunMockModule — re-mocking", () => {
  test("reset restores the real module even after a second mock", async () => {
    const resetFirst = await bunMockModule(
      "./fixtures/nested-dep",
      () => ({ depValue: () => "first" }),
      import.meta.dir,
    );
    const resetSecond = await bunMockModule(
      "./fixtures/nested-dep",
      () => ({ depValue: () => "second" }),
      import.meta.dir,
    );
    const mocked: any = await import("./fixtures/nested-dep");
    expect(mocked.depValue()).toBe("second");

    resetSecond();
    resetFirst();
    const restored: any = await import("./fixtures/nested-dep");
    expect(restored.depValue()).toBe("real");
  });
});
