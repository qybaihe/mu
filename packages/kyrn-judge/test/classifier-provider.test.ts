import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { BUILT_IN_JUDGES, parseConfig } from "../src/config.ts";
import { isJudgeError, JudgeError } from "../src/errors.ts";
import { KyrnRuntime } from "../src/extension/runtime.ts";
import { Judge } from "../src/judge.ts";
import {
	type ClassifierCall,
	ClassifierJudgeProvider,
	type ClassifierOutcome,
	type ClassifierWireQuestion,
} from "../src/providers/classifier.ts";
import { FreeJev } from "../src/providers/free-jev.ts";
import { JevRoutes } from "../src/providers/jev-routes.ts";
import { MockJudgeProvider } from "../src/providers/mock.ts";
import { buildJudge, type JudgeHost } from "../src/registry.ts";
import type { JudgeProvider, Questions } from "../src/types.ts";

const questions = {
	edit: { type: "boolean", instructions: "Does `user_message` ask for a code change?" },
	risky: {
		type: "boolean",
		instructions: { rule: "Is the command risky?" },
		criteria: { true: "It deletes or overwrites", false: null },
	},
	kind: { type: "choice", instructions: "What is it?", criteria: { chat: "Small talk", other: null } },
	size: { type: "score", instructions: "How big?", criteria: ["small", "medium", "large"] },
} satisfies Questions;

const answered: ClassifierOutcome = {
	answers: {
		edit: { type: "bool", probability: 0.91 },
		risky: { type: "bool", probability: 0.08 },
		kind: { type: "choice", choice: "chat", probabilities: { chat: 0.8, other: 0.2 }, confidence: 0.6 },
		size: { type: "score", score: 1.4, confidence: 0.7 },
	},
	usage: { input: 120, output: 4 },
	stopReason: "stop",
};

function recording(outcome: ClassifierOutcome) {
	const seen: { questions?: Readonly<Record<string, ClassifierWireQuestion>>; state?: unknown } = {};
	const call: ClassifierCall = async (request) => {
		seen.questions = request.questions;
		seen.state = request.state;
		return outcome;
	};
	return { call, seen };
}

async function failure(provider: ClassifierJudgeProvider) {
	try {
		await provider.evaluate({ state: "s", questions });
	} catch (error) {
		return error;
	}
	throw new Error("expected a failure");
}

describe("ClassifierJudgeProvider", () => {
	it("asks a catalog classifier the kernel's questions and reads its answers back", async () => {
		const { call, seen } = recording(answered);
		const provider = new ClassifierJudgeProvider({ model: "opencode/jev-1.13", call });
		const response = await provider.evaluate({ state: { user_message: "fix it" }, questions });

		expect(provider.id).toBe("classifier:opencode/jev-1.13");
		expect(seen.state).toEqual({ user_message: "fix it" });
		expect(seen.questions).toEqual({
			// No criteria stay no criteria: Jev answers a bare yes/no question differently from one with empty labels.
			edit: { type: "bool", instructions: "Does `user_message` ask for a code change?" },
			risky: {
				type: "bool",
				instructions: '{"rule":"Is the command risky?"}',
				criteria: { true: "It deletes or overwrites", false: "" },
			},
			kind: { type: "choice", instructions: "What is it?", criteria: { chat: "Small talk", other: "" } },
			size: { type: "score", instructions: "How big?", criteria: ["small", "medium", "large"] },
		});
		expect(response.answers).toEqual({
			edit: { type: "boolean", probability: 0.91 },
			risky: { type: "boolean", probability: 0.08 },
			kind: { type: "choice", choice: "chat", probabilities: { chat: 0.8, other: 0.2 }, confidence: 0.6 },
			size: { type: "score", score: 1.4, confidence: 0.7 },
		});
		expect(response.usage).toEqual({ inputTokens: 120, outputTokens: 4 });
		expect(response.modelId).toBe("opencode/jev-1.13");
	});

	it("names what went wrong by kind, and leaves an abort to the kernel", async () => {
		const failing = (errorMessage: string) =>
			new ClassifierJudgeProvider({
				model: "opencode/jev-1.13",
				call: recording({ answers: {}, stopReason: "error", errorMessage }).call,
			});
		const kinds = await Promise.all(
			[
				"No API key for provider: opencode",
				"System One API returned 401: invalid key",
				"System One API returned 402: add credits",
				"System One API returned 429: slow down",
				"System One API returned 503",
				"System One API returned 400: bad question",
				"fetch failed",
				"System One API did not return an answer for edit",
			].map(async (message) => {
				const error = await failure(failing(message));
				return isJudgeError(error) ? error.kind : String(error);
			}),
		);
		expect(kinds).toEqual([
			"auth",
			"auth",
			"payment_required",
			"rate_limited",
			"server",
			"bad_request",
			"unreachable",
			"invalid_response",
		]);

		const aborted = await failure(
			new ClassifierJudgeProvider({ model: "x/y", call: recording({ answers: {}, stopReason: "aborted" }).call }),
		);
		expect((aborted as Error).name).toBe("AbortError");
	});

	it("keeps the status of a call the service turned down, and gives none to a key missing on this machine", async () => {
		const status = async (errorMessage: string) => {
			const error = await failure(
				new ClassifierJudgeProvider({
					model: "opencode/jev-1.13",
					call: recording({ answers: {}, stopReason: "error", errorMessage }).call,
				}),
			);
			return isJudgeError(error) ? error.status : String(error);
		};
		// As pi-ai words a response it could not use, and as it did before.
		expect(await status("OpenCode System One error (401): invalid key")).toBe(401);
		expect(await status("System One API returned 402: add credits")).toBe(402);
		expect(await status("Cloudflare System One error (403): no access to this model")).toBe(403);
		expect(await status("No API key for provider: opencode")).toBeUndefined();
		expect(await status("System One API returned 503")).toBeUndefined();
	});

	it("refuses an answer of the wrong kind or an option that was not offered", async () => {
		const wrong = new ClassifierJudgeProvider({
			model: "x/y",
			call: recording({
				...answered,
				answers: {
					...answered.answers,
					kind: { type: "choice", choice: "poem", probabilities: {}, confidence: 1 },
				},
			}).call,
		});
		const error = await failure(wrong);
		expect(isJudgeError(error) && error.kind).toBe("invalid_response");
	});
});

