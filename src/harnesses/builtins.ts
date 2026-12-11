/**
 * Native slash commands for the composer. Managed ACP sessions use the catalog
 * supplied by the provider. Native fallbacks cover the public terminal commands
 * for the recorded version. Runtime flags, plugins and skills can add commands.
 *
 * `dialog`: opens a terminal picker/dialog; offered only with `args`.
 */

export interface BuiltinCommand {
	name: string;
	description: string;
	args?: string;
	dialog?: boolean;
	terminalOnly?: boolean;
}

export interface BuiltinList {
	version: string;
	commands: BuiltinCommand[];
}

function list(version: string, table: string): BuiltinList {
	return {
		version,
		commands: table
			.trim()
			.split("\n")
			.map((row) => {
				const [name = "", description = "", args, flag] = row.split("|");
				return {
					name,
					description,
					...(args ? { args } : {}),
					...(flag === "d"
						? { dialog: true }
						: flag === "t"
							? { terminalOnly: true }
							: {}),
				};
			}),
	};
}

const CLAUDE = list(
	"2.1.332",
	`
add-dir|Add a working directory|<path>
advisor|Let Claude consult a stronger model at key moments
artifacts|Browse your published and shared artifacts||d
autocompact|Set how full the context gets before auto-summarizing|<percent>|d
background|Send this session to the background and free the terminal
batch|Plan a large change; background agents each open a PR|<task>
branch|Create a branch of the current conversation at this point
btw|Ask a side question without interrupting Claude|<question>
cd|Move this session to a new working directory|<path>
clear|Start a new session with empty context; the old one stays in /resume
code-review|Review the current diff or a PR for bugs|[level] [target]
color|Set the prompt bar color for this session|<color>|d
compact|Free up context by summarizing the conversation so far|[instructions]
config|Open settings||d
context|Show what fills the context
copy|Copy the last response to clipboard
debug|Turn on debug logging and investigate problems
diff|Toggle the diff panel showing uncommitted changes
doctor|Health-check your setup and fix issues
effort|Set the model's effort level|<level>|d
exit|Exit the CLI
export|Export this session to a file or clipboard|[file]|d
fast|Toggle fast mode
feedback|Send feedback or report a bug||d
fewer-permission-prompts|Pre-approve safe read-only commands based on your usage
focus|Toggle focus view: just your prompt, summary, and response
fork|Copy this conversation into a new background session and keep working here
goal|Set a goal Claude checks before stopping|<goal>
help|Show help and available commands||d
hooks|View hook configurations for tool events||d
ide|Manage IDE integrations and show status||d
init|Initialize a new CLAUDE.md file with codebase documentation
insights|Generate a report analyzing your Claude Code sessions
keybindings|Open your keyboard shortcuts file
loop|Repeat a prompt or command on an interval|[interval] <prompt>
mcp|Manage MCP servers||d
memory|Edit CLAUDE.md files and memory settings||d
model|Switch model|<model>|d
output-style|List output styles or switch to one|<style>|d
permissions|Manage allow and deny tool permission rules||d
plan|Turn on plan mode or view the plan|[description]
plugin|Manage Claude Code plugins||d
recap|Generate a one-line session recap now
release-notes|View release notes||d
reload-plugins|Activate pending plugin changes in the current session
reload-skills|Pick up skills added or changed on disk during this session
rename|Rename the current conversation|<name>
restart|Restart Claude Code and keep this session
resume|Resume a previous session|<session>|d
rewind|Restore earlier code, conversation, or both||d
schedule|Create and manage routines: cloud agents on a schedule|<request>
security-review|Complete a security review of the pending changes on the current branch
simplify|Clean up the changed code without changing behavior
skills|List available skills||d
status|Show version, account, model, MCP servers, and setup warnings||d
subtask|Send a subagent off with your full context|<task>
tasks|View and manage this session's background work||d
theme|Change the theme||d
ultrareview|Start a cloud agent that finds and verifies bugs in your branch
usage|Show session cost, plan usage, and activity stats||d
workflows|Browse running and completed workflows||d
auto-mode-setup|Teach auto mode about your environment
bug|Report a bug or share your session||d
claude-api|Build or debug an app that uses the Claude API
dataviz|Get chart and dashboard design guidance
deep-research|Research a question and verify sources|<question>
list-agents|List subagents, teammates and other Claude sessions
login|Switch Anthropic accounts||d
logout|Sign out of your Anthropic account||t
mobile|Show the mobile app download code||d
plugin-authoring|Write a Claude Code modification
powerup|Learn Claude Code features in short lessons
radio|Listen to Claude FM||t
run|Launch the current project
run-skill-generator|Create a skill for running the current project
sandbox|Configure sandbox settings||d
scroll-speed|Adjust mouse wheel scroll speed||d
statusline|Set up the status line
stickers|Check Claude Code sticker availability
team-onboarding|Create a Claude Code guide for teammates
terminal-setup|Set up Shift+Enter for newlines||t
tui|Select the terminal renderer|<classic|fullscreen>|d
update-config|Change hooks, permissions or environment settings
verify|Try a change and report whether it works
workflow-authoring|Load the reference for writing workflow scripts
`,
);

