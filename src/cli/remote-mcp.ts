import {
	DEFAULT_REMOTE_MCP_PORT,
	readSettings,
	remoteMcpConfig,
	writeSettings,
} from "../net/config.ts";
import { REMOTE_MCP_HARNESSES } from "../remote-mcp/tokens.ts";
import { style } from "../style.ts";
import {
	BOOL,
	cliParse,
	failUsage,
	STR,
	withOperatorClient,
} from "./shared.ts";

function printJson(value: unknown) {
	console.log(JSON.stringify(value, null, 2));
}

function parsePort(raw: string | undefined): number {
	const value = raw === undefined ? DEFAULT_REMOTE_MCP_PORT : Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 65535) {
		failUsage(
			"remote-mcp",
			`Invalid port "${raw}". Choose an integer between 1 and 65535.`,
		);
	}
	return value;
}

function printExposeHint(port: number, publicUrl?: string) {
	console.log("");
	console.log(style.dim("Expose over HTTPS with Tailscale Funnel:"));
	console.log(`  tailscale funnel --bg ${port}`);
	const url = publicUrl
		? `${publicUrl.replace(/\/+$/, "")}/mcp`
		: "https://<your-tailscale-host>/mcp";
	console.log(
		style.dim(
			"Add this custom MCP URL in Claude Duet, ChatGPT Dot, Grok Bots, Meta Muse, or Gemini:",
		),
	);
	console.log(`  URL: ${url}`);
}

const TOKEN_FLAGS = {
	name: STR,
	harness: STR,
	tag: { type: "string", multiple: true },
	"webhook-url": STR,
	"webhook-secret": STR,
	"allow-manage": BOOL,
	"allow-inspect-files": BOOL,
	json: BOOL,
} as const;

