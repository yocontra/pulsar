import { useCallback, useEffect, useState } from "react";
import { authHeaders, ensureSession } from "../api/client.ts";
import { Btn } from "../ds/ui/kit.tsx";
import { Select } from "../ds/ui/select.tsx";
import { apiErrorText } from "../lib/api-error.ts";
import { toast } from "../lib/toast.ts";
import { SetCard, SetRow, SetSwitch } from "./kit.tsx";

export interface ManagedPluginInfo {
	id: string;
	name: string;
	version?: string;
	description?: string;
	source: "builtin" | "npm" | "local";
	enabled: boolean;
	status: { state: string; error?: string };
}

export interface BrowserPluginErrorInfo {
	id: number;
	pluginId: string;
	message: string;
	stack?: string;
	source?: string;
	at: number;
}

export async function webFetch<T>(
	path: string,
	init: { method?: string; body?: string } = {},
): Promise<T> {
	const headers = authHeaders(
		init.body !== undefined
			? { "Content-Type": "application/json" }
			: undefined,
	);
	const res = await fetch(`/api/plugins/web${path}`, { ...init, headers });
	const data = await res.json().catch(() => null);
	if (!res.ok) {
		throw new Error(
			(data as { error?: { message?: string } } | null)?.error?.message ??
				`HTTP ${res.status}`,
		);
	}
	return data as T;
}

const fmtTime = (ts: number) =>
	new Date(ts).toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});

