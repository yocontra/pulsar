import type { HarnessUi } from "./types.ts";

export const antigravity: HarnessUi = {
	id: "antigravity",
	title(approval) {
		if (approval.kind === "plan") return "Antigravity's plan";
		if (approval.tool === "ask_question" || approval.kind === "question")
			return "Antigravity asks";
		return "Antigravity approval";
	},
	name: "Google Antigravity",
	icon: { symbol: "antigravity" },
};
