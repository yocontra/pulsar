import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLIENTS } from "../harnesses/index.ts";
import { meshIsOn } from "../http/config.ts";
import { installRoot } from "../paths.ts";
import { style as s } from "../style.ts";
import { VERSION } from "../version.ts";
import {
	type Action,
	isCurrent,
	type SetupContext,
	skillAction,
	skillNames,
	type Undo,
	undoAction,
} from "./actions.ts";
import { buildIsCurrent, installBuild } from "./build.ts";
import { loadJsonc } from "./jsonc.ts";
import { MESH_ON_FLAGS, meshOnOptions } from "./mesh-cli.ts";
import { binDir, shimIsCurrent, shimPath, writeShim } from "./shim.ts";
import { loadState, type SetupState, saveState, stateFile } from "./state.ts";
import {
	confirm,
	runSetupStep,
	SETUP_STEPS,
	type StepStatus,
	stepContext,
	stepStatus,
} from "./steps.ts";
import { byClient, kindSummary, type Row, rows } from "./ui.ts";

const home = homedir();
const tilde = (p: string) => p.replace(home, "~");

/** True when an earlier setup left state or an installed copy (even a broken one). */
export function hasExistingInstall(): boolean {
	if (loadState()) return true;
	try {
		lstatSync(join(installRoot(), "current"));
		return true;
	} catch {
		return false;
	}
}

/** The package root (holds package.json, dist/, skills/), found by walking up. */
function packageRoot(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 5; i++) {
		const pkg = join(dir, "package.json");
		if (
			existsSync(pkg) &&
			(JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name ===
				"pulsar"
		)
			return dir;
		dir = dirname(dir);
	}
	throw new Error("could not find the Pulsar package folder");
}

async function uninstall(yes: boolean, dryRun: boolean): Promise<number> {
	const { readServiceRecord, removeService, serviceEnv } = await import(
		"./service.ts"
	);
	const service = readServiceRecord();
	const state = loadState();
	if (!state && !service) {
		console.log(
			"pulsar setup has not been run on this machine; nothing to undo.",
		);
		return 0;
	}
	console.log("pulsar setup --uninstall will:");
	if (service)
		console.log(
			`  - stop and remove the background service (${tilde(service.file)})`,
		);
	for (const u of [...(state?.undo ?? [])].reverse())
		console.log(`  - [${u.client}] undo ${describeUndo(u.undo)}`);
	console.log(`  - remove ${tilde(installRoot())}`);
	if (dryRun) return 0;
	const run = async () => {
		// Before the install folder goes: the service runs from it.
		if (service) {
			try {
				await removeService(serviceEnv());
			} catch (e) {
				console.log(
					`  ${s.sym.warn} ${s.harness("service")} ${s.warn((e as Error).message)}`,
				);
			}
		}
		for (const u of [...(state?.undo ?? [])].reverse()) {
			try {
				undoAction(u.undo);
			} catch (e) {
				console.log(
					`  ${s.sym.warn} ${s.harness(u.client)} ${s.warn((e as Error).message)}`,
				);
			}
		}
		rmSync(installRoot(), { recursive: true, force: true });
		rmSync(stateFile(), { force: true });
		console.log(
			"Done. Restart your agents. The daemon exits on its own once idle (or run `pulsar stop`).",
		);
		return 0;
	};
	if (yes || !process.stdin.isTTY) return run();
	return (await confirm("Continue?")) ? run() : 1;
}

function describeUndo(u: Undo): string {
	switch (u.type) {
		case "json":
			return `${u.path.join(".")} in ${tilde(u.file)}`;
		case "json-array-items":
			return `remove ${u.items.join(", ")} from ${u.path.join(".")} in ${tilde(u.file)}`;
		case "cli":
			return `\`${u.cmd} ${u.args.join(" ")}\``;
		case "owned-text":
		case "dir":
			return `remove ${tilde(u.path)}`;
		case "hook":
			return `the ${u.event} hook in ${tilde(u.file)}`;
		case "shim":
			return `remove the \`pulsar\` command (${tilde(u.path)})`;
	}
}