export async function runRemoteMcpCommand(args: string[]): Promise<void> {
	const [sub = "status", ...rest] = args;
	if (sub === "status") {
		const { values } = cliParse(rest, { json: BOOL }, false, false);
		const cfg = remoteMcpConfig(process.env, readSettings());
		if (values.json) return printJson(cfg);
		console.log(
			cfg.enabled
				? `Remote MCP bridge enabled on http://127.0.0.1:${cfg.port}/mcp${cfg.publicUrl ? ` (${cfg.publicUrl})` : ""}`
				: `Remote MCP bridge disabled (default port ${cfg.port})`,
		);
		return;
	}
	if (sub === "enable") {
		const { values } = cliParse(
			rest,
			{ port: STR, "public-url": STR },
			false,
			false,
		);
		const port = parsePort(values.port);
		let publicUrl: string | undefined;
		if (values["public-url"]) {
			try {
				const parsed = new URL(values["public-url"]);
				if (parsed.protocol !== "https:")
					throw new Error("public-url must use https://");
				publicUrl = parsed.origin;
			} catch {
				failUsage(
					"remote-mcp",
					`Invalid --public-url "${values["public-url"]}". Use an https:// origin.`,
				);
			}
		}
		writeSettings({
			remoteMcp: {
				enabled: true,
				port,
				...(publicUrl ? { publicUrl } : {}),
			},
		});
		console.log(
			`Enabled Remote MCP bridge on http://127.0.0.1:${port}/mcp. Restart the Pulsar daemon to apply.`,
		);
		printExposeHint(port, publicUrl);
		return;
	}
	if (sub === "disable") {
		const existing = readSettings().remoteMcp;
		writeSettings({
			remoteMcp: {
				enabled: false,
				...(existing?.port ? { port: existing.port } : {}),
				...(existing?.publicUrl ? { publicUrl: existing.publicUrl } : {}),
			},
		});
		console.log(
			"Disabled Remote MCP bridge. Restart the Pulsar daemon to apply.",
		);
		return;
	}
	if (sub === "pair") {
		const { values } = cliParse(rest, TOKEN_FLAGS, false, false);
		if (!values.name) {
			failUsage(
				"remote-mcp",
				`Specify --name <name> [--harness <${REMOTE_MCP_HARNESSES.join("|")}>]`,
			);
		}
		const res = await withOperatorClient((c) =>
			c.call<{
				id: string;
				code: string;
				name: string;
				harness: string;
				expiresAt: number;
			}>("remote_mcp.pair", {
				name: values.name,
				harness: values.harness,
				tags: values.tag,
				allowManage: values["allow-manage"] === true,
				allowInspectFiles: values["allow-inspect-files"] === true,
				webhookUrl: values["webhook-url"],
				webhookSecret: values["webhook-secret"],
			}),
		);
		if (values.json) return printJson(res);
		const cfg = remoteMcpConfig(process.env, readSettings());
		console.log(
			`Pairing code for "${res.name}" (${res.harness}), valid for 10 minutes (single use):`,
		);
		console.log("");
		console.log(`  ${res.code}`);
		printExposeHint(cfg.port, cfg.publicUrl);
		console.log("  Auth: OAuth (enter the pairing code when prompted)");
		return;
	}
	if (sub === "token") {
		const [action = "list", ...tail] = rest;
		if (action === "list") {
			const { values } = cliParse(tail, { json: BOOL }, false, false);
			const res = await withOperatorClient((c) =>
				c.call<{
					tokens: Array<{
						id: string;
						name: string;
						harness: string;
						tags: string[];
						allowManage: boolean;
						allowInspectFiles: boolean;
						hasWebhook: boolean;
						webhookHost?: string;
						oauth: boolean;
						lastUsedAt: number | null;
					}>;
				}>("remote_mcp.list", {}),
			);
			if (values.json) return printJson(res.tokens);
			if (!res.tokens.length) {
				console.log("No Remote MCP tokens configured.");
				return;
			}
			for (const t of res.tokens) {
				const scopes = [
					...(t.allowManage ? ["manage"] : []),
					...(t.allowInspectFiles ? ["inspect-files"] : []),
				];
				const extras = [
					t.harness,
					t.oauth ? "oauth" : "bearer",
					scopes.length ? `scopes:${scopes.join(",")}` : "inbox-peer",
					t.hasWebhook ? `webhook:${t.webhookHost ?? "on"}` : null,
				]
					.filter(Boolean)
					.join(" · ");
				console.log(`${t.id}  ${t.name}  (${extras})`);
			}
			return;
		}
		if (action === "create") {
			const { values } = cliParse(tail, TOKEN_FLAGS, false, false);
			if (!values.name) {
				failUsage(
					"remote-mcp",
					`Specify --name <name> [--harness <${REMOTE_MCP_HARNESSES.join("|")}>]`,
				);
			}
			const res = await withOperatorClient((c) =>
				c.call<{
					record: { id: string; name: string; harness: string };
					token: string;
				}>("remote_mcp.create", {
					name: values.name,
					harness: values.harness,
					tags: values.tag,
					allowManage: values["allow-manage"] === true,
					allowInspectFiles: values["allow-inspect-files"] === true,
					webhookUrl: values["webhook-url"],
					webhookSecret: values["webhook-secret"],
				}),
			);
			if (values.json) return printJson(res);
			const cfg = remoteMcpConfig(process.env, readSettings());
			console.log(
				`Created Remote MCP token ${res.record.id} for "${res.record.name}" (${res.record.harness}).`,
			);
			console.log("");
			console.log(`Token (save now — shown once): ${res.token}`);
			printExposeHint(cfg.port, cfg.publicUrl);
			console.log("  Auth: Authorization: Bearer <token>");
			return;
		}
		if (action === "revoke") {
			const [target] = tail;
			if (!target) {
				failUsage("remote-mcp", "Specify a token id or name to revoke.");
			}
			const res = await withOperatorClient((c) =>
				c.call<{ revoked: string | null }>("remote_mcp.revoke", {
					idOrName: target,
				}),
			);
			if (!res.revoked) {
				console.error(`No Remote MCP token matching "${target}".`);
				process.exitCode = 1;
				return;
			}
			console.log(`Revoked Remote MCP token ${res.revoked}.`);
			return;
		}
		failUsage(
			"remote-mcp",
			"Usage: pulsar remote-mcp token <list|create|revoke> [options]",
		);
	}
	failUsage(
		"remote-mcp",
		"Usage: pulsar remote-mcp <status|enable|disable|pair|token ...>",
	);
}
