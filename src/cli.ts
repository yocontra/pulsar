#!/usr/bin/env node
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { agentAddr, parseWaitTarget, selectAddr } from "./address.ts";
import type { DaemonClient } from "./client.ts";
import type { WaitAnswer } from "./format.ts";
import type { AskResponse, StopResult } from "./http/wire.ts";
import { neutralizeHumanTag } from "./human-tag.ts";
import { INSPECT_FILES_TIMEOUT_MS } from "./inspect-views.ts";
import { errStyle, style } from "./style.ts";
import type {
	DeliveredMessage,
	Message,
	PublicAgent,
	Receipt,
} from "./types.ts";
import { MAX_BLOCK_SECONDS, PROTOCOL_VERSION } from "./types.ts";
import { shQuote } from "./util.ts";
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

// Loaded on use: `pulsar hook` runs on every permission prompt and must start fast.
const loadClient = async () => (await import("./client.ts")).DaemonClient;
const loadFormat = () => import("./format.ts");

async function operatorClient(autoStart = true) {
	const client = new (await loadClient())();
	await client.connect(autoStart);
	await sayHello(client);
	return client;
}

/** Run from a terminal, this is the operator. Run from an agent's shell, it is that agent. */
async function sayHello(client: DaemonClient) {
	const { detectRegistration } = await import("./identity.ts");
	const registration = await detectRegistration("cli");
	await client.call("hello", {
		protocol: PROTOCOL_VERSION,
		version: VERSION,
		registration,
	});
	if (registration.meta?.acp !== "1") {
		const { identFor } = await import("./harnesses/ident.ts");
		await identFor(registration.harness)
			?.onSessionReady?.(registration)
			.catch(() => {});
	}
}

/** Connects to a running daemon without starting one; null when none is running. */
async function runningClient(): Promise<DaemonClient | null> {
	const client = new (await loadClient())();
	try {
		await client.connect(false);
	} catch {
		return null;
	}
	return client;
}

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

