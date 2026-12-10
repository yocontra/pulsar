import { BookmarkIcon, CopyIcon, LinkIcon } from "lucide-react";
import {
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { AgentRow, TerminalMode } from "../../api/types.ts";
import { focusPrompt } from "../../approval/focus.ts";
import {
	ChangesSplit,
	ChangesToggle,
	useChangesPanel,
} from "../../changes/ChangesSplit.tsx";
import { ChangesCursor } from "../../changes/data.ts";
import {
	useAgent,
	useApprovalItem,
	useSubagent,
	useSubagents,
} from "../../data/index.ts";
import { CopyButton, type MessageAction } from "../../ds/conversation.ts";
import { openHandoff } from "../../features/handoff/model.ts";
import { copyText } from "../../lib/clipboard.ts";
import { turnLink } from "../../lib/hash.ts";
import { lazy as lazyChunk } from "../../lib/lazy.tsx";
import { route } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import {
	activePaneId,
	splitPanes,
	terminalDrawer,
	toggleTerminalDrawer,
} from "../../lib/splits.ts";
import { can, findAgent } from "../../lib/store.ts";
import { orderSubagents, subagentsLabel } from "../../lib/subagents.ts";
import { messageAt } from "../../session/message-action.ts";
import SessionView from "../../session/SessionView.tsx";
import { SubagentView } from "../../session/SubagentView.tsx";
import { SubagentTreeRow } from "../SubagentRows.tsx";
import { DesktopSessionHeader } from "./SessionHeader.tsx";

const AgentControlPanels = lazy(
	() => import("../../features/control/AgentControlPanels.tsx"),
);

const TerminalDrawer = lazyChunk<{
	agentId: string;
	mode: TerminalMode;
	nonce: number;
}>(() => import("../../features/terminal/TerminalDrawer.tsx"));

/**
 * The desktop agent screen: its own chrome (header with live status and
 * Stop) around the shared conversation (with any prompt card inline) and
 * composer (session/SessionView.tsx, which the phone wraps in its own
 * chrome). Route `#/a/<id>`, or `#/approval/<id>` with the prompt card focused.
 */
function SessionDesktopImpl({
	id,
	approval,
	changes,
}: {
	id: string;
	approval?: boolean;
	/** `#/changes/<id>`: the changes panel open (on this file). */
	changes?: { file: string | null };
}) {
	const agent = useAgent(id).data ?? findAgent(id);
	const panel = useChangesPanel(id, !!changes);
	const savedChildren =
		agent?.archived && subagentsLabel(agent.subagents, true);
	// `#/approval/<id>` (Needs You, a push, a badge): the conversation, with
	// its inline prompt card in view and focused.
	const att = useApprovalItem(id);
	const pending = att?.approval?.state === "pending";
	useEffect(() => {
		if (approval && pending) focusPrompt(id, route.peek());
	}, [approval, id, pending]);
	const sessionRef = useRef<HTMLDivElement>(null);
	const [paneId, setPaneId] = useState<string | null>(null);
	const paneCount = splitPanes.value.length;
	useLayoutEffect(() => {
		setPaneId(
			sessionRef.current
				?.closest("[data-pane-id]")
				?.getAttribute("data-pane-id") ?? null,
		);
	}, [paneCount]);
	const isLiveAgent = Boolean(
		agent && !agent.archived && !id.includes("/sub:"),
	);
	useEffect(() => {
		if (!isLiveAgent) return;
		const onKey = (e: KeyboardEvent) => {
			if (
				e.ctrlKey &&
				!e.metaKey &&
				!e.altKey &&
				!e.shiftKey &&
				(e.key === "`" || e.code === "Backquote")
			) {
				if (
					splitPanes.peek().length > 1 &&
					paneId &&
					paneId !== activePaneId.peek()
				)
					return;
				e.preventDefault();
				toggleTerminalDrawer(id, undefined, paneId);
			}
		};
		addEventListener("keydown", onKey);
		return () => removeEventListener("keydown", onKey);
	}, [id, isLiveAgent, paneId]);
	const td = terminalDrawer.value;
	const showTerminal = Boolean(
		isLiveAgent &&
			td &&
			td.agentId === id &&
			(paneCount <= 1 || !td.paneId || td.paneId === paneId),
	);
	return (
		<DesktopConversation key={id} id={id} agent={agent} rootRef={sessionRef}>
			{(messageActions) => (
				<>
					<DesktopSessionHeader
						agent={agent}
						extra={panel.available ? <ChangesToggle {...panel} /> : null}
					/>
					{savedChildren && (
						<SavedChildren key={id} id={id} label={savedChildren} />
					)}
					<ChangesSplit
						id={id}
						open={panel.open}
						canToggle={panel.available || !!changes}
						setOpen={panel.setOpen}
						file={changes?.file ?? null}
					>
						<SessionView
							id={id}
							mobile={false}
							messageActions={messageActions}
						/>
					</ChangesSplit>
					{showTerminal && td && (
						<TerminalDrawer agentId={id} mode={td.mode} nonce={td.nonce} />
					)}
				</>
			)}
		</DesktopConversation>
	);
}

function SavedChildren({ id, label }: { id: string; label: string }) {
	const [open, setOpen] = useState(false);
	const children = useSubagents(id, open);
	return (
		<details
			className="d-saved-children"
			data-subs-section={id}
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary>{label}</summary>
			{open &&
				(children.data ? (
					orderSubagents(children.data.items).map(({ sub, level }) => (
						<SubagentTreeRow
							key={sub.id}
							row={{ t: "sub", sub, key: sub.id, depth: level }}
							focused={false}
							current={false}
						/>
					))
				) : children.isError ? (
					<button type="button" onClick={() => void children.refetch()}>
						Retry loading subagents
					</button>
				) : (
					<span role="status">Loading subagents…</span>
				))}
		</details>
	);
}

function DesktopConversation({
	id,
	agent,
	rootRef,
	children,
}: {
	id: string;
	agent?: AgentRow | null;
	rootRef?: React.RefObject<HTMLDivElement | null>;
	children: (actions: (message: MessageAction) => ReactNode) => ReactNode;
}) {
	const [checkpointsOpen, setCheckpointsOpen] = useState(false);
	const canCheckpoints = Boolean(
		agent && !agent.archived && !id.includes("/sub:") && agent.cwd,
	);
	// Stable: the transcript memoizes on it.
	const messageActions = useCallback(
		(m: MessageAction) => {
			return m.kind === "assistant" ? (
				<>
					<CopyButton text={m.text} label="Copy message" />
					<CopyButton
						text={turnLink(id, m.eventId)}
						label="Copy message link"
						icon={<LinkIcon aria-hidden="true" />}
					/>
					{can("send") &&
						!id.includes("/sub:") &&
						!m.eventId.startsWith("local:") && (
							<button
								type="button"
								className="d-btn ghost sm"
								onClick={() => openHandoff(id, m.eventId)}
							>
								Hand off this turn
							</button>
						)}
					{canCheckpoints && !m.eventId.startsWith("local:") && (
						<button
							type="button"
							className="d-btn ghost sm"
							title="Checkpoints & rewind"
							onClick={() => setCheckpointsOpen(true)}
						>
							Checkpoints
						</button>
					)}
				</>
			) : null;
		},
		[id, canCheckpoints],
	);
	const [menu, setMenu] = useState<{
		x: number;
		y: number;
		message: MessageAction;
	} | null>(null);
	const localRootRef = useRef<HTMLDivElement | null>(null);
	const setRootRef = useCallback(
		(el: HTMLDivElement | null) => {
			localRootRef.current = el;
			if (rootRef) rootRef.current = el;
		},
		[rootRef],
	);
	useEffect(() => {
		const el = localRootRef.current;
		if (!el) return;
		const onCtx = (e: MouseEvent) => {
			// Leave the browser's menu for selected text and links.
			if (
				window.getSelection()?.toString() ||
				(e.target as HTMLElement).closest("a")
			)
				return;
			const message = messageAt(e.target)?.message;
			if (!message) return;
			e.preventDefault();
			setMenu({ x: e.clientX, y: e.clientY, message });
		};
		el.addEventListener("contextmenu", onCtx);
		return () => el.removeEventListener("contextmenu", onCtx);
	}, []);
	useEffect(() => {
		if (!menu) return;
		const close = () => setMenu(null);
		const key = (e: KeyboardEvent) => e.key === "Escape" && close();
		addEventListener("click", close);
		addEventListener("blur", close);
		addEventListener("keydown", key);
		return () => {
			removeEventListener("click", close);
			removeEventListener("blur", close);
			removeEventListener("keydown", key);
		};
	}, [menu]);
	return (
		<div className="d-session" ref={setRootRef}>
			{children(messageActions)}
			{menu && (
				<div
					className="context-menu d-menu"
					role="menu"
					style={{ left: menu.x, top: menu.y }}
				>
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							void copyText(menu.message.text, "Copied");
							setMenu(null);
						}}
					>
						<CopyIcon aria-hidden="true" />
						Copy message
					</button>
					{canCheckpoints && !menu.message.eventId.startsWith("local:") && (
						<button
							type="button"
							role="menuitem"
							onClick={() => {
								setMenu(null);
								setCheckpointsOpen(true);
							}}
						>
							<BookmarkIcon aria-hidden="true" />
							Checkpoints
						</button>
					)}
				</div>
			)}
			{checkpointsOpen && agent && (
				<Suspense fallback={null}>
					<AgentControlPanels
						agent={agent}
						mode="checkpoints"
						onClose={() => setCheckpointsOpen(false)}
					/>
				</Suspense>
			)}
		</div>
	);
}

export default observer(SessionDesktopImpl);

/** The subagent page lives in this chunk too (DesktopLayout loads it from here). */
export const SubagentDesktop = observer(function SubagentDesktop({
	id,
	changes,
}: {
	id: string;
	changes?: { file: string | null; cursor?: string };
}) {
	const child = useSubagent(id).data;
	const supported = !!child?.canReadChanges;
	const panel = useChangesPanel(supported ? id : "", supported && !!changes);
	return (
		<DesktopConversation key={id} id={id}>
			{(messageActions) => (
				<ChangesCursor.Provider value={changes?.cursor}>
					<ChangesSplit
						id={id}
						open={supported && panel.open}
						canToggle={panel.available}
						setOpen={panel.setOpen}
						file={changes?.file}
					>
						<SubagentView
							id={id}
							mobile={false}
							messageActions={messageActions}
							extra={panel.available ? <ChangesToggle {...panel} /> : null}
						/>
					</ChangesSplit>
				</ChangesCursor.Provider>
			)}
		</DesktopConversation>
	);
});
/** The operator's prompts (no conversation): see PromptDialog.tsx. */
export { PromptDialog } from "./PromptDialog.tsx";
