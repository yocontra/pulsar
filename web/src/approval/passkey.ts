import {
	browserSupportsWebAuthn,
	platformAuthenticatorIsAvailable,
	startAuthentication,
} from "@simplewebauthn/browser";
import {
	ApiError,
	api,
	ensureSession,
	hasSessionToken,
	sessionReady,
	setSessionToken,
} from "../api/client.ts";
import type {
	Approval,
	ApprovalDecision,
	DecideResponse,
	InteractionAnswer,
} from "../api/types.ts";
import { readStorage, removeStorage, writeStorage } from "../lib/storage.ts";

export type Support = "platform" | "no-platform" | "unsupported";

export async function support(): Promise<Support> {
	if (!browserSupportsWebAuthn()) return "unsupported";
	try {
		return (await platformAuthenticatorIsAvailable())
			? "platform"
			: "no-platform";
	} catch {
		return "no-platform";
	}
}

export class NeedsProof extends Error {
	constructor() {
		super("Prove you're human on this device first.");
	}
}

export class RemoteNeedsProof extends Error {
	constructor() {
		super(
			"This prompt is on another machine. Open Pulsar on that machine and prove you're human there, then approve it.",
		);
	}
}

const FLAG = "pulsar.passkey";

export function hasPasskey(): boolean {
	return Boolean(readStorage(FLAG));
}

export function rememberPasskey() {
	writeStorage(FLAG, "1");
}

export function forgetPasskey() {
	removeStorage(FLAG);
}

export function deviceName() {
	const ua = navigator.userAgent;
	if (/iPhone/.test(ua)) return "iPhone";
	if (/iPad/.test(ua)) return "iPad";
	if (/Android/.test(ua)) return "Android";
	if (/Mac/.test(ua)) return "Mac";
	if (/Windows/.test(ua)) return "Windows PC";
	if (/CrOS/.test(ua)) return "Chromebook";
	if (/Linux/.test(ua)) return "Linux PC";
	return "this browser";
}

type RequestJSON = Parameters<typeof startAuthentication>[0]["optionsJSON"];

async function options(
	requestId: string,
	decision: ApprovalDecision,
	note: string | undefined,
	answer: InteractionAnswer | undefined,
): Promise<RequestJSON | null> {
	const r = await api.approvalOptions(requestId, decision, note, answer);
	return "options" in r ? (r.options as unknown as RequestJSON) : null;
}

export async function signAndDecide(
	requestId: string,
	decision: ApprovalDecision,
	opts: {
		note?: string;
		answer?: InteractionAnswer;
		card?: Pick<Approval, "inputHash" | "sessionRules">;
		onStep?: (step: "prove" | "sign" | "send") => void;
	} = {},
): Promise<DecideResponse> {
	const remote = requestId.includes("/");
	if (!remote && opts.card) return decideWithSession(requestId, decision, opts);
	const request = await options(requestId, decision, opts.note, opts.answer);
	if (!request) throw remote ? new RemoteNeedsProof() : new NeedsProof();
	opts.onStep?.("sign");
	let assertion: Awaited<ReturnType<typeof startAuthentication>>;
	try {
		assertion = await startAuthentication({ optionsJSON: request });
	} catch (e) {
		if (!hasPasskey()) throw remote ? new RemoteNeedsProof() : new NeedsProof();
		throw e;
	}
	rememberPasskey();
	opts.onStep?.("send");
	return api.decide(requestId, {
		decision,
		...(opts.note ? { note: opts.note } : {}),
		...(opts.answer ? { answer: opts.answer } : {}),
		assertion: assertion as unknown as Record<string, unknown>,
	});
}

async function decideWithSession(
	requestId: string,
	decision: ApprovalDecision,
	opts: {
		note?: string;
		answer?: InteractionAnswer;
		card?: Pick<Approval, "inputHash" | "sessionRules">;
		onStep?: (step: "prove" | "sign" | "send") => void;
	},
): Promise<DecideResponse> {
	const card = opts.card!;
	const body = {
		decision,
		...(opts.note ? { note: opts.note } : {}),
		...(opts.answer ? { answer: opts.answer } : {}),
		inputHash: card.inputHash,
		...(decision === "allow-session"
			? { sessionRules: card.sessionRules ?? null }
			: {}),
	};
	const proveFirst = async () => {
		await sessionReady();
		if (hasSessionToken()) return;
		opts.onStep?.("prove");
		await ensureSession("approve");
	};
	await proveFirst();
	opts.onStep?.("send");
	try {
		return await api.decide(requestId, body);
	} catch (e) {
		if (!(e instanceof ApiError) || e.code !== "session_required") throw e;
		setSessionToken(null);
		await proveFirst();
		opts.onStep?.("send");
		return api.decide(requestId, body);
	}
}
