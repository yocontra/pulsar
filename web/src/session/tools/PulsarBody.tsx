import { ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";
import {
	answeredId,
	errorMessage,
	identityChange,
	type PulsarAgent,
	type PulsarMessage,
	type PulsarTool,
	parseAgents,
	parseIdentity,
	parseMessages,
	parseSend,
	parseWait,
	pulsarTool,
	type Receipt,
	recipients,
	respondState,
	resultBody,
	sentText,
} from "../../../../src/transcripts/pulsar.ts";
import { AgentAvatar } from "../../ds/ui/agent-avatar.tsx";
import { sentence } from "../../lib/format.ts";
import { hrefFor } from "../../lib/hash.ts";
import { MessageResponse } from "../../render/message.tsx";
import { Args, type BodyProps, Result, StateNote } from "./bodies.tsx";
import { useKnownMessage } from "./pulsar-messages.ts";

const rec = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};

const META = "text-muted-foreground text-[length:var(--ds-text-footnote)]";
const LIST =
	"list-none m-0 px-0.5 flex flex-col gap-1 [&_li]:flex [&_li]:items-center [&_li]:gap-2 [&_li]:min-w-0";
const QUOTE_HEAD = "flex flex-wrap items-center gap-2";

function AgentLink({ agent }: { agent: PulsarAgent }) {
	const [gone, setGone] = useState(false);
	const inner = (
		<>
			{agent.harness && <AgentAvatar harness={agent.harness} size="xs" />}
			<span className="ds-pulsar-chip-name">{agent.name}</span>
		</>
	);
	if (agent.id) {
		const id = agent.id;
		return (
			<a
				className="ds-pulsar-chip is-link"
				href={hrefFor({ view: "agent", id })}
				data-agent-id={id}
				title={`Open ${agent.name}`}
				onClick={(e) => {
					if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
					e.preventDefault();
					void import("./pulsar-open.ts").then((m) =>
						m.openAgent({ id, name: agent.name }),
					);
				}}
			>
				{inner}
			</a>
		);
	}
	return (
		<button
			type="button"
			className="ds-pulsar-chip is-link"
			data-agent-name={agent.name}
			disabled={gone}
			title={gone ? `${agent.name} is not running now` : `Open ${agent.name}`}
			onClick={async () => {
				const { openAgent } = await import("./pulsar-open.ts");
				if (!(await openAgent({ name: agent.name }))) setGone(true);
			}}
		>
			{inner}
		</button>
	);
}

function MessageId({ id }: { id: string }) {
	const target = () =>
		document.querySelector<HTMLElement>(`[data-pulsar-id="${CSS.escape(id)}"]`);
	const [here, setHere] = useState(false);
	useEffect(() => setHere(!!target()), [id]);
	if (!here) return null;
	return (
		<button
			type="button"
			className="ds-pulsar-id"
			title={`Show message ${id} in the conversation`}
			onClick={() =>
				target()?.scrollIntoView({ block: "center", behavior: "smooth" })
			}
		>
			Show
		</button>
	);
}

function Bubble({
	from,
	body,
	meta,
}: {
	from: PulsarAgent;
	body: string;
	meta?: string;
}) {
	return (
		<div className="ds-pulsar-msg">
			<div className={QUOTE_HEAD}>
				<AgentLink agent={from} />
				{meta && <span className={META}>{meta}</span>}
			</div>
			{body.trim() && (
				<div className="ds-pulsar-msg-body">
					<MessageResponse>{body}</MessageResponse>
				</div>
			)}
		</div>
	);
}

function Receipts({ receipts }: { receipts: Receipt[] }) {
	if (!receipts.length) return null;
	return (
		<ul className={LIST} aria-label="Delivery">
			{receipts.map((r, i) => (
				<li key={i}>
					<AgentLink agent={{ name: r.name }} />
					<span className={`ds-pulsar-state s-${r.state}`}>
						{sentence(r.state)}
					</span>
					{r.detail && <span className={META}>{r.detail}</span>}
				</li>
			))}
		</ul>
	);
}

function Sent({ text }: { text: string }) {
	if (!text.trim()) return null;
	return (
		<div className="ds-sent ds-pulsar-sent px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-peer-soft)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--ds-peer)_22%,transparent)]">
			<MessageResponse>{text}</MessageResponse>
		</div>
	);
}

