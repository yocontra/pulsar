/**
 * Broadcast: say who, see who, write, send; then watch it land.
 *
 * The audience reads as a sentence ("Send to Claude Code agents in apparish
 * on studio or desk"), each part a token you can edit or remove, with the
 * exact selector one click away. Below it the audience map: one card per
 * machine with its agents as harness avatars, each carrying a wake glyph
 * (wakes now, to the inbox, held), and the counts in words. The composer
 * sits at the bottom with the 3-way priority. After sending, the same map
 * becomes the results board: avatars light up as receipts arrive.
 *
 * Server semantics are unchanged: the selector, the dry run's resolve token
 * at send, the confirmation for big sends (one click), Prove Human through
 * the send path. Lazy-loaded (route chunk).
 */

import { PlusIcon, SearchIcon, SendIcon, XIcon } from "lucide-react";
import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { receiptLabel } from "../../../src/receipt-label.ts";
import { ApiError, api, ProveCancelled } from "../api/client.ts";
import type {
	AgentRow,
	AgentsPage,
	Facet,
	FacetKey,
	Priority,
	SendRequest,
	SendResult,
} from "../api/types.ts";
import { CloseX } from "../components/CloseX.tsx";
import {
	DeepLinkBanner,
	PRIORITY_HINT,
	PriorityPicker,
	Receipts,
	resendFollowUp,
	SendConfirm,
	SendError,
} from "../components/Composer.tsx";
import { preflightSend } from "../components/composer/ConfirmDialog.tsx";
import { Layer } from "../components/desktop/Layer.tsx";
import { useReceipts } from "../data/hooks.ts";
import { newClientId, sendMessage } from "../data/mutations.ts";
import { AgentAvatar, harnessName } from "../ds/index.ts";
import { subscribeDeepLink } from "../lib/deeplink.ts";
import {
	num,
	plural,
	RECEIPT_WORDS,
	shortModel,
	wakeFor,
} from "../lib/format.ts";
import { useInFlight } from "../lib/inflight.ts";
import { back, hrefFor, navigate, type Route } from "../lib/router.ts";
import {
	addTerm,
	has,
	isAll,
	parse,
	type Query,
	serialize,
	toggle,
} from "../lib/selector.ts";
import { observer } from "../lib/signals.ts";
import { readJsonStorage, writeJsonStorage } from "../lib/storage.ts";
import { builderQuery, builderResults, queryCount } from "../lib/store.ts";
import { proveAsk } from "../prove/state.ts";
import { describe, type Token } from "./describe.ts";
import "./broadcast.css";

const FACETS = [
	"machine",
	"project",
	"harness",
	"model",
	"status",
	"role",
] as const;
const PAGE = 50;
/** Machine cards on the map; the rest fold into one "more" card. */
const CARDS = 8;
/** Avatars per machine card; the rest read "+N". */
const FACES = 12;

