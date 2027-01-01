/**
 * INFO: The CLI runner resolves, validates and dispatches argv against a `CommandRegistry`. A
 * consuming package supplies its commands and config, then calls `process.exit(await cli.run())`.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { createCliRunner } from "modality-cli-kit";
 * import { registry } from "./scripts/commands-index";
 *
 * export const cli = createCliRunner({
 *   cliName: "my-cli",
 *   tagline: "My toolkit",
 *   version: "1.2.3",
 *   registry,
 *   skipFields: ["json"],
 *   onEmpty: () => { console.log("no command given"); return 0; },
 * });
 *
 * process.exit(await cli.run());
 * ```
 */
import type { AITool } from "modality-mcp-kit";
import type { z } from "zod";
import { createTracer, type Tracer } from "./trace";
import type { CLICommand, KeyOverride } from "../help/types";
import { validateCLICommandArgs } from "../help/zod-cli";
import type { GlobalOptionName } from "./globalOptions";
import { FORMAT_FLAG, resolveRunnerCli } from "./resolveRunnerCli";
import {
  formatHuman,
  formatJSON,
  formatJSONL,
  resolveOutputFormatFromEnv,
  withGlobalFlags,
  type CLIResult,
  type OutputFormat,
} from "../output/output";
import type { CommandRegistry } from "./registry";
import type { DefaultCommandName } from "../defaultCommands";
import { helpSchemaLoader, takesRawArgv } from "../defaultCommands/internal";
import { getHelp } from "../help/generator";
import { loadProjectEnv } from "./loadProjectEnv";
import { plainArgs } from "../ui/strip-ansi";

/**
 * REASON: Command results and errors are data and stay plain. Help keeps its ANSI styling because
 * `help/colors.ts` already decides on color from TTY and NO_COLOR.
 */
function renderLog(...args: unknown[]): void {
  console.log(...plainArgs(args));
}

function renderError(...args: unknown[]): void {
  console.error(...plainArgs(args));
}

function renderHelp(text: string): void {
  console.log(text);
}

export interface CliRunnerOptions {
  /** INFO: Binary name shown in help and usage lines. */
  cliName: string;
  /** INFO: One-line tagline shown at the top of global help. */
  tagline: string;
  /**
   * INFO: Version printed by `--version` and `-v`, usually from the consuming `package.json`. When
   * it is omitted or empty, the flag reports that no version is configured.
   */
  version?: string;
  registry: CommandRegistry;
  /**
   * REASON: The `AITool` entry point that the MCP server also exposes. The runner dispatches
   * through `aiTool.execute({ command, ...args })` so CLI runs and MCP calls share one path;
   * without it, commands run directly.
   */
  aiTool?: AITool;
  /**
   * INFO: Global flags added to the runner's defaults and shown in the help footer. Every command
   * accepts them and the environment may inject them. A key that matches a default overrides it.
   */
  globalOptionsSchema?: z.ZodObject<Record<string, z.ZodType>>;
  /**
   * INFO: Per-field overrides for flags from `globalOptionsSchema`. Help shows `--cdp <cdp>` by
   * default, and `--cdp <url>` with `{ cdp: { arg: "<url>" } }`.
   */
  globalOptionsKeyMap?: Record<string, KeyOverride>;
  /** INFO: Schema keys shared by all commands, kept out of per-command options. */
  skipFields?: string[];
  /**
   * INFO: Example invocations shown at the bottom of global help, such as `["my-cli open
   * https://example.com"]`. The section is left out when this is omitted.
   */
  globalExamples?: string[];
  /**
   * INFO: Replaces the default footer, which names the CLI's format flags and their environment
   * variables. A custom footer must repeat anything from it that readers still need.
   */
  footer?: string;
  /**
   * INFO: Runs when argv is empty and returns the exit code. When omitted, the runner calls
   * `aiTool.execute({})` and returns 0, or prints global help and returns 1 if there is no
   * `aiTool`.
   */
  onEmpty?: () => number | Promise<number>;
  /**
   * INFO: Disables default commands (`merge`, plus `skill` and `skills` when `methodsDir` is set):
   * `true` drops all, `["merge"]` drops the named ones. A registry command with the same name
   * already wins without this.
   */
  withoutDefaultCommand?: boolean | DefaultCommandName[];
  /**
   * INFO: Absolute path to this CLI's Counter `methods/` tree. It registers the `skill` and `skills`
   * default commands, which print a method's unstyled text and list the methods; without it, neither
   * command exists.
   */
  methodsDir?: string;
  /**
   * INFO: Path to the default `SKILL.mdx` or `SKILL.md` for a bare `skill`; it needs `methodsDir`.
   * The file's named method runs, or the file is printed if it names none. When omitted,
   * `methodsDir/../src/SKILL.mdx` is tried, then methods are listed.
   */
  defaultSkillPath?: string;
  /**
   * INFO: Removes default global options such as `json`, `human` and `no-cache`: `true` drops all,
   * `["human"]` drops the named ones. To change an option, redeclare its key in
   * `globalOptionsSchema`.
   */
  withoutDefaultGlobalOption?: boolean | GlobalOptionName[];
  /**
   * INFO: Project `.env` loaded before dispatch: a path pins one, `false` loads none, and by
   * default the nearest one from the entry script up to the project root is used. Variables already
   * in the environment win.
   */
  envFile?: string | false;
}

