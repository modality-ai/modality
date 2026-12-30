/**
 * INFO: `skills` lists the CLI's Counter methods, or prints the named method's text. Argv goes to
 * Counter unchanged, so there is no schema. The runner registers it when `methodsDir` is set.
 */
import { existsSync, statSync } from "node:fs";

import type { CLICommand } from "../../help/types";
import { markRawArgv } from "../internal";

// REASON: A type-only import keeps this command free of runtime coupling to `skill`.
import type { CounterImporter } from "./skill";

export interface SkillsCommandOptions {
  /** INFO: Command name in help and dispatch; defaults to `"skills"`. */
  name?: string;
  /** INFO: Binary name used in help and generated examples; defaults to `"<cli>"`. */
  cliName?: string;
  /** INFO: Absolute path to the CLI's Counter `methods/` directory. */
  methodsDir: string;
  /** INFO: Loader for the package; defaults to a dynamic `import()` of it. */
  importCounter?: CounterImporter;
}

/**
 * REASON: A failed `@modality-counter/core` load is reported as a plain error instead of an
 * unhandled import rejection.
 */
export function createSkillsCommand(options: SkillsCommandOptions): CLICommand {
  const {
    name = "skills",
    cliName = "<cli>",
    methodsDir,
    importCounter = () => import("@modality-counter/core"),
  } = options;

  return markRawArgv({
    name,
    // REASON: The help generator renders this in the command index, so it stays on one line.
    description: "List the skills (Counter methods) available to this CLI",
    usage: [
      `${cliName} ${name}${" ".repeat(20)}(list available methods)`,
      `${cliName} ${name} <method-name> [--<param> <value>...]`,
      "",
      "With no method named, lists every method. A named method prints its raw skill text.",
    ],
    examples: [`${cliName} ${name}`, `${cliName} ${name} create-trade-plan`],
    async execute(args: string[]): Promise<void> {
      let counter: typeof import("@modality-counter/core");
      try {
        counter = await importCounter();
      } catch {
        process.exitCode = 1;
        console.error(
          `${name} could not load the "@modality-counter/core" package. Reinstall dependencies to fix this command.`,
        );
        return;
      }

      // REASON: Counter's CLI calls `process.exit(1)` on a missing methods directory, which would
      // kill an embedding host or a test run. The stat check also stops a stray file at that path.
      if (!existsSync(methodsDir) || !statSync(methodsDir).isDirectory()) {
        process.exitCode = 1;
        console.error(`${cliName} ${name}: methods directory not found: ${methodsDir}`);
        return;
      }

      // REASON: Counter lists the methods when argv is empty and prints the named one otherwise, so
      // forwarding argv keeps a single source for the list's formatting.
      return counter.toCounterCLI(methodsDir, { cliName, command: name })(args);
    },
  });
}