function useDebounced<T>(value: T, ms: number) {
	const [v, setV] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setV(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return v;
}

const FACET_NAMES: Record<(typeof FACETS)[number], string> = {
	machine: "Machine",
	project: "Project",
	harness: "Harness",
	model: "Model",
	status: "Status",
	role: "Role",
};
const STATUS_NAMES: Record<string, string> = {
	busy: "Working",
	idle: "Idle",
	gone: "Offline",
	unknown: "Unknown",
};
const facetLabel = (facet: string, value: string) =>
	facet === "model"
		? shortModel(value)
		: facet === "status"
			? (STATUS_NAMES[value] ?? value)
			: facet === "harness"
				? harnessName(value)
				: value;

const HEAD_CLS =
	"bc-head relative flex flex-col gap-2 pt-[22px] pr-16 pb-4 pl-7";
const AUDIENCE_CLS =
	"bc-audience flex-1 min-h-0 flex flex-col gap-3 px-7 pt-1 pb-4 overflow-y-auto";
const MAP_CLS =
	"bc-map grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2.5 m-0 p-0 list-none";
const COMPOSE_CLS =
	"bc-compose flex flex-col gap-2.5 px-7 pt-3.5 pb-[18px] border-t border-border bg-card";
const SEL_CLS =
	"bc-sel flex flex-wrap items-center gap-x-2.5 gap-y-1.5 m-0 text-muted-foreground text-(length:--ds-text-footnote) [&_code]:font-mono [&_code]:text-(length:--ds-text-footnote) [&_code]:text-(--ds-text-2) [&_code]:[overflow-wrap:anywhere]";

function groupBy<T>(items: T[], key: (item: T) => string) {
	const map = new Map<string, T[]>();
	for (const item of items) {
		const k = key(item);
		const list = map.get(k);
		if (list) list.push(item);
		else map.set(k, [item]);
	}
	return map;
}

/** Wake glyphs: always a shape and a word (tokens.css rule). */
const WAKE = {
	wakes: { word: "Wake now", cls: "g-wake" },
	"inbox-only": { word: "To inbox", cls: "g-inbox" },
	held: { word: "Held", cls: "g-held" },
	refuses: { word: "Refuse", cls: "g-refused" },
	queued: { word: "Queued", cls: "g-queued" },
} as const;
type WakeKey = keyof typeof WAKE;

/** Receipt glyphs on the results board. */
const STATE_CLS: Record<string, string> = {
	queued: "g-queued",
	sent: "g-inbox",
	delivered: "g-wake",
	read: "g-read",
	replied: "g-replied",
	held: "g-held",
	refused: "g-refused",
	failed: "g-failed",
};

type BroadcastResult = { id: string; total: number; req: SendRequest };
type SendState =
	| { phase: "idle"; error?: string; failed?: SendRequest }
	| { phase: "checking" | "sending" }
	| { phase: "confirm"; request: SendRequest; preview: SendResult };
const IDLE: SendState = { phase: "idle" };

interface BroadcastDraft {
	selector: string;
	body: string;
	priority: Priority;
	expectReply: boolean;
	sent: BroadcastResult | null;
}

function restoreBroadcast(key: string): BroadcastDraft | null {
	const v = readJsonStorage<BroadcastDraft | null>(
		key,
		null,
		globalThis.sessionStorage,
	);
	if (
		!v ||
		typeof v.selector !== "string" ||
		typeof v.body !== "string" ||
		!["fyi", "normal", "urgent"].includes(v.priority) ||
		typeof v.expectReply !== "boolean"
	)
		return null;
	if (
		v.sent &&
		(typeof v.sent.id !== "string" ||
			!Number.isSafeInteger(v.sent.total) ||
			typeof v.sent.req?.body !== "string")
	)
		return null;
	return v;
}

function BuilderImpl({
	selector: initial,
	mobile,
}: {
	selector: string;
	mobile: boolean;
}) {
	const key = `pulsar.broadcast:${initial}`;
	const [saved] = useState(() => restoreBroadcast(key));
	const initialSelector = saved?.selector ?? initial;
	const [query, setQuery] = useState<Query>(() => parse(initialSelector).query);
	const [advanced, setAdvanced] = useState<string | null>(
		parse(initialSelector).error ? initialSelector : null,
	);
	const [selOpen, setSelOpen] = useState(!!parse(initialSelector).error);
	const [who, setWho] = useState<string | null>(null);
	const [addText, setAddText] = useState("");
	const [facets, setFacets] = useState<Record<string, Facet>>({});
	const [facetSearch, setFacetSearch] = useState<Record<string, string>>({});
	const [picker, setPicker] = useState<string | null>(null);
	const [preview, setPreview] = useState<AgentsPage | null>(null);
	const [items, setItems] = useState<AgentRow[]>([]);
	const [body, setBody] = useState(saved?.body ?? "");
	const [deepLinkNotice, setDeepLinkNotice] = useState(false);
	const [priority, setPriority] = useState<Priority>(saved?.priority ?? "fyi");
	const [expectReply, setExpectReply] = useState(saved?.expectReply ?? true);
	const [sendState, setSendState] = useState<SendState>(IDLE);
	const { phase } = sendState;
	useInFlight(phase === "sending" && !proveAsk.value);
	const [sent, setSent] = useState<BroadcastResult | null>(saved?.sent ?? null);
	const selector = serialize(query);
	useEffect(
		() =>
			subscribeDeepLink(
				{
					keys: [`selector:${initial}`, `selector:${selector}`],
					selector: initial,
				},
				(staged) => {
					setBody(staged);
					setDeepLinkNotice(true);
				},
			),
		[initial, selector],
	);
	useEffect(() => {
		writeJsonStorage(
			key,
			{
				selector: advanced ?? selector,
				body,
				priority,
				expectReply,
				sent,
			} satisfies BroadcastDraft,
			globalThis.sessionStorage,
		);
	}, [key, selector, advanced, body, priority, expectReply, sent]);
	const debounced = useDebounced(selector, 150);
	const selectorError = parse(advanced ?? selector).error;

	// Live count and preview window over the stream.
	useEffect(() => {
		builderQuery.value = debounced;
		builderResults.value = {
			selector: debounced,
			sort: "attention",
			offset: 0,
			limit: PAGE,
		};
		return () => {
			builderQuery.value = null;
			builderResults.value = null;
		};
	}, [debounced]);

	const loadPreview = (signal?: AbortSignal) =>
		api
			.agents({ selector: debounced, limit: PAGE, sort: "attention" }, signal)
			.then((p) => {
				setPreview(p);
				setItems(p.items);
			});

	// The audience's first page: counts, wake totals, avatar samples.
	useEffect(() => {
		const ctrl = new AbortController();
		loadPreview(ctrl.signal).catch(() => {});
		return () => ctrl.abort();
	}, [debounced]);

	// A count change from the stream refreshes it.
	const live = queryCount.value;
	useEffect(() => {
		if (
			live &&
			live.selector === debounced &&
			preview &&
			live.total !== preview.total
		)
			void loadPreview();
	}, [live]);

	// Facet counts: each facet counts under the other facets' filters.
	const fs = useDebounced(facetSearch, 150);
	useEffect(() => {
		const ctrl = new AbortController();
		for (const f of FACETS) {
			api
				.facets(
					{
						selector: serialize(query, f),
						facet: f,
						q: fs[f],
						top: fs[f] ? 30 : f === "machine" ? 24 : 8,
					},
					ctrl.signal,
				)
				.then((r) => setFacets((prev) => ({ ...prev, [f]: r })))
				.catch(() => {});
		}
		return () => ctrl.abort();
	}, [debounced, fs]);

	const everyone = isAll(query);
	const total = preview?.total;
	const selectorInput = advanced ?? selector;
	// Keep a revision for this draft. Edits and closing the builder retire its dry run.
	const revision = useRef(0);
	useLayoutEffect(() => {
		setSendState((state) => (state.phase === "sending" ? state : IDLE));
		return () => {
			revision.current++;
		};
	}, [selectorInput, body, priority, expectReply]);

	const send = async (input: SendRequest) => {
		const request = { ...input, clientId: input.clientId ?? newClientId() };
		const checkedRevision = revision.current;
		setSendState({ phase: "sending" });
		try {
			const r = await sendMessage({ req: request });
			if (r.drift || r.reconfirm) {
				setSendState(
					checkedRevision === revision.current
						? { phase: "confirm", request, preview: r }
						: IDLE,
				);
				return;
			}
			setSent({ id: r.messageId!, total: r.total, req: request });
			setDeepLinkNotice(false);
			setSendState(IDLE);
		} catch (err) {
			if (
				err instanceof ProveCancelled ||
				checkedRevision !== revision.current
			) {
				setSendState(IDLE);
				return;
			}
			setSendState({
				phase: "idle",
				error: err instanceof ApiError ? err.message : "Send failed",
				failed: request,
			});
		}
	};

	const startSend = async () => {
		if (phase !== "idle" || selectorError) return;
		if (!body.trim()) {
			setSendState({ phase: "idle", error: "Write a message first." });
			document.getElementById("bc-body")?.focus();
			return;
		}
		const checkedRevision = revision.current;
		const request: SendRequest = {
			to: selector,
			body: body.trim(),
			priority,
			expectReply,
		};
		setSendState({ phase: "checking" });
		await preflightSend({
			req: request,
			everyone,
			isCurrent: () => checkedRevision === revision.current,
			onEmpty: () => setSendState({ phase: "idle", error: "No agents match." }),
			onDirect: (preview) =>
				send({ ...request, resolveToken: preview.resolveToken }),
			onConfirm: (preview) =>
				setSendState({ phase: "confirm", request, preview }),
			onError: (error) => setSendState({ phase: "idle", error }),
		});
	};

	const openPicker = (f: string) => {
		history.pushState(
			// `sub`: closing the sheet pops this entry with it.
			{ ...(history.state ?? {}), picker: f, sub: true },
			"",
			location.hash,
		);
		setPicker(f);
	};
	useEffect(() => {
		const onPop = () => setPicker(null);
		addEventListener("popstate", onPop);
		return () => removeEventListener("popstate", onPop);
	}, []);

	const remove = (t: Token) =>
		setQuery(
			t.kind === "chip"
				? { ...query, chips: query.chips.filter((c) => c.key !== t.key) }
				: t.kind === "text"
					? { ...query, text: query.text.filter((_, j) => j !== t.index) }
					: { ...query, raw: query.raw.filter((_, j) => j !== t.index) },
		);

	const resend = (ids: string[]) =>
		sent && resendFollowUp(sent.req, ids, setSent);

	const wake = useMemo(() => {
		const totals = preview?.totals;
		if (!totals) return null;
		const c: Partial<Record<WakeKey, number>> = { ...totals };
		if (priority === "fyi" && c.wakes) {
			c["inbox-only"] = (c["inbox-only"] ?? 0) + c.wakes;
			c.wakes = 0;
		}
		return c;
	}, [preview?.totals, priority]);

	// Avatars we already know, for the results board (harness by id).
	const known = useMemo(
		() => new Map(items.map((a) => [a.id, a] as const)),
		[items],
	);

	const bcCls = `bc relative ds-stack min-h-0 flex-1 font-sans text-[var(--ds-text)]${mobile ? " bc--phone" : ""}`;

	if (sent) {
		const report: Route = {
			view: "page",
			name: "broadcast-results",
			arg: sent.id,
		};
		return (
			<BroadcastFrame mobile={mobile} title="Broadcast results">
				<div
					className={`${bcCls} bc-results overflow-y-auto [&_.bc-audience]:flex-none [&_.bc-audience]:overflow-visible`}
				>
					<header className={HEAD_CLS}>
						<p className="ds-label-cap m-0">Broadcast results</p>
						<h2 className="bc-sentence">
							Sent to {plural(sent.total, "agent")}
						</h2>
						{sent.req.to && sent.req.to !== "*" && (
							<p className={SEL_CLS}>
								<code>{sent.req.to}</code>
							</p>
						)}
					</header>
					<a
						className="d-btn"
						href={hrefFor(report)}
						onClick={(e) => {
							if (
								e.button !== 0 ||
								e.metaKey ||
								e.ctrlKey ||
								e.shiftKey ||
								e.altKey
							)
								return;
							e.preventDefault();
							navigate(report, { replace: mobile });
						}}
					>
						View recipients and follow up
					</a>
					<ResultsBoard
						messageId={sent.id}
						total={sent.total}
						known={known}
						mobile={mobile}
					/>
					<section className="bc-replies px-7 pb-3" aria-label="Replies">
						<Receipts
							messageId={sent.id}
							total={sent.total}
							expectReply={sent.req.expectReply ?? false}
							full
							onResend={(ids) => void resend(ids)}
						/>
					</section>
					<footer className="bc-foot flex items-center px-7 pt-3 pb-[18px] border-t border-border">
						<span className="flex-1" />
						<button
							type="button"
							className={mobile ? "m-btn gray" : "d-btn"}
							onClick={() => {
								setSent(null);
								setBody("");
							}}
						>
							New broadcast
						</button>
					</footer>
				</div>
			</BroadcastFrame>
		);
	}

	const dry = sendState.phase === "confirm" ? sendState.preview : null;
	const drift = !!(dry?.drift || dry?.reconfirm);
	const confirm = () => {
		if (sendState.phase === "confirm")
			void send({
				...sendState.request,
				clientId: undefined,
				resolveToken: sendState.preview.resolveToken,
			});
	};
	const { subject, tokens } = describe(query, facetLabel);

	return (
		<BroadcastFrame
			mobile={mobile}
			title="Broadcast"
			dismissable={phase !== "sending"}
			onEscape={() => {
				if (who === null && !selOpen) return false;
				setWho(null);
				setSelOpen(!!selectorError);
				return true;
			}}
			initialFocus={(e) => {
				e.preventDefault();
				document.getElementById("bc-body")?.focus();
			}}
			after={
				picker ? (
					<FacetPicker
						facet={picker}
						selector={serialize(query, picker)}
						query={query}
						onToggle={(v) => setQuery(toggle(query, picker, v))}
						onClose={() => history.back()}
					/>
				) : null
			}
		>
			<div className={bcCls}>
				<header className={HEAD_CLS}>
					{!mobile && <p className="ds-label-cap m-0">Broadcast</p>}
					<h2 className="bc-sentence" id="bc-sentence">
						<span className="text-foreground">Send to</span>{" "}
						{subject ? (
							<TokenView
								t={subject}
								onEdit={() => setWho("harness")}
								onRemove={() => remove(subject)}
							/>
						) : (
							<span className="bc-tok is-fixed">
								<span className="bc-tok-v">
									{tokens.length ? "all agents" : "everyone"}
								</span>
							</span>
						)}
						{tokens.map((t) => (
							<TokenView
								key={`${t.kind}:${t.key}:${t.index ?? ""}`}
								t={t}
								onEdit={() =>
									t.kind === "chip" &&
									(FACETS as readonly string[]).includes(t.key)
										? setWho(t.key)
										: setSelOpen(true)
								}
								onRemove={() => remove(t)}
							/>
						))}{" "}
						<button
							type="button"
							className="bc-add"
							aria-expanded={who !== null}
							aria-controls="bc-who"
							onClick={() => setWho(who === null ? "" : null)}
						>
							<PlusIcon aria-hidden="true" />
							{everyone ? "Narrow it down" : "Add"}
						</button>
					</h2>
					<div className={SEL_CLS}>
						<code title="The exact selector">{selector}</code>
						<button
							type="button"
							className="px-1 py-0.5 border-0 rounded bg-transparent text-(--ds-link) font-inherit cursor-pointer hover:underline ds-focus-ring"
							aria-expanded={selOpen}
							onClick={() => setSelOpen(!selOpen || !!selectorError)}
						>
							{selOpen ? "Done" : "Edit selector"}
						</button>
						{selOpen && (
							<label className="flex items-center gap-2.5 basis-full">
								<input
									className="d-input flex-1 font-mono text-[12.5px]"
									value={advanced ?? selector}
									aria-label="Selector"
									spellCheck={false}
									// biome-ignore lint/a11y/noAutofocus: opened to type in it
									autoFocus
									onFocus={() => setAdvanced(advanced ?? selector)}
									onChange={(e) => {
										const v = (e.target as HTMLInputElement).value;
										setAdvanced(v);
										const p = parse(v);
										if (!p.error) setQuery(p.query);
									}}
									onBlur={() => {
										if (!selectorError) setAdvanced(null);
									}}
								/>
								<span
									className={`validity text-(length:--ds-text-footnote) ${selectorError ? "bad text-(--ds-danger-text)" : "text-(--ds-success-text)"}`}
									data-testid="validity"
								>
									{selectorError
										? selectorError
										: total === undefined
											? ""
											: `Valid, ${num(total)}`}
								</span>
							</label>
						)}
					</div>
					{who !== null && (
						<WhoPanel
							focus={who}
							mobile={mobile}
							query={query}
							facets={facets}
							facetSearch={facetSearch}
							addText={addText}
							everyone={everyone}
							onAddText={setAddText}
							onAdd={(term) => setQuery(addTerm(query, term))}
							onSearch={(f, q) => setFacetSearch({ ...facetSearch, [f]: q })}
							onToggle={(f, v) => setQuery(toggle(query, f, v))}
							onPicker={openPicker}
							onClose={() => setWho(null)}
						/>
					)}
				</header>
				<section className={AUDIENCE_CLS} aria-label="Audience">
					<div className="bc-aud-head flex flex-wrap items-baseline gap-x-[18px] gap-y-1.5">
						<strong
							className="text-(length:--ds-text-headline) font-semibold ds-num"
							aria-live="polite"
							data-testid="match-count"
						>
							{total === undefined
								? "Counting…"
								: `${plural(total, "agent")} on ${plural(preview?.machines ?? 0, "machine")}`}
						</strong>
						{wake && total ? <WakeLegend counts={wake} /> : null}
					</div>
					<AudienceMap
						selector={debounced}
						total={total}
						machineFacet={facets.machine}
						chosen={
							query.chips.find((c) => c.key === "machine")?.values ?? null
						}
						items={items}
						priority={priority}
						mobile={mobile}
					/>
				</section>
				<footer className={COMPOSE_CLS}>
					{deepLinkNotice && (
						<DeepLinkBanner
							onClear={() => {
								setBody("");
								setDeepLinkNotice(false);
							}}
							onDismiss={() => setDeepLinkNotice(false)}
						/>
					)}
					<textarea
						id="bc-body"
						rows={mobile ? 2 : 3}
						value={body}
						aria-label="Broadcast message"
						placeholder={
							everyone
								? "Message everyone…"
								: total === undefined
									? "Message…"
									: `Message ${plural(total, "agent")}…`
						}
						onChange={(e) => setBody((e.target as HTMLTextAreaElement).value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								void startSend();
							}
						}}
					/>
					<div className="bc-bar flex flex-wrap items-center gap-x-[18px] gap-y-2.5">
						<div className="bc-priority flex flex-wrap items-center gap-x-3 gap-y-1.5 flex-1 min-w-0">
							<PriorityPicker value={priority} onChange={setPriority} />
							<span className="bc-hint text-(--ds-text-2) text-(length:--ds-text-footnote)">
								{PRIORITY_HINT[priority]}
							</span>
						</div>
						<label className="inline-flex items-center gap-[7px] text-(--ds-text-2) text-(length:--ds-text-secondary) cursor-pointer">
							<input
								type="checkbox"
								className={mobile ? undefined : "d-check"}
								checked={expectReply}
								onChange={(e) =>
									setExpectReply((e.target as HTMLInputElement).checked)
								}
							/>
							Expect replies
						</label>
						<button
							type="button"
							className={`${mobile ? "m-btn wide" : "d-btn primary"} bc-send-btn gap-2`}
							disabled={phase !== "idle" || !total || !!selectorError}
							onClick={startSend}
						>
							<SendIcon aria-hidden="true" />
							{phase === "checking"
								? "Checking…"
								: phase === "sending"
									? "Sending…"
									: `Send to ${total === undefined ? "…" : num(total)}`}
							{!mobile && (
								<span
									className="px-[5px] py-px rounded bg-[color-mix(in_oklch,var(--ds-surface)_18%,transparent)] font-sans text-[11px] leading-[1.4]"
									aria-hidden="true"
								>
									⌘↩
								</span>
							)}
						</button>
					</div>
					<SendError
						error={sendState.phase === "idle" ? sendState.error : null}
						className="error bc-error m-0 text-(--ds-danger-text) text-xs"
						onRetry={
							sendState.phase === "idle" && sendState.failed
								? () => void send(sendState.failed!)
								: undefined
						}
					/>
					{phase === "confirm" && (
						<SendConfirm
							dry={dry}
							drift={drift}
							everyone={everyone}
							onCancel={() => setSendState(IDLE)}
							onConfirm={confirm}
							inlineClassName="confirm-inline flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3 py-2.5 rounded-[var(--ds-radius-md)] bg-(--ds-needs-soft) text-foreground [&_.spacer]:flex-1"
							cancelClassName={mobile ? "m-btn gray small" : "d-btn sm"}
							confirmClassName={mobile ? "m-btn small" : "d-btn sm primary"}
							wakeSummary={false}
							spacer
							confirmFirst={false}
						/>
					)}
				</footer>
			</div>
		</BroadcastFrame>
	);
}

