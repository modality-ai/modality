/**
 * INFO: Parses argv with a Zod schema: `["--config", "dev", "--verbose"]` against `{ config,
 * verbose }` gives `{ config: "dev", verbose: true }`. Problems are returned as warnings.
 */

import { z } from "zod";
import type { Option, CLICommand, KeyOverride } from "./types";
import { fuzzySuggestion, optionFlags, DEFAULT_GLOBAL_FLAGS } from "./validator";

/**
 * INFO: Removes one wrapper layer, or returns null when none is left.
 *
 * REASON: `.transform()` yields a `ZodPipe`, and only its `.in` side describes what the user types.
 * Following it keeps a transformed `z.union([z.boolean(), z.string()])` usable as a bare flag.
 */
function unwrapSchema(schema: z.ZodType): z.ZodType | null {
  const unwrap = (schema as { unwrap?: () => z.ZodType }).unwrap;
  if (typeof unwrap === "function") return unwrap.call(schema);

  if (schema instanceof z.ZodPipe) {
    return schema.in as z.ZodType;
  }

  return null;
}

function isBooleanSchema(schema: z.ZodType): boolean {
  if (schema instanceof z.ZodBoolean) return true;

  const inner = unwrapSchema(schema);
  return inner !== null && isBooleanSchema(inner);
}

/**
 * REASON: This decides whether the token after a flag is its value. Negative numbers such as `-5`
 * and `-.5` count as values, so `--offset -5` works while `--port --verbose` keeps both flags.
 */
function looksLikeFlag(token: string): boolean {
  if (!token.startsWith("-")) return false;
  if (token.startsWith("--")) return true;
  return !/^-[\d.]/.test(token);
}

/**
 * INFO: True when the flag may appear without a value: a boolean, or a union with a boolean member.
 * With `z.union([z.boolean(), z.string()])`, both `--pin` and `--pin 44460:short` are valid.
 */
function acceptsBooleanSchema(schema: z.ZodType): boolean {
  if (schema instanceof z.ZodBoolean) return true;
  if (schema instanceof z.ZodUnion) {
    return (schema.options as z.ZodType[]).some(acceptsBooleanSchema);
  }

  const inner = unwrapSchema(schema);
  return inner !== null && acceptsBooleanSchema(inner);
}

/**
 * INFO: Transform for a flag whose value is optional. With `autoDefault("auto")`, `--pin` gives
 * `"auto"`, `--pin 44460` gives `"44460"`, `--no-pin` gives `""`, and no flag gives `undefined`.
 *
 * REASON: Doing this in the schema gives CLI, MCP and test callers the same `string | undefined`,
 * so handlers do not each need to interpret `true`.
 *
 * @param whenBare  Value the bare flag stands for, e.g. `"auto"`.
 * @param whenOff   Value for an explicit `false`, from `--no-<flag>` or an MCP caller. The default
 *                  empty string reads as "nothing requested".
 */
export function autoDefault(whenBare: string, whenOff = "") {
  return (v: boolean | string | undefined): string | undefined =>
    typeof v === "boolean" ? (v ? whenBare : whenOff) : v;
}

/**
 * INFO: Schema for a flag used bare (`--pin`), with a value (`--pin 44460:short`) or negated
 * (`--no-pin`). `autoDefault` documents the value each form produces.
 *
 * REASON: The boolean member is what lets `parseCliArgs` accept the bare form.
 */
export function optionalValueFlag(whenBare: string, whenOff = "") {
  return z
    .union([z.boolean(), z.string()])
    .optional()
    .transform(autoDefault(whenBare, whenOff));
}

/**
 * INFO: Without a `type`, an option with `arg` is a string and one without is a boolean. A `--no-*`
 * option is always a boolean that defaults to true.
 */
