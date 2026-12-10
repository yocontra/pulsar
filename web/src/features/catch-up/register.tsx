import { registerDualPage } from "../../lib/registry.tsx";

registerDualPage(
	"catch-up",
	() => import("./CatchUp.tsx"),
	() => import("./Phone.tsx"),
);
