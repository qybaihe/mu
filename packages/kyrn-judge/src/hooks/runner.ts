/**
 * Runs one lifecycle hook: the event as JSON on stdin, the command line through the platform's shell, none of mu's
 * credentials in its environment, and the whole process tree killed when its time is up. Every way a hook can fail
 * (a bad exit code, a spawn error, a timeout, malformed JSON on stdout) comes back as data, never as a throw.
 */
import { spawn } from "node:child_process";
import { withoutCredentials } from "@earendil-works/pi-coding-agent";
import { killPlan, runKillStep } from "../process-tree.ts";
import type { HookSpec } from "./config.ts";

/** What one hook run came to. `blocked` carries the reason; `ok` may carry context to add or a rewritten tool input. */
export type HookOutcome =
	| { readonly kind: "ok"; readonly context?: string; readonly updatedInput?: Record<string, unknown> }
	| { readonly kind: "blocked"; readonly reason: string }
	| { readonly kind: "timeout" }
	| { readonly kind: "error"; readonly detail: string };

export interface HookRun {
	readonly outcome: HookOutcome;
	/** The shell's exit code, or null when it was killed by a signal or never started. */
	readonly exitCode: number | null;
	readonly durationMs: number;
}

export interface RunHookOptions {
	readonly cwd: string;
	/** Default `process.env`. Credentials are stripped from it before the hook starts (`withoutCredentials`). */
	readonly env?: NodeJS.ProcessEnv;
	/** Stops the hook when the run it belongs to is stopped. */
	readonly signal?: AbortSignal;
	/**
	 * Take non-JSON stdout as context, as Gemini CLI's hooks write it. On for `PostToolUse`, `UserPromptSubmit` and
	 * `SessionStart`; off for `PreToolUse`, `Stop` and `Notification`, whose stdout is not shown to the model.
	 */
	readonly plainStdoutIsContext: boolean;
}

/** How much of stdout and of stderr is read. Past this a hook is writing a file, not an answer. */
const MAX_CAPTURE_CHARS = 65_536;
/** How much context one hook may add to the conversation. */
const MAX_CONTEXT_CHARS = 10_000;
/** After the shell exits, how long to wait for its pipes to close: a child it left behind may still hold them open. */
const DRAIN_MS = 150;
/** After a kill, how long to wait for `close` before giving up on the pipes. */
const KILL_WAIT_MS = 1000;

/**
 * Hook commands are command lines (`./guard.sh --strict`, `osascript -e …`), so they run through a shell.
 * Windows: `cmd /s /c` drops the first and the last quote of the line after it, so the line goes inside one more
 * pair of quotes, passed verbatim (as `test/fixtures/launcher.ts` and `packs/exec.ts` do): without that,
 * `"C:\…\node.exe" -e "…"` would reach cmd.exe as `C:\…\node.exe" -e "…`.
 */
