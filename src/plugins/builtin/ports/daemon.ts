import { definePlugin } from "../../../plugin-sdk.ts";

export const portsPlugin = definePlugin({
	id: "ports",
	name: "Port Forwards",
	description: "Forwards local loopback dev server ports over Pulsar HTTP.",
	daemon() {},
});
