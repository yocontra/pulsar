import type { ComponentType, JSX } from "react";
import { useEffect, useState } from "react";
import { CloseX } from "../components/CloseX.tsx";
import { DESKTOP_LAYOUT } from "./layout.ts";
import { lastLoadReport, reportLoad } from "./load-report.ts";
import { offlineCopy, reachable, reloadApp } from "./reach.ts";

declare global {
	interface Window {
		__pulsarRecover?: (reason: unknown) => Promise<Recovery>;
	}
}

type Recovery = boolean | "offline";

export async function recoverChunk(err: unknown): Promise<Recovery> {
	try {
		return (await window.__pulsarRecover?.(err)) ?? false;
	} catch {
		return false;
	}
}

const OFFLINE = new Error();

export function PageWait({ chat }: { chat?: boolean } = {}) {
	return (
		<div
			className="ds-page-wait ds-sk-group"
			data-chat={chat || undefined}
			role="status"
			aria-label="Loading"
			aria-busy="true"
		>
			{[1, 2, 3, 4, 5, 6].map((i) => (
				<div key={i}>
					<span className="ds-sk" />
					<span className="ds-sk" />
				</div>
			))}
		</div>
	);
}

export function lazy<P extends object>(
	load: () => Promise<{ default: ComponentType<P> }>,
	fallback?: () => JSX.Element,
	opts?: { layer?: boolean },
): ComponentType<P> & { preload: () => Promise<unknown> } {
	let C: ComponentType<P> | null = null;
	let p: Promise<unknown> | null = null;
	const preload = () => {
		p ??= load().then(
			(m) => {
				C = m.default;
			},
			(err: unknown) => {
				p = null;
				throw err;
			},
		);
		return p;
	};
	function Lazy(props: P): JSX.Element {
		const [error, setError] = useState<unknown>(null);
		const [, set] = useState(0);
		const Loaded = C;
		useEffect(() => {
			if (Loaded) return;
			let live = true;
			preload().then(
				() => live && set((n) => n + 1),
				async (err: unknown) => {
					void reportLoad("chunk", err);
					const r = await recoverChunk(err);
					if (live && r !== true)
						setError(r === "offline" ? OFFLINE : (err ?? "failed"));
				},
			);
			return () => {
				live = false;
			};
		}, [Loaded]);
		if (Loaded) return <Loaded {...props} />;
		if (error)
			return (
				<LoadFailed
					error={error}
					layer={opts?.layer}
					onClose={(props as { onClose?: () => void }).onClose}
				/>
			);
		return fallback ? (
			fallback()
		) : (
			<div className="st-wait" role="status" aria-busy="true">
				<span className="st-spin" />
				<span className="st-sr">Loading</span>
			</div>
		);
	}
	Lazy.preload = preload;
	return Lazy;
}

function LoadFailed({
	error,
	layer,
	onClose,
}: {
	error: unknown;
	layer?: boolean;
	onClose?: () => void;
}) {
	const [closed, setClosed] = useState(false);
	const [report, setReport] = useState(lastLoadReport);
	const [copied, setCopied] = useState(false);
	const off = error === OFFLINE;
	useEffect(() => {
		if (off) return;
		let live = true;
		void reportLoad("chunk", error).then(
			() => live && setReport(lastLoadReport()),
		);
		return () => {
			live = false;
		};
	}, [error, off]);
	if (closed) return <span hidden />;
	const message = error instanceof Error ? error.message : String(error ?? "");
	const phone = !matchMedia(DESKTOP_LAYOUT).matches;
	const c = off
		? offlineCopy(phone)
		: {
				title: "This screen didn't load",
				body: "Check your connection, then retry.",
			};
	return (
		<div className={layer ? "st st-fail is-layer" : "st st-fail"} role="alert">
			<span className="st-mark is-error" aria-hidden="true">
				<img src="/icon.svg" alt="" width={44} height={44} />
			</span>
			<p className="st-title">{c.title}</p>
			<p className="st-text">{c.body}</p>
			<button
				type="button"
				className="st-btn"
				onClick={async () => {
					if (!off || (await reachable())) reloadApp();
				}}
			>
				{phone ? "Try again" : "Retry"}
			</button>
			{layer && (
				<CloseX
					className="st-close"
					onClick={() => (onClose ? onClose() : setClosed(true))}
				/>
			)}
			{report && !off && (
				<>
					<p className="st-note st-load-code">{report.code}</p>
					<button
						type="button"
						className="st-btn is-secondary"
						onClick={() =>
							navigator.clipboard?.writeText(report.details).then(
								() => setCopied(true),
								() => {},
							)
						}
					>
						{copied ? "Copied" : phone ? "Copy Details" : "Copy details"}
					</button>
				</>
			)}
			{message && (
				<details className="st-more">
					<summary>{phone ? "Error Details" : "Error details"}</summary>
					<p className="st-code">{message}</p>
				</details>
			)}
		</div>
	);
}
