import { PlusIcon, SearchIcon, SendIcon, XIcon } from "lucide-react";
import {
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { receiptLabel } from "../../../src/receipt-label.ts";
import { api, ProveCancelled } from "../api/client.ts";
import { proveAsk } from "../api/prove-state.ts";
import type {
	AgentRow,
	AgentsPage,
	Facet,
	FacetKey,
	Priority,
	ReceiptRow,
	SendRequest,
	SendResult,
} from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { readJsonStorage, writeJsonStorage } from "../base/storage.ts";
import {
	DeepLinkBanner,
	PRIORITY_HINT,
	Receipts,
	resendFollowUp,
	SendConfirm,
	SendError,
} from "../components/Composer.tsx";
import {
	type LinkedPrompt,
	preflightSend,
} from "../components/composer/ConfirmDialog.tsx";
import {
	PRIORITIES,
	PriorityChip,
} from "../components/composer/PriorityPicker.tsx";
import { useReceipts } from "../data/hooks.ts";
import { newClientId, sendMessage } from "../data/mutations.ts";
import { AgentAvatar, apiErrorText, harnessName } from "../ds/index.ts";
import { Layer } from "../ds/Layer.tsx";
import { keyCombo } from "../ds/ui/kbd.tsx";
import { Switch } from "../ds/ui/switch.tsx";
import { CloseX } from "../lib/CloseX.tsx";
import { subscribeDeepLink } from "../lib/deeplink.ts";
import {
	num,
	plural,
	RECEIPT_WORDS,
	shortModel,
	wakeFor,
} from "../lib/format.ts";
import { useInFlight } from "../lib/inflight.ts";
import { lazy } from "../lib/lazy.tsx";
import { allReceipts } from "../lib/receipt-pages.ts";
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
import { builderQuery, builderResults, queryCount } from "../lib/store.ts";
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
const distinctOf = (f: Facet) => f.values.length + f.more;

const PAGE = 50;
const CARDS = 8;
const FACES = 12;

const CLS = {
	head: "bc-head relative flex flex-col gap-2 pt-[22px] pr-16 pb-4 pl-7",
	audience:
		"bc-audience flex-1 min-h-0 flex flex-col gap-3 px-7 pt-1 pb-4 overflow-y-auto",
	map: "bc-map grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2.5 m-0 p-0 list-none",
	compose:
		"bc-compose flex flex-col gap-2.5 px-7 pt-3.5 pb-[18px] border-t border-border bg-card",
	sel: "bc-sel flex flex-wrap items-center gap-x-2.5 gap-y-1.5 m-0 text-muted-foreground text-(length:--ds-text-footnote) [&_code]:font-mono [&_code]:text-(length:--ds-text-footnote) [&_code]:text-(--ds-text-2) [&_code]:[overflow-wrap:anywhere]",
};

// The same delivery control and default as the composer: one "Delivery" chip,
// "Next turn" first. The phone menu has no room for the hints, so the phone
// shows the hint of the current choice next to the chip.
const DEFAULT_PRIORITY: Priority = "normal";
const PhoneDelivery = lazy<Parameters<typeof PriorityChip>[0]>(
	() =>
		import("../components/composer/ComposerPlus.tsx").then((m) => ({
			default: m.PhoneDelivery,
		})),
	() => <span className="composer-chip w-24 ds-sk" aria-hidden="true" />,
);

const WAKE = {
	wakes: {
		word: "Wake now",
		cls: "g-wake",
		why: "The agent gets the message now.",
	},
	"inbox-only": {
		word: "To inbox",
		cls: "g-inbox",
		why: "The message waits in the inbox. The agent is not interrupted.",
	},
	held: {
		word: "Held",
		cls: "g-held",
		why: "The message is kept until the agent accepts messages.",
	},
	refuses: {
		word: "Will refuse",
		cls: "g-refused",
		why: "The agent does not accept messages. It gets nothing.",
	},
	queued: {
		word: "Offline, will wait",
		cls: "g-queued",
		why: "The agent is offline. The message waits until it is back.",
	},
} as const;
type WakeKey = keyof typeof WAKE;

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
const RESULT_ORDER = [
	"replied",
	"read",
	"delivered",
	"sent",
	"queued",
	"held",
	"refused",
	"failed",
] as const;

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

function useDebounced<T>(value: T, ms: number) {
	const [v, setV] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setV(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return v;
}

function useAbortEffect(
	fn: (signal: AbortSignal) => void,
	deps: readonly unknown[],
) {
	useEffect(() => {
		const ctrl = new AbortController();
		fn(ctrl.signal);
		return () => ctrl.abort();
	}, deps);
}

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

function restoreBroadcast(key: string): BroadcastDraft | null {
	const v = readJsonStorage<BroadcastDraft | null>(
		key,
		null,
		globalThis.sessionStorage,
	);
	const sentOk =
		!v?.sent ||
		(typeof v.sent.id === "string" &&
			Number.isSafeInteger(v.sent.total) &&
			typeof v.sent.req?.body === "string");
	if (
		!v ||
		typeof v.selector !== "string" ||
		typeof v.body !== "string" ||
		!["fyi", "normal", "urgent"].includes(v.priority) ||
		typeof v.expectReply !== "boolean" ||
		!sentOk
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
	const [deepLinkNotice, setDeepLinkNotice] = useState<LinkedPrompt | null>(
		null,
	);
	const [priority, setPriority] = useState<Priority>(
		saved?.priority ?? DEFAULT_PRIORITY,
	);
	const [expectReply, setExpectReply] = useState(saved?.expectReply ?? true);
	const expectId = useId();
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
					const pending = !!body || !!sent;
					if (!pending) setBody(staged);
					setDeepLinkNotice({ text: staged, pending });
				},
			),
		[initial, selector, body, sent],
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
				if (signal?.aborted) return;
				setPreview(p);
				setItems(p.items);
			});

	useAbortEffect(
		(signal) => void loadPreview(signal).catch(() => {}),
		[debounced],
	);

	const live = queryCount.value;
	useAbortEffect(
		(signal) => {
			if (
				live &&
				live.selector === debounced &&
				preview &&
				live.total !== preview.total
			)
				void loadPreview(signal).catch(() => {});
		},
		[live, debounced],
	);

	const fs = useDebounced(facetSearch, 150);
	useAbortEffect(
		(signal) => {
			for (const f of FACETS) {
				api
					.facets(
						{
							selector: serialize(query, f),
							facet: f,
							q: fs[f],
							top: fs[f] ? 30 : f === "machine" ? 24 : 8,
						},
						signal,
					)
					.then((r) => setFacets((prev) => ({ ...prev, [f]: r })))
					.catch(() => {});
			}
		},
		[debounced, fs],
	);

	const everyone = isAll(query);
	const total = preview?.total;
	const selectorInput = advanced ?? selector;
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
			setDeepLinkNotice(null);
			setSendState(IDLE);
		} catch (err) {
			if (err instanceof ProveCancelled) {
				setSendState(IDLE);
				return;
			}
			const error = apiErrorText(err, "send the message");
			setSendState({
				phase: "idle",
				error:
					checkedRevision === revision.current
						? error
						: `${error} Retry sends the message from before your change.`,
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
			onDirect: (p) => send({ ...request, resolveToken: p.resolveToken }),
			onConfirm: (p) => setSendState({ phase: "confirm", request, preview: p }),
			onError: (error) => setSendState({ phase: "idle", error }),
		});
	};

	const openPicker = (f: string) => {
		history.pushState(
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
			<BroadcastFrame mobile={mobile} title="Message results">
				<div
					className={`${bcCls} bc-results overflow-y-auto [&_.bc-audience]:flex-none [&_.bc-audience]:overflow-visible`}
				>
					<header className={CLS.head}>
						{!mobile && <p className="ds-label-cap m-0">Message results</p>}
						<h2 className="bc-sentence">
							Sent to {plural(sent.total, "agent")}
						</h2>
						{!mobile && sent.req.to && sent.req.to !== "*" && (
							<p className={CLS.sel}>
								<code>{sent.req.to}</code>
							</p>
						)}
					</header>
					<a
						className="ds-btn bc-report-link"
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
					<ResultsBoard messageId={sent.id} total={sent.total} known={known} />
					<section className="bc-replies px-7 pb-3" aria-label="Replies">
						<Receipts
							messageId={sent.id}
							total={sent.total}
							expectReply={sent.req.expectReply ?? false}
							full
							onResend={(ids) => void resendFollowUp(sent.req, ids, setSent)}
						/>
					</section>
					<footer className="bc-foot flex items-center px-7 pt-3 pb-[18px] border-t border-border">
						<span className="flex-1" />
						<button
							type="button"
							className={mobile ? "m-btn gray" : "ds-btn"}
							onClick={() => {
								setSent(null);
								// Text that was not in the sent message stays.
								if (body.trim() === sent.req.body) setBody("");
							}}
						>
							New message
						</button>
					</footer>
				</div>
			</BroadcastFrame>
		);
	}

	const dry = sendState.phase === "confirm" ? sendState.preview : null;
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
				<header className={CLS.head}>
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
										: mobile
											? setWho("")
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
					{/* The filter text is a desktop tool. The phone keeps to chips,
					    except to repair a link whose filter cannot be read. */}
					{(!mobile || !!selectorError) && (
						<div className={CLS.sel}>
							<button
								type="button"
								className="bc-sel-toggle px-1 py-0.5 border-0 rounded bg-transparent text-(--ds-link) [font:inherit] cursor-pointer hover:underline ds-focus-ring"
								aria-expanded={selOpen}
								onClick={() => setSelOpen(!selOpen || !!selectorError)}
							>
								{selOpen ? "Done" : "Edit filter as text"}
							</button>
							{selOpen && (
								<label className="flex flex-wrap items-center gap-2.5 basis-full min-w-0">
									<input
										className="d-input flex-1 min-w-0 font-mono text-(length:--ds-text-footnote)"
										value={advanced ?? selector}
										aria-label="Filter as text"
										spellCheck={false}
										// biome-ignore lint/a11y/noAutofocus: opened to type in it
										autoFocus
										onFocus={() => setAdvanced(advanced ?? selector)}
										onChange={(e) => {
											const v = e.currentTarget.value;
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
					)}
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
				<section className={CLS.audience} aria-label="Audience">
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
						onNarrow={() => setWho("machine")}
					/>
				</section>
				<footer className={CLS.compose}>
					{deepLinkNotice && (
						<DeepLinkBanner
							notice={deepLinkNotice}
							onChange={setBody}
							onDismiss={() => setDeepLinkNotice(null)}
						/>
					)}
					<textarea
						id="bc-body"
						rows={mobile ? 2 : 3}
						value={body}
						aria-label="Message to agents"
						placeholder={
							everyone
								? "Message everyone…"
								: total === undefined
									? "Message…"
									: `Message ${plural(total, "agent")}…`
						}
						onChange={(e) => {
							setBody(e.currentTarget.value);
							if (!deepLinkNotice?.pending) setDeepLinkNotice(null);
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								void startSend();
							}
						}}
					/>
					<div className="bc-bar flex flex-wrap items-center gap-x-[18px] gap-y-2.5">
						<div className="bc-priority flex flex-wrap items-center gap-x-3 gap-y-1.5 flex-1 min-w-0">
							{mobile ? (
								<>
									<span className="composer-opt">
										<span className="composer-opt-label">Delivery</span>
										<PhoneDelivery
											choices={PRIORITIES}
											value={priority}
											onChange={setPriority}
										/>
									</span>
									<span className="bc-hint text-(--ds-text-2) text-(length:--ds-text-footnote)">
										{PRIORITY_HINT[priority]}
									</span>
								</>
							) : (
								<PriorityChip
									choices={PRIORITIES}
									value={priority}
									onChange={setPriority}
								/>
							)}
						</div>
						<label
							htmlFor={expectId}
							className="bc-expect inline-flex items-center gap-[7px] min-w-0 text-(--ds-text-2) text-(length:--ds-text-secondary) cursor-pointer"
						>
							{mobile ? (
								<Switch
									id={expectId}
									className="bc-switch"
									checked={expectReply}
									onChange={setExpectReply}
								/>
							) : (
								<input
									id={expectId}
									type="checkbox"
									className="d-check"
									checked={expectReply}
									onChange={(e) => setExpectReply(e.currentTarget.checked)}
								/>
							)}
							Expect replies
						</label>
						<button
							type="button"
							className={`${mobile ? "m-btn wide" : "ds-btn is-primary"} bc-send-btn gap-2`}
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
									className="px-[5px] py-px rounded bg-[color-mix(in_oklch,var(--ds-surface)_18%,transparent)] font-sans text-(length:--ds-text-caption) leading-[1.4]"
									aria-hidden="true"
								>
									{keyCombo(["mod", "enter"])}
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
							drift={!!(dry?.drift || dry?.reconfirm)}
							everyone={everyone}
							onCancel={() => setSendState(IDLE)}
							onConfirm={() =>
								sendState.phase === "confirm" &&
								void send({
									...sendState.request,
									clientId: undefined,
									resolveToken: sendState.preview.resolveToken,
								})
							}
							inlineClassName="confirm-inline flex flex-wrap items-center gap-x-2.5 gap-y-2 min-w-0 px-3 py-2.5 rounded-[var(--ds-radius-md)] bg-(--ds-surface-2) text-foreground [&_.spacer]:flex-1"
							cancelClassName={mobile ? "m-btn gray small" : "ds-btn is-sm"}
							confirmClassName={
								mobile ? "m-btn small" : "ds-btn is-sm is-primary"
							}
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
	items: {
		key: string;
		cls: string;
		count: number;
		word: string;
		why?: string;
	}[];
}) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const explained = items.filter((it) => it.why);
	return (
		<div className="bc-legend-wrap flex flex-wrap items-center gap-x-3.5 gap-y-1 min-w-0">
			<ul
				className="bc-legend flex flex-wrap gap-x-3.5 gap-y-1 min-w-0 m-0 p-0 list-none text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] ds-num"
				aria-label={ariaLabel}
			>
				{items.map((it) => (
					<li
						key={it.key}
						className="inline-flex items-center gap-1.5"
						title={it.why}
					>
						<span
							className={`bc-glyph !static !border-0 size-2.5 ${it.cls}`}
							aria-hidden="true"
						/>
						{num(it.count)} {it.word.toLowerCase()}
					</li>
				))}
			</ul>
			{explained.length > 0 && (
				<button
					type="button"
					className="bc-legend-help"
					aria-expanded={open}
					aria-controls={id}
					onClick={() => setOpen(!open)}
				>
					{open ? "Hide meanings" : "What do these mean?"}
				</button>
			)}
			{open && (
				<dl className="bc-legend-why" id={id}>
					{explained.map((it) => (
						<div key={it.key}>
							<dt>
								<span
									className={`bc-glyph !static !border-0 size-2.5 ${it.cls}`}
									aria-hidden="true"
								/>
								{it.word}
							</dt>
							<dd>{it.why}</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}

interface MachineCardFace {
	id: string;
	title: string;
	harness?: string | null;
	glyphCls: string;
	state?: string;
}

function CardHead({ label, count }: { label: string; count?: number }) {
	return (
		<span className="flex items-baseline justify-between gap-2">
			<span className="min-w-0 font-semibold text-[length:var(--ds-text-body)] ds-ellipsis">
				{label}
			</span>
			{count !== undefined && (
				<span className="text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] ds-num">
					{num(count)}
				</span>
			)}
		</span>
	);
}

function MachineCards({
	cards,
	moreMachines,
	moreAgents,
	onMore,
}: {
	cards: { machine: string; count: number; faces: MachineCardFace[] }[];
	moreMachines: number;
	moreAgents?: number;
	/** Opens the machine filter. Without it the tile is plain text. */
	onMore?: () => void;
}) {
	return (
		<ul className={CLS.map}>
			{cards.map((c) => {
				const faces = c.faces.slice(0, FACES);
				const more = c.count - faces.length;
				return (
					<li key={c.machine} className="bc-card">
						<CardHead label={c.machine} count={c.count} />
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
				<li className="bc-more">
					{onMore ? (
						<button type="button" className="bc-card is-more" onClick={onMore}>
							<CardHead
								label={plural(moreMachines, "more machine")}
								count={moreAgents}
							/>
							<span className="text-[var(--ds-link)] text-[length:var(--ds-text-footnote)] leading-[var(--ds-text-footnote-lh)]">
								Choose machines
							</span>
						</button>
					) : (
						<span className="bc-card is-more">
							<CardHead
								label={plural(moreMachines, "more machine")}
								count={moreAgents}
							/>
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
			why: WAKE[k].why,
		}));
	return <LegendList ariaLabel="What happens on send" items={items} />;
}

function AudienceMapImpl({
	selector,
	total,
	machineFacet,
	chosen,
	items,
	priority,
	onNarrow,
}: {
	selector: string;
	total: number | undefined;
	machineFacet: Facet | undefined;
	chosen: string[] | null;
	items: AgentRow[];
	priority: Priority;
	onNarrow: () => void;
}) {
	const values = (machineFacet?.values ?? []).filter(
		(v) => v.count > 0 && (!chosen || chosen.includes(v.value)),
	);
	const shown = values.slice(0, CARDS);
	const byMachine = groupBy(items, (a) => a.machine ?? "");
	const [samples, setSamples] = useState<Record<string, AgentRow[]>>({});
	const missing = shown
		.filter(
			(v) => (byMachine.get(v.value)?.length ?? 0) < Math.min(v.count, FACES),
		)
		.map((v) => v.value)
		.slice(0, 12);
	useAbortEffect(
		(signal) => {
			if (!missing.length) return;
			for (const m of missing) {
				const sel =
					selector === "*" ? `machine=${m}` : `${selector} machine=${m}`;
				api
					.agents({ selector: sel, limit: FACES, sort: "attention" }, signal)
					.then((p) =>
						setSamples((prev) => ({ ...prev, [`${selector}|${m}`]: p.items })),
					)
					.catch(() => {});
			}
		},
		[`${selector}\u0000${missing.join(",")}`],
	);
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
				No agents match. Remove a filter to reach more agents.
			</p>
		);
	if (total === undefined || !machineFacet)
		return (
			<ul className={CLS.map} aria-hidden="true">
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
			moreMachines={rest.length + (chosen ? 0 : machineFacet.more)}
			moreAgents={total - shown.reduce((s, v) => s + v.count, 0)}
			onMore={onNarrow}
		/>
	);
}

function ResultsBoardImpl({
	messageId,
	total,
	known,
}: {
	messageId: string;
	total: number;
	known: Map<string, AgentRow>;
}) {
	const { data: r } = useReceipts(messageId);
	const [all, setAll] = useState<ReceiptRow[]>([]);
	// The receipts after the first page are loaded again when the totals change.
	const states = useDebounced(JSON.stringify(r?.nextCursor && r.totals), 500);
	useAbortEffect(
		(signal) => {
			if (!r?.nextCursor) return;
			void allReceipts(messageId, r)
				.then((rows) => {
					if (!signal.aborted) setAll(rows);
				})
				.catch(() => {});
		},
		[messageId, states],
	);
	const rows = new Map(
		[...all, ...(r?.items ?? [])].map((it) => [it.agentId, it]),
	);
	const machines = [
		...groupBy([...rows.values()], (it) => it.machine).entries(),
	].sort((a, b) => b[1].length - a[1].length);
	const shown = machines.slice(0, CARDS);
	const totals = r?.totals ?? { queued: total };
	return (
		<section className={CLS.audience} aria-label="Delivery">
			<div className="bc-aud-head flex flex-wrap items-baseline gap-x-[18px] gap-y-1.5">
				<strong className="text-[length:var(--ds-text-headline)] font-semibold ds-num">
					{plural(r?.total ?? total, "agent")}
				</strong>
				<LegendList
					ariaLabel="Delivery so far"
					items={RESULT_ORDER.filter((k) => totals[k]).map((k) => ({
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
	useEffect(() => {
		if (mobile) return;
		const down = (e: PointerEvent) => {
			const t = e.target as Element;
			if (!ref.current?.contains(t) && !t.closest?.(".bc-sentence")) onClose();
		};
		addEventListener("pointerdown", down);
		return () => removeEventListener("pointerdown", down);
	}, [mobile]);
	useEffect(() => {
		if (focus)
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
							? mobile
								? "Narrow it down: an agent name"
								: "Narrow it down: a name, ~text or key=value"
							: mobile
								? "Add an agent name"
								: "Add: a name, ~text or key=value"
					}
					aria-label="Add filter"
					// biome-ignore lint/a11y/noAutofocus: opened to type in it
					autoFocus={!focus && !mobile}
					onChange={(e) => onAddText(e.currentTarget.value)}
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
							aria-label={FACET_NAMES[f]}
							data-facet-section={f}
						>
							<header className="flex items-center gap-2 min-w-0 mb-1.5">
								<span
									className={`ds-label-cap ${f === focus ? "text-(--ds-link)" : ""}`}
								>
									{FACET_NAMES[f]}
								</span>
								{mobile ? (
									<button
										type="button"
										className="link ml-auto min-h-[var(--ds-hit)] px-1 border-0 bg-transparent text-(--m-tint,var(--ds-link)) [font:inherit]"
										onClick={() => onPicker(f)}
									>
										All {data ? num(distinctOf(data)) : ""} ›
									</button>
								) : (
									(q || (data && distinctOf(data) > 8)) && (
										<label className="inline-flex items-center gap-1 ml-auto text-muted-foreground [&_svg]:size-[13px]">
											<SearchIcon aria-hidden="true" />
											<input
												className="w-[140px] min-w-0 border-0 bg-transparent text-foreground text-(length:--ds-text-footnote) outline-0"
												value={q}
												placeholder={
													data
														? `Search ${plural(distinctOf(data), FACET_NAMES[f].toLowerCase())}`
														: "Search"
												}
												aria-label={`Search ${FACET_NAMES[f].toLowerCase()}`}
												onChange={(e) => onSearch(f, e.currentTarget.value)}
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
									<span className="text-[var(--ds-text-2)] text-[length:var(--ds-text-footnote)] leading-7">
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
	useAbortEffect(
		(signal) =>
			void api
				.facets({ selector, facet: facet as FacetKey, q: dq, top: 60 }, signal)
				.then(setData)
				.catch(() => {}),
		[dq, selector],
	);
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
					onChange={(e) => setQ(e.currentTarget.value)}
				/>
			</label>
			<ul className="picker-list">
				{data?.values.map((v) => (
					<li key={v.value}>
						<label className="picker-row">
							<input
								type="checkbox"
								checked={has(query, facet, v.value)}
								onChange={() => onToggle(v.value)}
							/>
							<span className="name">{facetLabel(facet, v.value)}</span>
							<span className="fcount">{num(v.count)}</span>
						</label>
					</li>
				))}
			</ul>
		</BuilderDialogFrame>
	);
}

export default observer(BuilderImpl);
const FacetPicker = observer(FacetPickerImpl);
const AudienceMap = observer(AudienceMapImpl);
const ResultsBoard = observer(ResultsBoardImpl);
const WhoPanel = observer(WhoPanelImpl);