const SETUP_HELP = `Usage: pulsar setup [options]

Configures the agents found on this machine to use pulsar and puts the
\`pulsar\` command on your PATH. Shows one line per agent and asks once before
anything new; files are backed up first. On an existing install, repairs of
what an earlier run set up go ahead without asking (without a terminal they
still need --yes). A new install also asks whether to turn on the agent mesh
(\`pulsar mesh on\`: remote control from your phone, agents on your other
machines); the answer defaults to no.

  -y, --yes             apply without asking (the mesh stays as it is, unless --mesh)
  -v, --verbose         list every file and command, not one line per agent
  --client <name>       only these clients (repeat, or comma-separated);
                        \`--client none\` configures no agents (only the \`pulsar\` command)
  --all-detected        every client found (the default)
  --dry-run             show the full plan (every file), change nothing
  --no-mcp              skip MCP server entries
  --skills-dir <path>   install the skill into one shared folder
  --no-approvals        don't relay Claude Code or Antigravity permission prompts
                        (removes the hooks if an earlier run added them)
  --mesh                turn the agent mesh on without asking; takes the
                        \`pulsar mesh on\` options: --cert, --key, --ca, --rp-id, --prove
  --uninstall           undo everything setup did
  -h, --help            this help

PULSAR_NO_ANIMATION=1 turns off the logo animation.

See \`pulsar mesh help\` for the mesh.`;

