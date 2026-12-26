import { homedir } from "node:os";
import { join } from "node:path";
import {
	HARNESSES,
	type HarnessManifest,
	type McpConfig,
} from "../harness-catalog/catalog.ts";
import { jsonAction, mcpCommand } from "../setup-kit/actions.ts";
import { exists, getPath, readJsonc, which } from "../setup-kit/files.ts";
import type { Agent } from "../types.ts";
import { antigravity } from "./antigravity.ts";
import { withAntigravityWake } from "./antigravity-setup.ts";
import { claude } from "./claude.ts";
import { gemini, grok, museCode } from "./cli-setups.ts";
import { codex } from "./codex.ts";
import { identFor } from "./ident.ts";
import { omp } from "./omp.ts";
import { opencode } from "./opencode.ts";
import { pi } from "./pi.ts";
import type { HarnessDriver } from "./types.ts";

function mcpSetup(
	h: HarnessManifest,
	config: McpConfig,
): NonNullable<HarnessDriver["setup"]> {
	const file = () => join(homedir(), config.file);
	const key = ["mcpServers", "pulsar"];
	return {
		detect: (path) =>
			!!which(h.bin, path) ||
			exists(join(homedir(), config.directory)) ||
			exists(file()),
		configured: () => !!getPath(readJsonc(file()), key),
		plan: (ctx) =>
			ctx.mcp
				? [
						jsonAction(
							h.id,
							file(),
							key,
							{
								...mcpCommand(ctx),
								env: { PULSAR_HARNESS: h.id },
								...(config.localType ? { type: "local", tools: ["*"] } : {}),
							},
							"mcp",
						),
					]
				: [],
	};
}

export {
	extensionHostFor,
	findHarnessAncestor,
	harnessIds,
	PSEUDO_HARNESSES,
} from "./ident.ts";
export type { HarnessDriver } from "./types.ts";

const native = [
	claude,
	codex,
	opencode,
	pi,
	omp,
	antigravity,
	grok,
	museCode,
	gemini,
];
/** Editor apps whose one process hosts every chat window. */
const SHARED_HOSTS = new Set(["cursor", "vscode"]);
export const DRIVERS: HarnessDriver[] = HARNESSES.map((h) => ({
	...identFor(h.id)!,
	...(SHARED_HOSTS.has(h.id) ? { liveness: { sharedHost: () => true } } : {}),
	...native.find((d) => d.id === h.id),
	...("mcp" in h
		? {
				setup:
					h.id === "antigravity"
						? withAntigravityWake(mcpSetup(h, h.mcp))
						: mcpSetup(h, h.mcp),
			}
		: {}),
}));

export function driverFor(id: string): HarnessDriver | null {
	return DRIVERS.find((d) => d.id === id) ?? null;
}

export function attachedDriver(
	agent: Pick<Agent, "harness" | "meta">,
): HarnessDriver | null {
	return agent.meta.acp === "1" ? null : driverFor(agent.harness);
}

export function driverForProcess(args: string): HarnessDriver | null {
	return DRIVERS.find((d) => d.matchProcess(args)) ?? null;
}

export function pushFor(agent: Agent): HarnessDriver["push"] | null {
	const push = attachedDriver(agent)?.push;
	return push?.canPush(agent) ? push : null;
}

export const CLIENTS = DRIVERS.flatMap((d) =>
	d.setup
		? [
				{
					id: d.id,
					label: d.label,
					bin: HARNESSES.find((h) => h.id === d.id)!.bin,
					...d.setup,
				},
			]
		: [],
);
