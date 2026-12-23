import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export async function exists(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export const app = "/Applications/TailRemote.app";
export const bundle = "com.reddawn.tailremote";
export const version = "2.0.0";
export const supported =
	process.platform === "darwin" && process.arch === "arm64";
const digest =
	"cf0fb2166c1b3e141313d1581bec9583046c4f2215e5333c5b76e47789adc7a2";
export async function command(bin: string, args: string[], timeout = 8000) {
	try {
		return (
			await promisify(execFile)(bin, args, {
				timeout,
				maxBuffer: 16 * 1024 * 1024,
				env: { ...process.env, TERM: "dumb" },
			})
		).stdout.trim();
	} catch {
		throw Error("Desktop check failed. Run pulsar setup --desktop on the Mac.");
	}
}
export async function verifyApp(path = app) {
	await command("/usr/bin/codesign", [
		"--verify",
		"--deep",
		"--strict",
		'-R=identifier "com.reddawn.tailremote" and anchor apple generic and certificate leaf[subject.OU] = "SM85ZMALZ9"',
		path,
	]);
	await command("/usr/sbin/spctl", ["-a", "-t", "exec", path], 30000);
	if (
		(await command("/usr/bin/defaults", [
			"read",
			`${path}/Contents/Info.plist`,
			"CFBundleShortVersionString",
		])) !== version
	)
		throw Error("TailRemote version mismatch.");
}
export async function installDesktop() {
	if (!supported) throw Error("Requires an Apple silicon Mac.");
	if (await exists(app)) return verifyApp();
	const dir = await mkdtemp(join(tmpdir(), "pulsar-desktop-"));
	const dmg = join(dir, "host.dmg"),
		mount = join(dir, "mount");
	try {
		await command(
			"/usr/bin/curl",
			[
				"-q",
				"-fsSL",
				"--proto",
				"=https",
				"--proto-redir",
				"=https",
				"-o",
				dmg,
				"https://github.com/LewisOrton/tailremote/releases/download/v" +
					version +
					"/TailRemote-arm64.dmg",
			],
			120000,
		);
		if (
			createHash("sha256")
				.update(await readFile(dmg))
				.digest("hex") !== digest
		)
			throw Error("TailRemote download checksum mismatch.");
		await command(
			"/usr/bin/hdiutil",
			["attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg],
			30000,
		);
		try {
			const source = join(mount, "TailRemote.app");
			await verifyApp(source);
			const stage = await mkdtemp("/Applications/.pulsar-desktop-");
			try {
				const copy = join(stage, "TailRemote.app");
				await command("/usr/bin/ditto", [source, copy], 60000);
				await verifyApp(copy);
				if (await exists(app)) throw Error("TailRemote already installed.");
				await rename(copy, app);
			} finally {
				await rm(stage, { recursive: true, force: true });
			}
		} finally {
			await command("/usr/bin/hdiutil", ["detach", mount], 30000);
		}
		await verifyApp();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
