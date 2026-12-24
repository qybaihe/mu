import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../../coding-agent/test/suite/harness.ts";
import { parseConfig } from "../src/config.ts";
import {
	HEADLESS_MESSAGE,
	LIMIT_EXIT_CODE,
	loadOutputSchema,
	parseOutputSchema,
	sessionSpendUsd,
	USAGE_EXIT_CODE,
} from "../src/extension/features/headless.ts";
import { createKyrnJudgeExtension, type FeatureName } from "../src/extension/kyrn-judge.ts";
import type { KyrnPresentationEvent } from "../src/extension/presentation.ts";
import { MockJudgeProvider } from "../src/providers/mock.ts";
import { USAGE_ENTRY } from "../src/usage.ts";
import { removeHome } from "./fixtures/launcher.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const MU_MJS = join(ROOT, "kyrn", "bin", "mu.mjs");

/** pi's faux provider zeroes usage.cost.total; this test extension stamps each assistant turn's cost in order. */
function withTurnCosts(costs: readonly number[]): (pi: ExtensionAPI) => void {
	let index = 0;
	return (pi) => {
		pi.on("message_end", (event) => {
			if (event.message.role !== "assistant") return undefined;
			const total = costs[index++] ?? 0;
			return {
				message: {
					...event.message,
					usage: {
						...event.message.usage,
						cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
					},
				} as AssistantMessage,
			};
		});
	};
}

/** Assistant messages that completed a model turn (not the empty aborted placeholder after ctx.abort()). */
function completedAssistantMessages(harness: Harness): AssistantMessage[] {
	return harness.session.messages.filter(
		(message): message is AssistantMessage =>
			message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error",
	);
}

