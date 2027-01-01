/** INFO: Reports unknown flags with a suggestion, e.g. `Unknown flag --confg. Did you mean --config?`. */

import { z } from "zod";
import type { CLICommand, Option } from "./types";
import { derivedFlag, schemaToCliOptions } from "./zod-cli";
import { resolveGlobalOptions } from "../lib/globalOptions";

/** INFO: Number of single-character insertions, deletions and substitutions that turn `a` into `b`. */
export function levenshtein(a: string, b: string): number {
  const an = a.length;
  const bn = b.length;
  if (an === 0) return bn;
  if (bn === 0) return an;

  // REASON: Only the previous row is needed, so two rows are kept instead of the whole matrix.
  let prev = new Uint32Array(bn + 1);
  let curr = new Uint32Array(bn + 1);

  for (let j = 0; j <= bn; j++) prev[j] = j;

  for (let i = 1; i <= an; i++) {
    curr[0] = i;
    for (let j = 1; j <= bn; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1]! + 1,
        prev[j]! + 1,
        prev[j - 1]! + cost,
      );
    }
    [prev, curr] = [curr, prev];
  }

  return prev[bn]!;
}

/**
 * INFO: Returns the closest candidate, or null when it differs by more than 3 characters or by more
 * than half the length of the input.
 */
export function fuzzySuggestion(input: string, candidates: string[]): string | null {
  let bestDist = Infinity;
  let best = "";
  const maxDist = Math.min(3, Math.floor(input.length / 2));

  for (const c of candidates) {
    const d = levenshtein(input, c);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }

  return bestDist <= maxDist ? best : null;
}

/**
 * INFO: Flags every command accepts: help, plus one per default global option. `--jsonl` is not one
 * of them, so a CLI that supports it passes it through `extraFlags`.
 *
 * REASON: They come from `resolveGlobalOptions` so that validation and help cannot disagree.
 */
export const DEFAULT_GLOBAL_FLAGS = new Set([
  "--help",
  "-h",
  ...Object.keys(resolveGlobalOptions(undefined, undefined).shape).map((k) => `--${k}`),
]);

/**
 * INFO: Lists every flag in the options, splitting `"--help, -h"` into `--help` and `-h`. The result
 * can be passed as `extraFlags` to `knownFlags` or `rejectUnknownFlags`.
 */
export function optionFlags(options: Option[]): string[] {
  return options.flatMap((o) => o.flag.match(/--?[\w][\w-]*/g) ?? [o.flag]);
}

/**
 * INFO: Flags a command accepts, e.g. `["--help", "-h", "--config", "--json"]`, plus the bare names
 * of its `positionals`.
 *
 * @param command     Null or undefined gives only the global flags.
 * @param extraFlags  Global flags accepted in addition to the defaults.
 */
export function knownFlags(
  command: CLICommand | null | undefined,
  extraFlags?: string[],
): string[] {
  const flags = new Set(DEFAULT_GLOBAL_FLAGS);
  if (extraFlags) for (const f of extraFlags) flags.add(f);

  if (command) {
    // REASON: Flags come from `inputSchema` through the same function help uses, so both agree.
    const options: Option[] = [...(command.positionals ?? [])];
    if (command.inputSchema instanceof z.ZodObject) {
      options.push(
        ...schemaToCliOptions(
          command.inputSchema,
          command.keyMap,
          flags,
        ).options,
      );
      // REASON: The parser still accepts the schema key's own name when `flag` renames it in help.
      for (const key of Object.keys(command.inputSchema.shape)) {
        const override = command.keyMap?.[key];
        if (override?.flag && !override.hidden && override.position === undefined) {
          flags.add(derivedFlag(key));
        }
      }
    }

    for (const option of options) {
      if (option.flag.startsWith("-")) {
        for (const f of optionFlags([option])) flags.add(f);
      } else {
        // INFO: A sub-command entry such as `show <id>` is known by its first word.
        flags.add(option.flag.split(" ")[0]!);
      }
    }
  }

  return [...flags];
}

/**
 * INFO: Returns one warning per unknown flag; an empty array means there is no problem. Tokens after
 * `--` are positionals and are not checked.
 *
 * @param command     Null or undefined accepts only the global flags.
 * @param extraFlags  Global flags accepted in addition to the defaults, e.g. `["--format"]`.
 */
export function rejectUnknownFlags(
  command: CLICommand | null | undefined,
  args: string[],
  extraFlags?: string[],
): string[] {
  const known = knownFlags(command, extraFlags);
  const warnings: string[] = [];

  const longKnown = known.filter((k) => k.startsWith("--"));

  let ended = false;
  for (const arg of args) {
    if (arg === "--") {
      ended = true;
      continue;
    }
    if (ended) continue;

    if (!arg.startsWith("-")) continue;

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;

    if (known.includes(flag)) continue;

    // INFO: `--no-cache` is known when `--cache` is.
    if (flag.startsWith("--no-")) {
      const baseFlag = "--" + flag.slice(5);
      if (known.includes(baseFlag)) continue;
    }

    // REASON: A one-letter flag is too short for a useful fuzzy match, so help is suggested instead.
    if (!flag.startsWith("--")) {
      warnings.push(
        `Unknown flag ${arg}. Use --help to see available options.`,
      );
      continue;
    }

    const match = fuzzySuggestion(flag, longKnown);
    const suffix = match ? `. Did you mean ${match}?` : "";
    warnings.push(`Unknown flag ${arg}${suffix}`);
  }

  return warnings;
}

type CLICommandMap = Record<string, CLICommand>;

/**
 * INFO: Returns a `rejectUnknownFlags` that looks up the command by name. An unknown name is checked
 * against the global flags only.
 *
 * @example
 * ```ts
 * const reject = buildFlagRejector(commands);
 * const warnings = reject("price", process.argv.slice(3));
 * ```
 */
export function buildFlagRejector(
  commands: CLICommand[],
  extraFlags?: string[],
): (name: string, args: string[]) => string[] {
  const map: CLICommandMap = {};
  for (const cmd of commands) {
    if (!cmd.name) {
      throw new Error("buildFlagRejector: every CLICommand must have a `name`.");
    }
    map[cmd.name] = cmd;
  }

  return (name: string, args: string[]): string[] => {
    return rejectUnknownFlags(map[name] ?? null, args, extraFlags);
  };
}
