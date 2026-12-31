import {
	CheckIcon,
	CircleSlashIcon,
	ExternalLinkIcon,
	FileIcon,
} from "lucide-react";
import { lazy, type ReactNode, Suspense, useMemo } from "react";
import { commandRun } from "../../../../src/transcripts/command.ts";
import {
	type PatchFile,
	patchFiles,
	patchText,
	type Question,
	questions,
	scriptLanguage,
	shellCommand,
	type ToolKind,
	todos,
	toolPath,
} from "../../../../src/transcripts/describe.ts";
import { messageContent } from "../../../../src/transcripts/tool-text.ts";
import type { ToolDetail } from "../../api/types.ts";
import { parsePatch } from "../../changes/patch.ts";
import { plural } from "../../lib/format.ts";
import { CodeBlock, TerminalBlock } from "../../render/CodeBlock.tsx";
import { Diff, DiffBody } from "../../render/Diff.tsx";
import { langForPath, useTokens } from "../../render/highlight.tsx";
import { MessageResponse } from "../../render/message.tsx";
import { Checklist } from "../Checklist.tsx";
import { CommandBody } from "./CommandBody.tsx";
import { browserStep, mcpView } from "./mcp.ts";
import { readCells } from "./notebook.ts";

export { CommandBody } from "./CommandBody.tsx";

const JsonView = lazy(() => import("./JsonView.tsx"));
const NotebookCells = lazy(() => import("./Notebook.tsx"));

const str = (v: unknown) => (typeof v === "string" ? v : "");
export const rec = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};

export interface BodyProps {
	name: string;
	input: unknown;
	output: string;
	detail?: ToolDetail;
	isError: boolean;
	layout: "split" | "unified";
	done: boolean;
	retryable?: boolean;
	agentCwd?: string | null;
	callCwd?: string;
}

const Loading = () => <div className="ds-tool-note">Loading…</div>;
const settled = (p: BodyProps) =>
	!!p.detail?.denied || !!p.detail?.interrupted || p.isError;
const FILE_ICON = (
	<FileIcon
		className="flex-none size-[13px] text-[var(--ds-text-3)]"
		aria-hidden="true"
	/>
);
const ProseBox = ({ text, scroll }: { text: string; scroll?: boolean }) => (
	<div
		className={`min-w-0 px-0.5 [overflow-wrap:anywhere]${scroll ? " max-h-[22rem] overflow-x-hidden overflow-y-auto" : ""}`}
	>
		<MessageResponse>{text}</MessageResponse>
	</div>
);

function asJson(text: string): unknown {
	const t = text.trim();
	if (!(t.startsWith("{") || t.startsWith("["))) return undefined;
	try {
		return JSON.parse(t) as unknown;
	} catch {
		return undefined;
	}
}

export const errorText = (text: string) =>
	text
		.replace(/<\/?tool_use_error>/g, "")
		.replace(/^Error:\s*/i, "")
		.trim();

export function StateNote({
	detail,
	isError,
	output,
}: Pick<BodyProps, "detail" | "isError" | "output">) {
	if (detail?.denied || detail?.interrupted) {
		const denied = !!detail.denied;
		return (
			<p
				className={`ds-tool-state-note ${denied ? "is-denied bg-[var(--ds-caution-soft)] text-[var(--ds-caution-text)]" : "is-stopped bg-[var(--ds-surface-2)] text-[var(--ds-text-2)]"} flex items-center gap-2 m-0 px-2.5 py-2 rounded-[var(--ds-radius-sm)] text-[length:var(--ds-text-secondary)] [&>svg]:flex-none [&>svg]:size-[15px]`}
				role="note"
			>
				<CircleSlashIcon aria-hidden="true" />
				{denied
					? "Not run: permission was denied."
					: "Stopped before it finished."}
			</p>
		);
	}
	return isError && output.trim() ? (
		<CodeBlock
			className="tool-out"
			code={errorText(output)}
			tone="error"
			title="Error"
			maxLines={14}
		/>
	) : null;
}

