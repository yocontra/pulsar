/**
 * PR review: the page `#/pr/<agent>` on desktop and phone (Summary, Files
 * with review threads, Checks). The PR card's "Review" opens it. Metadata
 * and lazy chunks only (this file loads at start).
 */
import { registerDualPage } from "../../lib/registry.tsx";

registerDualPage(
	"pr",
	() => import("./ReviewDesktop.tsx"),
	() => import("./ReviewPhone.tsx"),
);
