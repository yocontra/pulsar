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
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { ApiError, api, ProveCancelled } from "../../api/client.ts";
import type { FileWriteResult } from "../../api/types.ts";
import { ReviewLines } from "../../changes/ReviewLines.tsx";
import { keys, queryClient } from "../../data/hooks.ts";
import { toast } from "../../lib/toast.ts";
import { CodeBlock } from "../../session/CodeBlock.tsx";
import { langForPath } from "../../session/highlight.tsx";

const HIGHLIGHT_MAX = 256 * 1024;
const FileCode = memo(CodeBlock);

type Tool = "find" | "line";

export function FileReader({
	agentId,
	path,
	text,
	size,
	line,
	hash,
	truncated,
}: {
	agentId: string;
	path: string;
	text: string;
	size: number;
	line?: number;
	hash?: string;
	truncated?: boolean;
}) {
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(text);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [conflict, setConflict] = useState(false);
	const [currentHash, setCurrentHash] = useState(hash);
	const [displayText, setDisplayText] = useState(text);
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
	const dirty = editing && draft !== displayText;

	useEffect(() => {
		setDisplayText(text);
		setCurrentHash(hash);
		if (!editing) setDraft(text);
	}, [text, hash]);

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
		if (saving) return;
		setSaving(true);
		setSaveError(null);
		setConflict(false);
		const body = {
			path,
			content: draft,
			...(!force && currentHash ? { expectedHash: currentHash } : {}),
			...(force ? { force: true } : {}),
		};
		try {
			const res = await api.actPost<FileWriteResult>(
				"files.write",
				{ agent: agentId },
				`/agents/${encodeURIComponent(agentId)}/files/write`,
				body,
			);
			setDisplayText(draft);
			setCurrentHash(res.hash);
			setEditing(false);
			void queryClient.invalidateQueries({
				queryKey: ["files", "content", agentId, path],
			});
			void queryClient.invalidateQueries({
				queryKey: keys.changesPeek(agentId),
			});
			void queryClient.invalidateQueries({
				queryKey: keys.changes(agentId, "worktree"),
			});
			void toast(`Saved ${title}`, { tone: "success" });
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			if (
				e instanceof ApiError &&
				(e.status === 409 || e.code === "conflict")
			) {
				setConflict(true);
				return;
			}
			setSaveError(e instanceof Error ? e.message : "Couldn't save file.");
		} finally {
			setSaving(false);
		}
	}

	async function reloadLatest() {
		setConflict(false);
		setSaveError(null);
		await queryClient.invalidateQueries({
			queryKey: ["files", "content", agentId, path],
		});
		setEditing(false);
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
				setEditing(false);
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
					<button
						type="button"
						className="ds-btn ds-focus-ring"
						aria-expanded={tool === "find"}
						aria-keyshortcuts="Control+F Meta+F"
						onClick={() => openTool("find")}
					>
						<SearchIcon aria-hidden="true" /> Find
					</button>
					<button
						type="button"
						className="ds-btn ds-focus-ring"
						aria-expanded={tool === "line"}
						aria-keyshortcuts="Control+G Meta+G"
						onClick={() => openTool("line")}
					>
						<HashIcon aria-hidden="true" /> Go to line
					</button>
					<button
						type="button"
						className="ds-btn ds-focus-ring"
						aria-expanded={review !== null}
						disabled={editing}
						onClick={() => (review === null ? chooseLines() : setReview(null))}
					>
						Review lines
					</button>
					{!truncated && !editing && (
						<button
							type="button"
							className="ds-btn ds-focus-ring"
							onClick={() => {
								setDraft(displayText);
								setConflict(false);
								setSaveError(null);
								setTool(null);
								setReview(null);
								setEditing(true);
							}}
						>
							<PencilIcon aria-hidden="true" /> Edit
						</button>
					)}
					{editing && (
						<>
							<button
								type="button"
								className="ds-btn is-primary ds-focus-ring"
								disabled={saving}
								onClick={() => void saveFile(false)}
							>
								{saving ? "Saving…" : "Save"}
							</button>
							<button
								type="button"
								className="ds-btn ds-focus-ring"
								disabled={saving}
								onClick={() => {
									setDraft(displayText);
									setConflict(false);
									setSaveError(null);
									setEditing(false);
								}}
							>
								Cancel
							</button>
							{dirty && (
								<span className="ds-pill ds-tone-warn" role="status">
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
								<button
									type="button"
									className="ds-btn ds-focus-ring"
									disabled={!matches.length}
									aria-label="Previous match"
									onClick={() => nextMatch(-1)}
								>
									<ChevronUpIcon aria-hidden="true" />
								</button>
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
						<button
							type="button"
							className="ds-btn ds-focus-ring"
							aria-label="Close file navigation"
							onClick={closeTool}
						>
							<XIcon aria-hidden="true" />
						</button>
					</form>
				)}
			</div>
			<p id={helpId} className="ds-sr">
				{editing
					? "Editing file. Press Control or Command with S to save."
					: "Read-only. Use Up and Down to move by line, Home and End to move to the first or last line, and Control or Command with F or G to find text or go to a line."}
			</p>
			{conflict && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 my-2.5 px-3 py-2.5 border border-[var(--ds-danger-border)] rounded-lg bg-[var(--ds-danger-soft)] text-[var(--ds-danger-text)] text-[13px]"
					role="alert"
				>
					<span>File changed on disk since you opened it.</span>
					<div className="flex items-center flex-wrap gap-1.5">
						<button
							type="button"
							className="ds-btn ds-focus-ring"
							disabled={saving}
							onClick={() => void reloadLatest()}
						>
							Reload latest
						</button>
						<button
							type="button"
							className="ds-btn is-primary ds-focus-ring"
							disabled={saving}
							onClick={() => void saveFile(true)}
						>
							Overwrite anyway
						</button>
					</div>
				</div>
			)}
			{saveError && (
				<p
					className="flex flex-wrap items-center justify-between gap-2 my-2.5 px-3 py-2.5 border border-[var(--ds-danger-border)] rounded-lg bg-[var(--ds-danger-soft)] text-[var(--ds-danger-text)] text-[13px]"
					role="alert"
				>
					{saveError}
				</p>
			)}
			{editing ? (
				<textarea
					ref={editorRef}
					className="ds-input block w-full min-h-[60vh] mt-2.5 p-3 font-mono text-[13px] leading-[1.55] [tab-size:2] resize-y max-[1023px]:text-base"
					aria-label={`Edit ${title}`}
					value={draft}
					spellCheck={false}
					onChange={(e) => setDraft(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Tab") {
							e.preventDefault();
							const el = e.currentTarget;
							const start = el.selectionStart;
							const end = el.selectionEnd;
							const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
							setDraft(next);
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