export function shellStatus(p: BodyProps): string | undefined {
	const d = p.detail;
	if (d?.denied) return "Denied";
	if (d?.interrupted) return "Interrupted";
	if (d?.timedOutMs)
		return d.timedOutMs % 60_000 === 0
			? `Timed out after ${d.timedOutMs / 60_000} min`
			: `Timed out after ${Math.round(d.timedOutMs / 1000)} s`;
	if (d?.background) return "In background";
	if (d?.exitCode !== undefined && d.exitCode !== 0)
		return `Exit ${d.exitCode}`;
	return p.isError ? "Failed" : undefined;
}

export const shellOutput = (text: string) =>
	text.replace(/\n?Exit code:? -?\d+\s*$/i, "");

export function ShellBody(p: BodyProps) {
	const a = rec(p.input);
	const cmd = shellCommand(p.input);
	const title = str(a.description) || str(a.i);
	if (p.detail?.denied || p.detail?.interrupted)
		return (
			<>
				{cmd && (
					<TerminalBlock command={cmd} title={title} status={shellStatus(p)} />
				)}
				<StateNote {...p} />
			</>
		);
	if (!cmd)
		return p.output ? (
			<CodeBlock
				className="tool-out"
				code={p.output}
				tone={p.isError ? "error" : "terminal"}
				title={p.isError ? "Error" : "Output"}
				maxLines={14}
			/>
		) : null;
	return (
		<TerminalBlock
			command={cmd}
			output={shellOutput(p.output)}
			title={title}
			failed={p.isError}
			status={shellStatus(p)}
		/>
	);
}

export function CodeBody(p: BodyProps) {
	if (commandRun(p.name, p.input)?.script) return <CommandBody {...p} />;
	const bare = typeof p.input === "string";
	const script = bare ? (p.input as string) : str(rec(p.input).code);
	return (
		<>
			{script && (
				<CodeBlock
					code={script}
					lang={scriptLanguage(p.input, p.name)}
					title={bare ? "Script" : undefined}
					maxLines={14}
					format
				/>
			)}
			{settled(p) ? (
				<StateNote {...p} />
			) : p.output.trim() ? (
				<CodeBlock
					className="tool-out"
					code={p.output.replace(
						/^Script completed\nWall time [^\n]*\nOutput:\n?/,
						"",
					)}
					tone="terminal"
					title="Output"
					maxLines={14}
				/>
			) : null}
		</>
	);
}

export function fileText(output: string): { text: string; start: number } {
	const clean = output
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\n?/g, "")
		.replace(/\n$/, "");
	const lines = clean.split("\n");
	const num = /^\s*(\d+)(?:\t|→)/;
	if (lines.length && lines.every((l) => num.test(l) || l === "")) {
		const first = num.exec(lines[0] ?? "");
		return {
			text: lines.map((l) => l.replace(num, "")).join("\n"),
			start: first ? Number(first[1]) : 1,
		};
	}
	return { text: clean, start: 1 };
}

export function ReadBody(p: BodyProps) {
	const path = toolPath(p.input);
	if (settled(p)) return <StateNote {...p} />;
	if (!p.output.trim()) return null;
	if (/\.ipynb$/i.test(path)) {
		const cells = readCells(p.output);
		if (cells.length)
			return (
				<Suspense fallback={<Loading />}>
					<NotebookCells cells={cells} />
				</Suspense>
			);
	}
	const { text, start } = fileText(p.output);
	return (
		<CodeBlock
			className="tool-out"
			code={text}
			lang={langForPath(path)}
			title={path.split("/").pop() || "File"}
			lineNumbers
			startLine={start}
			maxLines={16}
		/>
	);
}

export function editPairs(
	input: unknown,
): Array<{ before: string; after: string }> {
	const a = rec(input);
	return (Array.isArray(a.edits) ? a.edits : [a]).map((e) => {
		const o = rec(e);
		return {
			before:
				str(o.old_string) ||
				str(o.oldText) ||
				str(o.old_str) ||
				str(o.oldString),
			after:
				str(o.new_string) ||
				str(o.newText) ||
				str(o.new_str) ||
				str(o.newString),
		};
	});
}

function RecordedFile({
	path,
	patch,
	layout,
}: {
	path: string;
	patch?: string;
	layout: BodyProps["layout"];
}) {
	const parsed = useMemo(() => parsePatch(patch ?? ""), [patch]);
	const lang = langForPath(path);
	const a = useTokens(parsed.before, lang),
		b = useTokens(parsed.after, lang);
	return (
		<div className="ds-stack gap-1">
			<div className="ds-edit-label mx-0.5 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
				{path}
			</div>
			{patch ? (
				<DiffBody items={parsed.items} A={a} B={b} numbers layout={layout} />
			) : (
				<p className="ds-tool-note">No recorded lines are available.</p>
			)}
		</div>
	);
}