export function inferOptionType(option: Option): z.ZodType {
  if (option.flag.startsWith("--no-")) return z.boolean().default(true);

  const build = (): z.ZodType => {
    switch (option.type) {
      case "number":
        return z.coerce.number();
      case "enum":
        if (!option.enumValues || option.enumValues.length === 0) {
          return z.string();
        }
        if (option.enumValues.length === 1) {
          return z.literal(option.enumValues[0]);
        }
        return z.enum(option.enumValues as [string, ...string[]]);
      case "boolean":
        return z.boolean();
      case "string":
        return z.string();
      default:
        return option.arg ? z.string() : z.boolean();
    }
  };

  const base = build();
  return option.required ? base : base.optional();
}

/**
 * INFO: Accepts `--key value`, `--key=value`, bare `--key`, `--no-key` and the single-dash forms.
 * Every token after `--` is a positional.
 *
 * @param positionalKeys  Schema keys filled from the positional tokens, in order.
 * @param flagAliases     Extra flag names without dashes, mapped to their schema key.
 * @returns `data`, `warnings` and all `positionals` in order. If validation fails, `data` holds the
 *          unvalidated values and `warnings` says why.
 */
export function parseCliArgs<T extends z.ZodRawShape>(
  schema: z.ZodObject<T>,
  args: string[],
  positionalKeys?: string[],
  flagAliases: Map<string, string> = new Map(),
): {
  data: z.output<z.ZodObject<T>>;
  warnings: string[];
  positionals: string[];
} {
  const parsed: Record<string, unknown> = {};
  const warnings: string[] = [];
  const shapeKeys = new Set(Object.keys(schema.shape));
  const resolveKey = (name: string) =>
    resolveShapeKey(name, shapeKeys) ?? flagAliases.get(name);
  const longAliases = [...flagAliases.keys()].filter((name) => name.length > 1);
  const suggestName = (name: string): string | undefined => {
    const match = fuzzySuggestion(name, [...shapeKeys, ...longAliases]);
    if (match === null) return undefined;
    // REASON: An alias is accepted only as declared, so respelling it would suggest a flag that
    // the parser rejects.
    return flagAliases.has(match) ? match : toFlagName(match);
  };
  const positionals: string[] = [];
  let ended = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (a === "--") {
      ended = true;
      continue;
    }
    if (ended) {
      positionals.push(a);
      continue;
    }

    if (!a.startsWith("-")) {
      positionals.push(a);
      continue;
    }

    if (a.startsWith("--no-")) {
      const rest = a.slice(5);
      const noKey = "no-" + rest;
      // REASON: The full name is tried first because a schema may declare `no-cache` itself;
      // otherwise `--no-cache` negates `cache`.
      const matchedKey = resolveKey(noKey) ?? resolveKey(rest);
      if (matchedKey) {
        parsed[matchedKey] = false;
      } else {
        const suggestion = suggestName(noKey) ?? suggestName(rest);
        warnings.push(
          `Unknown flag --no-${rest}${suggestion ? `. Did you mean --no-${suggestion}?` : ""}`,
        );
      }
      continue;
    }

    const eqIdx = a.indexOf("=");
    const raw = eqIdx !== -1 ? a.slice(0, eqIdx) : a;
    const token = raw.startsWith("--") ? raw.slice(2) : raw.slice(1);
    let value: string | undefined =
      eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined;

    const key = resolveKey(token);
    if (key === undefined) {
      const suggestion = suggestName(token);
      warnings.push(
        `Unknown flag ${raw}${suggestion ? `. Did you mean --${suggestion}?` : ""}`,
      );
      continue;
    }

    const fieldSchema = schema.shape[key]! as z.ZodType;
    const isBoolean = isBooleanSchema(fieldSchema);

    // REASON: A following flag is never taken as a value, or `--port --verbose` would lose
    // `--verbose`. Boolean flags take no value token.
    if (!isBoolean && value === undefined) {
      const next = args[i + 1];
      if (next !== undefined && !looksLikeFlag(next)) {
        value = args[++i];
      }
    }

    if (isBoolean) {
      // REASON: The text is checked because `--json=false` would otherwise turn the flag on.
      parsed[key] = value === undefined ? true : !/^(false|0|no|off)$/i.test(value);
    } else if (acceptsBooleanSchema(fieldSchema)) {
      // REASON: Text such as "false" is kept as is, because the union's string member may want it.
      // Only a flag with no value becomes true.
      parsed[key] = value ?? true;
    } else {
      if (value === undefined) {
        warnings.push(`Flag --${key} requires a value.`);
        continue;
      }
      parsed[key] = value;
    }
  }

  // REASON: Positionals are assigned before validation so they get the same coercion and checks as
  // flags.
  if (positionalKeys) {
    for (let p = 0; p < positionalKeys.length && p < positionals.length; p++) {
      const key = positionalKeys[p]!;
      if (parsed[key] === undefined) parsed[key] = positionals[p];
    }
  }

  const result = schema.safeParse(parsed);

  if (!result.success) {
    for (const issue of result.error.issues) {
      // INFO: Object-level refinements have an empty path, so they get no field prefix.
      const path = issue.path.join(".");
      warnings.push(path ? `${path}: ${issue.message}` : issue.message);
    }
  }

  return {
    data: (result.success ? result.data : parsed) as z.output<z.ZodObject<T>>,
    warnings,
    positionals,
  };
}

