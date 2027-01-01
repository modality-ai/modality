/**
 * INFO: Turns AI tools, each with a name, description and Zod `inputSchema`, into CLI commands and
 * help. CLI details such as `positionalKeys`, `keyMap`, `aliases` and `examples` sit on each tool.
 *
 * @example
 * ```ts
 * const cli = buildCliFromTools(
 *   [
 *     {
 *       name: "click",
 *       description: "Click on an element",
 *       inputSchema: z.object({ selector: z.string().describe("CSS selector") }),
 *       positionalKeys: ["selector"],
 *     },
 *   ],
 *   { cliName: "my-cli", tagline: "My toolkit" },
 * );
 *
 * cli.getHelp("click");
 * cli.createFlagRejector()("click", ["--unknown"]); // ["Unknown flag --unknown"]
 * ```
 */
import { z } from "zod";
import type { Option, HelpConfig, CLICommand, KeyOverride } from "./types";
import { schemaToCliOptions, toKebab, buildKeyMap } from "./zod-cli";
import { getHelp } from "./generator";
import { buildFlagRejector } from "./validator";

/** INFO: The `HelpConfig` fields here are passed on to the help page unchanged. */
export interface BuildCliFromToolsOptions
  extends Omit<HelpConfig, "commands" | "globalOptions"> {
  /** INFO: Global flags, listed in their own section of help. Only the fields given here are listed. */
  globalOptionsSchema?: z.ZodObject<Record<string, z.ZodType>>;
  /**
   * INFO: Overrides for fields of `globalOptionsSchema`. Help shows `--cdp <cdp>` by default, and
   * `--cdp <url>` with `{ cdp: { arg: "<url>" } }`.
   */
  globalOptionsKeyMap?: Record<string, KeyOverride>;
  /** INFO: Schema keys to hide from the CLI for every tool, such as fields that all tools share. */
  skipFields?: string[];
}

export interface CliBuildResult {
  commands: CLICommand[];
  /** INFO: Maps each command alias to the command's name. */
  aliases: Record<string, string>;
  helpConfig: HelpConfig;
  /** INFO: Renders help for one command by name or alias, or global help when omitted. */
  getHelp: (command?: string) => string;
  /**
   * INFO: Returns a function that gives one warning per unknown flag.
   *
   * @param extraFlags  Global flags accepted in addition to the defaults, e.g. `["--format"]`.
   */
  createFlagRejector: (extraFlags?: string[]) => (name: string, args: string[]) => string[];
}

/** INFO: A tool without a name is skipped, and the other names become kebab-case. */
export function buildCliFromTools(
  tools: Partial<CLICommand>[],
  options: BuildCliFromToolsOptions,
): CliBuildResult {
  const { globalOptionsSchema, globalOptionsKeyMap, skipFields, ...helpFields } = options;

  const aliases: Record<string, string> = {};
  const commands: CLICommand[] = [];

  for (const tool of tools) {
    const name = tool.name ?? "";
    if (!name) continue;

    const keyMap = buildKeyMap(tool.positionalKeys, tool.keyMap, skipFields);

    let toolPositionals: Option[] = [];
    if (tool.inputSchema instanceof z.ZodObject) {
      toolPositionals = schemaToCliOptions(
        tool.inputSchema as z.ZodObject<Record<string, z.ZodType>>,
        keyMap,
      ).positionals;
    }

    const command: CLICommand = {
      name: toKebab(name),
      summary: tool.description ?? "",
      inputSchema: tool.inputSchema,
      positionals: toolPositionals,
      examples: tool.examples,
      usage: tool.usage,
      aliases: tool.aliases,
      routes: tool.routes,
      positionalKeys: tool.positionalKeys,
      // REASON: The merged map marks `skipFields` as hidden, so validation leaves them out too.
      keyMap,
      execute: async () => ({}),
    };
    commands.push(command);

    for (const alias of command.aliases ?? []) {
      aliases[alias] = command.name ?? "";
    }
  }

  let globalOptions: Option[] | undefined;
  if (globalOptionsSchema) {
    // REASON: These fields are the global flags, so no flag name is reserved against them.
    globalOptions = schemaToCliOptions(globalOptionsSchema, globalOptionsKeyMap, []).options;
  }

  const helpConfig: HelpConfig = {
    ...helpFields,
    commands,
    globalOptions,
  };

  return {
    commands,
    aliases,
    helpConfig,
    getHelp(command?: string): string {
      if (command) {
        // REASON: `hasOwn` is used because a command named `constructor` must not read the prototype.
        const resolved = Object.hasOwn(aliases, command) ? aliases[command] : command;
        return getHelp({ ...helpConfig, command: resolved, format: "human" });
      }
      return getHelp({ ...helpConfig, format: "human" });
    },
    createFlagRejector(extraFlags?: string[]) {
      return buildFlagRejector(commands, extraFlags);
    },
  };
}
