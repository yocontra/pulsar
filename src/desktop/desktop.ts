import { fork, spawn } from "node:child_process";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ensureStateDir, stateDir } from "../paths.ts";
import { confirm } from "../setup-kit/confirm.ts";
import { loadState, saveDeclined } from "../setup-kit/state.ts";
import {
	candidates,
	desktopAudience,
	exclusive,
	network,
	policyReview,
	viewer,
} from "./desktop-access.ts";
import {
	app,
	bundle,
	command,
	exists,
	installDesktop,
	supported,
	verifyApp,
	version,
} from "./desktop-install.ts";

const config = z.object({
	host: z.string(),
	peer: z.string(),
	version: z.literal(version),
	revision: z.string().uuid(),
	allowTailnet: z.boolean().optional(),
	managed: z
		.object({
			pid: z.number().int().positive(),
			birth: z.string(),
			dns: z.string(),
			until: z.number(),
			tailnet: z.boolean().optional(),
		})
		.optional(),
});
type Config = z.infer<typeof config>;
const file = () => join(stateDir(), "desktop.json");
const executable = `${app}/Contents/MacOS/TailRemote`;
export const configured = () => exists(file());
async function read() {
	return config.parse(JSON.parse(await readFile(file(), "utf8")));
}
async function save(c: Config) {
	const temp = `${file()}.${crypto.randomUUID()}`;
	await writeFile(temp, JSON.stringify(config.parse(c)), {
		mode: 0o600,
		flag: "wx",
	});
	await rename(temp, file());
}
const ts = (...args: string[]) =>
	command("/Applications/Tailscale.app/Contents/MacOS/Tailscale", args);
async function net() {
	return network.parse(JSON.parse(await ts("status", "--json")));
}
const policyMessage =
	"Restrict TCP 7443 on this Mac to the selected device in Tailscale, then check again.";
const settings = () =>
	join(homedir(), "Library/Application Support/TailRemote/settings.json");
