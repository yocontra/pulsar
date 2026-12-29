import {
	BotIcon,
	BrainCircuitIcon,
	ChevronRightIcon,
	CircleHelpIcon,
	CircleSlashIcon,
	ClockIcon,
	CodeIcon,
	FilePenLineIcon,
	FilePlusIcon,
	FileTextIcon,
	FolderTreeIcon,
	GlobeIcon,
	ImageIcon,
	ListChecksIcon,
	MapIcon,
	NotebookPenIcon,
	PlugIcon,
	SearchIcon,
	SendIcon,
	SparklesIcon,
	SquareTerminalIcon,
	WrenchIcon,
	XIcon,
} from "lucide-react";
import { Collapsible } from "radix-ui";
import { lazy, type ReactNode, Suspense, useContext, useMemo } from "react";
import { scriptResult, soleTool } from "../../../src/transcripts/command.ts";
import {
	describeCall,
	editStats,
	patchFiles,
	resultFacts,
	type ToolKind,
	type ToolLine,
	toolKind,
	toolLabel,
} from "../../../src/transcripts/describe.ts";
import {
	readableToolInput,
	readableToolText,
} from "../../../src/transcripts/tool-text.ts";
import type { TranscriptEvent } from "../api/types.ts";
import type { Item } from "../data/items.ts";
import { fileRoute, insideFolder } from "../lib/file-links.ts";
import { sentence } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { stripAnsi } from "../render/ansi.ts";
import { FileRefAgent, resolvePath } from "../render/file-ref.tsx";
import { InlineCode } from "../render/highlight.tsx";
import { MessageParticipant } from "./subagent-colors.tsx";
import type { BodyProps } from "./tools/bodies.tsx";
import { HARNESS_TOOL_CARDS } from "./tools/harness-cards.ts";
import { mcpView } from "./tools/mcp.ts";
import { pulsarCard } from "./tools/PulsarHead.tsx";

export { type ToolKind, toolKind, toolLabel };

const ICON: Record<ToolKind, ReactNode> = {
	shell: <SquareTerminalIcon />,
	code: <CodeIcon />,
	read: <FileTextIcon />,
	image: <ImageIcon />,
	edit: <FilePenLineIcon />,
	patch: <FilePenLineIcon />,
	write: <FilePlusIcon />,
	notebook: <NotebookPenIcon />,
	search: <SearchIcon />,
	list: <FolderTreeIcon />,
	websearch: <GlobeIcon />,
	fetch: <GlobeIcon />,
	todo: <ListChecksIcon />,
	plan: <MapIcon />,
	question: <CircleHelpIcon />,
	task: <BotIcon />,
	message: <SendIcon />,
	wait: <ClockIcon />,
	skill: <SparklesIcon />,
	tools: <WrenchIcon />,
	mcp: <PlugIcon />,
	advisor: <BrainCircuitIcon />,
	other: <WrenchIcon />,
};

const loadBody = () => import("./tools/bodies.tsx");
const ToolBody = lazy(loadBody);

export function PathText({ path }: { path: string }) {
	const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	return (
		<span className="ds-path ds-file-path" title={path}>
			{i >= 0 && <span className="ds-path-dir">{path.slice(0, i + 1)}</span>}
			<span className="ds-path-base">{path.slice(i + 1)}</span>
		</span>
	);
}

function UrlText({ url }: { url: string }) {
	try {
		const u = new URL(url);
		return (
			<span className="ds-path" title={url}>
				<span className="ds-path-base">{u.hostname.replace(/^www\./, "")}</span>
				<span className="ds-path-dir">
					{u.pathname === "/" ? "" : u.pathname}
					{u.search}
				</span>
			</span>
		);
	} catch {
		return <span>{url}</span>;
	}
}

