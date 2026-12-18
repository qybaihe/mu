import { formatUserAgent } from "@earendil-works/pi-ai";
import { APP_NAME } from "../config.ts";

/** pi's `User-Agent` for its own network requests; the same detailed form pi-ai sends to providers. */
export function getPiUserAgent(version: string): string {
	return formatUserAgent({
		userAgent: "detailed",
		version,
		// mu: under another name (piConfig.name = "mu"), identify as mu-agent rather than pi-coding-agent.
		client: APP_NAME === "pi" ? "pi-coding-agent" : `${APP_NAME}-agent`,
	});
}
