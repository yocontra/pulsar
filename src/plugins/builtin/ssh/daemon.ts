import { definePlugin } from "../../../plugin-sdk.ts";

export const sshPlugin = definePlugin({
	id: "ssh",
	name: "SSH Hosts",
	description:
		"Connects remote SSH hosts into the Pulsar pool using ~/.ssh/config and ssh-agent.",
	daemon() {},
});
