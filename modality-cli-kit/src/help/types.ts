import type { z } from "zod";
import type { AITool } from "modality-mcp-kit";

export interface Option {
  /** INFO: Includes the dashes, e.g. `"--config"`; a positional uses its bare name, e.g. `"symbol"`. */
  flag: string;
  /** INFO: Value placeholder shown in help, e.g. `"<file>"` or `"<N>"`. */
  arg?: string;
  desc: string;
  /**
   * INFO: Value type used to parse the argument. It defaults to `"string"` when `arg` is set and to
   * `"boolean"` otherwise; `"number"` coerces the text, and `"enum"` needs `enumValues`.
   */
  type?: "string" | "boolean" | "number" | "enum";
  /** INFO: Allowed values, read only when `type` is `"enum"`. */
  enumValues?: string[];
  /** INFO: When true, the inferred Zod schema is not wrapped in `.optional()`. */
  required?: boolean;
}

/** INFO: Controls how one schema key maps to the CLI; it is the value type of `CLICommand.keyMap`. */
export interface KeyOverride {
  /**
   * INFO: Flag shown in help instead of the derived one, e.g. `"--out"` or `"-o"`. The parser
   * accepts it, and still accepts the name derived from the schema key. A name already taken by
   * another flag is ignored, as with `aliases`.
   */
  flag?: string;
  /**
   * INFO: Extra names for the flag, with or without dashes: `["f", "path"]` adds `-f` and `--path`.
   * A name already taken by another flag is ignored, with a warning on stderr.
   */
  aliases?: string[];
  /** INFO: Value placeholder shown in help, e.g. `"<file>"`. */
  arg?: string;
  /** INFO: Zero-based index that makes this field a positional argument. */
  position?: number;
  /**
   * INFO: When true, the field is left out of help and rejected as an unknown flag. The CLI cannot
   * supply a hidden field, so code must fill in a required one.
   */
  hidden?: boolean;
}

/**
 * REASON: The Zod `inputSchema` is the only source of a command's flags, so help and validation
 * cannot disagree. A command without one has only the global flags, and can describe sub-commands
 * through `positionals` or `usage`.
 */
export interface CLICommand<
  TDeps = unknown,
  // REASON: `any` keeps typed commands assignable to the non-generic `CLICommand[]` registry API.
  TCreateArgs = any,
  TCreateResult = unknown,
> extends AITool<any, z.ZodType> {
  /** INFO: One line shown in the command index; `description` is used when it is omitted. */
  summary?: string;
  /** INFO: Positional arguments in order, shown in help and validated. */
  positionals?: Option[];
  /** INFO: Replaces the generated usage line, `cliName command [options]`. */
  usage?: string[];
  examples?: string[];
  /** INFO: `inputSchema` keys that are positional arguments, in order. */
  positionalKeys?: string[];
  /** INFO: CLI overrides by `inputSchema` key. */
  keyMap?: Record<string, KeyOverride>;
  /** INFO: Other names for the command itself; flag aliases go in `keyMap`. */
  aliases?: string[];
  /**
   * INFO: First-word routes to other commands: `{ config: "project-config" }` makes
   * `cli project config get po` run `cli project-config get po`. Only an exact match on the first
   * token counts, so a flag or any later word still reaches this command.
   */
  routes?: Record<string, string>;
  // REASON: The dispatcher never calls `create`. Tests use it to inject dependencies, while
  // `execute` binds the default ones.
  create?(deps: TDeps): (args: TCreateArgs) => Promise<TCreateResult>;
}

/**
 * REASON: This repeats part of `OutputFormat` from the output module to avoid depending on that
 * module.
 */
export type HelpFormat = "human" | "json";

/** INFO: Options for `getHelp`, covering global and per-command help in either format. */
export interface GetHelpOptions {
  /** INFO: Binary name, e.g. `"my-cli"`. */
  cliName: string;
  /** INFO: One line shown only in global help in human format. */
  tagline?: string;
  commands: CLICommand[];
  /** INFO: Defaults to `"human"`. */
  format?: HelpFormat;
  /** INFO: Name of the command to document; global help is shown when it is omitted. */
  command?: string;
  /** INFO: Defaults to true, which sorts commands; false keeps their insertion order. */
  sorted?: boolean;
  globalOptions?: Option[];
  /** INFO: Shown at the bottom of help. */
  globalExamples?: string[];
  /** INFO: Closing text, e.g. `"Set NO_COLOR=1 to disable colors"`. */
  footer?: string;
  /** INFO: Width of the command-name column in characters, used only in human format. */
  colNameWidth?: number;
}

/** INFO: Configuration for the global help page. */
export interface HelpConfig {
  /** INFO: Binary name, e.g. `"my-cli"`. */
  cliName: string;
  /** INFO: One line shown at the top, e.g. `"Taiwan stock & TX futures CLI toolkit"`. */
  tagline: string;
  commands: CLICommand[];
  /** INFO: Defaults to true, which sorts commands; false keeps their insertion order. */
  sorted?: boolean;
  /** INFO: Shown at the bottom of help. */
  globalOptions?: Option[];
  /** INFO: Shown at the bottom of help. */
  globalExamples?: string[];
  /** INFO: Closing text, e.g. `"Set NO_COLOR=1 to disable colors"`. */
  footer?: string;
  /**
   * INFO: Width of the command-name column in characters. Defaults to the longest command name plus
   * 2, and at least 16.
   */
  colNameWidth?: number;
  /** INFO: Width of the flag column in compact mode, in characters. Defaults to 22. */
  flagWidthCompact?: number;
  /** INFO: Width of the flag column in detailed mode, in characters. Defaults to 24. */
  flagWidthDetailed?: number;
}
