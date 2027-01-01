/** INFO: Renders global and per-command help. `getHelp` is the entry point for both formats. */

import { z } from "zod";
import * as c from "./colors";
import { padName, padVisible, flagPad, Lines, DEFAULT_COL_NAME_WIDTH } from "./formatter";
import { schemaToCliOptions, buildKeyMap } from "./zod-cli";
import { DEFAULT_GLOBAL_FLAGS, optionFlags } from "./validator";
import type { CLICommand, HelpConfig, Option, GetHelpOptions } from "./types";

/**
 * INFO: Options and positionals to show for a command. Options come only from its `inputSchema`, and
 * explicit `positionals` win because they can describe sub-commands, which a schema cannot.
 *
 * REASON: `globalOptions` is needed because the parser ignores an alias that is a global flag, so
 * help must not list it.
 */
function cliSurface(cmd: CLICommand, globalOptions: Option[] = []): { options: Option[]; positionals: Option[] } {
  const explicitPositionals = cmd.positionals ?? [];
  if (!(cmd.inputSchema instanceof z.ZodObject)) {
    return { options: [], positionals: explicitPositionals };
  }

  const derived = schemaToCliOptions(
    cmd.inputSchema as z.ZodObject<Record<string, z.ZodType>>,
    buildKeyMap(cmd.positionalKeys, cmd.keyMap),
    [...DEFAULT_GLOBAL_FLAGS, ...optionFlags(globalOptions)],
  );
  return {
    options: derived.options,
    positionals: explicitPositionals.length > 0
      ? explicitPositionals
      : derived.positionals,
  };
}

/** INFO: Line format is `<name>   description`. */
function renderPositional(pos: Option, indent: string): string {
  const name = c.arg(`<${pos.flag}>`);
  const pad = flagPad(pos.flag.length + 2, false);
  return `${indent}${name}${pad}${c.dim(pos.desc)}`;
}

/** INFO: Line format is `--config <file>   Path to configuration file`. */
function renderOption(opt: Option, compact: boolean): string {
  const flag = `${c.opt(opt.flag)}${opt.arg ? " " + c.arg(opt.arg) : ""}`;
  const flagWidth = opt.flag.length + (opt.arg ? 1 + opt.arg.length : 0);
  const pad = flagPad(flagWidth, compact);
  return `    ${flag}${pad}${c.dim(opt.desc)}`;
}

/**
 * INFO: Entry for a command list. Compact gives one line with the name and summary; otherwise the
 * positionals and options follow on their own lines.
 */
export function renderCLICommand(
  cmd: CLICommand,
  colNameWidth: number = DEFAULT_COL_NAME_WIDTH,
  compact: boolean = true,
): string {
  const nameCol = c.cmd(padName(cmd.name ?? "", colNameWidth));

  if (compact) {
    return `  ${nameCol}${c.dim(cmd.summary ?? "")}`;
  }

  const { options, positionals } = cliSurface(cmd);
  const lines = new Lines();
  lines.push(`  ${nameCol}${c.dim(cmd.summary ?? "")}`);
  for (const pos of positionals) {
    lines.push(renderPositional(pos, "    "));
  }
  for (const opt of options) {
    lines.push(renderOption(opt, false));
  }
  return lines.flush();
}

