import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** The harness names of txcript that Pulsar converts between. */
export type Format = "claude_code" | "codex" | "pi";

export type Block =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string }
	| {
			type: "tool_use";
			id: string;
			tool: { name: string; [key: string]: unknown };
	  }
	| {
			type: "tool_result";
			tool_use_id: string;
			content: unknown;
			is_error?: boolean;
	  }
	| {
			type: "image";
			source: { type: string; media_type: string; data: string };
	  }
	| { type: "artifact"; artifact: unknown };

export interface Message {
	role: "user" | "assistant";
	content: Block[];
	timestamp: string;
	model?: string;
	stop_reason?: unknown;
	usage?: unknown;
}

/** txcript's common model of a conversation. */
export interface Common {
	meta: {
		id: string;
		timestamp: string;
		cwd?: string;
		git_branch?: string;
		title?: string;
		cli_version?: string;
		model?: string;
		lineage?: unknown;
	};
	messages: Message[];
}

interface Txcript {
	toCommon(text: string, from: string): string;
	fromCommon(common: string, to: string): string;
}

let loaded: Txcript | undefined;

// The package is in vendor/ in a checkout, and beside the bundle in dist/.
function txcript(): Txcript {
	if (loaded) return loaded;
	const path = ["./txcript/txcript.cjs", "../../vendor/txcript/txcript.cjs"]
		.map((p) => fileURLToPath(new URL(p, import.meta.url)))
		.find(existsSync);
	if (!path) throw new Error("The conversation converter is not installed");
	loaded = createRequire(import.meta.url)(path) as Txcript;
	return loaded;
}

export const toCommon = (text: string, from: Format): Common =>
	JSON.parse(txcript().toCommon(text, from));

export const fromCommon = (common: Common, to: Format): string =>
	txcript().fromCommon(JSON.stringify(common), to);