describe("--output-schema subset validation", () => {
	it("accepts an object root with nested objects, arrays, required, enum, const and bounds", () => {
		const result = parseOutputSchema({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			additionalProperties: false,
			required: ["title", "count", "status", "items", "meta"],
			properties: {
				title: { type: "string", description: "Short title", minLength: 1 },
				count: { type: "integer", minimum: 0 },
				score: { type: ["number", "null"] },
				status: { enum: ["done", "blocked"] },
				version: { const: 1 },
				items: { type: "array", items: { type: "string" }, minItems: 1 },
				meta: {
					type: "object",
					required: ["ok"],
					properties: { ok: { type: "boolean" }, note: { type: "string" } },
					additionalProperties: false,
				},
			},
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.schema.type).toBe("object");
		expect(result.schema.required).toEqual(["title", "count", "status", "items", "meta"]);
		expect(Object.keys(result.schema.properties)).toContain("score");
	});

	it("rejects unsupported keywords, non-object roots and malformed subschemas", () => {
		for (const keyword of ["$ref", "anyOf", "oneOf", "allOf", "patternProperties", "not", "$defs"]) {
			const nested = parseOutputSchema({
				type: "object",
				properties: { field: { [keyword]: keyword === "$ref" ? "#/$defs/x" : [] } },
			});
			expect(nested.ok, keyword).toBe(false);
			if (!nested.ok) expect(nested.error).toContain(keyword);
		}
		expect(parseOutputSchema({ type: "string" })).toMatchObject({ ok: false });
		expect(parseOutputSchema({ type: "object", required: ["missing"], properties: {} })).toMatchObject({
			ok: false,
		});
		expect(parseOutputSchema({ type: "object", properties: { xs: { type: "array" } } })).toMatchObject({
			ok: false,
		});
	});

	it("reports a missing file or invalid JSON from disk", () => {
		const dir = mkdtempSync(join(tmpdir(), "mu-schema-load-"));
		try {
			expect(loadOutputSchema(join(dir, "missing.json"))).toMatchObject({ ok: false });
			const broken = join(dir, "broken.json");
			writeFileSync(broken, "{not json");
			expect(loadOutputSchema(broken)).toMatchObject({ ok: false });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("headless flags in a session", () => {
	const harnesses: Harness[] = [];
	const temps: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (temps.length > 0) rmSync(temps.pop() as string, { recursive: true, force: true });
	});

	const temp = (prefix: string) => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		temps.push(dir);
		return dir;
	};

	const echoTool = (name: string, onRun?: () => void): AgentTool => ({
		name,
		label: name,
		description: name,
		parameters: Type.Object({}, { additionalProperties: true }),
		execute: async () => {
			onRun?.();
			return { content: [{ type: "text", text: `ran ${name}` }], details: {} };
		},
	});

	interface SessionSetup {
		readonly flags?: Record<string, string>;
		readonly only?: readonly FeatureName[];
		readonly features?: Record<string, unknown>;
		readonly tools?: readonly AgentTool[];
		readonly extraExtensions?: readonly ((pi: ExtensionAPI) => void)[];
	}

	async function start(setup: SessionSetup = {}) {
		const stderr: string[] = [];
		const stdout: string[] = [];
		const exitCodes: number[] = [];
		const events: KyrnPresentationEvent[] = [];
		const harness = await createHarness({
			tools: [...(setup.tools ?? [echoTool("bash")])],
			extensionFactories: [
				createKyrnJudgeExtension({
					provider: new MockJudgeProvider(() => ({})),
					config: parseConfig({ features: { memory: false, ...setup.features } }),
					only: setup.only ?? ["headless", "permissions"],
					onPresentation: (event) => events.push(event),
					headless: {
						stderr: (line) => stderr.push(line),
						stdout: (text) => stdout.push(text),
						setExitCode: (code) => exitCodes.push(code),
					},
				}),
				...(setup.extraExtensions ?? []),
			],
		});
		harnesses.push(harness);
		for (const [name, value] of Object.entries(setup.flags ?? {})) {
			harness.session.extensionRunner.setFlagValue(name, value);
		}
		await harness.session.bindExtensions({ mode: "print" });
		return { harness, stderr, stdout, exitCodes, events };
	}

	type CustomSessionMessage = Extract<Harness["session"]["messages"][number], { role: "custom" }>;
	const headlessMessages = (harness: Harness): CustomSessionMessage[] =>
		harness.session.messages.filter(
			(message): message is CustomSessionMessage =>
				message.role === "custom" && message.customType === HEADLESS_MESSAGE,
		);

	it("--max-turns 2 warns before the last turn, then stops after 2 turns with exit code 2 and stderr", async () => {
		const { harness, stderr, exitCodes } = await start({ flags: { "max-turns": "2" } });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "step 1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "step 2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("should never be requested"),
		]);

		await harness.session.prompt("keep working");

		expect(completedAssistantMessages(harness)).toHaveLength(2);
		expect(exitCodes).toEqual([LIMIT_EXIT_CODE]);
		expect(stderr.join("\n")).toContain("--max-turns");
		expect(stderr.join("\n")).toContain("2");
		const warnings = headlessMessages(harness);
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0].content)).toContain("1 turn left");
	});

	it("--max-turns 2 lets a run that finishes on turn 2 end cleanly", async () => {
		const { harness, exitCodes } = await start({ flags: { "max-turns": "2" } });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "step 1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("all done"),
		]);

		await harness.session.prompt("finish in two turns");

		expect(harness.faux.state.callCount).toBe(2);
		expect(exitCodes).toEqual([]);
		expect(headlessMessages(harness)).toHaveLength(1);
	});

	it("--max-budget-usd warns at 80% and aborts with exit code 2 once spend reaches the cap", async () => {
		const { harness, stderr, exitCodes } = await start({
			flags: { "max-budget-usd": "1.00" },
			extraExtensions: [withTurnCosts([0.82, 0.25])],
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "git status" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "git diff" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("should never be requested"),
		]);

		await harness.session.prompt("spend carefully");

		expect(completedAssistantMessages(harness)).toHaveLength(2);
		expect(exitCodes).toEqual([LIMIT_EXIT_CODE]);
		expect(stderr.join("\n")).toContain("--max-budget-usd");
		const warnings = headlessMessages(harness);
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0].content)).toContain("$0.8200");
		expect(String(warnings[0].content)).toContain("$1.0000");
	});

	it("--max-budget-usd counts subagent spend recorded in kyrn.usage", async () => {
		let harnessRef: Harness | undefined;
		const delegate = echoTool("delegate", () => {
			harnessRef?.sessionManager.appendCustomEntry(USAGE_ENTRY, {
				source: "subagent",
				input: 500,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0.6,
			});
		});
		const started = await start({
			flags: { "max-budget-usd": "0.50", "permission-mode": "full" },
			tools: [delegate],
			extraExtensions: [withTurnCosts([0.05])],
		});
		harnessRef = started.harness;
		started.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { tasks: [] })], { stopReason: "toolUse" }),
			fauxAssistantMessage("should never be requested"),
		]);

		await started.harness.session.prompt("delegate work");

		expect(sessionSpendUsd({ sessionManager: started.harness.sessionManager })).toBeCloseTo(0.65, 6);
		expect(completedAssistantMessages(started.harness)).toHaveLength(1);
		expect(started.exitCodes).toEqual([LIMIT_EXIT_CODE]);
	});

	it("--permission-mode judge-auto sets runtime.permissionMode() and beats MU_PERMISSIONS=full", async () => {
		vi.stubEnv("MU_PERMISSIONS", "full");
		const { harness, events } = await start({
			flags: { "permission-mode": "judge-auto" },
			features: { permissions: { mode: "ask" } },
		});
		const shown = events.filter((event) => event.kind === "permissions.mode").at(-1);
		expect(shown?.payload).toMatchObject({ mode: "judge-auto" });

		// In full access a command skips the judge; in judge-auto an unsure verdict runs and is recorded as by: "unsure".
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "npm test" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run tests");
		const approved = events.find((event) => event.kind === "permissions.approved");
		expect(approved?.payload).toMatchObject({ tool: "bash", by: "unsure" });
	});

	it("--permission-mode accepts aliases from parseMode", async () => {
		const { events } = await start({ flags: { "permission-mode": "auto-allow" } });
		const shown = events.filter((event) => event.kind === "permissions.mode").at(-1);
		expect(shown?.payload).toMatchObject({ mode: "judge-auto" });
	});

	it("invalid --permission-mode, --max-turns or --max-budget-usd exits non-zero before any provider call", async () => {
		for (const [flag, value] of [
			["permission-mode", "nope"],
			["max-turns", "0"],
			["max-turns", "2.5"],
			["max-budget-usd", "-1"],
			["max-budget-usd", "abc"],
		] as const) {
			const { harness, stderr, exitCodes } = await start({ flags: { [flag]: value } });
			harness.setResponses([fauxAssistantMessage("never called")]);
			await harness.session.prompt("hello");
			expect(harness.faux.state.callCount, `${flag}=${value}`).toBe(0);
			expect(exitCodes, `${flag}=${value}`).toEqual([USAGE_EXIT_CODE]);
			expect(stderr.join("\n"), `${flag}=${value}`).toContain(`--${flag}`);
		}
	});

	it("--output-schema with an unsupported or missing schema exits non-zero before any provider call", async () => {
		const dir = temp("mu-headless-schema-");
		const unsupported = join(dir, "unsupported.json");
		writeFileSync(
			unsupported,
			JSON.stringify({ type: "object", properties: { value: { anyOf: [{ type: "string" }, { type: "number" }] } } }),
		);
		const ref = join(dir, "ref.json");
		writeFileSync(ref, JSON.stringify({ type: "object", properties: { value: { $ref: "#/$defs/v" } } }));

		for (const schemaPath of [unsupported, ref, join(dir, "missing.json")]) {
			const { harness, stderr, exitCodes } = await start({ flags: { "output-schema": schemaPath } });
			harness.setResponses([fauxAssistantMessage("never called")]);
			await harness.session.prompt("hello");
			expect(harness.faux.state.callCount, schemaPath).toBe(0);
			expect(exitCodes, schemaPath).toEqual([USAGE_EXIT_CODE]);
			expect(stderr.join("\n"), schemaPath).toContain("--output-schema");
		}
	});

	it("--output without --output-schema exits non-zero before any provider call", async () => {
		const { harness, stderr, exitCodes } = await start({ flags: { output: "out.json" } });
		harness.setResponses([fauxAssistantMessage("never called")]);
		await harness.session.prompt("hello");
		expect(harness.faux.state.callCount).toBe(0);
		expect(exitCodes).toEqual([USAGE_EXIT_CODE]);
		expect(stderr.join("\n")).toContain("--output requires --output-schema");
	});

	it("--output-schema writes conforming JSON to --output and terminates without a follow-up turn", async () => {
		const dir = temp("mu-headless-out-");
		const schemaPath = join(dir, "schema.json");
		const outPath = join(dir, "nested", "result.json");
		writeFileSync(
			schemaPath,
			JSON.stringify({
				type: "object",
				additionalProperties: false,
				required: ["summary", "count", "tags"],
				properties: {
					summary: { type: "string" },
					count: { type: "integer" },
					tags: { type: "array", items: { type: "string" } },
				},
			}),
		);
		const payload = { summary: "Fixed the bug", count: 2, tags: ["fix", "test"] };
		const { harness, stdout, exitCodes } = await start({
			flags: { "output-schema": schemaPath, output: outPath },
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("structured_output", payload)], { stopReason: "toolUse" }),
			fauxAssistantMessage("should not be needed"),
		]);

		await harness.session.prompt("summarize the fix");

		expect(exitCodes).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(JSON.parse(readFileSync(outPath, "utf8"))).toEqual(payload);
		expect(stdout).toEqual([]);
	});

	it("--output-schema writes conforming JSON to stdout when --output is omitted", async () => {
		const dir = temp("mu-headless-stdout-");
		const schemaPath = join(dir, "schema.json");
		writeFileSync(
			schemaPath,
			JSON.stringify({
				type: "object",
				required: ["answer"],
				properties: { answer: { type: "string" } },
			}),
		);
		const { harness, stdout, exitCodes } = await start({ flags: { "output-schema": schemaPath } });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("structured_output", { answer: "42" })], { stopReason: "toolUse" }),
		]);

		await harness.session.prompt("what is the answer?");

		expect(exitCodes).toEqual([]);
		expect(JSON.parse(stdout.join(""))).toEqual({ answer: "42" });
	});
});

