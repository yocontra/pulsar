import { existsSync } from "node:fs";
import { readPoolConfig } from "../federation/config.ts";
import {
	DEFAULT_FED_PORT,
	FED_PROTOCOL,
	negotiate,
	parseHello,
} from "../federation/protocol.ts";
import type { Hello } from "../http/wire.ts";
import { appUrl, DEFAULT_PORT } from "../net/config.ts";
import {
	type ControlPlane,
	controlFromSuffix,
	controlLabel,
	readControlPlane,
} from "../net/control.ts";
import {
	BRING_CERT_HINT,
	certsDisabled,
	ENABLE_HTTPS_HINT,
	fetchCert,
	parseStatusSelf,
	type TailscaleRunner,
	type TailscaleSelf,
} from "../net/identity.ts";
import { isTailnetName, magicDnsSuffix, tailnetRpId } from "../net/tailnet.ts";
import { inspectCert, type TlsFiles, trustCa } from "../net/tls.ts";
import type { PoolMachine } from "../service/pool.ts";
import { style } from "../style.ts";
import {
	type CommandRunner,
	type InstallResult,
	installService,
	type ServiceEnv,
	serviceManagerAvailable,
} from "./service.ts";
import { firstLine } from "./shared.ts";

export const ADMIN_DNS_URL = "https://login.tailscale.com/admin/dns";
const ADMIN_MACHINES_URL = "https://login.tailscale.com/admin/machines";

export interface TailscalePeer {
	name: string;
	dnsName: string;
	os: string;
	online: boolean;
	sameUser: boolean;
	tagged: boolean;
}

export type TailscaleState =
	| { kind: "missing" }
	| { kind: "unknown"; detail: string }
	| { kind: "stopped"; control?: ControlPlane }
	| { kind: "logged-out"; control?: ControlPlane }
	| { kind: "needs-approval"; control?: ControlPlane }
	| {
			kind: "running";
			self: TailscaleSelf;
			version: string;
			magicDns: boolean;
			peers: TailscalePeer[];
			suffix: string | null;
			control: ControlPlane;
	  };

function stripDot(s: string) {
	return s.replace(/\.$/, "");
}

const BACKEND_STATES = {
	NeedsLogin: "logged-out",
	NeedsMachineAuth: "needs-approval",
	Stopped: "stopped",
} as const;

export function parseTailscaleState(json: unknown): TailscaleState {
	const s = (json ?? {}) as {
		BackendState?: string;
		Version?: string;
		Self?: { UserID?: unknown };
		CurrentTailnet?: { MagicDNSEnabled?: boolean } | null;
		MagicDNSSuffix?: string;
		Peer?: Record<
			string,
			{
				DNSName?: string;
				HostName?: string;
				OS?: string;
				Online?: boolean;
				UserID?: unknown;
				Tags?: unknown;
			}
		> | null;
	};
	if (s.BackendState !== "Running") {
		const kind =
			s.BackendState && s.BackendState in BACKEND_STATES
				? BACKEND_STATES[s.BackendState as keyof typeof BACKEND_STATES]
				: null;
		return kind
			? { kind }
			: {
					kind: "unknown",
					detail: `Tailscale is ${s.BackendState ?? "not answering"}`,
				};
	}
	const self = parseStatusSelf(json);
	if (!self)
		return {
			kind: "unknown",
			detail: "the running backend returned no device DNS name",
		};
	const owner = s.Self?.UserID;
	const peers: TailscalePeer[] = Object.values(s.Peer ?? {})
		.filter(
			(p) =>
				p.HostName !== "funnel-ingress-node" &&
				!(
					!p.DNSName &&
					Array.isArray(p.Tags) &&
					p.Tags.includes("tag:ingress")
				),
		)
		.map((p) => {
			const dnsName = stripDot(p.DNSName ?? "");
			return {
				name: dnsName.split(".")[0] || (p.HostName ?? "?"),
				dnsName,
				os: p.OS ?? "",
				online: p.Online === true,
				sameUser: owner !== undefined && String(p.UserID) === String(owner),
				tagged: Array.isArray(p.Tags) && p.Tags.length > 0,
			};
		});
	peers.sort((a, b) => a.name.localeCompare(b.name));
	const suffix = magicDnsSuffix(self.dnsName);
	return {
		kind: "running",
		suffix,
		control: controlFromSuffix(suffix),
		self,
		version: (s.Version ?? "").split("-")[0] ?? "",
		magicDns: s.CurrentTailnet
			? s.CurrentTailnet.MagicDNSEnabled === true
			: !!s.MagicDNSSuffix,
		peers,
	};
}

