import {
	startAuthentication,
	startRegistration,
} from "@simplewebauthn/browser";
import { api, setSessionToken } from "../api/client.ts";
import {
	deviceName,
	forgetPasskey,
	hasPasskey,
	rememberPasskey,
} from "../approval/passkey.ts";

type RequestJSON = Parameters<typeof startAuthentication>[0]["optionsJSON"];
type CreateJSON = Parameters<typeof startRegistration>[0]["optionsJSON"];

export async function signIn(): Promise<void> {
	const o = await api.sessionOptions(deviceName());
	const assertion = await startAuthentication({
		optionsJSON: o.options as RequestJSON,
	});
	const v = await api.sessionVerify(o.requestId, assertion);
	setSessionToken(v.token);
	rememberPasskey();
}

export async function register(): Promise<void> {
	const { options } = await api.passkeyRegisterOptions({
		label: deviceName(),
	});
	const response = await startRegistration({
		optionsJSON: options as unknown as CreateJSON,
	});
	const r = await api.passkeyRegisterVerify(
		response as unknown as Record<string, unknown>,
	);
	setSessionToken(r.token);
	rememberPasskey();
}

export async function prove(
	canSession: boolean,
	steps: { signIn: () => Promise<void>; register: () => Promise<void> } = {
		signIn,
		register,
	},
): Promise<void> {
	if (hasPasskey() && canSession) {
		try {
			await steps.signIn();
		} catch (e) {
			if (e instanceof Error && e.name === "NotAllowedError") forgetPasskey();
			throw e;
		}
		return;
	}
	try {
		await steps.register();
	} catch (e) {
		if (e instanceof Error && e.name === "InvalidStateError")
			await steps.signIn();
		else throw e;
	}
}
