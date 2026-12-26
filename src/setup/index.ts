import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLIENTS } from "../harnesses/index.ts";
import { meshIsOn } from "../net/config.ts";
import { installRoot } from "../paths.ts";
import {
	type Action,
	isCurrent,
	type SetupContext,
	skillAction,
	skillNames,
	type Undo,
	undoAction,
} from "../setup-kit/actions.ts";
import {
	binDir,
	shimIsCurrent,
	shimPath,
	writeShim,
} from "../setup-kit/shim.ts";
import {
	loadState,
	type SetupState,
	saveState,
	stateFile,
} from "../setup-kit/state.ts";
import { style as s } from "../style.ts";
import { VERSION } from "../version.ts";
import { buildIsCurrent, installBuild } from "./build.ts";
import { loadJsonc } from "./jsonc.ts";
import { MESH_ON_FLAGS, meshOnOptions } from "./mesh-cli.ts";
import {
	installedApprovalHooks,
	recordUndo,
	tilde,
	withDaemonClient,
} from "./shared.ts";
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

const err = (e: unknown) => (e as Error).message;

function hasExistingInstall() {
	if (loadState()) return true;
	try {
		lstatSync(join(installRoot(), "current"));
		return true;
	} catch {
		return false;
	}
}

function packageRoot() {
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

async function uninstall(yes: boolean, dryRun: boolean) {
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
		try {
			await (await import("../desktop/desktop.ts")).disableDesktop();
		} catch (e) {
			console.log(`  ${s.sym.warn} ${s.harness("desktop")} ${s.warn(err(e))}`);
		}
		try {
			(
				await import("../harnesses/claude-limits-setup.ts")
			).configureClaudeLimits(true, false);
		} catch (e) {
			console.log(`  ${s.sym.warn} ${s.harness("claude")} ${s.warn(err(e))}`);
		}
		if (service) {
			try {
				await removeService(serviceEnv());
			} catch (e) {
				console.log(
					`  ${s.sym.warn} ${s.harness("service")} ${s.warn(err(e))}`,
				);
			}
		}
		for (const u of [...(state?.undo ?? [])].reverse()) {
			try {
				undoAction(u.undo);
			} catch (e) {
				console.log(`  ${s.sym.warn} ${s.harness(u.client)} ${s.warn(err(e))}`);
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

const UNDO_DESC: {
	[K in Undo["type"]]: (u: Extract<Undo, { type: K }>) => string;
} = {
	json: (u) => `${u.path.join(".")} in ${tilde(u.file)}`,
	"json-array-items": (u) =>
		`remove ${u.items.join(", ")} from ${u.path.join(".")} in ${tilde(u.file)}`,
	cli: (u) => `\`${u.cmd} ${u.args.join(" ")}\``,
	"owned-text": (u) => `remove ${tilde(u.path)}`,
	dir: (u) => `remove ${tilde(u.path)}`,
	hook: (u) => `the ${u.event} hook in ${tilde(u.file)}`,
	shim: (u) => `remove the \`pulsar\` command (${tilde(u.path)})`,
	"toml-section": (u) => `remove [${u.section}] from ${tilde(u.file)}`,
};

const describeUndo = (u: Undo) => (UNDO_DESC[u.type] as (u: Undo) => string)(u);

const SETUP_HELP = `Usage: pulsar setup [options]

Configures the agents found on this machine to use pulsar and puts the
\`pulsar\` command on your PATH. Shows one line per agent and asks once before
anything new; files are backed up first. On an existing install, repairs of
what an earlier run set up go ahead without asking (without a terminal they
still need --yes). A new install also asks whether to turn on the agent mesh
(\`pulsar mesh on\`: remote control from your phone, agents on your other
machines); the answer defaults to no.

  -y, --yes             apply without asking (the mesh stays as it is,
                        unless --mesh)
  -v, --verbose         list each file and command, not one line per agent
  --client <name>       only these clients (repeat, or comma-separated);
                        \`--client none\` configures no agents (only the
                        \`pulsar\` command)
  --all-detected        every client found (the default)
  --dry-run             show the plan, one line per agent, and change nothing
                        (add -v to list each file and command)
  --no-mcp              skip MCP server entries
  --skills-dir <path>   install the skill into one shared folder
  --no-approvals        don't relay Claude Code permission prompts
                        (removes the hook if an earlier run added it)
  --claude-limits       show subscription limits in Claude Code and Pulsar
  --desktop             manage private TailRemote access on this Mac
  --mesh                turn the agent mesh on without asking; takes the
                        \`pulsar mesh on\` options: --cert, --key, --ca,
                        --rp-id, --prove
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
			"claude-limits": { type: "boolean" },
			desktop: { type: "boolean" },
			mesh: { type: "boolean" },
			verbose: { type: "boolean", short: "v" },
			...MESH_ON_FLAGS,
		},
	});
	if (values.help) {
		console.log(SETUP_HELP);
		return 0;
	}
	if (values["claude-limits"])
		return (
			await import("../harnesses/claude-limits-setup.ts")
		).configureClaudeLimits(!!values.uninstall, !!values["dry-run"]);
	if (values.desktop)
		return (await import("../desktop/desktop.ts")).setupDesktop(
			true,
			!!values.yes,
			!!values["dry-run"],
		);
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
	const meshWasOn = meshIsOn();
	const meshPlanned = !!values.mesh;

	const previous = loadState();
	const existing = hasExistingInstall();
	let source: string | null = null;
	try {
		source = packageRoot();
	} catch {}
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
		...(source && { skillsOrigin: join(source, "skills") }),
		skills: skillNames(join(source ?? installDir, "skills")),
		mcp: !values["no-mcp"],
		skillsDir,
	};
	const actions: Action[] = selected.flatMap((c) => c.plan(ctx));
	actions.push({
		client: "pulsar",
		kind: "command",
		describe: `put the \`pulsar\` command in ${tilde(binDir())}`,
		apply: () => writeShim(ctx.node, ctx.cli),
		undo: { type: "shim", path: shimPath() },
		check: () => shimIsCurrent(ctx.node, ctx.cli),
	});
	const steps = (meshPlanned ? [] : SETUP_STEPS).filter(
		(s) =>
			!s.skipped?.(
				values,
				selected.map((c) => c.id),
			),
	);
	const dropHooks = values["no-approvals"]
		? (await installedApprovalHooks()).map(({ spec, ops }) => ({
				client: spec.client,
				remove: ops.remove,
				undo: ops.undo(),
			}))
		: [];
	const dropHook = dropHooks.length > 0;
	if (skillsDir) {
		const dir = skillsDir.endsWith("/pulsar") ? dirname(skillsDir) : skillsDir;
		for (const name of ctx.skills)
			actions.push(skillAction("skills", dir, name, ctx));
	}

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
	const isRepair = (a: Action) =>
		existing && !!a.check && recorded.has(JSON.stringify(a.undo));
	const staleSteps = steps.filter((s) => statuses.get(s.id) === "stale");
	const newSteps = steps.filter((s) => statuses.get(s.id) === null);
	const nothingToDo = existing && buildCurrent && !pending.length && !dropHook;
	const needsYes =
		!existing ||
		pending.some((a) => !isRepair(a)) ||
		dropHook ||
		newSteps.length > 0;
	const askMesh = !existing && !meshWasOn && !meshPlanned && !values.yes;
	const quiet = nothingToDo && !staleSteps.length && !newSteps.length;
	const verbose = !!values.verbose;

	const ver =
		previous && previous.version !== VERSION
			? `${previous.version} → ${VERSION}`
			: VERSION;
	const subtitle = `${ver} · ${!existing ? "new install" : quiet ? "up to date" : "update"}`;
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

	const plan: Row[] = [];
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
		const note = !existing
			? undefined
			: list.every(isRepair)
				? "repair"
				: list.some(isRepair)
					? "new + repair"
					: "new";
		plan.push({
			client,
			text: withBuild(client, kindSummary(list)),
			...(note && { note }),
		});
	}
	for (const item of dropHooks)
		plan.push({ client: item.client, text: "remove the approvals hook" });
	for (const step of [...staleSteps, ...newSteps])
		plan.push({
			client: step.id,
			text: step.summary,
			...(existing && {
				note: statuses.get(step.id) === "stale" ? "repair" : "new",
			}),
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
		for (const item of dropHooks)
			console.log(
				`  ${s.dim("-")} ${s.harness(item.client)} remove ${describeUndo(item.undo)}`,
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
				`\nFiles are backed up first · undo with \`pulsar setup --uninstall\`${verbose ? "" : " · -v lists each file"}`,
			),
		);

	if (values["dry-run"]) {
		console.log(
			s.dim(
				`\n--dry-run: nothing changed.${verbose || !(pending.length || !buildCurrent) ? "" : " Add -v to list each file and command."}`,
			),
		);
		return 0;
	}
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
				skipNew = true;
				console.log(
					s.inlineCode(s.dim("Skipped · `--no-approvals` stops the offer")),
				);
			}
		}
	}
	const hasHookAgent = selected.some((c) => c.id === "claude");
	const wantMesh =
		meshPlanned ||
		(askMesh &&
			tty &&
			(await confirm(
				`${nothingToDo ? "\n" : ""}Turn on the agent mesh? ${s.dim(
					`(phone remote control${hasHookAgent && !values["no-approvals"] ? ", approvals in the app" : ""}, agents on your other machines)`,
				)}`,
				false,
			)));
	if (plan.length) console.log("");

	const printRow = (client: string, mark: string, text: string) =>
		console.log(rows([{ client, mark, text }], width)[0]);

	let buildChanged = false;
	if (!buildCurrent) {
		if (!source) packageRoot();
		buildChanged = (await installBuild(source!, installRoot(), VERSION))
			.changed;
		if (!groups.has("pulsar")) printRow("pulsar", s.sym.ok, "build");
	}
	const state: SetupState = {
		version: VERSION,
		installDir,
		undo: [],
		...(previous?.declined && { declined: previous.declined }),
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
				if (!isCurrent(a)) a.apply();
				state.undo.push({ client: a.client, undo: a.undo });
			} catch (e) {
				failures++;
				errors.push(`${a.describe}: ${err(e).split("\n")[0] ?? ""}`);
			}
		}
		if (!todo.length && !errors.length) continue;
		if (live && todo.length) process.stdout.write("\r\x1b[2K");
		printRow(
			client,
			errors.length ? s.sym.err : s.sym.ok,
			withBuild(client, kindSummary(todo)),
		);
		for (const e of errors) console.log(`      ${s.err(e)}`);
	}
	for (const item of dropHooks) {
		try {
			item.remove();
			printRow(item.client, s.sym.ok, "approvals hook removed");
		} catch (e) {
			failures++;
			console.log(
				`  ${s.sym.err} ${s.harness(item.client)} remove: ${s.err(err(e))}`,
			);
		}
	}
	const removed = new Set(dropHooks.map((item) => JSON.stringify(item.undo)));
	for (const old of previous?.undo ?? [])
		if (!removed.has(JSON.stringify(old.undo)))
			recordUndo(state, old.client, old.undo);
	saveState(state);

	const outro: Array<() => Promise<void> | void> = [];
	const stepCtx = stepContext(
		approved,
		(fn) => outro.push(fn),
		(client, undo) => recordUndo(state, client, undo),
		paths,
	);
	stepCtx.width = width;
	for (const step of steps) {
		if (skipNew && statuses.get(step.id) === null) continue;
		if (!(await runSetupStep(step, stepCtx, statuses.get(step.id)))) failures++;
	}
	saveState(state);

	await restartOutdatedDaemon(buildChanged);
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
		await (await import("../desktop/desktop.ts")).setupDesktop(
			false,
			!!values.yes,
			false,
		);
	}
	for (const fn of outro) await fn();
	if (!wantMesh) {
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
		claude: selected.some((c) => c.id === "claude"),
		confirmed: true,
	});
	if (!mesh)
		await (await import("../desktop/desktop.ts")).setupDesktop(
			false,
			!!values.yes,
			false,
		);
	return failures || mesh ? 1 : 0;
}