function fail(message: string): never {
	process.stderr.write(`${errStyle.err("pulsar:")} ${message}\n`);
	process.exit(1);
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
			const { passkeysCommand } = await import("./passkeys-cli.ts");
			const client = await operatorClient();
			try {
				process.exitCode = await passkeysCommand(client, rest);
			} finally {
				client.close();
			}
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
			const { values } = parseArgs({
				args: rest,
				options: { service: { type: "boolean" } },
				// Older callers may pass other words; they were always ignored.
				strict: false,
			});
			const { runDaemon } = await import("./run-daemon.ts");
			await runDaemon({ service: values.service === true });
			return;
		}
		case "ls":
		case "list": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					json: { type: "boolean" },
					all: { type: "boolean" },
					verbose: { type: "boolean", short: "v" },
				},
				allowPositionals: true,
			});
			const selector = positionals.join(" ").trim() || "select:*";
			const client = await operatorClient();
			const agents = await client.call<PublicAgent[]>("list", {
				selector,
				includeGone: values.all,
			});
			const { agentsTable } = await import("./cli-format.ts");
			console.log(
				values.json
					? JSON.stringify(agents, null, 2)
					: agentsTable(agents, selector, style, values.verbose),
			);
			client.close();
			return;
		}
		case "send": {
			if (rest[0] === "--actor-ticket") {
				const [ticket, ...args] = rest.slice(1);
				const { values, positionals } = parseArgs({
					args,
					options: SEND_FLAGS,
					allowPositionals: true,
				});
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
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					...SEND_FLAGS,
					"await-reply": { type: "boolean" },
					timeout: { type: "string" },
					verbose: { type: "boolean", short: "v" },
				},
				allowPositionals: true,
			});
			const [to, ...words] = positionals;
			if (!to || words.length === 0)
				fail("usage: pulsar send <to> <message...>");
			const awaitReply = values["await-reply"] ?? false;
			const timeout = Number(values.timeout ?? 120);
			if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1800)
				fail("--timeout is whole seconds, 1 to 1800");
			const client = await operatorClient();
			try {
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
			} finally {
				client.close();
			}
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
			const client = await operatorClient();
			const r = await client.call<{ message: Message; receipts: Receipt[] }>(
				"reply",
				{
					messageId,
					body: words.join(" "),
				},
			);
			const { sentText } = await import("./cli-format.ts");
			console.log(sentText("Replied", r.message.id, r.receipts, style));
			client.close();
			return;
		}
		case "wait": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: { timeout: { type: "string" } },
				allowPositionals: true,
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
			const client = await operatorClient();
			try {
				const answer = await client.call<WaitAnswer>(
					"wait",
					{ for: what, timeoutSeconds: timeout },
					(timeout + 10) * 1000,
				);
				const { waitText } = await loadFormat();
				console.log(waitText(answer, timeout, style));
			} finally {
				client.close();
			}
			return;
		}
		case "inbox": {
			const client = await operatorClient();
			const r = await client.call<{ messages: DeliveredMessage[] }>("inbox", {
				markRead: true,
				limit: 100,
			});
			const { formatMessage } = await loadFormat();
			console.log(
				r.messages.length
					? r.messages.map((m) => formatMessage(m, style)).join("\n")
					: style.dim("No unread messages."),
			);
			client.close();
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
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					selector: { type: "string" },
					direct: { type: "boolean" },
				},
				allowPositionals: true,
			});
			const question = positionals.join(" ").trim();
			if (!question)
				fail(
					'usage: pulsar ask [--selector s] [--direct] "who is editing src/x.ts"',
				);
			const client = await operatorClient();
			try {
				const r = await client.call<AskResponse>("lookup", {
					question,
					...(values.selector ? { selector: values.selector } : {}),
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
			} finally {
				client.close();
			}
			return;
		}
		case "inspect": {
			const usage =
				"usage: pulsar inspect <agent:name-or-id> [--view summary|turns|brief|instructions|files] [--turns n] [--since cursor] [--note text] [--file transcript|diff] [--search text] [--offset n] [--limit n] [--refresh] [--json]";
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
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
				},
				allowPositionals: true,
			});
			if (values.help) {
				console.log(usage);
				return;
			}
			const [agent] = positionals;
			if (!agent || positionals.length !== 1) fail(usage);
			const client = await operatorClient();
			try {
				const r = await client.call<{ text: string; cwd?: string | null }>(
					"agents.inspect",
					{
						agent,
						cwd: process.cwd(),
						surface: "cli",
						...(values.view ? { view: values.view } : {}),
						...(values.turns ? { turns: Number(values.turns) } : {}),
						...(values.since ? { since: values.since } : {}),
						...(values.note ? { note: values.note } : {}),
						...(values.file ? { file: values.file } : {}),
						...(values.search ? { search: values.search } : {}),
						...(values.offset ? { offset: Number(values.offset) } : {}),
						...(values.limit ? { limit: Number(values.limit) } : {}),
						...(values.refresh ? { refresh: true } : {}),
					},
					values.view === "files" ||
						values.file === "diff" ||
						values.search ||
						values.offset
						? INSPECT_FILES_TIMEOUT_MS
						: undefined,
				);
				console.log(values.json ? JSON.stringify(r) : r.text);
			} finally {
				client.close();
			}
			return;
		}
		case "handoff": {
			const usage =
				'usage: pulsar handoff [agent:name-or-id] [--note "text"] [--to <agent:...|harness>]';
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					note: { type: "string" },
					to: { type: "string" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			if (values.help) {
				console.log(usage);
				return;
			}
			if (positionals.length > 1) fail(usage);
			const client = await operatorClient();
			let source = positionals[0];
			let sourceCwd: string | null = null;
			try {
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
						...(values.note ? { note: values.note } : {}),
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
			} finally {
				client.close();
			}
			return;
		}
		case "interrupt": {
			const [agent] = rest;
			if (!agent || rest.length !== 1)
				fail("usage: pulsar interrupt <agent:name-or-id>");
			const client = await operatorClient();
			try {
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
					const client = await operatorClient();
					try {
						process.exitCode = await poolCommand(client, [verb, ...args]);
					} catch (e) {
						fail((e as Error).message);
					} finally {
						client.close();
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
			const { values } = parseArgs({
				args: rest,
				options: { mesh: { type: "boolean" }, json: { type: "boolean" } },
			});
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
			let client: DaemonClient | undefined;
			try {
				client = await operatorClient();
				console.log("Registered Antigravity wake.");
			} catch (err) {
				if (process.env.PULSAR_DEBUG)
					console.error(
						`pulsar wake failed: ${err instanceof Error ? err.message : String(err)}`,
					);
			} finally {
				client?.close();
			}
			return;
		}
		case "spawn": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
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
				},
				allowPositionals: true,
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
			const client = await operatorClient();
			try {
				const r = await client.call<{
					ok: boolean;
					launchId?: string;
					detail?: string;
				}>("manage_agent", {
					action: "spawn",
					cwd: values.cwd ?? process.cwd(),
					...(values.harness ? { harness: values.harness } : {}),
					...(values.profile ? { profile: values.profile } : {}),
					...(values.machine ? { machine: values.machine } : {}),
					...(values.branch ? { branch: values.branch } : {}),
					...(values.base ? { base: values.base } : {}),
					...(values.model ? { model: values.model } : {}),
					...(values.effort ? { effort: values.effort } : {}),
					...(values.name ? { name: values.name } : {}),
					...(values.worktree ? { worktree: true } : {}),
					...(copyEnv !== undefined ? { copyEnv } : {}),
					...(prompt ? { prompt } : {}),
				});
				console.log(
					values.json
						? JSON.stringify(r)
						: (r.detail ?? r.launchId ?? "spawned"),
				);
			} finally {
				client.close();
			}
			return;
		}
		case "fork": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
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
				},
				allowPositionals: true,
			});
			const usage =
				"usage: pulsar fork <agent:...> [--branch b] [--base ref] [--prompt text] [--profile p] [--machine m]";
			if (values.help) {
				console.log(usage);
				return;
			}
			const [target] = positionals;
			if (!target) fail(usage);
			const client = await operatorClient();
			try {
				const r = await client.call<{ detail?: string; launchId?: string }>(
					"manage_agent",
					{
						action: "fork",
						target,
						worktree: !values["no-worktree"],
						copyEnv: !values["no-copy-env"],
						...(values.harness ? { harness: values.harness } : {}),
						...(values.profile ? { profile: values.profile } : {}),
						...(values.machine ? { machine: values.machine } : {}),
						...(values.branch ? { branch: values.branch } : {}),
						...(values.base ? { base: values.base } : {}),
						...(values.name ? { name: values.name } : {}),
						...(values.ref ? { ref: values.ref } : {}),
						...(values.prompt ? { prompt: values.prompt } : {}),
					},
				);
				console.log(
					values.json
						? JSON.stringify(r)
						: (r.detail ?? r.launchId ?? "forked"),
				);
			} finally {
				client.close();
			}
			return;
		}
		case "archive":
		case "unarchive": {
			const [target] = rest;
			if (!target) fail(`usage: pulsar ${command} <agent:...>`);
			const client = await operatorClient();
			try {
				const r = await client.call<{ detail?: string }>("manage_agent", {
					action: command,
					target,
				});
				console.log(r.detail ?? `${command}d ${target}`);
			} finally {
				client.close();
			}
			return;
		}
		case "profiles": {
			const [verb = "list", ...args] = rest;
			const client = await operatorClient();
			try {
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
					const { values, positionals } = parseArgs({
						args,
						options: {
							id: { type: "string" },
							harness: { type: "string" },
							model: { type: "string" },
							effort: { type: "string" },
							mode: { type: "string" },
							worktree: { type: "boolean" },
							"no-copy-env": { type: "boolean" },
							"prompt-prefix": { type: "string" },
							"setup-cmd": { type: "string" },
						},
						allowPositionals: true,
					});
					const [name] = positionals;
					if (!name)
						fail(
							"usage: pulsar profiles save <name> [--harness h] [--model m] [--worktree] [--no-copy-env] [--prompt-prefix text] [--setup-cmd cmd]",
						);
					const r = await client.call<{
						profile: { id: string; name: string };
					}>("profiles.save", {
						...(values.id ? { id: values.id } : {}),
						name,
						...(values.harness ? { harness: values.harness } : {}),
						...(values.model ? { model: values.model } : {}),
						...(values.effort ? { effort: values.effort } : {}),
						...(values.mode ? { mode: values.mode } : {}),
						worktree: values.worktree === true,
						copyEnv: !values["no-copy-env"],
						...(values["prompt-prefix"]
							? { promptPrefix: values["prompt-prefix"] }
							: {}),
						...(values["setup-cmd"] ? { setupCmd: values["setup-cmd"] } : {}),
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
			} finally {
				client.close();
			}
			return;
		}
		case "scripts": {
			const [verb = "list", target, scriptId] = rest;
			if (!target || (verb !== "list" && verb !== "run"))
				fail(
					"usage: pulsar scripts list <agent:...> | pulsar scripts run <agent:...> <scriptId>",
				);
			const client = await operatorClient();
			try {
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
			} finally {
				client.close();
			}
			return;
		}
		case "checkpoint": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					label: { type: "string" },
					json: { type: "boolean" },
				},
				allowPositionals: true,
			});
			const [target] = positionals;
			if (!target) fail("usage: pulsar checkpoint <agent:...> [--label text]");
			const client = await operatorClient();
			try {
				const r = await client.call("manage_agent", {
					action: "checkpoint",
					target,
					...(values.label ? { label: values.label } : {}),
				});
				console.log(
					values.json
						? JSON.stringify(r)
						: ((r as { detail?: string }).detail ?? "checkpoint saved"),
				);
			} finally {
				client.close();
			}
			return;
		}
		case "checkpoints": {
			const [target] = rest;
			if (!target) fail("usage: pulsar checkpoints <agent:...>");
			const client = await operatorClient();
			try {
				const r = await client.call<{
					items: Array<{
						id: string;
						commitSha: string;
						filesChanged: number;
						label?: string;
						createdAt: number;
					}>;
				}>("checkpoints.list", { agent: target });
				if (!r.items.length) {
					console.log("No checkpoints recorded.");
					return;
				}
				for (const cp of r.items) {
					console.log(
						`${cp.id}  ${cp.commitSha.slice(0, 8)}  ${cp.filesChanged} files${cp.label ? `  ${cp.label}` : ""}`,
					);
				}
			} finally {
				client.close();
			}
			return;
		}
		case "rewind": {
			const [target, ref] = rest;
			if (!target || !ref) fail("usage: pulsar rewind <agent:...> <ref>");
			const client = await operatorClient();
			try {
				const r = await client.call<{ detail?: string }>("manage_agent", {
					action: "restore",
					target,
					ref,
				});
				console.log(r.detail ?? `Rewound to ${ref}`);
			} finally {
				client.close();
			}
			return;
		}
		case "fleet": {
			const { values } = parseArgs({
				args: rest,
				options: {
					view: { type: "string" },
					json: { type: "boolean" },
				},
				allowPositionals: true,
			});
			const view =
				values.view === "overlaps" || values.view === "limits"
					? values.view
					: "fleet";
			const client = await operatorClient();
			try {
				const fleet = await client.call<import("./http/wire.ts").FleetStatus>(
					"fleet.status",
					{},
				);
				if (values.json) {
					console.log(JSON.stringify(fleet));
				} else {
					const fmt = await loadFormat();
					console.log(fmt.fleetText(fleet, view));
				}
			} finally {
				client.close();
			}
			return;
		}
		case "rooms": {
			const { values } = parseArgs({
				args: rest,
				options: {
					all: { type: "boolean" },
					json: { type: "boolean" },
				},
				allowPositionals: true,
			});
			const client = await operatorClient();
			try {
				const r = await client.call<{
					items: import("./http/wire.ts").RoomSummary[];
				}>("rooms.list", { includeArchived: values.all === true });
				if (values.json) {
					console.log(JSON.stringify(r.items, null, 2));
				} else {
					const fmt = await loadFormat();
					console.log(fmt.roomsText(r.items, style));
				}
			} finally {
				client.close();
			}
			return;
		}
		case "room": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					title: { type: "string" },
					goal: { type: "string" },
					kind: { type: "string" },
					members: { type: "string" },
					pin: { type: "boolean" },
					limit: { type: "string" },
					json: { type: "boolean" },
				},
				allowPositionals: true,
			});
			const [rawSlug, ...words] = positionals;
			if (!rawSlug) {
				fail(
					"usage: pulsar room <slug> [message...] [--title ...] [--goal ...] [--kind room|swarm|committee] [--members a,b] [--pin]",
				);
			}
			const slug = rawSlug.startsWith("room:") ? rawSlug.slice(5) : rawSlug;
			const kind =
				values.kind === "swarm" ||
				values.kind === "committee" ||
				values.kind === "room"
					? values.kind
					: undefined;
			const members = values.members
				? values.members
						.split(",")
						.map((m) => m.trim())
						.filter(Boolean)
				: undefined;
			const client = await operatorClient();
			try {
				if (words.length > 0) {
					const res = await client.call<{
						roomMessage: import("./http/wire.ts").RoomMessageInfo;
						receipts: Receipt[];
					}>("rooms.post", {
						slug,
						body: words.join(" "),
						...(values.title !== undefined ? { title: values.title } : {}),
						...(values.goal !== undefined ? { goal: values.goal } : {}),
						...(kind ? { kind } : {}),
						...(members?.length ? { members } : {}),
						...(values.pin ? { pinned: true } : {}),
					});
					if (values.json) {
						console.log(JSON.stringify(res, null, 2));
					} else {
						const fmt = await loadFormat();
						console.log(
							`Posted #${res.roomMessage.seq} (${res.roomMessage.id}) to room:${slug}${
								res.receipts.length
									? `\n${fmt.receiptsText(res.receipts, style)}`
									: ""
							}`,
						);
					}
					return;
				}
				const limitN = values.limit ? Number(values.limit) : undefined;
				const detail = await client.call<import("./http/wire.ts").RoomDetail>(
					"rooms.get",
					{
						slug,
						...(limitN && Number.isFinite(limitN) ? { limit: limitN } : {}),
					},
				);
				if (values.json) {
					console.log(JSON.stringify(detail, null, 2));
				} else {
					const fmt = await loadFormat();
					console.log(
						`${style.bold(`room:${detail.room.slug}`)} · ${detail.room.title} [${detail.room.kind}]${detail.room.goal ? `\nGoal: ${detail.room.goal}` : ""}\nRoster: ${
							detail.room.members
								.map((m) => `${m.memberName} (${m.role})`)
								.join(", ") || "none"
						}\n${
							detail.messages.length
								? detail.messages
										.map(
											(m) =>
												`- #${m.seq} ${style.bold(m.fromName)} ${style.dim(fmt.ago(m.createdAt))}${m.pinned ? " [pinned]" : ""}: ${m.body}`,
										)
										.join("\n")
								: style.dim("No messages yet.")
						}`,
					);
				}
			} finally {
				client.close();
			}
			return;
		}
		case "git": {
			const [sub, sha, ...more] = rest;
			if (sub !== "why" || !sha || more.length)
				fail("usage: pulsar git why <sha>");
			const client = await operatorClient();
			try {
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
			} finally {
				client.close();
			}
			return;
		}
		case "issues": {
			const { values } = parseArgs({
				args: rest,
				options: {
					cwd: { type: "string" },
					provider: { type: "string" },
					query: { type: "string" },
					json: { type: "boolean" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			if (values.help) {
				console.log(
					"usage: pulsar issues [--cwd <dir>] [--provider github|gitlab|linear|jira] [--query <text>] [--json]",
				);
				return;
			}
			const client = await operatorClient();
			try {
				const r = await client.call<{
					items: import("./http/wire.ts").ForgeIssueItem[];
				}>("forges.issues", {
					cwd: values.cwd ?? process.cwd(),
					...(values.provider ? { provider: values.provider } : {}),
					...(values.query ? { query: values.query } : {}),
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
			} finally {
				client.close();
			}
			return;
		}
		case "lane": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					title: { type: "string" },
					goal: { type: "string" },
					room: { type: "string" },
					desc: { type: "string" },
					deps: { type: "string" },
					files: { type: "string" },
					result: { type: "string" },
					error: { type: "string" },
					lease: { type: "string" },
					json: { type: "boolean" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			const sub = positionals[0] ?? "list";
			if (values.help) {
				console.log(
					"usage: pulsar lane list | get <slug> | create <slug> --title <t> [--goal g] [--room r] | add <slug> --title <t> [--deps a,b] [--files x,y] | claim <slug> | done <taskId> [--result r] | fail <taskId> [--error e] | requeue <taskId> | cancel <taskId>",
				);
				return;
			}
			const client = await operatorClient();
			const fmt = await loadFormat();
			try {
				if (sub === "list") {
					const r = await client.call<{
						items: import("./http/wire.ts").LaneSummary[];
					}>("lanes.list", {});
					console.log(
						values.json
							? JSON.stringify(r.items, null, 2)
							: fmt.lanesText(r.items, style),
					);
				} else if (sub === "get") {
					const d = await client.call<import("./http/wire.ts").LaneDetail>(
						"lanes.get",
						{ slug: positionals[1] },
					);
					console.log(
						values.json
							? JSON.stringify(d, null, 2)
							: fmt.laneDetailText(d, style),
					);
				} else if (sub === "create") {
					const d = await client.call<import("./http/wire.ts").LaneDetail>(
						"lanes.create",
						{
							slug: positionals[1],
							title: values.title ?? positionals[1],
							...(values.goal ? { goal: values.goal } : {}),
							...(values.room ? { roomSlug: values.room } : {}),
						},
					);
					console.log(
						values.json
							? JSON.stringify(d, null, 2)
							: fmt.laneDetailText(d, style),
					);
				} else if (sub === "add") {
					const d = await client.call<import("./http/wire.ts").LaneDetail>(
						"lanes.add_tasks",
						{
							slug: positionals[1],
							tasks: [
								{
									title: values.title ?? positionals.slice(2).join(" "),
									...(values.desc ? { description: values.desc } : {}),
									...(values.deps
										? { deps: values.deps.split(",").filter(Boolean) }
										: {}),
									...(values.files
										? { files: values.files.split(",").filter(Boolean) }
										: {}),
								},
							],
						},
					);
					console.log(
						values.json
							? JSON.stringify(d, null, 2)
							: fmt.laneDetailText(d, style),
					);
				} else if (sub === "claim") {
					const r = await client.call<{
						task: import("./http/wire.ts").LaneTaskInfo | null;
					}>("lanes.claim", {
						slug: positionals[1],
						...(values.lease ? { leaseSec: Number(values.lease) } : {}),
					});
					console.log(
						values.json
							? JSON.stringify(r.task, null, 2)
							: r.task
								? `Claimed ${r.task.id}: ${r.task.title}`
								: "No ready task to claim.",
					);
				} else if (sub === "done") {
					const r = await client.call<{
						task: import("./http/wire.ts").LaneTaskInfo;
					}>("lanes.complete", {
						taskId: positionals[1],
						...(values.result ? { result: values.result } : {}),
					});
					console.log(
						values.json
							? JSON.stringify(r.task, null, 2)
							: `Done ${r.task.id}: ${r.task.title}`,
					);
				} else if (sub === "fail") {
					const r = await client.call<{
						task: import("./http/wire.ts").LaneTaskInfo;
					}>("lanes.fail", {
						taskId: positionals[1],
						...(values.error ? { error: values.error } : {}),
					});
					console.log(
						values.json
							? JSON.stringify(r.task, null, 2)
							: `${r.task.id} -> ${r.task.status}`,
					);
				} else if (sub === "requeue" || sub === "cancel") {
					const r = await client.call<{
						task: import("./http/wire.ts").LaneTaskInfo;
					}>(sub === "requeue" ? "lanes.requeue" : "lanes.cancel", {
						taskId: positionals[1],
					});
					console.log(
						values.json
							? JSON.stringify(r.task, null, 2)
							: `${r.task.id} -> ${r.task.status}`,
					);
				} else {
					fail(`unknown lane subcommand "${sub}"`);
				}
			} finally {
				client.close();
			}
			return;
		}
		case "schedule": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					name: { type: "string" },
					kind: { type: "string" },
					expr: { type: "string" },
					interval: { type: "string" },
					target: { type: "string" },
					prompt: { type: "string" },
					json: { type: "boolean" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			const sub = positionals[0] ?? "list";
			if (values.help) {
				console.log(
					"usage: pulsar schedule list | create --name <n> [--kind cron|heartbeat] [--expr '*/5 * * * *'] [--interval 60] --target <addr> --prompt <p> | pause <id> | resume <id> | trigger <id> | delete <id> | runs <id>",
				);
				return;
			}
			const client = await operatorClient();
			const fmt = await loadFormat();
			try {
				if (sub === "list") {
					const r = await client.call<{
						items: import("./http/wire.ts").ScheduleInfo[];
					}>("schedules.list", {});
					console.log(
						values.json
							? JSON.stringify(r.items, null, 2)
							: fmt.schedulesText(r.items, style),
					);
				} else if (sub === "create") {
					const r = await client.call<{
						schedule: import("./http/wire.ts").ScheduleInfo;
					}>("schedules.create", {
						name: values.name ?? positionals[1] ?? "schedule",
						kind: values.kind === "heartbeat" ? "heartbeat" : "cron",
						...(values.expr ? { expr: values.expr } : {}),
						...(values.interval
							? { intervalSec: Number(values.interval) }
							: {}),
						target: values.target ?? "",
						prompt: values.prompt ?? "",
					});
					console.log(
						values.json
							? JSON.stringify(r.schedule, null, 2)
							: fmt.schedulesText([r.schedule], style),
					);
				} else if (sub === "pause" || sub === "resume") {
					const r = await client.call<{
						schedule: import("./http/wire.ts").ScheduleInfo;
					}>(sub === "pause" ? "schedules.pause" : "schedules.resume", {
						id: positionals[1],
					});
					console.log(
						values.json
							? JSON.stringify(r.schedule, null, 2)
							: fmt.schedulesText([r.schedule], style),
					);
				} else if (sub === "trigger") {
					const r = await client.call<{
						run: import("./http/wire.ts").ScheduleRunInfo;
					}>("schedules.trigger", { id: positionals[1] });
					console.log(
						values.json
							? JSON.stringify(r.run, null, 2)
							: fmt.scheduleRunsText(positionals[1] ?? "", [r.run], style),
					);
				} else if (sub === "delete") {
					await client.call("schedules.delete", { id: positionals[1] });
					console.log(`Deleted ${positionals[1]}.`);
				} else if (sub === "runs") {
					const r = await client.call<{
						items: import("./http/wire.ts").ScheduleRunInfo[];
					}>("schedules.runs", { id: positionals[1] });
					console.log(
						values.json
							? JSON.stringify(r.items, null, 2)
							: fmt.scheduleRunsText(positionals[1] ?? "", r.items, style),
					);
				} else {
					fail(`unknown schedule subcommand "${sub}"`);
				}
			} finally {
				client.close();
			}
			return;
		}
		case "workflow": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					args: { type: "string" },
					json: { type: "boolean" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			const sub = positionals[0] ?? "list";
			if (values.help) {
				console.log(
					'usage: pulsar workflow list | run <name> [--args \'{"key":"val"}\'] | runs [name]',
				);
				return;
			}
			const client = await operatorClient();
			const fmt = await loadFormat();
			try {
				if (sub === "list") {
					const [list, runs] = await Promise.all([
						client.call<{ items: import("./http/wire.ts").WorkflowInfo[] }>(
							"workflows.list",
							{},
						),
						client.call<{ items: import("./http/wire.ts").WorkflowRunInfo[] }>(
							"workflows.runs",
							{ limit: 10 },
						),
					]);
					console.log(
						values.json
							? JSON.stringify(
									{ workflows: list.items, runs: runs.items },
									null,
									2,
								)
							: fmt.workflowsText(list.items, runs.items, style),
					);
				} else if (sub === "run") {
					const parsedArgs = values.args
						? (JSON.parse(values.args) as Record<string, unknown>)
						: {};
					const r = await client.call<{
						run: import("./http/wire.ts").WorkflowRunInfo;
					}>("workflows.run", {
						name: positionals[1],
						args: parsedArgs,
					});
					console.log(
						values.json
							? JSON.stringify(r.run, null, 2)
							: `${r.run.name} (${r.run.id}) -> ${r.run.status} (exit ${r.run.exitCode ?? "?"})\n${r.run.stdout}${r.run.stderr}`,
					);
				} else if (sub === "runs") {
					const r = await client.call<{
						items: import("./http/wire.ts").WorkflowRunInfo[];
					}>("workflows.runs", {
						...(positionals[1] ? { name: positionals[1] } : {}),
					});
					console.log(
						values.json
							? JSON.stringify(r.items, null, 2)
							: fmt.workflowsText([], r.items, style),
					);
				} else {
					fail(`unknown workflow subcommand "${sub}"`);
				}
			} finally {
				client.close();
			}
			return;
		}
		case "guardrails": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					action: { type: "string" },
					match: { type: "string" },
					reason: { type: "string" },
					json: { type: "boolean" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			const usage =
				"usage: pulsar guardrails [list | add <pattern> --action deny|confirm|allow [--match prefix|contains|regex] [--reason text] | remove <id>] [--json]";
			if (values.help) {
				console.log(usage);
				return;
			}
			const sub = positionals[0] ?? "list";
			const client = await operatorClient();
			try {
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
						...(values.action ? { action: values.action } : {}),
						...(values.match ? { match: values.match } : {}),
						...(values.reason ? { reason: values.reason } : {}),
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
			} finally {
				client.close();
			}
			return;
		}
		case "attach": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					shell: { type: "boolean" },
					ssh: { type: "boolean" },
					json: { type: "boolean" },
					help: { type: "boolean", short: "h" },
				},
				allowPositionals: true,
			});
			const usage = "usage: pulsar attach <agent:...> [--shell] [--ssh]";
			if (values.help) {
				console.log(usage);
				return;
			}
			const [target] = positionals;
			if (!target) fail(usage);
			const client = await operatorClient();
			let info: import("./http/wire.ts").TerminalAttachInfo;
			try {
				info = await client.call<import("./http/wire.ts").TerminalAttachInfo>(
					"agent.attach_info",
					{ agent: target },
				);
			} finally {
				client.close();
			}
			if (values.json) {
				console.log(JSON.stringify(info));
				return;
			}
			if (!info.local) {
				if (info.machine.startsWith("-"))
					fail(`Invalid machine name "${info.machine}".`);
				const tmuxTarget = info.tmuxSession ?? info.tmuxPane;
				const remoteCmd =
					!values.shell && tmuxTarget
						? info.tmuxSession && info.tmuxPane
							? `tmux attach-session -t ${shQuote(info.tmuxSession)} \\; select-pane -t ${shQuote(info.tmuxPane)}`
							: `tmux attach-session -t ${shQuote(tmuxTarget)}`
						: info.cwd
							? `cd ${shQuote(info.cwd)} && exec \${SHELL:-/bin/sh}`
							: `exec \${SHELL:-/bin/sh}`;
				if (values.ssh) {
					const code = await new Promise<number>((resolve, reject) => {
						const child = spawn("ssh", ["-t", "--", info.machine, remoteCmd], {
							stdio: "inherit",
						});
						child.on("error", reject);
						child.on("close", (c) => resolve(c ?? 0));
					});
					process.exitCode = code;
					return;
				}
				console.log(
					`Agent ${agentAddr(info.agentName)} is on ${info.machine}.\nRun:\n  ssh -t -- ${shQuote(info.machine)} ${shQuote(remoteCmd)}`,
				);
				return;
			}
			const cmd: [string, string[]] | null =
				!values.shell && info.tmuxPane
					? ["tmux", ["attach-session", "-t", info.tmuxPane]]
					: info.cwd
						? [
								process.env.SHELL ||
									(process.platform === "win32" ? "powershell.exe" : "/bin/sh"),
								[],
							]
						: null;
			if (!cmd) {
				fail(
					`Agent ${agentAddr(info.agentName)} has neither a tmux pane nor a working directory.`,
				);
			}
			const [exe, args] = cmd;
			const code = await new Promise<number>((resolve, reject) => {
				const child = spawn(exe, args, {
					...(values.shell || !info.tmuxPane
						? { cwd: info.cwd ?? undefined }
						: {}),
					stdio: "inherit",
				});
				child.on("error", reject);
				child.on("close", (c) => resolve(c ?? 0));
			});
			process.exitCode = code;
			return;
		}
		default:
			fail(`unknown command "${command}". Run pulsar --help.`);
	}
}

main(process.argv.slice(2)).catch((e) => fail((e as Error).message));
