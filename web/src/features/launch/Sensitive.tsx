import { useEffect, useRef, useState } from "react";
import { ApiError, ensureSession, post } from "../../api/client.ts";
import { ToolInput } from "../../approval/ToolInput.tsx";
import {
	apiErrorText,
	confirmAction,
	DisabledReason,
	ErrorState,
	LoadingRows,
	SectionHeader,
	Switch,
} from "../../ds/index.ts";
import { harnessName } from "../../ds/ui/agent-avatar.tsx";
import { roleName, splitCard } from "./card.ts";
import { ModeSwitch } from "./ModeSwitch.tsx";
import {
	nextSensitive,
	type SensitiveEvent,
	type SensitiveState,
} from "./sensitive-state.ts";

type Summary = { id: string; harness: string };
type View = Summary & {
	sessionId: string;
	version: number;
	closed: boolean;
	active: boolean;
	lines: { role: string; text: string }[];
	permissions: {
		id: string;
		title: string;
		options: { id: string; label: string }[];
	}[];
};

const WHAT: Record<string, string> = {
	discover: "find saved sessions",
	unlock: "remove the folder restriction",
	list: "load open sessions",
	open: "open the sensitive session",
	read: "reopen the session",
	send: "send the message",
	stop: "stop the agent",
	close: "close the session",
	answer: "send your answer",
};
const folderName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;

