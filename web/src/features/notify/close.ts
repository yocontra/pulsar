import type { Approval } from "../../api/types.ts";

export async function closeAnswered(
	a: Pick<Approval, "requestId" | "state">,
	sw:
		| Pick<ServiceWorkerContainer, "getRegistration">
		| undefined = typeof navigator !== "undefined"
		? navigator.serviceWorker
		: undefined,
): Promise<number> {
	if (a.state === "pending" || !sw) return 0;
	let closed = 0;
	try {
		const reg = await sw.getRegistration();
		for (const n of (await reg?.getNotifications()) ?? [])
			if ((n.data as { id?: unknown } | null)?.id === a.requestId) {
				n.close();
				closed++;
			}
	} catch {}
	return closed;
}