export async function runSetup(argv: string[]): Promise<number> {
	await loadJsonc();
	const { values } = parseArgs({
		args: argv,
		options: {
			yes: { type: "boolean", short: "y" },
			"all-detected": { type: "boolean" },
			client: { type: "string", multiple: true },
			"dry-run": { type: "boolean" },
			"no-mcp": { type: "boolean" },
			"skills-dir": { type: "string" },
			uninstall: { type: "boolean" },
			help: { type: "boolean", short: "h" },
			mesh: { type: "boolean" },
			verbose: { type: "boolean", short: "v" },
			...MESH_ON_FLAGS,
		},
	});
	if (values.help) {
		console.log(SETUP_HELP);
		return 0;
	}
	if (values.uninstall) return uninstall(!!values.yes, !!values["dry-run"]);
	const meshOpts = meshOnOptions(values, !!values.yes);
	if (typeof meshOpts === "string") {
		console.error(meshOpts);
		return 1;
	}
	const meshFlag = ["cert", "key", "ca", "rp-id", "prove"].find(
		(f) => values[f as keyof typeof values] !== undefined,
	);
	if (meshFlag && !values.mesh) {
		console.error(`--${meshFlag} is a mesh option: add --mesh.`);
		return 1;
	}

	const wanted = values.client
		?.flatMap((c) => c.split(","))
		.map((c) => c.trim().toLowerCase())
		// `--client none`: configure no agents (a server: only the `pulsar` command).
		.filter((c) => c && c !== "none");
	const unknown = wanted?.filter((w) => !CLIENTS.some((c) => c.id === w));
	if (unknown?.length) {
		console.error(
			`Unknown client(s): ${unknown.join(", ")}. Known: ${CLIENTS.map((c) => c.id).join(", ")}`,
		);
		return 1;
	}
	const detected = CLIENTS.filter((c) => c.detect());
	const selected = wanted
		? CLIENTS.filter((c) => wanted.includes(c.id))
		: detected;
	// The mesh is asked about at the end; `--mesh` turns it on (or refreshes it) without asking.
	const meshWasOn = meshIsOn();
	const meshPlanned = !!values.mesh;

	const previous = loadState();
	const existing = hasExistingInstall();
	let source: string | null = null;
	try {
		source = packageRoot();
	} catch {
		// Reported when the build is copied.
	}
	const buildCurrent =
		source !== null && buildIsCurrent(source, installRoot(), VERSION);
	const installDir = join(installRoot(), "current");
	const skillsDir = values["skills-dir"]
		? resolve(values["skills-dir"].replace(/^~/, home))
		: null;
	const ctx: SetupContext = {
		node: process.execPath,
		installDir,
		cli: join(installDir, "dist", "cli.js"),
		skillsRoot: join(installDir, "skills"),
		...(source ? { skillsOrigin: join(source, "skills") } : {}),
		// Read from the build being installed: the stable copy is replaced later.
		skills: skillNames(join(source ?? installDir, "skills")),
		mcp: !values["no-mcp"],
		skillsDir,
	};
	const actions: Action[] = selected.flatMap((c) => c.plan(ctx));
	// The `pulsar` command every hint names, from the stable copy.
	const shim = shimPath();
	actions.push({
		client: "pulsar",
		kind: "command",
		describe: `put the \`pulsar\` command in ${tilde(binDir())}`,
		apply: () => writeShim(ctx.node, ctx.cli),
		undo: { type: "shim", path: shim },
		check: () => shimIsCurrent(ctx.node, ctx.cli),
	});
	// `pulsar mesh on` runs the approvals step itself.
	const steps = (meshPlanned ? [] : SETUP_STEPS).filter(
		(s) =>
			!s.skipped?.(
				values,
				selected.map((c) => c.id),
			),
	);
	// `--no-approvals` also takes back the hooks an earlier setup added.
	const { approvalHookUndo, installedApprovalHook, removeApprovalHook } =
		await import("../harnesses/claude.ts");
	const {
		antigravityApprovalHookUndo,
		installedAntigravityApprovalHook,
		removeAntigravityApprovalHook,
	} = await import("./antigravity.ts");
	const dropClaudeHook =
		Boolean(values["no-approvals"]) && !!installedApprovalHook();
	const dropAgHook =
		Boolean(values["no-approvals"]) && !!installedAntigravityApprovalHook();
	const dropHook = dropClaudeHook || dropAgHook;
	if (skillsDir) {
		// An older `--skills-dir <dir>/pulsar` names the skill's own folder.
		const dir = skillsDir.endsWith("/pulsar") ? dirname(skillsDir) : skillsDir;
		for (const name of ctx.skills)
			actions.push(skillAction("skills", dir, name, ctx));
	}

	// Read-only checks: on an existing install, show only what needs changing.
	const paths = { node: ctx.node, cli: ctx.cli };
	const statuses = new Map<string, StepStatus>();
	for (const step of steps)
		statuses.set(step.id, await stepStatus(step, { paths }));
	const pending = actions.filter((a) => !isCurrent(a));
	const recorded = new Set(
		previous?.undo.map((u) => JSON.stringify(u.undo)) ?? [],
	);
	const upToDate =
		(buildCurrent ? 1 : 0) +
		(actions.length - pending.length) +
		steps.filter((s) => statuses.get(s.id) === "current").length;
	// Repairs: out of date, but set up by an earlier run. Anything else is new.
	const isRepair = (a: Action) =>
		existing && !!a.check && recorded.has(JSON.stringify(a.undo));
	const staleSteps = steps.filter((s) => statuses.get(s.id) === "stale");
	const newSteps = steps.filter((s) => statuses.get(s.id) === null);
	const nothingToDo =
		existing && buildCurrent && pending.length === 0 && !dropHook;
	// Set up earlier but out of date: repaired without asking.
	const repairs = staleSteps.length;
	// Only new things need a yes; repairs of an existing install go ahead on a
	// terminal (without one, an agent ran it: it still needs --yes).
	const needsYes =
		!existing ||
		pending.some((a) => !isRepair(a)) ||
		dropHook ||
		newSteps.length > 0;
	const askMesh = !existing && !meshWasOn && !meshPlanned && !values.yes;
	// Anything to do at all: a step that is new (the approvals hook once the
	// mesh is on) counts too, though no action is pending.
	const quiet = nothingToDo && !repairs && newSteps.length === 0;
	const verbose = !!values["dry-run"] || !!values.verbose;

	// The header: the animated logo on every run in a terminal that can show it.
	const subtitle = `${
		previous && previous.version !== VERSION
			? `${previous.version} → ${VERSION}`
			: VERSION
	} · ${!existing ? "new install" : quiet ? "up to date" : "update"}`;
	const { logoMode, showLogo } = await import("./logo.ts");
	const logo = logoMode();
	if (logo) {
		console.log("");
		await showLogo(subtitle, logo);
		console.log("");
	} else console.log(`${s.brand("Pulsar")} ${s.dim(`setup · ${subtitle}`)}`);

	const agents = selected.length
		? selected.map((c) => c.label).join(", ")
		: `none (only the \`pulsar\` command${wanted ? "" : `; supported: ${CLIENTS.map((c) => c.label).join(", ")}`})`;
	const unselected = detected.filter((c) => !selected.includes(c));
	console.log(
		`${s.bold("Agents")}  ${s.inlineCode(agents)}${
			unselected.length
				? s.dim(`  (also found: ${unselected.map((c) => c.label).join(", ")})`)
				: ""
		}`,
	);

	// The plan: one row per agent.
	const plan: Row[] = [];
	// The build is the `pulsar` row's first item.
	const withBuild = (client: string, text: string) =>
		client === "pulsar" && !buildCurrent
			? text
				? `build · ${text}`
				: "build"
			: text;
	const groups = byClient(pending);
	if (!buildCurrent && !groups.has("pulsar"))
		plan.push({ client: "pulsar", text: "build" });
	for (const [client, list] of groups) {
		const tag = !existing
			? undefined
			: list.every(isRepair)
				? "repair"
				: list.some(isRepair)
					? "new + repair"
					: "new";
		plan.push({
			client,
			text: withBuild(client, kindSummary(list)),
			...(tag ? { note: tag } : {}),
		});
	}
	if (dropClaudeHook)
		plan.push({ client: "claude", text: "remove the approvals hook" });
	if (dropAgHook)
		plan.push({ client: "antigravity", text: "remove the approvals hook" });
	for (const step of [...staleSteps, ...newSteps])
		plan.push({
			client: step.id,
			text: step.summary,
			...(existing
				? { note: statuses.get(step.id) === "stale" ? "repair" : "new" }
				: {}),
		});
	if (meshPlanned)
		plan.push({
			client: "mesh",
			text: "turn on the agent mesh (`pulsar mesh on`)",
		});
	else if (askMesh)
		plan.push({
			client: "mesh",
			text: "ask whether to turn on the agent mesh",
		});
	// One width for the plan and the result rows, so they line up.
	const width = Math.max(
		0,
		...plan.map((r) => r.client.length + 2),
		...actions.map((a) => a.client.length + 2),
	);
	if (plan.length) {
		console.log("");
		for (const line of rows(plan, width)) console.log(line);
	}
	if (verbose && (pending.length || !buildCurrent)) {
		// The audit view: every file and command.
		console.log("");
		if (!buildCurrent)
			console.log(
				s.dim(
					`  - copy Pulsar to ${tilde(installDir)} (run with ${tilde(ctx.node)})`,
				),
			);
		for (const a of pending)
			console.log(
				`  ${s.dim("-")} ${s.harness(a.client)} ${s.inlineCode(a.describe)}${s.dim(
					!existing ? "" : isRepair(a) ? " (out of date)" : " (new)",
				)}`,
			);
		if (dropClaudeHook)
			console.log(
				`  ${s.dim("-")} ${s.harness("claude")} remove ${describeUndo(approvalHookUndo())}`,
			);
		if (dropAgHook)
			console.log(
				`  ${s.dim("-")} ${s.harness("antigravity")} remove ${describeUndo(antigravityApprovalHookUndo())}`,
			);
		for (const step of [...staleSteps, ...newSteps])
			console.log(`  ${s.dim("-")} ${s.harness(step.id)} ${step.describe}`);
	}
	if (quiet)
		console.log(
			`\n${s.sym.ok} ${s.ok("Up to date")} ${s.dim(`· ${upToDate} items`)}`,
		);
	else if (!existing)
		console.log(
			s.dim(
				`\nFiles are backed up first · undo with \`pulsar setup --uninstall\`${verbose ? "" : " · --dry-run lists every file"}`,
			),
		);

	if (values["dry-run"]) {
		console.log(s.dim("\n--dry-run: nothing changed."));
		return 0;
	}
	// The questions, all up front: the rest runs without stopping.
	const tty = !!process.stdin.isTTY;
	let approved = !!values.yes;
	let skipNew = false;
	if (!values.yes) {
		if (!tty) {
			if (!nothingToDo) {
				console.log("\nRun again with --yes to apply (no terminal to ask in).");
				return 1;
			}
		} else if (needsYes) {
			if (await confirm("\nApply?")) approved = true;
			else if (!nothingToDo) return 1;
			else {
				// Only a new step was offered: skip it, keep the rest.
				skipNew = true;
				console.log(
					s.inlineCode(s.dim("Skipped · `--no-approvals` stops the offer")),
				);
			}
		}
	}
	// The mesh, asked now but run last: it ends with the app's QR code.
	const wantMesh =
		meshPlanned ||
		(askMesh &&
			tty &&
			(await confirm(
				`${nothingToDo ? "\n" : ""}Turn on the agent mesh? ${s.dim(
					`(phone remote control${
						selected.some((c) => c.id === "claude" || c.id === "antigravity") &&
						!values["no-approvals"]
							? ", approvals in the app"
							: ""
					}, agents on your other machines)`,
				)}`,
				false,
			)));
	if (plan.length) console.log("");

	let buildChanged = false;
	if (!buildCurrent) {
		if (!source) packageRoot();
		buildChanged = (await installBuild(source!, installRoot(), VERSION))
			.changed;
		if (!groups.has("pulsar"))
			console.log(
				rows([{ client: "pulsar", mark: s.sym.ok, text: "build" }], width)[0],
			);
	}
	const state: SetupState = {
		version: VERSION,
		installDir,
		undo: [],
		...(previous?.declined ? { declined: previous.declined } : {}),
	};
	let failures = 0;
	const live = tty && process.stdout.isTTY;
	for (const [client, list] of byClient(actions)) {
		const todo = list.filter((a) => pending.includes(a));
		if (live && todo.length)
			process.stdout.write(`  ${s.dim("…")} ${s.harness(client)}`);
		const errors: string[] = [];
		for (const a of list) {
			try {
				// Checked again: the build may have changed since the plan.
				if (!isCurrent(a)) a.apply();
				state.undo.push({ client: a.client, undo: a.undo });
			} catch (e) {
				failures++;
				errors.push(
					`${a.describe}: ${(e as Error).message.split("\n")[0] ?? ""}`,
				);
			}
		}
		// A failure is shown even for an action that went stale after the plan.
		if (!todo.length && !errors.length) continue;
		if (live && todo.length) process.stdout.write("\r\x1b[2K");
		console.log(
			rows(
				[
					{
						client,
						mark: errors.length ? s.sym.err : s.sym.ok,
						text: withBuild(client, kindSummary(todo)),
					},
				],
				width,
			)[0],
		);
		for (const err of errors) console.log(`      ${s.err(err)}`);
	}
	for (const item of [
		dropClaudeHook
			? {
					client: "claude",
					remove: removeApprovalHook,
					undo: approvalHookUndo(),
				}
			: null,
		dropAgHook
			? {
					client: "antigravity",
					remove: removeAntigravityApprovalHook,
					undo: antigravityApprovalHookUndo(),
				}
			: null,
	]) {
		if (!item) continue;
		try {
			item.remove();
			console.log(
				rows(
					[
						{
							client: item.client,
							mark: s.sym.ok,
							text: "approvals hook removed",
						},
					],
					width,
				)[0],
			);
		} catch (e) {
			failures++;
			console.log(
				`  ${s.sym.err} ${s.harness(item.client)} remove: ${s.err((e as Error).message)}`,
			);
		}
	}
	// Keep undo entries from earlier runs for clients not touched this time.
	const removed = new Set([
		...(dropClaudeHook ? [JSON.stringify(approvalHookUndo())] : []),
		...(dropAgHook ? [JSON.stringify(antigravityApprovalHookUndo())] : []),
	]);
	for (const old of previous?.undo ?? []) {
		if (
			!removed.has(JSON.stringify(old)) &&
			!state.undo.some((u) => JSON.stringify(u) === JSON.stringify(old))
		)
			state.undo.push(old);
	}
	saveState(state);

	const outro: Array<() => Promise<void> | void> = [];
	// A step not set up yet was in the plan the user said yes to.
	const stepCtx = stepContext(
		approved,
		(fn) => outro.push(fn),
		(client, undo) => {
			if (
				!state.undo.some((u) => JSON.stringify(u.undo) === JSON.stringify(undo))
			)
				state.undo.push({ client, undo });
		},
		{ node: ctx.node, cli: ctx.cli },
	);
	stepCtx.width = width;
	for (const step of steps) {
		if (skipNew && statuses.get(step.id) === null) continue;
		// Answered on an earlier run (installed): keep or repair it, never ask again.
		if (!(await runSetupStep(step, stepCtx, statuses.get(step.id)))) failures++;
	}
	// Steps may have recorded undo entries.
	saveState(state);

	await restartOutdatedDaemon(buildChanged);
	// Only what needs attention: the full list is `pulsar doctor`.
	const { runDoctor } = await import("./doctor.ts");
	await runDoctor({ quiet: true, problemsOnly: true });
	console.log(
		failures
			? `\n${s.warn(`Done with ${failures} problem(s).`)} Restart your agents to load Pulsar.`
			: quiet || skipNew
				? ""
				: `\n${s.sym.ok} ${s.ok("Done")} ${s.dim("· restart your agents to load Pulsar")}`,
	);
	if (meshWasOn && !meshPlanned) {
		const { offerProveHuman } = await import("./prove.ts");
		await offerProveHuman({ yes: Boolean(values.yes), prove: false });
	}
	for (const fn of outro) await fn();
	if (!wantMesh) {
		// A re-run with nothing to change: the summary above says it all.
		if (!quiet && !skipNew) {
			console.log(
				`${s.bold("Next")}  ${s.inlineCode('`pulsar ls`, or ask any agent to "list agents with pulsar"')}`,
			);
			if (!meshWasOn)
				console.log(
					`${s.bold("Mesh")}  ${s.inlineCode("off · `pulsar mesh on` adds phone remote control and your other machines")}`,
				);
		}
		return failures ? 1 : 0;
	}
	console.log("");
	const { meshOn } = await import("./mesh-cli.ts");
	const mesh = await meshOn({
		...meshOpts,
		// The approvals hooks only when this run configures the client.
		claude: selected.some((c) => c.id === "claude"),
		antigravity: selected.some((c) => c.id === "antigravity"),
		confirmed: true,
	});
	return failures || mesh ? 1 : 0;
}