function TokenView({
	t,
	onEdit,
	onRemove,
}: {
	t: Token;
	onEdit: () => void;
	onRemove: () => void;
}) {
	return (
		<>
			{t.lead && (
				<span className="text-[var(--ds-text-2)] font-medium"> {t.lead} </span>
			)}
			<span className={`bc-tok${t.code ? " is-code" : ""}`}>
				<button
					type="button"
					className="bc-tok-v"
					onClick={onEdit}
					title={t.kind === "chip" ? `Change ${t.key}` : undefined}
				>
					{t.code ? <code>{t.value}</code> : t.value}
				</button>
				<button
					type="button"
					className="bc-tok-x"
					aria-label={`Remove ${t.kind === "chip" ? t.key : t.value}`}
					onClick={onRemove}
				>
					<XIcon aria-hidden="true" />
				</button>
			</span>
		</>
	);
}

function LegendList({
	ariaLabel,
	items,
}: {
	ariaLabel: string;
	items: { key: string; cls: string; count: number; word: string }[];
}) {
	return (
		<ul
			className="bc-legend flex flex-wrap gap-x-3.5 gap-y-1 m-0 p-0 list-none text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] ds-num"
			aria-label={ariaLabel}
		>
			{items.map((it) => (
				<li key={it.key} className="inline-flex items-center gap-1.5">
					<span
						className={`bc-glyph !static !border-0 size-2.5 ${it.cls}`}
						aria-hidden="true"
					/>
					{num(it.count)} {it.word.toLowerCase()}
				</li>
			))}
		</ul>
	);
}

