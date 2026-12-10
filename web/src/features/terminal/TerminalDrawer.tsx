import { CheckIcon, CopyIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, authHeaders } from "../../api/client.ts";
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

function truncateLine(raw: string, maxCol: number): TermLine {
	if (maxCol <= 0) return { raw: "", len: 0 };
	let out = "";
	let count = 0;
	let i = 0;
	while (i < raw.length && count < maxCol) {
		if (raw[i] === ESC) {
			const rest = raw.slice(i);
			const csi = CSI_RE.exec(rest);
			if (csi) {
				out += csi[0];
				i += csi[0].length;
				continue;
			}
			const osc = OSC_RE.exec(rest);
			if (osc) {
				i += osc[0].length;
				continue;
			}
			i += Math.min(2, rest.length);
			continue;
		}
		out += raw[i];
		count++;
		i++;
	}
	return { raw: out, len: count };
}

function writeCharAt(line: TermLine, col: number, ch: string): TermLine {
	if (col >= line.len) {
		const pad = col > line.len ? " ".repeat(col - line.len) : "";
		return {
			raw: line.raw + pad + ch,
			len: col + 1,
		};
	}
	let out = "";
	let count = 0;
	let i = 0;
	let replaced = false;
	while (i < line.raw.length) {
		if (line.raw[i] === ESC) {
			const rest = line.raw.slice(i);
			const csi = CSI_RE.exec(rest);
			if (csi) {
				out += csi[0];
				i += csi[0].length;
				continue;
			}
			const osc = OSC_RE.exec(rest);
			if (osc) {
				i += osc[0].length;
				continue;
			}
			i += Math.min(2, rest.length);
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

function createTermState(): TermState {
	return {
		lines: [{ raw: "", len: 0 }],
		row: 0,
		col: 0,
		activeSgr: "",
		pending: "",
	};
}

function applyChunk(state: TermState, chunk: string): void {
	const input = state.pending + chunk;
	state.pending = "";
	let i = 0;

	const ensureRow = (r: number) => {
		while (state.lines.length <= r) {
			state.lines.push({ raw: state.activeSgr, len: 0 });
		}
		while (state.lines.length > MAX_SCROLLBACK) {
			state.lines.shift();
			if (state.row > 0) state.row--;
		}
	};

	while (i < input.length) {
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
				const params = m[1] ?? "";
				const final = m[3]!;
				i += m[0].length;
				if (final === "m") {
					if (params === "" || params === "0") {
						state.activeSgr = "";
					} else {
						state.activeSgr = m[0];
					}
					ensureRow(state.row);
					state.lines[state.row]!.raw += m[0];
				} else if (final === "J" && (params === "2" || params === "3")) {
					state.lines = [{ raw: "", len: 0 }];
					state.row = 0;
					state.col = 0;
					state.activeSgr = "";
				} else if (final === "H" || final === "f") {
					const parts = params.split(";").map((n) => Number(n) || 1);
					const r = Math.max(0, (parts[0] ?? 1) - 1);
					const c = Math.max(0, (parts[1] ?? 1) - 1);
					state.row = Math.min(r, Math.max(0, state.lines.length - 1));
					state.col = c;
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
		if (ch === "\r") {
			state.col = 0;
			i++;
			continue;
		}
		if (ch === "\n") {
			state.row++;
			state.col = 0;
			ensureRow(state.row);
			i++;
			continue;
		}
		if (ch === "\b") {
			state.col = Math.max(0, state.col - 1);
			i++;
			continue;
		}
		if (ch === "\t") {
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
			i++;
			continue;
		}
		if (ch < " " && ch !== "\t") {
			i++;
			continue;
		}
		ensureRow(state.row);
		state.lines[state.row] = writeCharAt(
			state.lines[state.row]!,
			state.col,
			ch,
		);
		state.col++;
		i++;
	}
}

function keyToBytes(e: React.KeyboardEvent): string | null {
	if (e.ctrlKey && !e.metaKey && !e.altKey) {
		const k = e.key.toLowerCase();
		if (k === "c") return "\x03";
		if (k === "d") return "\x04";
		if (k === "l") return "\x0c";
		if (k === "`" || e.code === "Backquote") return null;
	}
	if (e.metaKey || e.ctrlKey || e.altKey) return null;
	switch (e.key) {
		case "Enter":
			return "\r";
		case "Backspace":
			return "\x7f";
		case "Tab":
			return "\t";
		case "Escape":
			return "\x1b";
		case "ArrowUp":
			return "\x1b[A";
		case "ArrowDown":
			return "\x1b[B";
		case "ArrowRight":
			return "\x1b[C";
		case "ArrowLeft":
			return "\x1b[D";
		case "Home":
			return "\x1b[H";
		case "End":
			return "\x1b[F";
		case "Delete":
			return "\x1b[3~";
		default:
			return e.key.length === 1 ? e.key : null;
	}
}

function TermHeightResizer() {
	const drag = useRef<{ y: number; h: number; next: number; frame: number }>(
		null,
	);
	const h = termHeight.value;
	const end = (e: React.PointerEvent<HTMLDivElement>) => {
		const d = drag.current;
		if (!d) return;
		cancelAnimationFrame(d.frame);
		drag.current = null;
		document.documentElement.classList.remove("d-resizing-row");
		if (e.currentTarget.hasPointerCapture(e.pointerId))
			e.currentTarget.releasePointerCapture(e.pointerId);
		setTermHeight(d.next, true);
	};
	return (
		<div
			className="d-term-resizer"
			role="separator"
			aria-orientation="horizontal"
			aria-label="Resize terminal"
			aria-valuemin={TERM_HEIGHT_MIN}
			aria-valuemax={TERM_HEIGHT_MAX}
			aria-valuenow={h}
			tabIndex={0}
			title="Drag to resize terminal. Double-click to reset."
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				e.preventDefault();
				e.currentTarget.setPointerCapture(e.pointerId);
				drag.current = { y: e.clientY, h, next: h, frame: 0 };
				document.documentElement.classList.add("d-resizing-row");
			}}
			onPointerMove={(e) => {
				const d = drag.current;
				if (!d) return;
				d.next = d.h - (e.clientY - d.y);
				cancelAnimationFrame(d.frame);
				d.frame = requestAnimationFrame(() => setTermHeight(d.next, false));
			}}
			onPointerUp={end}
			onPointerCancel={end}
			onDoubleClick={resetTermHeight}
			onKeyDown={(e) => {
				const next =
					e.key === "ArrowUp"
						? h + 24
						: e.key === "ArrowDown"
							? h - 24
							: e.key === "Home"
								? TERM_HEIGHT_MAX
								: e.key === "End"
									? TERM_HEIGHT_MIN
									: null;
				if (next === null) return;
				e.preventDefault();
				setTermHeight(next, true);
			}}
		/>
	);
}

function TerminalDrawerImpl({
	agentId,
	mode,
	nonce,
}: {
	agentId: string;
	mode: TerminalMode;
	nonce: number;
}) {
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

	const flushInput = (overrideId?: string) => {
		clearTimeout(inputTimerRef.current);
		inputTimerRef.current = undefined;
		const data = pendingInputRef.current;
		const id = overrideId ?? termIdRef.current;
		if (!data || !id) return;
		pendingInputRef.current = "";
		void api.terminalInput(id, data).catch(() => {});
	};

	const sendInput = (data: string) => {
		if (!data || !termIdRef.current || status === "exited") return;
		pendingInputRef.current += data;
		if (data.includes("\r") || data.includes("\n") || data.includes("\x03")) {
			flushInput();
			return;
		}
		if (!inputTimerRef.current) {
			inputTimerRef.current = setTimeout(() => flushInput(), 12);
		}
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

		const run = async () => {
			try {
				const initial = dimsRef.current;
				const { terminal } = await api.openTerminal(agentId, {
					mode,
					cols: initial.cols,
					rows: initial.rows,
				});
				if (cancelled) {
					void api.closeTerminal(terminal.id).catch(() => {});
					return;
				}
				openedId = terminal.id;
				termIdRef.current = terminal.id;
				lastSentDimsRef.current = { cols: initial.cols, rows: initial.rows };
				setSession(terminal);
				setTimeout(() => inputRef.current?.focus(), 0);

				const res = await fetch(
					`${API_BASE}/terminals/${encodeURIComponent(terminal.id)}/stream`,
					{
						headers: authHeaders({ Accept: "text/event-stream" }),
						credentials: "omit",
						cache: "no-store",
						signal: abort.signal,
					},
				);
				if (!res.ok || !res.body) {
					throw new ApiError("http", res.status, null);
				}
				const reader = res.body
					.pipeThrough(new TextDecoderStream())
					.getReader();
				let sseBuf = "";
				for (;;) {
					const { value, done } = await reader.read();
					if (done || cancelled) break;
					sseBuf += value.replaceAll("\r\n", "\n");
					let sep = sseBuf.indexOf("\n\n");
					while (sep >= 0) {
						const block = sseBuf.slice(0, sep);
						sseBuf = sseBuf.slice(sep + 2);
						let ev = "";
						let data = "";
						for (const line of block.split("\n")) {
							if (line.startsWith("event:")) ev = line.slice(6).trim();
							else if (line.startsWith("data:"))
								data += (data ? "\n" : "") + line.slice(5).trimStart();
						}
						if (ev && data) {
							try {
								const parsed = JSON.parse(data) as {
									terminal?: TerminalSessionInfo;
									snapshot?: string;
									chunk?: string;
									exitCode?: number;
								};
								if (ev === "ready") {
									if (parsed.terminal) setSession(parsed.terminal);
									if (typeof parsed.snapshot === "string" && parsed.snapshot) {
										applyChunk(bufRef.current, parsed.snapshot);
										bump();
									}
									setStatus("live");
								} else if (ev === "data" && typeof parsed.chunk === "string") {
									applyChunk(bufRef.current, parsed.chunk);
									bump();
								} else if (ev === "exit") {
									setExitCode(parsed.exitCode ?? 0);
									setStatus("exited");
								}
							} catch {}
						}
						sep = sseBuf.indexOf("\n\n");
					}
				}
			} catch (err) {
				if (cancelled || (err as Error).name === "AbortError") return;
				setStatus("error");
				setErrorText(
					err instanceof Error ? err.message : "Could not open terminal.",
				);
			}
		};

		void run();
		return () => {
			cancelled = true;
			clearTimeout(inputTimerRef.current);
			abort.abort();
			const idToClose = openedId ?? termIdRef.current;
			termIdRef.current = null;
			if (idToClose) void api.closeTerminal(idToClose).catch(() => {});
		};
	}, [agentId, mode, nonce]);

	useEffect(() => {
		const el = screenRef.current;
		const probe = measureRef.current;
		if (!el || !probe) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const compute = () => {
			const rect = el.getBoundingClientRect();
			const probeRect = probe.getBoundingClientRect();
			const cw = probeRect.width > 0 ? probeRect.width / 10 : 7.8;
			const lh = probeRect.height > 0 ? probeRect.height : 18;
			const cols = Math.max(20, Math.floor((rect.width - 20) / cw));
			const rows = Math.max(4, Math.floor((rect.height - 16) / lh));
			if (cols !== dimsRef.current.cols || rows !== dimsRef.current.rows) {
				setDims({ cols, rows });
			}
			const id = termIdRef.current;
			const last = lastSentDimsRef.current;
			if (id && (!last || last.cols !== cols || last.rows !== rows)) {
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
	}, [session?.id]);

	useEffect(() => {
		const el = screenRef.current;
		if (el && renderVer >= 0) {
			el.scrollTop = el.scrollHeight;
		}
	}, [renderVer]);

	useEffect(() => () => clearTimeout(copyTimerRef.current), []);

	const renderedLines = useMemo(() => {
		void renderVer;
		return bufRef.current.lines.map((line) => parseAnsi(line.raw));
	}, [renderVer]);

	const clearScreen = () => {
		bufRef.current = createTermState();
		bump();
		inputRef.current?.focus();
	};

	const copyBuffer = async () => {
		const text = bufRef.current.lines
			.map((l) => stripAnsi(l.raw))
			.join("\n")
			.trimEnd();
		if (await copyText(text)) {
			setCopied(true);
			clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
		}
	};

	const handleClose = () => {
		closeTerminalDrawer();
	};

	return (
		<section
			className="d-term-drawer"
			aria-label="Integrated terminal"
			style={{ height: `${termHeight.value}px` }}
		>
			<TermHeightResizer />
			<div className="d-term-bar" role="toolbar" aria-label="Terminal controls">
				<div className="d-term-modes" role="group" aria-label="Terminal mode">
					<button
						type="button"
						className={`d-btn ghost sm${mode === "attach" ? " is-active" : ""}`}
						aria-pressed={mode === "attach"}
						title="Attach to agent terminal"
						onClick={() => openTerminalDrawer(agentId, "attach")}
					>
						Attach
					</button>
					<button
						type="button"
						className={`d-btn ghost sm${mode === "shell" ? " is-active" : ""}`}
						aria-pressed={mode === "shell"}
						title="Open interactive shell"
						onClick={() => openTerminalDrawer(agentId, "shell")}
					>
						Shell
					</button>
				</div>
				<span className="d-term-meta" title={session?.cwd ?? undefined}>
					{session?.agentName ?? "Terminal"}
					{session?.cwd ? ` · ${session.cwd}` : ""}
				</span>
				<span className="d-term-dims">
					{dims.cols}×{dims.rows}
				</span>
				{status === "exited" && exitCode !== null && (
					<span
						className={`d-term-exit${exitCode === 0 ? " is-ok" : " is-fail"}`}
						title={`Process exited with code ${exitCode}`}
					>
						Exited {exitCode}
					</span>
				)}
				<span className="spacer" />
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
					onClick={clearScreen}
				>
					<Trash2Icon aria-hidden="true" />
					<span>Clear</span>
				</button>
				<button
					type="button"
					className="d-btn ghost sm icon"
					aria-label="Close terminal"
					title="Close terminal"
					onClick={handleClose}
				>
					<XIcon aria-hidden="true" />
				</button>
			</div>
			<div
				className="d-term-screen"
				ref={screenRef}
				onPointerUp={() => {
					if (!window.getSelection()?.toString()) inputRef.current?.focus();
				}}
			>
				<span ref={measureRef} className="d-term-measure" aria-hidden="true">
					MMMMMMMMMM
				</span>
				<textarea
					ref={inputRef}
					className="d-term-input"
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
						) {
							return;
						}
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
					<div className="d-term-err" role="alert">
						<span>{errorText}</span>
						<button
							type="button"
							className="d-btn sm"
							title="Retry opening terminal"
							onClick={() => openTerminalDrawer(agentId, mode)}
						>
							Retry
						</button>
					</div>
				) : (
					<div className="d-term-lines" role="log" aria-live="off">
						{renderedLines.map((spans, idx) => (
							<div key={idx} className="d-term-line">
								{spans.length === 0
									? "\u00a0"
									: spans.map((s, j) => (
											<span key={j} className={ansiClass(s) || undefined}>
												{s.text}
											</span>
										))}
								{idx === bufRef.current.row && status === "live" && (
									<span className="d-term-cursor" aria-hidden="true" />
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
