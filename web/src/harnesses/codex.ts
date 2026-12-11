import { lazyBody } from "./lazy.ts";
import type { HarnessUi } from "./types.ts";

export const codex: HarnessUi = {
	id: "codex",
	title(approval) {
		if (approval.kind === "plan") return "Codex's plan";
		if (approval.tool === "request_user_input") return "Codex asks";
		return "Codex approval";
	},
	name: "Codex",
	icon: {
		viewBox: "2.5 2.5 19 19",
		stroke: true,
		paths: ["M18.2 7.4a8 8 0 1 0 0 9.2", "M9.5 9.2 12.3 12l-2.8 2.8"],
	},
	toolCards: {
		exec: { kind: "shell", Body: lazyBody("CommandBody") },
		exec_command: { Body: lazyBody("CommandBody") },
		shell: { Body: lazyBody("CommandBody") },
		local_shell: { Body: lazyBody("CommandBody") },
		apply_patch: { Body: lazyBody("PatchBody") },
		update_plan: { Body: lazyBody("TodoBody") },
	},
};
