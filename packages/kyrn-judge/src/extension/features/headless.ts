import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TObject, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { PERMISSION_MODES, parseMode } from "../../permissions/modes.ts";
import { USAGE_ENTRY, type UsageEntry } from "../../usage.ts";
import { failOpen, type KyrnRuntime } from "../runtime.ts";

/** Custom message: a turn-limit, budget-limit or structured-output reminder steered to the model during a run. */
export const HEADLESS_MESSAGE = "kyrn.headless";

/** Exit code when `--max-turns` or `--max-budget-usd` stops a run. */
export const LIMIT_EXIT_CODE = 2;

/** Exit code when a headless flag or `--output-schema` file is invalid before any model call. */
export const USAGE_EXIT_CODE = 1;

/** Where headless writes output and errors, and how it sets the process exit code. Tests inject their own. */
export interface HeadlessDeps {
	readonly stderr?: (line: string) => void;
	readonly stdout?: (text: string) => void;
	readonly setExitCode?: (code: number) => void;
}

export type OutputSchemaResult =
	| { readonly ok: true; readonly schema: TObject }
	| { readonly ok: false; readonly error: string };

const PRIMITIVE_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const ANNOTATION_KEYS = new Set(["$id", "$comment", "title", "description", "default", "examples"]);
const NUMBER_KEYS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);
const STRING_KEYS = new Set(["minLength", "maxLength", "pattern"]);
const ARRAY_KEYS = new Set(["minItems", "maxItems", "uniqueItems"]);
const STRUCTURE_KEYS = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const"]);
const ALL_KNOWN_KEYS = new Set([...ANNOTATION_KEYS, ...STRUCTURE_KEYS, ...NUMBER_KEYS, ...STRING_KEYS, ...ARRAY_KEYS]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function literalOf(value: string | number | boolean | null, options: Record<string, unknown>): TSchema {
	return value === null ? Type.Null(options) : Type.Literal(value, options);
}

function annotationsOf(node: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of ["title", "description", "default", "examples"]) {
		if (key in node) out[key] = node[key];
	}
	return out;
}

function checkKeys(
	node: Record<string, unknown>,
	path: string,
	root: boolean,
	extra: ReadonlySet<string>,
): string | undefined {
	for (const key of Object.keys(node)) {
		if (ANNOTATION_KEYS.has(key) || STRUCTURE_KEYS.has(key) || extra.has(key)) continue;
		if (root && key === "$schema") continue;
		return `${path}: unsupported keyword "${key}". Supported: an object root with properties, required, additionalProperties, items, primitive/array/object types, enum, const, nested objects and basic bounds (no $ref, anyOf, oneOf, allOf or patternProperties).`;
	}
	return undefined;
}