export function EditBody(p: BodyProps) {
	const lang = langForPath(toolPath(p.input));
	const pairs = useMemo(
		() => editPairs(p.input).filter((e) => e.before || e.after),
		[p.input],
	);
	if (p.done && !settled(p) && p.detail?.edits?.length)
		return (
			<>
				{p.detail.edits.map((e, i) => (
					<RecordedFile
						key={i}
						path={e.path}
						patch={e.patch}
						layout={p.layout}
					/>
				))}
			</>
		);
	if (!pairs.length) return <GenericBody {...p} />;
	return (
		<>
			{settled(p) && <StateNote {...p} />}
			{pairs.map((e, i) => (
				<div key={i} className="ds-stack gap-1">
					{pairs.length > 1 && (
						<div className="ds-edit-label mx-0.5 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
							Edit {i + 1} of {pairs.length}
						</div>
					)}
					<Diff
						before={e.before}
						after={e.after}
						lang={lang}
						layout={p.layout}
					/>
				</div>
			))}
		</>
	);
}

function WriteBody(p: BodyProps) {
	const path = toolPath(p.input);
	return (
		<>
			{settled(p) && <StateNote {...p} />}
			<CodeBlock
				code={str(rec(p.input).content)}
				lang={langForPath(path)}
				title={path || "New file"}
				lineNumbers
				maxLines={16}
			/>
		</>
	);
}

function patchSides(f: PatchFile) {
	const before: string[] = [],
		after: string[] = [];
	for (const line of f.lines) {
		if (line.startsWith("@@")) continue;
		const sign = line[0],
			text = line.slice(1);
		if (sign !== "+") before.push(text);
		if (sign !== "-") after.push(text);
	}
	return { before: before.join("\n"), after: after.join("\n") };
}

const OP: Record<PatchFile["op"], string> = {
	add: "Added",
	update: "Changed",
	delete: "Deleted",
};
const OP_TONE: Record<PatchFile["op"], string> = {
	add: "ds-tone-ok",
	update: "bg-[var(--ds-surface-2)] text-[var(--ds-text-2)]",
	delete: "ds-tone-danger",
};

export function PatchBody(p: BodyProps) {
	const patch = patchText(p.input);
	const files = useMemo(() => patchFiles(patch), [patch]);
	return (
		<>
			{settled(p) && <StateNote {...p} />}
			{files.map((f) => {
				const sides = patchSides(f);
				return (
					<section key={f.path} className="ds-patch-file ds-stack gap-1.5">
						<header className="ds-row mx-0.5 text-[length:var(--ds-text-secondary)]">
							<span
								className={`ds-pill flex-none font-medium ${OP_TONE[f.op]}`}
							>
								{f.moveTo ? "Moved" : OP[f.op]}
							</span>
							<span className="flex-1 ds-ellipsis mono text-[calc(var(--ds-text-code)-0.5px)]">
								{f.path}
								{f.moveTo ? ` → ${f.moveTo}` : ""}
							</span>
							{(f.added > 0 || f.removed > 0) && (
								<span className="ds-diffstat">
									<span className="add">+{f.added}</span>
									{f.removed > 0 && <span className="del">−{f.removed}</span>}
								</span>
							)}
						</header>
						{f.op === "delete" ? (
							<p className="ds-tool-note">The file was deleted.</p>
						) : f.op === "add" ? (
							<CodeBlock
								code={sides.after}
								lang={langForPath(f.path)}
								header={false}
								lineNumbers
								maxLines={16}
							/>
						) : (
							<Diff
								before={sides.before}
								after={sides.after}
								lang={langForPath(f.moveTo ?? f.path)}
								layout={p.layout}
							/>
						)}
					</section>
				);
			})}
		</>
	);
}

function NotebookBody(p: BodyProps) {
	const a = rec(p.input);
	const type = str(a.cell_type);
	return (
		<>
			{settled(p) && <StateNote {...p} />}
			<Suspense fallback={<Loading />}>
				<NotebookCells
					cells={[
						{
							id: str(a.cell_id) || undefined,
							type: type === "markdown" || type === "raw" ? type : "code",
							source: str(a.new_source),
						},
					]}
					mode={str(a.edit_mode) || undefined}
				/>
			</Suspense>
		</>
	);
}