const CODEX = list(
	"0.172.0",
	`
model|Choose a model and reasoning effort|[model]|d
permissions|Choose what Codex is allowed to do||d
skills|Use skills to improve how Codex performs specific tasks||d
review|Review my current changes and find issues
rename|Rename the current thread|<name>
new|Start a new chat during a conversation
resume|Resume a saved chat||d
fork|Fork the current chat
init|Create an AGENTS.md file with instructions for Codex
compact|Summarize conversation to prevent hitting the context limit
recap|Summarize the current conversation now
plan|Switch to Plan mode
goal|Set or view the goal for a long-running task|[goal]
side|Start a side conversation|<question>
copy|Copy the last response
export|Export the conversation as markdown
diff|Show git diff (including untracked files)
mention|Mention a file|<path>
status|Show current session configuration and token usage
cd|Change the current working directory|<path>
pwd|Show the current working directory
usage|View account usage
mcp|List MCP tools
apps|Manage apps||d
plugins|Browse plugins||d
hooks|View and manage lifecycle hooks||d
memories|Configure memory use and generation||d
ps|List background terminals
stop|Stop all background terminals
clear|Clear the terminal and start a new chat
feedback|Send logs to maintainers||d
logout|Log out of Codex
exit|Exit Codex
presets|Manage saved prompts and commands||d
ide|Manage context from the connected IDE|[setting]|d
keymap|Configure terminal keybindings|[shortcut]|d
vim|Toggle Vim editing for the prompt
experimental|Choose experimental features||d
approve|Review a request to retry a denied action||d
import|Import Claude Code setup, project settings or chats||d
archive|Archive the current session
delete|Delete the current session permanently||d
config|Open Codex settings||d
agents|Open the agent command center||d
subagents|Switch between the current thread\u2019s subagents||d
raw|Toggle copy-friendly terminal scrollback|[on|off]
tui|Select the terminal interface for the next launch||d
daemon|Manage the local background service||d
rc|Configure remote control|[on|off]|d
warnings|Inspect retained warnings and diagnostic details
title|Choose the fields in the terminal title|[items]|d
statusline|Choose the fields in the status line|[items]|d
theme|Choose a syntax highlighting theme||d
pets|Choose or hide the terminal pet|[name]|d
`,
);

const OPENCODE = list(
	"2.2.5",
	`
agents|Switch agent||d
btw|Ask a side question|<question>
cd|Change the working directory|<path>
clear|Clear the screen
compact|Summarize the session
copy|Copy the last response
diff|Show the changes in this session
editor|Open the prompt in your editor||d
exit|Exit OpenCode
export|Export the session
fork|Fork the session
help|Show help||d
mcps|Show MCP servers||d
models|Switch model||d
new|Start a new session
redo|Redo the last undone message
rename|Rename the session|<name>
sessions|Switch session||d
skills|Browse skills||d
status|Show status||d
themes|Switch theme||d
undo|Undo the last message
usage|Show usage
`,
);