export function PluginsSettings() {
	const [plugins, setPlugins] = useState<ManagedPluginInfo[] | null>(null);
	const [rootUi, setRootUi] = useState<string | null>(null);
	const [errorsByPlugin, setErrorsByPlugin] = useState<
		Record<string, BrowserPluginErrorInfo[]>
	>({});
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		setError(null);
		try {
			let errorsFetchFailed: string | null = null;
			const [listRes, errRes] = await Promise.all([
				webFetch<{
					plugins: ManagedPluginInfo[];
					summary?: { rootUi?: string | null };
				}>("/manage/list"),
				webFetch<{
					byPlugin: Record<string, BrowserPluginErrorInfo[]>;
				}>("/errors").catch((err) => {
					errorsFetchFailed = apiErrorText(err, "load plugin errors");
					return { byPlugin: {} };
				}),
			]);
			setPlugins(listRes.plugins ?? []);
			if (listRes.summary && "rootUi" in listRes.summary) {
				setRootUi(listRes.summary.rootUi ?? null);
			}
			setErrorsByPlugin(errRes.byPlugin ?? {});
			if (errorsFetchFailed) setError(errorsFetchFailed);
		} catch (err) {
			setError(apiErrorText(err, "load plugins"));
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const mutate = async (
		key: string,
		path: string,
		body: Record<string, unknown>,
		okMsg: string,
		what: string,
	) => {
		if (busyId) return;
		setBusyId(key);
		setError(null);
		try {
			await ensureSession("act");
			const res = await webFetch<{
				plugins?: ManagedPluginInfo[];
				rootUi?: string | null;
			}>(path, { method: "POST", body: JSON.stringify(body) });
			if (res.plugins) setPlugins(res.plugins);
			if ("rootUi" in res) setRootUi(res.rootUi ?? null);
			void toast(okMsg, { tone: "success" });
			void refresh();
		} catch (err) {
			if (!(err instanceof Error && err.name === "ProveCancelled")) {
				const msg = apiErrorText(err, what);
				setError(msg);
				void toast(msg, { tone: "error" });
			}
		} finally {
			setBusyId(null);
		}
	};

	const badgeClass = (state: string) =>
		state === "failed"
			? "text-destructive bg-muted"
			: state === "active"
				? "text-foreground bg-accent"
				: "text-muted-foreground bg-muted";

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="m-0 text-xs text-muted-foreground">
					Manage built-in, npm, and local plugins, root UI, and browser errors.
				</p>
				<div className="flex gap-2">
					<Btn
						cls="ds-btn is-sm"
						disabled={busyId !== null}
						onClick={() => void refresh()}
					>
						Refresh
					</Btn>
					<Btn
						cls="ds-btn is-sm"
						disabled={busyId !== null}
						onClick={() =>
							void mutate(
								"__all__",
								"/manage/reload",
								{},
								"Plugins reloaded",
								"reload the plugins",
							)
						}
					>
						Reload all
					</Btn>
				</div>
			</div>

			{error && (
				<div role="alert" className="ds-banner text-destructive">
					{error}
				</div>
			)}

			<SetCard>
				<SetRow
					label="Root web UI"
					help="Choose which enabled plugin serves the root Pulsar web app."
				>
					<Select
						aria-label="Root web UI"
						value={rootUi ?? "__default__"}
						disabled={busyId !== null || !plugins}
						onChange={(e) => {
							const next =
								e.target.value === "__default__" ? null : e.target.value;
							void mutate(
								"__root_ui__",
								"/manage/ui",
								{ root: next },
								next ? `Root UI set to ${next}` : "Root UI reset to default",
								"change the root UI",
							);
						}}
						options={[
							{ value: "__default__", label: "Default (web)" },
							...(plugins ?? [])
								.filter((p) => p.enabled)
								.map((p) => ({
									value: p.id,
									label: `${p.name} (${p.id})`,
								})),
						]}
					/>
				</SetRow>
			</SetCard>

			<SetCard>
				{!plugins ? (
					<div className="p-4 text-xs text-muted-foreground">Loading…</div>
				) : plugins.length === 0 ? (
					<div className="p-4 text-xs text-muted-foreground">
						No plugins registered.
					</div>
				) : (
					plugins.map((p) => {
						const pErrors = errorsByPlugin[p.id] ?? [];
						const state =
							p.status?.state ?? (p.enabled ? "active" : "disabled");
						const open = Boolean(expanded[p.id]);
						return (
							<div
								key={p.id}
								className="border-b border-border last:border-b-0"
							>
								<SetRow
									label={
										<span className="flex flex-wrap items-center gap-1.5">
											<span>{p.name}</span>
											<span className="rounded bg-muted px-1.5 py-0.5 text-[11px] uppercase text-muted-foreground">
												{p.source}
											</span>
											<span
												className={`rounded-full px-2 py-0.5 text-[11px] ${badgeClass(state)}`}
											>
												{state}
											</span>
										</span>
									}
									help={
										<>
											<span>{p.description ?? p.id}</span>
											{p.status?.error && (
												<span className="mt-1 block text-destructive">
													{p.status.error}
												</span>
											)}
										</>
									}
								>
									<div className="flex items-center gap-2">
										<Btn
											cls="ds-btn is-sm"
											disabled={busyId !== null}
											onClick={() =>
												void mutate(
													p.id,
													"/manage/reload",
													{ id: p.id },
													`Reloaded ${p.name}`,
													`reload ${p.name}`,
												)
											}
										>
											Reload
										</Btn>
										<SetSwitch
											label={`Enable ${p.name}`}
											checked={p.enabled}
											disabled={busyId !== null}
											onChange={(next) =>
												void mutate(
													p.id,
													next ? "/manage/enable" : "/manage/disable",
													{ id: p.id },
													next ? `Enabled ${p.name}` : `Disabled ${p.name}`,
													`${next ? "enable" : "disable"} ${p.name}`,
												)
											}
										/>
									</div>
								</SetRow>

								{pErrors.length > 0 && (
									<div className="px-4 pb-3">
										<button
											type="button"
											className="ds-btn is-sm is-ghost text-destructive"
											aria-expanded={open}
											onClick={() =>
												setExpanded((prev) => ({ ...prev, [p.id]: !open }))
											}
										>
											{pErrors.length} error{pErrors.length === 1 ? "" : "s"}
										</button>
										{open && (
											<ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0">
												{pErrors.map((ev) => (
													<li
														key={ev.id}
														className="rounded bg-muted p-2 text-xs"
													>
														<div className="flex justify-between text-[11px] text-muted-foreground">
															<span>{ev.source ?? "runtime"}</span>
															<span>{fmtTime(ev.at)}</span>
														</div>
														<div className="font-mono text-destructive break-words">
															{ev.message}
														</div>
													</li>
												))}
											</ul>
										)}
									</div>
								)}
							</div>
						);
					})
				)}
			</SetCard>
		</div>
	);
}

export default PluginsSettings;