interface MachineCardFace {
	id: string;
	title: string;
	harness?: string | null;
	glyphCls: string;
	state?: string;
}

function MachineCards({
	cards,
	moreMachines,
	moreAgents,
	moreNote,
}: {
	cards: {
		machine: string;
		count: number;
		faces: MachineCardFace[];
	}[];
	moreMachines: number;
	moreAgents?: number;
	moreNote?: string;
}) {
	return (
		<ul className={MAP_CLS}>
			{cards.map((c) => {
				const faces = c.faces.slice(0, FACES);
				const more = c.count - faces.length;
				return (
					<li key={c.machine} className="bc-card">
						<span className="flex items-baseline justify-between gap-2">
							<span className="font-semibold text-[length:var(--ds-text-body)] ds-ellipsis">
								{c.machine}
							</span>
							<span className="text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] ds-num">
								{num(c.count)}
							</span>
						</span>
						<span className="flex flex-wrap items-center gap-1.5">
							{faces.map((f) => (
								<span
									key={f.id}
									className="bc-face"
									title={f.title}
									data-state={f.state}
								>
									<AgentAvatar harness={f.harness ?? undefined} size="sm" />
									<span
										className={`bc-glyph ${f.glyphCls}`}
										aria-hidden="true"
									/>
								</span>
							))}
							{more > 0 && (
								<span className="text-[var(--ds-text-2)] text-[length:var(--ds-text-footnote)] ds-num">
									+{num(more)}
								</span>
							)}
						</span>
					</li>
				);
			})}
			{moreMachines > 0 && (moreAgents === undefined || moreAgents > 0) && (
				<li className="bc-card is-more">
					<span className="flex items-baseline justify-between gap-2">
						<span className="font-semibold text-[length:var(--ds-text-body)] ds-ellipsis">
							{plural(moreMachines, "more machine")}
						</span>
						{moreAgents !== undefined && (
							<span className="text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] ds-num">
								{num(moreAgents)}
							</span>
						)}
					</span>
					{moreNote && (
						<span className="text-[var(--ds-text-2)] text-[length:var(--ds-text-footnote)] leading-[var(--ds-text-footnote-lh)]">
							{moreNote}
						</span>
					)}
				</li>
			)}
		</ul>
	);
}