const PI = list(
	"1.5.0",
	`
model|Switch model|<model>|d
thinking|Set the thinking level|<level>|d
new|Start a new session
resume|Resume a session||d
name|Name the session|<name>
fork|Fork the session||d
compact|Summarize the session|[instructions]
copy|Copy the last response
export|Export the session|[file]
reload|Reload extensions, prompts and skills
session|Show session info
hotkeys|Show keyboard shortcuts||d
settings|Open settings||d
quit|Quit pi
`,
);

const OMP = list(
	"19.1.1",
	`
plan|Enter plan mode|[prompt]
vibe|Toggle vibe mode
goal|Set, pause, resume or drop a goal|<set|pause|resume|drop>
loop|Run a prompt in a loop|<prompt>
model|Open the model picker||d
effort|Set the effort level|<level>|d
fast|Toggle fast mode
new|Start a new session
compact|Summarize the session|[instructions]
resume|Resume a session||d
handoff|Hand the work off to a new session|[note]
btw|Ask a side question|<question>
retry|Retry the last turn
commit|Commit the current changes
todo|Show the todo list
skills|Search, install or update registry skills|<search|install|installed|update>
mcp|Manage MCP servers||d
session|Show session info
exit|Exit omp
security|Manage OMP security scans|<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>
settings|Open OMP settings||d
setup|Configure model providers||d
plan-review|Review the latest plan||d
guided-goal|Define a goal through an interview|[rough objective]
queue|Queue a message for after this turn|<message>
switch|Select the model for this session|[model]
slow|Configure slow mode|[on|off|status]
skillful|Toggle installed skills in the system prompt|[on|off|status]
extended-context|Toggle extended context windows|[on|off|status]
computer|Configure native computer use|[on|off|status]
ratchet|Evaluate and improve a model workflow|[flow and goal]
prewalk|Configure a one-time model handoff|[into] | restart [from] [into] | off
modelpreset|Manage saved model and effort presets|[save|switch|delete|list] [name]
advisor|Manage the second model that reviews turns|[on|off|status|dump [raw]|configure]
export|Export the session as HTML|[--themes] [path]
trace|Open the session trace in the stats dashboard
dump|Copy the transcript and export request details|[all|anon]
share|Create an encrypted link to this session
collab|Share a live session through a relay|[start|view|list|stop|status] [relayUrl]
join|Join a shared session|<link>
leave|Leave the shared session
browser|Choose a visible or headless browser|[headless|visible]
copy|Copy selected conversation text or code||d
open|Open a conversation link in the browser
jobs|Show background job status|[full|kill <id>|kill all]
usage|Show provider usage and limits|[show|reset [provider/credential-id|provider/active]]
stats|Open the local statistics dashboard|[--port <port>] [--host <host>]
changelog|Show release notes|[full|last [N]]
hotkeys|Show keyboard shortcuts||d
tools|List tools available to the agent
context|Inspect the current context||d
extensions|Open extension controls||d
agents|Configure agents and their models||d
git|Open the Git diff and staging interface|[revision]|d
local|Open a session file in the editor|[name]|d
hub|Inspect running and finished subagents||d
branch|Return to an earlier message and keep the old branch||d
fork|Fork this session
tree|Switch between session branches||d
login|Sign in to a provider|[provider|redirect URL]|d
logout|Sign out of a provider|[provider]|d
ssh|Manage SSH hosts|<subcommand>
fresh|Reset the provider stream and keep the transcript
clear|Clear the current conversation context
delete|Delete this session and open a new one
shake|Remove large tool results from context|[elide|images|thinking]
pin|Pin a session in the resume list|[session id]
unpin|Remove a session pin|[session id]
tan|Start a background agent on a related task|<work>
omfg|Create a rule to prevent a recurring problem|<complaint>
cleanse|Check and repair project diagnostics|[request] [--all]
debug|Open the debugging tools||d
memory|Inspect and maintain memory|<subcommand>
rename|Rename the current session|[title]
move|Move this session to a directory|[<path>]
wt|Move the session and its changes to a new worktree|[<branch>]
add-dir|Add a directory to this workspace|<path>
remove-dir|Remove a directory from this workspace|<path>
dirs|List workspace directories
restart|Restart and resume the current session
marketplace|Manage plugin sources and installations|<subcommand>
plugins|Manage installed plugins|[list|enable|disable]
reload-plugins|Reload plugin commands, hooks and tools
force|Select a tool for the next turn|<tool-name> [prompt]
live|Start real-time voice mode
record|Start or stop recording this terminal session
pause|Pause the session and its subagents
forget-approvals|Clear remembered file and folder permissions
`,
);

