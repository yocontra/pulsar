import { startAuthentication } from "@simplewebauthn/browser";
import { ExternalLinkIcon, MonitorIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { DesktopState as State } from "../../../src/desktop/desktop.ts";
import { ApiError, request } from "../api/client.ts";
import { observer } from "../base/signals.ts";
import { apiErrorText, confirmAction, StatusDot } from "../ds/index.ts";
import { hello } from "../lib/store.ts";
import { GroupedList } from "../mobile-ui/GroupedList.tsx";
import { LinkRow, NoteRow, RowIcon, ValueRow } from "../mobile-ui/rows.tsx";

// Resume checks after switching back from the viewer or reconnecting Tailscale.
// Never repeat a launch, verification or stop request in the background.
function useRefresh() {
	const [tick, update] = useState(0);
	useEffect(() => {
		const refresh = () => {
			if (!document.hidden) update((n) => n + 1);
		};
		document.addEventListener("visibilitychange", refresh);
		window.addEventListener("online", refresh);
		window.addEventListener("pageshow", refresh);
		return () => {
			document.removeEventListener("visibilitychange", refresh);
			window.removeEventListener("online", refresh);
			window.removeEventListener("pageshow", refresh);
		};
	}, []);
	return [tick, () => update((n) => n + 1)] as const;
}
function Remaining({ until, now }: { until: number; now: number }) {
	const seconds = Math.ceil((until - now) / 1000);
	return (
		<span className="tabular-nums">
			{seconds > 0
				? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} left`
				: "Ending…"}
		</span>
	);
}
export default function RemoteDesktop({ target }: { target: string }) {
	const [tick, refresh] = useRefresh();
	const [machines, setMachines] =
		useState<{ name: string; url: string; id: string }[]>();
	useEffect(() => {
		const ctrl = new AbortController();
		void request<NonNullable<typeof machines>>("/desktop/machines", {
			signal: ctrl.signal,
		}).then(setMachines, () => {
			if (!ctrl.signal.aborted) setMachines([]);
		});
		return () => ctrl.abort();
	}, [tick]);
	const peers = machines?.filter((m) => !target || m.id === target);
	return (
		<>
			{!target && <LocalDesktop />}
			{(target || !!peers?.length) && (
				<GroupedList title="Other Macs">
					{peers?.length ? (
						peers.map((m) => (
							<LinkRow
								key={m.id}
								icon={
									<RowIcon tone="blue">
										<MonitorIcon />
									</RowIcon>
								}
								title={m.name}
								label={`Open the desktop of ${m.name} in a new tab`}
								after={
									<span className="p-set-status">
										Open
										<ExternalLinkIcon size={16} aria-hidden="true" />
									</span>
								}
								chevron={false}
								onClick={() =>
									window.open(m.url, "_blank", "noopener,noreferrer")
								}
							/>
						))
					) : (
						<NoteRow>
							{machines
								? "Machine offline or unavailable for personal access."
								: "Checking machine…"}
						</NoteRow>
					)}
					{machines && !peers?.length && (
						<LinkRow
							title={<span className="p-li-action">Check again</span>}
							chevron={false}
							onClick={refresh}
						/>
					)}
				</GroupedList>
			)}
		</>
	);
}
const warning =
	"Anyone on your Tailscale network could see your screen and control this Mac without a Pulsar passkey.";
function post<T>(path: string, body?: unknown) {
	return request<T>(path, {
		method: "POST",
		body,
		signal: AbortSignal.timeout(45000),
	});
}
function statusLabel(state?: State) {
	if (!state) return "Checking this Mac…";
	if (!state.canOpen) return state.setup ? "Setup required" : "Not available";
	if (!state.managed) return "Ready to connect";
	return state.connections
		? `${state.connections} connected`
		: "Waiting for a connection";
}
const LocalDesktop = observer(function LocalDesktop() {
	const [state, setState] = useState<State>();
	const [busy, setBusy] = useState("");
	const [url, setUrl] = useState("");
	const [error, setError] = useState("");
	const [tick, refresh] = useRefresh();
	const [checking, setChecking] = useState(true);
	// The machine's own name. An address ("100.64.0.7") is not a name.
	const name = hello.value?.machine ?? "This Mac";
	useEffect(() => {
		if (busy) return;
		const ctrl = new AbortController();
		let timer: number | undefined;
		async function check(manual = false) {
			if (document.hidden) return;
			if (manual) setChecking(true);
			let retry = true;
			try {
				const next = await request<State>("/desktop/status", {
					signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]),
				});
				if (ctrl.signal.aborted) return;
				setState(next);
				if (!next.managed || !next.canOpen) setUrl("");
				retry = !!(next.managed || next.retry);
			} catch (e) {
				if (ctrl.signal.aborted) return;
				setUrl("");
				const denied = e instanceof ApiError && e.status === 403;
				retry = !denied;
				setState((old) => ({
					message: denied
						? "Use your personal Pulsar session on this Mac."
						: "Mac unreachable. Check Tailscale and wake the Mac.",
					managed: old?.managed,
					tailnet: old?.tailnet,
				}));
			} finally {
				if (!ctrl.signal.aborted) {
					setChecking(false);
					if (retry) timer = window.setTimeout(() => void check(), 5000);
				}
			}
		}
		void check(true);
		return () => {
			ctrl.abort();
			clearTimeout(timer);
		};
	}, [tick, busy]);
	async function launch() {
		if (
			state?.tailnet &&
			!(await confirmAction({
				title: "Allow tailnet access?",
				body: warning,
				confirmLabel: "Allow for up to 15 minutes",
				destructive: true,
			}))
		)
			return;
		void act(false);
	}
	async function stop() {
		if (
			await confirmAction({
				title: `Stop the desktop of ${name}?`,
				body: "This disconnects everyone who is connected.",
				confirmLabel: "Stop desktop",
				destructive: true,
			})
		)
			void act(true);
	}
	async function act(stop: boolean) {
		const wide = state?.tailnet === true;
		setError("");
		setUrl("");
		setBusy(stop ? "Stopping…" : "Opening…");
		try {
			if (stop) {
				await post("/desktop/stop");
				setState({ message: "Desktop stopped" });
				return;
			}
			const challenge = await post<{
				requestId: string;
				options: Parameters<typeof startAuthentication>[0]["optionsJSON"];
			}>(wide ? "/desktop/options?audience=tailnet" : "/desktop/options");
			setBusy("Confirm with your passkey…");
			const assertion = await startAuthentication({
				optionsJSON: challenge.options,
			});
			setBusy("Starting TailRemote…");
			// A lost reply can still mean the host started. Keep Stop available until verified.
			setState((old) => ({
				...old,
				message: "Checking access…",
				managed: true,
				canOpen: false,
			}));
			const result = await post<{ url: string }>("/desktop/open", {
				requestId: challenge.requestId,
				assertion,
			});
			if (result.url !== `https://${location.hostname}:7443`) throw Error();
			setState((old) => ({
				...old,
				managed: true,
				canOpen: true,
				message: "Waiting for a connection",
			}));
			setUrl(result.url);
		} catch (e) {
			setError(
				stop
					? "Could not confirm stop. Quit TailRemote on the Mac."
					: e instanceof Error && e.name === "NotAllowedError"
						? "Verification cancelled."
						: e instanceof ApiError
							? apiErrorText(e, "open the desktop")
							: "Could not verify the connection. Check the desktop status.",
			);
		} finally {
			setBusy("");
		}
	}
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!state?.until) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [state?.until]);
	const expired = !!state?.until && state.until <= now;
	const problem = !!state && !state.canOpen && !busy && !checking;
	return (
		<GroupedList
			title="Remote desktop"
			footer={
				state?.managed
					? "Closing the viewer keeps access open. Stop desktop disconnects everyone."
					: undefined
			}
		>
			<ValueRow
				icon={
					<RowIcon tone={state?.canOpen ? "green" : "gray"}>
						<MonitorIcon />
					</RowIcon>
				}
				title={name}
				sub={
					<span role="status" className="p-set-status">
						{problem && <StatusDot state="offline" />}
						{busy || (expired ? "Checking shutdown…" : statusLabel(state))}
					</span>
				}
				after={
					state?.until ? <Remaining until={state.until} now={now} /> : null
				}
			/>
			{state && !busy && (!state.canOpen || !state.managed) && (
				<NoteRow>{state.message}</NoteRow>
			)}
			{state?.setup && (
				<NoteRow>
					<code className="select-all">pulsar setup --desktop</code>
				</NoteRow>
			)}
			{state?.tailnet && <NoteRow alert>{warning}</NoteRow>}
			{error && <NoteRow alert>{error}</NoteRow>}
			{url && !expired ? (
				<NoteRow>
					<a
						className="m-btn w-full"
						target="_blank"
						rel="noopener noreferrer"
						href={url}
					>
						Open TailRemote ↗
					</a>
				</NoteRow>
			) : (
				state?.canOpen &&
				!expired && (
					<LinkRow
						title={
							state?.tailnet && !state.managed
								? "Start tailnet session"
								: "Open desktop"
						}
						disabled={!!busy || checking}
						onClick={() => void launch()}
					/>
				)
			)}
			{state?.managed && (
				<LinkRow
					title={<span className="p-li-action is-danger">Stop desktop</span>}
					disabled={!!busy}
					chevron={false}
					onClick={() => void stop()}
				/>
			)}
			<LinkRow
				title={
					<span className="p-li-action">
						{checking ? "Checking…" : "Check again"}
					</span>
				}
				disabled={!!busy || checking}
				chevron={false}
				onClick={() => {
					setError("");
					refresh();
				}}
			/>
		</GroupedList>
	);
});
