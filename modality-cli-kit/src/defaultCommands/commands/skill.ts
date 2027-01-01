/**
 * INFO: `skill` prints a Counter method's text. A method's flags are declared in its own MDX, which
 * no static `inputSchema` can describe, so the runner passes raw argv and this command validates
 * it. The runner registers the command when `CliRunnerOptions.methodsDir` is set.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { bold, dim, example, header } from "../../help/colors";
import type { CLICommand } from "../../help/types";
import { stripYamlAnsi } from "../../ui/strip-ansi";
import { markRawArgv } from "../internal";
import {
  buildMethodParamsSchema,
  parseCounterParams,
  type MethodParameters,
} from "../lib/methodParams";

/**
 * REASON: Bun cannot un-mock a module, so a rejecting importer is the only way for a test to
 * exercise the failed-load path while `@modality-counter/core` is installed.
 */
export type CounterImporter = () => Promise<typeof import("@modality-counter/core")>;

export interface SkillCommandOptions {
  /** INFO: Command name in help and dispatch; defaults to `"skill"`. */
  name?: string;
  /** INFO: Binary name used in help and generated examples; defaults to `"<cli>"`. */
  cliName?: string;
  /** INFO: Absolute path to the CLI's Counter `methods/` directory. */
  methodsDir: string;
  /**
   * INFO: `SKILL.mdx` or `SKILL.md`, either extension tried. A bare `skill` runs the method named in
   * its frontmatter, or prints the file if it names none. A missing file is an error when this is
   * set; otherwise `methodsDir/../src/SKILL.mdx` is tried and then methods are listed.
   */
  defaultSkillPath?: string;
  /** INFO: Loader for the package; defaults to a dynamic `import()` of it. */
  importCounter?: CounterImporter;
  /**
   * INFO: Loader for the `@modality-counter/core/mdx` subpath; defaults to a dynamic `import()` of
   * it.
   */
  importMdx?: () => Promise<typeof import("@modality-counter/core/mdx")>;
}

/** REASON: Counter receives the kit's own palette so its help matches the rest of the CLI. */
const COLOR_FORMAT = { bold, dim, header, example };

type StdoutWrite = (
  chunk: string | Uint8Array,
  encoding?: unknown,
  callback?: unknown,
) => boolean;

// REASON: Counter writes straight to stdout, so the barrier is process-global. One shared baseline
// keeps overlapping renders from restoring a stale writer.
let barrierDepth = 0;
let baseLog: typeof console.log | undefined;
let baseError: typeof console.error | undefined;
let baseWrite: typeof process.stdout.write | undefined;

const cleanArg = (arg: unknown): unknown =>
  typeof arg === "string" ? stripYamlAnsi(arg) : arg;

/**
 * REASON: Counter writes skill text and listings straight to stdout, so escapes are stripped here.
 * Help is rendered outside this function to keep its styling. The original writers are restored
 * only after the last overlapping render finishes.
 */
async function withoutAnsi<T>(render: () => Promise<T>): Promise<T> {
  if (barrierDepth === 0) {
    baseLog = console.log;
    baseError = console.error;
    baseWrite = process.stdout.write;
    const write = baseWrite.bind(process.stdout) as StdoutWrite;

    console.log = (...args: unknown[]) => baseLog!(...args.map(cleanArg));
    console.error = (...args: unknown[]) => baseError!(...args.map(cleanArg));
    process.stdout.write = ((
      chunk: string | Uint8Array,
      encoding?: unknown,
      callback?: unknown,
    ) => {
      const clean = typeof chunk === "string" ? stripYamlAnsi(chunk) : chunk;
      // REASON: A callback in the second slot is a valid `write(str, cb)` call, so it stays there
      // instead of being shifted into the callback slot.
      return typeof encoding === "function"
        ? write(clean, encoding)
        : write(clean, encoding, callback);
    }) as typeof process.stdout.write;
  }
  barrierDepth++;

  try {
    return await render();
  } finally {
    barrierDepth--;
    if (barrierDepth === 0) {
      console.log = baseLog!;
      console.error = baseError!;
      process.stdout.write = baseWrite!;
      baseLog = baseError = baseWrite = undefined;
    }
  }
}

/**
 * INFO: Flags Counter strips before reading a method's params. The runner also strips `--json`; it
 * is listed so the command stays correct when executed without a runner.
 */
const COUNTER_OWNED_FLAGS = ["--help", "--json", "--refs"];

