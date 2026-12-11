import { access } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DaemonClient } from "../client.ts";
import { exec } from "../exec.ts";
import { pidAlive, processStart } from "../processes.ts";
import { PROTOCOL_VERSION, type Registration } from "../types.ts";
import { antigravityChildOf } from "./antigravity-children.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	antigravityPresenceOwners,
	antigravityProcess,
	nativeAntigravityPid,
	nativeAntigravityProcess,
} from "./antigravity-ident.ts";
import { identForProcess } from "./ident.ts";

export type NativeBinding = {
	pid: number;
	birth: string;
	sessionId: string;
	rootSessionId?: string;
	cwd: string;
};

/** Native hooks descend from their host, sometimes through a shell wrapper. */
export async function antigravityParent(): Promise<number | null> {
	let pid = process.ppid;
	const deadline = Date.now() + 3_000;
	for (let depth = 0; pid > 1 && depth < 16; depth++) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		const result = await exec(
			process.platform === "darwin" ? "/bin/ps" : "ps",
			["-p", String(pid), "-o", "ppid=,args="],
			{ timeoutMs: remaining, maxBuffer: 128 * 1024, lane: "user" },
		);
		const row = result.ok && /^\s*(\d+)\s+(.+)$/.exec(result.stdout.trim());
		if (!row) break;
		if (nativeAntigravityProcess(row[2]!)) return pid;
		if (identForProcess(row[2]!)) break;
		pid = Number(row[1]);
	}
	return null;
}

export function antigravityCliRegistration(
	b: NativeBinding,
	role: "cli" | "wake" = "cli",
	capabilities?: string[],
): Registration {
	return {
		harness: "antigravity",
		role,
		...(capabilities ? { capabilities } : {}),
		...(b.rootSessionId && {
			meta: {
				nativeRootSessionId: b.rootSessionId,
				...(role === "wake" ? { nativeWakeBirth: b.birth } : {}),
			},
		}),
		pid: b.pid,
		sessionId: b.sessionId,
		cwd: b.cwd,
		project: null,
		branch: null,
		tags: [],
	};
}

export function antigravityRootMismatch(
	rootConversationId: unknown,
	conversationId: string,
	binding: NativeBinding | null,
): boolean {
	return Boolean(
		typeof rootConversationId === "string" &&
			rootConversationId &&
			rootConversationId !== conversationId &&
			binding?.rootSessionId &&
			binding.rootSessionId !== rootConversationId,
	);
}

export function validHookSession(sessionId: string) {
	return (
		ANTIGRAVITY_SESSION_ID.test(sessionId) &&
		(!process.env.ANTIGRAVITY_CONVERSATION_ID ||
			process.env.ANTIGRAVITY_CONVERSATION_ID === sessionId)
	);
}

export async function antigravityBinding(
	sessionId: string,
	parent?: number | null,
): Promise<NativeBinding | null> {
	if (!validHookSession(sessionId)) return null;
	let pid = parent === undefined ? await antigravityParent() : parent;
	const owns = (root: string) =>
		root === sessionId ||
		antigravityChildOf(antigravityConversations(), root, sessionId);
	if (!pid) {
		// Detached command tools carry their native conversation ID. Require one
		// lock owner; multiple eligible hosts cannot identify the caller.
		if (process.env.ANTIGRAVITY_CONVERSATION_ID !== sessionId) return null;
		const owners = await antigravityPresenceOwners(exec, [], "user");
		const matches = [...owners].filter(([, owner]) => owns(owner.sessionId));
		if (matches.length !== 1 || !(await nativeAntigravityPid(matches[0]![0])))
			return null;
		pid = matches[0]![0];
	}
	const [presence, birth] = await Promise.all([
		antigravityProcess(pid, true, "user"),
		processStart(pid),
	]);
	const actual = presence.sessionId
		? presence
		: await antigravityProcess(pid, false, "user");
	if (!actual.sessionId || !actual.cwd || !birth) return null;
	if (owns(actual.sessionId)) {
		return {
			pid,
			birth,
			sessionId,
			cwd: actual.cwd,
			...(actual.sessionId !== sessionId
				? { rootSessionId: actual.sessionId }
				: {}),
		};
	}
	if (
		antigravityChildOf(antigravityConversations(), sessionId, actual.sessionId)
	) {
		return {
			pid,
			birth,
			sessionId,
			cwd: actual.cwd,
		};
	}
	return null;
}