/** INFO: `userDataDir` becomes `user-data-dir`; underscores are kept. */
export function toKebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/**
 * INFO: Flag name shown for a schema key: `userDataDir` and `user_data_dir` both give
 * `user-data-dir`.
 *
 * REASON: This is for display only. The schema key keeps its spelling because handlers read it, and
 * `resolveShapeKey` accepts both separators as input.
 */
export function toFlagName(key: string): string {
  return toKebab(key).replace(/_/g, "-");
}

/**
 * REASON: `-` and `_` are treated as the same separator so the schema's spelling does not dictate
 * what users type. The exact spelling is tried first, so a schema may declare both as separate keys.
 *
 * INFO: A key that mixes styles, such as `user_DataDir`, is shown as `--user-data-dir` but rejected
 * as input, so keep each key entirely snake_case or camelCase.
 */
function resolveShapeKey(key: string, shapeKeys: Set<string>): string | undefined {
  if (shapeKeys.has(key)) return key;
  const underscored = key.replace(/-/g, "_");
  if (shapeKeys.has(underscored)) return underscored;
  const hyphenated = key.replace(/_/g, "-");
  return shapeKeys.has(hyphenated) ? hyphenated : undefined;
}

function stripDashes(flag: string): string {
  return flag.replace(/^-+/, "");
}

function formatFlag(name: string): string {
  return name.length === 1 ? `-${name}` : `--${name}`;
}

/** INFO: Flag derived from a schema key: `f` gives `-f` and `userDataDir` gives `--user-data-dir`. */
export function derivedFlag(key: string): string {
  return key.length === 1 ? `-${key}` : `--${toFlagName(key)}`;
}

/** INFO: Names in a `flag` override, without dashes: `"--output, -o"` gives `["output", "o"]`. */
function overrideFlagNames(flag: string | undefined): string[] {
  if (!flag) return [];
  // REASON: `optionFlags` looks for dashes, so it would read the bare name `file-path` as `-path`.
  const flags = flag.startsWith("-") ? optionFlags([{ flag, desc: "" }]) : [flag];
  return flags.map(stripDashes);
}

/**
 * INFO: Maps each extra flag name from `keyMap` (`flag` and `aliases`, without dashes) to its
 * kebab-case schema key.
 *
 * REASON: A schema key or global flag beats an alias, and the first field to claim an alias keeps
 * it, so adding an alias never changes what an existing flag does.
 */
