import { registerDualPage } from "../../lib/registry.tsx";

registerDualPage(
	"handoff",
	() => import("./Handoff.tsx"),
	() => import("./HandoffPhone.tsx"),
);