/** The host supplies agentapi and its credentials. They stay in this process tree. */
async function antigravityAgentApi(args: string[], expectedRoot?: string) {
	const binary = process.env.ANTIGRAVITY_AGENTAPI_EXE;
	const native = binary && isAbsolute(binary);
	const installed = join(
		dirname(antigravityConversations()),
		"bin",
		"agentapi",
	);
	const command = native
		? binary
		: await access(installed).then(
				() => installed,
				() => "agentapi",
			);
	const result = await exec(command, native ? ["agentapi", ...args] : args, {
		timeoutMs: 8000,
		maxBuffer: 512 * 1024,
		lane: "user",
	});
	// A command may finish the send before losing its reply. Only a
	// structured refusal confirms that the provider rejected the message.
	const unknown = args[0] === "send-message" ? null : false;
	if (!result.stdout.trim()) return unknown;
	try {
		const reply = JSON.parse(result.stdout);
		if (reply?.error) {
			// A lost gRPC reply can follow a successful send. Retrying such a
			// message through the inbox can deliver it twice.
			const refused =
				typeof reply.error === "string" &&
				/^rpc error: code = (?:InvalidArgument|NotFound|PermissionDenied|Unauthenticated|Unimplemented|FailedPrecondition) desc = /.test(
					reply.error,
				);
			return refused ? false : unknown;
		}
		if (!result.ok) return unknown;
		if (args[0] === "send-message") {
			const sent = reply?.response?.sendMessage;
			return sent?.recipientId === args[1] &&
				(sent.content === undefined || sent.content === args[2])
				? true
				: null;
		}
		const metadata = reply?.response?.conversationMetadata?.metadata;
		return (
			!!metadata &&
			typeof metadata === "object" &&
			!Array.isArray(metadata) &&
			Object.keys(metadata).length > 0 &&
			(metadata.conversationId === undefined ||
				metadata.conversationId === args[1]) &&
			(expectedRoot === undefined ||
				metadata.rootConversationId === expectedRoot)
		);
	} catch {
		return unknown;
	}
}

/** Register only after the vendor client can read this exact conversation. */
async function connectAntigravityRelay(
	client: DaemonClient,
	b: NativeBinding,
	current: () => Promise<boolean>,
) {
	if (
		!(await current()) ||
		!(await antigravityAgentApi(
			["get-conversation-metadata", b.sessionId],
			b.rootSessionId,
		))
	)
		throw new Error("Antigravity could not verify this native conversation.");
	await client.connect(true);
	try {
		const reg = antigravityCliRegistration(
			b,
			"wake",
			b.rootSessionId ? [] : ["wake-children"],
		);
		const reply = await client.call<{
			nativeWake?: boolean;
			agent?: { id: string };
		}>("hello", {
			protocol: PROTOCOL_VERSION,
			registration: reg,
		});
		const childId =
			b.rootSessionId && `antigravity:${b.rootSessionId}/sub:${b.sessionId}`;
		if (!reply.nativeWake || (childId && reply.agent?.id !== childId))
			throw new Error(
				"The daemon did not bind this Antigravity wake conversation.",
			);
	} catch (error) {
		client.close();
		throw error;
	}
}

