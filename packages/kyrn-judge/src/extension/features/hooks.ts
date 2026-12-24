import {
	type AgentSettledEvent,
	type ExtensionContext,
	getAgentDir,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
	clampTimeout,
	DEFAULT_HOOK_TIMEOUT_MS,
	HOOK_EVENTS,
	type HookEvent,
	type HookSource,
	type HookSpec,
	projectHooksTrusted,
	readClaudeHooks,
	readHookList,
	readProjectHooks,
} from "../../hooks/config.ts";
import { type HookOutcome, runHook } from "../../hooks/runner.ts";
import { say } from "../../language.ts";
import { clip, failOpen, type KyrnRuntime, textOf } from "../runtime.ts";
import type { HarnessRoots } from "./inherit.ts";

/** Session entry: one hook command that ran, what became of it and how long it took. */
export const HOOK_ENTRY = "kyrn.hook";
/** Custom message: context a `SessionStart` hook gave, handed to the model with the first message of the session. */
export const HOOK_CONTEXT_MESSAGE = "kyrn.hook-context";

/** One run of a hook command, as `kyrn.hook` keeps it. The command's arguments are never kept: they may hold secrets. */
export interface HookRecord {
	readonly event: HookEvent;
	/** The hook's configured `name`, or the basename of the program it runs. */
	readonly hook: string;
	readonly source: HookSource;
	readonly outcome: "ok" | "blocked" | "timeout" | "error";
	readonly exitCode: number | null;
	readonly durationMs: number;
	/** The tool a `PreToolUse` or `PostToolUse` hook ran for. */
	readonly tool?: string;
}

const HOOK_DEFAULTS = {
	enabled: true,
	/** Also run the command hooks of Claude Code's `~/.claude/settings.json`. Off: another tool's shell commands run only when asked for. */
	inheritClaude: false,
	/** Run the hooks of a trusted project's `.mu/settings.json` and `.mu/mu.json`. */
	project: true,
	/** How long one hook command may run before it is killed, when the hook sets no `timeoutMs` of its own. */
	timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
	PreToolUse: [] as unknown[],
	PostToolUse: [] as unknown[],
	UserPromptSubmit: [] as unknown[],
	SessionStart: [] as unknown[],
	Stop: [] as unknown[],
	Notification: [] as unknown[],
};

/** How much of a tool's output is sent to a `PostToolUse` hook on stdin. */
const MAX_TOOL_RESPONSE_CHARS = 100_000;

