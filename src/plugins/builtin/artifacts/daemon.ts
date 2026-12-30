import { definePlugin } from "../../../plugin-sdk.ts";

export const artifactsPlugin = definePlugin({
	id: "artifacts",
	name: "Artifacts",
	description:
		"Sandboxed HTML widgets and commentable Markdown documents for sessions.",
	daemon() {},
});
