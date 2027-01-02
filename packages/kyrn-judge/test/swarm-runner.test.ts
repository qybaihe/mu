import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../src/extension/features/swarm.ts";

const REPORT = "发现：空文件会让解析器崩溃。";

// Stands in for pi. Its first write ends one byte into a character, as a pipe read of a long event does.
const CHILD = `
const events = [
	{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: ${JSON.stringify(REPORT)} }], stopReason: "stop" } },
	{ type: "agent_settled" },
];
const bytes = Buffer.from(events.map((event) => JSON.stringify(event) + "\\n").join(""));
const cut = bytes.indexOf("空") + 1;
process.stdout.write(bytes.subarray(0, cut));
setTimeout(() => process.stdout.write(bytes.subarray(cut)), 200);
`;

describe("a sub-agent's output", () => {
	const script = process.argv[1];
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mu-swarm-runner-"));
		process.argv[1] = join(dir, "pi.mjs");
		writeFileSync(process.argv[1], CHILD);
	});

	afterEach(() => {
		process.argv[1] = script;
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps a character that arrives in two reads", async () => {
		const report = await spawnRunner(
			{ title: "parser", instructions: "Find out why the parser crashes." },
			{ thinking: "off", routedBy: "default" },
		);
		expect(report).toBe(REPORT);
	});
});
