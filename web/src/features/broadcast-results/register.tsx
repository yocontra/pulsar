import { registerDualPage } from "../../lib/registry.tsx";

registerDualPage(
	"broadcast-results",
	() => import("./Results.tsx"),
	() => import("./Phone.tsx"),
);
