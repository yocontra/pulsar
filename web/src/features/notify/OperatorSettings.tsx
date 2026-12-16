import { useEffect, useState } from "react";
import {
	PUSH_DAYS,
	PUSH_INTERVALS,
	type PushCategory,
} from "../../../../src/push/policy.ts";
import { api } from "../../api/client.ts";
import type { PushSettingsRequest } from "../../api/types.ts";
import { live, queryClient } from "../../data/runtime.ts";
import {
	type DevicePush,
	nextDelivery,
	operatorPushKey,
	useDevicePush,
} from "../../settings/push.ts";

const sections = [
	["Needs your response", ["questions", "permissions", "commands"]],
	["Activity updates", ["failed", "limit", "security"]],
] as const;

const labels: Record<PushCategory, string> = {
	questions: "Questions from agents",
	permissions: "Other tool approvals",
	commands: "Shell command approvals",
	failed: "Agent turn failed",
	limit: "Usage limit reached",
	security: "Security alerts",
};

export function OperatorSettings() {
	const device = useDevicePush();
	const settings = device.data?.settings;
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = () => {
			if (timer || document.hidden) return;
			timer = setTimeout(() => {
				timer = undefined;
				void queryClient.invalidateQueries({ queryKey: operatorPushKey });
			}, 250);
		};
		const off = (
			["approval", "notify", "limit", "security", "machines"] as const
		).map((event) => live.on(event, refresh));
		off.push(
			queryClient.getQueryCache().subscribe((event) => {
				if (event.type === "updated" && event.query.queryKey[0] === "attention")
					refresh();
			}),
		);
		return () => {
			clearTimeout(timer);
			for (const stop of off) stop();
		};
	}, []);
	async function save(patch: Pick<PushSettingsRequest, "policy" | "previews">) {
		const ep = device.data?.endpoint;
		if (!ep) return;
		setBusy(true);
		setError("");
		try {
			const result = await api.pushSettings({
				endpoint: ep,
				deviceZone: zone,
				...patch,
			});
			await queryClient.cancelQueries({ queryKey: operatorPushKey });
			queryClient.setQueryData<DevicePush>(operatorPushKey, {
				endpoint: ep,
				settings: result,
				state: result.subscribed ? "on" : "off",
			});
		} catch {
			setError(
				"Choose different start and end times and select at least one day.",
			);
		} finally {
			setBusy(false);
		}
	}
	const p = settings?.policy;
	const due = p && nextDelivery(settings, device.dataUpdatedAt);
	const row = "flex items-center justify-between gap-3 py-2";
	return (
		<li className="list-none px-4 py-2">
			<fieldset disabled={busy} className="min-w-0">
				{(error || device.isError) && (
					<p role="alert">
						{error || "Could not refresh notification settings."}{" "}
						<button
							type="button"
							onClick={() => {
								setError("");
								void device.refetch();
							}}
						>
							Reload settings
						</button>
					</p>
				)}
				{settings && !p?.days && (
					<p>Update the Pulsar daemon to customize these notifications.</p>
				)}
				{settings && p?.days && (
					<>
						<label className={row}>
							Limit delivery to a schedule
							<input
								type="checkbox"
								role="switch"
								aria-checked={p.quiet}
								checked={p.quiet}
								onChange={(e) =>
									void save({ policy: { quiet: e.target.checked } })
								}
							/>
						</label>
						{!p.quiet && (
							<p className="text-sm text-muted-foreground">
								Pushes can arrive any day, at any time.
							</p>
						)}
						{p.quiet && (
							<>
								<div
									role="group"
									aria-label="Delivery days"
									className="grid grid-cols-7 gap-1 py-2"
								>
									{PUSH_DAYS.map((day, i) => {
										const selected = p.days.includes(i);
										return (
											<button
												type="button"
												key={day}
												aria-label={day}
												aria-pressed={selected}
												disabled={selected && p.days.length === 1}
												className={`h-11 rounded-lg text-xs font-medium cursor-pointer ${selected ? "bg-[var(--ds-accent)] text-[var(--ds-accent-ink)]" : "border border-border bg-muted"}`}
												onClick={() =>
													void save({
														policy: {
															days: selected
																? p.days.filter((d) => d !== i)
																: [...p.days, i].sort(),
														},
													})
												}
											>
												{day.slice(0, 3)}
											</button>
										);
									})}
								</div>
								{(["end", "start"] as const).map((k) => (
									<label className={row} key={k}>
										{k === "end" ? "Send from" : "Send until"}
										<input
											type="time"
											value={p[k]}
											onChange={(e) => {
												if (e.target.value)
													void save({ policy: { [k]: e.target.value } });
											}}
										/>
									</label>
								))}
								{p.end > p.start && (
									<p className="text-sm text-muted-foreground">
										Delivery ends the next day.
									</p>
								)}
								<label className={row}>
									Time zone
									<select
										className="max-w-[65%]"
										value={p.followDevice ? "device" : p.timeZone}
										onChange={(e) =>
											void save({
												policy: {
													followDevice: e.target.value === "device",
													timeZone:
														e.target.value === "device" ? zone : e.target.value,
												},
											})
										}
									>
										<option value="device">Device ({zone})</option>
										{Array.from(
											new Set([
												"UTC",
												p.timeZone,
												...Intl.supportedValuesOf("timeZone"),
											]),
										)
											.sort()
											.map((z) => (
												<option value={z} key={z}>
													{z}
												</option>
											))}
									</select>
								</label>
							</>
						)}
						<p className="text-sm text-muted-foreground" aria-live="polite">
							{due
								? "Next possible push on " +
									new Intl.DateTimeFormat(undefined, {
										timeZone: p.timeZone,
										timeStyle: "short",
										dateStyle: "short",
									}).format(due)
								: "Pulsar groups new alerts for delivery."}
						</p>
						{sections.map(([heading, keys]) => (
							<section key={heading}>
								<h4 className="mt-4 mb-1 font-semibold">{heading}</h4>
								{keys.map((k) => (
									<label key={k} className={row}>
										{labels[k]}
										<input
											type="checkbox"
											role="switch"
											aria-checked={p.categories[k]}
											checked={p.categories[k]}
											onChange={(e) =>
												void save({
													policy: { categories: { [k]: e.target.checked } },
												})
											}
										/>
									</label>
								))}
							</section>
						))}
						<h4 className="mt-4 mb-1 font-semibold">Grouping and privacy</h4>
						<label className={row}>
							Combine notifications every
							<select
								value={p.minutes}
								onChange={(e) =>
									void save({
										policy: {
											minutes: Number(e.target.value) as typeof p.minutes,
										},
									})
								}
							>
								{PUSH_INTERVALS.map((n) => (
									<option key={n} value={n}>
										{n} {n === 1 ? "minute" : "minutes"}
									</option>
								))}
							</select>
						</label>
						<label className={row}>
							Show lock-screen previews
							<input
								type="checkbox"
								role="switch"
								aria-checked={settings.previews}
								checked={settings.previews}
								onChange={(e) => void save({ previews: e.target.checked })}
							/>
						</label>
					</>
				)}
			</fieldset>
		</li>
	);
}
