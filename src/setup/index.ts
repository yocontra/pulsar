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
import {
	binDir,
	onPath,
	pathAdvice,
	shimIsCurrent,
	shimPath,
	writeShim,
} from "./shim.ts";
import { loadState, type SetupState, saveState, stateFile } from "./state.ts";
import {
	confirm,
	runSetupStep,
	SETUP_STEPS,
	type StepStatus,
	stepContext,
	stepStatus,
} from "./steps.ts";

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

/** Counts per client, for the "already up to date" line: "claude 9, antigravity 7". */
function countByClient(clients: string[]): string {
	const counts = new Map<string, number>();
	for (const c of clients) counts.set(c, (counts.get(c) ?? 0) + 1);
	return [...counts].map(([c, n]) => (n > 1 ? `${c} ${n}` : c)).join(", ");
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
\`pulsar\` command on your PATH. Shows the plan and asks before changing
anything; files are backed up first. At the end it asks whether to turn on
the agent mesh (\`pulsar mesh on\`: remote control from your phone, agents on
your other machines); the answer defaults to no.

  -y, --yes             apply without asking (the mesh stays as it is, unless --mesh)
  --client <name>       only these clients (repeat, or comma-separated);
                        \`--client none\` configures no agents (only the \`pulsar\` command)
  --all-detected        every client found (the default)
  --dry-run             show the plan, change nothing
  --no-mcp              skip MCP server entries
  --skills-dir <path>   install the skill into one shared folder
  --no-approvals        don't relay Claude Code permission prompts to the app
                        (removes the hook if an earlier run added it)
  --mesh                turn the agent mesh on without asking; takes the
                        \`pulsar mesh on\` options: --cert, --key, --ca, --rp-id, --prove
  --uninstall           undo everything setup did
  -h, --help            this help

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
	// `--no-approvals` also takes back the hook an earlier setup added.
	const { approvalHookUndo, installedApprovalHook, removeApprovalHook } =
		await import("../harnesses/claude.ts");
	const dropHook = Boolean(values["no-approvals"]) && !!installedApprovalHook();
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
	const upToDate = [
		...(buildCurrent ? ["build"] : []),
		...actions.filter((a) => !pending.includes(a)).map((a) => a.client),
		...steps.filter((s) => statuses.get(s.id) === "current").map((s) => s.id),
	];
	const nothingToDo =
		existing && buildCurrent && pending.length === 0 && !dropHook;
	// Set up earlier but out of date: repaired without asking.
	const repairs = steps.filter((s) => statuses.get(s.id) === "stale").length;
	const askMesh = !existing && !meshWasOn && !meshPlanned && !values.yes;

	const upgrade =
		previous && previous.version !== VERSION
			? ` (${previous.version} → ${VERSION})`
			: "";
	console.log(
		`${s.brand("Pulsar")} ${VERSION} setup${s.dim(
			existing ? `: checking the existing install${upgrade}` : ": new install",
		)}\n`,
	);
	console.log(
		`${s.bold("Agents found:")} ${detected.map((c) => c.label).join(", ") || "none"}`,
	);
	console.log(
		selected.length
			? `${s.bold("Configuring:")}  ${selected.map((c) => c.label).join(", ")}\n`
			: `${s.bold("Configuring:")}  no agents (only the \`pulsar\` command${wanted ? "" : `; supported: ${CLIENTS.map((c) => c.label).join(", ")}`})\n`,
	);
	// Why an action is listed on an existing install.
	const why = (a: Action) =>
		!existing
			? ""
			: !a.check
				? " (refresh)"
				: recorded.has(JSON.stringify(a.undo))
					? " (out of date)"
					: " (new)";
	const item = (client: string | null, text: string, note = "") =>
		console.log(
			`  ${s.dim("-")} ${client ? `${s.harness(client)} ` : ""}${s.inlineCode(text)}${s.dim(note)}`,
		);
	if (!buildCurrent)
		existing
			? item(
					"pulsar",
					`update the copy in ${tilde(installDir)}`,
					` (agents run it with ${tilde(ctx.node)})`,
				)
			: item(
					null,
					`copy Pulsar to ${tilde(installDir)}`,
					` (agents run it with ${tilde(ctx.node)})`,
				);
	for (const a of pending) item(a.client, a.describe, why(a));
	if (dropHook) item("claude", `remove ${describeUndo(approvalHookUndo())}`);
	for (const step of steps) {
		const status = statuses.get(step.id);
		if (status === "stale")
			item(step.id, step.describe, " (out of date: updates it)");
		else if (status === null) item(step.id, step.describe, " (asks first)");
	}
	if (meshPlanned)
		item(
			"mesh",
			"turn on the agent mesh: Tailscale, HTTPS certificate, app, background service (`pulsar mesh on`)",
		);
	else if (askMesh) item("mesh", "ask whether to turn on the agent mesh");
	if (existing && upToDate.length)
		console.log(
			`  ${s.sym.ok} ${s.dim(`already up to date: ${upToDate.length} item(s) (${countByClient(upToDate)})`)}`,
		);
	if (nothingToDo)
		console.log(
			repairs
				? `\n${s.ok("Nothing to approve:")} only the out-of-date item(s) above are repaired.`
				: `\n${s.ok("Nothing to change: this install is up to date.")}`,
		);
	else
		console.log(
			s.dim(
				"\nFiles are backed up as <file>.bak-pulsar-<time> before any change. Undo with `pulsar setup --uninstall`.",
			),
		);

	if (values["dry-run"]) {
		console.log("\n--dry-run: nothing changed.");
		return 0;
	}
	if (!values.yes && !nothingToDo) {
		if (!process.stdin.isTTY) {
			console.log("\nRun again with --yes to apply (no terminal to ask in).");
			return 1;
		}
		if (!(await confirm("\nApply these changes?"))) return 1;
	}

	let buildChanged = false;
	if (!buildCurrent) {
		if (!source) packageRoot();
		buildChanged = (await installBuild(source!, installRoot(), VERSION))
			.changed;
	}
	const state: SetupState = { version: VERSION, installDir, undo: [] };
	let failures = 0;
	for (const a of actions) {
		try {
			// Checked again: the build may have changed since the plan.
			if (isCurrent(a)) {
				state.undo.push({ client: a.client, undo: a.undo });
				continue;
			}
			a.apply();
			state.undo.push({ client: a.client, undo: a.undo });
			console.log(`  ${s.sym.ok} ${s.harness(a.client)} ${a.describe}`);
		} catch (e) {
			failures++;
			console.log(
				`  ${s.sym.err} ${s.harness(a.client)} ${a.describe}: ${s.err((e as Error).message.split("\n")[0] ?? "")}`,
			);
		}
	}
	if (dropHook) {
		try {
			removeApprovalHook();
			console.log(
				`  ${s.sym.ok} ${s.harness("claude")} removed ${describeUndo(approvalHookUndo())}`,
			);
		} catch (e) {
			failures++;
			console.log(
				`  ${s.sym.err} ${s.harness("claude")} remove: ${s.err((e as Error).message)}`,
			);
		}
	}
	// Keep undo entries from earlier runs for clients not touched this time.
	const removed = new Set(dropHook ? [JSON.stringify(approvalHookUndo())] : []);
	for (const old of previous?.undo ?? []) {
		if (
			!removed.has(JSON.stringify(old)) &&
			!state.undo.some((u) => JSON.stringify(u) === JSON.stringify(old))
		)
			state.undo.push(old);
	}
	saveState(state);

	const outro: Array<() => Promise<void> | void> = [];
	const stepCtx = stepContext(
		!!values.yes,
		(fn) => outro.push(fn),
		(client, undo) => {
			if (
				!state.undo.some((u) => JSON.stringify(u.undo) === JSON.stringify(undo))
			)
				state.undo.push({ client, undo });
		},
		{ node: ctx.node, cli: ctx.cli },
	);
	for (const step of steps) {
		console.log("");
		// Answered on an earlier run (installed): keep or repair it, never ask again.
		if (!(await runSetupStep(step, stepCtx, statuses.get(step.id)))) failures++;
	}
	// Steps may have recorded undo entries.
	saveState(state);

	console.log(
		failures
			? `\n${s.warn(`Done with ${failures} problem(s).`)} Restart your agents to load Pulsar.`
			: nothingToDo && !repairs
				? `\n${s.ok("Done.")} Everything was already up to date.`
				: `\n${s.ok("Done.")} Restart your agents to load Pulsar.`,
	);
	if (!onPath(binDir()))
		console.log(
			`\n${tilde(binDir())} is not on your PATH, so \`pulsar\` won't run yet: ${pathAdvice()}`,
		);
	console.log(
		s.inlineCode(
			'Then try: `pulsar ls` here, or ask any agent to "list agents with pulsar".\n',
		),
	);
	await restartOutdatedDaemon(buildChanged);
	const { runDoctor } = await import("./doctor.ts");
	await runDoctor({ quiet: true });
	if (meshWasOn && !meshPlanned) {
		const { offerProveHuman } = await import("./prove.ts");
		await offerProveHuman({ yes: Boolean(values.yes), prove: false });
	}
	for (const fn of outro) await fn();
	if (meshWasOn && !meshPlanned) return failures ? 1 : 0;

	// The mesh, last: it ends with the app's QR code. Off unless asked for.
	const { MESH_OFF_HINT, meshOn } = await import("./mesh-cli.ts");
	// An existing install already answered: it only gets the hint.
	const wantMesh =
		meshPlanned ||
		(askMesh &&
			process.stdin.isTTY &&
			(await confirm(
				"\nTurn on the agent mesh? It lets you control your agents from your phone and links agents on your other machines (Tailscale).",
				false,
			)));
	if (!wantMesh) {
		console.log(`\n${s.inlineCode(MESH_OFF_HINT)}`);
		return failures ? 1 : 0;
	}
	console.log("");
	const mesh = await meshOn({
		...meshOpts,
		// The approvals hook only when this run configures Claude Code.
		claude: selected.some((c) => c.id === "claude"),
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