/** INFO: Global help: usage, commands, global options, examples and footer, in that order. */
function generateHelp(config: HelpConfig): string {
  const {
    cliName,
    tagline,
    commands,
    globalOptions,
    globalExamples,
    footer,
    colNameWidth,
  } = config;

  const sorted = config.sorted !== false;
  const cmds = sorted
    ? [...commands].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
    : commands;

  // REASON: The column fits the longest name plus a 2-character gap, so a long name never runs into
  // its summary.
  const nameWidth =
    colNameWidth ??
    Math.max(
      DEFAULT_COL_NAME_WIDTH,
      ...cmds.map((cmd) => (cmd.name ?? "").length + 2),
    );

  const out = new Lines();

  out.push("");
  out.push(`${c.bold(cliName)} ${c.dim(`— ${tagline}`)}`);
  out.push("");

  out.push(`${c.header("Usage:")}  ${c.cmd(cliName)} ${c.arg("<command>")} ${c.dim("[options]")}`);
  out.push("");

  out.push(`${c.header("Commands:")}`);
  for (const cmd of cmds) {
    out.push(renderCLICommand(cmd, nameWidth, true));
  }

  if (globalOptions && globalOptions.length > 0) {
    out.push("");
    out.push(`${c.header("Global Options:")}`);
    for (const opt of globalOptions) {
      out.push(renderOption(opt, true));
    }
  }

  if (globalExamples && globalExamples.length > 0) {
    out.push("");
    out.push(`${c.header("Examples:")}`);
    for (const ex of globalExamples) {
      out.push(`  ${c.example(ex)}`);
    }
  }

  if (footer) {
    out.push("");
    out.push(c.dim(footer));
  }

  out.push("");
  out.push(c.dim(`Run `) + c.cmd(`${cliName} <command> --help`) + c.dim(` for more information about a command.`));
  out.push("");

  return out.flush();
}

/**
 * INFO: Help for one command: usage, arguments, routes, options and examples, in that order.
 *
 * @param globalOptions  Listed after the command's own options.
 */
function generateCommandHelp(
  cliName: string,
  command: CLICommand,
  globalOptions?: Option[],
): string {
  const { options, positionals } = cliSurface(command, globalOptions);
  const out = new Lines();
  out.push("");
  out.push(`${c.bold(`${cliName} ${command.name}`)} ${c.dim(`— ${command.summary ?? ""}`)}`);
  out.push("");

  if (command.usage && command.usage.length > 0) {
    const [first, ...rest] = command.usage;
    out.push(`${c.header("Usage:")}  ${c.cmd(first!)}`);
    for (const line of rest) out.push(`        ${c.cmd(line)}`);
  } else {
    const posSlots = positionals
      .map((pos) => c.arg(`<${pos.flag}>`))
      .join(" ");
    const usageParts = [c.cmd(cliName), c.cmd(command.name ?? ""), posSlots, c.dim("[options]")];
    out.push(`${c.header("Usage:")}  ${usageParts.filter(Boolean).join(" ")}`);
  }
  out.push("");

  if (positionals.length > 0) {
    out.push(`${c.header("Arguments:")}`);
    for (const pos of positionals) {
      out.push(renderPositional(pos, "    "));
    }
    out.push("");
  }

  const routes = Object.entries(command.routes ?? {});
  if (routes.length > 0) {
    out.push(`${c.header("Routes:")}`);
    for (const [word, target] of routes) {
      out.push(`  ${c.cmd(`${cliName} ${command.name} ${word}`)}  ${c.dim(`→ ${cliName} ${target}`)}`);
    }
    out.push("");
  }

  // REASON: A command's own option wins over a global one, so a global option is skipped when all of
  // its flags are already listed, such as `--json` for a command with a `json` field.
  const hasOwnOptions = options.length > 0;
  const hasGlobalOptions = globalOptions && globalOptions.length > 0;

  if (hasOwnOptions || hasGlobalOptions) {
    const seen = new Set<string>();

    out.push(`${c.header("Options:")}`);
    for (const opt of options) {
      out.push(renderOption(opt, false));
      for (const t of optionFlags([opt])) seen.add(t);
    }
    if (hasGlobalOptions) {
      for (const opt of globalOptions!) {
        const tokens = optionFlags([opt]);
        if (tokens.every((t) => seen.has(t))) continue;
        out.push(renderOption(opt, false));
        for (const t of tokens) seen.add(t);
      }
    }
    if (!seen.has("--help")) {
      out.push(renderOption({ flag: "--help, -h", desc: "Show this help message" }, false));
    }
    out.push("");
    out.push("");
  }

  if (command.examples && command.examples.length > 0) {
    out.push(`${c.header("Examples:")}`);
    for (const ex of command.examples) {
      out.push(`  ${c.example(ex)}`);
    }
    out.push("");
  }

  return out.flush();
}