function collectFlagAliases(
  schema: z.ZodObject<Record<string, z.ZodType>>,
  keyMap: Record<string, KeyOverride> | undefined,
  globalFlags: Iterable<string>,
  onClash?: (name: string, key: string) => void,
): Map<string, string> {
  const aliases = new Map<string, string>();
  const visibleKeys = Object.keys(schema.shape).filter((key) => !keyMap?.[key]?.hidden);
  const taken = new Set([...visibleKeys.map(toKebab), ...[...globalFlags].map(stripDashes)]);
  const ownerOf = (name: string) => resolveShapeKey(name, taken) ?? aliases.get(name);

  for (const key of visibleKeys) {
    const override = keyMap?.[key];
    const target = toKebab(key);
    const names = [
      ...overrideFlagNames(override?.flag),
      ...(override?.aliases ?? []).map(stripDashes),
    ];

    for (const name of names) {
      // REASON: `--no-color` already negates `color`, so another field cannot take `no-color`.
      const negated = name.startsWith("no-") ? ownerOf(name.slice(3)) : undefined;
      const owner = ownerOf(name) ?? negated;
      if (owner === undefined || owner === target) aliases.set(name, target);
      else onClash?.(name, key);
    }
  }
  return aliases;
}

interface FieldAnalysis {
  baseType: "string" | "boolean" | "number" | "enum";
  isOptional: boolean;
  enumValues?: string[];
  description?: string;
}

function analyzeZodField(field: z.ZodType): FieldAnalysis {
  let isOptional = false;
  let current: z.ZodType = field;

  // REASON: Zod 4 stores the description on the outermost wrapper, so it is read before unwrapping.
  const description = (field as { description?: string }).description;

  while (true) {
    if (current instanceof z.ZodOptional) {
      isOptional = true;
      current = current.unwrap() as unknown as z.ZodType;
      continue;
    }
    if (current instanceof z.ZodDefault) {
      // REASON: The user may omit a field that has a default.
      isOptional = true;
      current = current.unwrap() as unknown as z.ZodType;
      continue;
    }
    if (current instanceof z.ZodNullable) {
      current = current.unwrap() as unknown as z.ZodType;
      continue;
    }
    if (current instanceof z.ZodPipe) {
      // REASON: The input side describes what the user types, and it holds the optional and default
      // wrappers that decide whether help marks the flag as required.
      current = current.in as z.ZodType;
      continue;
    }
    break;
  }

  if (current instanceof z.ZodString)
    return { baseType: "string", isOptional, description };
  if (current instanceof z.ZodBoolean)
    return { baseType: "boolean", isOptional, description };
  if (current instanceof z.ZodNumber)
    return { baseType: "number", isOptional, description };
  if (current instanceof z.ZodEnum)
    return {
      baseType: "enum",
      isOptional,
      enumValues: [...current.options].map(String),
      description,
    };

  return { baseType: "string", isOptional, description: description ?? "(unknown type)" };
}

/**
 * INFO: Derives help options from a schema. A one-character key gives a short flag (`-f`) and any
 * other key a long one; a field with `.optional()` or `.default()` is not required.
 *
 * @param keyMap       CLI overrides by schema key; `{ position: N }` makes the field a positional.
 * @param globalFlags  Flags that `flag` and `aliases` cannot take; they are left out of the result.
 * @returns `options` in schema order and `positionals` sorted by `position`.
 */