function convertNode(
	raw: unknown,
	path: string,
	root = false,
): { ok: true; schema: TSchema } | { ok: false; error: string } {
	if (!isRecord(raw)) return { ok: false, error: `${path}: a schema must be a JSON object.` };
	const unknown = checkKeys(raw, path, root, ALL_KNOWN_KEYS);
	if (unknown) return { ok: false, error: unknown };

	if ("const" in raw) {
		const bad = checkKeys(raw, path, root, new Set());
		if (bad) return { ok: false, error: bad };
		if (!isPrimitive(raw.const))
			return { ok: false, error: `${path}: "const" must be a string, number, boolean or null.` };
		for (const key of ["type", "enum", "properties", "required", "additionalProperties", "items"]) {
			if (key in raw) return { ok: false, error: `${path}: "${key}" cannot be combined with "const".` };
		}
		return { ok: true, schema: literalOf(raw.const, annotationsOf(raw)) };
	}

	if ("enum" in raw) {
		const bad = checkKeys(raw, path, root, new Set());
		if (bad) return { ok: false, error: bad };
		if (!Array.isArray(raw.enum) || raw.enum.length === 0 || !raw.enum.every(isPrimitive)) {
			return {
				ok: false,
				error: `${path}: "enum" must be a non-empty array of strings, numbers, booleans or null.`,
			};
		}
		for (const key of ["type", "properties", "required", "additionalProperties", "items"]) {
			if (key in raw) return { ok: false, error: `${path}: "${key}" cannot be combined with "enum".` };
		}
		const options = annotationsOf(raw);
		const members = raw.enum.map((value) => literalOf(value, {}));
		return {
			ok: true,
			schema: members.length === 1 ? literalOf(raw.enum[0], options) : Type.Union(members, options),
		};
	}

	const type = raw.type;
	if (Array.isArray(type)) {
		const bad = checkKeys(raw, path, root, new Set());
		if (bad) return { ok: false, error: bad };
		if (
			type.length === 0 ||
			!type.every((each): each is string => typeof each === "string" && PRIMITIVE_TYPES.has(each))
		) {
			return {
				ok: false,
				error: `${path}: "type" array must list primitive types (object, array, string, number, integer, boolean, null).`,
			};
		}
		for (const key of ["properties", "required", "additionalProperties", "items"]) {
			if (key in raw) return { ok: false, error: `${path}: "${key}" needs a single "type", not an array.` };
		}
		const options = annotationsOf(raw);
		const members: TSchema[] = [];
		for (const each of new Set(type)) {
			const converted = convertNode({ ...options, type: each }, path);
			if (!converted.ok) return converted;
			members.push(converted.schema);
		}
		return { ok: true, schema: members.length === 1 ? members[0] : Type.Union(members, options) };
	}

	if (typeof type !== "string" || !PRIMITIVE_TYPES.has(type)) {
		return {
			ok: false,
			error: `${path}: "type" must be one of object, array, string, number, integer, boolean or null.`,
		};
	}

	const allowed =
		type === "number" || type === "integer"
			? NUMBER_KEYS
			: type === "string"
				? STRING_KEYS
				: type === "array"
					? ARRAY_KEYS
					: new Set<string>();
	const bad = checkKeys(raw, path, root, allowed);
	if (bad) return { ok: false, error: bad };

	const options = annotationsOf(raw);
	if (type === "object") {
		for (const key of ["items"]) {
			if (key in raw) return { ok: false, error: `${path}: "${key}" is only valid on an array schema.` };
		}
		const properties = raw.properties ?? {};
		if (!isRecord(properties)) return { ok: false, error: `${path}: "properties" must be an object.` };
		const required = raw.required ?? [];
		if (!Array.isArray(required) || !required.every((name): name is string => typeof name === "string")) {
			return { ok: false, error: `${path}: "required" must be an array of property names.` };
		}
		const requiredSet = new Set(required);
		if (requiredSet.size !== required.length) {
			return { ok: false, error: `${path}: "required" lists a property more than once.` };
		}
		for (const name of requiredSet) {
			if (!(name in properties)) {
				return { ok: false, error: `${path}: required property "${name}" is not in "properties".` };
			}
		}
		const built: Record<string, TSchema> = {};
		for (const [name, child] of Object.entries(properties)) {
			const converted = convertNode(child, `${path}.${name}`);
			if (!converted.ok) return converted;
			built[name] = requiredSet.has(name) ? converted.schema : Type.Optional(converted.schema);
		}
		const objectOptions: Record<string, unknown> = { ...options };
		if ("additionalProperties" in raw) {
			if (typeof raw.additionalProperties === "boolean") {
				objectOptions.additionalProperties = raw.additionalProperties;
			} else {
				const converted = convertNode(raw.additionalProperties, `${path}.additionalProperties`);
				if (!converted.ok) return converted;
				objectOptions.additionalProperties = converted.schema;
			}
		}
		return { ok: true, schema: Type.Object(built, objectOptions) };
	}

	if (type === "array") {
		if (!("items" in raw)) return { ok: false, error: `${path}: an array schema needs "items".` };
		const items = convertNode(raw.items, `${path}.items`);
		if (!items.ok) return items;
		if ("minItems" in raw) {
			if (!isCount(raw.minItems)) return { ok: false, error: `${path}: "minItems" must be a non-negative integer.` };
			options.minItems = raw.minItems;
		}
		if ("maxItems" in raw) {
			if (!isCount(raw.maxItems)) return { ok: false, error: `${path}: "maxItems" must be a non-negative integer.` };
			options.maxItems = raw.maxItems;
		}
		if ("uniqueItems" in raw) {
			if (typeof raw.uniqueItems !== "boolean")
				return { ok: false, error: `${path}: "uniqueItems" must be a boolean.` };
			options.uniqueItems = raw.uniqueItems;
		}
		return { ok: true, schema: Type.Array(items.schema, options) };
	}

	for (const key of ["properties", "required", "additionalProperties", "items"]) {
		if (key in raw) return { ok: false, error: `${path}: "${key}" is not valid on a ${type} schema.` };
	}

	if (type === "string") {
		for (const key of ["minLength", "maxLength"] as const) {
			if (!(key in raw)) continue;
			if (!isCount(raw[key])) return { ok: false, error: `${path}: "${key}" must be a non-negative integer.` };
			options[key] = raw[key];
		}
		if ("pattern" in raw) {
			if (typeof raw.pattern !== "string") return { ok: false, error: `${path}: "pattern" must be a string.` };
			try {
				new RegExp(raw.pattern);
			} catch {
				return { ok: false, error: `${path}: "pattern" is not a valid regular expression.` };
			}
			options.pattern = raw.pattern;
		}
		return { ok: true, schema: Type.String(options) };
	}

	if (type === "number" || type === "integer") {
		for (const key of NUMBER_KEYS) {
			if (!(key in raw)) continue;
			const value = raw[key];
			if (typeof value !== "number" || !Number.isFinite(value) || (key === "multipleOf" && value <= 0)) {
				return {
					ok: false,
					error: `${path}: "${key}" must be a ${key === "multipleOf" ? "positive " : ""}finite number.`,
				};
			}
			options[key] = value;
		}
		return { ok: true, schema: type === "integer" ? Type.Integer(options) : Type.Number(options) };
	}

	if (type === "boolean") return { ok: true, schema: Type.Boolean(options) };
	return { ok: true, schema: Type.Null(options) };
}