/** What running every hook of one event came to. */
interface EventResult {
	/** The first hook that blocked, with its reason. */
	readonly blocked?: string;
	readonly contexts: readonly string[];
	/** The tool input after any `hookSpecificOutput.updatedInput` rewrite. */
	readonly updatedInput?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Declarative lifecycle hooks (`features.hooks` in `~/.mu/agent/mu.json`, and in a trusted project's `.mu/settings.json`
 * or `.mu/mu.json`): shell commands that run on six events of a session and can observe, add context, or stop a tool
 * call or a prompt. The wire format follows Claude Code and Gemini CLI, so a script written for either ports over:
 *
 * - `PreToolUse` (pi's `tool_call`, registered non-final and before the permission gate, so the gate judges the call a
 *   hook may have rewritten): exit 2, or exit 0 with `{"decision":"block","reason":"…"}` or
 *   `hookSpecificOutput.permissionDecision: "deny"`, blocks the call with that reason; `hookSpecificOutput.updatedInput`
 *   replaces the call's input.
 * - `PostToolUse` (`tool_result`): `additionalContext` (or plain stdout) is appended to the result the model reads;
 *   exit 2 appends stderr as feedback, as Claude Code does.
 * - `UserPromptSubmit` (`input`): exit 2 or a block decision drops the prompt and shows the reason to the user;
 *   context is appended to the prompt.
 * - `SessionStart` (`session_start`): context is given to the model with the session's first message.
 * - `Stop` (`agent_settled`) and `Notification` (a permission or `ask_user` wait, and `agent_settled`): advisory; their
 *   exit codes change nothing.
 *
 * Every hook gets the event as JSON on stdin, runs with `withoutCredentials(process.env)`, is killed at `timeoutMs`,
 * and fails open: any other exit code, a spawn failure, a timeout or malformed stdout warns once per hook and session
 * and lets the run go on.
 */
export function registerHooks(runtime: KyrnRuntime, roots: HarnessRoots | undefined): void {
	const options = runtime.options("hooks", HOOK_DEFAULTS);
	if (!options.enabled) return;
	const { pi } = runtime;
	const defaultTimeoutMs = clampTimeout(options.timeoutMs);
	/** The hooks in effect for one project folder, read once per session. */
	let loaded: { cwd: string; specs: HookSpec[] } | undefined;
	/** Hooks that already warned in this session, by event, source and label. */
	const warned = new Set<string>();
	/** What `/status` reports of this session's hook runs. */
	const tally = { runs: 0, blocked: 0, failed: 0 };
	runtime.hookRuns = () => ({ ...tally });
	/** Context from `SessionStart` hooks, waiting for the session's first user message. */
	let startContext: string[] = [];

	const specsFor = (ctx: ExtensionContext): readonly HookSpec[] => {
		if (loaded && loaded.cwd === ctx.cwd) return loaded.specs;
		const specs: HookSpec[] = [];
		const problems: string[] = [];
		for (const event of HOOK_EVENTS) {
			const read = readHookList(event, options[event], "user", defaultTimeoutMs);
			specs.push(...read.specs);
			problems.push(...read.problems.map((problem) => `features.hooks.${problem}`));
		}
		if (options.project) {
			const project = readProjectHooks(ctx.cwd, defaultTimeoutMs);
			problems.push(...project.problems);
			if (project.files.length > 0) {
				if (projectHooksTrusted(ctx, roots?.agentDir ?? getAgentDir())) specs.push(...project.specs);
				else {
					problems.push(
						`${project.files.join(", ")} declares hooks, which mu ignores until you trust the project (/trust).`,
					);
				}
			}
		}
		if (options.inheritClaude && roots) {
			const claude = readClaudeHooks(roots.home, defaultTimeoutMs);
			specs.push(...claude.specs);
			problems.push(...claude.problems);
		}
		for (const problem of problems) if (!runtime.problems.includes(problem)) runtime.problems.push(problem);
		loaded = { cwd: ctx.cwd, specs };
		return specs;
	};

	const warnOnce = (ctx: ExtensionContext, spec: HookSpec, detail: string): void => {
		const key = `${spec.event}\0${spec.source}\0${spec.label}`;
		if (warned.has(key)) return;
		warned.add(key);
		if (!ctx.hasUI) return;
		ctx.ui.notify(
			say({
				zh: `钩子 ${spec.label}（${spec.event}）没有正常完成：${detail}。mu 已继续运行。`,
				en: `Hook ${spec.label} (${spec.event}) didn't finish cleanly: ${detail}. mu carried on without it.`,
			}),
			"warning",
		);
	};

	/**
	 * Runs every hook of `event` in the order they were configured, stopping at the first block unless the event is
	 * advisory. `fields.tool_input`, when present, is updated between hooks so a later hook sees an earlier rewrite.
	 */
	const runEvent = async (
		event: HookEvent,
		ctx: ExtensionContext,
		fields: Record<string, unknown>,
		settings: { tool?: string; plainStdoutIsContext: boolean; advisory: boolean },
	): Promise<EventResult> => {
		const matching = specsFor(ctx).filter(
			(spec) => spec.event === event && (!spec.matcher || !settings.tool || spec.matcher.test(settings.tool)),
		);
		if (matching.length === 0) return { contexts: [] };
		const contexts: string[] = [];
		let updatedInput: Record<string, unknown> | undefined;
		for (const spec of matching) {
			const payload = {
				session_id: runtime.sessionId,
				cwd: ctx.cwd,
				hook_event_name: event,
				event,
				permission_mode: runtime.permissionMode?.() ?? "judge",
				judge: runtime.judgeLabel,
				...fields,
			};
			const run = await runHook(spec, payload, {
				cwd: ctx.cwd,
				signal: ctx.signal,
				plainStdoutIsContext: settings.plainStdoutIsContext,
			});
			// The run was stopped while the hook ran: nothing to record, nothing to warn about, nothing to act on.
			if (ctx.signal?.aborted) return { contexts: [] };
			const outcome: HookOutcome = run.outcome;
			const recorded: HookRecord["outcome"] = outcome.kind === "blocked" && settings.advisory ? "ok" : outcome.kind;
			const entry: HookRecord = {
				event,
				hook: spec.label,
				source: spec.source,
				outcome: recorded,
				exitCode: run.exitCode,
				durationMs: run.durationMs,
				...(settings.tool ? { tool: settings.tool } : {}),
			};
			pi.appendEntry(HOOK_ENTRY, entry);
			tally.runs++;
			if (recorded === "blocked") tally.blocked++;
			if (recorded === "timeout" || recorded === "error") tally.failed++;
			switch (outcome.kind) {
				case "ok":
					if (outcome.context) contexts.push(outcome.context);
					if (outcome.updatedInput) {
						updatedInput = outcome.updatedInput;
						fields.tool_input = updatedInput;
					}
					break;
				case "blocked":
					if (!settings.advisory) return { blocked: outcome.reason, contexts, updatedInput };
					break;
				case "timeout":
					warnOnce(ctx, spec, `it ran past ${spec.timeoutMs} ms and was stopped`);
					break;
				case "error":
					warnOnce(ctx, spec, outcome.detail);
					break;
			}
		}
		return { contexts, ...(updatedInput ? { updatedInput } : {}) };
	};

	/** A `Notification` hook for something waiting on the user. Advisory and not waited on: the dialog opens at once. */
	const notifyWait = (kind: "permission_prompt" | "question", message: string): void => {
		const ctx = runtime.ctx;
		if (!ctx) return;
		void runEvent(
			"Notification",
			ctx,
			{ notification_type: kind, message },
			{
				plainStdoutIsContext: false,
				advisory: true,
			},
		).catch(() => {});
	};

	pi.on(
		"session_start",
		failOpen<SessionStartEvent, undefined>(async (event, ctx) => {
			runtime.touch(ctx);
			loaded = undefined;
			warned.clear();
			startContext = [];
			const result = await runEvent(
				"SessionStart",
				ctx,
				{ source: event.reason },
				{ plainStdoutIsContext: true, advisory: true },
			);
			startContext = [...result.contexts];
			return undefined;
		}),
	);

	pi.on(
		"before_agent_start",
		failOpen((event, ctx) => {
			runtime.touch(ctx);
			if (event.messageType !== "user" || startContext.length === 0) return undefined;
			const notes = startContext;
			startContext = [];
			return {
				message: {
					customType: HOOK_CONTEXT_MESSAGE,
					content: `[Context from a SessionStart hook]\n${notes.join("\n\n")}`,
					display: false,
				},
			};
		}),
	);

	pi.on(
		"input",
		failOpen(async (event, ctx) => {
			runtime.touch(ctx);
			if (event.source === "extension" || !event.text.trim()) return undefined;
			const result = await runEvent(
				"UserPromptSubmit",
				ctx,
				{ prompt: event.text },
				{ plainStdoutIsContext: true, advisory: false },
			);
			if (result.blocked !== undefined) {
				// The prompt does not reach the model; the person who wrote it is told why.
				if (ctx.hasUI) ctx.ui.notify(result.blocked, "warning");
				return { action: "handled" as const };
			}
			if (result.contexts.length === 0) return undefined;
			return {
				action: "transform" as const,
				text: `${event.text}\n\n[Context from a UserPromptSubmit hook]\n${result.contexts.join("\n\n")}`,
				...(event.images ? { images: event.images } : {}),
			};
		}),
	);

	// Not final, and registered before permissions: a hook may rewrite the call, and the final gates (guard, constraints,
	// plan, permissions) then judge and run what the hook left. A hook that blocks stops the call before the gate runs.
	pi.on(
		"tool_call",
		failOpen(async (event, ctx) => {
			runtime.touch(ctx);
			const result = await runEvent(
				"PreToolUse",
				ctx,
				{ tool_name: event.toolName, tool_input: event.input, tool_use_id: event.toolCallId },
				{ tool: event.toolName, plainStdoutIsContext: false, advisory: false },
			);
			if (result.blocked !== undefined) return { block: true, reason: result.blocked };
			if (result.updatedInput) {
				const input = event.input as Record<string, unknown>;
				for (const key of Object.keys(input)) delete input[key];
				Object.assign(input, result.updatedInput);
			}
			return undefined;
		}),
	);

	pi.on(
		"tool_result",
		failOpen(async (event, ctx) => {
			runtime.touch(ctx);
			const result = await runEvent(
				"PostToolUse",
				ctx,
				{
					tool_name: event.toolName,
					tool_input: event.input,
					tool_response: {
						text: clip(textOf(event.content), MAX_TOOL_RESPONSE_CHARS),
						isError: event.isError,
					},
					tool_use_id: event.toolCallId,
				},
				{ tool: event.toolName, plainStdoutIsContext: true, advisory: false },
			);
			const notes = [
				...(result.blocked !== undefined ? [`[Feedback from a PostToolUse hook]\n${result.blocked}`] : []),
				...(result.contexts.length > 0
					? [`[Context from a PostToolUse hook]\n${result.contexts.join("\n\n")}`]
					: []),
			];
			if (notes.length === 0) return undefined;
			return {
				content: [...event.content, { type: "text" as const, text: notes.join("\n\n") }],
				// pi drops structuredContent when content is replaced without it (core/extensions/runner.ts).
				...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
			};
		}),
	);

	pi.on(
		"agent_settled",
		failOpen<AgentSettledEvent, undefined>(async (event, ctx) => {
			runtime.touch(ctx);
			await runEvent(
				"Stop",
				ctx,
				{ aborted: event.aborted, stop_hook_active: false },
				{ plainStdoutIsContext: false, advisory: true },
			);
			await runEvent(
				"Notification",
				ctx,
				{
					notification_type: "run_settled",
					message: event.aborted ? "mu stopped." : "mu finished and is waiting for your next message.",
				},
				{ plainStdoutIsContext: false, advisory: true },
			);
			return undefined;
		}),
	);

	runtime.observe("permissions.request", (payload) => {
		const summary = isRecord(payload) && typeof payload.summary === "string" ? payload.summary : "a step";
		notifyWait("permission_prompt", `mu needs your permission: ${clip(summary, 160)}`);
	});
	runtime.observe("question.asked", (payload) => {
		const question = isRecord(payload) && typeof payload.question === "string" ? payload.question : "a question";
		notifyWait("question", `mu is asking: ${clip(question, 160)}`);
	});
}