function handleAntigravityWake(
	client: DaemonClient,
	binding: NativeBinding,
	current: () => Promise<boolean>,
) {
	const { sessionId, rootSessionId } = binding;
	// A daemon reconnect can replay a queued request whose vendor acknowledgement
	// arrived after the socket closed. Keep successful attempts in this relay.
	const attempts = new Map<string, Promise<boolean | null>>();
	client.on("wake", async (event) => {
		const req = event as {
			requestId: string;
			messageId: string;
			attempt: number;
			sessionId: string;
			text: string;
		};
		let ok: boolean | null = false;
		if (
			typeof req.sessionId === "string" &&
			typeof req.text === "string" &&
			(req.sessionId === sessionId ||
				(!rootSessionId &&
					antigravityChildOf(
						antigravityConversations(),
						sessionId,
						req.sessionId,
					)))
		) {
			const key = JSON.stringify([req.sessionId, req.messageId, req.attempt]);
			let send = attempts.get(key);
			if (!send) {
				send = current()
					.catch(() => false)
					.then(
						(valid) =>
							valid &&
							antigravityAgentApi(["send-message", req.sessionId, req.text]),
					)
					.catch(() => null);
				attempts.set(key, send);
			}
			ok = await send;
			if (ok === false) attempts.delete(key);
			if (attempts.size > 1000) attempts.delete(attempts.keys().next().value!);
		}
		await client
			.call("wake_result", {
				requestId: req.requestId,
				ok: ok === true,
				uncertain: ok === null,
			})
			.catch(() => {});
	});
}

export async function serveAntigravityWake(
	b: NativeBinding,
	onReady?: (ok: boolean, error?: string) => void,
) {
	const client = new DaemonClient();
	const root = b.rootSessionId ?? b.sessionId;
	if (
		b.rootSessionId &&
		process.env.ANTIGRAVITY_CONVERSATION_ID !== b.sessionId
	) {
		onReady?.(true);
		return;
	}
	let cachedProcess: {
		at: number;
		status: "active" | "unavailable";
	} | null = null;
	let goneStreak = 0;
	let pendingState: Promise<"active" | "gone" | "unavailable"> | null = null;
	const fail = (status: "gone" | "unavailable") => {
		if (status === "gone") cachedProcess = null;
		else {
			goneStreak = 0;
			cachedProcess = { at: Date.now(), status };
		}
		return status;
	};
	const probe = async (): Promise<"active" | "gone" | "unavailable"> => {
		if (!pidAlive(b.pid)) return fail("gone");
		const now = Date.now();
		if (cachedProcess && now - cachedProcess.at < 5000)
			return cachedProcess.status;
		const birth = await processStart(b.pid);
		if (!birth) return fail("unavailable");
		if (birth !== b.birth) return fail("gone");
		const primary = await antigravityProcess(b.pid, !!b.rootSessionId);
		const { sessionId } =
			primary.sessionId || b.rootSessionId
				? primary
				: await antigravityProcess(b.pid, false);
		if (!sessionId) return fail("unavailable");
		if (
			sessionId !== root &&
			!antigravityChildOf(antigravityConversations(), root, sessionId)
		) {
			cachedProcess = null;
			return ++goneStreak >= 3 ? "gone" : "unavailable";
		}
		goneStreak = 0;
		cachedProcess = { at: Date.now(), status: "active" };
		return "active";
	};
	const state = async () => {
		if (!pidAlive(b.pid)) {
			cachedProcess = null;
			return "gone";
		}
		pendingState ??= probe().finally(() => {
			pendingState = null;
		});
		const status = await pendingState;
		if (status !== "active") return status;
		if (
			b.rootSessionId &&
			!antigravityChildOf(antigravityConversations(), root, b.sessionId)
		)
			return "gone";
		return "active";
	};
	const current = async () => (await state()) === "active";
	handleAntigravityWake(client, b, current);
	const connect = () => connectAntigravityRelay(client, b, current);
	try {
		await connect();
		onReady?.(true);
	} catch (error) {
		// The first hello may race daemon scanning. Existing root behavior is
		// unchanged and duplicate workers always relinquish the connection.
		if (
			!b.rootSessionId ||
			(error as { code?: string }).code !== "native_wake_parent_pending"
		) {
			onReady?.(false, error instanceof Error ? error.message : String(error));
			throw error;
		}
		onReady?.(true);
	}
	// The relay lives exactly as long as this conversation and reconnects after daemon upgrades.
	let checking = false;
	setInterval(async () => {
		if (checking) return;
		checking = true;
		try {
			const status = await state();
			if (status === "gone") process.exit(0);
			if (status === "unavailable") client.close();
			else if (!client.connected) await connect();
		} catch (error) {
			if ((error as { code?: string }).code === "native_wake_bound")
				process.exit(0);
		} finally {
			checking = false;
		}
	}, 10_000);
}