/** INFO: Returns the tokens before the `--` terminator; everything after it is positional. */
function flagTokens(argv: string[]): string[] {
  const terminator = argv.indexOf("--");
  return terminator === -1 ? argv : argv.slice(0, terminator);
}

/**
 * INFO: `--jsonl` is a legacy alias missing from the default global flags. It selects a format
 * here, but command validation rejects it unless the CLI declares `jsonl` in `globalOptionsSchema`.
 */
function detectFormat(flags: string[]): OutputFormat {
  if (flags.includes("--jsonl")) return "jsonl";
  if (flags.includes("--json")) return "json";
  return "human";
}

/**
 * REASON: Only a globally declared `human` selects the format; otherwise a command's own `--human`
 * flag would hijack the renderer.
 */
function humanIsFormatFlag(globalFlags: Set<string>): boolean {
  return globalFlags.has(FORMAT_FLAG.human);
}

/**
 * REASON: Handlers read their own `--json` or `--human` flag, so the environment default is
 * injected into argv to keep them and the renderer in step. Only globally declared flags are
 * injected, because validation would reject any other.
 */
function applyEnvFormat(
  argv: string[],
  envFormat: OutputFormat | undefined,
  globalFlags: Set<string>
): string[] {
  if (!envFormat || argv.length === 0) return argv;
  // INFO: A `--json` after the `--` terminator is a positional, not an explicit flag.
  const flags = flagTokens(argv);
  if (flags.includes("--json") || flags.includes("--jsonl")) return argv;
  if (humanIsFormatFlag(globalFlags) && flags.includes("--human")) return argv;

  const flag = FORMAT_FLAG[envFormat];
  if (!globalFlags.has(flag)) return argv;

  // REASON: Tokens after the `--` terminator are positionals, so the flag is inserted before it.
  const terminator = argv.indexOf("--");
  if (terminator === -1) return [...argv, `--${flag}`];
  return [...argv.slice(0, terminator), `--${flag}`, ...argv.slice(terminator)];
}

/**
 * INFO: Renders every result shape: strings verbatim, `CLIResult` envelopes through the `output.ts`
 * formatters, other objects as JSON, and nothing for null or undefined. Human-mode failures go to
 * stderr; JSON and JSONL always go to stdout.
 */
