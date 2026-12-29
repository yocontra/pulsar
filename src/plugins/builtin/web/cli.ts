import { fail } from "../../../cli/shared.ts";
import {
	appUrlOrReason,
	FUNNEL_PRIVATE_RELAY_HINT,
	localOrRemoteAppUrl,
	MESH_OFF,
	meshIsOn,
	readSettings,
	remoteMcpConfig,
} from "../../../net/config.ts";
import { definePlugin, type PluginCommand } from "../../../plugin-sdk.ts";
import { style } from "../../../style.ts";

export const webCommands: readonly PluginCommand[] = [
	{
		name: "ui",
		synopsis: "ui",
		summary: "open the app in your browser",
		usage: "usage: pulsar ui",
		async run() {
			const r = await localOrRemoteAppUrl();
			if ("reason" in r) fail(r.reason);
			const { runCommand } = await import("../../../setup/service.ts");
			const opener =
				process.platform === "darwin"
					? "open"
					: process.platform === "win32"
						? "explorer"
						: "xdg-open";
			const opened = await runCommand(opener, [r.url]);
			console.log(
				opened.ok
					? `${style.ok("Opened")} ${style.url(r.url)}`
					: `Open ${style.url(r.url)}`,
			);
			return 0;
		},
	},
	{
		name: "qr",
		synopsis: "qr",
		summary: "show a QR code that opens the app on a phone",
		usage: `usage: pulsar qr

Offers to turn the agent mesh on when it is off.`,
		async run() {
			if (!meshIsOn()) {
				if (!process.stdin.isTTY || !process.stdout.isTTY) fail(MESH_OFF);
				const { confirm } = await import("../../../setup/steps.ts");
				if (!(await confirm("The agent mesh is off. Turn it on now?")))
					fail("the agent mesh stays off; `pulsar mesh on` turns it on");
				const { meshOn } = await import("../../../setup/mesh-cli.ts");
				return await meshOn({
					yes: false,
					confirmed: true,
					approvals: true,
					prove: false,
				});
			}
			const r = await appUrlOrReason();
			if ("reason" in r) fail(r.reason);
			const { terminalQr } = await import("../../../setup/mesh.ts");
			console.log(`${await terminalQr(r.url)}\n${style.url(r.url)}`);
			if (remoteMcpConfig(process.env, readSettings()).enabled) {
				console.log(style.dim(FUNNEL_PRIVATE_RELAY_HINT));
			}
			return 0;
		},
	},
];

export const webCliPlugin = definePlugin({
	id: "web",
	name: "Pulsar Web UI",
	commands: webCommands,
});