function SendView(p: BodyProps & { tool: PulsarTool }) {
	const a = rec(p.input);
	const to = recipients(typeof a.to === "string" ? a.to : "");
	const awaits = p.tool === "ask" || a.await_reply === true;
	const out = p.done && !p.isError ? parseSend(p.output) : null;
	const agents = p.isError ? [] : to.filter((r) => r.agent);
	return (
		<>
			{(agents.length > 0 || (awaits && !p.done)) && (
				<div className="flex flex-wrap items-center gap-1.5 px-0.5">
					{agents.length > 0 && <span className={META}>Open</span>}
					{agents.map((r, i) => (
						<AgentLink key={i} agent={{ name: r.agent! }} />
					))}
					{awaits && !p.done && (
						<span className={META}>Waiting for a reply</span>
					)}
				</div>
			)}
			<Sent text={sentText(p.tool, p.input)} />
			{out?.reply && (
				<Bubble
					from={{ name: out.reply.from }}
					body={out.reply.body}
					meta="replied"
				/>
			)}
			{out?.timedOut && (
				<p className="ds-tool-note">
					Late replies reach the agent as regular messages.
				</p>
			)}
			{out?.terminal && (
				<p className="ds-tool-note">
					{
						{
							declined: "The recipient declined it.",
							refused: "The message was refused.",
							"done without a reply":
								"The recipient marked it done without a reply.",
							withdrawn: "The operator withdrew it.",
							unconfirmed: "Pulsar could not confirm delivery.",
							"given up": "Pulsar gave up delivering it.",
						}[out.terminal]
					}
				</p>
			)}
			{out && <Receipts receipts={out.receipts} />}
		</>
	);
}

function RespondView(p: BodyProps & { tool: PulsarTool }) {
	const id = answeredId(p.input);
	const known = useKnownMessage(id || undefined);
	const s = respondState(p.tool, p.input);
	const out = p.done && !p.isError ? parseSend(p.output) : null;
	const note = p.done && !p.isError ? respondNote(s, rec(p.input)) : "";
	return (
		<>
			{id && (
				<blockquote className="ds-pulsar-quote">
					{known ? (
						<>
							<span className={QUOTE_HEAD}>
								{known.operator ? (
									<span className="ds-pulsar-chip">
										<span className="ds-pulsar-chip-name">{known.from}</span>
									</span>
								) : (
									<AgentLink
										agent={{
											name: known.from,
											...(known.harness ? { harness: known.harness } : {}),
										}}
									/>
								)}
								<MessageId id={id} />
							</span>
							<span className="text-[var(--ds-text-2)] truncate">
								{known.text.trim().split("\n")[0]}
							</span>
						</>
					) : (
						<span className={QUOTE_HEAD}>
							<span className={META}>In answer to a message</span>
							<MessageId id={id} />
						</span>
					)}
				</blockquote>
			)}
			<Sent text={sentText(p.tool, p.input)} />
			{s === "reply" && out ? (
				<Receipts receipts={out.receipts} />
			) : note ? (
				<p className="ds-tool-note">{note}</p>
			) : null}
		</>
	);
}

const respondNote = (
	s: ReturnType<typeof respondState>,
	input: Record<string, unknown>,
): string =>
	({
		working: "The sender sees it's being worked on.",
		done: "The sender sees it's done.",
		declined:
			input.retry === true
				? "The sender sees it was declined for now and can ask again later."
				: "The sender sees it was declined.",
	})[s as "working" | "done" | "declined"] ?? "";

function MessageList({ messages }: { messages: PulsarMessage[] }) {
	return (
		<div className="flex flex-col gap-2">
			{messages.map((m) => (
				<Bubble
					key={m.id}
					from={m.from}
					body={m.body}
					meta={[
						m.ago,
						m.priority,
						m.wantsReply ? "wants a reply" : "",
						m.replyTo ? "a reply" : "",
					]
						.filter(Boolean)
						.join(" · ")}
				/>
			))}
		</div>
	);
}

function WaitView(p: BodyProps) {
	if (!p.done) return <p className="ds-tool-note">Waiting…</p>;
	if (p.isError) return null;
	const w = parseWait(p.output);
	if (w.message) return <MessageList messages={[w.message]} />;
	if (w.receipts?.length) return <Receipts receipts={w.receipts} />;
	return (
		<p className="ds-tool-note">
			{w.timedOut
				? "Nothing happened in time."
				: w.idle
					? `${w.idle} finished its turn.`
					: w.event}
		</p>
	);
}