function renderCliResult(result: unknown, format: OutputFormat): void {
  if (result === undefined || result === null) return;

  // REASON: Machine formats are data. Stripping a literal `\e[…]` payload would treat it as an
  // escape sequence and delete it, so only human text is stripped.
  const write =
    format === "json" || format === "jsonl"
      ? (text: string) => console.log(text)
      : renderLog;

  if (typeof result === "string") {
    if (result.length > 0) write(result);
    return;
  }

  if (typeof result === "object" && "success" in result) {
    const envelope = result as CLIResult;
    const text =
      format === "json"
        ? formatJSON(envelope, { pretty: true })
        : format === "jsonl"
          ? formatJSONL(envelope)
          : formatHuman(envelope);
    if (text.length === 0) return;
    if (format === "human" && envelope.success === false) renderError(text);
    else write(text);
    return;
  }

  // INFO: Objects without an envelope print on one line in machine modes and indented in human
  // mode.
  write(JSON.stringify(result, null, format === "human" ? 2 : undefined));
}

export interface CliRunner {
  /** INFO: Parses argv, dispatches, and resolves to a process exit code. */
  run(argv?: string[]): Promise<number>;
  /** INFO: Renders help for one command by name or alias, or global help when omitted. */
  getHelp(command?: string): string;
  /** INFO: Names of the commands the runner registers by default, such as `skill` and `merge`. */
  defaultCommandNames: string[];
}