function Target({ line }: { line: ToolLine }) {
	const agent = useContext(FileRefAgent);
	const t = line.target;
	if (!t) return null;
	// The terminal body and copy action retain the exact command.
	const preview =
		t.as === "cmd"
			? t.text.replace(
					/^cd\s+(?:[\w./~+-]+|'[^'\n]+'|"[^"$`\n]+")\s*&&\s*(?=\S)/,
					"",
				)
			: t.text;
	const first = preview.split("\n")[0]!;
	if (t.as === "code" || t.as === "cmd")
		return (
			<InlineCode
				code={first + (preview.includes("\n") ? " …" : "")}
				lang={t.as === "cmd" ? "bash" : (t.lang ?? "text")}
				className="ds-tool-cmd"
			/>
		);
	if (t.as === "path") {
		const inside =
			agent?.id && agent.cwd
				? insideFolder(resolvePath(first, agent.cwd), agent.cwd)
				: null;
		const open = (e: React.MouseEvent | React.KeyboardEvent) => {
			if (!agent?.id || inside === null) return;
			e.preventDefault();
			e.stopPropagation();
			navigate(fileRoute(agent.id, inside));
		};
		return (
			<span className="ds-tool-target mono">
				{agent?.id && inside !== null ? (
					<span
						role="link"
						tabIndex={0}
						className="file-ref"
						title={`Open ${inside || "the agent's folder"}`}
						onClick={open}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") open(e);
						}}
					>
						<PathText path={first} />
					</span>
				) : (
					<PathText path={first} />
				)}
			</span>
		);
	}
	if (t.as === "url")
		return (
			<span className="ds-tool-target mono">
				<UrlText url={first} />
			</span>
		);
	if (t.as === "query")
		return (
			<span className="ds-tool-target">
				<code className="ds-tool-q">{first}</code>
			</span>
		);
	return (
		<span className={`ds-tool-target${t.as === "name" ? " mono" : ""}`}>
			{first}
		</span>
	);
}

export function DiffStat({
	added,
	removed,
}: {
	added: number;
	removed: number;
}) {
	return (
		<span className="ds-diffstat" title={`${added} added, ${removed} removed`}>
			<span className="add">+{added}</span>
			{removed > 0 && (
				<>
					{" "}
					<span className="del">−{removed}</span>
				</>
			)}
		</span>
	);
}

const STATUS_FACT =
	/^(denied|interrupted|timed out|failed|stopped|in background|running|exit|lines|no matches)\b/;

function Facts({ parts, error }: { parts: string[]; error?: boolean }) {
	return (
		<span className={`ds-tool-sum${error ? " is-error" : ""}`}>
			{parts.map((p, i) => (
				<span key={i}>
					{(STATUS_FACT.test(p) ? sentence(p) : p).replace(
						/(\d)(ms|s)\b/,
						"$1 $2",
					)}
				</span>
			))}
		</span>
	);
}

const CALL_VERB =
	/^(Ran|Running|Read|Edited|Wrote|Searched|Fetched|Subagent|Patched|Called|Updated|Asked|Proposed|Loaded|Messaged|Waited|Listed|Found|Viewed|Checked|Stopped|Watched|Created|Deleted|Added|Started|Sent)\b/;

function summaryFacts(summary: string, name: string): string[] {
	const parts = summary.split(" · ").filter(Boolean);
	if (parts.length && (CALL_VERB.test(parts[0]!) || parts[0] === name))
		parts.shift();
	return parts.filter((p) => p !== "exit 0" && p !== "error");
}

function textOf(ev: TranscriptEvent | undefined): string {
	if (!ev) return "";
	return ev.images?.length || ev.documents?.length
		? ev.text.replace(/\[(image|document)\]/g, "").trim()
		: ev.text;
}

type State = "running" | "done" | "error" | "denied" | "stopped";

const STATE_SR: Record<Exclude<State, "done">, string> = {
	running: ", running",
	denied: ", denied",
	stopped: ", interrupted",
	error: ", failed",
};

function cardState(
	detail: BodyProps["detail"],
	isError: boolean,
	done: boolean,
): State {
	if (detail?.denied) return "denied";
	if (detail?.interrupted) return "stopped";
	if (isError) return "error";
	return done ? "done" : "running";
}

