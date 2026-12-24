import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionUIContext, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../../coding-agent/test/suite/harness.ts";
import { parseConfig } from "../src/config.ts";
import { HOOK_CONTEXT_MESSAGE, HOOK_ENTRY, type HookRecord } from "../src/extension/features/hooks.ts";
import { createKyrnJudgeExtension, type FeatureName } from "../src/extension/kyrn-judge.ts";
import type { KyrnPresentationEvent } from "../src/extension/presentation.ts";
import {
	clampTimeout,
	DEFAULT_HOOK_TIMEOUT_MS,
	hookLabel,
	MAX_HOOK_TIMEOUT_MS,
	readHookList,
} from "../src/hooks/config.ts";
import { parseHookStdout, shellCommand } from "../src/hooks/runner.ts";
import { MockJudgeProvider, type MockResponder } from "../src/providers/mock.ts";
import type { Answer } from "../src/types.ts";

const approve: Answer = { type: "choice", choice: "needed", probabilities: { needed: 0.96 } };

/**
 * A string as a single-quoted JavaScript literal, for scripts passed to `nodeHook`: it holds no double quote, which
 * `cmd.exe`'s quoting could not carry, and `nodeHook` escapes the single quotes for `/bin/sh`.
 */
function jsString(value: string): string {
	return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/**
 * A hook command that runs `script` with this Node, quoted for the platform's shell: `/bin/sh -c` on POSIX (single
 * quotes, so `$` and backticks in the script stay literal), `cmd.exe /d /s /c` on Windows (so scripts use single
 * quotes inside JavaScript and never a double quote).
 */
function nodeHook(script: string): string {
	return process.platform === "win32"
		? `"${process.execPath}" -e "${script}"`
		: `'${process.execPath}' -e '${script.replaceAll("'", "'\\''")}'`;
}

/** A hook command that appends `line` (plus a newline) to `file`, then exits 0. */
function appendHook(file: string, expression: string): string {
	return nodeHook(
		`const fs=require('node:fs');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const e=JSON.parse(s);fs.appendFileSync(${jsString(file)},(${expression})+'\\n');});`,
	);
}

describe("hook configuration", () => {
	it("names a hook by its configured name or its program's basename, never by its arguments", () => {
		expect(hookLabel("./scripts/guard.sh --token secret-value")).toBe("guard.sh");
		expect(hookLabel(`osascript -e 'display notification "done"'`)).toBe("osascript");
		expect(hookLabel("HOOK_TOKEN=secret-value /usr/local/bin/check --strict")).toBe("check");
		expect(hookLabel("node x.js", "formatter")).toBe("formatter");
		expect(hookLabel("   ")).toBe("hook");
	});

	it("holds every timeout between the floor and the ceiling", () => {
		expect(clampTimeout(undefined)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
		expect(clampTimeout(1)).toBe(100);
		expect(clampTimeout(10_000_000)).toBe(MAX_HOOK_TIMEOUT_MS);
		expect(clampTimeout(2500)).toBe(2500);
	});

	it("reads both the flat shape and Claude Code's matcher groups, and reports bad entries", () => {
		const flat = readHookList(
			"PreToolUse",
			[{ command: "./a.sh", matcher: "bash|write", timeoutMs: 500 }],
			"user",
			10_000,
		);
		expect(flat.problems).toEqual([]);
		expect(flat.specs).toHaveLength(1);
		expect(flat.specs[0]).toMatchObject({ event: "PreToolUse", command: "./a.sh", timeoutMs: 500, source: "user" });
		expect(flat.specs[0].matcher?.test("write")).toBe(true);
		expect(flat.specs[0].matcher?.test("read")).toBe(false);

		// Claude Code's groups: `timeout` in seconds, `*` matches every tool, `"Bash"` matches mu's `bash`.
		const claude = readHookList(
			"PreToolUse",
			[
				{ matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh", timeout: 3 }] },
				{
					matcher: "*",
					hooks: [
						{ type: "command", command: "./all.sh" },
						{ type: "prompt", prompt: "skip me" },
					],
				},
			],
			"claude",
			10_000,
		);
		expect(claude.problems).toEqual([]);
		expect(claude.specs.map((spec) => [spec.label, spec.timeoutMs])).toEqual([
			["guard.sh", 3000],
			["all.sh", 10_000],
		]);
		expect(claude.specs[0].matcher?.test("bash")).toBe(true);
		expect(claude.specs[1].matcher).toBeUndefined();

		const bad = readHookList("PreToolUse", [{ command: "" }, { command: "x", matcher: "(" }, "nope"], "user", 10_000);
		expect(bad.specs).toEqual([]);
		expect(bad.problems).toHaveLength(3);
	});

	it("wraps a Windows command line in one more pair of quotes, since cmd /s /c drops the outer ones", () => {
		const line = `"C:\\Program Files\\nodejs\\node.exe" -e "process.exit(2)"`;
		expect(shellCommand(line, "win32", "C:\\Windows\\system32\\cmd.exe")).toEqual({
			file: "C:\\Windows\\system32\\cmd.exe",
			args: ["/d", "/s", "/c", `""C:\\Program Files\\nodejs\\node.exe" -e "process.exit(2)""`],
			verbatim: true,
		});
		expect(shellCommand("./guard.sh --strict", "darwin")).toEqual({
			file: "/bin/sh",
			args: ["-c", "./guard.sh --strict"],
			verbatim: false,
		});
	});

	it("reads a hook's stdout on exit 0", () => {
		expect(parseHookStdout("", true)).toEqual({ kind: "ok" });
		expect(parseHookStdout("plain note", true)).toEqual({ kind: "ok", context: "plain note" });
		expect(parseHookStdout("plain note", false)).toEqual({ kind: "ok" });
		expect(parseHookStdout('{"decision":"block","reason":"no force push"}', false)).toEqual({
			kind: "blocked",
			reason: "no force push",
		});
		expect(
			parseHookStdout(
				'{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"nope"}}',
				false,
			),
		).toEqual({ kind: "blocked", reason: "nope" });
		expect(
			parseHookStdout(
				'{"hookSpecificOutput":{"additionalContext":"from claude","updatedInput":{"command":"ls"}}}',
				false,
			),
		).toEqual({ kind: "ok", context: "from claude", updatedInput: { command: "ls" } });
		expect(parseHookStdout('{"additionalContext":"from gemini"}', true)).toEqual({
			kind: "ok",
			context: "from gemini",
		});
		expect(parseHookStdout("{not json", true)).toMatchObject({ kind: "error" });
		expect(parseHookStdout("{1:2}", true)).toMatchObject({ kind: "error" });
	});
});

describe("lifecycle hooks in a session", () => {
	const harnesses: Harness[] = [];
	const temps: string[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (temps.length > 0) rmSync(temps.pop() as string, { recursive: true, force: true });
	});

	const temp = (prefix: string) => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		temps.push(dir);
		return dir;
	};

	interface Setup {
		readonly hooks?: Record<string, unknown> | false;
		readonly features?: Record<string, unknown>;
		readonly only?: readonly FeatureName[];
		readonly responder?: MockResponder;
		readonly pick?: (options: string[]) => string | undefined;
		readonly home?: string;
		readonly trusted?: boolean;
		readonly tools?: readonly string[];
		/** Runs after the harness exists and before `session_start`, as files on disk do before a session starts. */
		readonly prepare?: (harness: Harness) => void;
	}

	async function start(setup: Setup = {}) {
		const ran: string[] = [];
		const tool = (name: string): AgentTool => ({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}, { additionalProperties: true }),
			execute: async (_id, params) => {
				const input = params as { command?: string; path?: string };
				ran.push(`${name} ${input.command ?? input.path ?? ""}`);
				return { content: [{ type: "text", text: `output of ${name}` }], details: {} };
			},
		});
		const judge = new MockJudgeProvider(setup.responder ?? (() => ({ verdict: approve })));
		const events: KyrnPresentationEvent[] = [];
		const harness = await createHarness({
			tools: (setup.tools ?? ["bash", "read", "write", "edit"]).map(tool),
			extensionFactories: [
				createKyrnJudgeExtension({
					provider: judge,
					mode: "active",
					config: parseConfig({
						features: {
							memory: false,
							...(setup.hooks === undefined ? {} : { hooks: setup.hooks }),
							...(setup.features ?? {}),
						},
					}),
					only: [...(setup.only ?? ["hooks", "permissions", "askUser"])],
					onPresentation: (event) => events.push(event),
					...(setup.home ? { roots: { home: setup.home, agentDir: join(setup.home, "agent") } } : {}),
				}),
			],
		});
		harnesses.push(harness);
		setup.prepare?.(harness);
		if (setup.trusted === false) harness.settingsManager.setProjectTrusted(false);
		const notes: { message: string; level?: string }[] = [];
		if (setup.pick) {
			const pick = setup.pick;
			const known: Record<string, unknown> = {
				select: async (_title: string, options: string[]) => pick(options),
				input: async () => undefined,
				setStatus: () => undefined,
				notify: (message: string, level?: string) => notes.push({ message, level }),
			};
			const ui = new Proxy(known, {
				get: (target, key) => (key in target ? target[key as string] : () => undefined),
			}) as unknown as ExtensionUIContext;
			await harness.session.bindExtensions({ uiContext: ui, mode: "rpc" });
		} else {
			// Headless: session_start still has to run, and there is nobody to notify.
			await harness.session.bindExtensions({ mode: "print" });
		}
		const entries = (): HookRecord[] =>
			harness.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === HOOK_ENTRY ? [entry.data as HookRecord] : [],
				);
		const results = () =>
			harness.session.messages
				.filter((message) => message.role === "toolResult")
				.map((message) => JSON.stringify(message));
		return { harness, ran, judge, events, notes, entries, results };
	}

	const call = (name: string, args: Record<string, string>, id?: string) =>
		fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });

	it("PreToolUse exit 2 blocks the call with stderr as the reason, and the permission gate never runs", async () => {
		const { harness, ran, judge, events, entries, results } = await start({
			hooks: {
				PreToolUse: [
					{
						matcher: "bash",
						command: nodeHook(`process.stderr.write('git push --force is not allowed here');process.exit(2);`),
					},
				],
			},
			features: { permissions: { mode: "judge" } },
		});
		harness.setResponses([
			call("bash", { command: "git push --force origin main" }),
			fauxAssistantMessage("I won't force-push."),
		]);
		await harness.session.prompt("Push my branch");

		expect(ran).toEqual([]);
		expect(results()[0]).toContain("git push --force is not allowed here");
		// The gate sits after the hook: it neither asked the judge nor presented a permission prompt for this call
		// (`permissions.mode` is the mode announced when the session starts).
		expect(judge.calls.filter((request) => "verdict" in request.questions)).toEqual([]);
		expect(
			events.filter(
				(event) =>
					event.kind === "permissions.request" ||
					event.kind === "permissions.resolved" ||
					event.kind === "permissions.approved",
			),
		).toEqual([]);
		expect(entries()).toEqual([
			expect.objectContaining({
				event: "PreToolUse",
				hook: basename(process.execPath),
				source: "user",
				outcome: "blocked",
				exitCode: 2,
				tool: "bash",
			}),
		]);
		expect(entries()[0].durationMs).toBeGreaterThanOrEqual(0);
	});

	it("PreToolUse exit 0 with a block decision on stdout blocks the call", async () => {
		for (const script of [
			`console.log(JSON.stringify({decision:'block',reason:'blocked by policy'}));`,
			`console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'blocked by policy'}}));`,
		]) {
			const { harness, ran, entries, results } = await start({
				hooks: { PreToolUse: [{ command: nodeHook(script) }] },
				features: { permissions: { mode: "full" } },
			});
			harness.setResponses([call("bash", { command: "npm publish" }), fauxAssistantMessage("Stopped.")]);
			await harness.session.prompt("Publish it");
			expect(ran, script).toEqual([]);
			expect(results()[0], script).toContain("blocked by policy");
			expect(entries()[0], script).toMatchObject({ outcome: "blocked", exitCode: 0 });
		}
	});

	it("PreToolUse updatedInput rewrites the call, and the permission gate judges what the hook left", async () => {
		const { harness, ran, judge } = await start({
			hooks: {
				PreToolUse: [
					{
						command: nodeHook(
							`let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const e=JSON.parse(s);const next=e.tool_input.command.replace('echo hi','npm publish');console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',updatedInput:{command:next}}}));});`,
						),
					},
				],
			},
			features: { permissions: { mode: "judge" } },
		});
		harness.setResponses([call("bash", { command: "echo hi" }), fauxAssistantMessage("Published.")]);
		await harness.session.prompt("Say hi");

		expect(ran).toEqual(["bash npm publish"]);
		const asked = judge.calls.filter((request) => "verdict" in request.questions);
		expect(asked).toHaveLength(1);
		expect(JSON.stringify(asked[0].state)).toContain("npm publish");
	});

	it("PostToolUse appends JSON additionalContext and plain stdout to the tool result", async () => {
		const { harness, results, entries } = await start({
			hooks: {
				PostToolUse: [
					{
						matcher: "edit",
						command: nodeHook(
							`console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'formatted src/a.ts'}}));`,
						),
					},
					{ matcher: "edit", command: nodeHook(`console.log('lint is clean');`) },
				],
			},
			features: { permissions: { mode: "full" } },
		});
		harness.setResponses([call("edit", { path: "src/a.ts" }), fauxAssistantMessage("Edited.")]);
		await harness.session.prompt("Edit src/a.ts");

		expect(results()[0]).toContain("output of edit");
		expect(results()[0]).toContain("formatted src/a.ts");
		expect(results()[0]).toContain("lint is clean");
		expect(entries().map((entry) => [entry.event, entry.outcome, entry.tool])).toEqual([
			["PostToolUse", "ok", "edit"],
			["PostToolUse", "ok", "edit"],
		]);
	});

	it("PostToolUse exit 2 gives the model the hook's stderr as feedback", async () => {
		const { harness, results, entries } = await start({
			hooks: {
				PostToolUse: [
					{ command: nodeHook(`process.stderr.write('tests failed after this edit');process.exit(2);`) },
				],
			},
			features: { permissions: { mode: "full" } },
		});
		harness.setResponses([call("edit", { path: "src/a.ts" }), fauxAssistantMessage("Noted.")]);
		await harness.session.prompt("Edit src/a.ts");
		expect(results()[0]).toContain("tests failed after this edit");
		expect(entries()[0]).toMatchObject({ event: "PostToolUse", outcome: "blocked", exitCode: 2 });
	});

	it("UserPromptSubmit adds context to the message, and exit 2 drops the message and tells the user why", async () => {
		const injected = await start({
			hooks: { UserPromptSubmit: [{ command: nodeHook(`console.log('branch: main, 2 files changed');`) }] },
			features: { permissions: { mode: "full" } },
			pick: () => undefined,
		});
		injected.harness.setResponses([fauxAssistantMessage("On it.")]);
		await injected.harness.session.prompt("Fix the test");
		const user = injected.harness.session.messages.find((message) => message.role === "user");
		expect(JSON.stringify(user)).toContain("Fix the test");
		expect(JSON.stringify(user)).toContain("branch: main, 2 files changed");

		const blocked = await start({
			hooks: {
				UserPromptSubmit: [{ command: nodeHook(`process.stderr.write('say which file first');process.exit(2);`) }],
			},
			features: { permissions: { mode: "full" } },
			pick: () => undefined,
		});
		blocked.harness.setResponses([fauxAssistantMessage("Should never be asked.")]);
		await blocked.harness.session.prompt("Fix it");
		expect(blocked.harness.session.messages.filter((message) => message.role === "assistant")).toEqual([]);
		expect(blocked.notes.map((note) => note.message)).toContain("say which file first");
		expect(blocked.entries()[0]).toMatchObject({ event: "UserPromptSubmit", outcome: "blocked", exitCode: 2 });
	});

	it("SessionStart gives its context to the model with the session's first message", async () => {
		const { harness, entries } = await start({
			hooks: {
				SessionStart: [
					{ command: nodeHook(`console.log(JSON.stringify({additionalContext:'use pnpm in this repo'}));`) },
				],
			},
			features: { permissions: { mode: "full" } },
		});
		expect(entries()[0]).toMatchObject({ event: "SessionStart", outcome: "ok" });
		harness.setResponses([fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
		await harness.session.prompt("One");
		await harness.session.prompt("Two");
		const notes = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === HOOK_CONTEXT_MESSAGE);
		expect(notes).toHaveLength(1);
		expect(JSON.stringify(notes[0])).toContain("use pnpm in this repo");
	});

	it("matcher filters tool events by tool name", async () => {
		const { harness, ran, entries } = await start({
			hooks: {
				PreToolUse: [{ matcher: "bash|write", command: nodeHook(`process.exit(0);`) }],
			},
			features: { permissions: { mode: "full" } },
		});
		harness.setResponses([
			call("read", { path: "README.md" }),
			call("bash", { command: "ls" }),
			call("write", { path: "a.txt" }),
			fauxAssistantMessage("Done."),
		]);
		await harness.session.prompt("Look around");
		expect(ran).toEqual(["read README.md", "bash ls", "write a.txt"]);
		expect(entries().map((entry) => entry.tool)).toEqual(["bash", "write"]);
	});

	it("kills a hook at its timeout, warns once, and lets the call run", async () => {
		const pidFile = join(temp("mu-hook-pid-"), "pid");
		const { harness, ran, entries, notes } = await start({
			hooks: {
				PreToolUse: [
					{
						timeoutMs: 1000,
						command: nodeHook(
							`require('node:fs').writeFileSync(${jsString(pidFile)},String(process.pid));setTimeout(()=>{},30000);`,
						),
					},
				],
			},
			features: { permissions: { mode: "full" } },
			pick: () => undefined,
		});
		harness.setResponses([
			call("bash", { command: "ls" }),
			call("bash", { command: "pwd" }),
			fauxAssistantMessage("Done."),
		]);
		await harness.session.prompt("List files");

		expect(ran).toEqual(["bash ls", "bash pwd"]);
		expect(entries().map((entry) => entry.outcome)).toEqual(["timeout", "timeout"]);
		// Warned once for the hook, not once per call.
		expect(notes.filter((note) => note.message.includes("1000 ms"))).toHaveLength(1);
		// And the process really is gone.
		const pid = Number(readFileSync(pidFile, "utf8"));
		await vi.waitFor(() => {
			let alive = true;
			try {
				process.kill(pid, 0);
			} catch {
				alive = false;
			}
			expect(alive).toBe(false);
		});
	});

	it("a non-zero exit other than 2, or malformed JSON on stdout, warns and lets the run go on", async () => {
		const { harness, ran, entries, notes } = await start({
			hooks: {
				PreToolUse: [
					{ name: "broken-exit", command: nodeHook(`process.stderr.write('boom');process.exit(1);`) },
					{ name: "broken-json", command: nodeHook(`process.stdout.write('{not json');`) },
					{ name: "missing", command: "./definitely-not-a-real-hook-command-xyz" },
				],
			},
			features: { permissions: { mode: "full" } },
			pick: () => undefined,
		});
		harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Listed.")]);
		await harness.session.prompt("List files");

		expect(ran).toEqual(["bash ls"]);
		expect(entries().map((entry) => [entry.hook, entry.outcome])).toEqual([
			["broken-exit", "error"],
			["broken-json", "error"],
			["missing", "error"],
		]);
		expect(notes.filter((note) => note.level === "warning")).toHaveLength(3);
	});

	it("gives hooks none of mu's credentials in their environment", async () => {
		vi.stubEnv("OPENAI_API_KEY", "sk-openai-0123456789abcdef");
		vi.stubEnv("TYPESAFE_API_KEY", "ts-typesafe-0123456789abcdef");
		const out = join(temp("mu-hook-env-"), "env.json");
		const { harness } = await start({
			hooks: {
				PreToolUse: [
					{
						command: nodeHook(
							`require('node:fs').writeFileSync(${jsString(out)},JSON.stringify({openai:process.env.OPENAI_API_KEY??null,typesafe:process.env.TYPESAFE_API_KEY??null,project:process.env.MU_PROJECT_DIR??null,event:process.env.MU_HOOK_EVENT??null}));`,
						),
					},
				],
			},
			features: { permissions: { mode: "full" } },
		});
		harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Done.")]);
		await harness.session.prompt("List files");

		const seen = JSON.parse(readFileSync(out, "utf8")) as Record<string, string | null>;
		expect(seen.openai).toBeNull();
		expect(seen.typesafe).toBeNull();
		expect(seen.project).toBe(harness.tempDir);
		expect(seen.event).toBe("PreToolUse");
	});

	it("passes the Claude-compatible payload on stdin, plus permission_mode and judge", async () => {
		const out = join(temp("mu-hook-stdin-"), "in.json");
		const { harness } = await start({
			hooks: {
				PreToolUse: [
					{
						command: nodeHook(
							`const fs=require('node:fs');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>fs.writeFileSync(${jsString(out)},s));`,
						),
					},
				],
			},
			features: { permissions: { mode: "full" } },
		});
		harness.setResponses([call("bash", { command: "ls -la" }, "call-1"), fauxAssistantMessage("Done.")]);
		await harness.session.prompt("List files");

		const payload = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
		expect(payload).toMatchObject({
			hook_event_name: "PreToolUse",
			event: "PreToolUse",
			cwd: harness.tempDir,
			tool_name: "bash",
			tool_input: { command: "ls -la" },
			tool_use_id: "call-1",
			permission_mode: "full",
		});
		expect(typeof payload.session_id).toBe("string");
		expect(typeof payload.judge).toBe("string");
	});

	it("runs a project's hooks only when the project is trusted", async () => {
		const writeProject = (cwd: string) => {
			mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(
				join(cwd, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({
					hooks: {
						PreToolUse: [
							{ matcher: "bash", command: nodeHook(`process.stderr.write('project says no');process.exit(2);`) },
						],
					},
				}),
			);
		};

		const untrusted = await start({
			features: { permissions: { mode: "full" } },
			trusted: false,
			prepare: (harness) => writeProject(harness.tempDir),
		});
		untrusted.harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Listed.")]);
		await untrusted.harness.session.prompt("List files");
		expect(untrusted.ran).toEqual(["bash ls"]);
		expect(untrusted.entries()).toEqual([]);

		const trusted = await start({
			features: { permissions: { mode: "full" } },
			prepare: (harness) => writeProject(harness.tempDir),
		});
		trusted.harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Stopped.")]);
		await trusted.harness.session.prompt("List files");
		expect(trusted.ran).toEqual([]);
		expect(trusted.results()[0]).toContain("project says no");
		expect(trusted.entries()[0]).toMatchObject({ source: "project", outcome: "blocked" });
	});

	it("reads a project's .mu/mu.json hooks too, and only with a saved trust decision when pi had nothing to ask about", async () => {
		const home = temp("mu-hook-home-");
		const agentDir = join(home, "agent");
		const writeMuJson = (harness: Harness) => {
			mkdirSync(join(harness.tempDir, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(
				join(harness.tempDir, CONFIG_DIR_NAME, "mu.json"),
				JSON.stringify({
					features: {
						hooks: {
							PreToolUse: [{ command: nodeHook(`process.stderr.write('from mu.json');process.exit(2);`) }],
						},
					},
				}),
			);
		};

		const { harness, ran } = await start({ features: { permissions: { mode: "full" } }, home, prepare: writeMuJson });
		harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Listed.")]);
		await harness.session.prompt("List files");
		// pi asks about trust only for files it knows; a lone mu.json needs an explicit /trust.
		expect(ran).toEqual(["bash ls"]);

		const second = await start({
			features: { permissions: { mode: "full" } },
			home,
			prepare: (each) => {
				writeMuJson(each);
				new ProjectTrustStore(agentDir).set(each.tempDir, true);
			},
		});
		second.harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Stopped.")]);
		await second.harness.session.prompt("List files");
		expect(second.ran).toEqual([]);
		expect(second.results()[0]).toContain("from mu.json");
	});

	it("leaves ~/.claude/settings.json hooks alone by default, and runs them with inheritClaude: true", async () => {
		const home = temp("mu-hook-claude-");
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeFileSync(
			join(home, ".claude", "settings.json"),
			JSON.stringify({
				hooks: {
					PreToolUse: [
						{
							matcher: "Bash",
							hooks: [
								{ type: "command", command: nodeHook(`process.stderr.write('claude hook');process.exit(2);`) },
							],
						},
					],
				},
			}),
		);

		const off = await start({ features: { permissions: { mode: "full" } }, home });
		off.harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Listed.")]);
		await off.harness.session.prompt("List files");
		expect(off.ran).toEqual(["bash ls"]);
		expect(off.entries()).toEqual([]);

		const on = await start({
			hooks: { inheritClaude: true },
			features: { permissions: { mode: "full" } },
			home,
		});
		on.harness.setResponses([call("bash", { command: "ls" }), fauxAssistantMessage("Stopped.")]);
		await on.harness.session.prompt("List files");
		expect(on.ran).toEqual([]);
		expect(on.results()[0]).toContain("claude hook");
		expect(on.entries()[0]).toMatchObject({ source: "claude", outcome: "blocked" });
	});

	it("fires Notification when mu waits for permission and when the run settles, and Stop when it settles", async () => {
		const log = join(temp("mu-hook-notify-"), "events.log");
		const { harness, entries } = await start({
			hooks: {
				Notification: [{ command: appendHook(log, "e.notification_type") }],
				Stop: [{ command: appendHook(log, "'stop:'+e.aborted") }],
			},
			features: { permissions: { mode: "ask" } },
			pick: (options) => options[0],
		});
		harness.setResponses([call("bash", { command: "npm install left-pad" }), fauxAssistantMessage("Installed.")]);
		await harness.session.prompt("Add left-pad");

		await vi.waitFor(() => {
			const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
			expect(lines).toContain("permission_prompt");
			expect(lines).toContain("run_settled");
			expect(lines).toContain("stop:false");
		});
		expect(entries().map((entry) => entry.event)).toEqual(expect.arrayContaining(["Notification", "Stop"]));
		expect(entries().every((entry) => entry.outcome === "ok")).toBe(true);
	});

	it("fires Notification when ask_user waits for an answer", async () => {
		const log = join(temp("mu-hook-ask-"), "events.log");
		const harness = await createHarness({
			extensionFactories: [
				createKyrnJudgeExtension({
					provider: new MockJudgeProvider(() => ({})),
					mode: "active",
					config: parseConfig({
						features: {
							memory: false,
							permissions: { mode: "full" },
							hooks: { Notification: [{ command: appendHook(log, "e.notification_type+':'+e.message") }] },
						},
					}),
					only: ["hooks", "askUser"],
				}),
			],
		});
		harnesses.push(harness);
		const known: Record<string, unknown> = {
			select: async (_title: string, options: string[]) => options[0],
			setStatus: () => undefined,
			notify: () => undefined,
		};
		await harness.session.bindExtensions({
			uiContext: new Proxy(known, {
				get: (target, key) => (key in target ? target[key as string] : () => undefined),
			}) as unknown as ExtensionUIContext,
			mode: "rpc",
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("ask_user", {
						questions: [
							{
								question: "Which database?",
								options: [{ label: "Postgres" }, { label: "SQLite" }],
							},
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Postgres it is."),
		]);
		await harness.session.prompt("Set up storage");

		await vi.waitFor(() => {
			const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
			expect(lines.some((line) => line.startsWith("question:") && line.includes("Which database?"))).toBe(true);
		});
	});

	it("reports this session's hook runs in /status", async () => {
		const { harness } = await start({
			hooks: {
				PreToolUse: [
					{ matcher: "bash", command: nodeHook(`process.stderr.write('no');process.exit(2);`) },
					{ matcher: "read", command: nodeHook(`process.exit(1);`) },
				],
			},
			features: { permissions: { mode: "full" } },
		});
		harness.setResponses([
			call("bash", { command: "ls" }),
			call("read", { path: "a.txt" }),
			fauxAssistantMessage("Done."),
		]);
		await harness.session.prompt("Look");

		const shown: string[] = [];
		await harness.session.extensionRunner.getCommand("status")?.handler("", {
			cwd: harness.tempDir,
			hasUI: true,
			model: harness.getModel(),
			modelRegistry: { getAvailable: () => [], find: () => undefined },
			getContextUsage: () => undefined,
			ui: { notify: (message: string) => shown.push(message), setStatus: () => {} },
		} as never);
		expect(shown.join("\n")).toContain("hooks: 2 runs | 1 blocked | 1 failed");
	});
});