export async function readTailscale(
	run: TailscaleRunner,
): Promise<TailscaleState> {
	const r = await run(["status", "--json"], 5000);
	if (r.missing) return { kind: "missing" };
	let json: unknown = null;
	try {
		json = JSON.parse(r.stdout);
	} catch {}
	if (json && typeof json === "object" && "BackendState" in json) {
		const state = parseTailscaleState(json);
		if (state.kind === "missing" || state.kind === "unknown") return state;
		const control = await readControlPlane(
			run,
			state.kind === "running" ? state.suffix : null,
		);
		return { ...state, control };
	}
	return {
		kind: "unknown",
		detail: firstLine(r.stderr || r.stdout) || "no answer",
	};
}

export function tailscaleFix(
	state: TailscaleState,
	platform: NodeJS.Platform,
): string | null {
	switch (state.kind) {
		case "running":
			return null;
		case "missing":
			return "Tailscale is not installed. Install it from https://tailscale.com/download and sign in.";
		case "unknown":
			return `Could not verify Tailscale status (${state.detail}). Check with \`tailscale status\`.`;
		case "stopped":
			return `Tailscale is disconnected. Connect it: tailscale up${platform === "darwin" ? " (or switch it on in the Tailscale app)" : ""}`;
		case "logged-out": {
			const server =
				state.control?.kind === "custom" && state.control.url
					? ` --login-server ${state.control.url}`
					: "";
			return `Tailscale is not signed in. Sign in: tailscale login${server}${platform === "darwin" ? " (or in the Tailscale app)" : ""}`;
		}
		case "needs-approval":
			return state.control?.kind === "custom"
				? `This device waits for approval on your control server (${controlLabel(state.control)}), e.g. \`headscale nodes register\``
				: `This device waits for approval in the Tailscale admin console: ${ADMIN_MACHINES_URL}`;
	}
}

export function magicDnsFix(control: ControlPlane): string {
	return control.kind === "custom"
		? "MagicDNS is off. Turn it on in the control server's config (Headscale: dns.magic_dns: true and a dns.base_domain)"
		: `MagicDNS is off. Turn it on at ${ADMIN_DNS_URL}`;
}

export interface PulsarProbe {
	version: string;
	machine: string;
	fedProtocol?: [number, number];
	port?: number;
}

const err = (e: unknown) => (e as Error).message;

async function probePulsar(
	dnsName: string,
	port: number,
	fetchFn: typeof fetch = fetch,
	timeoutMs = 1500,
): Promise<PulsarProbe | null> {
	try {
		const res = await fetchFn(`https://${dnsName}:${port}/api/v1/hello`, {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			return null;
		}
		const h = (await res.json()) as Partial<Hello>;
		return typeof h.version === "string"
			? { version: h.version, machine: h.machine ?? dnsName.split(".")[0]! }
			: null;
	} catch {
		return null;
	}
}

export async function probePeerPulsar(
	dnsName: string,
	port: number,
	fetchFn: typeof fetch,
	timeoutMs: number,
	suffix: string | null,
): Promise<PulsarProbe | null> {
	if (!isTailnetName(dnsName, suffix)) return null;
	const name = dnsName.split(".")[0]!;
	for (const p of [...new Set([port, DEFAULT_FED_PORT])]) {
		try {
			const res = await fetchFn(`https://${dnsName}:${p}/fed/v1/hello`, {
				signal: AbortSignal.timeout(timeoutMs),
				redirect: "error",
			});
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				continue;
			}
			const h = parseHello(await res.json(), name);
			if (h)
				return {
					version: h.pulsarVersion,
					machine: h.name,
					fedProtocol: h.fedProtocol,
					port: h.port ?? p,
				};
		} catch {}
	}
	return null;
}

