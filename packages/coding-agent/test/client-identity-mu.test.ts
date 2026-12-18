import { formatUserAgent } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

// Under another name than pi, as mu runs it (kyrn/bin/mu.mjs gives the package piConfig.name "mu").
vi.mock("../src/config.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/config.ts")>()),
	APP_NAME: "mu",
}));

const { getClientIdentity } = await import("../src/core/client-identity.ts");
const { getPiUserAgent } = await import("../src/utils/pi-user-agent.ts");

describe("client identity under mu's name", () => {
	it("identifies provider requests and pi's own requests as mu-agent, not pi-coding-agent", () => {
		const identity = getClientIdentity();
		expect(identity.client).toBe("mu-agent");
		const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
		expect(formatUserAgent(identity)).toBe(
			`pi/${identity.version} (${process.platform}; ${runtime}; ${process.arch}) mu-agent`,
		);
		expect(getPiUserAgent("1.2.3")).toBe(`pi/1.2.3 (${process.platform}; ${runtime}; ${process.arch}) mu-agent`);
	});
});
