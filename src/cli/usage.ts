export const GROUPS = [
	"Start",
	"Message",
	"Inspect",
	"Coordinate",
	"Mesh",
	"Plugins",
	"Admin",
] as const;
export type Group = (typeof GROUPS)[number];

export interface CommandHelp {
	name: string;
	group: Group;
	synopsis: string;
	summary: string;
	usage: string;
	alias?: string;
	hidden?: true;
	ownHelp?: true;
}

const AGENT = "<agent> is agent:<name-or-id>; pulsar ls shows the names.";

export const COMMANDS: readonly CommandHelp[] = [
	{
		name: "setup",
		group: "Start",
		synopsis: "setup [options]",
		summary: "configure your agents to use Pulsar",
		ownHelp: true,
		usage: `usage: pulsar setup [options]

Run pulsar setup --help for the options.`,
	},
	{
		name: "ls",
		alias: "list",
		group: "Start",
		synopsis: "ls [selector]",
		summary: "list live agents",
		usage: `usage: pulsar ls [selector] [options]

[selector] is select:*, select:<key>=<value> (for example
select:project=pulsar) or agent:<name>. The default is select:*.

Options:
  -v, --verbose  show ids and tags
  --all          include agents that are gone
  --json         print JSON`,
	},
	{
		name: "spawn",
		group: "Start",
		synopsis: "spawn [prompt...]",
		summary: "start a new agent",
		usage: `usage: pulsar spawn [options] [prompt...]

Options:
  --harness <name>      the harness to start (claude, codex, ...)
  --profile <name>      a saved launch profile (see pulsar profiles)
  --machine auto|<id>   the machine to start it on
  --cwd <dir>           the working directory (default: this directory)
  --worktree            start it in a new git worktree
  --branch <name>       the branch of the worktree
  --base <ref>          the ref that the branch starts from
  --no-copy-env         do not copy env files into the worktree
  --model <id>          the model
  --effort <level>      the reasoning effort
  --name <name>         the agent name
  --json                print JSON`,
	},
	{
		name: "ui",
		group: "Start",
		synopsis: "ui",
		summary: "open the app in your browser",
		usage: "usage: pulsar ui",
	},
	{
		name: "qr",
		group: "Start",
		synopsis: "qr",
		summary: "show a QR code that opens the app on a phone",
		usage: `usage: pulsar qr

Offers to turn the agent mesh on when it is off.`,
	},
	{
		name: "send",
		group: "Message",
		synopsis: "send <to> <text...>",
		summary: "send a message to an agent or a selector",
		usage: `usage: pulsar send <to> <message...> [options]

<to> is agent:<name-or-id>, operator or select:<terms>.

Options:
  -p, --priority <level>  urgent, normal or fyi (default: normal)
  --expect-reply          tell the recipient that you want a reply
  --await-reply           wait for the first reply and print it
  --timeout <seconds>     how long --await-reply waits (default: 120)
  -v, --verbose           show one line for each recipient`,
	},
	{
		name: "reply",
		group: "Message",
		synopsis: "reply <id> <text...>",
		summary: "answer a message in its thread",
		usage: "usage: pulsar reply <message-id> <message...>",
	},
	{
		name: "wait",
		group: "Message",
		synopsis: "wait <event>",
		summary: "wait for a reply, a message or an idle agent",
		usage: `usage: pulsar wait <event> [--timeout <seconds>]

<event> is one of:
  reply:<message-id>  a reply to a message that you sent
  message             the next message sent to you
  idle:agent:<id>     the agent finishes its turn

Options:
  --timeout <seconds>  how long to wait (default: 60)`,
	},
	{
		name: "inbox",
		group: "Message",
		synopsis: "inbox",
		summary: "read messages and replies sent to you",
		usage: `usage: pulsar inbox

Prints the unread messages and marks them as read.`,
	},
	{
		name: "ask",
		group: "Message",
		synopsis: "ask <question...>",
		summary: "find who works on a file, PR or project",
		usage: `usage: pulsar ask [options] <question...>

Example: pulsar ask "who is editing src/x.ts"
The search wakes no agent.

Options:
  --selector <terms>  search these agents only
  --direct            then ask the top matches and wait for a reply`,
	},
	{
		name: "tail",
		group: "Message",
		synopsis: "tail",
		summary: "stream agent and message traffic",
		usage: `usage: pulsar tail

Press Ctrl-C to stop.`,
	},
	{
		name: "inspect",
		group: "Inspect",
		synopsis: "inspect <agent>",
		summary: "show what an agent does or did, on any machine",
		usage: `usage: pulsar inspect <agent> [options]

${AGENT}

Options:
  --view <view>     summary (default), turns, brief, instructions or files
                    (files: the full transcript and the work as git patches,
                    written to files)
  --turns <n>       the number of turns to show
  --since <cursor>  show only what is new after this cursor
  --note <text>     a note to add to the instructions view
  --file <name>     read one file: transcript or diff
  --search <text>   search in the file
  --offset <n>      the first line to read from the file
  --limit <n>       the number of lines to read
  --refresh         read the agent again, not the saved copy
  --json            print JSON`,
	},
	{
		name: "fleet",
		group: "Inspect",
		synopsis: "fleet",
		summary: "show machine load, file overlaps and limits",
		usage: `usage: pulsar fleet [--view fleet|overlaps|limits] [--json]

Options:
  --view <view>  fleet (default: all), overlaps or limits
  --json         print JSON`,
	},
	{
		name: "issues",
		group: "Inspect",
		synopsis: "issues",
		summary: "list open issues across forges",
		usage: `usage: pulsar issues [options]

Options:
  --cwd <dir>        the repository (default: this directory)
  --provider <name>  github, gitlab, linear or jira
  --query <text>     search text
  --json             print JSON`,
	},
	{
		name: "git",
		group: "Inspect",
		synopsis: "git why <sha>",
		summary: "find the agent session behind a commit",
		usage: "usage: pulsar git why <sha>",
	},
	{
		name: "checkpoints",
		group: "Inspect",
		synopsis: "checkpoints <agent>",
		summary: "list an agent's workspace checkpoints",
		usage: `usage: pulsar checkpoints <agent>

${AGENT}`,
	},
	{
		name: "scripts",
		group: "Inspect",
		synopsis: "scripts list|run",
		summary: "show or run the scripts of an agent's repo",
		usage: `usage: pulsar scripts list <agent>
       pulsar scripts run <agent> <script-id>

${AGENT}`,
	},
	{
		name: "hosted",
		group: "Inspect",
		synopsis: "hosted <provider>",
		summary: "read hosted tasks through this machine",
		usage: `usage: pulsar hosted <copilot|codex|cursor|claude-managed> [list]
       pulsar hosted <copilot|codex|cursor|claude-managed> view <id>`,
	},
	{
		name: "remote-mcp",
		group: "Admin",
		synopsis: "remote-mcp [command]",
		summary: "manage the Remote MCP HTTP bridge",
		usage: `usage: pulsar remote-mcp <enable|connect|status|pair|token|disable>

Commands:
  pulsar remote-mcp enable [--port <p>] [--public-url <https://...>]
      [--no-funnel] [--no-restart] [--no-open] [--no-wait] [--json]
  pulsar remote-mcp setup [options]  (alias for enable)
  pulsar remote-mcp connect <target> [--name <n>] [--tag <t>]
      [--webhook-url <url>] [--webhook-secret <s>]
      [--allow-manage] [--allow-inspect-files] [--no-open] [--json]
  pulsar remote-mcp status [--json]
  pulsar remote-mcp disable [--no-restart] [--no-funnel]
  pulsar remote-mcp pair [--name <n>] [--harness <h>] [--tag <t>]
      [--webhook-url <url>] [--webhook-secret <s>]
      [--allow-manage] [--allow-inspect-files] [--json]
  pulsar remote-mcp token list [--json]
  pulsar remote-mcp token create --name <n> [--harness <h>] [--tag <t>]
      [--webhook-url <url>] [--webhook-secret <s>]
      [--allow-manage] [--allow-inspect-files] [--json]
  pulsar remote-mcp token revoke <id-or-name>`,
	},
	{
		name: "attach",
		group: "Inspect",
		synopsis: "attach <agent>",
		summary: "attach to an agent's tmux pane or shell",
		usage: `usage: pulsar attach <agent> [options]

${AGENT}

Options:
  --shell  open a shell in the agent's directory, not its tmux pane
  --ssh    connect with ssh when the agent is on another machine
  --json   print the attach data as JSON`,
	},
	{
		name: "handoff",
		group: "Coordinate",
		synopsis: "handoff [agent]",
		summary: "print or send instructions to take over",
		usage: `usage: pulsar handoff [agent] [options]

Prints instructions that let another agent take over a session.
The default [agent] is the session in this directory.

Options:
  --note <text>  a note to add to the instructions
  --to <target>  send them to agent:<name>, or start a harness with them.
                 claude, codex, pi and omp continue the full conversation
                 when the session is on this machine`,
	},
	{
		name: "fork",
		group: "Coordinate",
		synopsis: "fork <agent>",
		summary: "fork an agent into a new worktree",
		usage: `usage: pulsar fork <agent> [options]

${AGENT}

Options:
  --branch <name>   the branch of the new worktree
  --base <ref>      the ref that the branch starts from
  --ref <ref>       the checkpoint or commit to fork from
  --prompt <text>   the first prompt of the fork
  --harness <name>  the harness to start
  --profile <name>  a saved launch profile
  --machine <id>    the machine to start it on
  --name <name>     the agent name
  --no-worktree     use the same directory
  --no-copy-env     do not copy env files into the worktree
  --json            print JSON`,
	},
	{
		name: "interrupt",
		group: "Coordinate",
		synopsis: "interrupt <agent>",
		summary: "stop an agent's current turn",
		usage: `usage: pulsar interrupt <agent>

The session keeps running.
${AGENT}`,
	},
	{
		name: "yolo",
		group: "Coordinate",
		synopsis: "yolo <agent> [on|off]",
		summary: "auto-approve an agent's tool permissions",
		usage: `usage: pulsar yolo <agent> [on|off|status]

The default is status. ${AGENT}`,
	},
	{
		name: "archive",
		group: "Coordinate",
		synopsis: "archive <agent>",
		summary: "hide an agent from lists (unarchive: restore)",
		usage: `usage: pulsar archive <agent>

Hides an agent from the main lists. The agent keeps running.
pulsar unarchive <agent> restores it.`,
	},
	{
		name: "unarchive",
		group: "Coordinate",
		synopsis: "unarchive <agent>",
		summary: "restore an archived agent to lists",
		hidden: true,
		usage: "usage: pulsar unarchive <agent>",
	},
	{
		name: "checkpoint",
		group: "Coordinate",
		synopsis: "checkpoint <agent>",
		summary: "save a git checkpoint of an agent's workspace",
		usage: `usage: pulsar checkpoint <agent> [--label <text>] [--json]

${AGENT}`,
	},
	{
		name: "rewind",
		group: "Coordinate",
		synopsis: "rewind <agent> <ref>",
		summary: "restore workspace files to a checkpoint",
		usage: `usage: pulsar rewind <agent> <ref>

Saves a backup first. pulsar checkpoints <agent> shows each <ref>.`,
	},
	{
		name: "rooms",
		group: "Coordinate",
		synopsis: "rooms",
		summary: "list group conversations",
		usage: `usage: pulsar rooms [--all] [--json]

Options:
  --all   include archived groups
  --json  print JSON`,
	},
	{
		name: "room",
		group: "Coordinate",
		synopsis: "room <slug> [text...]",
		summary: "read or post to a group conversation",
		usage: `usage: pulsar room <slug> [message...] [options]

With no message, prints the group. A message to a new slug makes the group.

Options:
  --title <text>   the title of a new group
  --goal <text>    the goal of a new group
  --kind <kind>    room, swarm or committee
  --members <a,b>  the agents to add
  --pin            pin the message
  --limit <n>      the number of messages to print
  --json           print JSON`,
	},
	{
		name: "lane",
		group: "Coordinate",
		synopsis: "lane <command>",
		summary: "manage task lists (lane:<slug>)",
		usage: `usage: pulsar lane <command> [--json]

Commands:
  list                       list the task lists (the default)
  get <slug>                 show one task list
  create <slug> --title <t>  make a task list [--goal <g>] [--room <slug>]
  add <slug> --title <t>     add a task [--desc <d>] [--deps a,b] [--files x,y]
  claim <slug>               take the next ready task [--lease <seconds>]
  done <task-id>             complete a task [--result <text>]
  fail <task-id>             fail a task [--error <text>]
  requeue <task-id>          put a task back in the queue
  cancel <task-id>           cancel a task`,
	},
	{
		name: "schedule",
		group: "Coordinate",
		synopsis: "schedule <command>",
		summary: "manage cron and heartbeat schedules",
		usage: `usage: pulsar schedule <command> [--json]

Commands:
  list          list the schedules (the default)
  create        make a schedule (see the options)
  pause <id>    stop the runs of a schedule
  resume <id>   start the runs again
  trigger <id>  run a schedule now
  delete <id>   delete a schedule
  runs <id>     show the runs of a schedule

Options for create:
  --name <name>          the name
  --kind cron|heartbeat  the kind (default: cron)
  --expr '*/5 * * * *'   the cron expression
  --interval <seconds>   the heartbeat interval
  --target <address>     who gets the prompt, for example agent:<name>
  --prompt <text>        the prompt to send`,
	},
	{
		name: "workflow",
		group: "Coordinate",
		synopsis: "workflow <command>",
		summary: "list or run workflow scripts",
		usage: `usage: pulsar workflow <command> [--json]

Workflow scripts are in ~/.local/state/pulsar/workflows/.

Commands:
  list         list the scripts and the last runs (the default)
  run <name>   run a script [--args '{"key":"value"}']
  runs [name]  show the runs`,
	},
	{
		name: "profiles",
		group: "Coordinate",
		synopsis: "profiles <command>",
		summary: "manage saved launch profiles",
		usage: `usage: pulsar profiles <command>

Commands:
  list               list the profiles (the default)
  save <name>        save a profile (see the options)
  delete <id|name>   delete a profile

Options for save:
  --harness <name>        the harness
  --model <id>            the model
  --effort <level>        the reasoning effort
  --mode <mode>           the permission mode
  --worktree              start in a new git worktree
  --no-copy-env           do not copy env files into the worktree
  --prompt-prefix <text>  text to put before each first prompt
  --setup-cmd <command>   a command to run before the agent starts
  --id <id>               replace the profile with this id`,
	},
	{
		name: "guardrails",
		group: "Coordinate",
		synopsis: "guardrails <command>",
		summary: "manage rules that deny or confirm commands",
		usage: `usage: pulsar guardrails <command> [--json]

Commands:
  list           list the rules (the default)
  add <pattern>  add a rule (see the options)
  remove <id>    remove a rule

Options for add:
  --action deny|confirm          what the rule does (default: confirm)
  --match prefix|contains|regex  how the pattern matches
  --reason <text>                why, shown to the agent`,
	},
	{
		name: "mesh",
		group: "Mesh",
		synopsis: "mesh [command]",
		summary: "link your machines and serve the app",
		ownHelp: true,
		usage: `usage: pulsar mesh [status|on|off|list|allow|deny|forget|owner]

Run pulsar mesh help for the options.`,
	},
	{
		name: "passkeys",
		group: "Mesh",
		synopsis: "passkeys",
		summary: "list or remove devices that proved you are human",
		usage: `usage: pulsar passkeys [list]
       pulsar passkeys remove <id>

A remove waits for you to confirm it (Touch ID, or your passkey in the app).`,
	},
	{
		name: "doctor",
		group: "Admin",
		synopsis: "doctor",
		summary: "check the daemon, each harness and the mesh",
		usage: `usage: pulsar doctor [options]

Options:
  --mesh         check only the agent mesh
  -v, --verbose  show the full detail of each note
  --json         print one line of JSON`,
	},
	{
		name: "status",
		group: "Admin",
		synopsis: "status",
		summary: "show the daemon status",
		usage: `usage: pulsar status [--json]

Prints JSON when --json is set or the output is not a terminal.`,
	},
	{
		name: "stop",
		group: "Admin",
		synopsis: "stop",
		summary: "stop the daemon (it starts again on next use)",
		usage: `usage: pulsar stop

Stops the daemon, not the background service.
To stop the turn of an agent, run pulsar interrupt <agent>.`,
	},
	{
		name: "storage",
		group: "Admin",
		synopsis: "storage [clean]",
		summary: "show local disk use or remove old snapshots",
		usage: `usage: pulsar storage [clean [--apply]]

With no argument, prints the local disk use.
clean lists the inspection snapshots older than 7 days; --apply removes them.`,
	},
	{
		name: "acp",
		group: "Admin",
		synopsis: "acp <provider>",
		summary: "start or resume a managed ACP session",
		usage: `usage: pulsar acp --list
       pulsar acp <provider> [--sensitive] [--resume <session-id>]
       pulsar acp <provider> [--model <id>] [--effort <level>]

pulsar acp --list shows each provider.`,
	},
	{
		name: "plugin",
		group: "Plugins",
		synopsis: "plugin [cmd]",
		summary: "manage built-in and third-party plugins",
		usage: `usage: pulsar plugin <command> [args]

Commands:
  list [--json]            list configured plugins and states
  install <pkg-or-path>    install an npm plugin or link a local path
  uninstall <id>           remove an installed third-party plugin
  enable <id>              enable a plugin
  disable <id>             disable a plugin (works for web and mesh)
  ui [id|none]             show or set the plugin mounted at /
  open <id>                open /p/<id>/ in your browser
  config <id> [key [val]]  inspect or update plugin config
  info <id>                show plugin details`,
	},
	{
		name: "mcp",
		group: "Admin",
		synopsis: "mcp",
		summary: "run the MCP server (agent configs run this)",
		usage: "usage: pulsar mcp",
	},
	{
		name: "daemon",
		group: "Admin",
		synopsis: "daemon",
		summary: "run the daemon in the foreground",
		usage: `usage: pulsar daemon [--service]

Options:
  --service  launchd or systemd owns the daemon: no idle exit, and
             pulsar stop is refused`,
	},
	{
		name: "wake",
		group: "Admin",
		synopsis: "wake",
		summary: "register an Antigravity conversation for wake",
		usage: "usage: pulsar wake",
	},
];