export function schemaToCliOptions(
  schema: z.ZodObject<Record<string, z.ZodType>>,
  keyMap?: Record<string, KeyOverride>,
  globalFlags: Iterable<string> = DEFAULT_GLOBAL_FLAGS,
): { options: Option[]; positionals: Option[] } {
  const options: Option[] = [];
  const positionals: { opt: Option; index: number }[] = [];
  const flagAliases = collectFlagAliases(schema, keyMap, globalFlags);

  for (const [key, rawField] of Object.entries(schema.shape)) {
    const override = keyMap?.[key];

    if (override?.hidden) continue;

    const { baseType, isOptional, enumValues, description } =
      analyzeZodField(rawField as z.ZodType);

    const opt: Option = {
      flag: override?.flag ?? derivedFlag(key),
      arg:
        baseType === "boolean"
          ? undefined
          : override?.arg ?? `<${toFlagName(key)}>`,
      desc: description ?? "",
      type: baseType as Option["type"],
      required: !isOptional,
    };
    if (baseType === "enum" && enumValues) {
      opt.enumValues = enumValues;
    }

    if (override?.position !== undefined) {
      // INFO: Positionals are shown by bare name, without dashes.
      if (opt.flag.startsWith("--")) opt.flag = opt.flag.slice(2);
      positionals.push({ opt, index: override.position });
    } else {
      const acceptedFlags = (names: string[]) =>
        names.filter((name) => flagAliases.get(name) === toKebab(key)).map(formatFlag);
      const mainFlags = acceptedFlags(overrideFlagNames(override?.flag));
      if (mainFlags.length === 0) mainFlags.push(derivedFlag(key));
      const aliasFlags = acceptedFlags((override?.aliases ?? []).map(stripDashes));
      opt.flag = [...new Set([...mainFlags, ...aliasFlags])].join(", ");
      options.push(opt);
    }
  }

  positionals.sort((a, b) => a.index - b.index);
  return {
    options,
    positionals: positionals.map((p) => p.opt),
  };
}

/**
 * INFO: Combines the three settings into one `keyMap`. An explicit entry wins over `skipFields`, so
 * `{ hidden: false }` shows a skipped field again.
 *
 * @param positionalKeys  Schema keys that are positional arguments, in order.
 * @param skipFields      Schema keys to hide from the CLI.
 */
export function buildKeyMap(
  positionalKeys: string[] | undefined,
  keyMap: Record<string, KeyOverride> | undefined,
  skipFields?: string[],
): Record<string, KeyOverride> | undefined {
  const km: Record<string, KeyOverride> = {};

  if (skipFields) {
    for (const key of skipFields) {
      km[key] = { ...km[key], hidden: true };
    }
  }

  if (keyMap) {
    for (const [k, v] of Object.entries(keyMap)) {
      km[k] = { ...km[k], ...v };
    }
  }

  if (positionalKeys) {
    for (let i = 0; i < positionalKeys.length; i++) {
      const key = positionalKeys[i]!;
      km[key] = { ...km[key], position: i };
    }
  }

  return Object.keys(km).length > 0 ? km : undefined;
}

/**
 * INFO: Adds the default global flags and `extraFlags` to the schema as booleans, so they are not
 * reported as unknown. A key the schema already has is kept.
 *
 * REASON: `.safeExtend()` keeps object-level refinements, which rebuilding with `z.object()` would
 * silently drop.
 */
function mergeDefaultFlags(
  schema: z.ZodObject<Record<string, z.ZodType>>,
  extraFlags?: string[],
): z.ZodObject<Record<string, z.ZodType>> {
  const extra: Record<string, z.ZodType> = {};
  const flags = [...DEFAULT_GLOBAL_FLAGS, ...(extraFlags ?? [])];

  for (const flag of flags) {
    // INFO: Short flags such as `-h` are handled by the runner.
    if (!flag.startsWith("--")) continue;
    const key = flag.slice(2);
    if (!(key in schema.shape)) {
      extra[key] = z.boolean().optional();
    }
  }

  if (Object.keys(extra).length === 0) return schema;
  return schema.safeExtend(extra);
}

/**
 * INFO: Renames camelCase keys to kebab-case to match typed flags, and drops hidden fields so a
 * required one the user cannot supply does not fail validation.
 *
 * REASON: Object-level refinements are lost when a key is renamed or dropped, because their
 * callbacks read the original key names. A schema that needs neither change is returned as is.
 */
