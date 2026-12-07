import { lazy } from "../../lib/lazy.tsx";
import { registerPage } from "../../lib/registry.tsx";

registerPage({
	name: "handoff",
	desktop: lazy(() => import("./Handoff.tsx")),
	phone: lazy(() =>
		import("./Handoff.tsx").then((module) => ({
			default: module.HandoffPhone,
		})),
	),
});
