import { useEffect, useState } from "react";
import { ensureSession, post, put, request } from "../../api/client.ts";
import type { AgentRow } from "../../api/types.ts";
import { registerSlot } from "../../lib/registry.tsx";
import { route } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";

type State = {
	available?: boolean;
	canProtect?: boolean;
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
	}, [path, agent?.sharedRevision, agent?.status]);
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
	async function protect() {
		if (
			!agent ||
			!state ||
			busy ||
			!window.confirm(
				"Close this agent and reopen it as Sensitive? Pulsar will remove its local archive. Copies already sent to others cannot be recalled.",
			)
		)
			return;
		setBusy(true);
		try {
			await ensureSession("act");
			await post("/sensitive", {
				action: "protect",
				id: agent.id,
				revision: state.revision,
			});
			const { openDraft } = await import("../launch/open.ts");
			openDraft({ sensitive: true });
		} catch {
			void toast(
				"Could not switch sessions. Check the agent and its provider history.",
				{ tone: "error" },
			);
		} finally {
			setBusy(false);
		}
	}
	return {
		shared,
		busy,
		change,
		protect: state.canProtect ? protect : undefined,
	};
}

function Share({ agent }: { agent: AgentRow }) {
	const sharing = useSharing(agent);
	return (
		sharing && (
			<>
				{sharing.protect && (
					<button
						type="button"
						className="d-btn sm"
						disabled={sharing.busy}
						onClick={sharing.protect}
					>
						Make sensitive
					</button>
				)}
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
			</>
		)
	);
}

registerSlot("session.header", {
	id: "sharing",
	only: "desktop",
	component: ({ agent }) => <Share key={agent.id} agent={agent} />,
});
