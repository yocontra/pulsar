#!/usr/bin/env node
import { parseWaitTarget, selectAddr } from "./address.ts";
import { agentAddr } from "./agent-addr.ts";
import type { DaemonClient } from "./client.ts";
import type { WaitAnswer } from "./format.ts";
import type {
	AskResponse,
	CommandRule,
	CommitAttribution,
	FleetStatus,
	ForgeIssueItem,
	StopResult,
	YoloResult,
} from "./http/wire.ts";
import { neutralizeHumanTag } from "./human-tag.ts";
import { INSPECT_FILES_TIMEOUT_MS } from "./inspect-views.ts";
import { callConfirmed } from "./presence/cli.ts";
import { errStyle } from "./style.ts";
import type {
	DeliveredMessage,
	Message,
	PublicAgent,
	Receipt,
} from "./types.ts";
import { MAX_BLOCK_SECONDS, PROTOCOL_VERSION } from "./types.ts";
import { VERSION } from "./version.ts";

type Sent = { message: Message; receipts: Receipt[] };
const SEND_FLAGS = {
	priority: { type: "string", short: "p" },
	"expect-reply": BOOL,
} as const;
const callOp = <T>(
	method: string,
	params: Record<string, unknown> = {},
	timeoutMs?: number,
) => withOperatorClient((c) => c.call<T>(method, params, timeoutMs));

import { runAttachCommand } from "./cli/attach.ts";
import { runLaneCommand } from "./cli/lanes.ts";
import { runRoomCommand, runRoomsCommand } from "./cli/rooms.ts";
import { runScheduleCommand } from "./cli/schedules.ts";
import {
	BOOL,
	cliParse,
	defined,
	fail,
	failUsage,
	loadFormat,
	operatorClient,
	outJson,
	runningClient,
	STR,
	sayHello,
	style,
	withOperatorClient,
} from "./cli/shared.ts";
import {
	commandHelp,
	GROUPS,
	HELP_URL,
	helpRequested,
	parseErrorText,
	shortHelp,
	topHelp,
	usageText,
} from "./cli/usage.ts";
import { runWorkflowCommand } from "./cli/workflows.ts";

async function handoffSource(
	client: DaemonClient,
): Promise<{ id: string; cwd: string | null }> {
	const me = await client
		.call<{ agent: PublicAgent }>("whoami", {})
		.then((r) => r.agent)
		.catch(() => null);
	if (me && me.id !== "cli:operator") return { id: me.id, cwd: me.cwd };
	const here = process.cwd();
	const agents = await client.call<PublicAgent[]>("list", {
		selector: "select:*",
	});
	const latest = agents
		.filter((a) => a.cwd === here && !a.id.includes("/"))
		.sort((a, b) => b.lastSeen - a.lastSeen)[0];
	if (!latest)
		fail(
			`no session found in ${here}; name one: pulsar handoff <agent> (see pulsar ls)`,
		);
	return { id: latest.id, cwd: latest.cwd };
}

function formatHelp(text: string): string {
	if (!style.enabled) return text;
	return text
		.split("\n")
		.map((line, idx) => {
			if (idx === 0) {
				const sep = " — ";
				const pos = line.indexOf(sep);
				return pos >= 0
					? `${style.brand(line.slice(0, pos))}${style.dim(line.slice(pos))}`
					: style.brand(line);
			}
			if (line === HELP_URL) return style.url(line);
			if (
				line === "Default sequence:" ||
				GROUPS.some((group) => line === `${group}:`)
			)
				return style.heading(line);
			const row = /^(\s{2}pulsar\b.*?)(\s{2,}.*)$/.exec(line);
			if (row) return `${style.cmd(row[1]!)}${style.dim(row[2]!)}`;
			return line;
		})
		.join("\n");
}

async function showHelp(rest: string[]) {
	const [name] = rest;
	const known = name ? commandHelp(name) : undefined;
	if (!name || !known) return console.log(formatHelp(topHelp(VERSION)));
	if (known.ownHelp) return main([name, "--help"]);
	console.log(known.usage);
}

function tailAction(action: string): string {
	const s = action.padEnd(6);
	return action === "join"
		? style.ok(s)
		: action === "leave"
			? style.err(s)
			: style.dim(s);
}