export interface PeerReport {
	peer: TailscalePeer;
	pulsar: PulsarProbe | null;
}

export async function probePeers(
	peers: TailscalePeer[],
	port: number,
	fetchFn: typeof fetch,
	allowed: string[] | undefined,
	suffix: string | null,
): Promise<PeerReport[]> {
	const allow = allowed ?? readPoolConfig().allow;
	const inPool = (p: TailscalePeer) =>
		(p.sameUser && !p.tagged) || allow.includes(p.name.toLowerCase());
	return Promise.all(
		peers
			.filter((p) => p.sameUser || p.tagged)
			.map(async (peer) => ({
				peer,
				pulsar:
					peer.online && peer.dnsName && inPool(peer)
						? await probePeerPulsar(peer.dnsName, port, fetchFn, 1500, suffix)
						: null,
			})),
	);
}

export function peerLine(
	r: PeerReport,
	link?: Pick<PoolMachine, "link" | "reason">,
	allowed = false,
): string {
	const { peer } = r;
	const what = `${peer.name}${peer.os ? ` (${peer.os})` : ""}`;
	if (peer.tagged && !peer.sameUser && !allowed)
		return `${what}: tagged device; let it in with \`pulsar mesh allow ${peer.name}\``;
	if (!peer.online) return `${what}: offline`;
	if (!r.pulsar)
		return /^(ios|ipados|android)$/i.test(peer.os)
			? `${what}: online; open the Pulsar app there in a browser`
			: `${what}: online, no Pulsar (run \`npx pulsar@2 setup\` there)`;
	const skew =
		r.pulsar.fedProtocol &&
		negotiate(FED_PROTOCOL, r.pulsar.fedProtocol) === null
			? r.pulsar.fedProtocol[0] > FED_PROTOCOL[1]
				? "upgrade Pulsar on this machine"
				: `upgrade Pulsar on ${peer.name}`
			: null;
	const state =
		skew ??
		(link?.link === "tailnet"
			? "linked"
			: (link?.reason ?? link?.link ?? null));
	const port =
		r.pulsar.port && r.pulsar.port !== DEFAULT_FED_PORT
			? ` on port ${r.pulsar.port}`
			: "";
	return `${what}: Pulsar ${r.pulsar.version}${port}${state ? `, ${state}` : ""}`;
}

async function laptopSleepWarning(
	run: CommandRunner,
	platform: NodeJS.Platform,
) {
	if (platform === "darwin") {
		const batt = await run("/usr/bin/pmset", ["-g", "batt"]);
		if (!batt.ok || !/InternalBattery/.test(batt.stdout)) return null;
		const g = await run("/usr/bin/pmset", ["-g"]);
		if (/^\s*SleepDisabled\s+1\b/m.test(g.stdout)) return null;
		return "laptop: with the lid closed it sleeps and drops off the mesh (keep it open and on power)";
	}
	if (platform === "linux") {
		if (
			!existsSync("/sys/class/power_supply/BAT0") &&
			!existsSync("/sys/class/power_supply/BAT1")
		)
			return null;
		return "laptop: if it suspends with the lid closed it drops off the mesh (HandleLidSwitch in logind.conf)";
	}
	return null;
}

export async function terminalQr(url: string): Promise<string> {
	const { renderUnicodeCompact } = await import("uqr");
	return renderUnicodeCompact(url, { border: 2 });
}

