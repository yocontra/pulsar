#!/usr/bin/env node
import { agentAddr, parseWaitTarget, selectAddr } from "./address.ts";
import type { DaemonClient } from "./client.ts";
import type { WaitAnswer } from "./format.ts";
import type { AskResponse, StopResult } from "./http/wire.ts";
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

const SEND_FLAGS = {
	priority: { type: "string", short: "p" },
	"expect-reply": { type: "boolean" },
} as const;

const HELP = `Pulsar ${VERSION} — find and message agents on this machine or across your mesh

Usage:
  pulsar setup [--yes] [--all-detected] [--client <name>]... [--dry-run] [--no-mcp] [--skills-dir <path>] [--no-approvals] [--mesh] [--uninstall]
                                  configure detected harnesses and install session integrations
                                  asks whether to turn on the agent mesh (--mesh: turn it on without asking)
  pulsar acp --list                 list installed ACP executables and catalog entries
  pulsar acp <provider> [--resume <session-id> | --model <id> --effort <level>]   start or resume a managed ACP session
  pulsar hosted <provider> [list|view <id>]        read hosted tasks through this machine
  pulsar ls [selector] [-v]       list live agents (select:*, select:project=x, agent:name; -v: ids, tags)
  pulsar send <to> <message...>   send to agent:<name-or-id>, operator, or select:<terms>
        [--priority urgent|normal|fyi] [--expect-reply] [--await-reply [--timeout s]]
                                  (--await-reply: wait for the first reply and print it)
  pulsar reply <id> <message...>  answer a message in its thread
  pulsar wait <idle:agent:<id>|reply:id|message> [--timeout s]   wait for one event
  pulsar inbox                    read messages and replies sent to you
  pulsar tail                     stream agents joining/leaving and every message
  pulsar wake                     register this Antigravity conversation for wake delivery
  pulsar inspect <agent:...>      what an agent is doing or did, on any machine (small by default)
        [--view summary|turns|brief|instructions|files] [--turns n] [--since cursor] [--note text] [--file transcript|diff] [--search text] [--offset n] [--limit n] [--refresh]
                                  (files: its full transcript and work as git patches, written to files)
  pulsar handoff [agent:...]      print instructions that let another agent take over (default: this session)
        [--note text] [--to <agent:...>|<harness>]   (--to: send them, or start claude, codex, … with them)
  pulsar spawn [prompt...]        launch a new agent (--harness, --profile, --machine auto|<id>, --cwd, --worktree, --no-copy-env, --name)
  pulsar fork <agent:...>         fork an agent into a new worktree (--branch, --base, --ref, --prompt, --profile, --machine)
  pulsar archive <agent:...>      soft-archive an agent from main lists without stopping it
  pulsar unarchive <agent:...>    restore a soft-archived agent to main lists
  pulsar checkpoint <agent:...> [--label "..."]   save a lock-free Git workspace checkpoint
  pulsar checkpoints <agent:...>  list recorded turn checkpoints for an agent
  pulsar rewind <agent:...> <ref> rewind workspace files to a checkpoint (saves backup first)
  pulsar fleet [--view fleet|overlaps|limits]     machine load, file overlaps, and limits
  pulsar rooms [--all]            list active bus rooms and swarm boards
  pulsar room <slug> [msg...]     read or post to a bus room (--title, --goal, --kind room|swarm|committee, --members a,b, --pin)
  pulsar lane [list|get|create|add|claim|done|fail|requeue|cancel] ...   manage task lanes (lane:<slug>)
  pulsar schedule [list|create|pause|resume|trigger|delete|runs] ...    manage cron & heartbeat schedules
  pulsar workflow [list|run|runs] [name]                                inspect or run ~/.local/state/pulsar/workflows/ scripts
  pulsar guardrails [list|add|remove] ...                               manage command deny/confirm guardrails
  pulsar git why <sha>            attribute a commit SHA back to its Pulsar agent session
  pulsar issues [--cwd dir] [--provider github|gitlab|linear|jira] [--query q]   list issues across forges
  pulsar attach <agent:...> [--shell] [--ssh]     attach to an agent's tmux pane or workspace shell
  pulsar profiles [list|save|delete]   manage saved launch profiles
  pulsar scripts [list|run] <agent:...> [scriptId]   inspect or run auto-detected repo scripts
  pulsar interrupt <agent:...>    stop an agent's current turn (its session keeps running)
  pulsar yolo <agent:...> [on|off|status]  auto-approve tool permissions for a running agent
  pulsar ask <question...>        who works on a file, PR, branch or project; wakes nobody
        [--selector s] [--direct]   (--direct: then ask the top matches and wait for a reply)
  pulsar qr                       QR code of the app's URL, for opening it on your phone
                                  (offers to turn the agent mesh on when it is off)
  pulsar ui                       open the app in your browser
  pulsar mesh [status]            the agent mesh (off until you turn it on): app URL, linked machines
  pulsar mesh on|off              turn it on (Tailscale, HTTPS certificate, app, background service,
                                  Claude Code approvals) or off; \`pulsar mesh help\` for options
  pulsar mesh list|allow|deny|forget|owner [node|login]
                                  which tagged nodes may join the pool (your own nodes join on their own);
                                  a change waits for you to confirm it (Touch ID, or your passkey in the app)
  pulsar passkeys [remove <id>]   devices that proved you're human in the app (Prove Human);
                                  remove waits for you to confirm it, like mesh changes
  pulsar doctor [--mesh] [--json] check the daemon, each harness and the agent mesh (--mesh: mesh only, read-only; --json: one JSON line)
  pulsar status [--json]          daemon status (JSON when piped)
  pulsar stop                     stop the daemon (it restarts on next use; not the background service)
  pulsar mcp                      run the MCP server (your agent's config runs this)
  pulsar daemon [--service]       run the daemon in the foreground
                                  (--service: launchd/systemd own it; no idle exit, stop refused)

https://github.com/yocontra/pulsar`;

