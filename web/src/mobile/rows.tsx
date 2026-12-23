import {
	ChevronRightIcon,
	FolderIcon,
	MonitorIcon,
	PinIcon,
	WifiOffIcon,
} from "lucide-react";
import { memo, type ReactNode } from "react";
import type { AgentRow, Link, TreeNode } from "../api/types.ts";
import { AgentAvatar, harnessName } from "../components/ui/agent-avatar.tsx";
import {
	AgentStatus as DsAgentStatus,
	NeedsBadge as DsNeedsBadge,
} from "../components/ui/status.tsx";
import { issueOf } from "../features/issues/open.ts";
import { activityLine, heldFor, num, rollupOf } from "../lib/format.ts";
import { observer } from "../lib/signals.ts";
import { now } from "./clock.ts";
import "./text-size.ts";

type Kind = "agent" | "group" | "needs" | "plain";

export const RowShell = memo(function RowShell({
	kind,
	depth = 0,
	lead,
	title,
	sub,
	trail,
	sk,
}: {
	kind: Kind;
	depth?: number;
	lead?: ReactNode;
	title: ReactNode;
	sub?: ReactNode;
	trail?: ReactNode;
	sk?: { title: number; sub?: number; trail?: number };
}) {
	const two = kind === "agent" || kind === "needs";
	const trailBox = (trail || sk?.trail) && (
		<span className="p-trail" data-sk="trail">
			{sk?.trail ? <Bar w={sk.trail} /> : trail}
		</span>
	);
	const titleBox = (
		<span className="p-title" data-sk="title">
			{sk ? <Bar w={sk.title} /> : title}
		</span>
	);
	return (
		<div className={`p-row is-${kind}`} data-depth={depth || undefined}>
			{lead !== undefined && (
				<span className="p-lead" data-sk="lead">
					{lead}
				</span>
			)}
			<span className="p-text">
				{two ? (
					<span className="p-line1">
						{titleBox}
						{trailBox}
					</span>
				) : (
					titleBox
				)}
				{two && (
					<span className="p-sub" data-sk="sub">
						{sk ? <Bar w={sk.sub ?? 60} /> : sub}
					</span>
				)}
			</span>
			{!two && trailBox}
		</div>
	);
});

export function Bar({ w }: { w: number }) {
	return (
		<span
			className="p-sk p-sk-line"
			aria-hidden="true"
			style={{ width: w > 100 ? `${w}px` : `${w}%` }}
		/>
	);
}

export const Avatar = memo(function Avatar({ harness }: { harness: string }) {
	return (
		<AgentAvatar harness={harness} size="list" label={harnessName(harness)} />
	);
});

export { harnessName };

export const AgentStatus = memo(
	observer(function AgentStatus({
		a,
		reason = false,
		short = false,
	}: {
		a: AgentRow;
		reason?: boolean;
		short?: boolean;
	}) {
		return (
			<DsAgentStatus
				short={short}
				state={a.state}
				since={a.stateSince}
				needsReason={reason ? a.needsYou?.reason : undefined}
				lastSession={a.sessionFrom === "folder"}
				now={now.value}
				className="p-state"
			/>
		);
	}),
);

export function statusText(a: AgentRow): string {
	switch (a.state) {
		case "needs-you":
			return "needs you";
		case "busy":
			return "working";
		case "unknown":
			return "status unknown";
		case "idle": {
			const held = heldFor(a.stateSince);
			return held ? `idle for ${held}` : "idle";
		}
		default:
			return "offline";
	}
}

export function linkWord(link: Link | null): string | null {
	switch (link) {
		case "asleep":
			return "Asleep";
		case "daemon-down":
			return "Offline";
		case "upgrade":
			return "Update Pulsar";
		default:
			return null;
	}
}

export const NeedsBadge = memo(function NeedsBadge({
	n,
	label,
}: {
	n: number;
	label?: string;
}) {
	return (
		<DsNeedsBadge
			count={n}
			label={label ?? `${num(n)} ${n === 1 ? "needs" : "need"} you`}
		/>
	);
});

function IssueSub({ a, text }: { a: AgentRow; text: string }) {
	const issue = issueOf(a);
	if (!issue) return text;
	return (
		<>
			<span className="p-issue">#{issue}</span>
			{text}
		</>
	);
}

export const AgentRowView = memo(function AgentRowView({
	a,
	depth = 0,
	withPlace = false,
}: {
	a: AgentRow;
	depth?: number;
	withPlace?: boolean;
}) {
	return (
		<RowShell
			kind="agent"
			depth={depth}
			lead={<Avatar harness={a.harness} />}
			title={a.name}
			sub={<IssueSub a={a} text={activityLine(a, withPlace)} />}
			trail={<AgentStatus a={a} />}
		/>
	);
});

export const GroupRowView = memo(function GroupRowView({
	needsBadge,
	n,
	depth = 0,
}: {
	n: TreeNode;
	needsBadge: number;
	depth?: number;
}) {
	const r = rollupOf(n);
	const machine = n.kind === "machine";
	const word = machine ? linkWord(n.link) : null;
	const allOffline = machine && r.agents > 0 && r.offline === r.agents;
	return (
		<RowShell
			kind="group"
			depth={depth}
			lead={
				<span
					className={`p-icon ${machine ? (word || allOffline ? "is-offline" : "is-machine") : "is-project"}`}
					aria-hidden="true"
				>
					{machine ? word ? <WifiOffIcon /> : <MonitorIcon /> : <FolderIcon />}
				</span>
			}
			title={n.label}
			trail={
				<>
					{word && <span className="p-quiet">{word}</span>}
					<NeedsBadge n={needsBadge} />
					<span className="p-disclose" aria-hidden="true">
						<ChevronRightIcon />
					</span>
				</>
			}
		/>
	);
});

export const PinRowView = memo(function PinRowView({
	label,
	agent,
}: {
	label: string;
	agent: AgentRow | null;
}) {
	if (agent) return <AgentRowView a={agent} withPlace />;
	return (
		<RowShell
			kind="group"
			lead={
				<span className="p-icon is-pin" aria-hidden="true">
					<PinIcon />
				</span>
			}
			title={label}
		/>
	);
});
