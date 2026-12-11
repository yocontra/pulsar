import { CheckIcon, CopyIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import "../splits/splits.css";
import { ApiError, api, authHeaders } from "../../api/client.ts";
import { readSseStream } from "../../api/sse.ts";
import {
	API_BASE,
	type TerminalMode,
	type TerminalSessionInfo,
} from "../../api/types.ts";
import { copyText } from "../../lib/clipboard.ts";
import { observer } from "../../lib/signals.ts";
import {
	closeTerminalDrawer,
	openTerminalDrawer,
	resetTermHeight,
	setTermHeight,
	TERM_HEIGHT_MAX,
	TERM_HEIGHT_MIN,
	termHeight,
} from "../../lib/splits.ts";
import { usePointerResize } from "../../lib/use-pointer-resize.ts";
import { ansiClass, parseAnsi, stripAnsi } from "../../session/tools/ansi.ts";

const MAX_SCROLLBACK = 2000;
const ESC = "\u001b";
const BEL = "\u0007";
interface TermLine {
	raw: string;
	len: number;
}
interface TermState {
	lines: TermLine[];
	row: number;
	col: number;
	activeSgr: string;
	pending: string;
}

const CSI_RE = new RegExp(`^${ESC}\\[([0-9;?]*)([ -/]*)([@-~])`);
const OSC_RE = new RegExp(`^${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`);

function nextEscapeLen(raw: string, i: number) {
	const rest = raw.slice(i);
	const m = CSI_RE.exec(rest) ?? OSC_RE.exec(rest);
	return m ? m[0].length : Math.min(2, rest.length);
}

function truncateLine(raw: string, maxCol: number): TermLine {
	if (maxCol <= 0) return { raw: "", len: 0 };
	let out = "",
		count = 0,
		i = 0;
	while (i < raw.length && count < maxCol) {
		if (raw[i] === ESC) {
			const len = nextEscapeLen(raw, i);
			if (raw[i + 1] !== "]") out += raw.slice(i, i + len);
			i += len;
			continue;
		}
		out += raw[i++];
		count++;
	}
	return { raw: out, len: count };
}

function writeCharAt(line: TermLine, col: number, ch: string): TermLine {
	if (col >= line.len)
		return {
			raw: line.raw + (col > line.len ? " ".repeat(col - line.len) : "") + ch,
			len: col + 1,
		};
	let out = "",
		count = 0,
		i = 0,
		replaced = false;
	while (i < line.raw.length) {
		if (line.raw[i] === ESC) {
			const len = nextEscapeLen(line.raw, i);
			if (line.raw[i + 1] !== "]") out += line.raw.slice(i, i + len);
			i += len;
			continue;
		}
		if (!replaced && count === col) {
			out += ch;
			replaced = true;
		} else {
			out += line.raw[i];
		}
		count++;
		i++;
	}
	return { raw: out, len: line.len };
}

const createTermState = (): TermState => ({
	lines: [{ raw: "", len: 0 }],
	row: 0,
	col: 0,
	activeSgr: "",
	pending: "",
});

function applyChunk(state: TermState, chunk: string): void {
	const input = state.pending + chunk;
	state.pending = "";
	const ensureRow = (r: number) => {
		while (state.lines.length <= r)
			state.lines.push({ raw: state.activeSgr, len: 0 });
		while (state.lines.length > MAX_SCROLLBACK) {
			state.lines.shift();
			if (state.row > 0) state.row--;
		}
	};
	for (let i = 0; i < input.length; ) {
		const ch = input[i]!;
		if (ch === ESC) {
			const rest = input.slice(i);
			if (rest.length === 1) {
				state.pending = rest;
				break;
			}
			const next = rest[1];
			if (next === "[") {
				const m = CSI_RE.exec(rest);
				if (!m) {
					if (rest.length < 32) {
						state.pending = rest;
						break;
					}
					i += 2;
					continue;
				}
				const params = m[1] ?? "",
					final = m[3]!;
				i += m[0].length;
				if (final === "m") {
					state.activeSgr = params === "" || params === "0" ? "" : m[0];
					ensureRow(state.row);
					state.lines[state.row]!.raw += m[0];
				} else if (final === "J" && (params === "2" || params === "3")) {
					Object.assign(state, createTermState());
				} else if (final === "H" || final === "f") {
					const [r = 1, c = 1] = params.split(";").map((n) => Number(n) || 1);
					state.row = Math.min(
						Math.max(0, r - 1),
						Math.max(0, state.lines.length - 1),
					);
					state.col = Math.max(0, c - 1);
				} else if (final === "K" && (params === "" || params === "0")) {
					ensureRow(state.row);
					state.lines[state.row] = truncateLine(
						state.lines[state.row]!.raw,
						state.col,
					);
				}
				continue;
			}
			if (next === "]") {
				const osc = OSC_RE.exec(rest);
				if (!osc) {
					if (rest.length < 256) {
						state.pending = rest;
						break;
					}
					i += 2;
					continue;
				}
				i += osc[0].length;
				continue;
			}
			i += 2;
			continue;
		}
		if (ch === "\r") state.col = 0;
		else if (ch === "\n") {
			state.row++;
			state.col = 0;
			ensureRow(state.row);
		} else if (ch === "\b") state.col = Math.max(0, state.col - 1);
		else if (ch === "\t") {
			const spaces = 8 - (state.col % 8);
			ensureRow(state.row);
			for (let s = 0; s < spaces; s++) {
				state.lines[state.row] = writeCharAt(
					state.lines[state.row]!,
					state.col,
					" ",
				);
				state.col++;
			}
		} else if (ch >= " ") {
			ensureRow(state.row);
			state.lines[state.row] = writeCharAt(
				state.lines[state.row]!,
				state.col,
				ch,
			);
			state.col++;
		}
		i++;
	}
}

const CTRL_BYTES: Record<string, string> = { c: "\x03", d: "\x04", l: "\x0c" };
const KEY_BYTES: Record<string, string> = {
	Enter: "\r",
	Backspace: "\x7f",
	Tab: "\t",
	Escape: "\x1b",
	ArrowUp: "\x1b[A",
	ArrowDown: "\x1b[B",
	ArrowRight: "\x1b[C",
	ArrowLeft: "\x1b[D",
	Home: "\x1b[H",
	End: "\x1b[F",
	Delete: "\x1b[3~",
};

function keyToBytes(e: React.KeyboardEvent): string | null {
	if (e.ctrlKey && !e.metaKey && !e.altKey)
		return e.key === "`" || e.code === "Backquote"
			? null
			: (CTRL_BYTES[e.key.toLowerCase()] ?? null);
	if (e.metaKey || e.ctrlKey || e.altKey) return null;
	return KEY_BYTES[e.key] ?? (e.key.length === 1 ? e.key : null);
}

function TerminalDrawerImpl({
	agentId,
	mode,
	nonce,
	expectedPid,
	onClose,
}: {
	expectedPid?: number;
	onClose?: () => void;
	agentId: string;
	mode: TerminalMode;
	nonce: number;
}) {
	const [retry, setRetry] = useState(0);
	const [session, setSession] = useState<TerminalSessionInfo | null>(null);
	const [status, setStatus] = useState<
		"connecting" | "live" | "exited" | "error"
	>("connecting");
	const [errorText, setErrorText] = useState<string | null>(null);
	const [exitCode, setExitCode] = useState<number | null>(null);
	const [copied, setCopied] = useState(false);
	const [dims, setDims] = useState({ cols: 80, rows: 16 });
	const [renderVer, setRenderVer] = useState(0);

	const bufRef = useRef<TermState>(createTermState());
	const screenRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const measureRef = useRef<HTMLSpanElement>(null);
	const termIdRef = useRef<string | null>(null);
	const dimsRef = useRef(dims);
	dimsRef.current = dims;
	const pendingInputRef = useRef("");
	const inputTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const lastSentDimsRef = useRef<{ cols: number; rows: number } | null>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const bump = () => setRenderVer((v) => v + 1);

	const writes = useRef(Promise.resolve());
	const flushInput = () => {
		clearTimeout(inputTimerRef.current);
		inputTimerRef.current = undefined;
		const data = pendingInputRef.current,
			id = termIdRef.current;
		if (!data || !id) return;
		pendingInputRef.current = "";
		writes.current = writes.current
			.then(async () => {
				if (termIdRef.current === id) await api.terminalInput(id, data);
			})
			.catch(() => {
				if (termIdRef.current === id) {
					termIdRef.current = null;
					setStatus("error");
					setErrorText(
						"Terminal input could not be confirmed. Check the session before retrying.",
					);
				}
			});
	};

	const sendInput = (data: string) => {
		if (!data || !termIdRef.current || status !== "live") return;
		pendingInputRef.current += data;
		if (data.includes("\r") || data.includes("\n") || data.includes("\x03"))
			return flushInput();
		if (!inputTimerRef.current)
			inputTimerRef.current = setTimeout(() => flushInput(), 12);
	};

	useEffect(() => {
		let cancelled = false;
		const abort = new AbortController();
		let openedId: string | null = null;
		bufRef.current = createTermState();
		termIdRef.current = null;
		lastSentDimsRef.current = null;
		pendingInputRef.current = "";
		setSession(null);
		setExitCode(null);
		setErrorText(null);
		setStatus("connecting");
		bump();

		(async () => {
			try {
				const initial = dimsRef.current;
				const { terminal } = await api.openTerminal(agentId, {
					mode,
					expectedPid,
					cols: initial.cols,
					rows: initial.rows,
				});
				if (cancelled)
					return void api.closeTerminal(terminal.id).catch(() => {});
				openedId = terminal.id;
				termIdRef.current = terminal.id;
				lastSentDimsRef.current = { cols: initial.cols, rows: initial.rows };
				setSession(terminal);
				if (!expectedPid) setTimeout(() => inputRef.current?.focus(), 0);

				const res = await fetch(
					`${API_BASE}/terminals/${encodeURIComponent(terminal.id)}/stream`,
					{
						headers: authHeaders({ Accept: "text/event-stream" }),
						credentials: "omit",
						cache: "no-store",
						signal: abort.signal,
					},
				);
				if (!res.ok || !res.body) throw new ApiError("http", res.status, null);
				let exited = false;
				await readSseStream(res.body, {
					shouldStop: () => cancelled,
					onFrame: ({ event: ev, data }) => {
						try {
							const parsed = JSON.parse(data) as {
								terminal?: TerminalSessionInfo;
								snapshot?: string;
								chunk?: string;
								exitCode?: number;
							};
							if (ev === "ready") {
								if (parsed.terminal) setSession(parsed.terminal);
								if (parsed.snapshot) {
									applyChunk(bufRef.current, parsed.snapshot);
									bump();
								}
								setStatus("live");
							} else if (ev === "data" && typeof parsed.chunk === "string") {
								applyChunk(bufRef.current, parsed.chunk);
								bump();
							} else if (ev === "exit") {
								exited = true;
								termIdRef.current = null;
								setExitCode(parsed.exitCode ?? 0);
								setStatus("exited");
							}
						} catch {}
					},
				});
				if (!cancelled && !exited)
					throw Error(
						"Terminal disconnected. Reconnect to see the current prompt.",
					);
			} catch (err) {
				if (cancelled) return;
				termIdRef.current = null;
				clearTimeout(inputTimerRef.current);
				pendingInputRef.current = "";
				setStatus("error");
				setErrorText(
					err instanceof Error ? err.message : "Could not open terminal.",
				);
			}
		})();

		return () => {
			cancelled = true;
			clearTimeout(inputTimerRef.current);
			inputTimerRef.current = undefined;
			writes.current = Promise.resolve();
			abort.abort();
			const idToClose = openedId ?? termIdRef.current;
			termIdRef.current = null;
			if (idToClose) void api.closeTerminal(idToClose).catch(() => {});
		};
	}, [agentId, mode, nonce, expectedPid, retry]);

	useEffect(() => {
		const el = screenRef.current,
			probe = measureRef.current;
		if (!el || !probe) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const compute = () => {
			const rect = el.getBoundingClientRect(),
				pr = probe.getBoundingClientRect();
			const cols = Math.max(
				20,
				Math.floor((rect.width - 20) / (pr.width > 0 ? pr.width / 10 : 7.8)),
			);
			const rows = Math.max(
				4,
				Math.floor((rect.height - 16) / (pr.height > 0 ? pr.height : 18)),
			);
			if (cols !== dimsRef.current.cols || rows !== dimsRef.current.rows)
				setDims({ cols, rows });
			const id = termIdRef.current,
				last = lastSentDimsRef.current;
			if (
				!expectedPid &&
				id &&
				(!last || last.cols !== cols || last.rows !== rows)
			) {
				clearTimeout(timer);
				timer = setTimeout(() => {
					lastSentDimsRef.current = { cols, rows };
					void api.terminalResize(id, cols, rows).catch(() => {});
				}, 120);
			}
		};
		compute();
		const ro = new ResizeObserver(compute);
		ro.observe(el);
		return () => {
			clearTimeout(timer);
			ro.disconnect();
		};
	}, [session?.id, expectedPid]);

	useEffect(() => {
		const el = screenRef.current;
		if (el && renderVer >= 0) el.scrollTop = el.scrollHeight;
	}, [renderVer]);
	useEffect(() => () => clearTimeout(copyTimerRef.current), []);

	const renderedLines = useMemo(() => {
		void renderVer;
		return bufRef.current.lines.map((l) => parseAnsi(l.raw));
	}, [renderVer]);

	const copyBuffer = async () => {
		if (
			await copyText(
				bufRef.current.lines
					.map((l) => stripAnsi(l.raw))
					.join("\n")
					.trimEnd(),
			)
		) {
			setCopied(true);
			clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
		}
	};

	const resizeHandlers = usePointerResize({
		orientation: "horizontal",
		value: termHeight.value,
		min: TERM_HEIGHT_MIN,
		max: TERM_HEIGHT_MAX,
		step: 24,
		invert: true,
		onChange: (next, commit) => setTermHeight(next, commit),
		onReset: resetTermHeight,
	});

	return (
		<section
			className="d-term-drawer relative z-[2] flex-none flex flex-col min-h-[180px] max-h-[68vh] border-t border-[var(--ds-border-strong)] bg-[var(--ds-term-bg)] text-[var(--ds-term-text)]"
			aria-label="Integrated terminal"
			style={
				expectedPid
					? { height: "55dvh", maxHeight: "60dvh" }
					: { height: `${termHeight.value}px` }
			}
		>
			{!expectedPid && (
				<div
					role="separator"
					className="d-term-resizer"
					aria-label="Resize terminal"
					title="Drag to resize terminal. Double-click to reset."
					{...resizeHandlers}
				/>
			)}
			<div
				className="d-term-bar flex flex-wrap items-center gap-x-1.5 gap-y-1 py-[5px] px-2.5 bg-[var(--ds-surface-2)] text-[var(--ds-text)] border-b border-[var(--ds-border)] flex-none min-w-0"
				role="toolbar"
				aria-label="Terminal controls"
			>
				{!expectedPid && (
					<div
						className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-bg-sunken)] border border-[var(--ds-border)] flex-none"
						role="group"
						aria-label="Terminal mode"
					>
						{(
							[
								["attach", "Attach", "Attach to agent terminal"],
								["shell", "Shell", "Open interactive shell"],
							] as const
						).map(([m, label, title]) => (
							<button
								key={m}
								type="button"
								className={`d-btn ghost sm${mode === m ? " is-active" : ""}`}
								aria-pressed={mode === m}
								title={title}
								onClick={() => openTerminalDrawer(agentId, m)}
							>
								{label}
							</button>
						))}
					</div>
				)}
				<span
					className="text-[length:var(--ds-text-caption)] font-mono text-[var(--ds-text-2)] ds-ellipsis min-w-0"
					title={session?.cwd ?? undefined}
				>
					{session?.agentName ?? "Terminal"}
					{session?.cwd ? ` · ${session.cwd}` : ""}
				</span>
				<span className="text-[length:var(--ds-text-caption)] font-mono text-[var(--ds-text-3)] ds-num whitespace-nowrap flex-none">
					{dims.cols}×{dims.rows}
				</span>
				{status === "exited" && exitCode !== null && (
					<span
						className={`ds-pill whitespace-nowrap flex-none ${exitCode === 0 ? "ds-tone-ok" : "ds-tone-danger"}`}
						title={`Process exited with code ${exitCode}`}
					>
						Exited {exitCode}
					</span>
				)}
				<span className="spacer" />
				{expectedPid ? (
					<div className="flex flex-wrap gap-1">
						{[
							["ArrowUp", "↑"],
							["ArrowDown", "↓"],
							["Tab", "Tab"],
							["Escape", "Esc"],
							["Enter", "Enter"],
						].map(([key, label]) => (
							<button
								type="button"
								className="btn min-h-11 min-w-11"
								key={key}
								aria-label={key}
								disabled={status !== "live"}
								onClick={() => sendInput(KEY_BYTES[key!]!)}
							>
								{label}
							</button>
						))}
					</div>
				) : (
					<>
						<button
							type="button"
							className="d-btn ghost sm"
							disabled={status !== "live"}
							title="Send Ctrl+C interrupt"
							onClick={() => {
								sendInput("\x03");
								inputRef.current?.focus();
							}}
						>
							Ctrl+C
						</button>
						<button
							type="button"
							className="d-btn ghost sm"
							title="Copy terminal output"
							onClick={() => void copyBuffer()}
						>
							{copied ? (
								<CheckIcon aria-hidden="true" />
							) : (
								<CopyIcon aria-hidden="true" />
							)}
							<span>{copied ? "Copied" : "Copy"}</span>
						</button>
						<button
							type="button"
							className="d-btn ghost sm"
							title="Clear terminal screen"
							onClick={() => {
								bufRef.current = createTermState();
								bump();
								inputRef.current?.focus();
							}}
						>
							<Trash2Icon aria-hidden="true" />
							<span>Clear</span>
						</button>
					</>
				)}
				<button
					type="button"
					className="d-btn ghost sm icon"
					aria-label="Close terminal"
					title="Close terminal"
					onClick={onClose ?? closeTerminalDrawer}
				>
					<XIcon aria-hidden="true" />
				</button>
			</div>
			<div
				className="d-term-screen"
				ref={screenRef}
				onPointerUp={() =>
					!window.getSelection()?.toString() && inputRef.current?.focus()
				}
			>
				<span
					ref={measureRef}
					className="absolute invisible pointer-events-none whitespace-pre font-mono text-[length:var(--ds-text-code)] leading-[18px]"
					aria-hidden="true"
				>
					MMMMMMMMMM
				</span>
				<textarea
					ref={inputRef}
					className="absolute left-0 top-0 size-px opacity-0 border-0 p-0 resize-none pointer-events-none"
					aria-label="Terminal input"
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					spellCheck={false}
					onKeyDown={(e) => {
						if (
							e.ctrlKey &&
							!e.metaKey &&
							!e.altKey &&
							(e.key === "`" || e.code === "Backquote")
						)
							return;
						const bytes = keyToBytes(e);
						if (bytes !== null) {
							e.preventDefault();
							sendInput(bytes);
						}
					}}
					onInput={(e) => {
						const el = e.currentTarget;
						if (el.value) {
							sendInput(el.value);
							el.value = "";
						}
					}}
					onPaste={(e) => {
						const text = e.clipboardData.getData("text");
						if (text) {
							e.preventDefault();
							sendInput(text);
						}
					}}
				/>
				{errorText ? (
					<div
						className="flex items-center gap-2.5 text-[var(--ds-danger-text)] bg-[var(--ds-danger-soft)] px-3 py-2 rounded-[var(--ds-radius-md)] font-sans text-[length:var(--ds-text-secondary)]"
						role="alert"
					>
						<span>{errorText}</span>
						<button
							type="button"
							className="d-btn sm"
							title="Retry opening terminal"
							onClick={() =>
								expectedPid
									? setRetry((n) => n + 1)
									: openTerminalDrawer(agentId, mode)
							}
						>
							Retry
						</button>
					</div>
				) : (
					<div
						className="d-term-lines min-w-0 whitespace-pre-wrap break-words select-text"
						role="log"
						aria-live="off"
					>
						{renderedLines.map((spans, idx) => (
							<div key={idx} className="min-h-[18px]">
								{spans.length === 0
									? "\u00a0"
									: spans.map((s, j) => (
											<span key={j} className={ansiClass(s) || undefined}>
												{s.text}
											</span>
										))}
								{idx === bufRef.current.row && status === "live" && (
									<span
										className="inline-block w-[7px] h-[14px] align-text-bottom bg-[var(--ds-term-text)] opacity-85 ml-px"
										aria-hidden="true"
									/>
								)}
							</div>
						))}
					</div>
				)}
			</div>
		</section>
	);
}

export default observer(TerminalDrawerImpl);
