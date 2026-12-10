import { lstat, readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { exec } from "../exec.ts";
import { execLsof, processStart } from "../processes.ts";

/** A listening Pulsar socket and its daemon lock tie an ancestor to a
 * particular instance. Ordinary terminal processes have no such ancestor. */
export async function foreignDiscoveryPids(pids: number[], socket: string) {
	const foreign = new Set<number>();
	if (!pids.length || process.platform === "win32") return foreign;
	// Ancestry needs no command lines or environment. Keep this independent
	// of the argv snapshot, which can lag a newly started harness.
	const snapshot = await exec("ps", ["-axo", "pid=,ppid="], {
		timeoutMs: 2500,
		maxBuffer: 2 * 1024 * 1024,
	});
	if (!snapshot.ok) return foreign;
	const table = new Map<number, number>();
	for (const line of snapshot.stdout.split("\n")) {
		const pair = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
		if (pair) table.set(Number(pair[1]), Number(pair[2]));
	}
	const chains = new Map<number, number[]>();
	const ancestors = new Set<number>();
	for (const pid of pids) {
		const parents: number[] = [];
		for (let p = pid; p > 1 && !parents.includes(p) && parents.length < 32; ) {
			parents.push(p);
			ancestors.add(p);
			p = table.get(p) ?? 0;
		}
		chains.set(pid, parents);
	}
	if (!ancestors.size || ancestors.size > 512) return foreign;
	const own = await lstat(socket).catch(() => null);
	if (!own?.isSocket()) return foreign;
	const sockets = await execLsof(
		["-nP", "-w", "-a", "-p", [...ancestors].join(","), "-U", "-Fpn"],
		{ timeoutMs: 2500, maxBuffer: 512 * 1024 },
	);
	if (
		sockets.overflow ||
		sockets.timedOut ||
		(!sockets.ok && sockets.code !== 1)
	)
		return foreign;
	const owners = new Map<number, boolean>();
	let holder = 0;
	for (const field of sockets.stdout.split("\n")) {
		if (field.startsWith("p")) {
			holder = Number(field.slice(1));
			continue;
		}
		if (!ancestors.has(holder) || !field.startsWith("n/")) continue;
		const path = field.slice(1).replace(/ type=STREAM(?: \(LISTEN\))?$/, "");
		const name = basename(path);
		if (
			path !== socket &&
			name !== "bus.sock" &&
			!(
				basename(dirname(path)) === `pulsar-${process.getuid?.()}` &&
				/^[0-9a-f]{16}\.sock$/.test(name)
			)
		)
			continue;
		const lock = `${path}.lock`;
		try {
			const st = await lstat(lock);
			if (
				!st.isFile() ||
				st.uid !== process.getuid?.() ||
				st.mode & 0o077 ||
				st.size > 128
			)
				continue;
			const [pid, start] = (await readFile(lock, "utf8")).trimEnd().split("\n");
			if (
				!start ||
				Number(pid) !== holder ||
				(await processStart(holder, "background")) !== start
			)
				continue;
			const current = await lstat(path);
			if (current.isSocket())
				owners.set(
					holder,
					owners.get(holder) === true ||
						(current.ino === own.ino && current.dev === own.dev),
				);
		} catch {
			/* A closed or unreadable socket cannot prove ownership. */
		}
	}
	for (const [pid, parents] of chains) {
		const owner = parents.find((p) => owners.has(p));
		if (owner !== undefined && owners.get(owner) === false) foreign.add(pid);
	}
	return foreign;
}
