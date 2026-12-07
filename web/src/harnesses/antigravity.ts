import { lazyBody } from "./lazy.ts";
import type { HarnessUi } from "./types.ts";

/** Google Antigravity. */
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
	toolCards: {
		run_command: { Body: lazyBody("CommandBody") },
		ask_question: { Body: lazyBody("QuestionBody") },
		update_steps: { Body: lazyBody("TodoBody") },
		send_message: { Body: lazyBody("MessageBody") },
	},
};