export function ToolCard({
	item,
	layout = "unified",
	renderImages,
	childLink,
	defaultOpen,
	harness,
	agentCwd,
}: {
	item: Extract<Item, { t: "tool" }>;
	agentCwd?: string | null;
	harness?: string | null;
	layout?: "split" | "unified";
	renderImages?: (ev: TranscriptEvent) => ReactNode;
	childLink?: ReactNode;
	defaultOpen?: boolean;
}) {
	const call = item.call;
	const res = item.result;
	const ownName = call?.tool?.name ?? res?.tool?.name ?? "tool";
	const protocolKind = res?.tool?.protocolKind ?? call?.tool?.protocolKind;
	const rawInput = call?.tool?.input;
	// A script that only makes one call is shown as that call.
	const sole = useMemo(() => soleTool(ownName, rawInput), [ownName, rawInput]);
	const name = sole?.tool ?? ownName;
	const input = useMemo(
		() => (sole ? sole.input : readableToolInput(rawInput)),
		[sole, rawInput],
	);
	const detail = res?.tool?.detail ?? call?.tool?.detail;
	const isError = !!(res?.tool?.isError ?? call?.tool?.isError);
	const done = !!res || !!call?.tool?.done || call?.tool?.isError !== undefined;
	const edits =
		!isError && !detail?.denied && !detail?.interrupted
			? detail?.edits
			: undefined;
	const line = useMemo(
		() =>
			edits?.length
				? {
						...describeCall("edit", { path: edits[0]!.path }, { done: true }),
						...(edits.length === 1 && {
							verb: {
								added: "Created",
								modified: "Edited",
								deleted: "Deleted",
								moved: "Moved",
							}[edits[0]!.status],
						}),
						...(edits.length > 1 && {
							target: { as: "text" as const, text: `${edits.length} files` },
						}),
					}
				: call
					? describeCall(name, input, {
							protocolKind,
							done:
								done &&
								!(
									isError &&
									/^(edit|patch|write|notebook)$/.test(
										toolKind(name, protocolKind),
									)
								) &&
								!detail?.denied &&
								!detail?.interrupted,
						})
					: ({
							kind: toolKind(name, protocolKind),
							verb: name === "tool" ? "Tool result" : toolLabel(name),
							facts: [],
						} as ToolLine),
		[
			call,
			name,
			input,
			done,
			isError,
			detail?.denied,
			detail?.interrupted,
			protocolKind,
			edits,
		],
	);
	const custom =
		(harness ? HARNESS_TOOL_CARDS.get(harness) : undefined)?.[name] ??
		pulsarCard(name);
	const kind = edits?.length ? "edit" : (custom?.kind ?? line.kind);
	const mcp = useMemo(
		() => (kind === "mcp" && !custom ? mcpView(name, input) : null),
		[kind, custom, name, input],
	);
	const text = readableToolText(textOf(res));
	const out = sole ? scriptResult(text).output : text;
	const summary = readableToolText(
		res?.tool?.summary ?? call?.tool?.summary ?? "",
	);
	const state = cardState(detail, isError, done);

	const stat = useMemo(() => {
		if (edits?.length) {
			let added = 0,
				removed = 0;
			for (const edit of edits) {
				if (!edit.patch) return null;
				for (const row of edit.patch.split("\n")) {
					if (row.startsWith("+")) added++;
					else if (row.startsWith("-")) removed++;
				}
			}
			return { added, removed };
		}
		if (!call || (kind !== "edit" && kind !== "patch" && kind !== "write"))
			return null;
		if (kind === "patch") {
			const a =
				input && typeof input === "object"
					? (input as Record<string, unknown>)
					: {};
			const files = patchFiles(
				typeof input === "string" ? input : String(a.input ?? a.patch ?? ""),
			);
			return {
				added: files.reduce((n, f) => n + f.added, 0),
				removed: files.reduce((n, f) => n + f.removed, 0),
			};
		}
		if (kind === "write") {
			const c = (input as Record<string, unknown> | undefined)?.content;
			const n =
				typeof c === "string" && c
					? c.replace(/\n$/, "").split("\n").length
					: 0;
			return { added: n, removed: 0 };
		}
		return editStats(input);
	}, [call, kind, input, edits]);

	const facts = detail
		? resultFacts(kind, detail, isError)
		: done && res
			? summaryFacts(summary, name)
			: [];
	const callFacts = line.facts.filter(
		(f) => !/^[+]\d+ −\d+$/.test(f) && !/^\d+ lines?$/.test(f),
	);
	const resultOnly = facts.filter(
		(f) =>
			!callFacts.includes(f) &&
			!(
				callFacts.some((c) => c.startsWith("lines ")) && /^\d+ lines?$/.test(f)
			),
	);
	const meta =
		state === "denied" || state === "stopped" || state === "error"
			? facts.length
				? facts
				: [state === "error" ? "failed" : state]
			: [...callFacts, ...resultOnly];
	const props: BodyProps = {
		name,
		input,
		output: kind === "shell" || kind === "code" ? out : stripAnsi(out),
		detail,
		isError,
		layout,
		done,
		retryable:
			!!call &&
			!call.tool?.truncated &&
			input === rawInput &&
			!!res?.tool?.detail?.interrupted &&
			!res.tool.detail.denied,
		agentCwd,
		...(call?.tool?.cwd ? { callCwd: call.tool.cwd } : {}),
	};

	return (
		<Collapsible.Root
			className={`ev tool ds-tool k-${kind} is-${state}${isError ? " is-error" : ""}${custom?.className ? ` ${custom.className}` : ""}`}
			data-tool={name}
			defaultOpen={defaultOpen}
		>
			<Collapsible.Trigger
				className="ds-tool-head"
				title={call?.tool?.title ?? res?.tool?.title}
				onPointerEnter={loadBody}
				onFocus={loadBody}
			>
				<span className="ds-tool-icon" aria-hidden="true">
					{state === "denied" || state === "stopped" ? (
						<CircleSlashIcon />
					) : (
						(custom?.icon ?? ICON[mcp?.icon ?? kind])
					)}
				</span>
				{mcp ? (
					<>
						<span className="ds-tool-verb">{mcp.title}</span>
						<span className="ds-tool-main">{mcp.preview}</span>
						<span className="ds-tool-meta tool-summary">
							{state === "denied" ||
							state === "stopped" ||
							state === "error" ? (
								<Facts
									parts={[state === "error" ? "failed" : state]}
									error={state === "error"}
								/>
							) : null}
							<span className="mcp-provider">{mcp.provider}</span>
						</span>
					</>
				) : custom?.Head && call ? (
					<custom.Head
						name={name}
						input={input}
						output={props.output}
						isError={isError}
						done={done}
						{...(res && call.ts && res.ts >= call.ts
							? { ms: res.ts - call.ts }
							: {})}
						{...(state === "denied" || state === "stopped"
							? { stateFacts: meta.map((f) => sentence(f)) }
							: {})}
					/>
				) : (
					<>
						<span className="ds-tool-verb">{line.verb}</span>
						<span className="ds-tool-main">
							{kind === "message" && line.target?.as === "name" ? (
								<MessageParticipant address={line.target.text} />
							) : (
								<Target line={line} />
							)}
						</span>
						<span className="ds-tool-meta tool-summary">
							{stat && (stat.added || stat.removed) && state === "done" ? (
								<DiffStat added={stat.added} removed={stat.removed} />
							) : meta.length ? (
								<Facts parts={meta} error={state === "error"} />
							) : null}
						</span>
					</>
				)}
				<span className="ds-tool-state" aria-hidden="true">
					{state === "running" ? (
						<span className="ds-spin" />
					) : state === "error" && !meta.length ? (
						<XIcon />
					) : null}
				</span>
				{state !== "done" && <span className="sr-only">{STATE_SR[state]}</span>}
				<ChevronRightIcon className="ds-tool-chev" aria-hidden="true" />
			</Collapsible.Trigger>
			<Collapsible.Content className="ds-tool-body">
				<Suspense fallback={<div className="ds-tool-note">Loading…</div>}>
					{custom?.Body && call ? (
						<custom.Body {...props} />
					) : (
						<ToolBody
							{...props}
							kind={kind}
							hasCall={!!call}
							truncated={res?.tool?.truncated}
						/>
					)}
				</Suspense>
				{childLink}
				{res?.tool?.truncated && (
					<p className="ds-tool-note">
						Output was cut to the first 4 KB by the agent's machine.
					</p>
				)}
			</Collapsible.Content>
			{(res?.images?.length || res?.documents?.length) && renderImages ? (
				<div className="tool-images ds-tool-images">{renderImages(res)}</div>
			) : null}
		</Collapsible.Root>
	);
}