/** A minimal OpenAI-completions SSE reply for the real-CLI subprocess tests. */
function sendSse(response: ServerResponse, chunks: readonly Record<string, unknown>[]): void {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
	response.end("data: [DONE]\n\n");
}

function toolCallChunk(name: string, args: Record<string, unknown>, callId: string, promptTokens = 100) {
	return [
		{
			id: callId,
			object: "chat.completion.chunk",
			created: 0,
			model: "mock-1",
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: callId,
								type: "function",
								function: { name, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			id: callId,
			object: "chat.completion.chunk",
			created: 0,
			model: "mock-1",
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 },
		},
	];
}

describe("headless flags in a real mu process", () => {
	const homes: string[] = [];
	const servers: Server[] = [];
	afterEach(async () => {
		await Promise.all(
			servers.splice(0).map(
				(server) =>
					new Promise<void>((resolve) => {
						server.close(() => resolve());
						server.closeAllConnections();
					}),
			),
		);
		while (homes.length > 0) removeHome(homes.pop() as string);
	});

	function makeHome(baseUrl: string): { home: string; agentDir: string } {
		const home = mkdtempSync(join(tmpdir(), "mu-headless-cli-"));
		homes.push(home);
		const agentDir = join(home, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					mocklocal: {
						baseUrl: `${baseUrl}/v1`,
						apiKey: "test-key",
						api: "openai-completions",
						models: [
							{
								id: "mock-1",
								name: "Mock 1",
								reasoning: false,
								input: ["text"],
								// $1000 per million input tokens: 1,000 prompt tokens cost $1.00.
								cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 100_000,
								maxTokens: 8000,
							},
						],
					},
				},
			}),
		);
		writeFileSync(
			join(agentDir, "mu.json"),
			JSON.stringify({
				tiers: ["mock"],
				features: {
					memory: false,
					inherit: false,
					mcp: false,
					warmup: false,
					warming: false,
					snapshot: false,
					preload: false,
				},
			}),
		);
		return { home, agentDir };
	}

	async function startMockProvider(
		handler: (body: Record<string, unknown>, call: number) => readonly Record<string, unknown>[],
	) {
		let calls = 0;
		const server = createServer((request, response) => {
			if (request.method === "POST" && request.url === "/v1/chat/completions") {
				let raw = "";
				request.setEncoding("utf8");
				request.on("data", (chunk: string) => {
					raw += chunk;
				});
				request.on("end", () => {
					calls++;
					sendSse(response, handler(JSON.parse(raw) as Record<string, unknown>, calls));
				});
				return;
			}
			response.writeHead(404).end();
		});
		servers.push(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const { port } = server.address() as AddressInfo;
		return { baseUrl: `http://127.0.0.1:${port}`, calls: () => calls };
	}

	function runMu(
		home: string,
		agentDir: string,
		args: readonly string[],
	): Promise<{ code: number | null; out: string; err: string }> {
		const env: Record<string, string | undefined> = {
			PATH: process.env.PATH,
			HOME: home,
			USERPROFILE: home,
			MU_AGENT_DIR: agentDir,
			MU_CODING_AGENT_DIR: agentDir,
			PI_CODING_AGENT_DIR: agentDir,
			MU_NO_SETUP: "1",
			MU_JUDGE: "mock",
			MU_LAUNCH: "spawn",
			PI_SKIP_VERSION_CHECK: "1",
			PI_TELEMETRY: "0",
			NO_PROXY: "127.0.0.1,localhost",
			no_proxy: "127.0.0.1,localhost",
		};
		if (process.platform === "win32") {
			env.PATHEXT = process.env.PATHEXT;
			env.ComSpec = process.env.ComSpec;
			env.SystemRoot = process.env.SystemRoot;
			env.SystemDrive = process.env.SystemDrive;
			env.TEMP = process.env.TEMP;
			env.TMP = process.env.TMP;
		}
		const child = spawn(process.execPath, [MU_MJS, ...args], {
			cwd: home,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let out = "";
		let err = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			out += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			err += chunk;
		});
		return new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, out, err }));
		});
	}

	const printArgs = [
		"-p",
		"--provider",
		"mocklocal",
		"--model",
		"mock-1",
		"--no-session",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
	];

	it("lists all four flags under Extension CLI Flags in mu --help", async () => {
		const { home, agentDir } = makeHome("http://127.0.0.1:9");
		const result = await runMu(home, agentDir, ["--help"]);
		expect(result.code).toBe(0);
		const section = result.out.slice(result.out.indexOf("Extension CLI Flags:"));
		expect(section).toContain("Extension CLI Flags:");
		for (const flag of ["--permission-mode", "--max-turns", "--max-budget-usd", "--output-schema", "--output"]) {
			expect(section, flag).toContain(flag);
		}
	}, 60_000);

	it("exits 2 in a real mu process when --max-turns or --max-budget-usd is reached", async () => {
		const provider = await startMockProvider((_body, call) => toolCallChunk("ls", { path: "." }, `call_${call}`));
		const { home, agentDir } = makeHome(provider.baseUrl);
		const limited = await runMu(home, agentDir, [
			...printArgs,
			"--max-turns",
			"2",
			"--permission-mode",
			"full",
			"loop",
		]);
		expect(limited.code, limited.err).toBe(LIMIT_EXIT_CODE);
		expect(limited.err).toContain("--max-turns");
		expect(provider.calls()).toBe(2);

		const pricey = await startMockProvider((_body, call) => toolCallChunk("ls", { path: "." }, `spend_${call}`, 600));
		const priceyEnv = makeHome(pricey.baseUrl);
		const overBudget = await runMu(priceyEnv.home, priceyEnv.agentDir, [
			...printArgs,
			"--max-budget-usd",
			"0.50",
			"--permission-mode",
			"full",
			"spend",
		]);
		expect(overBudget.code, overBudget.err).toBe(LIMIT_EXIT_CODE);
		expect(overBudget.err).toContain("--max-budget-usd");
		expect(pricey.calls()).toBe(1);
	}, 120_000);

	it("rejects bad flags before any provider call and writes --output-schema JSON to stdout or --output", async () => {
		const provider = await startMockProvider((_body, call) =>
			toolCallChunk("structured_output", { answer: "ok", count: 3 }, `call_${call}`),
		);
		const { home, agentDir } = makeHome(provider.baseUrl);

		// Invalid --permission-mode and unsupported --output-schema exit non-zero with zero provider calls.
		const badMode = await runMu(home, agentDir, [...printArgs, "--permission-mode", "bogus", "hi"]);
		expect(badMode.code).not.toBe(0);
		expect(badMode.err).toContain("--permission-mode");
		const badSchemaPath = join(home, "bad-schema.json");
		writeFileSync(badSchemaPath, JSON.stringify({ type: "object", properties: { x: { $ref: "#/$defs/x" } } }));
		const badSchema = await runMu(home, agentDir, [...printArgs, "--output-schema", badSchemaPath, "hi"]);
		expect(badSchema.code).not.toBe(0);
		expect(badSchema.err).toContain("$ref");
		expect(provider.calls()).toBe(0);

		// Valid --output-schema writes clean JSON to real stdout (bypassing pi's stdout takeover).
		const schemaPath = join(home, "schema.json");
		const outPath = join(home, "result.json");
		writeFileSync(
			schemaPath,
			JSON.stringify({
				type: "object",
				required: ["answer", "count"],
				properties: { answer: { type: "string" }, count: { type: "integer" } },
				additionalProperties: false,
			}),
		);
		const structured = await runMu(home, agentDir, [...printArgs, "--output-schema", schemaPath, "give json"]);
		expect(structured.code, structured.err).toBe(0);
		expect(JSON.parse(structured.out)).toEqual({ answer: "ok", count: 3 });
		expect(existsSync(outPath)).toBe(false);

		const toFile = await runMu(home, agentDir, [
			...printArgs,
			"--output-schema",
			schemaPath,
			"--output",
			outPath,
			"give json",
		]);
		expect(toFile.code, toFile.err).toBe(0);
		expect(JSON.parse(readFileSync(outPath, "utf8"))).toEqual({ answer: "ok", count: 3 });
	}, 120_000);
});