function WakeLegend({ counts }: { counts: Partial<Record<WakeKey, number>> }) {
	const items = (Object.keys(WAKE) as WakeKey[])
		.filter((k) => counts[k])
		.map((k) => ({
			key: k,
			cls: WAKE[k].cls,
			count: counts[k] ?? 0,
			word: WAKE[k].word,
		}));
	return <LegendList ariaLabel="What happens on send" items={items} />;
}

/** The audience: one card per machine, agents as avatars with wake glyphs. */
function AudienceMapImpl({
	selector,
	total,
	machineFacet,
	chosen,
	items,
	priority,
	mobile,
}: {
	selector: string;
	total: number | undefined;
	machineFacet: Facet | undefined;
	chosen: string[] | null;
	items: AgentRow[];
	priority: Priority;
	mobile: boolean;
}) {
	const values = (machineFacet?.values ?? []).filter(
		(v) => v.count > 0 && (!chosen || chosen.includes(v.value)),
	);
	const shown = values.slice(0, mobile ? values.length : CARDS);
	const byMachine = groupBy(items, (a) => a.machine ?? "");
	// Faces for every card: the first page covers the busiest machines; a
	// small sample fills each card it missed.
	const [samples, setSamples] = useState<Record<string, AgentRow[]>>({});
	const missing = shown
		.filter(
			(v) => (byMachine.get(v.value)?.length ?? 0) < Math.min(v.count, FACES),
		)
		.map((v) => v.value)
		.slice(0, 12);
	const key = `${selector}\u0000${missing.join(",")}`;
	useEffect(() => {
		if (!missing.length) return;
		const ctrl = new AbortController();
		for (const m of missing) {
			const sel =
				selector === "*" ? `machine=${m}` : `${selector} machine=${m}`;
			api
				.agents({ selector: sel, limit: FACES, sort: "attention" }, ctrl.signal)
				.then((p) =>
					setSamples((prev) => ({ ...prev, [`${selector}|${m}`]: p.items })),
				)
				.catch(() => {});
		}
		return () => ctrl.abort();
	}, [key]);
	const facesOf = (m: string) => {
		const own = byMachine.get(m) ?? [];
		const sample = samples[`${selector}|${m}`] ?? [];
		return own.length >= sample.length ? own : sample;
	};
	if (total === 0)
		return (
			<p
				className="bc-empty mt-2 mb-0 p-[18px] rounded-[var(--ds-radius-lg)] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] text-center"
				role="status"
			>
				No agents match. Remove a part of the sentence to widen it.
			</p>
		);
	if (total === undefined || !machineFacet)
		return (
			<ul className={MAP_CLS} aria-hidden="true">
				{[0, 1, 2, 3].map((i) => (
					<li key={i} className="bc-card is-skel">
						<span className="d-skel" style={{ width: 72, height: 12 }} />
						<span className="flex flex-wrap items-center gap-1.5">
							{Array.from({ length: 6 - i }, (_, j) => (
								<span key={j} className="d-skel size-6 rounded-[7px]" />
							))}
						</span>
					</li>
				))}
			</ul>
		);
	const rest = values.slice(shown.length);
	const restAgents = total - shown.reduce((s, v) => s + v.count, 0);
	const restMachines = rest.length + (chosen ? 0 : machineFacet.more);
	return (
		<MachineCards
			cards={shown.map((v) => ({
				machine: v.value,
				count: v.count,
				faces: facesOf(v.value)
					.slice(0, FACES)
					.map((a) => {
						const w = wakeFor(a, priority) as WakeKey;
						return {
							id: a.id,
							title: `${a.name} · ${WAKE[w]?.word ?? w}`,
							harness: a.harness,
							glyphCls: WAKE[w]?.cls ?? "",
						};
					}),
			}))}
			moreMachines={restMachines}
			moreAgents={restAgents}
			moreNote="Included. Add a machine to the sentence to look closer."
		/>
	);
}