async function safeSettings() {
	if (
		process.env.TAILREMOTE_SETTINGS_PATH ||
		(await exists("/var/run/tailremote/input.sock"))
	)
		return false;
	if (!(await exists(settings()))) return true;
	const direct = JSON.parse(await readFile(settings(), "utf8")).directNetwork;
	return direct === undefined || direct?.enabled === false;
}
async function running() {
	return (await command("/bin/ps", ["-axo", "comm="]))
		.split("\n")
		.some((p) => p.endsWith("/TailRemote") || p === "TailRemote");
}
async function birth(pid: number) {
	const row = await command("/bin/ps", [
		"-p",
		String(pid),
		"-o",
		"lstart=,comm=",
	]);
	if (!row.endsWith(executable)) throw Error("Unmanaged process");
	return row;
}
async function unlocked() {
	const users = (await command("/usr/sbin/ioreg", ["-n", "Root", "-d1"]))
		.split("\n")
		.find((l) => l.includes('"IOConsoleUsers"'));
	return (
		users?.includes('"kCGSSessionOnConsoleKey"=Yes') &&
		!users.includes('"CGSSessionScreenIsLocked"=Yes') &&
		(await command("/usr/bin/stat", ["-f", "%u", "/dev/console"])) ===
			String(process.getuid?.())
	);
}
async function serve(dns: string) {
	const raw = await ts("serve", "status", "--json");
	const s = JSON.parse(raw);
	const key = `${dns}:7443`;
	if (
		Object.values(s.AllowFunnel ?? {}).some(Boolean) ||
		s.Foreground ||
		s.Services ||
		s.Tun
	)
		return "conflict";
	if (
		!s.TCP?.["7443"] &&
		!Object.keys(s.Web ?? {}).some((x) => x.endsWith(":7443")) &&
		!raw.includes("17581")
	)
		return "free";
	const handlers = s.Web?.[key]?.Handlers;
	return s.TCP?.["7443"]?.HTTPS === true &&
		handlers?.["/"]?.Proxy === "http://127.0.0.1:17581" &&
		Object.keys(handlers).length === 1 &&
		raw.split("17581").length === 2
		? "ours"
		: "conflict";
}
async function listeners() {
	return (await command("/usr/sbin/netstat", ["-an", "-p", "tcp"]))
		.split("\n")
		.filter((l) => /\.(7443|17581)\s/.test(l) && l.includes("LISTEN"));
}
async function hostStatus(url: string) {
	const res = await fetch("http://127.0.0.1:17581/api/status", {
		redirect: "error",
		signal: AbortSignal.timeout(2000),
	});
	const info = z
		.object({
			url: z.literal(url),
			direct: z.object({ enabled: z.literal(false) }),
			launchAtLogin: z.literal(false),
			screenRecording: z.boolean(),
			accessibility: z.boolean(),
			connections: z.number(),
		})
		.parse(await res.json());
	return info;
}
export class DesktopNotReady extends Error {}
export interface DesktopState {
	message: string;
	tailnet?: boolean;
	canOpen?: boolean;
	managed?: boolean;
	connections?: number;
	until?: number;
	retry?: boolean;
	setup?: boolean;
}
async function inspect(
	c: Config,
	node?: string,
	full = true,
): Promise<DesktopState> {
	if (node && node !== c.peer)
		return { message: "Use the device selected on this Mac." };
	if (!supported || !(await exists(app)))
		return { message: "Install TailRemote on an Apple silicon Mac." };
	const m = c.managed;
	if (!m && (await running()))
		return { message: "TailRemote runs outside Pulsar. Quit it on the Mac." };
	const n = await net();
	const v = viewer(n, c.host, c.peer);
	if (!v)
		return {
			message: "Check the selected device and Tailscale HTTPS on the Mac.",
		};
	const dns = new URL(v.url).hostname;
	if (!(await safeSettings()))
		return { message: "Disable Direct Network and remote unlock on the Mac." };
	if ((await serve(dns)) !== (m ? "ours" : "free"))
		return {
			message: "Check Tailscale Serve and Funnel for conflicting routes.",
		};
	const audience = desktopAudience(
		exclusive(
			JSON.parse(await ts("debug", "netmap")).PacketFilter,
			n.Self.TailscaleIPs,
			v.phone.TailscaleIPs,
		),
		c.allowTailnet === true,
		m ? m.tailnet === true : undefined,
	);
	if (audience === "blocked") return { message: policyMessage };
	const tailnet = audience === "tailnet";
	if (!(await unlocked()))
		return {
			tailnet,
			retry: true,
			message:
				"Unlock the Mac to continue. Pulsar will check again automatically.",
		};
	if (full) await verifyApp();

	if (m) {
		if (
			m.until <= Date.now() ||
			m.dns !== dns ||
			m.birth !== (await birth(m.pid))
		)
			return { message: "Desktop access expired." };
		const info = await hostStatus(v.url);
		if (!info.screenRecording || !info.accessibility) {
			const missing = [
				!info.screenRecording && "Screen & System Audio Recording",
				!info.accessibility && "Accessibility",
			]
				.filter(Boolean)
				.join(" and ");
			return {
				message: `On the Mac, allow TailRemote in System Settings → Privacy & Security → ${missing}.`,
			};
		}
		return {
			tailnet,
			message: info.connections ? "Connected" : "Waiting for a connection",
			connections: info.connections,
			until: m.until,
			canOpen: true,
			managed: true,
		};
	}
	if ((await listeners()).length)
		return { message: "Close the app using port 7443 or 17581." };
	return {
		tailnet,
		message: tailnet
			? "Tailnet access · 15 minutes"
			: "Only the selected device can connect for 15 minutes.",
		canOpen: true,
	};
}
const failed =
	"Cannot verify TailRemote. Run pulsar setup --desktop on the Mac.";