/**
 * REASON: workaround for Counter 3.0.5 advertising `--ref` but only loading references from
 * `--reference`; proper fix: make Counter read `--ref`, then remove this function.
 */
function toCounterArgs(args: string[], referenceArg: string): string[] {
  const flag = `--${referenceArg}`;
  return args.map((arg) =>
    arg === flag || arg.startsWith(`${flag}=`) ? `--reference${arg.slice(flag.length)}` : arg,
  );
}

/**
 * REASON: The command's own flags are declared so validation does not reject them as unknown. A
 * method that declares the same name wins the shape, but a method's own `refs` parameter never
 * arrives because Counter strips `--refs` first.
 */
const REFS_DESCRIPTION = "List the method's references";
const REFERENCE_DESCRIPTION = "Print one reference by name";

const commandParams = (referenceArg: string): MethodParameters => ({
  refs: { type: "boolean", description: REFS_DESCRIPTION },
  [referenceArg]: { type: "string", description: REFERENCE_DESCRIPTION },
});

/**
 * REASON: The help generator reads this schema to list the flags under Options. The runner never
 * validates against it; `validate` checks raw argv against the named method's parameters. Core owns
 * the name of the reference flag and takes about 80 ms to load, so that flag is added only when the
 * command's own help is shown.
 */
const SKILL_OPTIONS_SCHEMA = z.object({
  refs: z.boolean().optional().describe(REFS_DESCRIPTION),
});

/**
 * INFO: Reverses Counter's key convention for display: `dataset_snapshot` becomes
 * `--dataset-snapshot`.
 */
function asFlag(key: string): string {
  return `--${key.replace(/_/g, "-")}`;
}

/**
 * INFO: Tries the given path, then its `.md`/`.mdx` sibling. Returns `undefined` when neither can
 * be read, so a bad file never crashes the command with an `EISDIR` or `EACCES` stack trace.
 */
function readDefaultSkill(path: string): string | undefined {
  const candidates = path.endsWith(".mdx")
    ? [path, `${path.slice(0, -4)}.md`]
    : path.endsWith(".md")
      ? [path, `${path.slice(0, -3)}.mdx`]
      : [path];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
      // REASON: An absent or unreadable file, or a directory, falls through to the next spelling.
    }
  }
  return undefined;
}

