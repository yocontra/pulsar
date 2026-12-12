// Kiro acknowledges enqueue before the agent consumes a message. Notifications
// can also arrive before the RPC response. Match only the exact steering ID.
export class KiroSteering {
	private readonly results = new Map<string, boolean>();
	private pending?: { id: string; finish: (ok: boolean) => void };
	update(value: unknown) {
		const meta = value as { kind?: unknown; messageId?: unknown } | undefined;
		if (
			typeof meta?.messageId !== "string" ||
			!(meta.kind === "steering_injected" || meta.kind === "steering_cleared")
		)
			return;
		const ok = meta.kind === "steering_injected";
		if (this.pending?.id === meta.messageId) this.pending.finish(ok);
		else {
			if (this.results.size >= 32) this.results.clear();
			this.results.set(meta.messageId, ok);
		}
	}
	wait(id: string): Promise<boolean> {
		const early = this.results.get(id);
		if (early !== undefined) {
			this.results.delete(id);
			return Promise.resolve(early);
		}
		return new Promise((resolve) => {
			const timer = setTimeout(() => finish(false), 10000);
			const finish = (ok: boolean) => {
				clearTimeout(timer);
				this.pending = undefined;
				resolve(ok);
			};
			this.pending = { id, finish };
		});
	}
	close() {
		this.pending?.finish(false);
		this.results.clear();
	}
}