/**
 * Validates a parsed JSON Schema against mu's supported `--output-schema` subset and converts it to a TypeBox object
 * schema for the `structured_output` tool. Unsupported keywords fail loudly so a run never starts on a schema mu
 * cannot enforce.
 */
export function parseOutputSchema(raw: unknown): OutputSchemaResult {
	if (!isRecord(raw) || raw.type !== "object") {
		return { ok: false, error: 'the schema root must be an object with "type": "object".' };
	}
	const converted = convertNode(raw, "$", true);
	if (!converted.ok) return converted;
	return { ok: true, schema: converted.schema as TObject };
}

/** Reads and parses a `--output-schema` file from disk. */
export function loadOutputSchema(file: string): OutputSchemaResult {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		return { ok: false, error: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return {
			ok: false,
			error: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return parseOutputSchema(parsed);
}

/** Total USD spent on this session's branch: assistant messages plus `kyrn.usage` entries (subagents, watchdog cuts). */
export function sessionSpendUsd(ctx: Pick<ExtensionContext, "sessionManager">): number {
	let total = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			const cost = (entry.message as AssistantMessage).usage?.cost?.total;
			if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
		} else if (entry.type === "custom" && entry.customType === USAGE_ENTRY) {
			const cost = (entry.data as Partial<UsageEntry> | undefined)?.cost;
			if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
		}
	}
	return total;
}

/** Whether the turn that just ended will be followed by another model call unless mu stops it. */
function turnContinues(message: unknown, structuredWroteThisTurn: boolean): boolean {
	if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return false;
	const calls = message.content.filter((block) => isRecord(block) && block.type === "toolCall");
	if (calls.length === 0) return false;
	// structured_output terminates the turn when it was the only tool called in the batch.
	return !(structuredWroteThisTurn && calls.every((call) => isRecord(call) && call.name === "structured_output"));
}