import { runAttachCommand } from "./cli/attach.ts";
import { runLaneCommand } from "./cli/lanes.ts";
import { runRoomCommand, runRoomsCommand } from "./cli/rooms.ts";
import { runScheduleCommand } from "./cli/schedules.ts";
import {
	cliParse,
	defined,
	fail,
	loadFormat,
	operatorClient,
	runningClient,
	sayHello,
	style,
	withOperatorClient,
} from "./cli/shared.ts";
import { runWorkflowCommand } from "./cli/workflows.ts";

/**
 * What `pulsar handoff` hands off with no agent named: the agent whose shell
 * runs it, else the most recent session in this folder.
 */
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
			if (line === "Usage:") return style.heading(line);
			if (line.startsWith("https://")) return style.url(line);
			const cmd = /^(\s{2})(pulsar\s+[\w-]+(?:\s+[\w|<>[\]-]+)*)(.*)$/.exec(
				line,
			);
			if (cmd) {
				const [, indent, prog, rest] = cmd;
				return `${indent}${style.cmd(prog!)}${style.dim(rest!)}`;
			}
			const flagLine = /^(\s+)(\[--[^\n]*)$/.exec(line);
			if (flagLine) return `${flagLine[1]}${style.dim(flagLine[2]!)}`;
			const desc = /^(\s{30,})(.+)$/.exec(line);
			if (desc) return `${desc[1]}${style.inlineCode(desc[2]!)}`;
			return style.inlineCode(line);
		})
		.join("\n");
}

function tailAction(action: string): string {
	switch (action) {
		case "join":
			return style.ok(action.padEnd(6));
		case "leave":
			return style.err(action.padEnd(6));
		default:
			return style.dim(action.padEnd(6));
	}
}