export function normalizeSchemaKeys(
  schema: z.ZodObject<Record<string, z.ZodType>>,
  keyMap?: Record<string, KeyOverride>,
): z.ZodObject<Record<string, z.ZodType>> {
  const shape = schema.shape;
  const normalized: Record<string, z.ZodType> = {};
  let changed = false;
  let removed = false;
  for (const [key, field] of Object.entries(shape)) {
    if (keyMap?.[key]?.hidden) { removed = true; continue; }
    const kebab = toKebab(key);
    normalized[kebab] = field;
    if (kebab !== key) changed = true;
  }
  return (changed || removed) ? z.object(normalized) : schema;
}

// REASON: Validation uses kebab-case keys, but `execute` expects the schema's own spelling. Hidden
// keys are skipped so a global flag of the same name cannot set them.
function restoreOriginalKeys(
  data: Record<string, unknown>,
  shape: Record<string, z.ZodType>,
  keyMap?: Record<string, KeyOverride>,
): Record<string, unknown> {
  const restored = { ...data };
  for (const key of Object.keys(shape)) {
    if (keyMap?.[key]?.hidden) continue;
    const kebab = toKebab(key);
    if (kebab === key || !Object.prototype.hasOwnProperty.call(data, kebab)) continue;
    restored[key] = data[kebab];
    delete restored[kebab];
  }
  return restored;
}

/**
 * INFO: Kebab-case schema keys of a command's positional arguments, in order.
 *
 * REASON: A key is used rather than the name in help, because help shows `user_id` as `user-id` and
 * a `flag` override can rename it. Listed `positionals` are used only when no key has a position.
 */
function positionalKeysOf(command: CLICommand | null | undefined): string[] {
  const keyMap = buildKeyMap(command?.positionalKeys, command?.keyMap) ?? {};
  const keys = Object.entries(keyMap)
    .filter(([, override]) => override.position !== undefined && !override.hidden)
    .sort(([, a], [, b]) => a.position! - b.position!)
    .map(([key]) => toKebab(key));

  const hasSchema = command?.inputSchema instanceof z.ZodObject;
  if (hasSchema && keys.length > 0) return keys;
  return (command?.positionals ?? []).map((pos) => pos.flag);
}

/**
 * INFO: Validates argv for one command and returns data under the schema's own key names, so
 * `--user-data-dir /tmp` gives `{ userDataDir: "/tmp" }`. Without a schema, only the command's
 * positionals and the global flags are accepted.
 *
 * @param extraFlags  Global flags accepted in addition to the defaults, e.g. `["--format"]`.
 */
export function validateCLICommandArgs(
  command: CLICommand | null | undefined,
  args: string[],
  extraFlags?: string[],
): {
  data: Record<string, unknown>;
  warnings: string[];
} {
  const positionals = command?.positionals ?? [];
  let schema: z.ZodObject<Record<string, z.ZodType>>;

  // REASON: The command's own schema is used because rebuilding one from `Option[]` would lose its
  // refinements and transforms.
  let originalShape: Record<string, z.ZodType> | undefined;
  let flagAliases: Map<string, string> | undefined;
  if (command?.inputSchema instanceof z.ZodObject) {
    const input = command.inputSchema as z.ZodObject<Record<string, z.ZodType>>;
    originalShape = input.shape;
    schema = normalizeSchemaKeys(input, command.keyMap);
    // REASON: A clash is the command author's mistake, so it goes to stderr. A returned warning
    // would reject the user's valid input.
    flagAliases = collectFlagAliases(
      input,
      command.keyMap,
      [...DEFAULT_GLOBAL_FLAGS, ...(extraFlags ?? [])],
      (name, key) =>
        console.error(
          `[flags] Warning: alias "${formatFlag(name)}" of "${key}" is already another flag — alias ignored`,
        ),
    );
  } else {
    // REASON: A positional always has a value, so an `arg` is supplied to make its default type a
    // string instead of a boolean.
    const posShape: Record<string, z.ZodType> = {};
    for (const pos of positionals) {
      posShape[pos.flag] = inferOptionType({
        ...pos,
        arg: pos.arg ?? `<${pos.flag}>`,
      });
    }
    schema = z.object(posShape);
  }

  const { data, warnings } = parseCliArgs(
    mergeDefaultFlags(schema, extraFlags),
    args,
    positionalKeysOf(command),
    flagAliases,
  );
  return {
    data: originalShape ? restoreOriginalKeys(data, originalShape, command?.keyMap) : data,
    warnings,
  };
}