/** After send: the same map, avatars lighting up as receipts land. */
function ResultsBoardImpl({
	messageId,
	total,
	known,
	mobile,
}: {
	messageId: string;
	total: number;
	known: Map<string, AgentRow>;
	mobile: boolean;
}) {
	const { data: r } = useReceipts(messageId);
	const byMachine = groupBy(r?.items ?? [], (it) => it.machine);
	const machines = [...byMachine.entries()].sort(
		(a, b) => b[1].length - a[1].length,
	);
	const shown = mobile ? machines : machines.slice(0, CARDS);
	const totals = r?.totals ?? { queued: total };
	const order = [
		"replied",
		"read",
		"delivered",
		"sent",
		"queued",
		"held",
		"refused",
		"failed",
	] as const;
	return (
		<section className={AUDIENCE_CLS} aria-label="Delivery">
			<div className="bc-aud-head flex flex-wrap items-baseline gap-x-[18px] gap-y-1.5">
				<strong className="text-[length:var(--ds-text-headline)] font-semibold ds-num">
					{plural(r?.total ?? total, "agent")}
				</strong>
				<LegendList
					ariaLabel="Delivery so far"
					items={order
						.filter((k) => totals[k])
						.map((k) => ({
							key: k,
							cls: STATE_CLS[k] ?? "",
							count: totals[k] ?? 0,
							word: RECEIPT_WORDS[k],
						}))}
				/>
			</div>
			<MachineCards
				cards={shown.map(([machine, rows]) => ({
					machine,
					count: rows.length,
					faces: rows.slice(0, FACES).map((it) => ({
						id: it.agentId,
						title: `${it.agentName} · ${receiptLabel(it) === "unconfirmed" ? "Delivery unknown" : RECEIPT_WORDS[it.state]}`,
						harness: it.harness ?? known.get(it.agentId)?.harness,
						glyphCls: STATE_CLS[it.state] ?? "",
						state: it.state,
					})),
				}))}
				moreMachines={machines.length - shown.length}
			/>
		</section>
	);
}