async function runAcps(rest: string[]) {
	const { ACP_PROVIDERS } = await import("./harness-catalog/acp-catalog.ts");
	if (rest.length === 1 && rest[0] === "--list") {
		const { which } = await import("./setup-kit/files.ts");
		if (style.enabled) {
			for (const line of style.columns(
				ACP_PROVIDERS.map((p) => {
					const bin = which(p.binary);
					return [
						style.bold(p.id),
						p.label,
						bin ? style.ok(bin) : style.warn(`Install ${p.binary}`),
					];
				}),
			))
				console.log(line);
		} else {
			for (const p of ACP_PROVIDERS)
				console.log(
					`${p.id}\t${p.label}\t${which(p.binary) ?? `Install ${p.binary}`}`,
				);
		}
		return;
	}
	const sensitive = rest.includes("--sensitive");
	rest = rest.filter((x) => x !== "--sensitive");
	const provider = ACP_PROVIDERS.find((p) => p.id === rest[0]);
	if (!provider) failUsage("acp");
	const { validAcpModeId } = await import("./harnesses/acp-controls.ts");
	const values = new Map<string, string>();
	for (let i = 1; i < rest.length; i += 2) {
		const key = rest[i]!;
		const value = rest[i + 1];
		if (
			!["--resume", "--model", "--effort"].includes(key) ||
			values.has(key) ||
			!value ||
			/\p{Cc}/u.test(value) ||
			(key !== "--resume" && (!validAcpModeId(value) || value.trim() !== value))
		)
			failUsage("acp");
		values.set(key, value);
	}
	const sessionId = values.get("--resume");
	const model = values.get("--model");
	const effort = values.get("--effort");
	if (sessionId && (model || effort)) failUsage("acp");
	const { checkLaunchPolicy } = await import("./service/sensitive-policy.ts");
	await checkLaunchPolicy(provider.id, process.cwd(), sessionId, sensitive);
	if (sensitive) {
		if (model || effort) fail("Sensitive sessions use the provider settings");
		if (!process.stdin.isTTY || !process.stdout.isTTY)
			fail("Use an interactive terminal for Sensitive mode");
		await withOperatorClient((c) => callConfirmed(c, "sensitive.open", {}));
		return (await import("./cli/sensitive.ts")).sensitiveCli(
			provider.id,
			process.cwd(),
			sessionId,
		);
	}
	const { runAcpBridge } = await import("./harnesses/acp.ts");
	const { ACP_LAUNCH_AUTH_ENV } = await import("./harnesses/acp-identity.ts");
	const authMarker = process.env[ACP_LAUNCH_AUTH_ENV];
	delete process.env[ACP_LAUNCH_AUTH_ENV];
	await runAcpBridge({
		command: [provider.binary, ...provider.args],
		...("env" in provider ? { env: provider.env } : {}),
		harness: provider.id,
		cwd: process.cwd(),
		sessionId,
		...(authMarker && {
			onAuthenticationRequired: async () => {
				const { writeFile } = await import("node:fs/promises");
				await writeFile(authMarker, "", { flag: "wx", mode: 0o600 }).catch(
					() => {},
				);
			},
		}),
		...(model || effort ? { settings: { model, effort } } : {}),
	});
}

async function waitForReply(
	client: DaemonClient,
	msgId: string,
	receipts: Receipt[],
	timeout: number,
	fallback: string,
	extraNote = "",
) {
	const { terminalReplyText } = await loadFormat();
	const got = await client.call<WaitAnswer>(
		"wait",
		{ for: `reply:${msgId}`, timeoutSeconds: timeout },
		(timeout + 10) * 1000,
	);
	if (got.event === "reply" && got.message) {
		const hdr = `${style.heading(`Reply from ${got.message.from.name}`)}${style.dim(":")}`;
		return console.log(`${hdr}\n${got.message.body}${extraNote}`);
	}
	console.log(
		got.event === "timeout"
			? fallback
			: (terminalReplyText(msgId, got, receipts, style) ??
					`${style.id(msgId)}${style.dim(":")} ${style.status(got.event)}`),
	);
}

const DELEGATE: Record<string, (rest: string[]) => Promise<void> | void> = {
	help: showHelp,
	"--help": showHelp,
	"-h": showHelp,
	version: () => console.log(VERSION),
	"--version": () => console.log(VERSION),
	"-v": () => console.log(VERSION),
	acp: runAcps,
	storage: async (r) => (await import("./cli/storage.ts")).storage(r),
	rooms: runRoomsCommand,
	room: runRoomCommand,
	lane: runLaneCommand,
	schedule: runScheduleCommand,
	workflow: runWorkflowCommand,
	attach: runAttachCommand,
	hosted: async (r) => {
		process.exitCode = await (await import("./hosted/cli.ts")).hostedCommand(r);
	},
	"remote-mcp": async (r) =>
		(await import("./cli/remote-mcp.ts")).runRemoteMcpCommand(r),
	hook: async (r) => (await import("./hook.ts")).runHook(r[0], r.slice(1)),
	passkeys: async (r) => {
		process.exitCode = await withOperatorClient((c) => passkeysCommand(c, r));
	},
	worker: async (r) => {
		if (r.length === 1 && r[0] === "desktop-guard" && process.send) {
			await (await import("./desktop/desktop.ts")).guardDesktop();
			return;
		}
		if (r.length !== 1 || r[0] !== "native-wake" || !process.send)
			throw new Error("This worker requires a Pulsar session connection.");
		await (await import("./harnesses/native-wake.ts")).runNativeWakeWorker();
	},
	mcp: async () => (await import("./mcp.ts")).runMcp(),
	daemon: async (r) => {
		const { values } = cliParse(r, { service: BOOL }, false, false);
		await (await import("./run-daemon.ts")).runDaemon({
			service: values.service === true,
		});
	},
	setup: async (r) => {
		process.exitCode = await (await import("./setup/index.ts")).runSetup(r);
	},
	doctor: async (r) => {
		const { values } = cliParse(
			r,
			{ mesh: BOOL, json: BOOL, verbose: { type: "boolean", short: "v" } },
			false,
		);
		const { runDoctor } = await import("./setup/doctor.ts");
		process.exitCode = await runDoctor({
			meshOnly: values.mesh === true,
			json: values.json === true,
			verbose: values.verbose === true,
		});
	},
};

