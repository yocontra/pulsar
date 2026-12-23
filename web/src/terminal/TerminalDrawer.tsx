import { CheckIcon, CopyIcon, Trash2Icon, XIcon } from "lucide-react";
import {
	type CSSProperties,
	type KeyboardEvent,
	memo,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import "../features/splits/splits.css";
import { ApiError, api, authHeaders } from "../api/client.ts";
import { proveAsk } from "../api/prove-state.ts";
import { readSseStream } from "../api/sse.ts";
import {
	API_BASE,
	type TerminalMode,
	type TerminalSessionInfo,
} from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { apiErrorText } from "../ds/index.ts";
import { copyText } from "../lib/clipboard.ts";
import {
	closeTerminalDrawer,
	openTerminalDrawer,
	resetTermHeight,
	setTermHeight,
	TERM_HEIGHT_MAX,
	TERM_HEIGHT_MIN,
	termHeight,
} from "../lib/splits.ts";
import { findAgent } from "../lib/store.ts";
import { usePointerResize } from "../lib/use-pointer-resize.ts";
import { ansiClass } from "../render/ansi.ts";
import { onBackground, VtScreen, type VtSpan } from "./vt.ts";

const RECONNECT =
	"The connection to the terminal ended. Reconnect to open it again.";
const SLOW_MS = 5000;
// --ds-hit is 28 px on desktop and 44 px on the phone.
const HIT = "min-h-[var(--ds-hit)] min-w-[var(--ds-hit)]";
const KEY = "min-h-[max(40px,var(--ds-hit))] min-w-[max(40px,var(--ds-hit))]";

function toCtrlByte(data: string): string | null {
	if (data.length !== 1) return null;
	if (data === " ") return "\x00";
	const ch = data.toLowerCase();
	const code = ch.charCodeAt(0);
	if (code >= 97 && code <= 122) return String.fromCharCode(code - 96);
	if (ch === "[") return "\x1b";
	if (ch === "\\") return "\x1c";
	if (ch === "]") return "\x1d";
	if (ch === "^") return "\x1e";
	if (ch === "_") return "\x1f";
	return null;
}

function modParam(e: KeyboardEvent<HTMLTextAreaElement>): number {
	return 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
}

const ARROW_CODE: Record<string, string> = {
	ArrowUp: "A",
	ArrowDown: "B",
	ArrowRight: "C",
	ArrowLeft: "D",
	Home: "H",
	End: "F",
};

const TILDE_CODE: Record<string, number> = {
	Insert: 2,
	Delete: 3,
	PageUp: 5,
	PageDown: 6,
	F5: 15,
	F6: 17,
	F7: 18,
	F8: 19,
	F9: 20,
	F10: 21,
	F11: 23,
	F12: 24,
};

const FN_O_CODE: Record<string, string> = {
	F1: "P",
	F2: "Q",
	F3: "R",
	F4: "S",
};

function keyToBytes(
	e: KeyboardEvent<HTMLTextAreaElement>,
	appCursor: boolean,
): string | null {
	if (e.nativeEvent.isComposing) return null;
	if (e.metaKey) return null;

	const key = e.key;
	if (key === "Dead" || key === "Process" || key === "Unidentified")
		return null;

	if (
		e.ctrlKey &&
		e.shiftKey &&
		(key.toLowerCase() === "c" || key.toLowerCase() === "v")
	) {
		return null;
	}

	if (key === "Enter") return "\r";
	if (key === "Backspace") return e.altKey ? "\x1b\x7f" : "\x7f";
	if (key === "Escape") return "\x1b";
	if (key === "Tab") return e.shiftKey ? "\x1b[Z" : "\t";

	const mod = modParam(e);
	const arrow = ARROW_CODE[key];
	if (arrow) {
		if (mod > 1) return `\x1b[1;${mod}${arrow}`;
		return appCursor ? `\x1bO${arrow}` : `\x1b[${arrow}`;
	}

	const fnO = FN_O_CODE[key];
	if (fnO) return mod > 1 ? `\x1b[1;${mod}${fnO}` : `\x1bO${fnO}`;

	const tilde = TILDE_CODE[key];
	if (tilde !== undefined) {
		return mod > 1 ? `\x1b[${tilde};${mod}~` : `\x1b[${tilde}~`;
	}

	if (e.ctrlKey && !e.altKey) {
		const ctrl = toCtrlByte(key);
		if (ctrl) return ctrl;
	}

	if (e.altKey && !e.ctrlKey && key.length === 1) {
		return `\x1b${key}`;
	}

	if (!e.ctrlKey && !e.altKey && key.length === 1) {
		return key;
	}

	return null;
}

function vtSpanClass(s: VtSpan): string | undefined {
	const { fg, bg } = onBackground(s);
	const base = ansiClass({
		...s,
		fg: fg && !s.cursor ? undefined : s.fg,
		bg: bg && !s.cursor ? undefined : s.bg,
	});
	const parts: string[] = [];
	if (base) parts.push(base);
	if (s.inverse) parts.push("ansi-inv");
	if (s.cursor) parts.push("d-term-cursor");
	return parts.length ? parts.join(" ") : undefined;
}

function vtSpanStyle(s: VtSpan): CSSProperties | undefined {
	if (s.cursor) return undefined;
	const { fg, bg } = onBackground(s);
	if (!fg && !bg) return undefined;
	return s.inverse
		? { ...(bg && { color: bg }), ...(fg && { backgroundColor: fg }) }
		: { ...(fg && { color: fg }), ...(bg && { backgroundColor: bg }) };
}

// Prompt themes use symbols from special fonts (Powerline, Nerd Fonts) in the
// private-use area. Without the font each one is an empty box, so draw the
// separators with block characters and leave the other symbols blank.
const PROMPT_SYMBOLS: Record<string, string> = {
	"\ue0b0": "\u258c",
	"\ue0b1": "\u2502",
	"\ue0b2": "\u2590",
	"\ue0b3": "\u2502",
};
const promptText = (text: string) =>
	text.replace(/[\ue000-\uf8ff]/g, (ch) => PROMPT_SYMBOLS[ch] ?? " ");

const TermLine = memo(function TermLine({ spans }: { spans: VtSpan[] }) {
	return (
		<div>
			{spans.length === 0
				? "\u00a0"
				: spans.map((s, j) => (
						<span key={j} className={vtSpanClass(s)} style={vtSpanStyle(s)}>
							{promptText(s.text)}
						</span>
					))}
		</div>
	);
});

function TerminalDrawerImpl({
	agentId,
	mode,
	nonce,
	expectedPid,
	mobile = false,
	onMode,
	onClose,
}: {
	expectedPid?: number;
	mobile?: boolean;
	/** Changes the mode where the desktop drawer state is not used. */
	onMode?: (mode: TerminalMode) => void;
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
	const [slow, setSlow] = useState(false);
	const [errorText, setErrorText] = useState<string | null>(null);
	const [exitCode, setExitCode] = useState<number | null>(null);
	const [copied, setCopied] = useState(false);
	const [ctrlArmed, setCtrlArmed] = useState(false);
	const [dims, setDims] = useState({ cols: 80, rows: 16 });
	const [, setTick] = useState(0);

	const screenRef = useRef<HTMLDivElement>(null);
	const measureRef = useRef<HTMLSpanElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const vtRef = useRef<VtScreen>(new VtScreen(80, 16));
	const termIdRef = useRef<string | null>(null);
	const statusRef = useRef(status);
	statusRef.current = status;
	const ctrlArmedRef = useRef(ctrlArmed);
	ctrlArmedRef.current = ctrlArmed;
	const dimsRef = useRef(dims);
	dimsRef.current = dims;
	const stickBottomRef = useRef(true);
	const rafRef = useRef<number | null>(null);
	const pendingInputRef = useRef("");
	const inputTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const lastSentDimsRef = useRef<{ cols: number; rows: number } | null>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);

	const agent = findAgent(agentId);
	const hasTmux = Boolean(agent?.tmux);
	const switchMode =
		onMode ?? ((m: TerminalMode) => openTerminalDrawer(agentId, m));
	const showModeToggle = !expectedPid && (hasTmux || mode === "attach");

	const scheduleRender = () => {
		const el = screenRef.current;
		if (el) {
			stickBottomRef.current =
				el.scrollHeight - el.scrollTop - el.clientHeight < 40;
		}
		if (rafRef.current !== null) return;
		rafRef.current = requestAnimationFrame(() => {
			rafRef.current = null;
			setTick((n) => (n + 1) & 0x3fffffff);
		});
	};

	const renderNow = () => {
		if (rafRef.current !== null) {
			cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		}
		stickBottomRef.current = true;
		setTick((n) => (n + 1) & 0x3fffffff);
	};

	const writes = useRef(Promise.resolve());
	const flushInput = () => {
		clearTimeout(inputTimerRef.current);
		inputTimerRef.current = undefined;
		const data = pendingInputRef.current;
		const id = termIdRef.current;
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
					setErrorText("Check the terminal before retrying unconfirmed input.");
				}
			});
	};

	const sendInput = (data: string) => {
		if (!data || !termIdRef.current || statusRef.current !== "live") return;
		stickBottomRef.current = true;
		pendingInputRef.current += data;
		if (data.includes("\r") || data.includes("\n") || data.includes("\x03")) {
			flushInput();
			return;
		}
		if (!inputTimerRef.current)
			inputTimerRef.current = setTimeout(() => flushInput(), 12);
	};

	const sendInputRef = useRef(sendInput);
	sendInputRef.current = sendInput;
	vtRef.current.setReplyHandler((seq) => sendInputRef.current(seq));

	const measureGrid = () => {
		const screenEl = screenRef.current;
		const measureEl = measureRef.current;
		if (!screenEl || !measureEl || screenEl.clientWidth === 0) {
			return dimsRef.current;
		}
		const cs = getComputedStyle(screenEl);
		const padX =
			(Number.parseFloat(cs.paddingLeft) || 10) +
			(Number.parseFloat(cs.paddingRight) || 10);
		const padY =
			(Number.parseFloat(cs.paddingTop) || 8) +
			(Number.parseFloat(cs.paddingBottom) || 8);
		const charW = measureEl.getBoundingClientRect().width / 10 || 7.8;
		const lineH =
			Number.parseFloat(cs.lineHeight) ||
			measureEl.getBoundingClientRect().height ||
			(mobile ? 16 : 18);
		const cols = Math.max(
			20,
			Math.min(400, Math.floor((screenEl.clientWidth - padX) / charW)),
		);
		const rows = Math.max(
			5,
			Math.min(150, Math.floor((screenEl.clientHeight - padY) / lineH)),
		);
		return { cols, rows };
	};

	useEffect(() => {
		const screenEl = screenRef.current;
		if (!screenEl) return;
		let resizeTimer: ReturnType<typeof setTimeout> | undefined;
		const syncSize = () => {
			const { cols, rows } = measureGrid();
			const resized = vtRef.current.resize(cols, rows);
			if (cols !== dimsRef.current.cols || rows !== dimsRef.current.rows) {
				setDims({ cols, rows });
			}
			if (resized) scheduleRender();
			const id = termIdRef.current;
			const last = lastSentDimsRef.current;
			if (
				!expectedPid &&
				id &&
				(!last || last.cols !== cols || last.rows !== rows)
			) {
				clearTimeout(resizeTimer);
				resizeTimer = setTimeout(() => {
					lastSentDimsRef.current = { cols, rows };
					void api.terminalResize(id, cols, rows).catch(() => {});
				}, 100);
			}
		};
		syncSize();
		const ro = new ResizeObserver(syncSize);
		ro.observe(screenEl);
		return () => {
			clearTimeout(resizeTimer);
			ro.disconnect();
		};
	}, [expectedPid, mobile]);

	useLayoutEffect(() => {
		const el = screenRef.current;
		if (el && stickBottomRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	});

	useEffect(() => {
		let cancelled = false;
		const abort = new AbortController();
		let openedId: string | null = null;
		termIdRef.current = null;
		lastSentDimsRef.current = null;
		pendingInputRef.current = "";
		setCtrlArmed(false);
		setSession(null);
		setExitCode(null);
		setErrorText(null);
		setStatus("connecting");
		vtRef.current.reset();
		renderNow();

		(async () => {
			try {
				const { cols, rows } = measureGrid();
				vtRef.current.resize(cols, rows);
				setDims({ cols, rows });
				const { terminal } = await api.openTerminal(agentId, {
					mode,
					expectedPid,
					cols,
					rows,
				});
				if (cancelled)
					return void api.closeTerminal(terminal.id).catch(() => {});
				openedId = terminal.id;
				termIdRef.current = terminal.id;
				lastSentDimsRef.current = { cols, rows };
				setSession(terminal);
				if (!expectedPid && !mobile) {
					setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
				}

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
								if (parsed.snapshot) vtRef.current.write(parsed.snapshot);
								setStatus("live");
								renderNow();
							} else if (ev === "data" && typeof parsed.chunk === "string") {
								vtRef.current.write(parsed.chunk);
								scheduleRender();
							} else if (ev === "exit") {
								exited = true;
								termIdRef.current = null;
								setExitCode(parsed.exitCode ?? 0);
								setStatus("exited");
								renderNow();
							}
						} catch {}
					},
				});
				if (!cancelled && !exited) throw Error(RECONNECT);
			} catch (err) {
				if (cancelled) return;
				termIdRef.current = null;
				clearTimeout(inputTimerRef.current);
				pendingInputRef.current = "";
				setStatus("error");
				setErrorText(
					err instanceof Error && err.message === RECONNECT
						? RECONNECT
						: apiErrorText(err, "open the terminal"),
				);
			}
		})();

		return () => {
			cancelled = true;
			clearTimeout(inputTimerRef.current);
			inputTimerRef.current = undefined;
			if (rafRef.current !== null) {
				cancelAnimationFrame(rafRef.current);
				rafRef.current = null;
			}
			writes.current = Promise.resolve();
			abort.abort();
			const idToClose = openedId ?? termIdRef.current;
			termIdRef.current = null;
			if (idToClose) void api.closeTerminal(idToClose).catch(() => {});
		};
	}, [agentId, mode, nonce, expectedPid, mobile, retry]);

	useEffect(() => () => clearTimeout(copyTimerRef.current), []);

	const copyBuffer = async () => {
		const selected = window.getSelection()?.toString();
		const text = selected || vtRef.current.plainText();
		if (await copyText(text)) {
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

	const focusInput = () => {
		inputRef.current?.focus({ preventScroll: true });
	};

	const upSeq = vtRef.current.appCursor ? "\x1bOA" : "\x1b[A";
	const downSeq = vtRef.current.appCursor ? "\x1bOB" : "\x1b[B";
	const rightSeq = vtRef.current.appCursor ? "\x1bOC" : "\x1b[C";
	const leftSeq = vtRef.current.appCursor ? "\x1bOD" : "\x1b[D";

	const accessoryKeys =
		expectedPid && !mobile
			? [
					{ label: "↑", title: "ArrowUp", seq: upSeq },
					{ label: "↓", title: "ArrowDown", seq: downSeq },
					{ label: "Tab", title: "Tab", seq: "\t" },
					{ label: "Esc", title: "Escape", seq: "\x1b" },
					{ label: "Enter", title: "Enter", seq: "\r" },
				]
			: [
					{ label: "Esc", title: "Escape", seq: "\x1b" },
					{ label: "Tab", title: "Tab", seq: "\t" },
					{ label: "Ctrl+C", title: "Interrupt", seq: "\x03" },
					{ label: "↑", title: "Arrow Up", seq: upSeq },
					{ label: "↓", title: "Arrow Down", seq: downSeq },
					{ label: "←", title: "Arrow Left", seq: leftSeq },
					{ label: "→", title: "Arrow Right", seq: rightSeq },
					{ label: "Enter", title: "Enter", seq: "\r" },
				];

	const waiting =
		status === "connecting" || (status === "live" && !vtRef.current.hasText());
	useEffect(() => {
		setSlow(false);
		if (!waiting) return;
		const t = setTimeout(() => setSlow(true), SLOW_MS);
		return () => clearTimeout(t);
	}, [waiting, status]);
	const attached = mode === "attach";
	const waitText = proveAsk.value
		? "Confirm it's you to open the terminal."
		: status === "connecting"
			? slow
				? "Still opening the terminal. The machine is slow to answer."
				: "Opening the terminal…"
			: attached
				? "Connected. The terminal has no output yet."
				: slow
					? "Still starting the shell. Your shell startup files can take some seconds."
					: "Starting the shell…";
	const state =
		status === "exited"
			? null
			: status === "error"
				? { text: "Not connected", tone: "ds-tone-danger" }
				: status === "connecting"
					? { text: "Opening", tone: "" }
					: waiting && !attached
						? { text: "Starting", tone: "" }
						: { text: "Connected", tone: "ds-tone-ok" };

	const renderedLines = vtRef.current.renderLines(status === "live");

	return (
		<section
			className={`d-term-drawer${mobile ? " is-mobile" : ""} relative z-[2] ${mobile ? "flex-1 min-h-0" : "flex-none min-h-[180px]"} flex flex-col border-t border-[var(--ds-border-strong)] bg-[var(--ds-term-bg)] text-[var(--ds-term-text)]`}
			aria-label="Integrated terminal"
			style={
				mobile
					? undefined
					: expectedPid
						? { height: "55dvh", maxHeight: "60dvh" }
						: { height: `${termHeight.value}px` }
			}
		>
			{!expectedPid && !mobile && (
				<div
					role="separator"
					className="d-term-resizer"
					aria-label="Resize terminal"
					title="Drag to resize the terminal or double-click to reset."
					{...resizeHandlers}
				/>
			)}
			<div
				className={`d-term-bar flex ${mobile ? "flex-nowrap" : "flex-wrap"} items-center gap-x-1.5 gap-y-1 py-1.5 px-2.5 bg-[var(--ds-surface-2)] text-[var(--ds-text)] border-b border-[var(--ds-border)] flex-none min-w-0`}
				role="toolbar"
				aria-label="Terminal controls"
			>
				{!expectedPid &&
					(showModeToggle ? (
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
									className={`ds-btn is-ghost is-sm ${HIT}${mode === m ? " is-active" : ""}`}
									aria-pressed={mode === m}
									title={title}
									onClick={() => switchMode(m)}
								>
									{label}
								</button>
							))}
						</div>
					) : (
						<span className="ds-pill flex-none">Shell</span>
					))}
				<span
					className={`${mobile ? "flex-1 flex flex-col" : "ds-ellipsis"} min-w-0 text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]`}
					title={session?.cwd ?? undefined}
				>
					<span
						className={
							mobile
								? "ds-ellipsis text-[length:var(--ds-text-secondary)] font-medium text-[var(--ds-text)]"
								: undefined
						}
					>
						{session?.agentName ?? agent?.name ?? "Terminal"}
					</span>
					{session?.cwd && (
						<>
							{!mobile && " · "}
							<span className={`font-mono${mobile ? " ds-ellipsis" : ""}`}>
								{session.cwd}
							</span>
						</>
					)}
				</span>
				{!mobile && (
					<span className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)] ds-num whitespace-nowrap flex-none">
						{dims.cols}×{dims.rows}
					</span>
				)}
				{state && (
					<span className={`ds-pill whitespace-nowrap flex-none ${state.tone}`}>
						{state.text}
					</span>
				)}
				{status === "exited" && exitCode !== null && (
					<span
						className={`ds-pill whitespace-nowrap flex-none ${exitCode === 0 ? "ds-tone-ok" : "ds-tone-danger"}`}
						title={`Process exited with code ${exitCode}`}
					>
						{exitCode === 0 ? "Exited" : `Exited (code ${exitCode})`}
					</span>
				)}
				{!mobile && <span className="spacer" />}
				{!expectedPid && (
					<>
						{!mobile && (
							<button
								type="button"
								className="ds-btn is-sm"
								disabled={status !== "live"}
								title="Send Ctrl+C interrupt"
								onClick={() => {
									sendInput("\x03");
									focusInput();
								}}
							>
								Ctrl+C
							</button>
						)}
						<button
							type="button"
							className={`ds-btn is-sm ${HIT}`}
							title="Copy terminal output"
							onClick={() => void copyBuffer()}
						>
							{copied ? (
								<CheckIcon aria-hidden="true" />
							) : (
								<CopyIcon aria-hidden="true" />
							)}
							<span className={mobile ? "sr-only" : undefined}>
								{copied ? "Copied" : "Copy"}
							</span>
						</button>
						<button
							type="button"
							className={`ds-btn is-sm ${HIT}`}
							title="Clear terminal screen"
							onClick={() => {
								vtRef.current.clear();
								renderNow();
								focusInput();
							}}
						>
							<Trash2Icon aria-hidden="true" />
							<span className={mobile ? "sr-only" : undefined}>Clear</span>
						</button>
					</>
				)}
				<button
					type="button"
					className={`ds-btn is-sm is-icon ${HIT}`}
					aria-label="Close terminal"
					title="Close terminal"
					onClick={onClose ?? closeTerminalDrawer}
				>
					<XIcon aria-hidden="true" />
				</button>
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the click only moves the focus to the text input, which the keyboard can reach. */}
			<div
				className="d-term-screen"
				ref={screenRef}
				// Not on pointerup: after a tap the browser sends a mousedown that takes
				// the focus away again, and the phone keyboard closes.
				onClick={() => !window.getSelection()?.toString() && focusInput()}
			>
				<span
					ref={measureRef}
					className="absolute invisible pointer-events-none whitespace-pre font-mono"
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
						) {
							return;
						}
						if (
							ctrlArmedRef.current &&
							!e.ctrlKey &&
							!e.metaKey &&
							!e.altKey &&
							e.key.length === 1
						) {
							const ctrl = toCtrlByte(e.key);
							setCtrlArmed(false);
							if (ctrl) {
								e.preventDefault();
								sendInput(ctrl);
								return;
							}
						}
						const bytes = keyToBytes(e, vtRef.current.appCursor);
						if (bytes !== null) {
							e.preventDefault();
							sendInput(bytes);
						}
					}}
					onInput={(e) => {
						if (
							e.nativeEvent instanceof InputEvent &&
							e.nativeEvent.isComposing
						)
							return;
						const el = e.currentTarget;
						let val = el.value;
						if (!val) return;
						el.value = "";
						if (ctrlArmedRef.current) {
							setCtrlArmed(false);
							if (val.length === 1) {
								const ctrl = toCtrlByte(val);
								if (ctrl) val = ctrl;
							}
						}
						sendInput(val);
					}}
					onCompositionEnd={(e) => {
						const el = e.currentTarget;
						const val = el.value || e.data;
						el.value = "";
						if (val) sendInput(val);
					}}
					onPaste={(e) => {
						const text = e.clipboardData.getData("text");
						if (text) {
							e.preventDefault();
							sendInput(
								vtRef.current.bracketedPaste
									? `\x1b[200~${text}\x1b[201~`
									: text,
							);
						}
					}}
				/>
				{errorText ? (
					<div
						className="m-1 flex flex-wrap items-center gap-2.5 text-[var(--ds-danger-text)] bg-[var(--ds-danger-soft)] px-3 py-2.5 rounded-[var(--ds-radius-md)] font-sans text-[length:var(--ds-text-secondary)]"
						role="alert"
					>
						<span className="flex-1 min-w-0 [overflow-wrap:anywhere]">
							{errorText}
						</span>
						{!expectedPid && mode === "attach" && (
							<button
								type="button"
								className={`ds-btn is-primary is-sm ${HIT}`}
								onClick={() => switchMode("shell")}
							>
								Switch to Shell
							</button>
						)}
						<button
							type="button"
							className={`ds-btn is-sm ${HIT}`}
							title="Retry opening terminal"
							onClick={() => setRetry((n) => n + 1)}
						>
							{errorText === RECONNECT ? "Reconnect" : "Retry"}
						</button>
					</div>
				) : (
					<>
						{waiting && (
							<p
								className="m-0 pb-1 flex items-center gap-2 font-sans text-[length:var(--ds-text-secondary)]"
								role="status"
							>
								{!proveAsk.value && (status === "connecting" || !attached) && (
									<span className="spinner" aria-hidden="true" />
								)}
								{waitText}
							</p>
						)}
						<div
							className="d-term-lines min-w-0 whitespace-pre select-text"
							role="log"
							aria-live="off"
						>
							{renderedLines.map((line) => (
								<TermLine key={line.id} spans={line.spans} />
							))}
						</div>
						{status === "exited" && (
							<p className="m-0 pt-2 flex flex-wrap items-center gap-2.5 font-sans text-[length:var(--ds-text-secondary)]">
								{attached ? "The terminal closed." : "The shell ended."}
								<button
									type="button"
									className={`ds-btn is-sm ${HIT}`}
									onClick={() => setRetry((n) => n + 1)}
								>
									Open again
								</button>
							</p>
						)}
					</>
				)}
			</div>
			{(mobile || expectedPid) && (
				<div
					className="d-term-keys"
					role="toolbar"
					aria-label="Terminal keys"
					data-hscroll
					// Keep the focus in the input, so the phone keyboard stays open.
					onMouseDown={(e) => e.preventDefault()}
				>
					{mobile && (
						<button
							type="button"
							className={`ds-btn is-sm ${KEY}${ctrlArmed ? " is-primary" : ""}`}
							aria-pressed={ctrlArmed}
							disabled={status !== "live"}
							onClick={() => {
								setCtrlArmed((v) => !v);
								focusInput();
							}}
						>
							Ctrl
						</button>
					)}
					{accessoryKeys.map((k) => (
						<button
							key={k.label}
							type="button"
							className={`ds-btn is-sm ${KEY}`}
							aria-label={k.title}
							disabled={status !== "live"}
							onClick={() => {
								sendInput(k.seq);
								focusInput();
							}}
						>
							{k.label}
						</button>
					))}
				</div>
			)}
		</section>
	);
}

export default observer(TerminalDrawerImpl);
