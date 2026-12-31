import { useState } from "react";
import type {
	HostedProvider,
	HostedWriteReceipt,
} from "../../../../src/hosted/wire.ts";
import { api, ProveCancelled } from "../../api/client.ts";
import { observer, signal } from "../../base/signals.ts";
import { readJsonStorage, writeJsonStorage } from "../../base/storage.ts";
import { apiErrorText } from "../../ds/index.ts";
import { hello } from "../../lib/store.ts";
import { providers, taskUrl } from "./providers.ts";

interface Source {
	machine: string;
	name: string;
	provider: HostedProvider;
	nonce: string;
	taskId?: string;
}

interface Entry extends Source {
	at: number;
	receipt: HostedWriteReceipt;
}

const KEY = "pulsar:hosted-requests";
const KEEP = 7 * 24 * 60 * 60_000;

function recent(): Entry[] {
	return readJsonStorage<Entry[]>(KEY, []).filter(
		(entry) => entry?.provider in providers && Date.now() - entry.at < KEEP,
	);
}

const entries = signal(recent());

const final = ({ receipt }: Entry) =>
	receipt.state === "accepted" || receipt.state === "rejected";

/** The requests of this tab and of the other tabs, newest first. */
function merged(): Entry[] {
	const all = new Map<string, Entry>();
	for (const entry of [...entries.peek(), ...recent()]) {
		const known = all.get(entry.nonce);
		if (!known || !final(known)) all.set(entry.nonce, entry);
	}
	return [...all.values()].sort((a, b) => b.at - a.at);
}

if (typeof addEventListener === "function")
	addEventListener("storage", (e) => {
		if ((e as StorageEvent).key === KEY) entries.value = merged();
	});

export function rememberHostedRequest(
	source: Source,
	receipt: HostedWriteReceipt,
) {
	const previous = merged();
	const original = previous.find((entry) => entry.nonce === source.nonce);
	if (original && final(original)) {
		entries.value = previous;
		return;
	}
	const next = [
		{ ...(original ?? source), receipt, at: original?.at ?? Date.now() },
		...previous.filter(
			(entry) => entry.nonce !== source.nonce && Date.now() - entry.at < KEEP,
		),
	].slice(0, 30);
	entries.value = next;
	writeJsonStorage(KEY, next);
}

function Receipt({ entry }: { entry: Entry }) {
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState("");
	const { receipt } = entry;
	const href =
		receipt.state === "accepted"
			? taskUrl(receipt.url, entry.provider)
			: undefined;
	const status = {
		"not-found": "The machine has no record of this request",
		unknown: "Status unknown",
		rejected: "Request rejected",
		accepted: "Task accepted",
	}[receipt.state];

	async function check() {
		setChecking(true);
		setError("");
		const params = { action: "receipt" as const, nonce: entry.nonce };
		const target =
			entry.machine === hello.peek()?.machineId
				? {}
				: { machine: entry.machine };
		try {
			const result = await api.actPost<HostedWriteReceipt>(
				"hosted.write",
				target,
				"/hosted",
				params,
				{ body: { ...target, params } },
			);
			rememberHostedRequest(entry, result);
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				setError(apiErrorText(e, "check the request"));
		} finally {
			setChecking(false);
		}
	}

	return (
		<li className="grid grid-cols-[minmax(0,1fr)] justify-items-start [overflow-wrap:anywhere] gap-(--ds-space-1) p-(--ds-space-2) rounded-[var(--ds-radius-md)] bg-(--ds-surface-2)">
			<p>
				<strong>
					{providers[entry.provider].name} ·{" "}
					{entry.taskId ? "Follow-up" : "New task"}
				</strong>{" "}
				<span className="text-(--ds-text-2)">on {entry.name}</span>
			</p>
			<p role="status">{status}</p>
			{href && (
				<a
					className="ds-btn"
					href={href}
					target="_blank"
					rel="noopener noreferrer"
				>
					Open in {providers[entry.provider].name}
				</a>
			)}
			{(receipt.state === "unknown" || receipt.state === "not-found") && (
				<button
					type="button"
					className="ds-btn"
					disabled={checking}
					onClick={() => void check()}
				>
					{checking ? "Checking…" : "Check request status"}
				</button>
			)}
			{error && <p role="alert">{error}</p>}
		</li>
	);
}

export const HostedReceipts = observer(function HostedReceipts() {
	const rows = entries.value;
	if (!rows.length) return null;
	return (
		<details className="mt-(--ds-space-2) border-t border-(--ds-border)">
			<summary className="flex items-center gap-(--ds-space-2) min-h-(--ds-hit) font-semibold">
				Recent requests
			</summary>
			<ul className="m-0 p-0 list-none grid gap-(--ds-space-2)">
				{rows.map((entry) => (
					<Receipt key={entry.nonce} entry={entry} />
				))}
			</ul>
		</details>
	);
});