export interface MeshDeps {
	tailscale: TailscaleRunner;
	run: CommandRunner;
	fetch: typeof fetch;
	service: ServiceEnv;
	port?: number;
	log: (line: string) => void;
	waitEnter: (prompt: string) => Promise<boolean>;
	enableRemote: () => void;
	certDir?: string;
	tls?: TlsFiles | null;
	saveTls?: (tls: TlsFiles) => void;
	rpId?: string;
	saveRpId?: (rpId: string) => void;
	now?: number;
	appWaitTries?: number;
}

export interface MeshResult {
	ok: boolean;
	url?: string;
	service?: InstallResult;
}

export function certOk(
	own: TlsFiles,
	dnsName: string,
	out: {
		ok: (m: string) => void;
		bad: (m: string) => void;
		warn: (m: string) => void;
	},
	now?: number,
): boolean {
	const report = inspectCert(own, dnsName, now === undefined ? {} : { now });
	for (const n of report.notes) out.warn(n);
	for (const p of report.problems) out.bad(p);
	if (report.untrusted) out.bad(report.untrusted);
	if (!report.ok || report.untrusted) return false;
	if (own.ca && !trustCa(own.ca))
		out.warn(
			`this Node cannot add a CA at runtime: set NODE_EXTRA_CA_CERTS=${own.ca} for Pulsar`,
		);
	out.ok(
		`your certificate for ${dnsName} (issued by ${report.issuer}, valid for ${report.days} days)`,
	);
	return true;
}

export function rpIdCheck(
	dnsName: string,
	override?: string,
): { bad: string } | { note: string } | null {
	let rp: string;
	try {
		rp = tailnetRpId(dnsName, override);
	} catch (e) {
		return {
			bad: `${(e as Error).message}: fix rpId in settings.json or run \`pulsar mesh on --rp-id <domain>\``,
		};
	}
	return rp === dnsName.toLowerCase().replace(/\.$/, "") && !override
		? {
				note: `passkey RP id is this machine's own name (${rp}): the MagicDNS suffix is a public suffix or one label, so a passkey works only on the machine that made it`,
			}
		: null;
}