export default function Sensitive({
	cwd,
	harness,
	draft = "",
	back,
}: {
	cwd: string;
	harness: string;
	/** The message typed on the New agent form. It is never stored. */
	draft?: string;
	/** Return to the New agent form with the unsent message. */
	back: (text: string) => void;
}) {
	const [live, setLive] = useState<Summary[]>([]);
	const [listed, setListed] = useState<"loading" | "ok" | "failed">("loading");
	const [session, setSession] = useState<SensitiveState<View>>({
		kind: "list",
		seq: 0,
		busy: false,
	});
	const latest = useRef(session);
	/** False when a newer action made the event useless. */
	const dispatch = (event: SensitiveEvent<View>): boolean => {
		const next = nextSensitive(latest.current, event);
		if (!next) return false;
		latest.current = next;
		setSession(next);
		return true;
	};
	const { busy } = session;
	const current = session.kind === "session" ? session.view : undefined;
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [text, setText] = useState(draft);
	const [dir, setDir] = useState(cwd);
	const [resume, setResume] = useState("");
	const [saved, setSaved] = useState<string[] | null>(null);
	const [lock, setLock] = useState(false);
	async function run(action: string, data: Record<string, unknown> = {}) {
		dispatch({ type: "action" });
		const { seq } = latest.current;
		let view: View | "closed" | undefined;
		// The list loads after a session ends: keep the reason on the screen.
		if (action !== "list") setError("");
		setNotice("");
		try {
			await ensureSession("act");
			const body = { action, id: current?.id, ...data };
			if (action === "discover")
				setSaved(await post<string[]>("/sensitive", body));
			else if (action === "unlock") {
				await post("/sensitive", body);
				setLock(false);
				setNotice(
					"Folder restriction removed. Existing sessions stay protected.",
				);
			} else if (action === "list") {
				setLive(await post<Summary[]>("/sensitive", body));
				setListed("ok");
			} else {
				const next = await post<View>("/sensitive", body);
				view = action === "close" ? "closed" : next;
			}
		} catch (e) {
			if (action === "list") setListed("failed");
			else setError(apiErrorText(e, WHAT[action] ?? "do that"));
		}
		if (
			dispatch({ type: "action-done", seq, view }) &&
			view &&
			(action === "send" || action === "close")
		)
			setText("");
	}
	const id = current?.id;
	useEffect(() => {
		if (!id) {
			void run("list");
			return;
		}
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		let wait = 800;
		async function read() {
			const now = latest.current;
			if (now.kind !== "session") return;
			const { seq } = now;
			try {
				const next = await post<View | null>("/sensitive", {
					action: "read",
					id,
					version: now.view.version,
				});
				if (next && !stopped) dispatch({ type: "read", seq, view: next });
				wait = 800;
			} catch (e) {
				const ended =
					e instanceof ApiError && [401, 403, 404].includes(e.status);
				if (ended && !stopped && dispatch({ type: "ended", seq })) {
					setText("");
					setError(apiErrorText(e, "keep the session open"));
					return;
				}
				// A lost connection does not end the session: read again, later.
				wait = Math.min(wait * 2, 10_000);
			}
			if (!stopped) timer = setTimeout(read, wait);
		}
		timer = setTimeout(read, 800);
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [id]);
	const agent = harnessName(current?.harness ?? harness);
	const kiro = harness === "kiro";
	return (
		<section className="ld-sens" data-testid="launch-sensitive">
			<ModeSwitch
				value="sensitive"
				onChange={(mode) => mode === "standard" && back(text)}
			/>
			{notice && (
				<p className="ld-sens-ok" role="status">
					{notice}
				</p>
			)}
			{error && (
				<p className="ds-alert" role="alert">
					{error}
				</p>
			)}
			{!current ? (
				<>
					{listed === "loading" && live.length === 0 ? (
						<LoadingRows rows={2} label="Loading open sessions" />
					) : listed === "failed" ? (
						<ErrorState
							inline
							what="load open sessions"
							onRetry={() => run("list")}
						/>
					) : live.length > 0 ? (
						<div className="ld-sens-card">
							<SectionHeader title="Open sessions" count={live.length} />
							<ul className="ld-sens-list">
								{live.map((s, i) => (
									<li key={s.id}>
										<span className="ds-ellipsis">
											{harnessName(s.harness)} session {i + 1}
										</span>
										<button
											className="ds-btn"
											disabled={busy}
											type="button"
											aria-label={`Reopen ${harnessName(s.harness)} session ${i + 1}`}
											onClick={() => run("read", { id: s.id })}
										>
											Reopen
										</button>
									</li>
								))}
							</ul>
						</div>
					) : null}
					<div className="ld-sens-card">
						<SectionHeader title={`New ${harnessName(harness)} session`} />
						<label className="ds-field">
							Local workspace
							<input
								className="ds-input font-mono"
								value={dir}
								autoCapitalize="none"
								autoComplete="off"
								spellCheck={false}
								placeholder="/path/to/folder"
								onChange={(e) => {
									setDir(e.target.value);
									setSaved(null);
									setResume("");
								}}
							/>
						</label>
						{kiro && (
							<>
								<div className="ld-sens-actions">
									<button
										type="button"
										className="ds-btn"
										disabled={busy || !dir}
										onClick={() => run("discover", { cwd: dir })}
									>
										Find saved sessions
									</button>
								</div>
								{saved?.length === 0 && (
									<p className="ld-sens-hint" role="status">
										No saved sessions in this folder.
									</p>
								)}
								{saved && saved.length > 0 && (
									<div
										className="ld-sens-actions"
										role="group"
										aria-label="Saved sessions"
									>
										{saved.map((s, i) => (
											<button
												key={s}
												type="button"
												className="ds-btn"
												aria-pressed={resume === s}
												onClick={() => setResume(resume === s ? "" : s)}
											>
												Saved session {i + 1}
											</button>
										))}
									</div>
								)}
							</>
						)}
						<label className="ds-field">
							Session to resume (optional)
							<input
								className="ds-input font-mono"
								value={resume}
								autoCapitalize="none"
								autoComplete="off"
								spellCheck={false}
								placeholder="Paste the session ID from the CLI"
								onChange={(e) => setResume(e.target.value)}
							/>
						</label>
						{kiro && (
							<label className="ld-toggle">
								<span>
									Require sensitive sessions for this folder and its subfolders
								</span>
								<Switch checked={lock} onChange={setLock} />
							</label>
						)}
						<div className="ld-sens-actions is-end">
							{kiro && (
								<button
									type="button"
									className="ds-btn is-danger"
									disabled={busy || !dir}
									onClick={async () => {
										if (
											await confirmAction({
												title: `Remove the folder restriction for “${folderName(dir)}”?`,
												body: "Standard sessions can start in this folder again. Existing sensitive sessions stay protected.",
												confirmLabel: "Remove restriction",
												destructive: true,
											})
										)
											void run("unlock", { cwd: dir });
									}}
								>
									Remove folder restriction
								</button>
							)}
							<DisabledReason
								reason={!dir && "Enter a local workspace folder."}
							>
								{(describedBy) => (
									<button
										disabled={!dir || busy}
										className="ds-btn is-primary"
										type="button"
										aria-describedby={describedBy}
										onClick={() =>
											run("open", {
												harness,
												cwd: dir,
												resume: resume || undefined,
												lock,
											})
										}
									>
										Open sensitive session
									</button>
								)}
							</DisabledReason>
						</div>
					</div>
				</>
			) : (
				<>
					<SectionHeader
						title={`${agent} sensitive session`}
						actions={
							<button
								type="button"
								disabled={busy}
								className="ds-btn"
								onClick={() => run("close")}
							>
								Close session
							</button>
						}
					/>
					<div className="ld-sens-lines" role="log" aria-label="Conversation">
						{current.lines.length === 0 && (
							<p className="ld-sens-hint">No messages yet.</p>
						)}
						{current.lines.map((line, i) => (
							<div
								key={i}
								className={`ld-sens-line${line.role === "user" ? " is-you" : ""}`}
							>
								<span className="ld-sens-role">
									{roleName(line.role, agent)}
								</span>
								<p>{line.text}</p>
							</div>
						))}
					</div>
					{current.permissions.map((card) => {
						const parts = splitCard(card.title);
						return (
							<div
								key={card.id}
								className="ld-sens-ask"
								role="group"
								aria-label={`${agent} asks to run ${parts.tool}`}
							>
								<p className="ld-sens-ask-title">
									{agent} asks to run <strong>{parts.tool}</strong>
								</p>
								{parts.input && (
									<section
										className="ld-sens-ask-input"
										aria-label="Exactly what it runs"
									>
										<ToolInput tool={parts.tool} input={parts.input} />
									</section>
								)}
								{parts.raw && <pre className="ld-sens-raw">{parts.raw}</pre>}
								<div className="ld-sens-actions is-end">
									<button
										className="ds-btn"
										type="button"
										disabled={busy}
										onClick={() => run("answer", { key: card.id, choice: "" })}
									>
										Cancel
									</button>
									{card.options.map((o) => (
										<button
											className="ds-btn"
											key={o.id}
											type="button"
											disabled={busy}
											onClick={() =>
												run("answer", { key: card.id, choice: o.id })
											}
										>
											{o.label}
										</button>
									))}
								</div>
							</div>
						);
					})}
					<div className="ld-sens-compose">
						<textarea
							value={text}
							rows={3}
							autoComplete="off"
							spellCheck={false}
							className="ds-input"
							placeholder="Message this session"
							aria-label="Message this session"
							disabled={current.closed}
							onChange={(e) => setText(e.target.value)}
						/>
						<DisabledReason
							reason={
								current.closed
									? "This session is closed."
									: !current.active &&
										!text.trim() &&
										"Write a message to send."
							}
						>
							{(describedBy) => (
								<button
									className={`ds-btn${current.active ? "" : " is-primary"}`}
									type="button"
									aria-describedby={describedBy}
									disabled={
										busy || current.closed || (!current.active && !text.trim())
									}
									onClick={() =>
										run(current.active ? "stop" : "send", { text })
									}
								>
									{current.active ? "Stop" : "Send"}
								</button>
							)}
						</DisabledReason>
					</div>
				</>
			)}
		</section>
	);
}