export function createCliRunner(options: CliRunnerOptions): CliRunner {
  const {
    cliName,
    tagline,
    version,
    registry: suppliedRegistry,
    aiTool,
    globalOptionsSchema: suppliedGlobalOptions,
    globalOptionsKeyMap,
    skipFields,
    globalExamples,
    footer: suppliedFooter,
    onEmpty,
    withoutDefaultCommand,
    withoutDefaultGlobalOption,
    methodsDir,
    envFile,
  } = options;

  // REASON: The root `getHelp` uses the same resolved config, so both render identical help.
  const { cli, registry, defaults, globalOptionsSchema } = resolveRunnerCli(options);
  const defaultNames = new Set(defaults.map((cmd) => cmd.name!));

  // REASON: The environment can only inject globally declared flags, and command validation gets
  // the same list so an injected flag is never rejected.
  const globalFlags = new Set(Object.keys(globalOptionsSchema.shape));
  // REASON: The shared validator skips short flags, and `parseCliArgs` reads `-v` and `--v` as the
  // same key, so forwarding the long form also accepts the short one.
  const globalFlagTokens = [...globalFlags].map((key) => `--${key}`);

  /**
   * REASON: Some flags are named by a package that loads slowly, so they are added here, when the
   * help is shown. Without that package the help still lists the command's other flags.
   */
  async function rawCommandHelp(command: CLICommand, name: string): Promise<string> {
    const schema = await helpSchemaLoader(command)?.().catch(() => undefined);
    if (!schema) return cli.getHelp(name);
    const commands = cli.commands.map((cmd) =>
      cmd.name === name ? { ...cmd, inputSchema: withGlobalFlags(schema) } : cmd
    );
    return getHelp({ ...cli.helpConfig, commands, command: name, format: "human" });
  }

  /**
   * REASON: A raw-argv command's valid flags depend on the Counter method it names, so no static
   * schema fits. The runner answers `<cmd> --help`; once a non-flag token leads, the command owns
   * the rest, including `--help`.
   */
  async function runRawArgs(
    command: CLICommand,
    rest: string[],
    resolvedName: string,
    renderResult: (result: unknown) => void,
    trace: Tracer
  ): Promise<number> {
    const first = rest[0];
    const commandOwnsFlags = first !== undefined && !first.startsWith("-");
    if (!commandOwnsFlags && (rest.includes("--help") || rest.includes("-h"))) {
      renderHelp(await rawCommandHelp(command, resolvedName));
      return 0;
    }

    // REASON: The command reports failure through `process.exitCode`, so it is cleared to keep a
    // failed run from affecting later ones. Bun ignores `process.exitCode = undefined`, so the
    // reset uses a number.
    process.exitCode = 0;

    // REASON: Global flags belong to the runner. Left in, `--human` or `--no-cache` would fail the
    // command's param validation or reach Counter as a method parameter.
    const commandArgs = rest.filter(
      (token) => !globalFlagTokens.includes(token)
    );
    trace.step("forwarded args", commandArgs);
    const result = await (
      command.execute as (args: string[]) => Promise<unknown>
    )(commandArgs);
    renderResult(result);
    return Number(process.exitCode);
  }

  /**
   * INFO: Resolves, validates and dispatches argv. `run` wraps it and handles anything it throws.
   */
  async function dispatch(rawArgv: string[], trace: Tracer): Promise<number> {
    trace.step("argv", rawArgv);

    const envFormat = resolveOutputFormatFromEnv(
      cliName,
      process.env,
      (message) => renderError(message)
    );
    const argv = applyEnvFormat(rawArgv, envFormat, globalFlags);
    if (envFormat !== undefined) trace.step("env output format", envFormat);

    // REASON: An explicit flag beats the environment, so it is read from `rawArgv`, where nothing
    // is injected. The environment sets the format only if its flag is global, or the handler and
    // renderer would disagree; `human` needs no flag.
    const flags = flagTokens(rawArgv);
    const hasExplicitFormat =
      flags.includes("--json") ||
      flags.includes("--jsonl") ||
      (humanIsFormatFlag(globalFlags) && flags.includes("--human"));
    const envApplies =
      envFormat === "human" ||
      (envFormat !== undefined && globalFlags.has(FORMAT_FLAG[envFormat]));
    const format = hasExplicitFormat
      ? detectFormat(flags)
      : envApplies
        ? (envFormat ?? "human")
        : "human";

    trace.step("output format", format);

    const renderResult = (result: unknown) => renderCliResult(result, format);
    const [name, ...rest] = argv;

    if (!name) {
      trace.step(
        "no command",
        onEmpty ? "onEmpty" : aiTool ? "aiTool.execute({})" : "global help"
      );
      if (onEmpty) return onEmpty();
      // INFO: Without `onEmpty`, the `aiTool` handles an empty invocation and should return global
      // help.
      if (aiTool) {
        const result = await aiTool.execute({});
        if (result !== undefined) renderResult(result);
        return 0;
      }
      renderHelp(cli.getHelp());
      return 1;
    }
    if (name === "--help" || name === "-h") {
      trace.step("dispatch", "global help");
      renderHelp(cli.getHelp());
      return 0;
    }
    if (name === "--version" || name === "-v") {
      trace.step("dispatch", "version");
      // INFO: The consuming package supplies the version, so a missing one is reported plainly.
      renderLog(
        version
          ? `${cliName} v${version}`
          : `${cliName} (version not configured)`
      );
      return 0;
    }

    // INFO: Users may type a prefix, such as `sig` for `signals`. `CommandRegistry.resolve`
    // documents which command wins when several share it.
    const resolution = registry.resolve(name, { prefix: true });
    if (!resolution.found) {
      // REASON: Tracing exists partly to explain a wrongly resolved command, so a failed resolution
      // is traced before the error is printed.
      trace.step(
        "resolution failed",
        resolution.reason === "ambiguous"
          ? `${name} is ambiguous: ${resolution.candidates.join(", ")}`
          : `${name} is unknown`
      );
      if (resolution.reason === "ambiguous") {
        const quoted = resolution.candidates.map((c) => `"${c}"`).join(", ");
        renderError(`Ambiguous command: "${name}" — matches ${quoted}\n`);
      } else {
        renderError(`Unknown command: ${name}\n`);
      }
      renderHelp(cli.getHelp());
      return 1;
    }
    // REASON: Help, validation and dispatch use the resolved name so they agree when the user typed
    // a prefix or alias.
    const { command, name: resolvedName } = resolution;
    trace.step(
      "resolved command",
      resolvedName === name ? name : `${name} -> ${resolvedName}`
    );

    // REASON: Dispatching again from `rawArgv` injects the env format exactly once, and each hop
    // consumes a token, so a route cycle ends. `Object.hasOwn` keeps a word like `toString` from
    // matching the prototype.
    const word = rest[0];
    if (word !== undefined && command.routes && Object.hasOwn(command.routes, word)) {
      const target = command.routes[word]!;
      trace.step("route", `${resolvedName} ${word} -> ${target}`);
      // REASON: The lookup is exact because a target that is only a prefix would break once a
      // sibling command is added, and a typo would be reported as an unknown command the user never
      // typed.
      if (!registry.get(target)) {
        renderError(
          `Route "${resolvedName} ${word}" points to unknown command "${target}"\n`
        );
        return 1;
      }
      return dispatch([target, ...rawArgv.slice(2)], trace);
    }

    // REASON: A raw-argv command receives `rawArgv`, because an env-injected `--json` in `argv`
    // would arrive as one of its arguments.
    if (takesRawArgv(command)) {
      trace.step("dispatch", "raw argv (kit default command)");
      return runRawArgs(
        command,
        rawArgv.slice(1),
        resolvedName,
        renderResult,
        trace
      );
    }

    if (rest.includes("--help") || rest.includes("-h")) {
      trace.step("dispatch", `help for ${resolvedName}`);
      renderHelp(cli.getHelp(resolvedName));
      return 0;
    }

    // INFO: Unknown flags, missing required args and coercion failures are returned as warnings,
    // never thrown, so any warning means rejection.
    const { data, warnings } = validateCLICommandArgs(
      command,
      rest,
      globalFlagTokens
    );
    if (warnings.length > 0) {
      trace.step("validation rejected", warnings);
      for (const warning of warnings) renderError(warning);
      renderHelp(`\n${cli.getHelp(resolvedName)}`);
      return 1;
    }

    // REASON: The data has the command's schema keys, but its static type is unknown while
    // `execute` expects the schema type.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const args = data as any;
    trace.step("validated args", args);
    // REASON: Dispatching through `aiTool` keeps CLI runs identical to MCP calls. Default commands
    // run directly because the consuming package's `aiTool` does not know them.
    const viaAiTool = Boolean(aiTool) && !defaultNames.has(resolvedName);
    trace.step("dispatch", viaAiTool ? "aiTool.execute" : "command.execute");
    const result =
      viaAiTool && aiTool
        ? // REASON: `command` goes last so the resolved name wins over a same-named field in the args.
          await aiTool.execute({ ...args, command: resolvedName })
        : await command.execute(args);
    renderResult(result);
    const succeeded =
      result && typeof result === "object" && "success" in result
        ? (result as { success: boolean }).success !== false
        : true;
    return succeeded ? 0 : 1;
  }

  /**
   * REASON: A command that throws is usually reporting a usage problem, so only its message goes to
   * stderr and the exit code is 1. The stack trace is noise to users and is shown only with
   * `--trace`.
   */
  async function run(
    rawArgv: string[] = process.argv.slice(2)
  ): Promise<number> {
    // REASON: The project's values must be loaded before dispatch, because command handlers and the
    // environment-driven format both read them.
    loadProjectEnv({ envFile });

    // REASON: The tracer must exist before the first step and for the catch below. A `--trace`
    // after `--` is an argument, and a CLI that dropped the `trace` option has no such flag, so
    // neither enables it.
    const trace = createTracer(
      globalFlags.has("trace") && flagTokens(rawArgv).includes("--trace"),
      cliName
    );

    try {
      return await dispatch(rawArgv, trace);
    } catch (error) {
      renderError(error instanceof Error ? error.message : String(error));
      // REASON: The stack matters only to someone who is already tracing the run.
      if (trace.enabled && error instanceof Error && error.stack) {
        trace.step("stack", `\n${error.stack}`);
      }
      return 1;
    }
  }

  return { run, getHelp: cli.getHelp, defaultCommandNames: [...defaultNames] };
}