function positiveInteger(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function positiveNumber(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const value = Number(trimmed);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

const money = (value: number): string => `$${value.toFixed(4)}`;

/** Writes to fd 1 directly: in print mode pi redirects `process.stdout.write` to stderr (`takeOverStdout`). */
function defaultStdout(text: string): void {
	try {
		writeSync(1, text);
	} catch {
		process.stdout.write(text);
	}
}

/**
 * Sets the process exit code and holds it until exit: pi's print mode returns 1 for an aborted turn, and `main.ts`
 * assigns that over `process.exitCode` before the process exits.
 */
function defaultSetExitCode(code: number): void {
	process.exitCode = code;
	process.once("exit", () => {
		process.exitCode = code;
	});
}

/**
 * Headless and CI flags (`mu -p`, `--mode json`, and harmless in interactive mode):
 *
 * - `--permission-mode <full|judge|judge-auto|ask>`: sets the session's initial permission mode, ahead of
 *   `MU_PERMISSIONS`, the saved default and `features.permissions.mode`.
 * - `--max-turns <n>`: caps agent turns across the session, steers a warning before the last turn, and aborts with
 *   exit code 2 if the model still wants another turn after `n`.
 * - `--max-budget-usd <x>`: caps session spend (`usage.cost.total` plus `kyrn.usage` subagent spend), steers a warning
 *   at 80%, and aborts with exit code 2 once spend reaches `x`.
 * - `--output-schema <file>` with optional `--output <file>`: validates a JSON Schema subset before any model call,
 *   registers a terminating `structured_output` tool, and writes the validated JSON to `--output` or stdout.
 */
export function registerHeadless(runtime: KyrnRuntime, deps: HeadlessDeps = {}): void {
	const { pi } = runtime;
	const stderr = deps.stderr ?? ((line: string) => console.error(line));
	const stdout = deps.stdout ?? defaultStdout;
	const setExitCode = deps.setExitCode ?? defaultSetExitCode;

	pi.registerFlag("permission-mode", {
		type: "string",
		description: `Permission mode for this session: ${PERMISSION_MODES.join(" | ")} (overrides MU_PERMISSIONS)`,
	});
	pi.registerFlag("max-turns", {
		type: "string",
		description: "Stop after at most n agent turns (positive integer); exits with code 2",
	});
	pi.registerFlag("max-budget-usd", {
		type: "string",
		description: "Stop once session spend reaches x USD (positive number); warns at 80% and exits with code 2",
	});
	pi.registerFlag("output-schema", {
		type: "string",
		description: "JSON Schema file for a terminating structured_output tool; writes JSON to --output or stdout",
	});
	pi.registerFlag("output", {
		type: "string",
		description: "File to write the --output-schema JSON result to (default: stdout)",
	});

	let blocked = false;
	let stopped = false;
	let maxTurns: number | undefined;
	let maxBudgetUsd: number | undefined;
	let turnsCompleted = 0;
	let warnedBudget = false;
	let outputSchema: TObject | undefined;
	let outputFile: string | undefined;
	let structuredWritten = false;
	let structuredWroteThisTurn = false;
	let remindedStructured = false;

	const failStartup = (message: string, ctx: ExtensionContext): void => {
		blocked = true;
		stderr(`mu: ${message}`);
		setExitCode(USAGE_EXIT_CODE);
		if (ctx.hasUI) ctx.ui.notify(`mu: ${message}`, "error");
	};

	const stopForLimit = (message: string, ctx: ExtensionContext): void => {
		if (stopped) return;
		stopped = true;
		blocked = true;
		stderr(`mu: ${message}`);
		setExitCode(LIMIT_EXIT_CODE);
		if (ctx.hasUI) ctx.ui.notify(`mu: ${message}`, "warning");
		// Not the user's Esc: completion, continuation, goal and interrupted must not treat this as an interruption.
		runtime.harnessAbort = true;
		ctx.abort();
	};

	const steer = (content: string, details: Record<string, unknown>): void => {
		pi.sendMessage(
			{
				customType: HEADLESS_MESSAGE,
				content,
				display: true,
				details,
			},
			{ deliverAs: "steer" },
		);
	};

	const registerStructuredOutput = (schema: TObject, target: string | undefined): void => {
		pi.registerTool(
			defineTool({
				name: "structured_output",
				label: "Structured Output",
				description:
					"Return the final structured result matching the required JSON schema. Call this as your final action.",
				promptSnippet: "Return the final structured answer as a terminating tool call",
				promptGuidelines: [
					"Call structured_output as your final action with arguments that match its schema.",
					"After calling structured_output, do not emit another assistant response in the same turn.",
				],
				parameters: schema,
				async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
					if (!Value.Check(schema, params)) {
						const reasons = [...Value.Errors(schema, params)]
							.slice(0, 5)
							.map((error) => `${error.instancePath || "/"}: ${error.message}`)
							.join("; ");
						throw new Error(`structured_output arguments do not match the schema: ${reasons}`);
					}
					const json = `${JSON.stringify(params, null, 2)}\n`;
					if (target) {
						mkdirSync(dirname(target), { recursive: true });
						writeFileSync(target, json, "utf8");
					} else if (ctx.hasUI) {
						ctx.ui.notify(json.trimEnd(), "info");
					} else {
						stdout(json);
					}
					structuredWritten = true;
					structuredWroteThisTurn = true;
					return {
						content: [
							{
								type: "text",
								text: target ? `Saved structured output to ${target}.` : "Saved structured output.",
							},
						],
						details: params,
						terminate: true,
					};
				},
			}),
		);
	};

	pi.on(
		"session_start",
		failOpen((_event, ctx) => {
			runtime.touch(ctx);
			blocked = false;
			stopped = false;
			turnsCompleted = 0;
			warnedBudget = false;
			maxTurns = undefined;
			maxBudgetUsd = undefined;
			outputSchema = undefined;
			outputFile = undefined;
			structuredWritten = false;
			structuredWroteThisTurn = false;
			remindedStructured = false;

			const modeRaw = pi.getFlag("permission-mode");
			if (modeRaw !== undefined) {
				const mode = typeof modeRaw === "string" ? parseMode(modeRaw) : undefined;
				if (!mode) {
					failStartup(
						`invalid --permission-mode "${String(modeRaw)}". Expected one of: ${PERMISSION_MODES.join(", ")}.`,
						ctx,
					);
					return undefined;
				}
				runtime.permissionModeOverride = mode;
			}

			const turnsRaw = pi.getFlag("max-turns");
			if (turnsRaw !== undefined) {
				const parsed = typeof turnsRaw === "string" ? positiveInteger(turnsRaw) : undefined;
				if (parsed === undefined) {
					failStartup(`invalid --max-turns "${String(turnsRaw)}". Expected a positive integer.`, ctx);
					return undefined;
				}
				maxTurns = parsed;
			}

			const budgetRaw = pi.getFlag("max-budget-usd");
			if (budgetRaw !== undefined) {
				const parsed = typeof budgetRaw === "string" ? positiveNumber(budgetRaw) : undefined;
				if (parsed === undefined) {
					failStartup(`invalid --max-budget-usd "${String(budgetRaw)}". Expected a positive number.`, ctx);
					return undefined;
				}
				maxBudgetUsd = parsed;
			}

			const schemaRaw = pi.getFlag("output-schema");
			const outRaw = pi.getFlag("output");
			if (outRaw !== undefined && schemaRaw === undefined) {
				failStartup("--output requires --output-schema.", ctx);
				return undefined;
			}
			if (schemaRaw !== undefined) {
				if (typeof schemaRaw !== "string" || !schemaRaw.trim()) {
					failStartup("--output-schema requires a file path.", ctx);
					return undefined;
				}
				if (outRaw !== undefined && (typeof outRaw !== "string" || !outRaw.trim())) {
					failStartup("--output requires a file path.", ctx);
					return undefined;
				}
				const loaded = loadOutputSchema(resolve(ctx.cwd, schemaRaw));
				if (!loaded.ok) {
					failStartup(`invalid --output-schema: ${loaded.error}`, ctx);
					return undefined;
				}
				outputSchema = loaded.schema;
				outputFile = typeof outRaw === "string" ? resolve(ctx.cwd, outRaw) : undefined;
				registerStructuredOutput(outputSchema, outputFile);
			}
			return undefined;
		}),
	);

	// A bad flag or schema, or a limit already hit, stops every prompt before any model request is made.
	pi.on(
		"input",
		failOpen(() => (blocked ? { action: "handled" as const } : undefined)),
	);

	pi.on(
		"before_agent_start",
		failOpen((_event, ctx) => {
			if (blocked) return undefined;
			runtime.touch(ctx);
			if (maxBudgetUsd !== undefined) {
				const spent = sessionSpendUsd(ctx);
				if (spent >= maxBudgetUsd) {
					stopForLimit(
						`stopped at --max-budget-usd limit (${money(spent)} spent of ${money(maxBudgetUsd)} budget).`,
						ctx,
					);
					return undefined;
				}
			}
			if (maxTurns !== undefined) {
				if (turnsCompleted >= maxTurns) {
					stopForLimit(`stopped at --max-turns limit (${maxTurns} turns).`, ctx);
					return undefined;
				}
				if (maxTurns - turnsCompleted === 1) {
					return {
						message: {
							customType: HEADLESS_MESSAGE,
							content: `Turn limit: 1 turn left (--max-turns ${maxTurns}). Give your final answer in this turn.`,
							display: true,
							details: { kind: "max-turns", remaining: 1, limit: maxTurns },
						},
					};
				}
			}
			return undefined;
		}),
	);

	pi.on(
		"turn_end",
		failOpen((event, ctx) => {
			if (blocked) return undefined;
			runtime.touch(ctx);
			const message = event.message as { role?: unknown; stopReason?: unknown };
			if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") {
				return undefined;
			}
			turnsCompleted++;
			const continues = turnContinues(event.message, structuredWroteThisTurn);
			structuredWroteThisTurn = false;

			if (maxBudgetUsd !== undefined) {
				const spent = sessionSpendUsd(ctx);
				if (spent >= maxBudgetUsd) {
					stopForLimit(
						`stopped at --max-budget-usd limit (${money(spent)} spent of ${money(maxBudgetUsd)} budget).`,
						ctx,
					);
					return undefined;
				}
				if (!warnedBudget && spent >= maxBudgetUsd * 0.8) {
					warnedBudget = true;
					if (continues) {
						steer(
							`Budget check: ${money(spent)} of the ${money(maxBudgetUsd)} budget (--max-budget-usd) is spent. Wrap up and give your final answer soon.`,
							{ kind: "max-budget-usd", spent, limit: maxBudgetUsd },
						);
					}
				}
			}

			if (maxTurns !== undefined) {
				if (turnsCompleted >= maxTurns) {
					if (continues) {
						stopForLimit(`stopped at --max-turns limit (${maxTurns} turns).`, ctx);
					}
					return undefined;
				}
				if (turnsCompleted === maxTurns - 1 && continues) {
					steer(
						`Turn limit: 1 turn left (--max-turns ${maxTurns}). Wrap up and give your final answer on the next turn.`,
						{ kind: "max-turns", remaining: 1, limit: maxTurns },
					);
					return undefined;
				}
			}

			if (outputSchema && !structuredWritten && !remindedStructured && !continues) {
				remindedStructured = true;
				steer(
					"Return your final answer by calling the structured_output tool with arguments that match its schema.",
					{ kind: "output-schema" },
				);
			}
			return undefined;
		}),
	);
}