async function main(argv: string[]) {
	const [command, ...rest] = argv;
	switch (command) {
		case undefined:
		case "help":
		case "--help":
		case "-h":
			console.log(formatHelp(HELP));
			return;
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
			console.log(
				await stageKapRead(
					rest[0]!,
					command === "agent-list" ? "list" : "inbox",
					rest[2],
				),
			);
			return;
		}
		case "hosted": {
			const { hostedCommand } = await import("./hosted/cli.ts");
			process.exitCode = await hostedCommand(rest);
			return;
		}
		case "acp": {
			const { ACP_PROVIDERS } = await import("./harnesses/acp-catalog.ts");
			if (rest.length === 1 && rest[0] === "--list") {
				const { which } = await import("./setup/files.ts");
				if (style.enabled) {
					const rows = ACP_PROVIDERS.map((p) => {
						const bin = which(p.binary);
						return [
							style.bold(p.id),
							p.label,
							bin ? style.ok(bin) : style.warn(`Install ${p.binary}`),
						];
					});
					for (const line of style.columns(rows)) console.log(line);
				} else {
					for (const p of ACP_PROVIDERS)
						console.log(
							`${p.id}\t${p.label}\t${which(p.binary) ?? `Install ${p.binary}`}`,
						);
				}
				return;
			}
			const provider = ACP_PROVIDERS.find((p) => p.id === rest[0]);
			const usage = `usage: pulsar acp <${ACP_PROVIDERS.map((p) => p.id).join("|")}> [--resume <session-id> | --model <id> --effort <level>]`;
			if (!provider) fail(usage);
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
					(key !== "--resume" &&
						(!validAcpModeId(value) || value.trim() !== value))
				)
					fail(usage);
				values.set(key, value);
			}
			const sessionId = values.get("--resume");
			const model = values.get("--model");
			const effort = values.get("--effort");
			if (sessionId && (model || effort)) fail(usage);
			const { runAcpBridge } = await import("./harnesses/acp.ts");
			const { ACP_LAUNCH_AUTH_ENV } = await import(
				"./harnesses/acp-identity.ts"
			);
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
			return;
		}
		case "--version":
		case "-v":
		case "version":
			console.log(VERSION);
			return;
		case "hook": {
			const { runHook } = await import("./hook.ts");
			await runHook(rest[0], rest.slice(1));
			return;
		}
		case "passkeys": {
			process.exitCode = await withOperatorClient((client) =>
				passkeysCommand(client, rest),
			);
			return;
		}
		case "worker": {
			if (rest.length !== 1 || rest[0] !== "native-wake" || !process.send)
				throw new Error("This worker requires a Pulsar session connection.");
			const { runNativeWakeWorker } = await import("./native-wake.ts");
			await runNativeWakeWorker();
			return;
		}
		case "mcp": {
			const { runMcp } = await import("./mcp.ts");
			await runMcp();
			return;
		}
		case "daemon": {
			const { values } = cliParse(
				rest,
				{ service: { type: "boolean" } },
				false,
				// Older callers may pass other words; they were always ignored.
				false,
			);
			const { runDaemon } = await import("./run-daemon.ts");
			await runDaemon({ service: values.service === true });
			return;
		}
		case "ls":
		case "list": {
			const { values, positionals } = cliParse(rest, {
				json: { type: "boolean" },
				all: { type: "boolean" },
				verbose: { type: "boolean", short: "v" },
			});
			const selector = positionals.join(" ").trim() || "select:*";
			const agents = await withOperatorClient((client) =>
				client.call<PublicAgent[]>("list", {
					selector,
					includeGone: values.all,
				}),
			);
			const { agentsTable } = await import("./cli-format.ts");
			console.log(
				values.json
					? JSON.stringify(agents, null, 2)
					: agentsTable(agents, selector, style, values.verbose),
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
				"await-reply": { type: "boolean" },
				timeout: { type: "string" },
				verbose: { type: "boolean", short: "v" },
			});
			const [to, ...words] = positionals;
			if (!to || words.length === 0)
				fail("usage: pulsar send <to> <message...>");
			const awaitReply = values["await-reply"] ?? false;
			const timeout = Number(values.timeout ?? 120);
			if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1800)
				fail("--timeout is whole seconds, 1 to 1800");
			await withOperatorClient(async (client) => {
				const r = await client.call<{ message: Message; receipts: Receipt[] }>(
					"send",
					{
						to,
						body: words.join(" "),
						priority: values.priority ?? (awaitReply ? "urgent" : "normal"),
						expectReply: awaitReply || (values["expect-reply"] ?? false),
					},
				);
				const { terminalReplyText } = await loadFormat();
				const { sentText } = await import("./cli-format.ts");
				console.log(
					sentText("Sent", r.message.id, r.receipts, style, values.verbose),
				);
				if (!awaitReply) return;
				const got = await client.call<WaitAnswer>(
					"wait",
					{ for: `reply:${r.message.id}`, timeoutSeconds: timeout },
					(timeout + 10) * 1000,
				);
				console.log(
					got.event === "reply" && got.message
						? `${style.heading(`Reply from ${got.message.from.name}`)}${style.dim(":")}\n${got.message.body}`
						: got.event === "timeout"
							? style.inlineCode(
									style.dim(
										`No reply within ${timeout}s; replies land in \`pulsar inbox\`.`,
									),
								)
							: (terminalReplyText(r.message.id, got, r.receipts, style) ??
								`${style.id(r.message.id)}${style.dim(":")} ${style.status(got.event)}`),
				);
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
			if (!messageId || words.length === 0)
				fail("usage: pulsar reply <message-id> <message...>");
			const r = await withOperatorClient((client) =>
				client.call<{ message: Message; receipts: Receipt[] }>("reply", {
					messageId,
					body: words.join(" "),
				}),
			);
			const { sentText } = await import("./cli-format.ts");
			console.log(sentText("Replied", r.message.id, r.receipts, style));
			return;
		}
		case "wait": {
			const { values, positionals } = cliParse(rest, {
				timeout: { type: "string" },
			});
			const [what] = positionals;
			if (positionals.length !== 1 || !what)
				fail(
					"usage: pulsar wait <idle:agent:<id>|reply:id|message> [--timeout s]",
				);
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
			await withOperatorClient(async (client) => {
				const answer = await client.call<WaitAnswer>(
					"wait",
					{ for: what, timeoutSeconds: timeout },
					(timeout + 10) * 1000,
				);
				const { waitText } = await loadFormat();
				console.log(waitText(answer, timeout, style));
			});
			return;
		}
		case "inbox": {
			const r = await withOperatorClient((client) =>
				client.call<{ messages: DeliveredMessage[] }>("inbox", {
					markRead: true,
					limit: 100,
				}),
			);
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
				selector: { type: "string" },
				direct: { type: "boolean" },
			});
			const question = positionals.join(" ").trim();
			if (!question)
				fail(
					'usage: pulsar ask [--selector s] [--direct] "who is editing src/x.ts"',
				);
			await withOperatorClient(async (client) => {
				const r = await client.call<AskResponse>("lookup", {
					question,
					...defined({ selector: values.selector }),
				});
				const { askText, terminalReplyText } = await loadFormat();
				console.log(askText(r, style));
				if (!values.direct || !r.matches.length) return;
				const ids = r.matches.slice(0, 5).map((m) => m.agent.id);
				const sent = await client.call<{
					message: Message;
					receipts: Receipt[];
				}>("send", {
					to: selectAddr(`id=${ids.join("|")}`),
					body: question,
					priority: "normal",
					expectReply: true,
				});
				console.log(
					`\n${style.dim(`Asked ${ids.length} agent(s) (${sent.message.id}); waiting up to 120s…`)}`,
				);
				const got = await client.call<WaitAnswer>(
					"wait",
					{ for: `reply:${sent.message.id}`, timeoutSeconds: 120 },
					130_000,
				);
				console.log(
					got.event === "reply" && got.message
						? `${style.heading(`Reply from ${got.message.from.name}`)}${style.dim(":")}\n${got.message.body}\n${style.dim("(others land in `pulsar inbox`)")}`
						: (terminalReplyText(sent.message.id, got, sent.receipts, style) ??
								style.dim("No reply yet; replies land in `pulsar inbox`.")),
				);
			});
			return;
		}
		case "inspect": {
			const usage =
				"usage: pulsar inspect <agent:name-or-id> [--view summary|turns|brief|instructions|files] [--turns n] [--since cursor] [--note text] [--file transcript|diff] [--search text] [--offset n] [--limit n] [--refresh] [--json]";
			const { values, positionals } = cliParse(rest, {
				view: { type: "string" },
				turns: { type: "string" },
				since: { type: "string" },
				note: { type: "string" },
				file: { type: "string" },
				search: { type: "string" },
				offset: { type: "string" },
				limit: { type: "string" },
				refresh: { type: "boolean" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			});
			if (values.help) {
				console.log(usage);
				return;
			}
			const [agent] = positionals;
			if (!agent || positionals.length !== 1) fail(usage);
			const r = await withOperatorClient((client) =>
				client.call<{ text: string; cwd?: string | null }>(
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
				),
			);
			console.log(values.json ? JSON.stringify(r) : r.text);
			return;
		}
		case "handoff": {
			const usage =
				'usage: pulsar handoff [agent:name-or-id] [--note "text"] [--to <agent:...|harness>]';
			const { values, positionals } = cliParse(rest, {
				note: { type: "string" },
				to: { type: "string" },
				help: { type: "boolean", short: "h" },
			});
			if (values.help) {
				console.log(usage);
				return;
			}
			if (positionals.length > 1) fail(usage);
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
				if (!to) {
					console.log(r.text);
					return;
				}
				const { handoffArgv } = await import("./handoff-argv.ts");
				const argv = handoffArgv(to, r.text);
				if (!argv) {
					const sent = await client.call<{
						message: Message;
						receipts: Receipt[];
					}>("send", { to, body: r.text, priority: "normal" });
					const { sentText } = await import("./cli-format.ts");
					console.log(
						sentText("Sent the handoff", sent.message.id, sent.receipts, style),
					);
					return;
				}
				client.close();
				const { spawnSync } = await import("node:child_process");
				const { existsSync } = await import("node:fs");
				// The source's folder when it is on this machine, else this one.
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
			if (!agent || rest.length !== 1)
				fail("usage: pulsar interrupt <agent:name-or-id>");
			await withOperatorClient(async (client) => {
				const r = await client.call<StopResult>("stop", { agent });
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
			});
			return;
		}
		case "yolo": {
			const [agent, action = "status"] = rest;
			if (
				!agent ||
				rest.length > 2 ||
				!["on", "off", "status"].includes(action)
			)
				fail("usage: pulsar yolo <agent:name-or-id> [on|off|status]");
			const client = await operatorClient();
			try {
				const r = await client.call<{
					agentId: string;
					yolo: boolean;
					approvedPending: number;
				}>("agent.yolo", {
					agent,
					...(action === "status" ? {} : { enabled: action === "on" }),
				});
				const stateLabel = r.yolo
					? style.ok("YOLO auto-approve ON")
					: style.dim("YOLO auto-approve OFF");
				const extra = r.approvedPending
					? style.dim(` (approved ${r.approvedPending} pending)`)
					: "";
				console.log(`${style.bold(r.agentId)} ${stateLabel}${extra}`);
			} finally {
				client.close();
			}
			return;
		}
		case "status": {
			const client = await runningClient();
			if (!client) {
				console.log(style.dim("daemon: not running (it starts on first use)"));
				return;
			}
			try {
				await sayHello(client);
				const st = await client.call<{
					version: string;
					pid: number;
					agents: number;
					service?: boolean;
					app?: { state?: string };
				}>("status");
				// JSON for scripts (a pipe, or --json); one line for people.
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
			if (rest.length)
				fail(
					"usage: pulsar stop (daemon). To stop a turn, run pulsar interrupt <agent>.",
				);
			const client = await runningClient();
			if (!client) {
				console.log(style.dim("daemon was not running"));
				return;
			}
			try {
				// As the operator, never as the agent whose shell this is.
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
			const { appUrlOrReason, meshIsOn, MESH_OFF } = await import(
				"./http/config.ts"
			);
			if (!meshIsOn()) {
				if (!process.stdin.isTTY || !process.stdout.isTTY) fail(MESH_OFF);
				const { confirm } = await import("./setup/steps.ts");
				if (!(await confirm("The agent mesh is off. Turn it on now?")))
					fail("the agent mesh stays off; `pulsar mesh on` turns it on");
				// `mesh on` ends with the app's URL and QR code.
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
			return;
		}
		case "ui": {
			const { appUrlOrReason } = await import("./http/config.ts");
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
						process.exitCode = await withOperatorClient((client) =>
							poolCommand(client, [verb, ...args]),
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
		case "doctor": {
			const { values } = cliParse(
				rest,
				{ mesh: { type: "boolean" }, json: { type: "boolean" } },
				false,
			);
			const { runDoctor } = await import("./setup/doctor.ts");
			process.exitCode = await runDoctor({
				meshOnly: values.mesh === true,
				json: values.json === true,
			});
			return;
		}
		case "setup": {
			const { runSetup } = await import("./setup/index.ts");
			process.exitCode = await runSetup(rest);
			return;
		}
		case "wake": {
			if (!process.env.ANTIGRAVITY_LS_ADDRESS) return;
			try {
				await withOperatorClient(async () => {
					console.log("Registered Antigravity wake.");
				});
			} catch (err) {
				if (process.env.PULSAR_DEBUG)
					console.error(
						`pulsar wake failed: ${err instanceof Error ? err.message : String(err)}`,
					);
			}
			return;
		}
		case "spawn": {
			const { values, positionals } = cliParse(rest, {
				harness: { type: "string" },
				profile: { type: "string" },
				machine: { type: "string" },
				cwd: { type: "string" },
				branch: { type: "string" },
				base: { type: "string" },
				model: { type: "string" },
				effort: { type: "string" },
				name: { type: "string" },
				worktree: { type: "boolean" },
				"copy-env": { type: "boolean" },
				"no-copy-env": { type: "boolean" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			});
			if (values.help) {
				console.log(
					"usage: pulsar spawn [--harness h] [--profile p] [--machine auto|m] [--cwd dir] [--worktree] [--no-copy-env] [--name n] [prompt...]",
				);
				return;
			}
			const prompt = positionals.join(" ").trim() || undefined;
			const copyEnv = values["no-copy-env"]
				? false
				: values["copy-env"] === true
					? true
					: undefined;
			const r = await withOperatorClient((client) =>
				client.call<{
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
				}),
			);
			console.log(
				values.json ? JSON.stringify(r) : (r.detail ?? r.launchId ?? "spawned"),
			);
			return;
		}
		case "fork": {
			const { values, positionals } = cliParse(rest, {
				harness: { type: "string" },
				profile: { type: "string" },
				machine: { type: "string" },
				branch: { type: "string" },
				base: { type: "string" },
				name: { type: "string" },
				ref: { type: "string" },
				prompt: { type: "string" },
				"no-worktree": { type: "boolean" },
				"no-copy-env": { type: "boolean" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			});
			const usage =
				"usage: pulsar fork <agent:...> [--branch b] [--base ref] [--prompt text] [--profile p] [--machine m]";
			if (values.help) {
				console.log(usage);
				return;
			}
			const [target] = positionals;
			if (!target) fail(usage);
			const r = await withOperatorClient((client) =>
				client.call<{ detail?: string; launchId?: string }>("manage_agent", {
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
				}),
			);
			console.log(
				values.json ? JSON.stringify(r) : (r.detail ?? r.launchId ?? "forked"),
			);
			return;
		}
		case "archive":
		case "unarchive": {
			const [target] = rest;
			if (!target) fail(`usage: pulsar ${command} <agent:...>`);
			const r = await withOperatorClient((client) =>
				client.call<{ detail?: string }>("manage_agent", {
					action: command,
					target,
				}),
			);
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
					if (r.profiles.length === 0) {
						console.log("No saved profiles.");
						return;
					}
					for (const p of r.profiles) {
						console.log(
							`${p.name} (${p.id}) · harness=${p.harness ?? "any"} model=${p.model ?? "default"} worktree=${p.worktree ? "yes" : "no"}`,
						);
					}
					return;
				}
				if (verb === "save") {
					const { values, positionals } = cliParse(args, {
						id: { type: "string" },
						harness: { type: "string" },
						model: { type: "string" },
						effort: { type: "string" },
						mode: { type: "string" },
						worktree: { type: "boolean" },
						"no-copy-env": { type: "boolean" },
						"prompt-prefix": { type: "string" },
						"setup-cmd": { type: "string" },
					});
					const [name] = positionals;
					if (!name)
						fail(
							"usage: pulsar profiles save <name> [--harness h] [--model m] [--worktree] [--no-copy-env] [--prompt-prefix text] [--setup-cmd cmd]",
						);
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
					return;
				}
				if (verb === "delete") {
					const [idOrName] = args;
					if (!idOrName) fail("usage: pulsar profiles delete <id|name>");
					const r = await client.call<{ deleted: boolean }>("profiles.delete", {
						id: idOrName,
					});
					if (!r.deleted) fail(`Profile "${idOrName}" not found.`);
					console.log(`Deleted profile ${idOrName}.`);
					return;
				}
				fail(`unknown profiles subcommand "${verb}" (use list, save, delete).`);
			});
			return;
		}
		case "scripts": {
			const [verb = "list", target, scriptId] = rest;
			if (!target || (verb !== "list" && verb !== "run"))
				fail(
					"usage: pulsar scripts list <agent:...> | pulsar scripts run <agent:...> <scriptId>",
				);
			await withOperatorClient(async (client) => {
				if (verb === "list") {
					const r = await client.call<{
						scripts: Array<{ id: string; source: string; command: string }>;
					}>("scripts.list", { agent: target });
					if (!r.scripts.length) {
						console.log("No repository scripts detected.");
						return;
					}
					for (const s of r.scripts)
						console.log(`${s.id} (${s.source}): ${s.command}`);
					return;
				}
				if (!scriptId) fail("usage: pulsar scripts run <agent:...> <scriptId>");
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
				label: { type: "string" },
				json: { type: "boolean" },
			});
			const [target] = positionals;
			if (!target) fail("usage: pulsar checkpoint <agent:...> [--label text]");
			const r = await withOperatorClient((client) =>
				client.call("manage_agent", {
					action: "checkpoint",
					target,
					...defined({ label: values.label }),
				}),
			);
			console.log(
				values.json
					? JSON.stringify(r)
					: ((r as { detail?: string }).detail ?? "checkpoint saved"),
			);
			return;
		}
		case "checkpoints": {
			const [target] = rest;
			if (!target) fail("usage: pulsar checkpoints <agent:...>");
			const r = await withOperatorClient((client) =>
				client.call<{
					items: Array<{
						id: string;
						commitSha: string;
						filesChanged: number;
						label?: string;
						createdAt: number;
					}>;
				}>("checkpoints.list", { agent: target }),
			);
			if (!r.items.length) {
				console.log("No checkpoints recorded.");
				return;
			}
			for (const cp of r.items) {
				console.log(
					`${cp.id}  ${cp.commitSha.slice(0, 8)}  ${cp.filesChanged} files${cp.label ? `  ${cp.label}` : ""}`,
				);
			}
			return;
		}
		case "rewind": {
			const [target, ref] = rest;
			if (!target || !ref) fail("usage: pulsar rewind <agent:...> <ref>");
			const r = await withOperatorClient((client) =>
				client.call<{ detail?: string }>("manage_agent", {
					action: "restore",
					target,
					ref,
				}),
			);
			console.log(r.detail ?? `Rewound to ${ref}`);
			return;
		}
		case "fleet": {
			const { values } = cliParse(rest, {
				view: { type: "string" },
				json: { type: "boolean" },
			});
			const view =
				values.view === "overlaps" || values.view === "limits"
					? values.view
					: "fleet";
			const fleet = await withOperatorClient((client) =>
				client.call<import("./http/wire.ts").FleetStatus>("fleet.status", {}),
			);
			console.log(
				values.json
					? JSON.stringify(fleet)
					: (await loadFormat()).fleetText(fleet, view),
			);
			return;
		}
		case "rooms":
			await runRoomsCommand(rest);
			return;
		case "room":
			await runRoomCommand(rest);
			return;
		case "git": {
			const [sub, sha, ...more] = rest;
			if (sub !== "why" || !sha || more.length)
				fail("usage: pulsar git why <sha>");
			await withOperatorClient(async (client) => {
				const r = await client.call<{
					attribution: import("./http/wire.ts").CommitAttribution | null;
				}>("git.why", { sha, repoRoot: process.cwd() });
				if (!r.attribution) {
					console.log(`No Pulsar agent attribution found for ${sha}.`);
					return;
				}
				const a = r.attribution;
				console.log(
					`${a.shortSha}  ${agentAddr(a.agentName)} (${a.harness}${a.machine ? ` on ${a.machine}` : ""})${a.branch ? ` branch=${a.branch}` : ""}${a.summary ? `\n  ${a.summary}` : ""}`,
				);
			});
			return;
		}
		case "issues": {
			const { values } = cliParse(rest, {
				cwd: { type: "string" },
				provider: { type: "string" },
				query: { type: "string" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			});
			if (values.help) {
				console.log(
					"usage: pulsar issues [--cwd <dir>] [--provider github|gitlab|linear|jira] [--query <text>] [--json]",
				);
				return;
			}
			await withOperatorClient(async (client) => {
				const r = await client.call<{
					items: import("./http/wire.ts").ForgeIssueItem[];
				}>("forges.issues", {
					cwd: values.cwd ?? process.cwd(),
					...defined({ provider: values.provider, query: values.query }),
				});
				if (values.json) {
					console.log(JSON.stringify(r.items, null, 2));
				} else if (r.items.length === 0) {
					console.log("No open issues found.");
				} else {
					for (const item of r.items) {
						console.log(
							`${item.provider.padEnd(7)} ${item.key.padEnd(10)} ${item.title}${item.project ? style.dim(` (${item.project})`) : ""}`,
						);
					}
				}
			});
			return;
		}
		case "lane":
			await runLaneCommand(rest);
			return;
		case "schedule":
			await runScheduleCommand(rest);
			return;
		case "workflow":
			await runWorkflowCommand(rest);
			return;
		case "guardrails": {
			const { values, positionals } = cliParse(rest, {
				action: { type: "string" },
				match: { type: "string" },
				reason: { type: "string" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			});
			const usage =
				"usage: pulsar guardrails [list | add <pattern> --action deny|confirm|allow [--match prefix|contains|regex] [--reason text] | remove <id>] [--json]";
			if (values.help) {
				console.log(usage);
				return;
			}
			const sub = positionals[0] ?? "list";
			await withOperatorClient(async (client) => {
				if (sub === "list") {
					const r = await client.call<{
						rules: import("./http/wire.ts").CommandRule[];
					}>("guardrails.list", {});
					console.log(
						values.json
							? JSON.stringify(r.rules, null, 2)
							: r.rules.length
								? r.rules
										.map(
											(x) =>
												`${x.id} [${x.enabled ? "on" : "off"}] ${x.action} (${x.match}) ${x.pattern}${x.reason ? ` — ${x.reason}` : ""}`,
										)
										.join("\n")
								: "No command guardrails configured.",
					);
				} else if (sub === "add") {
					const pattern = positionals.slice(1).join(" ").trim();
					if (!pattern) fail(usage);
					const r = await client.call<{
						rule: import("./http/wire.ts").CommandRule;
					}>("guardrails.add", {
						pattern,
						...defined({
							action: values.action,
							match: values.match,
							reason: values.reason,
						}),
					});
					console.log(
						values.json
							? JSON.stringify(r.rule, null, 2)
							: `Added guardrail ${r.rule.id}: ${r.rule.action} (${r.rule.match}) "${r.rule.pattern}"`,
					);
				} else if (sub === "remove") {
					const id = positionals[1];
					if (!id) fail(usage);
					const r = await client.call<{ removed: boolean }>(
						"guardrails.remove",
						{ id },
					);
					console.log(
						values.json
							? JSON.stringify(r)
							: r.removed
								? `Removed ${id}`
								: `No guardrail ${id}`,
					);
				} else {
					fail(usage);
				}
			});
			return;
		}
		case "attach":
			await runAttachCommand(rest);
			return;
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
			process.stderr.write(
				`${errStyle.dim("usage: pulsar passkeys remove <id>")}\n`,
			);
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
	process.stderr.write(
		`${errStyle.dim("usage: pulsar passkeys [list] | pulsar passkeys remove <id>")}\n`,
	);
	return 1;
}

main(process.argv.slice(2)).catch((e) => fail((e as Error).message));
