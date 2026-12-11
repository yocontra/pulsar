import { useEffect, useState } from "react";
import {
	PUSH_CATEGORIES,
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

const labels: Record<PushCategory, string> = {
	questions: "Questions and decisions",
	permissions: "Permission requests",
	commands: "Command approvals",
	terminal: "Terminal input",
	failed: "Failed turns",
	finished: "Finished turns",
	limit: "Usage limits",
	security: "Security events",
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
				"Could not save notification settings. Check the times and try again.",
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
				{settings && !p && (
					<p>Update the Pulsar daemon to customize these notifications.</p>
				)}
				{p && (
					<>
						{PUSH_CATEGORIES.map((k) => (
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
							Quiet hours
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
						{p.quiet && (
							<>
								{(["start", "end"] as const).map((k) => (
									<label className={row} key={k}>
										{k === "start" ? "Quiet hours start" : "Quiet hours end"}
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
						<p>
							{due
								? "Next eligible send: " +
									new Intl.DateTimeFormat(undefined, {
										timeZone: p.timeZone,
										timeStyle: "short",
										dateStyle: "short",
									}).format(due)
								: "The next batch starts when an eligible event occurs."}
						</p>
					</>
				)}
			</fieldset>
		</li>
	);
}
