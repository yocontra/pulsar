import { useEffect, useState } from "react";
import { ensureSession, post, put, request } from "../../api/client.ts";
import type { AgentRow } from "../../api/types.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { confirmAction } from "../../lib/confirm.ts";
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
		if (
			!shared &&
			!(await confirmAction({
				title: `Share ${agent.name || "this session"} with teammates?`,
				body: "Teammates can read this session, send instructions and approve actions, until you stop sharing.",
				confirmLabel: "Share session",
			}))
		)
			return;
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
				void toast(
					apiErrorText(error, shared ? "stop sharing" : "share the session"),
					{ tone: "error" },
				);
			const fresh = await request<State>(path).catch(() => undefined);
			if (fresh) setAccess({ path, state: fresh });
		} finally {
			setBusy(false);
		}
	}
	async function protect() {
		if (!agent || !state || busy) return;
		if (
			!(await confirmAction({
				title: `Make ${agent.name || "this agent"} sensitive?`,
				body: "Pulsar closes this agent, removes its local archive and opens a new sensitive session. Copies already sent to others cannot be recalled.",
				confirmLabel: "Close and reopen as sensitive",
				destructive: true,
			}))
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
			const { openDraft } = await import("../../lib/draft-seed.ts");
			openDraft({ sensitive: true });
		} catch {
			void toast(
				"Couldn't make the session sensitive. Check the agent and its provider history before you try again.",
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

export default function Share({ agent }: { agent: AgentRow }) {
	const sharing = useSharing(agent);
	return (
		sharing && (
			<>
				{sharing.protect && (
					<button
						type="button"
						className="ds-btn is-sm"
						disabled={sharing.busy}
						onClick={() => void sharing.protect?.()}
					>
						Make sensitive
					</button>
				)}
				<button
					type="button"
					className="ds-btn is-sm"
					title={
						sharing.shared
							? "Teammates can read this session, send instructions and approve actions. Select to make it personal again."
							: "Let teammates read this session, send instructions and approve actions"
					}
					disabled={sharing.busy}
					onClick={() => void sharing.change()}
				>
					{sharing.shared ? "Stop sharing" : "Share session"}
				</button>
			</>
		)
	);
}