const BY_NAME = new Map<string, CommandHelp>();
for (const c of COMMANDS) {
	BY_NAME.set(c.name, c);
	if (c.alias) BY_NAME.set(c.alias, c);
}

export const commandHelp = (name: string) => BY_NAME.get(name);

export function usageText(name: string): string {
	const c = BY_NAME.get(name);
	return c ? c.usage : `Run pulsar --help for the commands.`;
}

const SEQUENCE: readonly (readonly [string, string])[] = [
	["pulsar ls", "find agents"],
	["pulsar inspect agent:<name>", "read what an agent does"],
	['pulsar send agent:<name> "<request>"', "send a request"],
	['pulsar reply <id> "<answer>"', "answer a message"],
	["pulsar wait reply:<id>", "wait for the answer"],
	["pulsar inbox", "read messages that you missed"],
];

const table = (rows: readonly (readonly [string, string])[]) => {
	const width = Math.max(...rows.map(([left]) => left.length)) + 2;
	return rows.map(([left, right]) => `  ${left.padEnd(width)}${right}`);
};

const title = (version: string) =>
	`Pulsar ${version} — find and message agents on this machine or your mesh`;

const sequence = () => ["Default sequence:", ...table(SEQUENCE)];

export const HELP_URL = "https://github.com/yocontra/pulsar";

