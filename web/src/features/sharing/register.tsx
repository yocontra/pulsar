import { useEffect, useState } from "react";
import { ensureSession, put, request } from "../../api/client.ts";
import type { AgentRow } from "../../api/types.ts";
import { registerSlot } from "../../lib/registry.tsx";
import { route } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";

type State = {
	available?: boolean;
	shared: boolean;
	revision: number;
	url?: string;
};

export function useSharing(agent: AgentRow | null) {
	const path =
		agent && !agent.archived && can("session-sharing")
			? `/agents/${encodeURIComponent(agent.id)}/sharing`
			: "";
	const [access, setAccess] = useState<{ path: string; state: State }>();
	const [busy, setBusy] = useState(false);
	const state = access?.path === path ? access.state : undefined;
	useEffect(() => {
		if (!path) return;
		const controller = new AbortController();
		void request<State>(path, { signal: controller.signal })
			.then((state) => {
				if (controller.signal.aborted) return;
				if (state.url) {
					const r = route.peek();
					if (
						r.view === "agent" &&
						path === `/agents/${encodeURIComponent(r.id)}/sharing`
					)
						location.replace(state.url);
				} else setAccess({ path, state });
			})
			.catch(() => {});
		return () => controller.abort();
	}, [path, agent?.sharedRevision]);
	if (!state || !agent || state.available === false) return null;
	const shared = state.shared;
	async function change() {
		if (!state || !agent || busy) return;
		setBusy(true);
		try {
			await ensureSession(shared ? "act" : "share");
			setAccess({
				path,
				state: await put<State>(path, {
					shared: !shared,
					revision: state.revision,
				}),
			});
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled"))
				void toast(String(error), { tone: "error" });
			const fresh = await request<State>(path).catch(() => undefined);
			if (fresh) setAccess({ path, state: fresh });
		} finally {
			setBusy(false);
		}
	}
	return { shared, busy, change };
}

function Share({ agent }: { agent: AgentRow }) {
	const sharing = useSharing(agent);
	return (
		sharing && (
			<button
				type="button"
				className="d-btn sm"
				title={
					sharing.shared
						? "Make this session personal"
						: "Let teammates read this session, send instructions, and approve actions"
				}
				aria-pressed={sharing.shared}
				disabled={sharing.busy}
				onClick={() => void sharing.change()}
			>
				{sharing.shared ? "Shared" : "Share session"}
			</button>
		)
	);
}

registerSlot("session.header", {
	id: "sharing",
	only: "desktop",
	component: ({ agent }) => <Share key={agent.id} agent={agent} />,
});
