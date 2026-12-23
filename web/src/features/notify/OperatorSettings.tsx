import { useEffect, useId, useState } from "react";
import {
	PUSH_DAYS,
	PUSH_INTERVALS,
	type PushCategory,
} from "../../../../src/push/policy.ts";
import { api } from "../../api/client.ts";
import type { PushSettingsRequest } from "../../api/types.ts";
import { live, queryClient } from "../../data/runtime.ts";
import { apiErrorText, ErrorState, Select } from "../../ds/index.ts";
import { SetSubhead } from "../../settings/kit.tsx";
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
	const zoneId = useId();
	const minutesId = useId();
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
		} catch (e) {
			// Only a rejected schedule is the user's to fix.
			const status = (e as { status?: unknown } | null)?.status;
			setError(
				status === 400 || status === 422
					? "Choose different start and end times and select at least one day."
					: apiErrorText(e, "save the notification settings"),
			);
		} finally {
			setBusy(false);
		}
	}
	const p = settings?.policy;
	const due = p && nextDelivery(settings, device.dataUpdatedAt);
	const row =
		"flex min-h-[var(--ds-hit)] min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2";
	const name = "min-w-0 flex-1 basis-32 [overflow-wrap:anywhere]";
	const note =
		"m-0 py-1 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)] [overflow-wrap:anywhere]";
	const toggle = (label: string, on: boolean, set: (on: boolean) => void) => (
		<label className={row}>
			<span className={name}>{label}</span>
			<input
				type="checkbox"
				role="switch"
				className="d-switch"
				aria-checked={on}
				checked={on}
				onChange={(e) => set(e.target.checked)}
			/>
		</label>
	);
	return (
		<li className="list-none min-w-0 px-4 py-2">
			{device.isError && !error && (
				<ErrorState
					inline
					what="load the notification settings"
					error={device.error}
					onRetry={() => device.refetch()}
				/>
			)}
			{error && (
				<p className="ds-alert" role="alert">
					{error}
				</p>
			)}
			<fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">
				{settings && !p?.days && (
					<p className={note}>
						Update Pulsar on this computer to change these notifications.
					</p>
				)}
				{settings && p?.days && (
					<>
						{toggle(
							"Limit delivery to a schedule",
							p.quiet,
							(quiet) => void save({ policy: { quiet } }),
						)}
						{!p.quiet && (
							<p className={note}>
								Notifications can arrive on any day, at any time.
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
												className={`h-11 min-w-0 cursor-pointer overflow-hidden rounded-lg px-0 text-xs font-medium ${selected ? "border border-transparent bg-[var(--ds-primary)] text-[var(--ds-on-primary)]" : "border border-[var(--ds-border)] bg-[var(--ds-surface-2)] text-[var(--ds-text)]"}`}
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
										<span className={name}>
											{k === "end" ? "Send from" : "Send until"}
										</span>
										<input
											type="time"
											className="ds-input !w-auto flex-none"
											value={p[k]}
											onChange={(e) => {
												if (e.target.value)
													void save({ policy: { [k]: e.target.value } });
											}}
										/>
									</label>
								))}
								{p.end > p.start && (
									<p className={note}>Delivery ends the next day.</p>
								)}
								<label className={row} htmlFor={zoneId}>
									<span className="flex-none">Time zone</span>
									<Select
										id={zoneId}
										wrapClassName="min-w-0 flex-1 basis-40 max-w-[20rem]"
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
										<option value="device">This device ({zone})</option>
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
									</Select>
								</label>
							</>
						)}
						<p className={note} aria-live="polite">
							{due
								? "The next notification can arrive on " +
									new Intl.DateTimeFormat(undefined, {
										timeZone: p.timeZone,
										timeStyle: "short",
										dateStyle: "short",
									}).format(due)
								: "Pulsar groups new alerts for delivery."}
						</p>
						{sections.map(([heading, keys]) => (
							<section key={heading} className="min-w-0">
								<SetSubhead>{heading}</SetSubhead>
								{keys.map((k) => (
									<div key={k}>
										{toggle(
											labels[k],
											p.categories[k],
											(on) =>
												void save({ policy: { categories: { [k]: on } } }),
										)}
									</div>
								))}
							</section>
						))}
						<SetSubhead>Grouping and privacy</SetSubhead>
						<label className={row} htmlFor={minutesId}>
							<span className={name}>Combine notifications every</span>
							<Select
								id={minutesId}
								wrapClassName="flex-none"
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
							</Select>
						</label>
						{toggle(
							"Show lock-screen previews",
							settings.previews,
							(previews) => void save({ previews }),
						)}
					</>
				)}
			</fieldset>
		</li>
	);
}