/**
 * INFO: Renders a titled command list, for help grouped by category.
 *
 * @param heading   Section title, e.g. `"Navigation Commands:"`.
 * @param colWidth  Width of the command column in characters.
 */
export function renderSection(
  heading: string,
  entries: { cmd: string; args?: string; desc: string }[],
  colWidth: number = DEFAULT_COL_NAME_WIDTH,
): string {
  const lines = new Lines();
  lines.push(`${c.header(heading)}`);
  for (const entry of entries) {
    const cmdText = c.cmd(entry.cmd);
    const argsText = entry.args ? ` ${c.arg(entry.args)}` : "";
    const col = padVisible(`${cmdText}${argsText}`, colWidth);
    lines.push(`  ${col}  ${c.dim(entry.desc)}`);
  }
  return lines.flush();
}

function commandToJSON(
  cmd: CLICommand,
  globalOptions?: Option[],
) {
  const { options, positionals } = cliSurface(cmd, globalOptions);

  const obj: Record<string, unknown> = {
    name: cmd.name,
    summary: cmd.summary ?? cmd.description ?? "",
  };

  if (cmd.aliases && cmd.aliases.length > 0) {
    obj.aliases = cmd.aliases;
  }
  if (options.length > 0) {
    obj.options = options;
  }
  if (positionals.length > 0) {
    obj.positionals = positionals;
  }
  if (cmd.routes && Object.keys(cmd.routes).length > 0) {
    obj.routes = cmd.routes;
  }
  if (cmd.usage && cmd.usage.length > 0) {
    obj.usage = cmd.usage;
  }
  if (cmd.examples && cmd.examples.length > 0) {
    obj.examples = cmd.examples;
  }

  return obj;
}

function getHelpJSON(options: GetHelpOptions): string {
  const { cliName, command, commands, globalOptions, globalExamples, sorted } = options;

  if (command) {
    const cmd = commands.find((c) => c.name === command);
    if (!cmd) {
      return JSON.stringify({ error: `Unknown command: "${command}"` }, null, 2);
    }
    return JSON.stringify({
      cliName,
      command: commandToJSON(cmd, globalOptions),
    }, null, 2);
  }

  const list = sorted !== false
    ? [...commands].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
    : commands;

  const payload: Record<string, unknown> = {
    cliName,
    commands: list.map((cmd) => commandToJSON(cmd, globalOptions)),
  };

  if (globalExamples?.length) {
    payload.globalExamples = globalExamples;
  }
  if (globalOptions && globalOptions.length > 0) {
    payload.globalOptions = globalOptions;
  }

  return JSON.stringify(payload, null, 2);
}

/**
 * INFO: Renders help for one command when `command` is set, and global help otherwise. An unknown
 * command gives an error message in the chosen format instead of throwing.
 *
 * @example
 * ```ts
 * getHelp({ cliName: "my-cli", commands });
 * getHelp({ cliName: "my-cli", commands, command: "open", format: "json" });
 * ```
 */
export function getHelp(options: GetHelpOptions): string {
  const { command, format = "human" } = options;

  if (format === "json") {
    return getHelpJSON(options);
  }

  if (command) {
    const cmd = options.commands.find((c) => c.name === command);
    if (!cmd) return `Unknown command: "${command}"\n`;
    return generateCommandHelp(options.cliName, cmd, options.globalOptions);
  }

  return generateHelp({
    cliName: options.cliName,
    tagline: options.tagline ?? "",
    commands: options.commands,
    sorted: options.sorted,
    globalOptions: options.globalOptions,
    globalExamples: options.globalExamples,
    footer: options.footer,
    colNameWidth: options.colNameWidth,
  });
}