describe("the jev judge with no key", () => {
	const fixed = (id: string, outcome: "answer" | JudgeError): JudgeProvider & { asked: number } => ({
		id,
		asked: 0,
		async evaluate() {
			this.asked++;
			if (outcome !== "answer") throw outcome;
			return { answers: {}, modelId: id };
		},
	});

	it("answers with the free Jev, unless the host keeps a gateway key, and says how each free call went", async () => {
		let stored: string | undefined;
		const heard: string[] = [];
		// The gateway as its provider behaves: with no key it fails before any request.
		const gateway: JudgeProvider & { asked: number } = {
			id: "gateway:typesafe-ai/jev",
			asked: 0,
			async evaluate() {
				if (!stored) throw new JudgeError("auth", "No AI Gateway API key is configured");
				this.asked++;
				return { answers: {}, modelId: this.id };
			},
		};
		const free = fixed("classifier:opencode/jev-1.13-free", "answer");
		const freeJev = new FreeJev(free, (outcome) => heard.push(outcome));
		const judge = new JevRoutes([gateway, freeJev], freeJev);
		expect(judge.id).toBe("classifier:opencode/jev-1.13-free");
		await judge.evaluate({ state: "s", questions: {} });
		expect([free.asked, gateway.asked, judge.id]).toEqual([1, 0, "classifier:opencode/jev-1.13-free"]);
		// A key stored during the session (a sign-in) is used from the next call on.
		stored = "vck";
		await judge.evaluate({ state: "s", questions: {} });
		expect([free.asked, gateway.asked, judge.id]).toEqual([1, 1, "gateway:typesafe-ai/jev"]);
		expect(heard).toEqual(["answered"]);

		stored = undefined;
		const ended = new JevRoutes(
			[
				gateway,
				new FreeJev(
					fixed("classifier:opencode/jev-1.13-free", new JudgeError("payment_required", "402")),
					(outcome) => heard.push(outcome),
				),
			],
			gateway,
		);
		await expect(ended.evaluate({ state: "s", questions: {} })).rejects.toThrow("402");
		expect(heard).toEqual(["answered", "payment_required"]);
	});
});

