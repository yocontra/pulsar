import { type ComponentType, lazy } from "react";
import type { BodyProps } from "../session/tools/bodies.tsx";
import { lazyBody } from "./lazy.ts";
import type { HarnessUi } from "./types.ts";

type OmpBodies = typeof import("../session/tools/omp.tsx");

const ompBody = (
	name: "OmpReadBody" | "OmpGrepBody" | "OmpGlobBody",
): ComponentType<BodyProps> =>
	lazy(() =>
		import("../session/tools/omp.tsx").then((m: OmpBodies) => ({
			default: m[name],
		})),
	);

export const omp: HarnessUi = {
	id: "omp",
	title(approval) {
		if (approval.tool === "ask") return "omp asks";
		if (approval.kind === "plan") return "Plan review";
		return null;
	},
	name: "omp",
	icon: {
		viewBox: "10 12 44 44",
		paths: ["M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z"],
	},
	toolCards: {
		bash: { Body: lazyBody("CommandBody") },
		read: { Body: ompBody("OmpReadBody") },
		grep: { Body: ompBody("OmpGrepBody") },
		glob: { Body: ompBody("OmpGlobBody") },
		eval: { Body: lazyBody("CodeBody") },
		ask: { Body: lazyBody("QuestionBody") },
		task: { kind: "task", Body: lazyBody("TaskBody") },
		todo: { Body: lazyBody("TodoBody") },
	},
};