/** Resolves once process `pid` has exited, or after `ms`. */
async function waitForExit(pid: number | undefined, ms: number) {
	if (!pid) return;
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
}

/**
 * Moves the daemon to this build. The service is reinstalled (file rewritten,
 * then restarted) when the build changed or the service is missing, outdated
 * or stopped; a healthy service on an unchanged build is left alone. An
 * on-demand daemon from another version or build is stopped and started
 * again from `current`. Agents reconnect on their own.
 */
async function restartOutdatedDaemon(buildChanged: boolean) {
	const {
		installService,
		serviceEnv,
		serviceInstalled,
		serviceInstalledThisRun,
		serviceNeedsRepair,
	} = await import("./service.ts");
	if (serviceInstalled()) {
		// Already restarted on this version in this process.
		if (serviceInstalledThisRun()) return;
		const env = serviceEnv();
		const repair = await serviceNeedsRepair(env);
		if (!buildChanged && !repair) return;
		try {
			await installService(env);
			console.log(
				repair
					? `Repaired the Pulsar background service (it was ${repair}).`
					: "Restarted the Pulsar background service on the new build.",
			);
		} catch (e) {
			console.error(
				`Could not ${repair ? "repair" : "restart"} the Pulsar background service: ${(e as Error).message}`,
			);
		}
		return;
	}
	const { DaemonClient } = await import("../client.ts");
	const { PROTOCOL_VERSION } = await import("../types.ts");
	const client = new DaemonClient();
	try {
		await client.connect(false);
	} catch {
		// No daemon running: nothing to restart.
		return;
	}
	try {
		await client.call("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration: { role: "cli" },
		});
		const status = await client.call<{ version: string; pid?: number }>(
			"status",
		);
		if (status.version === VERSION && !buildChanged) return;
		await client.call("shutdown");
		client.close();
		// Start the new daemon (from `current`) as soon as the old one is gone:
		// while it still holds its lock, no client starts another.
		await waitForExit(status.pid, 10_000);
		const { SPAWN_GAP_MS } = await import("../client.ts");
		let error: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
			// A daemon started moments ago (by any client) blocks a new start for SPAWN_GAP_MS.
			if (attempt) await new Promise((r) => setTimeout(r, SPAWN_GAP_MS));
			const fresh = new DaemonClient();
			try {
				await fresh.connect(true);
				error = undefined;
				break;
			} catch (e) {
				error = e;
			} finally {
				fresh.close();
			}
		}
		if (error)
			console.error(
				`Stopped the old pulsar daemon (${status.version}) but the new one did not start: ${(error as Error).message}`,
			);
		else
			console.log(
				status.version === VERSION
					? `Restarted the pulsar daemon on the new ${VERSION} build.`
					: `Restarted the pulsar daemon (${status.version} → ${VERSION}).`,
			);
	} catch (e) {
		console.error(
			`Could not check the running pulsar daemon: ${(e as Error).message}`,
		);
	} finally {
		client.close();
	}
}
