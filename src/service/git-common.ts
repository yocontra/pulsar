import { fail, RpcError } from "../rpc.ts";
import type { Agent } from "../types.ts";
import type { Acting } from "./acting.ts";
import { OPERATOR_ID } from "./caller.ts";
import type { PoolView } from "./pool.ts";
import { splitSubagentId } from "./pool.ts";
import type { Registry } from "./registry.ts";

export const gitBad = (msg: string): never => fail("bad_request", msg);

export function gitPlain(v: unknown, keys: readonly string[], what: string) {
	if (!v || typeof v !== "object" || Array.isArray(v))
		gitBad(`${what}: expected an object`);
	for (const k of Object.keys(v as object))
		if (!keys.includes(k)) gitBad(`${what}: unknown field ${k}`);
	return v as Record<string, unknown>;
}

export const gitFlag = (o: Record<string, unknown>, k: string) => {
	if (o[k] !== undefined && typeof o[k] !== "boolean")
		gitBad(`${k}: expected true or false`);
	return o[k] === true;
};

export function gitText(
	o: Record<string, unknown>,
	k: string,
	max: number,
	required = false,
): string | undefined {
	const v = o[k];
	if (v === undefined && !required) return undefined;
	if (typeof v !== "string") gitBad(`${k}: expected text`);
	const s = v as string;
	if (s.length > max) gitBad(`${k}: at most ${max} characters`);
	if (s.includes("\0")) gitBad(`${k}: no NUL characters`);
	return s;
}

export interface RemoteGitOptions {
	registry: Registry;
	acting: Acting;
	pool: () => PoolView | null;
}

export class RemoteGitBase<T extends RemoteGitOptions = RemoteGitOptions> {
	protected readonly o: T;
	protected offs: (() => void)[] = [];

	constructor(o: T) {
		this.o = o;
	}

	/** Removes the acting handlers (tests that stand in their own). */
	off() {
		for (const f of this.offs.splice(0)) f();
	}

	protected local(id: string): Agent {
		const a =
			this.o.registry.get(id) ??
			(id === OPERATOR_ID ? this.o.registry.operator() : undefined);
		if (!a) fail("not_found", `no agent ${id}`);
		return a;
	}

	/** A remote agent's address (another machine), or null for a local one. */
	protected remote(id: string): string | null {
		if (splitSubagentId(id)) fail("unsupported", "Child changes are read-only");
		if (this.o.registry.get(id) || id === OPERATOR_ID) return null;
		if (!id.includes("/") || !this.o.pool())
			fail("not_found", `no agent ${id}`);
		return id;
	}

	protected async readRemote(
		fn: ((pool: PoolView) => Promise<unknown> | undefined) | null,
	): Promise<unknown> {
		const pool = this.o.pool();
		if (!pool || !fn) return null;
		try {
			return (await fn(pool)) ?? null;
		} catch (e) {
			if (e instanceof RpcError && e.code === "unsupported") return null;
			throw e;
		}
	}
}