/**
 * INFO: Returns a validator that looks up the command by name. An unknown name is validated as a
 * command with no flags of its own.
 */
export function buildCLICommandValidator(
  commands: CLICommand[],
  extraFlags?: string[],
): (
  name: string,
  args: string[],
) => { data: Record<string, unknown>; warnings: string[] } {
  const map = new Map(commands.map((cmd) => [cmd.name, cmd]));

  return (name: string, args: string[]) => {
    return validateCLICommandArgs(map.get(name) ?? null, args, extraFlags);
  };
}

/**
 * INFO: Merges many commands into one schema: a `command` field that names the command to run, plus
 * every command's fields. When commands share a field name, the last one wins.
 *
 * REASON: Every field is optional because only the chosen command's fields apply to a call.
 * `validateCLICommandArgs` still enforces what that command requires.
 *
 * INFO: To accept `bundle foo` as well as `bundle --command foo`, pass `["command"]` as
 * `positionalKeys` to `parseCliArgs`.
 */
export function createFlatCommandSchema(
  commands: CLICommand[],
): z.ZodObject<Record<string, z.ZodType>> {
  const names = commands
    .map((cmd) => cmd.name)
    .filter((name): name is string => !!name);

  const args: Record<string, z.ZodType> = {};
  for (const cmd of commands) {
    if (!(cmd.inputSchema instanceof z.ZodObject)) continue;
    for (const [key, field] of Object.entries(cmd.inputSchema.shape)) {
      const f = field as z.ZodType;
      args[key] = f instanceof z.ZodOptional ? f : f.optional();
    }
  }

  const command =
    names.length >= 2
      ? z.enum(names as [string, ...string[]])
      : names.length === 1
        ? z.literal(names[0]!)
        : z.string();

  // REASON: `command` comes last so a command's own field of that name cannot replace it.
  return z.object({
    ...args,
    // REASON: An empty call names no command but must pass validation, so the `aiTool` can answer it
    // with help.
    command: command.optional().describe("Which command in the bundle to run"),
  });
}

/**
 * INFO: Counter calls `counterScript({ ...methodParams, _ctx: context })`, and this is the shape of
 * `_ctx`. It mirrors Counter's exported `CounterScriptContext` by hand, so a field Counter adds
 * must be added here too.
 */
export interface AiToolContext {
  /** INFO: Name exactly as the caller typed it, including a leading `*` and its casing. */
  method: string;
  /** INFO: CLI command name, e.g. `skill`; undefined when the call comes from an MCP tool. */
  command?: string;
}

/**
 * INFO: Separates `command` from the other args and removes `_ctx`. An explicit `command` wins over
 * the one in `_ctx`.
 *
 * REASON: Names in `defaultCommands`, such as `skill` or `merge`, give an undefined `command`
 * because they are not project commands and must be handled like an empty call.
 */
export function resolveAiToolCommand<
  T extends { command?: unknown; _ctx?: AiToolContext },
>(
  props: T,
  options?: { defaultCommands?: string[] },
): Omit<T, "command" | "_ctx"> & { command?: string } {
  const { command: selected, _ctx, ...args } = props;
  const command = selected ?? _ctx?.command;
  const resolved = command === undefined || command === null ? undefined : String(command);
  const suppressed = resolved !== undefined && (options?.defaultCommands ?? []).includes(resolved);
  return { ...args, command: suppressed ? undefined : resolved };
}
