import { link, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ensureDir, socketFileBase } from "./paths.ts";
import { pidAlive, processStart } from "./processes.ts";

export class DaemonLock {
	readonly path: string;
	private held = false;

	constructor(socketPath: string) {
		this.path = `${socketFileBase(socketPath)}.lock`;
	}

	async holder(): Promise<number | null> {
		return (await this.read())?.pid ?? null;
	}

	private async read(): Promise<{ pid: number; start: string | null } | null> {
		try {
			const [first, second] = (await readFile(this.path, "utf8")).split("\n");
			const pid = Number(first?.trim());
			if (!Number.isInteger(pid) || pid <= 0) return null;
			return { pid, start: second?.trim() || null };
		} catch {
			return null;
		}
	}

	private async live(held: {
		pid: number;
		start: string | null;
	}): Promise<boolean> {
		if (!pidAlive(held.pid)) return false;
		if (!held.start) return true;
		const now = await processStart(held.pid);
		return now === null || now === held.start;
	}

	async acquire(): Promise<boolean> {
		const start = (await processStart(process.pid)) ?? "";
		const tmp = `${this.path}.${process.pid}.tmp`;
		await ensureDir(dirname(this.path));
		await writeFile(tmp, `${process.pid}\n${start}\n`, { mode: 0o600 });
		try {
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					await link(tmp, this.path);
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
					const held = await this.read();
					if (held && held.pid !== process.pid && (await this.live(held)))
						return false;
					const now = await this.read();
					if (now?.pid === held?.pid && now?.start === held?.start)
						await unlink(this.path).catch(() => {});
					continue;
				}
				await new Promise((r) => setTimeout(r, 50));
				if ((await this.holder()) === process.pid) {
					this.held = true;
					return true;
				}
				return false;
			}
			return false;
		} finally {
			await unlink(tmp).catch(() => {});
		}
	}

	async heldByLive(): Promise<boolean> {
		const held = await this.read();
		return !!held && held.pid !== process.pid && (await this.live(held));
	}

	async owns(): Promise<boolean> {
		return this.held && (await this.holder()) === process.pid;
	}

	async release() {
		if (!this.held) return;
		this.held = false;
		if ((await this.holder()) === process.pid)
			await unlink(this.path).catch(() => {});
	}
}

export function serviceClaim(socketPath: string): DaemonLock {
	return new DaemonLock(`${socketPath}.service`);
}

export async function inodeOf(path: string): Promise<number | null> {
	try {
		return (await stat(path)).ino;
	} catch {
		return null;
	}
}
