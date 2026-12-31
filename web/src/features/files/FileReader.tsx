import {
	ChevronDownIcon,
	ChevronUpIcon,
	HashIcon,
	PencilIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import {
	type KeyboardEvent,
	memo,
	type RefObject,
	useEffect,
	useId,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { ApiError, api, ProveCancelled } from "../../api/client.ts";
import type { FileWriteResult } from "../../api/types.ts";
import { ReviewLines } from "../../changes/ReviewLines.tsx";
import { keys, queryClient } from "../../data/hooks.ts";
import { Btn } from "../../ds/ui/kit.tsx";
import { apiErrorText } from "../../lib/api-error.ts";
import { toast } from "../../lib/toast.ts";
import { CodeBlock } from "../../render/CodeBlock.tsx";
import { langForPath } from "../../render/highlight.tsx";
import {
	type FileEditEvent,
	type FileEditState,
	fileEditTransition,
	type SaveProblem,
	startFile,
} from "./edit-state.ts";
import { holdEdits } from "./unsaved.ts";

const HIGHLIGHT_MAX = 256 * 1024;
const ALERT_CLS =
	"flex flex-wrap items-center justify-between gap-2 my-2.5 px-3 py-2.5 border border-[var(--ds-danger-border)] rounded-lg bg-[var(--ds-danger-soft)] text-[var(--ds-danger-text)] text-[length:var(--ds-text-secondary)] min-w-0 [overflow-wrap:anywhere]";
const FileCode = memo(CodeBlock);

type Tool = "find" | "line";
type ReaderP = {
	agentId: string;
	path: string;
	text: string;
	size: number;
	line?: number;
	hash?: string;
	truncated?: boolean;
	initialEditing?: boolean;
	/** True while the editor holds text that is not saved. */
	unsaved?: RefObject<boolean>;
};

const toLf = (s: string) => s.replace(/\r\n/g, "\n");

export function restoreEol(original: string, draft: string): string {
	const crlf = original.split("\r\n").length - 1;
	const lf = original.split("\n").length - 1 - crlf;
	return crlf > lf ? toLf(draft).replace(/\n/g, "\r\n") : draft;
}

export function FileReader({
	agentId,
	path,
	text,
	size,
	line,
	hash,
	truncated,
	initialEditing,
	unsaved,
}: ReaderP) {
	const [state, dispatch] = useReducer(
		(s: FileEditState, e: FileEditEvent) => fileEditTransition(s, e) ?? s,
		null,
		() => startFile({ text, hash }, Boolean(initialEditing)),
	);
	const editing = state.kind !== "reading";
	const saving = state.kind === "saving";
	const problem = state.kind === "editing" ? state.problem : null;
	const displayText = state.file.text;
	const draft = editing ? state.draft : displayText;
	const lines = useMemo(
		() => displayText.replace(/\n$/, "").split("\n"),
		[displayText],
	);
	const clamp = (n: number) => Math.min(lines.length, Math.max(1, n));
	const [activeLine, setActiveLine] = useState(line ?? 1);
	const selected = clamp(activeLine);
	const [tool, setTool] = useState<Tool | null>(null);
	const [review, setReview] = useState<[number, number] | null>(null);
	const [query, setQuery] = useState("");
	const [lineInput, setLineInput] = useState("");
	const input = useRef<HTMLInputElement>(null);
	const editorRef = useRef<HTMLTextAreaElement>(null);
	const code = useRef<HTMLDivElement>(null);
	const helpId = useId();
	const title = path.split("/").at(-1) ?? path;
	const dirty = editing && toLf(draft) !== toLf(displayText);
	const adopted = useRef({ text, hash });

	useEffect(() => {
		if (!unsaved) return;
		unsaved.current = dirty;
		return () => {
			unsaved.current = false;
		};
	}, [dirty, unsaved]);
	useEffect(() => {
		if (dirty) return holdEdits(title, editorRef.current);
	}, [dirty, title]);

	useEffect(() => {
		if (editing) return;
		if (adopted.current.text === text && adopted.current.hash === hash) return;
		adopted.current = { text, hash };
		dispatch({ type: "file-changed", file: { text, hash } });
	}, [text, hash, editing]);

	useEffect(() => {
		if (editing) editorRef.current?.focus();
	}, [editing]);

	const matches = useMemo(() => {
		if (!query) return [];
		const needle = query.toLowerCase();
		return lines.flatMap((row, i) =>
			row.toLowerCase().includes(needle) ? [i + 1] : [],
		);
	}, [lines, query]);
	const hit = matches.indexOf(selected);
	const matchLabel = !query
		? ""
		: !matches.length
			? "No match"
			: hit < 0
				? `${matches.length} matching lines`
				: `${hit + 1} of ${matches.length} matching lines`;

	useEffect(() => {
		setActiveLine(line ?? 1);
	}, [line]);
	useEffect(() => {
		const row = code.current?.querySelector("code")?.children[selected - 1];
		if (!row) return;
		row.classList.add("fv-hl");
		return () => row.classList.remove("fv-hl");
	}, [selected, displayText, editing]);
	useEffect(() => {
		const row = code.current?.querySelector("code")?.children[selected - 1];
		if (!row) return;
		if (
			selected !== 1 ||
			line ||
			code.current?.contains(document.activeElement)
		)
			row.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [line, selected, path]);
	useEffect(() => {
		if (tool) {
			input.current?.focus();
			if (tool === "find") input.current?.select();
		}
	}, [tool]);

	function chooseLines() {
		const selection = window.getSelection();
		if (selection?.rangeCount && !selection.isCollapsed) {
			const range = selection.getRangeAt(0);
			const number = (node: Node) => {
				const row = (
					node.nodeType === 1 ? (node as Element) : node.parentElement
				)?.closest(".ds-code-line");
				return row && code.current?.contains(row)
					? Number(row.querySelector(".ds-ln")?.textContent)
					: 0;
			};
			const a = number(range.startContainer),
				b = number(range.endContainer);
			if (a && b) {
				setReview([a, Math.max(a, b - (range.endOffset === 0 ? 1 : 0))]);
				return;
			}
		}
		setReview([selected, selected]);
	}

	function openTool(next: Tool) {
		if (next === "line") setLineInput(String(selected));
		if (tool === next) {
			input.current?.focus();
			if (tool === "find") input.current?.select();
		} else setTool(next);
	}

	function closeTool() {
		setTool(null);
		code.current?.querySelector("pre")?.focus({ preventScroll: true });
	}

	async function saveFile(force = false) {
		if (state.kind !== "editing") return;
		const expectedHash = state.file.hash;
		dispatch({ type: "save" });
		const content = restoreEol(displayText, draft);
		const body = {
			path,
			content,
			...(!force && expectedHash ? { expectedHash } : {}),
			...(force ? { force: true } : {}),
		};
		try {
			const res = await api.actPost<FileWriteResult>(
				"files.write",
				{ agent: agentId },
				`/agents/${encodeURIComponent(agentId)}/files/write`,
				body,
			);
			adopted.current = { text, hash };
			dispatch({ type: "saved", file: { text: content, hash: res.hash } });
			for (const queryKey of [
				["files", "content", agentId, path],
				keys.changesPeek(agentId),
				keys.changes(agentId, "worktree"),
			])
				void queryClient.invalidateQueries({ queryKey });
			void toast(`Saved ${title}`, { tone: "success" });
		} catch (e) {
			const failed = (problem: SaveProblem | null) =>
				dispatch({ type: "save-failed", problem });
			if (e instanceof ProveCancelled) failed(null);
			else if (
				e instanceof ApiError &&
				(e.status === 409 || e.code === "conflict")
			)
				failed({ kind: "conflict" });
			else failed({ kind: "error", text: apiErrorText(e, "save this file") });
		}
	}

	async function reloadLatest() {
		dispatch({ type: "reload" });
		await queryClient.invalidateQueries({
			queryKey: ["files", "content", agentId, path],
		});
		dispatch({ type: "cancel" });
	}

	function nextMatch(direction: 1 | -1) {
		if (!matches.length) return;
		const next =
			direction === 1
				? (matches.find((n) => n > selected) ?? matches[0])
				: (matches.findLast((n) => n < selected) ?? matches.at(-1));
		if (next !== undefined) setActiveLine(next);
	}

	function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
		if (e.defaultPrevented || e.altKey || e.nativeEvent.isComposing) return;
		if (editing) {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				void saveFile(false);
			} else if (e.key === "Escape" && !dirty && !saving) {
				e.preventDefault();
				dispatch({ type: "cancel" });
			}
			return;
		}
		if ((e.metaKey || e.ctrlKey) && !e.shiftKey) {
			const k = e.key.toLowerCase();
			if (k !== "f" && k !== "g") return;
			e.preventDefault();
			openTool(k === "f" ? "find" : "line");
			return;
		}
		if (e.target === input.current && e.key === "Escape") {
			e.preventDefault();
			closeTool();
			return;
		}
		if (
			e.target !== code.current?.querySelector("pre") ||
			e.shiftKey ||
			e.ctrlKey ||
			e.metaKey
		)
			return;
		const next =
			e.key === "ArrowDown"
				? selected + 1
				: e.key === "ArrowUp"
					? selected - 1
					: e.key === "Home"
						? 1
						: e.key === "End"
							? lines.length
							: null;
		if (next === null) return;
		e.preventDefault();
		setActiveLine(clamp(next));
	}

	return (
		<div
			className="min-w-0"
			role="region"
			aria-label="File viewer"
			onKeyDown={onKeyDown}
		>
			<div className="sticky top-0 z-[2] pt-1.5 pb-2 border-b border-[var(--ds-border-subtle)] bg-[var(--ds-surface)] backdrop-blur-[8px]">
				<div
					className="fv-reader-top ds-row flex-wrap gap-1.5"
					role="group"
					aria-label="File navigation"
				>
					<Btn
						cls="ds-btn ds-focus-ring"
						aria-expanded={tool === "find"}
						aria-keyshortcuts="Control+F Meta+F"
						onClick={() => openTool("find")}
					>
						<SearchIcon aria-hidden="true" /> Find
					</Btn>
					<Btn
						cls="ds-btn ds-focus-ring"
						aria-expanded={tool === "line"}
						aria-keyshortcuts="Control+G Meta+G"
						onClick={() => openTool("line")}
					>
						<HashIcon aria-hidden="true" /> Go to line
					</Btn>
					<Btn
						cls="ds-btn ds-focus-ring"
						aria-expanded={review !== null}
						disabled={editing}
						onClick={() => (review === null ? chooseLines() : setReview(null))}
					>
						Review lines
					</Btn>
					{!truncated && !editing && (
						<Btn
							cls="ds-btn ds-focus-ring"
							onClick={() => {
								setTool(null);
								setReview(null);
								dispatch({ type: "edit" });
							}}
						>
							<PencilIcon aria-hidden="true" /> Edit
						</Btn>
					)}
					{editing && (
						<>
							<Btn
								cls="ds-btn is-primary ds-focus-ring"
								disabled={saving}
								onClick={() => void saveFile(false)}
							>
								{saving ? "Saving…" : "Save"}
							</Btn>
							<Btn
								cls="ds-btn ds-focus-ring"
								disabled={saving}
								onClick={() => dispatch({ type: "cancel" })}
							>
								Cancel
							</Btn>
							{dirty && (
								<span className="ds-pill" role="status">
									Unsaved changes
								</span>
							)}
						</>
					)}
					<span
						className="fv-line-position ml-auto text-[var(--ds-text-2)] text-xs ds-num"
						role="status"
					>
						Line {selected} of {lines.length}
					</span>
				</div>
				{review !== null && (
					<ReviewLines
						agentId={agentId}
						path={path}
						source="File"
						lines={lines}
						at={review[0]}
						through={review[1]}
						onClose={() => setReview(null)}
					/>
				)}
				{tool && (
					<form
						className="fv-reader-form"
						onSubmit={(e) => {
							e.preventDefault();
							if (tool === "find") nextMatch(1);
							else {
								const n = Number(lineInput);
								if (Number.isSafeInteger(n) && n >= 1 && n <= lines.length) {
									setActiveLine(n);
									closeTool();
								}
							}
						}}
					>
						{tool === "find" ? (
							<>
								<input
									ref={input}
									type="search"
									aria-label="Find in file"
									placeholder="Find in file"
									value={query}
									onChange={(e) => {
										const next = e.target.value;
										setQuery(next);
										if (next) {
											const needle = next.toLowerCase();
											const i = lines.findIndex((row) =>
												row.toLowerCase().includes(needle),
											);
											if (i >= 0) setActiveLine(i + 1);
										}
									}}
									onKeyDown={(e) => {
										if (e.key !== "Enter" || !e.shiftKey) return;
										e.preventDefault();
										nextMatch(-1);
									}}
								/>
								<Btn
									cls="ds-btn ds-focus-ring"
									disabled={!matches.length}
									aria-label="Previous match"
									onClick={() => nextMatch(-1)}
								>
									<ChevronUpIcon aria-hidden="true" />
								</Btn>
								<button
									type="submit"
									className="ds-btn ds-focus-ring"
									disabled={!matches.length}
									aria-label="Next match"
								>
									<ChevronDownIcon aria-hidden="true" />
								</button>
								{matchLabel && (
									<span
										className="text-[var(--ds-text-2)] text-xs"
										role="status"
									>
										{matchLabel}
									</span>
								)}
							</>
						) : (
							<>
								<input
									ref={input}
									type="number"
									aria-label="Line number"
									inputMode="numeric"
									min={1}
									max={lines.length}
									required
									value={lineInput}
									onChange={(e) => setLineInput(e.target.value)}
								/>
								<button type="submit" className="ds-btn ds-focus-ring">
									Go
								</button>
							</>
						)}
						<Btn
							cls="ds-btn ds-focus-ring"
							aria-label="Close file navigation"
							onClick={closeTool}
						>
							<XIcon aria-hidden="true" />
						</Btn>
					</form>
				)}
			</div>
			<p id={helpId} className="ds-sr">
				{editing
					? "Press Ctrl+S or Command+S to save edits."
					: "In read-only mode, use the arrows for lines, Home or End for the edges, and Ctrl or Command with F to search or G to jump."}
			</p>
			{problem?.kind === "conflict" && (
				<div className={ALERT_CLS} role="alert">
					<span>File changed on disk since you opened it.</span>
					<div className="flex items-center flex-wrap gap-1.5">
						<Btn
							cls="ds-btn ds-focus-ring"
							disabled={saving}
							onClick={() => void reloadLatest()}
						>
							Reload latest
						</Btn>
						<Btn
							cls="ds-btn is-primary ds-focus-ring"
							disabled={saving}
							onClick={() => void saveFile(true)}
						>
							Overwrite anyway
						</Btn>
					</div>
				</div>
			)}
			{problem?.kind === "error" && (
				<p className={ALERT_CLS} role="alert">
					{problem.text}
				</p>
			)}
			{editing ? (
				<textarea
					ref={editorRef}
					className="ds-input block w-full min-h-[60vh] mt-2.5 p-3 font-mono text-[length:var(--ds-text-secondary)] leading-[1.55] [tab-size:2] resize-y max-[1023px]:text-base"
					aria-label={`Edit ${title}`}
					value={draft}
					spellCheck={false}
					onChange={(e) => dispatch({ type: "type", draft: e.target.value })}
					onKeyDown={(e) => {
						if (e.key === "Tab") {
							e.preventDefault();
							const el = e.currentTarget;
							const start = el.selectionStart;
							const end = el.selectionEnd;
							const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
							dispatch({ type: "type", draft: next });
							requestAnimationFrame(() => {
								el.selectionStart = el.selectionEnd = start + 2;
							});
						}
					}}
				/>
			) : (
				<div
					ref={code}
					role="region"
					aria-label={`File contents: ${title}`}
					aria-describedby={helpId}
				>
					<FileCode
						code={displayText}
						lang={size > HIGHLIGHT_MAX ? null : langForPath(path)}
						title={title}
						lineNumbers
					/>
				</div>
			)}
		</div>
	);
}
