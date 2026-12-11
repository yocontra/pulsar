import { registerDualPage } from "../../lib/registry.tsx";

registerDualPage(
	"pr",
	() => import("./ReviewDesktop.tsx"),
	() => import("./ReviewPhone.tsx"),
);
