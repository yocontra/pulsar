import { lazy } from "../../lib/lazy.tsx";
import { registerPage } from "../../lib/registry.tsx";

registerPage({
	name: "handoff",
	desktop: lazy(() => import("./Handoff.tsx")),
	phone: lazy(() => import("./HandoffPhone.tsx")),
});