describe("classifier judges in the registry", () => {
	const host = (env: Record<string, string> = {}): JudgeHost & { asked: string[] } => {
		const asked: string[] = [];
		return {
			env,
			asked,
			classify: (model) => {
				asked.push(model);
				return recording(answered).call;
			},
		};
	};

	it("knows Jev on OpenCode Zen and Cloudflare, and Cloudflare's Clef, by name", () => {
		for (const [name, model] of [
			["jev-opencode", "opencode/jev-1.13"],
			["jev-opencode-free", "opencode/jev-1.13-free"],
			["jev-cloudflare", "cloudflare-workers-ai/typesafe/jev"],
			["clef", "cloudflare-workers-ai/@cf/cloudflare/clef"],
			["clef-flash", "cloudflare-workers-ai/@cf/cloudflare/clef-flash"],
		] as const) {
			expect(BUILT_IN_JUDGES[name]).toEqual({ type: "classifier", model });
			expect(buildJudge(parseConfig({ tiers: [name] }), host()).judge.id).toBe(`classifier:${model}`);
		}
	});

	it("takes any classifier of the catalog inline or by a profile of its own", () => {
		const inline = buildJudge(parseConfig({ tiers: ["classifier:openrouter/liquid/d1"] }), host());
		expect(inline.judge.id).toBe("classifier:openrouter/liquid/d1");
		const named = parseConfig({
			tiers: ["decider"],
			judges: { decider: { type: "classifier", model: "openrouter/perplexity/pplx-decider-v1-27b" } },
		});
		expect(buildJudge(named, host()).judge.id).toBe("classifier:openrouter/perplexity/pplx-decider-v1-27b");
	});

	it("reports a classifier judge without a model, or without a session to reach it", () => {
		const noModel = parseConfig({ tiers: ["c"], judges: { c: { type: "classifier" } } });
		expect(buildJudge(noModel, host()).problems[0]).toBe('Judge "c" needs a model ("provider/model-id")');
		expect(buildJudge(parseConfig({ tiers: ["jev-opencode"] }), { env: {} }).problems[0]).toBe(
			'Judge "jev-opencode": classifier models need a mu session',
		);
	});

	it("lets the jev tier reach Jev on OpenCode or Cloudflare when that is the only key there is", () => {
		const jev = parseConfig({ tiers: ["jev"] });
		expect(buildJudge(jev, host({ OPENCODE_API_KEY: "o" })).judge.id).toBe("classifier:opencode/jev-1.13");
		expect(buildJudge(jev, host({ CLOUDFLARE_API_KEY: "c", CLOUDFLARE_ACCOUNT_ID: "a" })).judge.id).toBe(
			"classifier:cloudflare-workers-ai/typesafe/jev",
		);
		// Cloudflare needs its account as well; without it, as without any key, the free Jev answers.
		expect(buildJudge(jev, host({ CLOUDFLARE_API_KEY: "c" })).judge.id).toBe("classifier:opencode/jev-1.13-free");
		// Outside a mu session there is no catalog to reach it with: the gateway, as before.
		expect(buildJudge(jev, { env: {} }).judge.id).toBe("gateway:typesafe-ai/jev");
		// A key that reaches Jev already keeps doing so.
		expect(buildJudge(jev, host({ TYPESAFE_API_KEY: "t", OPENCODE_API_KEY: "o" })).judge.id).toBe(
			"typesafe:jev-latest",
		);
		expect(buildJudge(jev, host({ AI_GATEWAY_API_KEY: "g", OPENCODE_API_KEY: "o" })).judge.id).toBe(
			"gateway:typesafe-ai/jev",
		);
	});
});

describe("host calls from mu's judges", () => {
	it("identifies classifier and LLM judge requests as mu-agent", async () => {
		const seen: Record<string, unknown>[] = [];
		const classifierModel = {
			provider: "opencode",
			id: "jev-1.13",
			api: "typesafe-system-one",
			cost: { input: 0, output: 0 },
		};
		const chatModel = { provider: "openai", id: "gpt-5", api: "openai-responses" };
		const ctx = {
			modelRegistry: {
				getModelOfType: () => classifierModel,
				getApiKeyForProvider: async () => "key",
				classify: async (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
					seen.push(options);
					return { answers: {}, stopReason: "stop" };
				},
				find: () => chatModel,
				streamSimple: (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
					seen.push(options);
					return {
						result: async () => ({
							stopReason: "stop",
							content: [{ type: "text", text: '{"answers":{}}' }],
							usage: { input: 1, output: 1 },
						}),
					};
				},
			},
		} as unknown as ExtensionContext;
		const pi = { on: () => {}, appendEntry: () => {} } as unknown as ExtensionAPI;
		const runtime = new KyrnRuntime(pi, parseConfig({}), new Judge({ provider: new MockJudgeProvider() }));
		runtime.touch(ctx);

		await runtime.classifier("opencode/jev-1.13")({ state: "s", questions: {} });
		await runtime.llm("openai/gpt-5")({ system: "sys", user: "u" });

		expect(seen).toHaveLength(2);
		for (const options of seen) expect(options.identity).toEqual({ client: "mu-agent" });
	});
});