export async function desktopState(node?: string): Promise<DesktopState> {
	let managed = false;
	let tailnet: boolean | undefined;
	try {
		if (!(await configured()))
			return {
				setup: supported,
				message:
					supported && (await running())
						? "Quit TailRemote before setup."
						: supported
							? "Set up this Mac in Terminal."
							: "Desktop control requires an Apple silicon Mac.",
			};
		const c = await read();
		managed = !!c.managed;
		tailnet = c.managed?.tailnet;
		return {
			tailnet,
			...(await inspect(c, node)),
			managed,
		};
	} catch {
		return { message: failed, managed, tailnet, retry: true };
	}
}
export async function desktopRevision(node: string) {
	if (!(await configured())) return null;
	const c = await read();
	return node === c.peer ? c.revision : null;
}
let queue = Promise.resolve();
function serial<T>(action: () => Promise<T>) {
	const next = queue.then(action);
	queue = next.then(
		() => {},
		() => {},
	);
	return next;
}
async function stop() {
	if (!(await configured())) return;
	const c = await read(),
		m = c.managed;
	if (!m) return;
	if (await running()) {
		if ((await birth(m.pid)) !== m.birth) throw Error("Ownership changed");
		process.kill(m.pid, "SIGTERM");
		for (let i = 0; i < 20 && (await running()); i++) await delay(150);
		if (await running()) throw Error("Still running");
	}
	if ((await listeners()).some((l) => l.includes(".17581")))
		throw Error("Listener remains");
	if ((await serve(m.dns)) === "ours") await ts("serve", "--https=7443", "off");
	if ((await serve(m.dns)) !== "free") throw Error("Check Serve");
	delete c.managed;
	await save(c);
}
export const stopDesktop = () => serial(stop);
// An independent process receives EOF if the daemon dies without running close().
export async function guardDesktop() {
	const original = await read();
	const m = original.managed;
	if (!m || !process.send) return;
	let checking = false;
	const end = async () => {
		clearInterval(timer);
		try {
			if ((await birth(m.pid)) === m.birth) {
				process.kill(m.pid, "SIGTERM");
			}
		} finally {
			if (process.connected) process.disconnect();
		}
	};
	const check = async () => {
		if (checking) return;
		checking = true;
		try {
			const c = await read();
			if (
				c.revision !== original.revision ||
				c.managed?.birth !== m.birth ||
				m.until <= Date.now() ||
				!(await unlocked())
			)
				await end();
		} catch {
			await end().catch(() => {});
		} finally {
			checking = false;
		}
	};
	const timer = setInterval(() => void check(), 1500);
	process.once("disconnect", () => {
		clearInterval(timer);
		void end().catch(() => {});
	});
	if (!process.connected) return end();
	process.send("watching");
}
export function openDesktop(node: string, revision: string, tailnet = false) {
	return serial(async () => {
		const c = await read();
		if (node !== c.peer || revision !== c.revision)
			throw Error("Policy changed");
		const state = await inspect(c, node);
		if (!state.canOpen) throw new DesktopNotReady(state.message);
		if (!!state.tailnet !== tailnet)
			throw new DesktopNotReady(
				"Access changed. Check again before connecting.",
			);
		const v = viewer(await net(), c.host, c.peer);
		if (!v) throw Error("Identity changed");
		if (c.managed) return v.url;
		// The pinned version attempts login registration unless this preference is set.
		await command("/usr/bin/defaults", [
			"write",
			bundle,
			"ConfiguredLoginItem",
			"-bool",
			"true",
		]);
		if (
			(await command("/usr/bin/defaults", [
				"read",
				bundle,
				"ConfiguredLoginItem",
			])) !== "1" ||
			(await read()).revision !== revision
		)
			throw Error("Startup settings changed");
		const child = spawn(executable, ["--headless"], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
		try {
			const pid = child.pid!;
			c.managed = {
				pid,
				birth: await birth(pid),
				dns: new URL(v.url).hostname,
				until: Date.now() + 900000,
				tailnet,
			};
			await save(c);
			const guard = fork(process.argv[1]!, ["worker", "desktop-guard"], {
				execArgv: [],
				detached: true,
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			guard.once("exit", () => {
				if (child.exitCode === null && child.signalCode === null) child.kill();
			});
			child.once("exit", () => {
				if (guard.connected) guard.disconnect();
			});
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(
					() => reject(Error("Desktop guard unavailable")),
					4000,
				);
				guard.once("message", (m) => {
					clearTimeout(timeout);
					if (m === "watching") resolve();
					else reject(Error("Guard failed"));
				});
				guard.once("error", reject);
			});
			for (let i = 0; i < 30 && child.exitCode === null; i++) {
				await delay(400);
				if (
					(await serve(c.managed.dns)) === "ours" &&
					(await hostStatus(v.url).catch(() => null))
				)
					break;
			}
			const sockets = await listeners();
			if (
				!sockets.some((l) => l.includes("127.0.0.1.17581")) ||
				sockets.some((l) => !l.includes("127.0.0.1.17581"))
			)
				throw Error("Host verification failed");
			const ready = await inspect(c, node);
			if (!ready.canOpen) throw new DesktopNotReady(ready.message);
			return v.url;
		} catch (e) {
			child.kill();
			await stop();
			throw e;
		}
	});
}
export function watchDesktop(onStop: () => void) {
	let busy = false;
	const timer = setInterval(() => {
		if (busy) return;
		busy = true;
		void serial(async () => {
			if (!(await configured())) return;
			const c = await read();
			if (!c.managed) return;
			if (!(await inspect(c, undefined, false).catch(() => null))?.canOpen) {
				await stop();
				onStop();
			}
		})
			.catch(() => {})
			.finally(() => {
				busy = false;
			});
	}, 5000);
	timer.unref();
	return timer;
}
export async function disableDesktop() {
	await stopDesktop();
	await rm(file(), { force: true });
}
async function reviewDesktop() {
	const c = await read();
	const n = await net();
	if (!viewer(n, c.host, c.peer)) throw Error("Check the selected device");
	console.log(
		"Review in Tailscale. Remove overlapping grants and ACLs for TCP 7443 on this Mac before merging this fragment. Preserve all other rules.",
	);
	console.log(JSON.stringify(policyReview(n, c.peer), null, 2));
}
async function permissions() {
	for (const [panel, label] of [
		["ScreenCapture", "Screen Recording"],
		["Accessibility", "Accessibility"],
	]) {
		if (await confirm(`Open ${label} to let you add TailRemote?`, false))
			await command("/usr/bin/open", [
				`x-apple.systempreferences:com.apple.preference.security?Privacy_${panel}`,
			]);
	}
}
async function chooseAudience() {
	return confirm(
		"If private access is unavailable, allow a 15-minute session where anyone on your Tailscale network could control this Mac without a Pulsar passkey?",
		false,
	);
}
export async function enrollDesktop(peer: string, allowTailnet = false) {
	const n = await net();
	const v = viewer(n, n.Self.ID, peer);
	if (!v || (await running()) || !(await safeSettings()))
		throw Error("Check the device and quit TailRemote.");
	await verifyApp();
	await ensureStateDir();
	if ((await configured()) && (await read()).managed)
		throw Error("Stop the current desktop first.");
	await save({
		host: n.Self.ID,
		peer,
		version,
		allowTailnet,
		revision: crypto.randomUUID(),
	});
	if (!allowTailnet) await reviewDesktop();
	console.log((await desktopState()).message);
}
export async function setupDesktop(
	explicit: boolean,
	yes: boolean,
	dry: boolean,
) {
	if (dry) {
		console.log(
			"Optional desktop: verify TailRemote, install separately and check the selected device. No changes.",
		);
		return 0;
	}
	if (!supported || yes || !process.stdin.isTTY || !process.stdout.isTTY) {
		if (explicit)
			console.error(
				"Desktop setup requires an interactive Apple silicon Mac without --yes.",
			);
		return explicit ? 1 : 0;
	}
	if (
		!explicit &&
		((await configured()) || loadState()?.declined?.includes("desktop"))
	)
		return 0;
	try {
		if (await configured()) {
			console.log((await desktopState()).message);
			if (await confirm("Stop and turn off managed desktop access?", false)) {
				await disableDesktop();
				return 0;
			}
			if (!(await confirm("Change the selected device?", false))) {
				const c = await read();
				if (c.managed) {
					console.log("Stop the desktop before changing access.");
					return 0;
				}
				if (await confirm("Change who can connect to the desktop?", false)) {
					await enrollDesktop(c.peer, await chooseAudience());
				} else if (!c.allowTailnet) await reviewDesktop();
				await permissions();
				return 0;
			}
		}
		console.log(
			"TailRemote gives connected devices control of your logged-in apps, screen, audio, clipboard and files. Anyone who can reach the viewer can control the Mac while the host runs.",
		);
		if (
			!(await confirm(
				(await exists(app))
					? "Manage this TailRemote installation with Pulsar?"
					: "Install TailRemote and control this Mac from your phone?",
				false,
			))
		) {
			if (!(await configured())) saveDeclined("desktop");
			return 0;
		}
		const n = await net();
		for (const p of candidates(n)) {
			if (
				!(await confirm(
					`Use ${p.DNSName} (${p.TailscaleIPs.join(", ")}) to start sessions?`,
					false,
				))
			)
				continue;
			await installDesktop();
			await enrollDesktop(p.ID, await chooseAudience());
			await permissions();
			return 0;
		}
		console.log("No new device selected.");
		return 0;
	} catch {
		console.error(failed);
		return 1;
	}
}
