import { HARNESSES } from "../../../src/harness-catalog/catalog.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { cursor } from "./cursor.ts";
import { gemini } from "./gemini.ts";
import { omp } from "./omp.ts";
import { opencode } from "./opencode.ts";
import { pi } from "./pi.ts";
import type { HarnessUi } from "./types.ts";
import { vscode } from "./vscode.ts";

export type {
	HarnessIcon,
	HarnessUi,
	ToolCard,
	ToolCardMap,
	ToolHeadProps,
} from "./types.ts";

const custom: readonly HarnessUi[] = [
	antigravity,
	claude,
	codex,
	omp,
	pi,
	opencode,
	cursor,
	vscode,
];

export const HARNESS_UI: readonly HarnessUi[] = HARNESSES.map((h) => ({
	name: h.label,
	id: h.id,
	icon: { symbol: h.id },
	...custom.find((ui) => ui.id === h.id),
}));

const byId = new Map([...HARNESS_UI, gemini].map((h) => [h.id, h]));

export function harnessUi(id: string | null | undefined): HarnessUi {
	return (id && byId.get(id)) || { id: id ?? "unknown" };
}