export function shellCommand(
	command: string,
	platform: NodeJS.Platform = process.platform,
	comSpec: string | undefined = process.env.ComSpec,
): { file: string; args: string[]; verbatim: boolean } {
	if (platform === "win32") {
		return { file: comSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
	}
	return { file: "/bin/sh", args: ["-c", command], verbatim: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

const clipContext = (text: string) =>
	text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n[cut by mu]` : text;

/**
 * Reads a hook's stdout on exit 0. JSON is read for Claude Code's fields (`decision: "block"` with `reason`,
 * `hookSpecificOutput.permissionDecision: "deny"`, `hookSpecificOutput.additionalContext`,
 * `hookSpecificOutput.updatedInput`, `continue: false` with `stopReason`) and Gemini CLI's top-level
 * `additionalContext`. Anything that starts with `{` and is not a JSON object is malformed; other text is context
 * when `plainIsContext` is on, and ignored otherwise.
 */
export function parseHookStdout(raw: string, plainIsContext: boolean): HookOutcome {
	const text = raw.trim();
	if (!text) return { kind: "ok" };
	if (!text.startsWith("{")) return plainIsContext ? { kind: "ok", context: clipContext(text) } : { kind: "ok" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: "error", detail: "printed malformed JSON on stdout" };
	}
	if (!isRecord(parsed)) return { kind: "error", detail: "printed JSON on stdout that is not an object" };
	const specific = isRecord(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : undefined;
	if (parsed.decision === "block") {
		return { kind: "blocked", reason: textField(parsed.reason) ?? "Blocked by a hook." };
	}
	if (specific?.permissionDecision === "deny") {
		return { kind: "blocked", reason: textField(specific.permissionDecisionReason) ?? "Blocked by a hook." };
	}
	if (parsed.continue === false) {
		return { kind: "blocked", reason: textField(parsed.stopReason) ?? "Blocked by a hook." };
	}
	const context = textField(specific?.additionalContext) ?? textField(parsed.additionalContext);
	const updatedInput = isRecord(specific?.updatedInput) ? specific.updatedInput : undefined;
	return {
		kind: "ok",
		...(context ? { context: clipContext(context) } : {}),
		...(updatedInput ? { updatedInput } : {}),
	};
}

/** Runs `spec` with `payload` as JSON on stdin. Never throws and never outlives `spec.timeoutMs` by much. */
export function runHook(
	spec: HookSpec,
	payload: Readonly<Record<string, unknown>>,
	options: RunHookOptions,
): Promise<HookRun> {
	const startedAt = Date.now();
	const elapsed = () => Date.now() - startedAt;
	if (options.signal?.aborted) {
		return Promise.resolve({ outcome: { kind: "error", detail: "canceled" }, exitCode: null, durationMs: 0 });
	}
	const shell = shellCommand(spec.command);
	const input = JSON.stringify(payload);
	const env: NodeJS.ProcessEnv = {
		...withoutCredentials(options.env ?? process.env),
		MU_PROJECT_DIR: options.cwd,
		MU_HOOK_EVENT: spec.event,
	};

	return new Promise<HookRun>((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(shell.file, shell.args, {
				cwd: options.cwd,
				env,
				// POSIX: its own process group, so a timeout kills what the shell started too (killPlan signals -pid).
				detached: process.platform !== "win32",
				windowsHide: true,
				windowsVerbatimArguments: shell.verbatim,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({
				outcome: {
					kind: "error",
					detail: `could not start: ${error instanceof Error ? error.message : String(error)}`,
				},
				exitCode: null,
				durationMs: elapsed(),
			});
			return;
		}

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let canceled = false;
		let settled = false;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (outcome: HookOutcome, exitCode: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (drainTimer) clearTimeout(drainTimer);
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve({ outcome, exitCode, durationMs: elapsed() });
		};

		const kill = () => {
			if (child.pid !== undefined) runKillStep(killPlan(child.pid, true, process.platform));
			else child.kill("SIGKILL");
			// A grandchild outside the killed group may keep a pipe open; do not wait on it forever.
			killTimer ??= setTimeout(() => {
				finish(timedOut ? { kind: "timeout" } : { kind: "error", detail: "canceled" }, null);
			}, KILL_WAIT_MS);
		};

		const onAbort = () => {
			canceled = true;
			kill();
		};

		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			kill();
		}, spec.timeoutMs);

		options.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (stdout.length < MAX_CAPTURE_CHARS) stdout += chunk.slice(0, MAX_CAPTURE_CHARS - stdout.length);
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < MAX_CAPTURE_CHARS) stderr += chunk.slice(0, MAX_CAPTURE_CHARS - stderr.length);
		});
		// A hook that exits without reading stdin closes the pipe under our write.
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);

		const conclude = (code: number | null) => {
			if (timedOut) return finish({ kind: "timeout" }, code);
			if (canceled) return finish({ kind: "error", detail: "canceled" }, code);
			if (code === 0) return finish(parseHookStdout(stdout, options.plainStdoutIsContext), code);
			if (code === 2) {
				const reason = stderr.trim() || stdout.trim() || `Blocked by the ${spec.label} hook.`;
				return finish({ kind: "blocked", reason }, code);
			}
			const note = stderr.trim().split(/\r?\n/, 1)[0]?.slice(0, 200);
			return finish({ kind: "error", detail: `exited with code ${code ?? "null"}${note ? `: ${note}` : ""}` }, code);
		};

		child.once("error", (error) => {
			finish({ kind: "error", detail: `could not start: ${error.message}` }, null);
		});
		child.once("exit", (code) => {
			// Wait briefly for the last of stdout and stderr, then read what arrived.
			drainTimer = setTimeout(() => conclude(code), DRAIN_MS);
		});
		child.once("close", (code) => {
			conclude(code);
		});
	});
}
