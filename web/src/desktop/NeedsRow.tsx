import {
	ChevronRightIcon,
	ClipboardListIcon,
	MessageCircleQuestionIcon,
	ShieldIcon,
	SquareTerminalIcon,
} from "lucide-react";
import type { AttentionItem } from "../api/types.ts";
import { attentionAction, attentionType } from "../approval/attention.ts";
import { openAttention } from "../approval/focus.ts";
import { requestDetail } from "../approval/requestText.ts";
import { terminalTitle, terminalWhy } from "../approval/terminal.ts";
import { useNow } from "../data/clock.ts";
import { age, fullDate } from "../lib/format.ts";
import { visible } from "../lib/visible.ts";
import { AgentEmblem } from "../mobile/AgentEmblem.tsx";

// The command or path as plain text. Control characters show as marks, so a
// hidden character in a request cannot pass unseen.
function Detail({ text }: { text: string }) {
	return (
		<code className="d-req-cmd">
			{visible(text).map((p, i) =>
				p.mark === "space" ? (
					" "
				) : p.mark ? (
					<span key={i} className="d-req-mark">
						{p.text}
					</span>
				) : (
					p.text
				),
			)}
		</code>
	);
}

/** One request: agent, tool, the command or path, and its age. */
export function NeedsRow({ item }: { item: AttentionItem }) {
	const now = useNow();
	const a = item.agent;
	const type = attentionType(item);
	const terminal = type === "terminal";
	const permission = type === "permission";
	const why = terminal ? terminalWhy(item) : null;
	const detail = permission ? requestDetail(item) : null;
	const tool = item.approval?.tool ?? "Permission";
	const ActionIcon = permission
		? ShieldIcon
		: terminal
			? SquareTerminalIcon
			: type === "plan"
				? ClipboardListIcon
				: MessageCircleQuestionIcon;
	const facts = terminal
		? `${terminalTitle(a.machine)}${why ? `. ${why}` : ""}`
		: permission
			? `${tool}, ${a.machine}, ${detail ?? item.title}`
			: `${attentionAction(item)}, ${a.machine}, ${item.title}`;
	return (
		<li>
			<button
				type="button"
				className="d-card-row attn"
				onClick={() => void openAttention(item)}
				aria-label={`${a.name}, ${facts}, ${age(item.createdAt)} ago`}
			>
				<span className="relative flex-none inline-flex">
					<span
						className="ds-avatar ds-avatar--list cw-emblem-avatar"
						aria-hidden="true"
					>
						<AgentEmblem id={a.id} mood="waiting" size="sm" />
					</span>
					<span
						className="absolute -right-1 -bottom-1 grid place-items-center size-[18px] rounded-full bg-[var(--cw-blue)] text-white shadow-[0_0_0_2px_var(--d-raised)] [&>svg]:size-[11px] [&>svg]:stroke-[2.4]"
						aria-hidden="true"
					>
						<ActionIcon />
					</span>
				</span>
				<span className="d-card-text">
					<span className="d-card-title">{a.name}</span>
					<span className="d-card-sub d-req">
						{terminal ? (
							<span className="d-req-text">{facts}</span>
						) : permission ? (
							<>
								<span className="d-req-tool">{tool}</span>
								<span className="d-dot-sep" aria-hidden="true" />
								<span className="d-req-where">{a.machine}</span>
								<span className="d-dot-sep" aria-hidden="true" />
								{detail ? (
									<Detail text={detail} />
								) : (
									<span className="d-req-text">{item.title}</span>
								)}
							</>
						) : (
							<>
								<span className="d-req-tool">{attentionAction(item)}</span>
								<span className="d-dot-sep" aria-hidden="true" />
								<span className="d-req-where">{a.machine}</span>
								<span className="d-dot-sep" aria-hidden="true" />
								<span className="d-req-text">{item.title}</span>
							</>
						)}
					</span>
				</span>
				<span className="d-card-age" title={fullDate(item.createdAt)}>
					{age(item.createdAt, now)}
				</span>
				<ChevronRightIcon className="d-card-chev" aria-hidden="true" />
			</button>
		</li>
	);
}
