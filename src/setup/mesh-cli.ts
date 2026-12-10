import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { DaemonClient } from "../client.ts";
import type { TlsFiles } from "../http/tls.ts";
import { installRoot } from "../paths.ts";
import { style } from "../style.ts";
import { VERSION } from "../version.ts";
import { loadJsonc } from "./jsonc.ts";
import { loadState, type SetupState, saveState } from "./state.ts";
import {
	antigravityApprovalsStep,
	claudeApprovalsStep,
	confirm,
	runSetupStep,
	stepContext,
	stepStatus,
} from "./steps.ts";

const home = homedir();
const tilde = (p: string) => p.replace(home, "~");

/** The line setup, doctor and status print while the mesh is off. */
export const MESH_OFF_HINT =
	"mesh off · `pulsar mesh on` adds phone remote control and your other machines";

export const MESH_HELP = `Usage: pulsar mesh [status|on|off|list|allow|deny|forget|owner]

The agent mesh links this machine to your other machines over Tailscale and
serves the app (remote control from your phone). It is off until you turn it on.

  pulsar mesh [status]          on or off, the app's URL, linked machines (read-only)
  pulsar mesh on [options]      check Tailscale, get this machine's HTTPS certificate,
                                turn the app on, install the background service,
                                relay Claude Code / Antigravity permission prompts;
                                ends with the app's QR code
      -y, --yes                 apply without asking (skips the passkey step)
      --cert <file>             your own certificate for this machine's MagicDNS name
                                (PEM, leaf then intermediates), instead of \`tailscale cert\`;
                                needed with a self-hosted control server (Headscale)
      --key <file>              its private key (with --cert)
      --ca <file>               the root that issued it, when not a public CA
      --rp-id <domain>          the passkey RP id (default: the tailnet's MagicDNS suffix)
      --no-approvals            don't relay Claude Code or Antigravity permission prompts
                                (removes the hooks if an earlier run added them)
      --prove                   end with the passkey step, even with --yes
  pulsar mesh off [--dry-run]   remove the background service and the approvals hooks,
                                turn the app off; agent configs stay
  pulsar mesh list              which tagged nodes may join the pool, the pool owner
  pulsar mesh allow|deny|forget <node>
  pulsar mesh owner <login>     change who may be in the pool; each change waits for you
                                to confirm it (Touch ID, or your passkey in the app)`;

/** `pulsar mesh on`'s flags; `pulsar setup --mesh` takes them too. */
export const MESH_ON_FLAGS = {
	cert: { type: "string" },
	key: { type: "string" },
	ca: { type: "string" },
	"rp-id": { type: "string" },
	"no-approvals": { type: "boolean" },
	prove: { type: "boolean" },
} as const;

export interface MeshOnOptions {
	/** `--yes`: no questions; a fix that needs the operator fails instead of waiting. */
	yes: boolean;
	/** The operator already said yes (in setup, or at `pulsar qr`): don't ask again. */
	confirmed?: boolean;
	tls?: TlsFiles;
	rpId?: string;
	/** Relay permission prompts to the app (when Claude Code or Antigravity is here). */
	approvals: boolean;
	/** Claude Code is configured here (default: detected). */
	claude?: boolean;
	/** Antigravity is configured here (default: detected). */
	antigravity?: boolean;
	prove: boolean;
}

/** Options from parsed `MESH_ON_FLAGS`, or the reason they don't fit together. */
export function meshOnOptions(
	values: {
		cert?: string;
		key?: string;
		ca?: string;
		"rp-id"?: string;
		"no-approvals"?: boolean;
		prove?: boolean;
	},
	yes: boolean,
): MeshOnOptions | string {
	if (!!values.cert !== !!values.key || (values.ca && !values.cert))
		return "--cert and --key go together (and --ca needs them).";
	const abs = (p: string) => resolve(p.replace(/^~(?=\/|$)/, home));
	return {
		yes,
		approvals: !values["no-approvals"],
		prove: !!values.prove,
		...(values.cert && values.key
			? {
					tls: {
						cert: abs(values.cert),
						key: abs(values.key),
						...(values.ca ? { ca: abs(values.ca) } : {}),
					},
				}
			: {}),
		...(values["rp-id"] ? { rpId: values["rp-id"] } : {}),
	};
}

