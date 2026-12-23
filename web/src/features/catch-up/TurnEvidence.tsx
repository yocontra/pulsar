import { redactSecrets } from "../../../../src/search/redact.ts";
import {
	confirmedTouches,
	workFrom,
} from "../../../../src/service/ask-core.ts";
import {
	describeCall,
	shortPath,
} from "../../../../src/transcripts/describe.ts";
import type { TranscriptEvent } from "../../api/types.ts";
import { hrefFor } from "../../lib/router.ts";
import { buildItems } from "../../session/items.ts";
import { SubagentLink } from "../../session/SubagentLink.tsx";
import type { TurnFile } from "../../session/turn-changes.ts";

type Contribution = {
	event: string;
	callId?: string;
	childKey?: string;
	text: string;
};

function childContributions(events: TranscriptEvent[], cwd: string | null) {
	const contributions = new Map<string, Contribution>();
	for (const item of buildItems(events)) {
		if (item.t !== "task" && item.t !== "tool") continue;
		const call = item.call;
		const result = item.result;
		const key =
			result?.tool?.detail?.spawnedChildKey ??
			call?.tool?.detail?.spawnedChildKey;
		const invoke =
			(result?.tool?.name ?? call?.tool?.name) === "invoke_subagent";
		if ((item.t !== "task" && !key && !invoke) || result?.tool?.isError)
			continue;
		const event = call ?? result;
		if (!event) continue;
		const callId = call?.tool?.callId ?? result?.tool?.callId;
		if (!key && !callId) continue;
		const line =
			call?.tool &&
			describeCall(call.tool.name, call.tool.input, {
				cwd,
				done: !!result || call.tool.done,
				protocolKind: call.tool.protocolKind,
			});
		contributions.set(key ?? callId!, {
			event: event.id,
			callId,
			childKey: key,
			text: line?.target?.text ?? "Subagent task",
		});
	}
	for (const event of events) {
		if (event.sidechain || event.role === "user" || !event.relatedChildKey)
			continue;
		const childKey = event.relatedChildKey;
		if (contributions.has(childKey)) continue;
		contributions.set(childKey, {
			event: event.id,
			childKey,
			text: event.notice?.summary ?? (event.kind === "text" ? event.text : ""),
		});
	}
	return [...contributions.values()];
}

export function TurnEvidence({
	id,
	cwd,
	events,
	patches,
}: {
	id: string;
	cwd: string | null;
	events: TranscriptEvent[];
	patches: TurnFile[];
}) {
	const childAt = id.indexOf("/sub:");
	const root = childAt >= 0 ? id.slice(0, childAt) : id;
	const route = (event: string) =>
		hrefFor({ view: childAt >= 0 ? "subagent" : "agent", id, event });
	const path = (value: string) =>
		cwd?.startsWith("~/") && value.startsWith("/~/") ? value.slice(1) : value;
	const covered = new Set(patches.map((file) => file.key));
	const files = new Map(
		workFrom(events, cwd)
			.touches.filter((file) => !covered.has(path(file.path)))
			.map((file) => [file.path, file]),
	);
	for (const event of events) {
		if (event.kind !== "tool_result" || !event.tool?.detail?.edits) continue;
		for (const file of confirmedTouches(event, event, cwd)) {
			if (!covered.has(path(file.path)) && !files.has(file.path))
				files.set(file.path, { ...file, event: event.id, at: event.ts });
		}
	}
	const children = childContributions(events, cwd);
	return (
		<>
			{files.size > 0 && (
				<section className="mt-4">
					<h3 className="mt-0 mb-2 text-[length:var(--ds-text-secondary)] font-semibold text-[var(--ds-text-2)]">
						Confirmed edits without a diff
					</h3>
					<ul className="d-card">
						{[...files.values()].map((file) => (
							<li
								key={file.path}
								className="flex flex-wrap items-center justify-between gap-x-3.5 gap-y-2 px-4 py-2.5"
							>
								<span className="d-card-text">
									<span>
										{file.verb}{" "}
										<code>
											{redactSecrets(shortPath(path(file.path), cwd))}
										</code>
									</span>
								</span>
								{file.event && (
									<a className="d-link" href={route(file.event)}>
										Open edit source
									</a>
								)}
							</li>
						))}
					</ul>
				</section>
			)}
			{children.length > 0 && (
				<section className="mt-4">
					<h3 className="mt-0 mb-2 text-[length:var(--ds-text-secondary)] font-semibold text-[var(--ds-text-2)]">
						Subagent contributions
					</h3>
					<ul className="d-card">
						{children.map((child) => (
							<li
								key={child.event}
								className="flex flex-wrap items-center justify-between gap-x-3.5 gap-y-2 px-4 py-2.5"
							>
								<span className="d-card-text">
									{redactSecrets(child.text).trim().slice(0, 200) ||
										"Subagent activity"}
								</span>
								<div className="flex flex-wrap items-center gap-2.5">
									<a className="d-link" href={route(child.event)}>
										Open contribution source
									</a>
									<SubagentLink
										agentId={root}
										parentSubId={childAt >= 0 ? id : undefined}
										callId={child.callId}
										childKey={child.childKey}
									/>
								</div>
							</li>
						))}
					</ul>
				</section>
			)}
		</>
	);
}