async function waitForExit(pid: number | undefined, ms: number) {
	if (!pid) return;
	for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
}

async function restartOutdatedDaemon(buildChanged: boolean) {
	const {
		installService,
		serviceEnv,
		serviceInstalled,
		serviceInstalledThisRun,
		serviceNeedsRepair,
	} = await import("./service.ts");
	if (serviceInstalled()) {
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
				`Could not ${repair ? "repair" : "restart"} the Pulsar background service: ${err(e)}`,
			);
		}
		return;
	}
	const { DaemonClient, SPAWN_GAP_MS } = await import("../client.ts");
	try {
		const status = await withDaemonClient(async (client) => {
			const s = await client.call<{ version: string; pid?: number }>("status");
			if (s.version === VERSION && !buildChanged) return null;
			await client.call("shutdown");
			return s;
		});
		if (!status) return;
		await waitForExit(status.pid, 10_000);
		let error: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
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
				`Stopped the old pulsar daemon (${status.version}) but the new one did not start: ${err(error)}`,
			);
		else
			console.log(
				status.version === VERSION
					? `Restarted the pulsar daemon on the new ${VERSION} build.`
					: `Restarted the pulsar daemon (${status.version} → ${VERSION}).`,
			);
	} catch (e) {
		if (err(e))
			console.error(`Could not check the running pulsar daemon: ${err(e)}`);
	}
}