async function main(argv: string[]) {
	const [command, ...rest] = argv;
	if (!command) return console.log(formatHelp(shortHelp(VERSION)));
	if (helpRequested(command, rest)) return console.log(usageText(command));
	const direct = Object.hasOwn(DELEGATE, command)
		? DELEGATE[command]
		: undefined;
	if (direct) return await direct(rest);
	switch (command) {
		case "agent-send": {
			if (rest.length !== 3)
				fail(
					"usage: pulsar agent-send <ticket> <recipient-agent-id> <message>",
				);
			const { stageKapSend } = await import("./harnesses/kimi-kap-send-cli.ts");
			console.log(await stageKapSend(rest[0]!, rest[1]!, rest[2]!));
			return;
		}
		case "agent-list":
		case "agent-inbox": {
			if (rest.length !== 1 && (rest.length !== 3 || rest[1] !== "--after"))
				fail(`usage: pulsar ${command} <ticket> [--after <cursor>]`);
			const { stageKapRead } = await import("./harnesses/kimi-kap-send-cli.ts");
			const kind = command === "agent-list" ? "list" : "inbox";
			console.log(await stageKapRead(rest[0]!, kind, rest[2]));
			return;
		}
		case "ls":
		case "list": {
			const { values, positionals } = cliParse(rest, {
				json: BOOL,
				all: BOOL,
				verbose: { type: "boolean", short: "v" },
			});
			const sel = positionals.join(" ").trim() || "select:*";
			const agents = await callOp<PublicAgent[]>("list", {
				selector: sel,
				includeGone: values.all,
			});
			const { agentsTable } = await import("./cli-format.ts");
			outJson(
				agents,
				values.json,
				agentsTable(
					agents,
					sel,
					style,
					values.verbose,
					process.stdout.isTTY ? process.stdout.columns : undefined,
				),
			);
			return;
		}
		case "send": {
			if (rest[0] === "--actor-ticket") {
				const [ticket, ...args] = rest.slice(1);
				const { values, positionals } = cliParse(args, SEND_FLAGS);
				const [to, body] = positionals;
				if (!ticket || !to || !body || positionals.length !== 2)
					fail(
						"usage: pulsar send --actor-ticket <ticket> [--priority <normal|urgent|fyi>] [--expect-reply] <recipient-agent-id> <message>",
					);
				const { stageKapSend } = await import(
					"./harnesses/kimi-kap-send-cli.ts"
				);
				console.log(
					await stageKapSend(
						ticket,
						to,
						body,
						values.priority,
						values["expect-reply"],
					),
				);
				return;
			}
			const { values, positionals } = cliParse(rest, {
				...SEND_FLAGS,
				"await-reply": BOOL,
				timeout: STR,
				verbose: { type: "boolean", short: "v" },
			});
			const [to, ...words] = positionals;
			if (!to || words.length === 0) failUsage("send");
			const awaitReply = values["await-reply"] ?? false;
			const timeout = Number(values.timeout ?? 120);
			if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1800)
				fail("--timeout is whole seconds, 1 to 1800");
			await withOperatorClient(async (client) => {
				const r = await client.call<Sent>("send", {
					to,
					body: words.join(" "),
					priority: values.priority ?? (awaitReply ? "urgent" : "normal"),
					expectReply: awaitReply || (values["expect-reply"] ?? false),
				});
				const { sentText } = await import("./cli-format.ts");
				console.log(
					sentText("Sent", r.message.id, r.receipts, style, values.verbose),
				);
				if (!awaitReply) return;
				const fb = style.inlineCode(
					style.dim(
						`No reply within ${timeout}s; replies land in \`pulsar inbox\`.`,
					),
				);
				await waitForReply(client, r.message.id, r.receipts, timeout, fb);
			});
			return;
		}
		case "reply": {
			if (rest[0] === "--actor-ticket") {
				if (rest.length !== 4)
					fail(
						"usage: pulsar reply --actor-ticket <ticket> <message-id> <message>",
					);
				const { stageKapReply } = await import(
					"./harnesses/kimi-kap-send-cli.ts"
				);
				console.log(await stageKapReply(rest[1]!, rest[2]!, rest[3]!));
				return;
			}
			const [messageId, ...words] = rest;
			if (!messageId || words.length === 0) failUsage("reply");
			const r = await callOp<Sent>("reply", {
				messageId,
				body: words.join(" "),
			});
			const { sentText } = await import("./cli-format.ts");
			console.log(sentText("Replied", r.message.id, r.receipts, style));
			return;
		}
		case "wait": {
			const { values, positionals } = cliParse(rest, { timeout: STR });
			const [what] = positionals;
			if (positionals.length !== 1 || !what) failUsage("wait");
			try {
				parseWaitTarget(what);
			} catch (e) {
				fail((e as Error).message);
			}
			const timeout = Number(values.timeout ?? 60);
			if (
				!Number.isInteger(timeout) ||
				timeout < 1 ||
				timeout > MAX_BLOCK_SECONDS
			)
				fail(`--timeout is whole seconds, 1 to ${MAX_BLOCK_SECONDS}`);
			const answer = await callOp<WaitAnswer>(
				"wait",
				{ for: what, timeoutSeconds: timeout },
				(timeout + 10) * 1000,
			);
			const { waitText } = await loadFormat();
			console.log(waitText(answer, timeout, style));
			return;
		}
		case "inbox": {
			const r = await callOp<{ messages: DeliveredMessage[] }>("inbox", {
				markRead: true,
				limit: 100,
			});
			const { formatMessage } = await loadFormat();
			console.log(
				r.messages.length
					? r.messages.map((m) => formatMessage(m, style)).join("\n")
					: style.dim("No unread messages."),
			);
			return;
		}
		case "tail": {
			const client = await operatorClient();
			client.on("agent", (d) => {
				const { action, agent } = d as { action: string; agent: PublicAgent };
				console.log(
					`${style.dim(new Date().toLocaleTimeString())}  ${tailAction(action)} ${style.bold(agent.name)} ${style.harness(agent.harness)}${agent.project ? style.dim(` project=${agent.project}`) : ""}`,
				);
			});
			client.on("message", (d) => {
				const { message, recipients } = d as {
					message: Message;
					recipients: string[];
				};
				console.log(
					`${style.dim(new Date().toLocaleTimeString())}  ${style.cyan("msg".padEnd(6))} ${style.bold(neutralizeHumanTag(message.fromName))} ${style.sym.arrow} ${style.cmd(message.to)} ${style.dim(`(${recipients.join(", ")}):`)} ${neutralizeHumanTag(message.body).replace(/\s+/g, " ").slice(0, 160)}`,
				);
			});
			await client.call("tail");
			console.log(style.dim("Watching Pulsar traffic. Ctrl-C to stop."));
			client.onClose(() => process.exit(0));
			await new Promise(() => {});
			return;
		}
		case "ask": {
			const { values, positionals } = cliParse(rest, {
				selector: STR,
				direct: BOOL,
			});
			const question = positionals.join(" ").trim();
			if (!question) failUsage("ask");
			await withOperatorClient(async (client) => {
				const r = await client.call<AskResponse>("lookup", {
					question,
					...defined({ selector: values.selector }),
				});
				const { askText } = await loadFormat();
				console.log(askText(r, style));
				if (!values.direct || !r.matches.length) return;
				const ids = r.matches.slice(0, 5).map((m) => m.agent.id);
				const sent = await client.call<Sent>("send", {
					to: selectAddr(`id=${ids.join("|")}`),
					body: question,
					priority: "normal",
					expectReply: true,
				});
				console.log(
					`\n${style.dim(`Asked ${ids.length} agent(s) (${sent.message.id}); waiting up to 120s…`)}`,
				);
				const fb = style.dim("No reply yet; replies land in `pulsar inbox`.");
				await waitForReply(
					client,
					sent.message.id,
					sent.receipts,
					120,
					fb,
					`\n${style.dim("(others land in `pulsar inbox`)")}`,
				);
			});
			return;
		}
		case "inspect": {
			const { values, positionals } = cliParse(rest, {
				view: STR,
				turns: STR,
				since: STR,
				note: STR,
				file: STR,
				search: STR,
				offset: STR,
				limit: STR,
				refresh: BOOL,
				json: BOOL,
			});
			const [agent] = positionals;
			if (!agent || positionals.length !== 1) failUsage("inspect");
			const r = await callOp<{ text: string; cwd?: string | null }>(
				"agents.inspect",
				{
					agent,
					cwd: process.cwd(),
					surface: "cli",
					...defined({
						view: values.view,
						turns: values.turns ? Number(values.turns) : undefined,
						since: values.since,
						note: values.note,
						file: values.file,
						search: values.search,
						offset: values.offset ? Number(values.offset) : undefined,
						limit: values.limit ? Number(values.limit) : undefined,
						refresh: values.refresh ? true : undefined,
					}),
				},
				values.view === "files" ||
					values.file === "diff" ||
					values.search ||
					values.offset
					? INSPECT_FILES_TIMEOUT_MS
					: undefined,
			);
			console.log(values.json ? JSON.stringify(r) : r.text);
			return;
		}
		case "handoff": {
			const { values, positionals } = cliParse(rest, {
				note: STR,
				to: STR,
			});
			if (positionals.length > 1) failUsage("handoff");
			await withOperatorClient(async (client) => {
				let source = positionals[0];
				let sourceCwd: string | null = null;
				if (!source) {
					const picked = await handoffSource(client);
					source = agentAddr(picked.id);
					sourceCwd = picked.cwd;
				}
				const r = await client.call<{ text: string; cwd?: string | null }>(
					"agents.inspect",
					{
						agent: source,
						view: "instructions",
						...defined({ note: values.note }),
					},
				);
				sourceCwd ??= r.cwd ?? null;
				const to = values.to;
				if (!to) return console.log(r.text);
				const { handoffArgv } = await import("./handoff-argv.ts");
				const argv = handoffArgv(to, r.text);
				if (!argv) {
					const sent = await client.call<Sent>("send", {
						to,
						body: r.text,
						priority: "normal",
					});
					const { sentText } = await import("./cli-format.ts");
					console.log(
						sentText("Sent the handoff", sent.message.id, sent.receipts, style),
					);
					return;
				}
				client.close();
				const { spawnSync } = await import("node:child_process");
				const { existsSync } = await import("node:fs");
				const cwd =
					sourceCwd && existsSync(sourceCwd) ? sourceCwd : process.cwd();
				console.error(`Starting ${argv[0]} in ${cwd} with the handoff…`);
				const { platformCommand } = await import("./win-command-sync.ts");
				const cmd = platformCommand(argv[0]!, argv.slice(1), { cwd });
				const run = spawnSync(cmd.cmd, cmd.args, {
					cwd,
					stdio: "inherit",
					...(cmd.windowsVerbatimArguments
						? { windowsVerbatimArguments: true }
						: {}),
				});
				if (run.error) fail(`could not start ${argv[0]}: ${run.error.message}`);
				process.exit(run.status ?? 1);
			});
			return;
		}
		case "interrupt": {
			const [agent] = rest;
			if (!agent || rest.length !== 1) failUsage("interrupt");
			const r = await callOp<StopResult>("stop", { agent });
			const words: Record<StopResult["result"], string> = {
				pending: "Stop pending",
				interrupted: "interrupted",
				"not-running": "was not running a turn",
				unsupported: "can't be interrupted from here",
			};
			const label =
				r.result === "interrupted"
					? style.ok(words[r.result])
					: r.result === "pending"
						? style.cmd(words[r.result])
						: r.result === "unsupported"
							? style.err(words[r.result])
							: style.dim(words[r.result]);
			console.log(
				`${style.bold(r.agentId)} ${label} ${style.dim(`(${r.via}${r.detail ? `: ${r.detail}` : ""})`)}`,
			);
			if (r.result === "unsupported") process.exitCode = 1;
			return;
		}
		case "yolo": {
			const [agent, action = "status"] = rest;
			if (
				!agent ||
				rest.length > 2 ||
				!["on", "off", "status"].includes(action)
			)
				failUsage("yolo");
			const r = await callOp<YoloResult>("agent.yolo", {
				agent,
				...(action === "status" ? {} : { enabled: action === "on" }),
			});
			const stateLabel = r.yolo
				? style.ok("YOLO auto-approve ON")
				: style.dim("YOLO auto-approve OFF");
			const extra = r.approvedPending
				? style.dim(` (approved ${r.approvedPending} pending)`)
				: "";
			const waiting = r.awaitingProvider
				? style.dim(
						` (awaiting provider confirmation for ${r.awaitingProvider})`,
					)
				: "";
			console.log(`${style.bold(r.agentId)} ${stateLabel}${extra}${waiting}`);
			return;
		}
		case "status": {
			const client = await runningClient();
			if (!client)
				return console.log(
					style.dim("daemon: not running (it starts on first use)"),
				);
			try {
				await sayHello(client);
				const st = await client.call<{
					version: string;
					pid: number;
					agents: number;
					service?: boolean;
					app?: { state?: string };
				}>("status");
				if (rest.includes("--json") || !process.stdout.isTTY)
					console.log(JSON.stringify(st, null, 2));
				else
					console.log(
						`${style.sym.ok} ${style.bold("daemon")} ${st.version} ${style.dim(
							[
								`pid ${st.pid}`,
								st.service === undefined
									? null
									: st.service
										? "background service"
										: "on demand",
								`${st.agents} agent${st.agents === 1 ? "" : "s"}`,
								st.app?.state ? `app ${st.app.state}` : null,
							]
								.filter(Boolean)
								.join(" · "),
						)}`,
					);
			} finally {
				client.close();
			}
			return;
		}
		case "stop": {
			if (rest.length) failUsage("stop");
			const client = await runningClient();
			if (!client) return console.log(style.dim("daemon was not running"));
			try {
				await client.call("hello", {
					protocol: PROTOCOL_VERSION,
					version: VERSION,
					registration: { role: "cli" },
				});
				await client.call("shutdown");
			} finally {
				client.close();
			}
			console.log(style.ok("daemon stopped"));
			return;
		}
		case "qr": {
			const {
				appUrlOrReason,
				FUNNEL_PRIVATE_RELAY_HINT,
				MESH_OFF,
				meshIsOn,
				readSettings,
				remoteMcpConfig,
			} = await import("./net/config.ts");
			if (!meshIsOn()) {
				if (!process.stdin.isTTY || !process.stdout.isTTY) fail(MESH_OFF);
				const { confirm } = await import("./setup/steps.ts");
				if (!(await confirm("The agent mesh is off. Turn it on now?")))
					fail("the agent mesh stays off; `pulsar mesh on` turns it on");
				const { meshOn } = await import("./setup/mesh-cli.ts");
				process.exitCode = await meshOn({
					yes: false,
					confirmed: true,
					approvals: true,
					prove: false,
				});
				return;
			}
			const r = await appUrlOrReason();
			if ("reason" in r) fail(r.reason);
			const { terminalQr } = await import("./setup/mesh.ts");
			console.log(`${await terminalQr(r.url)}\n${style.url(r.url)}`);
			if (remoteMcpConfig(process.env, readSettings()).enabled) {
				console.log(style.dim(FUNNEL_PRIVATE_RELAY_HINT));
			}
			return;
		}
		case "ui": {
			const { appUrlOrReason } = await import("./net/config.ts");
			const r = await appUrlOrReason();
			if ("reason" in r) fail(r.reason);
			const { runCommand } = await import("./setup/service.ts");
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
			return;
		}
		case "mesh": {
			const [verb, ...args] = rest;
			const mesh = await import("./setup/mesh-cli.ts");
			switch (verb) {
				case undefined:
				case "status": {
					const client = await runningClient();
					try {
						if (client) await sayHello(client);
						process.exitCode = await mesh.meshStatus(client);
					} finally {
						client?.close();
					}
					return;
				}
				case "on":
					process.exitCode = await mesh.meshOnCommand(args);
					return;
				case "off":
					process.exitCode = await mesh.meshOffCommand(args);
					return;
				case "list":
				case "allow":
				case "deny":
				case "forget":
				case "owner": {
					const { poolCommand } = await import("./pool-cli.ts");
					try {
						process.exitCode = await withOperatorClient((c) =>
							poolCommand(c, [verb, ...args]),
						);
					} catch (e) {
						fail((e as Error).message);
					}
					return;
				}
				case "help":
				case "--help":
				case "-h":
					console.log(mesh.MESH_HELP);
					return;
				default:
					fail(`unknown mesh command "${verb}". Run pulsar mesh help.`);
			}
			return;
		}
		case "wake": {
			if (!process.env.ANTIGRAVITY_LS_ADDRESS) return;
			try {
				const ok = await withOperatorClient(async () =>
					(await import("./harnesses/native-wake.ts")).startNativeWake(
						"antigravity",
						process.env.ANTIGRAVITY_CONVERSATION_ID ?? null,
						undefined,
						true,
					),
				);
				if (ok) console.log("Registered Antigravity wake.");
				else {
					console.error(
						"Could not register Antigravity wake. Run outside the sandbox if sandboxing is enabled.",
					);
					process.exitCode = 1;
				}
			} catch (err) {
				console.error(
					`pulsar wake failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				process.exitCode = 1;
			}
			return;
		}
		case "spawn": {
			const { values, positionals } = cliParse(rest, {
				harness: STR,
				profile: STR,
				machine: STR,
				cwd: STR,
				branch: STR,
				base: STR,
				model: STR,
				effort: STR,
				name: STR,
				worktree: BOOL,
				"copy-env": BOOL,
				"no-copy-env": BOOL,
				json: BOOL,
			});
			const prompt = positionals.join(" ").trim() || undefined;
			const copyEnv = values["no-copy-env"]
				? false
				: values["copy-env"] === true
					? true
					: undefined;
			const r = await callOp<{
				ok: boolean;
				launchId?: string;
				detail?: string;
			}>("manage_agent", {
				action: "spawn",
				cwd: values.cwd ?? process.cwd(),
				...defined({
					harness: values.harness,
					profile: values.profile,
					machine: values.machine,
					branch: values.branch,
					base: values.base,
					model: values.model,
					effort: values.effort,
					name: values.name,
					worktree: values.worktree ? true : undefined,
					copyEnv,
					prompt,
				}),
			});
			console.log(
				values.json ? JSON.stringify(r) : (r.detail ?? r.launchId ?? "spawned"),
			);
			return;
		}
		case "fork": {
			const { values, positionals } = cliParse(rest, {
				harness: STR,
				profile: STR,
				machine: STR,
				branch: STR,
				base: STR,
				name: STR,
				ref: STR,
				prompt: STR,
				"no-worktree": BOOL,
				"no-copy-env": BOOL,
				json: BOOL,
			});
			const [target] = positionals;
			if (!target) failUsage("fork");
			const r = await callOp<{ detail?: string; launchId?: string }>(
				"manage_agent",
				{
					action: "fork",
					target,
					worktree: !values["no-worktree"],
					copyEnv: !values["no-copy-env"],
					...defined({
						harness: values.harness,
						profile: values.profile,
						machine: values.machine,
						branch: values.branch,
						base: values.base,
						name: values.name,
						ref: values.ref,
						prompt: values.prompt,
					}),
				},
			);
			console.log(
				values.json ? JSON.stringify(r) : (r.detail ?? r.launchId ?? "forked"),
			);
			return;
		}
		case "archive":
		case "unarchive": {
			const [target] = rest;
			if (!target) failUsage(command);
			const r = await callOp<{ detail?: string }>("manage_agent", {
				action: command,
				target,
			});
			console.log(r.detail ?? `${command}d ${target}`);
			return;
		}
		case "profiles": {
			const [verb = "list", ...args] = rest;
			await withOperatorClient(async (client) => {
				if (verb === "list") {
					const r = await client.call<{
						profiles: Array<{
							id: string;
							name: string;
							harness: string | null;
							model: string | null;
							worktree: boolean;
						}>;
					}>("profiles.list", {});
					if (!r.profiles.length) return console.log("No saved profiles.");
					for (const p of r.profiles)
						console.log(
							`${p.name} (${p.id}) · harness=${p.harness ?? "any"} model=${p.model ?? "default"} worktree=${p.worktree ? "yes" : "no"}`,
						);
				} else if (verb === "save") {
					const { values, positionals } = cliParse(args, {
						id: STR,
						harness: STR,
						model: STR,
						effort: STR,
						mode: STR,
						worktree: BOOL,
						"no-copy-env": BOOL,
						"prompt-prefix": STR,
						"setup-cmd": STR,
					});
					const [name] = positionals;
					if (!name) failUsage("profiles");
					const r = await client.call<{
						profile: { id: string; name: string };
					}>("profiles.save", {
						...defined({
							id: values.id,
							harness: values.harness,
							model: values.model,
							effort: values.effort,
							mode: values.mode,
							promptPrefix: values["prompt-prefix"],
							setupCmd: values["setup-cmd"],
						}),
						name,
						worktree: values.worktree === true,
						copyEnv: !values["no-copy-env"],
					});
					console.log(`Saved profile ${r.profile.name} (${r.profile.id})`);
				} else if (verb === "delete") {
					const [idOrName] = args;
					if (!idOrName) failUsage("profiles");
					const r = await client.call<{ deleted: boolean }>("profiles.delete", {
						id: idOrName,
					});
					if (!r.deleted) fail(`Profile "${idOrName}" not found.`);
					console.log(`Deleted profile ${idOrName}.`);
				} else failUsage("profiles", `unknown profiles command "${verb}"`);
			});
			return;
		}
		case "scripts": {
			const [verb = "list", target, scriptId] = rest;
			if (!target || (verb !== "list" && verb !== "run")) failUsage("scripts");
			await withOperatorClient(async (client) => {
				if (verb === "list") {
					const r = await client.call<{
						scripts: Array<{ id: string; source: string; command: string }>;
					}>("scripts.list", { agent: target });
					if (!r.scripts.length)
						return console.log("No repository scripts detected.");
					for (const s of r.scripts)
						console.log(`${s.id} (${s.source}): ${s.command}`);
					return;
				}
				if (!scriptId) failUsage("scripts");
				const r = await client.call<{
					ok: boolean;
					exitCode: number | null;
					stdout: string;
					stderr: string;
				}>("scripts.exec", { agent: target, scriptId });
				if (r.stdout) process.stdout.write(r.stdout);
				if (r.stderr) process.stderr.write(r.stderr);
				process.exitCode = r.ok ? 0 : (r.exitCode ?? 1);
			});
			return;
		}
		case "checkpoint": {
			const { values, positionals } = cliParse(rest, {
				label: STR,
				json: BOOL,
			});
			const [target] = positionals;
			if (!target) failUsage("checkpoint");
			const r = await callOp<{ detail?: string }>("manage_agent", {
				action: "checkpoint",
				target,
				...defined({ label: values.label }),
			});
			console.log(
				values.json ? JSON.stringify(r) : (r.detail ?? "checkpoint saved"),
			);
			return;
		}
		case "checkpoints": {
			const [target] = rest;
			if (!target) failUsage("checkpoints");
			const r = await callOp<{
				items: Array<{
					id: string;
					commitSha: string;
					filesChanged: number;
					label?: string;
					createdAt: number;
				}>;
			}>("checkpoints.list", { agent: target });
			if (!r.items.length) return console.log("No checkpoints recorded.");
			for (const cp of r.items)
				console.log(
					`${cp.id}  ${cp.commitSha.slice(0, 8)}  ${cp.filesChanged} files${cp.label ? `  ${cp.label}` : ""}`,
				);
			return;
		}
		case "rewind": {
			const [target, ref] = rest;
			if (!target || !ref) failUsage("rewind");
			const r = await callOp<{ detail?: string }>("manage_agent", {
				action: "restore",
				target,
				ref,
			});
			console.log(r.detail ?? `Rewound to ${ref}`);
			return;
		}
		case "fleet": {
			const { values } = cliParse(rest, { view: STR, json: BOOL });
			const view =
				values.view === "overlaps" || values.view === "limits"
					? values.view
					: "fleet";
			const fleet = await callOp<FleetStatus>("fleet.status");
			console.log(
				values.json
					? JSON.stringify(fleet)
					: (await import("./cli/fleet.ts")).fleetTable(
							fleet,
							view,
							style,
							process.stdout.isTTY ? process.stdout.columns : undefined,
						),
			);
			return;
		}
		case "git": {
			const [sub, sha, ...more] = rest;
			if (sub !== "why" || !sha || more.length) failUsage("git");
			const r = await callOp<{ attribution: CommitAttribution | null }>(
				"git.why",
				{ sha, repoRoot: process.cwd() },
			);
			if (!r.attribution)
				return console.log(`No Pulsar agent attribution found for ${sha}.`);
			const a = r.attribution;
			const where = `${agentAddr(a.agentName)} (${a.harness}${a.machine ? ` on ${a.machine}` : ""})`;
			console.log(
				`${a.shortSha}  ${where}${a.branch ? ` branch=${a.branch}` : ""}${a.summary ? `\n  ${a.summary}` : ""}`,
			);
			return;
		}
		case "issues": {
			const { values } = cliParse(rest, {
				cwd: STR,
				provider: STR,
				query: STR,
				json: BOOL,
			});
			const r = await callOp<{ items: ForgeIssueItem[] }>("forges.issues", {
				cwd: values.cwd ?? process.cwd(),
				...defined({ provider: values.provider, query: values.query }),
			});
			const txt = r.items.length
				? r.items
						.map(
							(x) =>
								`${x.provider.padEnd(7)} ${x.key.padEnd(10)} ${x.title}${x.project ? style.dim(` (${x.project})`) : ""}`,
						)
						.join("\n")
				: "No open issues found.";
			outJson(r.items, values.json, txt);
			return;
		}
		case "guardrails": {
			const { values, positionals } = cliParse(rest, {
				action: STR,
				match: STR,
				reason: STR,
				json: BOOL,
			});
			const sub = positionals[0] ?? "list";
			if (sub === "list") {
				const r = await callOp<{ rules: CommandRule[] }>("guardrails.list");
				const txt = r.rules.length
					? r.rules
							.map(
								(x) =>
									`${x.id} [${x.enabled ? "on" : "off"}] ${x.action} (${x.match}) ${x.pattern}${x.reason ? ` — ${x.reason}` : ""}`,
							)
							.join("\n")
					: "No command guardrails configured.";
				outJson(r.rules, values.json, txt);
			} else if (sub === "add") {
				const pattern = positionals.slice(1).join(" ").trim();
				if (!pattern) failUsage("guardrails");
				const r = await callOp<{ rule: CommandRule }>("guardrails.add", {
					pattern,
					...defined({
						action: values.action,
						match: values.match,
						reason: values.reason,
					}),
				});
				outJson(
					r.rule,
					values.json,
					`Added guardrail ${r.rule.id}: ${r.rule.action} (${r.rule.match}) "${r.rule.pattern}"`,
				);
			} else if (sub === "remove") {
				const id = positionals[1];
				if (!id) failUsage("guardrails");
				const r = await callOp<{ removed: boolean }>("guardrails.remove", {
					id,
				});
				console.log(
					values.json
						? JSON.stringify(r)
						: r.removed
							? `Removed ${id}`
							: `No guardrail ${id}`,
				);
			} else failUsage("guardrails", `unknown guardrails command "${sub}"`);
			return;
		}
		default:
			fail(`unknown command "${command}". Run pulsar --help.`);
	}
}

async function passkeysCommand(
	client: DaemonClient,
	args: string[],
): Promise<number> {
	const [sub = "list", id] = args;
	if (sub === "list") {
		const r = await client.call<{
			passkeys: {
				id: string;
				label: string;
				createdAt: number;
				lastUsedAt: number | null;
			}[];
		}>("passkeys.list");
		if (r.passkeys.length === 0) {
			console.log(
				style.inlineCode(
					style.dim("No passkeys yet · `pulsar mesh on --prove` adds one"),
				),
			);
			return 0;
		}
		const meta = (p: { createdAt: number; lastUsedAt: number | null }) =>
			`added ${new Date(p.createdAt).toLocaleString()}${p.lastUsedAt ? `, last used ${new Date(p.lastUsedAt).toLocaleString()}` : ""}`;
		if (style.enabled) {
			for (const line of style.columns(
				r.passkeys.map((p) => [
					style.id(p.id),
					style.bold(p.label),
					style.dim(meta(p)),
				]),
			))
				console.log(line);
		} else {
			for (const p of r.passkeys)
				console.log(`${p.id}  ${p.label}  ${meta(p)}`);
		}
		return 0;
	}
	if (sub === "remove") {
		if (!id) {
			process.stderr.write(`${errStyle.dim(usageText("passkeys"))}\n`);
			return 2;
		}
		const r = await callConfirmed<{ removed: boolean }>(
			client,
			"passkeys.remove",
			{ id },
		);
		console.log(
			r.removed
				? `${style.ok("Removed passkey")} ${style.id(id)}.`
				: `${style.warn("No passkey")} ${style.id(id)}.`,
		);
		return r.removed ? 0 : 1;
	}
	process.stderr.write(`${errStyle.dim(usageText("passkeys"))}\n`);
	return 1;
}

main(process.argv.slice(2)).catch((e) => {
	const parseError = parseErrorText(e);
	const command = process.argv[2];
	if (parseError && command && commandHelp(command))
		failUsage(command, parseError);
	fail(parseError ?? (e as Error).message);
});
