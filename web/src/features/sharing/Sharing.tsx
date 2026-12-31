import { CopyIcon, Link2Icon, Trash2Icon, UsersIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { del, ensureSession, post, put, request } from "../../api/client.ts";
import type {
	AgentRow,
	SessionElevationInfo,
	SessionViewerInfo,
	ShareLinkInfo,
	SharingGrantInfo,
	SharingRole,
} from "../../api/types.ts";
import { Layer } from "../../ds/Layer.tsx";
import { Select } from "../../ds/ui/select.tsx";
import { ErrorState } from "../../ds/ui/states.tsx";
import { apiErrorText } from "../../lib/api-error.ts";
import { copyText } from "../../lib/clipboard.ts";
import { confirmAction } from "../../lib/confirm.ts";
import { route } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";

type State = {
	available?: boolean;
	canProtect?: boolean;
	shared: boolean;
	revision: number;
	defaultRole?: SharingRole;
	url?: string;
};

const ROLES: readonly SharingRole[] = ["viewer", "participant", "editor"];

const ROLE_DESC: Record<SharingRole, string> = {
	viewer: "Read-only transcript & presence",
	participant: "Read + human-only chat",
	editor: "Read, send instructions & approve",
};

/**
 * Live "Who is here" presence chip backed by initial GET presence + SSE
 * `presence` events. Safe in SSR/test environments without EventSource.
 */
export function PresenceChip({
	agentId,
	sharedId,
	revision,
	sessionKey,
}: {
	agentId: string;
	sharedId?: string;
	revision?: number;
	sessionKey?: string;
}) {
	const [viewers, setViewers] = useState<SessionViewerInfo[]>([]);

	useEffect(() => {
		if (!agentId && !sharedId) return;
		const ac = new AbortController();
		const path = sharedId
			? `/shared/${encodeURIComponent(sharedId)}/presence${revision !== undefined ? `?revision=${revision}` : ""}`
			: `/agents/${encodeURIComponent(agentId)}/sharing/presence`;
		void request<{ viewers?: SessionViewerInfo[] }>(path, {
			signal: ac.signal,
		})
			.then((res) => {
				if (!ac.signal.aborted && Array.isArray(res?.viewers)) {
					setViewers(res.viewers);
				}
			})
			.catch(() => {});

		let es: EventSource | null = null;
		if (typeof EventSource !== "undefined") {
			try {
				es = new EventSource("/api/v1/events");
				const handlePresence = (ev: MessageEvent) => {
					try {
						const data = JSON.parse(String(ev.data)) as {
							session?: string;
							viewers?: SessionViewerInfo[];
						};
						if (!Array.isArray(data?.viewers)) return;
						if (
							sessionKey
								? data.session === sessionKey
								: !data.session ||
									data.session === agentId ||
									// Another machine puts its name before the id. A subagent id only
									// starts with it.
									data.session.endsWith(`/${agentId}`)
						) {
							setViewers(data.viewers);
						}
					} catch {}
				};
				es.addEventListener("presence", handlePresence as EventListener);
			} catch {
				es = null;
			}
		}

		return () => {
			ac.abort();
			es?.close();
		};
	}, [agentId, sharedId, revision, sessionKey]);

	if (viewers.length === 0) return null;

	const names = viewers.map((v) => v.name || v.login).join(", ");
	return (
		<span
			data-testid="presence-chip"
			title={`Who is here: ${names}`}
			className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
		>
			<UsersIcon aria-hidden="true" className="size-3" />
			<span>{viewers.length} here</span>
		</span>
	);
}

/**
 * Banner listing active temporary agent elevations with one-click revoke.
 */
export function ElevationRevokeBanner({
	agentId,
	elevations,
	busy,
	onRevoke,
}: {
	agentId: string;
	elevations: SessionElevationInfo[];
	busy: boolean;
	onRevoke: (elevationId: string) => void;
}) {
	const active = elevations.filter(
		(e) => !e.revokedAt && e.agentId === agentId,
	);
	if (active.length === 0) return null;
	return (
		<div
			role="status"
			data-testid="elevation-banner"
			className="ds-banner flex flex-wrap items-center justify-between gap-2 text-xs"
		>
			<div className="min-w-0">
				<span className="font-semibold">
					{active.length} active elevation{active.length === 1 ? "" : "s"}:
				</span>{" "}
				{active.map((e) => e.capability).join(", ")}
			</div>
			<div className="flex flex-wrap gap-1.5">
				{active.map((e) => (
					<button
						key={e.id}
						type="button"
						className="ds-btn is-sm is-danger"
						disabled={busy}
						onClick={() => onRevoke(e.id)}
					>
						Revoke {e.capability}
					</button>
				))}
			</div>
		</div>
	);
}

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
	const refresh = async () => {
		const fresh = await request<State>(path).catch(() => undefined);
		if (fresh) setAccess({ path, state: fresh });
	};
	async function change() {
		if (!state || !agent || busy) return;
		if (
			!shared &&
			!(await confirmAction({
				title: `Share ${agent.name || "this session"} with teammates?`,
				body: "Teammates can access this session according to the default role and explicit grants, until you stop sharing.",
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
			await refresh();
		} finally {
			setBusy(false);
		}
	}
	async function setDefaultRole(defaultRole: SharingRole) {
		if (!state || !agent || busy) return;
		setBusy(true);
		try {
			await ensureSession("share");
			setAccess({
				path,
				state: await put<State>(`${path}/role`, { defaultRole }),
			});
			void toast(`Default role set to ${defaultRole}`, { tone: "success" });
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled")) {
				void toast(apiErrorText(error, "update default role"), {
					tone: "error",
				});
			}
			await refresh();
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
		defaultRole: state.defaultRole ?? ("editor" as SharingRole),
		revision: state.revision,
		busy,
		change,
		setDefaultRole,
		protect: state.canProtect ? protect : undefined,
	};
}

function ShareDialog({
	agent,
	sharing,
	onClose,
}: {
	agent: AgentRow;
	sharing: NonNullable<ReturnType<typeof useSharing>>;
	onClose: () => void;
}) {
	const base = `/agents/${encodeURIComponent(agent.id)}/sharing`;
	// `null` until a load works: a failed load must not read as "nobody".
	const [grants, setGrants] = useState<SharingGrantInfo[] | null>(null);
	const [links, setLinks] = useState<ShareLinkInfo[] | null>(null);
	const [elevations, setElevations] = useState<SessionElevationInfo[]>([]);
	const [newPrincipal, setNewPrincipal] = useState("");
	const [newGrantRole, setNewGrantRole] = useState<SharingRole>("participant");
	const [newLinkRole, setNewLinkRole] = useState<SharingRole>("viewer");
	const [newLinkMaxUses, setNewLinkMaxUses] = useState("");
	const usesInput = useRef<HTMLInputElement>(null);
	const [badUses, setBadUses] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	const [createdToken, setCreatedToken] = useState<string | null>(null);
	const [dialogBusy, setDialogBusy] = useState(false);

	const loadAll = useCallback(async () => {
		const load = <T,>(part: string, set: (items: T[]) => void) =>
			request<{ items: T[] }>(`${base}/${part}`).then(
				(res) => {
					set(res.items ?? []);
					return true;
				},
				() => false,
			);
		const loaded = await Promise.all([
			load("grants", setGrants),
			load("links", setLinks),
			load("elevations", setElevations),
		]);
		setLoadFailed(loaded.includes(false));
	}, [base]);

	useEffect(() => {
		void loadAll();
	}, [loadAll]);

	const addGrant = async () => {
		const principal = newPrincipal.trim();
		if (!principal || dialogBusy) return;
		setDialogBusy(true);
		try {
			await ensureSession("share");
			await put(`${base}/grants/${encodeURIComponent(principal)}`, {
				role: newGrantRole,
			});
			setNewPrincipal("");
			void toast(`Granted ${newGrantRole} to ${principal}`, {
				tone: "success",
			});
			await loadAll();
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled")) {
				void toast(apiErrorText(error, "add grant"), { tone: "error" });
			}
		} finally {
			setDialogBusy(false);
		}
	};

	const removeGrant = async (principal: string) => {
		if (dialogBusy) return;
		setDialogBusy(true);
		try {
			await ensureSession("share");
			await del(`${base}/grants/${encodeURIComponent(principal)}`);
			void toast(`Removed grant for ${principal}`, { tone: "success" });
			await loadAll();
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled")) {
				void toast(apiErrorText(error, "remove grant"), { tone: "error" });
			}
		} finally {
			setDialogBusy(false);
		}
	};

	const createLink = async () => {
		if (dialogBusy) return;
		// Bad text has the value "", so only the browser can tell it from empty.
		const bad = usesInput.current?.validity.valid === false;
		setBadUses(bad);
		if (bad) return;
		setDialogBusy(true);
		setCreatedToken(null);
		try {
			await ensureSession("share");
			const res = await post<{ link: ShareLinkInfo; token: string }>(
				`${base}/links`,
				{
					role: newLinkRole,
					...(newLinkMaxUses ? { maxUses: Number(newLinkMaxUses) } : {}),
				},
			);
			setCreatedToken(res.token ?? null);
			setNewLinkMaxUses("");
			void toast("Share link created", { tone: "success" });
			await loadAll();
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled")) {
				void toast(apiErrorText(error, "create share link"), { tone: "error" });
			}
		} finally {
			setDialogBusy(false);
		}
	};

	const revokeLink = async (linkId: string) => {
		if (dialogBusy) return;
		setDialogBusy(true);
		try {
			await ensureSession("share");
			await del(`${base}/links/${encodeURIComponent(linkId)}`);
			void toast("Share link revoked", { tone: "success" });
			await loadAll();
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled")) {
				void toast(apiErrorText(error, "revoke share link"), { tone: "error" });
			}
		} finally {
			setDialogBusy(false);
		}
	};

	const revokeElevation = async (elevationId: string) => {
		if (dialogBusy) return;
		setDialogBusy(true);
		try {
			await ensureSession("act");
			await post(
				`/sharing/elevations/${encodeURIComponent(elevationId)}/revoke`,
				{},
			);
			void toast("Elevation revoked", { tone: "success" });
			await loadAll();
		} catch (error) {
			if (!(error instanceof Error && error.name === "ProveCancelled")) {
				void toast(apiErrorText(error, "revoke elevation"), { tone: "error" });
			}
		} finally {
			setDialogBusy(false);
		}
	};

	return (
		<Layer
			title={`Share ${agent.name || "session"}`}
			onClose={onClose}
			className="!w-[min(560px,calc(100vw-32px))] p-5 flex flex-col gap-4 max-h-[85vh] overflow-y-auto"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<PresenceChip agentId={agent.id} />
				<button
					type="button"
					className={`ds-btn is-sm${sharing.shared ? " is-danger" : ""}`}
					disabled={sharing.busy || dialogBusy}
					onClick={() => void sharing.change()}
				>
					{sharing.shared ? "Stop sharing" : "Start sharing"}
				</button>
			</div>

			{loadFailed && (
				<ErrorState inline what="load who has access" onRetry={loadAll} />
			)}

			<ElevationRevokeBanner
				agentId={agent.id}
				elevations={elevations}
				busy={dialogBusy}
				onRevoke={(id) => void revokeElevation(id)}
			/>

			<section className="flex flex-col gap-1.5">
				<h4 className="m-0 text-[12px] font-semibold uppercase tracking-wide text-[var(--ds-text-3)]">
					Default role
				</h4>
				<div className="flex flex-wrap gap-2">
					{ROLES.map((role) => (
						<button
							key={role}
							type="button"
							aria-pressed={sharing.defaultRole === role}
							disabled={sharing.busy || dialogBusy}
							onClick={() => void sharing.setDefaultRole(role)}
							className={`ds-btn is-sm${sharing.defaultRole === role ? " is-active" : ""}`}
							title={ROLE_DESC[role]}
						>
							{role}
						</button>
					))}
				</div>
				<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
					{ROLE_DESC[sharing.defaultRole]}
				</p>
			</section>

			<section className="flex flex-col gap-2 border-t border-[var(--d-line)] pt-3">
				<h4 className="m-0 text-[12px] font-semibold uppercase tracking-wide text-[var(--ds-text-3)]">
					Per-user grants
				</h4>
				<div className="flex flex-wrap gap-2">
					<input
						type="text"
						value={newPrincipal}
						onChange={(e) => setNewPrincipal(e.target.value)}
						placeholder="user@tailnet"
						aria-label="Principal"
						className="flex-1 min-w-[140px] rounded-md border border-[var(--d-line)] bg-[var(--ds-surface-1)] px-2.5 py-1 text-[13px]"
					/>
					<Select
						aria-label="Grant role"
						value={newGrantRole}
						onChange={(e) => setNewGrantRole(e.target.value as SharingRole)}
						wrapClassName="text-[13px]"
						options={ROLES.map((r) => ({ value: r, label: r }))}
					/>
					<button
						type="button"
						className="ds-btn is-sm"
						disabled={!newPrincipal.trim() || dialogBusy}
						onClick={() => void addGrant()}
					>
						Add grant
					</button>
				</div>
				{!grants ? null : grants.length === 0 ? (
					<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
						No explicit user grants.
					</p>
				) : (
					<ul className="m-0 p-0 list-none flex flex-col gap-1">
						{grants.map((g) => (
							<li
								key={g.principal}
								className="flex items-center justify-between gap-2 rounded bg-[var(--ds-surface-2)] px-2.5 py-1.5 text-[12px]"
							>
								<span className="truncate font-medium">{g.principal}</span>
								<div className="flex items-center gap-2 shrink-0">
									<span className="rounded-full bg-[var(--ds-surface-1)] px-2 py-0.5 text-[11px]">
										{g.role}
									</span>
									<button
										type="button"
										className="ds-btn is-sm is-ghost"
										aria-label={`Remove grant for ${g.principal}`}
										disabled={dialogBusy}
										onClick={() => void removeGrant(g.principal)}
									>
										<Trash2Icon className="size-3.5" aria-hidden="true" />
									</button>
								</div>
							</li>
						))}
					</ul>
				)}
			</section>

			<section className="flex flex-col gap-2 border-t border-[var(--d-line)] pt-3">
				<h4 className="m-0 text-[12px] font-semibold uppercase tracking-wide text-[var(--ds-text-3)]">
					Share links
				</h4>
				<div className="flex flex-wrap gap-2">
					<Select
						aria-label="Share link role"
						value={newLinkRole}
						onChange={(e) => setNewLinkRole(e.target.value as SharingRole)}
						wrapClassName="text-[13px]"
						options={ROLES.map((r) => ({ value: r, label: r }))}
					/>
					<input
						ref={usesInput}
						type="number"
						min={1}
						value={newLinkMaxUses}
						aria-invalid={badUses}
						onChange={(e) => {
							setNewLinkMaxUses(e.target.value);
							setBadUses(false);
						}}
						placeholder="Max uses (optional)"
						aria-label="Max uses"
						className="w-[150px] rounded-md border border-[var(--d-line)] bg-[var(--ds-surface-1)] px-2.5 py-1 text-[13px]"
					/>
					<button
						type="button"
						className="ds-btn is-sm"
						disabled={dialogBusy}
						onClick={() => void createLink()}
					>
						<Link2Icon className="size-3.5" aria-hidden="true" />
						Create link
					</button>
				</div>

				{badUses && (
					<p className="ds-alert m-0" role="alert">
						Max uses must be a whole number of 1 or more. Leave it empty for no
						limit.
					</p>
				)}

				{createdToken && (
					<div
						role="alert"
						className="ds-banner flex-col items-stretch text-xs"
					>
						<div className="font-medium">
							Copy this token now — it is shown only once:
						</div>
						<div className="mt-1 flex items-center gap-2">
							<code className="flex-1 truncate rounded bg-[var(--ds-surface-1)] px-2 py-1 font-mono text-[11px]">
								{createdToken}
							</code>
							<button
								type="button"
								className="ds-btn is-sm"
								onClick={() => {
									void copyText(createdToken).then((ok) => {
										if (ok) void toast("Token copied", { tone: "success" });
									});
								}}
							>
								<CopyIcon className="size-3.5" aria-hidden="true" />
								Copy
							</button>
						</div>
					</div>
				)}

				{!links ? null : links.length === 0 ? (
					<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
						No share links created.
					</p>
				) : (
					<ul className="m-0 p-0 list-none flex flex-col gap-1">
						{links.map((l) => (
							<li
								key={l.id}
								className="flex items-center justify-between gap-2 rounded bg-[var(--ds-surface-2)] px-2.5 py-1.5 text-[12px]"
							>
								<div className="min-w-0">
									<span className="font-mono">{l.id.slice(0, 10)}</span>
									<span className="ml-2 text-[var(--ds-text-3)]">
										{l.role} · {l.uses}
										{l.maxUses ? `/${l.maxUses}` : ""} uses
										{l.revokedAt ? " · revoked" : ""}
									</span>
								</div>
								{!l.revokedAt && (
									<button
										type="button"
										className="ds-btn is-sm is-danger shrink-0"
										disabled={dialogBusy}
										onClick={() => void revokeLink(l.id)}
									>
										Revoke
									</button>
								)}
							</li>
						))}
					</ul>
				)}
			</section>
		</Layer>
	);
}

export default function Share({ agent }: { agent: AgentRow }) {
	const sharing = useSharing(agent);
	const [open, setOpen] = useState(false);
	return (
		sharing && (
			<>
				{sharing.shared && <PresenceChip agentId={agent.id} />}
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
							? "Manage roles, grants, share links, and active elevations"
							: "Share session with teammates"
					}
					disabled={sharing.busy}
					onClick={() => {
						if (sharing.shared) setOpen(true);
						else void sharing.change();
					}}
				>
					{sharing.shared ? `Shared (${sharing.defaultRole})` : "Share session"}
				</button>
				{open && (
					<ShareDialog
						agent={agent}
						sharing={sharing}
						onClose={() => setOpen(false)}
					/>
				)}
			</>
		)
	);
}