/** Who: free text plus the facets, opened from the sentence ("Add", a token). */
function WhoPanelImpl({
	focus,
	mobile,
	query,
	facets,
	facetSearch,
	addText,
	everyone,
	onAddText,
	onAdd,
	onSearch,
	onToggle,
	onPicker,
	onClose,
}: {
	focus: string;
	mobile: boolean;
	query: Query;
	facets: Record<string, Facet>;
	facetSearch: Record<string, string>;
	addText: string;
	everyone: boolean;
	onAddText: (s: string) => void;
	onAdd: (term: string) => void;
	onSearch: (f: string, q: string) => void;
	onToggle: (f: string, v: string) => void;
	onPicker: (f: string) => void;
	onClose: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	// Desktop: a click outside the panel (and not on the sentence) closes it.
	useEffect(() => {
		if (mobile) return;
		const down = (e: PointerEvent) => {
			const t = e.target as Element;
			if (ref.current?.contains(t) || t.closest?.(".bc-sentence")) return;
			onClose();
		};
		addEventListener("pointerdown", down);
		return () => removeEventListener("pointerdown", down);
	}, [mobile]);
	useEffect(() => {
		if (!focus) return;
		ref.current
			?.querySelector(`[data-facet-section="${focus}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [focus]);
	type F = (typeof FACETS)[number];
	const order: F[] = (FACETS as readonly string[]).includes(focus)
		? [focus as F, ...FACETS.filter((f) => f !== focus)]
		: [...FACETS];
	return (
		<div
			className="bc-who absolute inset-x-5 top-[calc(100%-6px)] z-5 flex flex-col gap-3 max-h-[440px] p-3.5 rounded-[var(--ds-radius-lg)] bg-card shadow-[var(--ds-shadow-lg),0_0_0_1px_var(--ds-border)] overflow-y-auto"
			id="bc-who"
			ref={ref}
		>
			<form
				className="flex items-center gap-2 px-0.5 [&_svg]:size-4 [&_svg]:text-muted-foreground [&_input]:flex-1"
				onSubmit={(e) => {
					e.preventDefault();
					if (addText.trim()) onAdd(addText.trim());
					onAddText("");
				}}
			>
				<SearchIcon aria-hidden="true" />
				<input
					className="d-input"
					value={addText}
					placeholder={
						everyone
							? "Narrow it down: a name, ~text or key=value"
							: "Add: a name, ~text or key=value"
					}
					aria-label="Add filter"
					// biome-ignore lint/a11y/noAutofocus: opened to type in it
					autoFocus={!focus && !mobile}
					onChange={(e) => onAddText((e.target as HTMLInputElement).value)}
				/>
			</form>
			<div className="bc-who-facets grid grid-cols-2 gap-x-5 gap-y-3.5">
				{order.map((f) => {
					const data = facets[f];
					const q = facetSearch[f] ?? "";
					return (
						<section
							className={`bc-facet${f === focus ? " is-focus" : ""}`}
							key={f}
							aria-label={`${f} facet`}
							data-facet-section={f}
						>
							<header className="flex items-center gap-2 mb-1.5">
								<span
									className={`ds-label-cap ${f === focus ? "text-(--ds-link)" : ""}`}
								>
									{FACET_NAMES[f]}
								</span>
								{mobile ? (
									<button
										type="button"
										className="link ml-auto min-h-[44px] px-1 border-0 bg-none text-(--m-tint,var(--ds-link)) font-inherit"
										onClick={() => onPicker(f)}
									>
										All {data ? num(distinctOf(data)) : ""} ›
									</button>
								) : (
									(q || (data && distinctOf(data) > 8)) && (
										<label className="inline-flex items-center gap-1 ml-auto text-muted-foreground [&_svg]:size-[13px]">
											<SearchIcon aria-hidden="true" />
											<input
												className="w-[140px] border-0 bg-transparent text-foreground text-(length:--ds-text-footnote) outline-0"
												value={q}
												placeholder={
													data
														? `Search ${plural(distinctOf(data), FACET_NAMES[f].toLowerCase())}`
														: "Search"
												}
												aria-label={`Search ${f}`}
												onChange={(e) =>
													onSearch(f, (e.target as HTMLInputElement).value)
												}
											/>
										</label>
									)
								)}
							</header>
							<div className="facet-values flex flex-wrap gap-1.5">
								{!data &&
									[56, 72, 48].map((w) => (
										<span
											key={w}
											className="d-skel d-fchip-skel"
											style={{ width: w }}
										/>
									))}
								{query.chips
									.find((c) => c.key === f)
									?.values.filter(
										(v) => !data?.values.some((x) => x.value === v),
									)
									.map((v) => (
										<button
											type="button"
											key={`sel-${v}`}
											className="fchip on"
											aria-pressed="true"
											data-facet={f}
											data-value={v}
											onClick={() => onToggle(f, v)}
										>
											{facetLabel(f, v)}
										</button>
									))}
								{data?.values
									.slice(0, f === "machine" && !q ? 8 : undefined)
									.map((v) => {
										const on = has(query, f, v.value);
										return (
											<button
												type="button"
												key={v.value}
												className={`fchip${on ? " on" : ""}`}
												aria-pressed={on}
												data-facet={f}
												data-value={v.value}
												onClick={() => onToggle(f, v.value)}
											>
												{facetLabel(f, v.value)}
												<span className="fcount">{num(v.count)}</span>
											</button>
										);
									})}
								{data && data.values.length === 0 && (
									<span className="text-[var(--d-fg-3)] text-[12.5px] leading-7">
										No matches
									</span>
								)}
							</div>
						</section>
					);
				})}
			</div>
		</div>
	);
}

function BroadcastFrame({
	mobile,
	title,
	dismissable,
	onEscape,
	initialFocus,
	after,
	children,
}: {
	mobile: boolean;
	title: string;
	dismissable?: boolean;
	onEscape?: () => boolean;
	initialFocus?: (e: Event) => void;
	after?: ReactNode;
	children: ReactNode;
}) {
	if (!mobile) {
		return (
			<Layer
				title={title}
				hideTitle
				onClose={back}
				dismissable={dismissable}
				className="w-[min(1040px,calc(100vw-64px))] h-[min(760px,calc(100vh-64px))] flex flex-col p-0"
				onEscape={onEscape}
				initialFocus={initialFocus}
			>
				{children}
			</Layer>
		);
	}
	return (
		<BuilderDialogFrame
			className="builder m-builder"
			headClassName="m-sheet-head builder-header"
			label={title}
			heading={title}
			onClose={back}
		>
			{children}
			{after}
		</BuilderDialogFrame>
	);
}

function BuilderDialogFrame({
	className,
	headClassName,
	label,
	heading,
	onClose,
	children,
}: {
	className: string;
	headClassName: string;
	label: string;
	heading: string;
	onClose: () => void;
	children: ReactNode;
}) {
	return (
		<div
			className={className}
			role="dialog"
			aria-modal="true"
			aria-label={label}
		>
			<header className={headClassName}>
				<span />
				<h1>{heading}</h1>
				<CloseX onClick={onClose} />
			</header>
			{children}
		</div>
	);
}

function FacetPickerImpl({
	facet,
	selector,
	query,
	onToggle,
	onClose,
}: {
	facet: string;
	selector: string;
	query: Query;
	onToggle: (v: string) => void;
	onClose: () => void;
}) {
	const [q, setQ] = useState("");
	const [data, setData] = useState<Facet | null>(null);
	const dq = useDebounced(q, 150);
	useEffect(() => {
		const ctrl = new AbortController();
		api
			.facets(
				{ selector, facet: facet as FacetKey, q: dq, top: 60 },
				ctrl.signal,
			)
			.then(setData)
			.catch(() => {});
		return () => ctrl.abort();
	}, [dq, selector]);
	return (
		<BuilderDialogFrame
			className="facet-picker"
			headClassName="builder-header m-sheet-head"
			label={`Choose ${facet}`}
			heading={facet[0]!.toUpperCase() + facet.slice(1)}
			onClose={onClose}
		>
			<label className="search-box">
				<SearchIcon aria-hidden="true" />
				<input
					value={q}
					placeholder={`Search ${data ? num(distinctOf(data)) : ""} ${facet}s`}
					aria-label={`Search ${facet}`}
					onChange={(e) => setQ((e.target as HTMLInputElement).value)}
				/>
			</label>
			<ul className="picker-list">
				{data?.values.map((v) => {
					const on = has(query, facet, v.value);
					return (
						<li key={v.value}>
							<label className="picker-row">
								<input
									type="checkbox"
									checked={on}
									onChange={() => onToggle(v.value)}
								/>
								<span className="name">{facetLabel(facet, v.value)}</span>
								<span className="fcount">{num(v.count)}</span>
							</label>
						</li>
					);
				})}
			</ul>
		</BuilderDialogFrame>
	);
}

export default observer(BuilderImpl);
const FacetPicker = observer(FacetPickerImpl);
const AudienceMap = observer(AudienceMapImpl);
const ResultsBoard = observer(ResultsBoardImpl);
const WhoPanel = observer(WhoPanelImpl);

/** Distinct values of a facet: those shown plus the rest. */
function distinctOf(f: Facet): number {
	return f.values.length + f.more;
}