/** Set in tests and sandboxes: `pulsar mesh on` never reaches Tailscale or the service manager. */
function meshBlocked(): boolean {
	return /^(1|true|yes)$/i.test(process.env.PULSAR_NO_MESH ?? "");
}

const wantsHelp = (argv: string[]) =>
	argv.includes("--help") || argv.includes("-h");

export async function meshOnCommand(argv: string[]): Promise<number> {
	if (wantsHelp(argv)) {
		console.log(MESH_HELP);
		return 0;
	}
	const { values } = parseArgs({
		args: argv,
		options: { ...MESH_ON_FLAGS, yes: { type: "boolean", short: "y" } },
	});
	const opts = meshOnOptions(values, !!values.yes);
	if (typeof opts === "string") {
		console.error(opts);
		return 1;
	}
	return meshOn(opts);
}

/**
 * Turns the agent mesh on: Tailscale, the node certificate, the app, the
 * background service (runMeshSetup), then the Claude Code approvals hook and
 * the passkey offer; ends with the app's URL and QR code. Safe to run again.
 */
export async function meshOn(opts: MeshOnOptions): Promise<number> {
	if (meshBlocked()) {
		console.error(
			"The agent mesh can't be turned on here (PULSAR_NO_MESH is set).",
		);
		return 1;
	}
	await loadJsonc();
	const installDir = join(installRoot(), "current");
	const cli = join(installDir, "dist", "cli.js");
	if (!existsSync(cli)) {
		console.error(
			"Run `pulsar setup` first: the background service runs the copy of Pulsar it installs.",
		);
		return 1;
	}
	const { CLIENTS } = await import("../harnesses/index.ts");
	const { installedApprovalHook, removeApprovalHook, approvalHookUndo } =
		await import("../harnesses/claude.ts");
	const {
		antigravityApprovalHookUndo,
		installedAntigravityApprovalHook,
		removeAntigravityApprovalHook,
	} = await import("./antigravity.ts");
	const claude =
		opts.claude ?? CLIENTS.some((c) => c.id === "claude" && c.detect());
	const antigravity =
		opts.antigravity ??
		CLIENTS.some((c) => c.id === "antigravity" && c.detect());
	const claudeApprovals = opts.approvals && claude;
	const agApprovals = opts.approvals && antigravity;
	const dropClaudeHook = !opts.approvals && !!installedApprovalHook();
	const dropAgHook = !opts.approvals && !!installedAntigravityApprovalHook();

	// The plan is shown only when it is asked about (setup asked already).
	const ask = !opts.yes && !opts.confirmed;
	const plan = (line: string) => ask && console.log(line);
	plan(style.bold("Turn on the agent mesh:"));
	plan("  - check Tailscale (installed, running, signed in, MagicDNS on)");
	plan(
		opts.tls
			? `  - check your certificate (${tilde(opts.tls.cert)})`
			: "  - get this machine's HTTPS certificate (`tailscale cert`)",
	);
	plan("  - turn the app on and install the background service");
	const claudeApprovalsStatus = claudeApprovals
		? await stepStatus(claudeApprovalsStep, {
				paths: { node: process.execPath, cli },
			})
		: null;
	if (claudeApprovals && claudeApprovalsStatus !== "current")
		plan(
			`  - [claude] ${
				claudeApprovalsStatus === "stale"
					? "update the approvals hook"
					: claudeApprovalsStep.summary
			}`,
		);
	const agApprovalsStatus = agApprovals
		? await stepStatus(antigravityApprovalsStep, {
				paths: { node: process.execPath, cli },
			})
		: null;
	if (agApprovals && agApprovalsStatus !== "current")
		plan(
			`  - [antigravity] ${
				agApprovalsStatus === "stale"
					? "update the approvals hook"
					: antigravityApprovalsStep.summary
			}`,
		);
	if (dropClaudeHook) plan("  - [claude] remove the approvals hook");
	if (dropAgHook) plan("  - [antigravity] remove the approvals hook");
	if (!opts.yes && !opts.confirmed) {
		if (!process.stdin.isTTY) {
			console.log("\nRun again with --yes to apply (no terminal to ask in).");
			return 1;
		}
		if (!(await confirm("\nTurn on the agent mesh?"))) return 1;
		console.log("");
	}

	const state: SetupState = loadState() ?? {
		version: VERSION,
		installDir,
		undo: [],
	};
	const outro: Array<() => Promise<void> | void> = [];
	const ctx = stepContext(
		opts.yes,
		(fn) => outro.push(fn),
		(client, undo) => {
			if (
				!state.undo.some((u) => JSON.stringify(u.undo) === JSON.stringify(undo))
			)
				state.undo.push({ client, undo });
		},
		{ node: process.execPath, cli },
	);

	const { meshOutro, runMeshSetup } = await import("./mesh.ts");
	const { envPort, readSettings, tlsSetting, writeSettings } = await import(
		"../http/config.ts"
	);
	const { runTailscale } = await import("../http/identity.ts");
	const { runCommand, serviceEnv } = await import("./service.ts");
	const r = await runMeshSetup({
		tailscale: runTailscale,
		run: runCommand,
		fetch,
		service: serviceEnv(),
		port: envPort(),
		log: ctx.log,
		waitEnter: ctx.waitEnter,
		enableRemote: () => writeSettings({ remote: true }),
		tls: opts.tls ?? tlsSetting(readSettings()),
		saveTls: (tls) => writeSettings({ tls }),
		...(opts.rpId ? { rpId: opts.rpId } : {}),
		saveRpId: (rpId) => writeSettings({ rpId }),
	});
	if (!r.ok) {
		console.log(
			"\nThe agent mesh is not on yet. Fix the problem above, then run `pulsar mesh on` again.",
		);
		return 1;
	}

	let failures = 0;
	for (const item of [
		claudeApprovals
			? { step: claudeApprovalsStep, status: claudeApprovalsStatus }
			: null,
		agApprovals
			? { step: antigravityApprovalsStep, status: agApprovalsStatus }
			: null,
	]) {
		if (!item) continue;
		if (item.status !== "current") console.log("");
		// Turning the mesh on was the yes (--yes, setup's question, or the
		// plan above, which lists the hook): the step doesn't ask again.
		if (!(await runSetupStep(item.step, { ...ctx, yes: true }, item.status)))
			failures++;
	}
	for (const drop of [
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
		if (!drop) continue;
		drop.remove();
		const undo = JSON.stringify(drop.undo);
		state.undo = state.undo.filter((u) => JSON.stringify(u.undo) !== undo);
		console.log(
			`  ${style.sym.ok} ${style.harness(drop.client)} removed the approvals hook`,
		);
	}
	saveState(state);

	const { offerProveHuman } = await import("./prove.ts");
	const shownQr = await offerProveHuman({ yes: opts.yes, prove: opts.prove });
	const url = r.url;
	if (url) await meshOutro(url, ctx.log, { qr: !shownQr });
	for (const fn of outro) await fn();
	return failures ? 1 : 0;
}

export async function meshOffCommand(argv: string[]): Promise<number> {
	if (wantsHelp(argv)) {
		console.log(MESH_HELP);
		return 0;
	}
	const { values } = parseArgs({
		args: argv,
		options: { "dry-run": { type: "boolean" } },
	});
	return meshOff(!!values["dry-run"]);
}

/** Removes the background service and the approvals hook and turns the app off; agent configs stay. */
export async function meshOff(dryRun: boolean): Promise<number> {
	const { readServiceRecord, removeService, serviceEnv } = await import(
		"./service.ts"
	);
	const { readSettings, writeSettings } = await import("../http/config.ts");
	const service = readServiceRecord();
	const { approvalHookUndo, installedApprovalHook, removeApprovalHook } =
		await import("../harnesses/claude.ts");
	const {
		antigravityApprovalHookUndo,
		installedAntigravityApprovalHook,
		removeAntigravityApprovalHook,
	} = await import("./antigravity.ts");
	await loadJsonc();
	const claudeHook = Boolean(installedApprovalHook());
	const agHook = Boolean(installedAntigravityApprovalHook());
	const remote = readSettings().remote === true;
	if (!claudeHook && !agHook && !service && !remote) {
		console.log("The agent mesh is already off on this machine.");
		return 0;
	}
	if (dryRun) {
		console.log("pulsar mesh off will:");
		if (claudeHook) console.log("  - remove the Claude Code approvals hook");
		if (agHook) console.log("  - remove the Antigravity approvals hook");
		if (service)
			console.log(
				`  - stop and remove the background service (${tilde(service.file)})`,
			);
		console.log("  - turn the app off");
		return 0;
	}
	try {
		await removeService(serviceEnv());
	} catch (e) {
		console.log(
			`  ${style.sym.warn} ${style.harness("service")} ${style.warn((e as Error).message)}`,
		);
		return 1;
	}
	writeSettings({ remote: false });
	const removedUndos = new Set<string>();
	if (claudeHook) {
		removeApprovalHook();
		removedUndos.add(JSON.stringify(approvalHookUndo()));
	}
	if (agHook) {
		removeAntigravityApprovalHook();
		removedUndos.add(JSON.stringify(antigravityApprovalHookUndo()));
	}
	if (removedUndos.size) {
		const state = loadState();
		if (state) {
			state.undo = state.undo.filter(
				(u) => !removedUndos.has(JSON.stringify(u.undo)),
			);
			saveState(state);
		}
	}
	const gone = [
		claudeHook || agHook
			? claudeHook && agHook
				? "approvals hooks"
				: "approvals hook"
			: null,
		service ? "background service" : null,
		"app",
	].filter(Boolean);
	console.log(
		`${style.sym.ok} ${style.ok("mesh off")} ${style.dim(`· removed the ${gone.join(", ")}; agents here keep working`)}`,
	);
	return 0;
}

/**
 * `pulsar mesh [status]`: on or off, the app's URL, and the pool (from a
 * daemon that already runs; `client` is null when none does). Read-only.
 */
export async function meshStatus(client: DaemonClient | null): Promise<number> {
	const { appUrlOrReason, readSettings, remoteConfig } = await import(
		"../http/config.ts"
	);
	const cfg = remoteConfig();
	if (cfg.mode === "off") {
		console.log(style.inlineCode(MESH_OFF_HINT));
		return 0;
	}
	const fromEnv = readSettings().remote ? "" : " (from the environment)";
	const app = await appUrlOrReason(cfg, undefined, client);
	console.log(
		style
			.columns([
				[
					style.key("mesh"),
					cfg.mode === "dev"
						? `dev mode for ${cfg.login} (127.0.0.1:${cfg.port})${fromEnv}`
						: `${style.ok("on")} ${style.dim(`port ${cfg.port}${fromEnv}`)}`,
				],
				[
					style.key("app"),
					"url" in app ? style.url(app.url) : style.warn(app.reason),
				],
			])
			.join("\n"),
	);
	if (!client) {
		console.log(
			style.inlineCode(
				style.dim(
					"machines  unknown: the daemon is not running (`pulsar doctor --mesh`)",
				),
			),
		);
		return 0;
	}
	const { poolCommand } = await import("../pool-cli.ts");
	return poolCommand(client, ["list"]);
}