export async function runMeshSetup(deps: MeshDeps): Promise<MeshResult> {
	const { log } = deps;
	const port = deps.port ?? DEFAULT_PORT;
	const platform = deps.service.platform;
	const put = (sym: string, m: string) =>
		log(`  ${sym} ${style.inlineCode(m)}`);
	const ok = (m: string) => put(style.sym.ok, m);
	const bad = (m: string) => put(style.sym.err, m);
	const warn = (m: string) => put(style.sym.warn, m);

	let ts: TailscaleState;
	for (;;) {
		ts = await readTailscale(deps.tailscale);
		const fix =
			tailscaleFix(ts, platform) ??
			(ts.kind === "running" && !ts.magicDns ? magicDnsFix(ts.control) : null);
		if (!fix) break;
		bad(fix);
		if (!(await deps.waitEnter("Press Enter to check again")))
			return { ok: false };
	}
	if (ts.kind !== "running") return { ok: false };
	if (!ts.self.ownerLogin) {
		bad(
			"This device is a tagged node (no Tailscale user). Run `pulsar mesh on` on a device signed in as you.",
		);
		return { ok: false };
	}
	ok(
		`Tailscale ${ts.version}: ${ts.self.dnsName} signed in as ${ts.self.ownerLogin} (control server: ${controlLabel(ts.control)})`,
	);

	if (deps.rpId) {
		try {
			const rp = tailnetRpId(ts.self.dnsName, deps.rpId);
			deps.saveRpId?.(rp);
			ok(`passkey RP id ${rp}`);
		} catch (e) {
			bad(err(e));
			return { ok: false };
		}
	}

	const own = deps.tls ?? null;
	if (own) {
		if (!certOk(own, ts.self.dnsName, { ok, bad, warn }, deps.now))
			return { ok: false };
		deps.saveTls?.(own);
	} else if (ts.control.kind === "custom") {
		bad(BRING_CERT_HINT);
		return { ok: false };
	}
	for (; !own; ) {
		if (!ts.self.certDomains.includes(ts.self.dnsName))
			bad(`HTTPS certificates are off. ${ENABLE_HTTPS_HINT}`);
		else {
			try {
				await fetchCert(ts.self.dnsName, {
					run: deps.tailscale,
					...(deps.certDir && { dir: deps.certDir }),
				});
				ok(`certificate for ${ts.self.dnsName}`);
				break;
			} catch (e) {
				const msg = err(e);
				if (!certsDisabled(msg) && msg !== ENABLE_HTTPS_HINT) {
					bad(msg);
					return { ok: false };
				}
				bad(`HTTPS certificates are off. ${ENABLE_HTTPS_HINT}`);
			}
		}
		if (!(await deps.waitEnter("Press Enter to check again")))
			return { ok: false };
		const again = await readTailscale(deps.tailscale);
		if (again.kind === "running") ts = again;
	}
	const self = ts.self;

	deps.enableRemote();
	let service: InstallResult | undefined;
	if (!(await serviceManagerAvailable(deps.service))) {
		ok(`app on (port ${port})`);
		warn(
			"no service manager (no systemd user session): keep the daemon running yourself, e.g. `tmux new -d -s pulsar 'pulsar daemon --service'`",
		);
	} else {
		try {
			service = await installService(deps.service);
		} catch (e) {
			bad(`background service: ${err(e)}`);
			return { ok: false };
		}
		ok(
			`background service ${service.change} (${service.file.replace(deps.service.home, "~")})`,
		);
		if (service.kind === "systemd") {
			const user = deps.service.env.USER ?? process.env.USER ?? "";
			const linger = await deps.run("loginctl", [
				"show-user",
				user,
				"-p",
				"Linger",
			]);
			if (!/Linger=yes/.test(linger.stdout))
				warn(
					`The service stops when you log out. To keep it running: loginctl enable-linger ${user}`,
				);
		}
		const wait =
			deps.service.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
		let answered: PulsarProbe | null = null;
		for (let i = 0; i < (deps.appWaitTries ?? 20) && !answered; i++) {
			answered = await probePulsar(self.dnsName, port, deps.fetch, 1000);
			if (!answered) await wait(500);
		}
		if (answered) ok(`app on port ${port} (Pulsar ${answered.version})`);
		else
			warn(
				`the app does not answer yet; see ${deps.service.stateDir.replace(deps.service.home, "~")}/service.log and run \`pulsar doctor\``,
			);
	}
	const sleepy = await laptopSleepWarning(deps.run, platform);
	if (sleepy) warn(sleepy);

	const { allow } = readPoolConfig();
	const reports = await probePeers(
		ts.peers,
		port,
		deps.fetch,
		allow,
		ts.suffix,
	);
	if (!reports.length)
		log(
			"\nNo other devices yet: run `npx pulsar@2 setup` on your other machines.",
		);
	else {
		log("\nYour devices:");
		for (const r of reports) {
			const allowed = allow.includes(r.peer.name.toLowerCase());
			log(`  · ${peerLine(r, undefined, allowed)}`);
		}
	}

	const url = await appUrl({ mode: "tailscale", port }, async () => self);
	return url ? { ok: true, url, service } : { ok: false, service };
}

export async function meshOutro(
	url: string,
	log: (line: string) => void,
	opts: { qr?: boolean } = {},
) {
	log(`\nOpen the app: ${url}`);
	if (opts.qr === false) return;
	log(await terminalQr(url));
	log(
		"On your phone: Tailscale on, scan this, then Share → Add to Home Screen.",
	);
}
