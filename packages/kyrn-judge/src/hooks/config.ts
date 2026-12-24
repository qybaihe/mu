/**
 * Which lifecycle hooks a session runs, read from the user's `mu.json` (`features.hooks`), a trusted project's
 * `.mu/settings.json` and `.mu/mu.json`, and, only when the user asks for it, Claude Code's `~/.claude/settings.json`.
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionContext,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { CONFIG_FILE } from "../naming.ts";

export const HOOK_EVENTS = [
	"PreToolUse",
	"PostToolUse",
	"UserPromptSubmit",
	"SessionStart",
	"Stop",
	"Notification",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];
/** Where a hook was configured: the user's mu.json, a trusted project's .mu folder, or ~/.claude/settings.json. */
export type HookSource = "user" | "project" | "claude";

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MIN_HOOK_TIMEOUT_MS = 100;
export const MAX_HOOK_TIMEOUT_MS = 120_000;

/** One hook command, ready to run. */
export interface HookSpec {
	readonly event: HookEvent;
	/** The command line, run by the platform's shell (`/bin/sh -c`, `cmd.exe /d /s /c`). */
	readonly command: string;
	/** Tool-name filter for `PreToolUse` and `PostToolUse`; undefined matches every tool. */
	readonly matcher?: RegExp;
	readonly timeoutMs: number;
	readonly source: HookSource;
	/** Short name for the session entry and warnings: never the command's arguments, which may hold secrets. */
	readonly label: string;
}

export interface ReadHooks {
	readonly specs: HookSpec[];
	readonly problems: string[];
}

/** A hook's time limit, held between `MIN_HOOK_TIMEOUT_MS` and `MAX_HOOK_TIMEOUT_MS`. */
export function clampTimeout(value: unknown, fallback: number = DEFAULT_HOOK_TIMEOUT_MS): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, Math.round(raw)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A short name for a hook that is safe to keep in a session file: its configured `name`, else the basename of the
 * program it runs. Arguments are left out (a `--token …` or an `osascript -e …` text does not belong in the ledger),
 * and so are leading `VAR=value` assignments.
 */
