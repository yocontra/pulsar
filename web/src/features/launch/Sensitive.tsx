import { useEffect, useRef, useState } from "react";
import { ensureSession, post } from "../../api/client.ts";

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
export default function Sensitive({
	cwd,
	harness,
	back,
}: {
	cwd: string;
	harness: string;
	back: () => void;
}) {
	const [live, setLive] = useState<Summary[]>([]);
	const [current, setCurrent] = useState<View>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [text, setText] = useState("");
	const [dir, setDir] = useState(cwd);
	const [resume, setResume] = useState("");
	const [saved, setSaved] = useState<string[]>([]);
	const [lock, setLock] = useState(false);
	const sequence = useRef(0);
	async function run(action: string, data: Record<string, unknown> = {}) {
		const n = ++sequence.current;
		setBusy(true);
		setError("");
		try {
			await ensureSession("act");
			const body = { action, id: current?.id, ...data };
			if (action === "discover")
				setSaved(await post<string[]>("/sensitive", body));
			else if (action === "unlock") {
				await post("/sensitive", body);
				setLock(false);
				setError(
					"Folder restriction removed. Existing sessions remain protected.",
				);
			} else if (action === "list")
				setLive(await post<Summary[]>("/sensitive", body));
			else {
				const view = await post<View>("/sensitive", body);
				if (n === sequence.current) {
					setCurrent(action === "close" ? undefined : view);
					if (action === "send" || action === "close") setText("");
				}
			}
		} catch {
			setError(
				"Could not complete the request. Verify access, the local workspace and the CLI login.",
			);
		} finally {
			setBusy(false);
		}
	}
	const id = current?.id;
	useEffect(() => {
		if (!id) {
			void run("list");
			return;
		}
		let stopped = false;
		let version = current?.version;
		let timer: ReturnType<typeof setTimeout>;
		async function read() {
			const n = sequence.current;
			try {
				const next = await post<View | null>("/sensitive", {
					action: "read",
					id,
					version,
				});
				if (next && !stopped && n === sequence.current) {
					version = next.version;
					setCurrent(next);
				}
			} catch {
				if (!stopped && n === sequence.current) {
					setCurrent(undefined);
					setText("");
				}
				return;
			}
			if (!stopped) timer = setTimeout(read, 800);
		}
		timer = setTimeout(read, 800);
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [id]);
	return (
		<section className="flex flex-col gap-3 p-4 overflow-auto h-full max-w-[760px] mx-auto w-full">
			<header className="flex items-center justify-between">
				<h1>Sensitive · {current?.harness ?? harness}</h1>
				<button type="button" className="lp-chip" onClick={back}>
					Back
				</button>
			</header>
			<p>
				Only you can open these sessions on this machine through Pulsar. The
				provider can keep its own history. Use New agent → Sensitive to return.
			</p>
			{error && <p role="alert">{error}</p>}
			{!current ? (
				<>
					{live.map((s) => (
						<button
							key={s.id}
							className="lp-chip"
							disabled={busy}
							type="button"
							onClick={() => run("read", { id: s.id })}
						>
							Reopen {s.harness} · {s.id.slice(0, 8)}
						</button>
					))}
					<label>
						Local workspace
						<input
							className="block w-full border p-2"
							value={dir}
							onChange={(e) => {
								setDir(e.target.value);
								setSaved([]);
								setResume("");
							}}
						/>
					</label>
					<label>
						Resume session ID (optional)
						<input
							className="block w-full border p-2"
							value={resume}
							onChange={(e) => setResume(e.target.value)}
						/>
					</label>
					{harness === "kiro" && (
						<>
							<button
								type="button"
								className="lp-chip"
								disabled={busy || !dir}
								onClick={() => run("discover", { cwd: dir })}
							>
								Find sensitive Kiro sessions
							</button>
							{saved.map((s) => (
								<button
									key={s}
									type="button"
									className="lp-chip"
									onClick={() => setResume(s)}
								>
									{s}
								</button>
							))}
							<button
								type="button"
								className="lp-chip"
								disabled={busy || !dir}
								onClick={() => {
									if (
										window.confirm(
											"Allow ordinary sessions in this folder again?",
										)
									)
										void run("unlock", { cwd: dir });
								}}
							>
								Remove folder restriction
							</button>
						</>
					)}
					{harness === "kiro" && (
						<label>
							<input
								type="checkbox"
								checked={lock}
								onChange={(e) => setLock(e.target.checked)}
							/>{" "}
							Require sensitive Kiro launches for this folder and its subfolders
						</label>
					)}
					<button
						disabled={!dir || busy}
						className="lp-chip"
						type="button"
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
				</>
			) : (
				<>
					<code className="break-all">{current.sessionId}</code>
					<div className="flex-1 overflow-auto min-h-32">
						{current.lines.map((line, i) => (
							<p key={i} className="break-words whitespace-pre-wrap mb-2">
								<strong>{line.role} </strong>
								{line.text}
							</p>
						))}
					</div>
					{current.permissions.map((card) => (
						<div key={card.id}>
							{card.title}
							{[...card.options, { label: "Cancel", id: "" }].map((o) => (
								<button
									className="lp-chip"
									key={o.id}
									type="button"
									disabled={busy}
									onClick={() => run("answer", { key: card.id, choice: o.id })}
								>
									{o.label}
								</button>
							))}
						</div>
					))}
					<textarea
						value={text}
						autoComplete="off"
						spellCheck={false}
						className="border p-2"
						placeholder="Message this session"
						onChange={(e) => setText(e.target.value)}
					/>
					<div className="flex gap-3">
						<button
							className="lp-chip"
							type="button"
							disabled={
								busy || current.closed || (!current.active && !text.trim())
							}
							onClick={() => run(current.active ? "stop" : "send", { text })}
						>
							{current.active ? "Stop" : "Send"}
						</button>
						<button
							type="button"
							disabled={busy}
							className="lp-chip"
							onClick={() => run("close")}
						>
							Close session
						</button>
					</div>
				</>
			)}
		</section>
	);
}