// REASON: Printing the default skill file does not call Counter's loader, so the frontmatter name
// is read here instead of with Counter's own YAML reader.
function methodFromSkillText(text: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  return frontmatter?.match(/^name:\s*["']?\*?([A-Za-z0-9_-]+)["']?\s*$/m)?.[1];
}

/**
 * REASON: A rejected `CounterImporter` is reported as a plain error instead of an unhandled import
 * rejection, so the message shows how to fix it.
 */
export function createSkillCommand(options: SkillCommandOptions): CLICommand {
  const {
    name = "skill",
    cliName = "<cli>",
    methodsDir,
    defaultSkillPath,
    importCounter = () => import("@modality-counter/core"),
  } = options;

  /** INFO: Resolves to an error message, or `undefined` when the call may proceed. */
  async function validate(
    counter: typeof import("@modality-counter/core"),
    mdx: typeof import("@modality-counter/core/mdx"),
    method: string,
    args: string[],
  ): Promise<string | undefined> {
    let schema;
    let accepted: MethodParameters;
    try {
      const items = await counter.getAllCounterItems(["method"], methodsDir);
      const item = items.find((candidate) => candidate.id === method);
      // REASON: Counter reports unknown methods itself and lists the available ones; a second
      // message here could disagree with it.
      if (!item) return undefined;

      const declared: MethodParameters | undefined = (await mdx.readMdxYaml(item.filePath))?.method
        ?.usage?.parameters;
      accepted = { ...commandParams(counter.REFERENCE_CLI_ARG_NAME), ...declared };
      schema = buildMethodParamsSchema(accepted);
    } catch (error) {
      // REASON: An unreadable file or a bad parameters block is an authoring mistake in the
      // method's MDX, so the message names the method to show which file to fix.
      return `${cliName} ${name} ${method}: ${(error as Error).message}`;
    }

    const supplied = parseCounterParams(
      args.slice(1).filter((token) => !COUNTER_OWNED_FLAGS.includes(token)),
    );

    // REASON: `<cli> skill <method>` without parameters prints the method's text, which is the main
    // use. Requiring a method's parameters there would break it.
    if (Object.keys(supplied).length === 0) return undefined;

    const result = schema.safeParse(supplied);
    if (result.success) return undefined;

    const valid = Object.keys(accepted).map(asFlag).join(", ");
    const problems = result.error.issues.map((issue) => {
      // REASON: Zod narrows `unrecognized_keys` to carry the offending keys, so no cast is needed.
      if (issue.code === "unrecognized_keys") {
        return issue.keys
          .map((key) => `  ${asFlag(key)} — not a parameter of this method`)
          .join("\n");
      }
      const key = String(issue.path[0] ?? "?");
      // REASON: The schema's type message reads as a wrong value and would mislead for a missing
      // key, so a missing key gets its own message.
      const reason = key in supplied ? issue.message : "required, but not supplied";
      return `  ${asFlag(key)} — ${reason}`;
    });

    // INFO: `accepted` always contains the command's own parameters, so the list is never empty.
    return [
      `${cliName} ${name} ${method}: invalid parameters`,
      ...problems,
      `\nAccepted: ${valid}`,
    ].join("\n");
  }

  const loadHelpSchema = async () => {
    const { REFERENCE_CLI_ARG_NAME } = await importCounter();
    return SKILL_OPTIONS_SCHEMA.extend({
      [REFERENCE_CLI_ARG_NAME]: z.string().optional().describe(REFERENCE_DESCRIPTION),
    });
  };

  const command: CLICommand = {
    name,
    // REASON: The help generator renders this in the command index, so it stays on one line.
    description: "Print skill text for a Counter method",
    inputSchema: SKILL_OPTIONS_SCHEMA,
    usage: [
      `${cliName} ${name} <method-name> [--<param> <value>...]`,
      `${cliName} ${name} <method-name> --help`,
      `${cliName} ${name} <method-name> --refs`,
      defaultSkillPath === undefined
        ? `${cliName} ${name}${" ".repeat(20)}(print the default method's skill, or list available methods)`
        : `${cliName} ${name}${" ".repeat(20)}(print the default method's skill)`,
      "",
      "Parameters are declared by each method; run a method's --help to see them.",
    ],
    examples: [`${cliName} ${name} create-trade-plan`, `${cliName} ${name} <method> --help`],
    async execute(args: string[]): Promise<void> {
      let method = args[0]?.replace(/^\*/, "");
      let methodArgs = args;

      // INFO: A default skill file that names a method makes `skill` the same Counter call as
      // `skill <method>`; a file without a name is printed as is.
      if (method === undefined) {
        const skillPath = defaultSkillPath ?? join(dirname(methodsDir), "src", "SKILL.mdx");
        const contents = readDefaultSkill(skillPath);
        if (contents === undefined && defaultSkillPath !== undefined) {
          process.exitCode = 1;
          console.error(`${cliName} ${name}: default skill file not found: ${defaultSkillPath}`);
          return;
        }
        const derived = contents === undefined ? undefined : methodFromSkillText(contents);
        if (derived !== undefined) {
          method = derived;
          methodArgs = [derived, ...args];
        } else if (contents !== undefined) {
          // REASON: Counter ends a method's text with one newline, so the file's own trailing
          // newlines are removed to avoid doubling them.
          return withoutAnsi(async () => {
            console.log(contents.replace(/\n+$/, ""));
          });
        }
      }

      let counter: typeof import("@modality-counter/core");
      let mdx: typeof import("@modality-counter/core/mdx");
      try {
        counter = await importCounter();
        mdx = await (options.importMdx ?? (() => import("@modality-counter/core/mdx")))();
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

      const run = () =>
        withoutAnsi(() =>
          counter.toCounterCLI(methodsDir, { cliName, command: name })(
            toCounterArgs(methodArgs, counter.REFERENCE_CLI_ARG_NAME),
          ),
        );

      // INFO: A leading flag, or no method at all, goes to Counter, which answers with the method
      // list. There are no params to validate without a method.
      if (method === undefined || method.startsWith("-")) return run();

      // INFO: Counter renders per-method help, which does not need valid params.
      const showHelp = counter.toCounterCLIHelp(cliName, methodsDir, COLOR_FORMAT, name);
      if (await showHelp(methodArgs)) return;

      const problem = await validate(counter, mdx, method, methodArgs);
      if (problem !== undefined) {
        process.exitCode = 1;
        console.error(problem);
        return;
      }

      return run();
    },
  };
  return markRawArgv(command, loadHelpSchema);
}