const FIRST = 8;

function statusWord(status: string): string {
	const words: Record<string, string> = {
		busy: "Working",
		idle: "Idle",
		unknown: "Status unknown",
		gone: "Offline",
		offline: "Offline",
		"needs-you": "Needs you",
	};
	return words[status] ?? sentence(status);
}

function AgentsView(p: BodyProps) {
	const [all, setAll] = useState(false);
	if (!p.done) return null;
	const r = parseAgents(p.output);
	if (r.empty) return <p className="ds-tool-note">{r.empty}</p>;
	const shown = all ? r.agents : r.agents.slice(0, FIRST);
	const hidden = r.total - shown.length;
	return (
		<>
			<ul className={LIST}>
				{shown.map((a, i) => (
					<li key={a.id ?? i}>
						<AgentLink agent={a} />
						{a.status && <span className={META}>{statusWord(a.status)}</span>}
						{a.activity && (
							<span className="min-w-0 truncate text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)]">
								{a.activity}
							</span>
						)}
					</li>
				))}
			</ul>
			{hidden > 0 &&
				(!all && r.agents.length > shown.length ? (
					<button
						type="button"
						className="ds-pulsar-more is-button"
						onClick={() => setAll(true)}
					>
						+{hidden} more
					</button>
				) : (
					<p className="ds-tool-note">
						+{hidden} more not in the result shown to the agent.
					</p>
				))}
		</>
	);
}

function InboxView(p: BodyProps) {
	if (!p.done || p.isError) return null;
	const msgs = parseMessages(resultBody(p.output));
	if (!msgs.length)
		return (
			<p className="ds-tool-note">{resultBody(p.output).split("\n")[0]}</p>
		);
	return <MessageList messages={msgs} />;
}

function IdentityView(p: BodyProps & { tool: PulsarTool }) {
	const c = identityChange(p.input);
	const me = p.done && !p.isError ? parseIdentity(p.output) : null;
	const tags = me?.tags.length ? me.tags : c.tagsAdd;
	return (
		<>
			{c.activity === undefined && me?.activity && (
				<p className="ds-tool-desc">{me.activity}</p>
			)}
			{tags.some((t) => !c.tagsAdd.includes(t)) && (
				<ul className="ds-chips" aria-label="Tags">
					{tags.map((t) => (
						<li
							key={t}
							className={c.tagsAdd.includes(t) ? "is-new" : undefined}
						>
							{t}
						</li>
					))}
				</ul>
			)}
			{c.tagsRemove.length > 0 && (
				<p className="ds-tool-note">Removed: {c.tagsRemove.join(", ")}</p>
			)}
			{me?.name && (
				<p className="ds-tool-note">
					{me.name}
					{me.unread ? ` · ${me.unread} unread` : ""}
				</p>
			)}
		</>
	);
}

const VIEWS: Partial<
	Record<PulsarTool, React.FC<BodyProps & { tool: PulsarTool }>>
> = {
	send: SendView,
	ask: SendView,
	respond: RespondView,
	reply: RespondView,
	ack: RespondView,
	done: RespondView,
	nack: RespondView,
	wait: WaitView,
	list_agents: AgentsView,
	who: AgentsView,
	inbox: InboxView,
	history: InboxView,
	set_identity: IdentityView,
	whoami: IdentityView,
};

export default function PulsarBody(p: BodyProps) {
	const tool = pulsarTool(p.name);
	const [open, setOpen] = useState(false);
	if (!tool) return null;
	const failed = p.isError && p.done;
	return (
		<div className="ds-pulsar">
			{p.detail?.denied || p.detail?.interrupted ? (
				<StateNote {...p} />
			) : (
				(() => {
					const View = VIEWS[tool];
					return (
						<>
							{View && <View {...p} tool={tool} />}
							{failed && p.output.trim() && (
								<p className="ds-pulsar-error" role="alert">
									{errorMessage(p.output)}
								</p>
							)}
						</>
					);
				})()
			)}
			<button
				type="button"
				className="ds-pulsar-details"
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
			>
				<ChevronRightIcon aria-hidden="true" />
				{open ? "Hide details" : "Show details"}
			</button>
			{open && (
				<div className="ds-pulsar-raw flex flex-col gap-2.5">
					<Args input={p.input} />
					<Result {...p} isError={false} />
				</div>
			)}
		</div>
	);
}