export function grepGroups(output: string): Array<{
	path: string;
	matches: Array<{ line?: number; text: string }>;
}> | null {
	const rows = output.split("\n").filter((l) => l.trim());
	if (!rows.length) return null;
	const groups = new Map<string, Array<{ line?: number; text: string }>>();
	for (const row of rows) {
		const m = /^([^:\n]+?):(\d+)[:-](.*)$/.exec(row);
		if (!m) return null;
		const list = groups.get(m[1]!) ?? [];
		list.push({ line: Number(m[2]), text: m[3]! });
		groups.set(m[1]!, list);
	}
	return [...groups].map(([path, matches]) => ({ path, matches }));
}

const MAX_ROWS = 40;

export function SearchBody(p: BodyProps) {
	if (settled(p)) return <StateNote {...p} />;
	if (!p.output.trim() || p.detail?.count === 0)
		return <p className="ds-tool-note">No matches.</p>;
	const groups = grepGroups(p.output);
	if (!groups) return <ListBody {...p} />;
	return (
		<div className="ds-matches ds-stack gap-2">
			{groups.slice(0, MAX_ROWS).map((g) => (
				<section key={g.path} className="ds-match-file">
					<div className="flex items-center gap-1.5 mx-0.5 text-[var(--ds-text)] text-[calc(var(--ds-text-code)-0.5px)] mono">
						{FILE_ICON}
						{g.path}
						<span className="ds-match-count ml-auto text-[var(--ds-text-3)] font-sans text-[length:var(--ds-text-footnote)]">
							{plural(g.matches.length, "match", "matches")}
						</span>
					</div>
					<ol
						data-hscroll
						className="ds-match-lines mono mt-1 py-1.5 overflow-x-auto rounded-[var(--ds-radius-sm)] bg-[var(--ds-code-bg)] shadow-[inset_0_0_0_1px_var(--ds-code-border)] text-[calc(var(--ds-text-code)-0.5px)] leading-[var(--ds-text-code-lh)]"
					>
						{g.matches.map((m, i) => (
							<li
								key={i}
								className="flex gap-3 px-3 whitespace-pre-wrap [overflow-wrap:anywhere]"
							>
								<span className="ds-ln flex-none min-w-[3ch] text-[var(--ds-text-4)] text-right">
									{m.line}
								</span>
								<span className="ds-match-text">{m.text}</span>
							</li>
						))}
					</ol>
				</section>
			))}
			{groups.length > MAX_ROWS && (
				<p className="ds-tool-note">
					and {plural(groups.length - MAX_ROWS, "more file", "more files")}
				</p>
			)}
		</div>
	);
}

export function ListBody(p: BodyProps) {
	if (settled(p)) return <StateNote {...p} />;
	const rows = p.output
		.split("\n")
		.map((l) => l.replace(/^\s*-\s+/, "").trimEnd())
		.filter((l) => l.trim());
	if (!rows.length) return <p className="ds-tool-note">No files.</p>;
	const shown = rows.slice(0, MAX_ROWS);
	return (
		<div className="ds-files">
			<ul className="mono px-0.5 flex flex-col gap-[3px] text-[calc(var(--ds-text-code)-0.5px)]">
				{shown.map((r, i) => (
					<li key={i} className="flex items-center gap-1.5 min-w-0 ds-ellipsis">
						{FILE_ICON}
						{r}
					</li>
				))}
			</ul>
			{rows.length > shown.length && (
				<p className="ds-tool-note">and {rows.length - shown.length} more</p>
			)}
		</div>
	);
}