export function hookLabel(command: string, name?: unknown): string {
	if (typeof name === "string" && name.trim()) return name.trim().slice(0, 60);
	const token = command
		.trim()
		.split(/\s+/)
		.find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
	const program = (token ?? "").replace(/^["']|["']$/g, "").replaceAll("\\", "/");
	const base = basename(program);
	return (base && !base.includes("=") ? base : "hook").slice(0, 60);
}

/** Compiles a `matcher`. Empty and `*` (Claude Code's "every tool") match everything; a bad regex is a problem. */
function compileMatcher(raw: unknown, ignoreCase: boolean): { matcher?: RegExp; problem?: string } {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "string") return { problem: "matcher must be a regular expression written as text" };
	const pattern = raw.trim();
	if (pattern === "" || pattern === "*") return {};
	try {
		return { matcher: new RegExp(pattern, ignoreCase ? "i" : "") };
	} catch (error) {
		return {
			problem: `matcher ${JSON.stringify(pattern)} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * Reads one event's list of hooks, in either shape:
 * - flat: `{ "command": "…", "matcher": "bash|write", "timeoutMs": 5000, "name": "guard" }`
 * - Claude Code's groups: `{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "…", "timeout": 30 }] }`,
 *   where `timeout` is in seconds as Claude Code writes it. Only `command` hooks are run; Claude Code's `prompt`,
 *   `agent` and `http` hooks are skipped.
 *
 * Matchers from `~/.claude/settings.json` are case-insensitive, so Claude Code's `"Bash"` matches mu's `bash`.
 */
export function readHookList(
	event: HookEvent,
	value: unknown,
	source: HookSource,
	defaultTimeoutMs: number,
): ReadHooks {
	if (value === undefined) return { specs: [], problems: [] };
	if (!Array.isArray(value)) return { specs: [], problems: [`${event}: expected a list of hooks`] };
	const specs: HookSpec[] = [];
	const problems: string[] = [];
	const claude = source === "claude";
	value.forEach((item, index) => {
		const where = `${event}[${index}]`;
		if (!isRecord(item)) {
			problems.push(`${where}: expected an object with a command`);
			return;
		}
		const { matcher, problem } = compileMatcher(item.matcher, claude);
		if (problem) {
			problems.push(`${where}: ${problem}`);
			return;
		}
		const add = (entry: Record<string, unknown>, timeoutMs: unknown, at: string) => {
			if (typeof entry.command !== "string" || !entry.command.trim()) {
				problems.push(`${at}: command must be non-empty text`);
				return;
			}
			specs.push({
				event,
				command: entry.command,
				...(matcher ? { matcher } : {}),
				timeoutMs: clampTimeout(timeoutMs, defaultTimeoutMs),
				source,
				label: hookLabel(entry.command, entry.name),
			});
		};
		if (Array.isArray(item.hooks)) {
			item.hooks.forEach((sub, subIndex) => {
				if (!isRecord(sub)) return;
				if (sub.type !== undefined && sub.type !== "command") return;
				const seconds =
					typeof sub.timeout === "number" && Number.isFinite(sub.timeout) ? sub.timeout * 1000 : undefined;
				add(sub, sub.timeoutMs ?? seconds, `${where}.hooks[${subIndex}]`);
			});
			return;
		}
		add(item, item.timeoutMs, where);
	});
	return { specs, problems };
}

/** Reads an object keyed by event name (`{ "PreToolUse": [...] }`). `declared`: it named at least one event mu runs. */
function readEventMap(value: unknown, source: HookSource, defaultTimeoutMs: number): ReadHooks & { declared: boolean } {
	if (!isRecord(value))
		return { specs: [], problems: ["hooks must be an object keyed by event name"], declared: false };
	const specs: HookSpec[] = [];
	const problems: string[] = [];
	let declared = false;
	for (const event of HOOK_EVENTS) {
		if (!(event in value)) continue;
		declared = true;
		const read = readHookList(event, value[event], source, defaultTimeoutMs);
		specs.push(...read.specs);
		problems.push(...read.problems);
	}
	return { specs, problems, declared };
}

function readJson(file: string): { value?: unknown; problem?: string } {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		return { problem: `${file} could not be read: ${error instanceof Error ? error.message : String(error)}` };
	}
	try {
		return { value: JSON.parse(text) as unknown };
	} catch (error) {
		return { problem: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * May a repository's own hook files run? pi asks about trust only when it finds resources it knows need it, and
 * `.mu/settings.json` is one of them while `.mu/mu.json` is not. So pi's word counts when it actually had to ask;
 * otherwise a saved `/trust` decision for this folder is required (the same rule as `lsp.ts`'s project servers).
 */
export function projectHooksTrusted(
	ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
	agentDir: string,
): boolean {
	if (!ctx.isProjectTrusted()) return false;
	if (hasTrustRequiringProjectResources(ctx.cwd)) return true;
	try {
		return new ProjectTrustStore(agentDir).get(ctx.cwd) === true;
	} catch {
		return false;
	}
}

/** What a project's `.mu/settings.json` and `.mu/mu.json` declare. `files`: those of them that name hooks. */
export interface ProjectHooks extends ReadHooks {
	readonly files: readonly string[];
}

/**
 * The hooks a project declares: top-level `hooks` in `.mu/settings.json` (pi's project settings, and the key Claude
 * Code's settings use) and `features.hooks` in `.mu/mu.json` (as in the user's own `mu.json`). A project only adds
 * hooks; nothing in it can switch off the user's own.
 */
export function readProjectHooks(cwd: string, defaultTimeoutMs: number): ProjectHooks {
	const dir = join(cwd, CONFIG_DIR_NAME);
	const specs: HookSpec[] = [];
	const problems: string[] = [];
	const files: string[] = [];
	const take = (file: string, map: unknown) => {
		const read = readEventMap(map, "project", defaultTimeoutMs);
		specs.push(...read.specs);
		problems.push(...read.problems.map((problem) => `${file}: ${problem}`));
		if (read.declared) files.push(file);
	};

	const settings = join(dir, "settings.json");
	const fromSettings = readJson(settings);
	if (fromSettings.problem) problems.push(fromSettings.problem);
	else if (isRecord(fromSettings.value) && fromSettings.value.hooks !== undefined)
		take(settings, fromSettings.value.hooks);

	const muFile = join(dir, CONFIG_FILE);
	const fromMu = readJson(muFile);
	if (fromMu.problem) problems.push(fromMu.problem);
	else if (isRecord(fromMu.value) && isRecord(fromMu.value.features) && isRecord(fromMu.value.features.hooks))
		take(muFile, fromMu.value.features.hooks);

	return { specs, problems, files };
}

/** The hooks of Claude Code's `~/.claude/settings.json`, read only when `features.hooks.inheritClaude` is true. */
export function readClaudeHooks(home: string, defaultTimeoutMs: number): ReadHooks {
	const file = join(home, ".claude", "settings.json");
	const read = readJson(file);
	if (read.problem) return { specs: [], problems: [read.problem] };
	if (!isRecord(read.value) || read.value.hooks === undefined) return { specs: [], problems: [] };
	const parsed = readEventMap(read.value.hooks, "claude", defaultTimeoutMs);
	return { specs: parsed.specs, problems: parsed.problems.map((problem) => `${file}: ${problem}`) };
}
