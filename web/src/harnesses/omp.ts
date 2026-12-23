import type { HarnessUi } from "./types.ts";

export const omp: HarnessUi = {
	id: "omp",
	title(approval) {
		if (approval.tool === "ask") return "omp asks";
		if (approval.kind === "plan") return "Plan review";
		return null;
	},
	name: "OMP",
	icon: {
		viewBox: "10 12 44 44",
		paths: ["M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z"],
	},
};