export function shortHelp(version: string): string {
	return [
		title(version),
		"",
		...sequence(),
		"",
		"Run pulsar --help for all commands.",
	].join("\n");
}

export function topHelp(version: string): string {
	const shown = COMMANDS.filter((c) => !c.hidden);
	const width = Math.max(...shown.map((c) => c.synopsis.length)) + 9;
	const lines = [title(version), "", ...sequence()];
	for (const group of GROUPS) {
		lines.push("", `${group}:`);
		for (const c of shown)
			if (c.group === group)
				lines.push(`  ${`pulsar ${c.synopsis}`.padEnd(width)}${c.summary}`);
	}
	lines.push(
		"",
		"Run pulsar <command> --help for the options of a command.",
		HELP_URL,
	);
	return lines.join("\n");
}

const INTERNAL = new Set([
	"hook",
	"worker",
	"agent-send",
	"agent-list",
	"agent-inbox",
]);
const isHelpFlag = (arg: string | undefined) =>
	arg === "--help" || arg === "-h";

export function helpRequested(command: string, rest: readonly string[]) {
	const c = BY_NAME.get(command);
	if (!c || c.ownHelp || INTERNAL.has(command)) return false;
	if (rest[0] === "--actor-ticket") return false;
	if (command === "reply") return isHelpFlag(rest[0]);
	const end = rest.indexOf("--");
	return (end < 0 ? rest : rest.slice(0, end)).some(isHelpFlag);
}

export function parseErrorText(e: unknown): string | null {
	const err = e as { code?: unknown; message?: unknown };
	if (
		typeof err?.code !== "string" ||
		!err.code.startsWith("ERR_PARSE_ARGS_") ||
		typeof err.message !== "string"
	)
		return null;
	return err.message.split(/\. (?=[A-Z])/)[0]!.replace(/\.$/, "");
}