// Only the read-only lookups below have an equivalent outside the native terminal.
const ANTIGRAVITY = list(
	"1.5.25",
	`
help|List commands or look up one command|[command]
skills|List installed skills matching a name|[name]
changelog|Read the latest installed release notes
usage|Show quota usage
add-dir|Add a workspace folder|<path>|t
agents|Browse agents||t
artifact|Review artifacts||t
boost|Start a deep reasoning task|<task>|t
browser|Start a browser task|<task>|t
btw|Ask a side question|<query>|t
clear|Start a fresh conversation||t
codesearch|Search the workspace|<query>|t
compact|Compact the current conversation|[message]|t
config|Edit settings||t
context|Inspect context use||t
copy|Copy a response|[n|btw]|t
credits|Check credits||t
diff|Review changes||t
effort|Set reasoning effort|[level]|t
exit|Close the terminal session||t
feedback|Send feedback||t
fork|Fork the current conversation||t
goal|Set a goal|<objective>|t
grill-me|Clarify requirements|[task]|t
hooks|Browse hooks||t
keybindings|Edit keyboard shortcuts||t
learn|Propose a rule or skill|[instruction]|t
logout|Sign out of Antigravity||t
mcp|Manage MCP servers||t
model|Select a model|[model] [prompt]|t
open|Open a file in the editor|<path>|t
permissions|Review permissions||t
plan|Start planning|[task]|t
plugin|Manage plugins||t
record|Dictate a prompt with voice input||t
rename|Rename this conversation|<name>|t
remote-control|Configure remote control|[on|off]|t
resume|Select a conversation||t
rewind|Rewind the conversation||t
schedule|Schedule a task|<when> <task>|t
statusline|Configure the status bar||t
swarm|Run a swarm of named workers|<task>|t
tasks|Inspect background tasks||t
teamwork|Start a team task|<task>|t
theme|Choose a color scheme|[scheme]|t
title|Configure the window title|[on|off]|t
voice|Configure voice input|[live|dictate]|t
`,
);

const BUILTINS: Record<string, BuiltinList> = {
	antigravity: ANTIGRAVITY,
	claude: CLAUDE,
	codex: CODEX,
	opencode: OPENCODE,
	pi: PI,
	omp: OMP,
};

/** Dotted numeric versions, compared part by part (`2.1.330` < `2.1.331`); null when either is unreadable. */
export function compareVersions(a: string, b: string): number | null {
	const parse = (v: string) => {
		const m = /(\d+(?:\.\d+)*)/.exec(v);
		return m ? m[1]!.split(".").map(Number) : null;
	};
	const x = parse(a);
	const y = parse(b);
	if (!x || !y) return null;
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d) return Math.sign(d);
	}
	return 0;
}

export interface Builtins {
	commands: BuiltinCommand[];
	listVersion: string;
	stale: boolean;
}

/** The built-in commands for a harness; null for a harness with no list. */
export function builtinsFor(
	harness: string,
	installed: string | null,
): Builtins | null {
	const list = BUILTINS[harness];
	if (!list) return null;
	const cmp = installed ? compareVersions(installed, list.version) : null;
	return {
		commands: list.commands,
		listVersion: list.version,
		stale: cmp !== null && cmp > 0,
	};
}