function domain(url: string) {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

function WebSearchBody(p: BodyProps) {
	if (settled(p)) return <StateNote {...p} />;
	const links = p.detail?.links ?? [];
	const prose = p.output
		.replace(/^Web search results for query:[^\n]*\n*/i, "")
		.replace(/Links:\s*\[[\s\S]*?\]\s*(?:\n|$)/, "")
		.trim();
	if (!links.length && !prose)
		return p.done ? (
			<p className="ds-tool-note">The search returned no list of results.</p>
		) : null;
	return (
		<>
			{links.length > 0 && (
				<ol className="ds-results flex flex-col gap-0.5">
					{links.map((l) => (
						<li key={l.url}>
							<a
								href={l.url}
								target="_blank"
								rel="noopener noreferrer nofollow"
								className="flex flex-col gap-px px-2 py-1.5 rounded-[var(--ds-radius-sm)] !text-inherit !no-underline hover:bg-[var(--ds-surface-hover)] ds-focus-ring"
							>
								<span className="text-[var(--ds-link)] font-medium [overflow-wrap:anywhere]">
									{l.title}
								</span>
								<span className="inline-flex items-center gap-1 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
									{domain(l.url)}
									<ExternalLinkIcon
										className="size-[11px]"
										aria-hidden="true"
									/>
								</span>
							</a>
						</li>
					))}
				</ol>
			)}
			{prose && <ProseBox text={prose} />}
		</>
	);
}

function FetchBody(p: BodyProps) {
	const prompt = str(rec(p.input).prompt);
	return (
		<>
			{prompt && <p className="ds-tool-desc">Looked for: {prompt}</p>}
			{settled(p) ? (
				<StateNote {...p} />
			) : p.output.trim() ? (
				<ProseBox text={p.output} scroll />
			) : null}
		</>
	);
}

export function TodoBody(p: BodyProps) {
	const list = todos(p.input);
	const why = str(rec(p.input).explanation);
	return (
		<>
			{why && <p className="ds-tool-desc">{why}</p>}
			{list?.length ? (
				<Checklist items={list} />
			) : p.output.trim() ? (
				<CodeBlock code={p.output} tone="terminal" title="Plan" maxLines={14} />
			) : null}
		</>
	);
}

export function PlanBody(p: BodyProps) {
	const plan = str(rec(p.input).plan);
	const approved = /\bapproved\b/i.test(p.output) && !p.isError;
	const rejected = p.isError || /doesn't want|rejected|denied/i.test(p.output);
	return (
		<>
			{plan && (
				<div className="ds-plan px-3.5 py-2.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface)] shadow-[inset_0_0_0_1px_var(--ds-border)]">
					<MessageResponse>{plan}</MessageResponse>
				</div>
			)}
			{p.done && (
				<p
					className={`ds-plan-verdict flex items-center gap-1.5 mx-0.5 my-0 text-[length:var(--ds-text-secondary)] [&>svg]:size-[15px] ${approved ? "text-[var(--ds-success-text)]" : rejected ? "text-[var(--ds-caution-text)]" : "text-[var(--ds-text-2)]"}`}
				>
					{approved ? (
						<>
							<CheckIcon aria-hidden="true" />
							You approved the plan.
						</>
					) : rejected ? (
						<>
							<CircleSlashIcon aria-hidden="true" />
							You did not approve the plan.
						</>
					) : (
						"The plan was shown to you."
					)}
				</p>
			)}
		</>
	);
}

function answerFor(q: Question, i: number, p: BodyProps): string | undefined {
	const found =
		p.detail?.answers?.find((a) => a.question === q.question) ??
		p.detail?.answers?.[i];
	if (found) return found.answer;
	const v = Object.values(
		rec(asJson(p.output.replace(/^User response:\s*/i, ""))),
	)[0];
	return typeof v === "string" ? v : undefined;
}

/** Finds the options in an answer such as "Tests, Docs". A label can contain ", ". */
function readAnswer(answer: string, labels: string[]) {
	const chosen = new Set<string>();
	let rest = [answer];
	for (const label of labels.toSorted((a, b) => b.length - a.length)) {
		rest = rest.flatMap((part) => {
			const at = `, ${part}, `.indexOf(`, ${label}, `);
			if (!label || at < 0) return [part];
			chosen.add(label);
			return [
				part.slice(0, Math.max(0, at - 2)),
				part.slice(at + label.length + 2),
			].filter(Boolean);
		});
	}
	return { chosen, other: rest.join(", ") };
}

export function QuestionBody(p: BodyProps) {
	const a = rec(p.input);
	const list = questions(p.input);
	const asked = list.length
		? list
		: str(a.i)
			? [{ question: str(a.i), options: [] }]
			: [];
	return (
		<>
			{asked.map((q, i) => {
				const answer = answerFor(q, i, p);
				const { chosen: picked, other } = readAnswer(
					answer ?? "",
					q.options.map((o) => o.label),
				);
				return (
					<section key={i} className="flex flex-col gap-1.5 px-0.5 pt-0.5">
						{q.header && (
							<span className="ds-pill self-start bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] font-medium">
								{q.header}
							</span>
						)}
						<p className="!m-0 text-[var(--ds-text)] font-medium">
							{q.question}
						</p>
						{q.options.length > 0 && (
							<ul className="ds-options flex flex-col gap-1.5">
								{q.options.map((o) => {
									const chosen = picked.has(o.label);
									return (
										<li
											key={o.label}
											className={`grid grid-cols-[18px_1fr] gap-x-2 items-center px-2.5 py-[7px] rounded-[var(--ds-radius-sm)] ${chosen ? "is-chosen bg-[var(--ds-primary-soft)] shadow-[inset_0_0_0_1.5px_var(--ds-primary)]" : "shadow-[inset_0_0_0_1px_var(--ds-border)]"}`}
										>
											<span
												className={`inline-flex items-center justify-center size-4 rounded-full [&>svg]:size-[11px] [&>svg]:stroke-[3] ${chosen ? "bg-[var(--ds-primary)] text-[var(--ds-on-primary)]" : "shadow-[inset_0_0_0_1.5px_var(--ds-border-strong)]"}`}
												aria-hidden="true"
											>
												{chosen ? <CheckIcon /> : null}
											</span>
											<span className="text-[var(--ds-text)] font-medium">
												{o.label}
											</span>
											{o.description && (
												<span className="col-start-2 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
													{o.description}
												</span>
											)}
											{chosen && <span className="sr-only">(your answer)</span>}
										</li>
									);
								})}
							</ul>
						)}
						{other && (
							<p className="!m-0 text-[var(--ds-text)]">
								<span className="text-[var(--ds-text-3)]">You answered</span>{" "}
								{other}
							</p>
						)}
					</section>
				);
			})}
			{settled(p) && <StateNote {...p} />}
		</>
	);
}

export function TaskBody(p: BodyProps) {
	const a = rec(p.input);
	const tasks = Array.isArray(a.tasks) ? a.tasks.map(rec) : [];
	const { text: prompt, note } = messageContent(
		str(a.prompt),
		str(a.message),
		str(a.context),
		str(a.task),
	);
	return (
		<>
			{note && <p className="ds-tool-note">{note}</p>}
			{prompt && <ProseBox text={prompt} scroll />}
			{tasks.length > 0 && (
				<ul className="ds-subtasks px-0.5 flex flex-col gap-1.5">
					{tasks.map((t, i) => (
						<li key={i} className="flex flex-col">
							<span className="text-[var(--ds-text-2)] text-[calc(var(--ds-text-code)-0.5px)] mono">
								{str(t.name) || `Task ${i + 1}`}
							</span>
							<span>{str(t.task)}</span>
						</li>
					))}
				</ul>
			)}
			<ResultProse {...p} />
		</>
	);
}

function ResultProse(p: BodyProps) {
	if (settled(p)) return <StateNote {...p} />;
	const t = p.output.trim();
	if (!t) return null;
	const json = asJson(t);
	return json !== undefined ? (
		<JsonBlock value={json} title="Result" />
	) : (
		<ProseBox text={t} scroll />
	);
}

export function MessageBody(p: BodyProps) {
	const a = rec(p.input);
	const parts = [a.items, a.content, a.message].find(Array.isArray);
	const { text: body, note } = messageContent(
		str(a.message),
		str(a.content),
		str(a.text),
		str(a.body),
		(parts ?? [])
			.map((part) => {
				const v = messageContent(str(rec(part).text));
				return v.text || v.note;
			})
			.filter(Boolean)
			.join("\n"),
	);
	const json = rec(asJson(p.output));
	return (
		<>
			{note && <p className="ds-tool-note">{note}</p>}
			{body && (
				<div className="ds-sent px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-peer-soft)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--ds-peer)_22%,transparent)]">
					<MessageResponse>{body}</MessageResponse>
				</div>
			)}
			{settled(p) ? (
				<StateNote {...p} />
			) : json.success === true ? (
				<p className="ds-tool-note">Delivered.</p>
			) : p.output.trim() && !Object.keys(json).length ? (
				<p className="ds-tool-note">{p.output.trim().split("\n")[0]}</p>
			) : null}
		</>
	);
}

export function ToolsBody(p: BodyProps) {
	const names = p.output
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (settled(p)) return <StateNote {...p} />;
	if (!names.length) return <p className="ds-tool-note">No tools matched.</p>;
	return (
		<ul className="ds-chips px-0.5 flex flex-wrap gap-1.5 [&>li]:px-2 [&>li]:py-0.5 [&>li]:rounded-full [&>li]:bg-[var(--ds-surface-2)] [&>li]:text-[calc(var(--ds-text-code)-1px)]">
			{names.map((n) => (
				<li key={n} className="mono">
					{n}
				</li>
			))}
		</ul>
	);
}

export function SkillBody(p: BodyProps) {
	if (settled(p)) return <StateNote {...p} />;
	const args = str(rec(p.input).args);
	const t = p.output.trim();
	return (
		<>
			{args && <p className="ds-tool-desc">With: {args}</p>}
			{t && !/^Launching skill:/i.test(t) ? (
				<ResultProse {...p} />
			) : (
				<p className="ds-tool-note">
					The skill's instructions went to the agent.
				</p>
			)}
		</>
	);
}

const AdvisorBody = (p: BodyProps) =>
	settled(p) ? (
		<StateNote {...p} />
	) : p.output.trim() ? (
		<ResultProse {...p} />
	) : (
		<p className="ds-tool-note">The advice went to the agent only.</p>
	);

const JsonBlock = ({ value, title }: { value: unknown; title: string }) => (
	<div className="ds-code tone-code ds-json-block">
		<div className="ds-code-head">
			<span className="ds-code-label">{title}</span>
		</div>
		<Suspense fallback={<Loading />}>
			<JsonView value={value} />
		</Suspense>
	</div>
);

const isScalar = (v: unknown) =>
	v === null || ["string", "number", "boolean"].includes(typeof v);

export function Args({ input }: { input: unknown }) {
	if (input === undefined) return null;
	if (typeof input === "string")
		return input.trim() ? (
			<CodeBlock code={input} title="Input" maxLines={12} />
		) : null;
	const entries = Object.entries(rec(input));
	if (!entries.length) return null;
	if (
		Array.isArray(input) ||
		!entries.every(
			([, v]) =>
				isScalar(v) && String(v).length <= 160 && !String(v).includes("\n"),
		)
	)
		return <JsonBlock value={input} title="Arguments" />;
	return (
		<dl className="ds-args flex flex-col gap-1 m-0 px-0.5">
			{entries.map(([k, v]) => (
				<div
					key={k}
					className="grid grid-cols-[minmax(5rem,max-content)_1fr] gap-3"
				>
					<dt className="text-[var(--ds-text-3)] font-mono text-[calc(var(--ds-text-code)-0.5px)]">
						{k}
					</dt>
					<dd
						className={`m-0 min-w-0 [overflow-wrap:anywhere]${typeof v === "string" ? "" : " font-mono text-[calc(var(--ds-text-code)-0.5px)]"}`}
					>
						{String(v)}
					</dd>
				</div>
			))}
		</dl>
	);
}

export function Result(p: BodyProps & { truncated?: boolean }) {
	if (settled(p)) return <StateNote {...p} />;
	const t = p.output.trim();
	if (!t) return null;
	const json = asJson(t);
	if (json !== undefined) return <JsonBlock value={json} title="Result" />;
	const cutJson = !!p.truncated && /^[[{]/.test(t);
	return (
		<CodeBlock
			className={`tool-out${cutJson ? " is-cut-json" : ""}`}
			code={p.output}
			lang={cutJson ? "json" : null}
			tone="terminal"
			title="Result"
			maxLines={14}
		/>
	);
}

function SqlResult(p: BodyProps & { truncated?: boolean }) {
	const rows = !settled(p) && !p.truncated && asJson(p.output);
	if (!Array.isArray(rows) || !rows.length || rows.length > 100)
		return <Result {...p} />;
	const keys = Object.keys(rec(rows[0]));
	if (
		!keys.length ||
		keys.length > 12 ||
		!rows.every(
			(row) =>
				Object.keys(rec(row)).length === keys.length &&
				keys.every((k) => Object.hasOwn(row, k) && isScalar(row[k])),
		)
	)
		return <Result {...p} />;
	return (
		<>
			<div className="mcp-rows" data-hscroll>
				<table aria-label="Query result">
					<thead>
						<tr>
							{keys.map((k) => (
								<th key={k} scope="col">
									{k}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{rows.map((row, i) => (
							<tr key={i}>
								{keys.map((k) => (
									<td key={k}>{String(row[k])}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<details className="mcp-options">
				<summary>Raw result</summary>
				<Result {...p} />
			</details>
		</>
	);
}

function McpBody(p: BodyProps & { truncated?: boolean }) {
	const view = mcpView(p.name, p.input);
	if (!view) return <GenericBody {...p} />;
	const { script, commands, steps, queries } = view;
	if (commands.length > 30 || queries.length > 100 || steps.length > 100)
		return <GenericBody {...p} />;
	const args = { ...rec(p.input) };
	if (script) {
		delete args[script.key];
		if (typeof args.language === "string") delete args.language;
	}
	const rows = commands.map((item) => ({
		label: str(rec(item).label),
		cmd: str(item) || str(rec(item).command),
	}));
	if (
		rows.length &&
		rows.every((r) => r.cmd) &&
		commands.every(
			(v) =>
				typeof v === "string" ||
				Object.keys(rec(v)).every((k) => k === "command" || k === "label"),
		)
	)
		delete args.commands;
	if (
		queries.length &&
		(!Array.isArray(args.queries) || queries.length === args.queries.length)
	)
		delete args.queries;
	const actions = steps.map(browserStep);
	const details = script || queries.length || rows.length || actions.length;
	const remaining = details ? Object.keys(args).length > 0 : !!p.input;
	return (
		<>
			{script && (
				<CodeBlock code={script.code} lang={script.lang} maxLines={14} format />
			)}
			{rows.map(({ label, cmd }, i) =>
				cmd ? (
					<CodeBlock
						key={i}
						code={cmd}
						lang="bash"
						title={label || `Command ${i + 1}`}
						maxLines={8}
					/>
				) : null,
			)}
			{queries.length > 0 && (
				<ul className="ds-chips mcp-queries" aria-label="Search queries">
					{queries.map((query, i) => (
						<li key={i}>{query}</li>
					))}
				</ul>
			)}
			{actions.length > 0 && (
				<ol className="mcp-steps">
					{actions.map((a, i) => (
						<li key={i}>
							<strong>{a.title || "Action"}</strong> {a.detail}
						</li>
					))}
				</ol>
			)}
			{remaining &&
				(details ? (
					<details className="mcp-options">
						<summary>{actions.length ? "Action details" : "Options"}</summary>
						<Args input={args} />
					</details>
				) : (
					<Args input={p.input} />
				))}
			{script?.lang === "sql" ? <SqlResult {...p} /> : <Result {...p} />}
		</>
	);
}

const GenericBody = (p: BodyProps & { truncated?: boolean }) => (
	<>
		<Args input={p.input} />
		<Result {...p} />
	</>
);

const BODY: Partial<Record<ToolKind, (p: BodyProps) => ReactNode>> = {
	shell: CommandBody,
	code: CodeBody,
	read: ReadBody,
	edit: EditBody,
	patch: PatchBody,
	write: WriteBody,
	notebook: NotebookBody,
	search: SearchBody,
	list: ListBody,
	websearch: WebSearchBody,
	fetch: FetchBody,
	todo: TodoBody,
	plan: PlanBody,
	question: QuestionBody,
	task: TaskBody,
	message: MessageBody,
	tools: ToolsBody,
	skill: SkillBody,
	image: ResultProse,
	advisor: AdvisorBody,
};

export default function ToolBody({
	kind,
	hasCall,
	truncated,
	...p
}: BodyProps & { kind: ToolKind; hasCall: boolean; truncated?: boolean }) {
	if (!hasCall) return <Result {...p} truncated={truncated} />;
	if (kind === "mcp") return <McpBody {...p} truncated={truncated} />;
	// A script's heading can name an edit, but its body shows every step.
	const Body = commandRun(p.name, p.input)?.script ? CommandBody : BODY[kind];
	return Body ? <Body {...p} /> : <GenericBody {...p} truncated={truncated} />;
}
