// @ts-nocheck: browser-side byte juggling, checked by running it (the daemon verifies every response).
import type { Browser } from "@e2e-dev/web";

export async function softAuthenticator(browser: Browser) {
	await browser.addInitScript(() => {
		const enc = new TextEncoder();
		const b64u = (b: ArrayBuffer | Uint8Array) =>
			btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)))
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
		const fromB64u = (s: string) =>
			Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
				c.charCodeAt(0),
			);
		const cat = (...parts: Uint8Array[]) => {
			const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
			let o = 0;
			for (const p of parts) {
				out.set(p, o);
				o += p.length;
			}
			return out;
		};
		const head = (m: number, n: number) =>
			n < 24
				? new Uint8Array([(m << 5) | n])
				: n < 256
					? new Uint8Array([(m << 5) | 24, n])
					: new Uint8Array([(m << 5) | 25, n >> 8, n & 255]);
		type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;
		const cbor = (v: Cbor): Uint8Array => {
			if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
			if (typeof v === "string") {
				const b = enc.encode(v);
				return cat(head(3, b.length), b);
			}
			if (v instanceof Uint8Array) return cat(head(2, v.length), v);
			const parts = [head(5, v.size)];
			for (const [k, x] of v) parts.push(cbor(k), cbor(x));
			return cat(...parts);
		};
		const sha = async (b: Uint8Array) =>
			new Uint8Array(await crypto.subtle.digest("SHA-256", b));
		const der = (raw: Uint8Array) => {
			const int = (x: Uint8Array) => {
				let i = 0;
				while (i < x.length - 1 && x[i] === 0) i++;
				let y = x.slice(i);
				if (y[0]! & 0x80) y = cat(new Uint8Array([0]), y);
				return cat(new Uint8Array([2, y.length]), y);
			};
			const body = cat(int(raw.slice(0, 32)), int(raw.slice(32)));
			return cat(new Uint8Array([0x30, body.length]), body);
		};
		const NAME_PREFIX = "__pulsar_soft_webauthn__:";
		type StoredCred = {
			id: string;
			jwk: JsonWebKey;
			rpId: string;
			user: string;
			count: number;
		};
		const loadCreds = (): StoredCred[] => {
			try {
				if (window.name.startsWith(NAME_PREFIX))
					return JSON.parse(window.name.slice(NAME_PREFIX.length));
			} catch {}
			return [];
		};
		const saveCreds = (list: StoredCred[]) => {
			try {
				window.name = NAME_PREFIX + JSON.stringify(list);
			} catch {}
		};
		const bytes = (b: BufferSource) =>
			new Uint8Array(
				b instanceof ArrayBuffer ? b : (b as ArrayBufferView).buffer,
			);
		const same = (a: Uint8Array, b: BufferSource) => {
			const c = bytes(b);
			return a.length === c.length && a.every((x, i) => x === c[i]);
		};
		const [UP_UV] = [0x01 | 0x04];

		Object.defineProperty(window, "PublicKeyCredential", {
			configurable: true,
			value: Object.assign(function PublicKeyCredential() {}, {
				isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
				isConditionalMediationAvailable: async () => false,
			}),
		});
		const credential = (id: Uint8Array, response: object) => ({
			id: b64u(id),
			rawId: id.buffer,
			type: "public-key",
			authenticatorAttachment: "platform",
			response,
			getClientExtensionResults: () => ({}),
		});
		const clientData = (type: string, challenge: BufferSource) =>
			enc.encode(
				JSON.stringify({
					type,
					challenge: b64u(bytes(challenge)),
					origin: location.origin,
					crossOrigin: false,
				}),
			);

		const prototype = globalThis.CredentialsContainer?.prototype;
		const container = prototype ?? {};
		if (!prototype)
			Object.defineProperty(navigator, "credentials", {
				configurable: true,
				value: container,
			});

		container.create = (async (o: CredentialCreationOptions) => {
			const pk = o.publicKey!;
			const rpId = pk.rp.id ?? location.hostname;
			const creds = loadCreds();
			for (const ex of pk.excludeCredentials ?? [])
				if (creds.some((c) => same(fromB64u(c.id), ex.id as BufferSource)))
					throw new DOMException("already registered", "InvalidStateError");
			const pair = (await crypto.subtle.generateKey(
				{ name: "ECDSA", namedCurve: "P-256" },
				true,
				["sign"],
			)) as CryptoKeyPair;
			const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
			const privJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
			const id = crypto.getRandomValues(new Uint8Array(16));
			const cose = cbor(
				new Map<number, Cbor>([
					[1, 2],
					[3, -7],
					[-1, 1],
					[-2, fromB64u(pubJwk.x!)],
					[-3, fromB64u(pubJwk.y!)],
				]),
			);
			const authData = cat(
				await sha(enc.encode(rpId)),
				new Uint8Array([UP_UV | 0x40, 0, 0, 0, 0]),
				new Uint8Array(16),
				new Uint8Array([0, id.length]),
				id,
				cose,
			);
			creds.push({
				id: b64u(id),
				jwk: privJwk,
				rpId,
				user: b64u(bytes(pk.user.id)),
				count: 0,
			});
			saveCreds(creds);
			const attestationObject = cbor(
				new Map<string, Cbor>([
					["fmt", "none"],
					["attStmt", new Map()],
					["authData", authData],
				]),
			);
			return credential(id, {
				clientDataJSON: clientData("webauthn.create", pk.challenge).buffer,
				attestationObject: attestationObject.buffer,
				getTransports: () => ["internal"],
			});
		}) as typeof CredentialsContainer.prototype.create;

		container.get = (async (o: CredentialRequestOptions) => {
			const pk = o.publicKey!;
			const rpId = pk.rpId ?? location.hostname;
			const allow = pk.allowCredentials ?? [];
			const creds = loadCreds();
			const cred = creds.find(
				(c) =>
					c.rpId === rpId &&
					(allow.length === 0 ||
						allow.some((a) => same(fromB64u(c.id), a.id as BufferSource))),
			);
			if (!cred) throw new DOMException("no passkey", "NotAllowedError");
			cred.count++;
			saveCreds(creds);
			const key = await crypto.subtle.importKey(
				"jwk",
				cred.jwk,
				{ name: "ECDSA", namedCurve: "P-256" },
				false,
				["sign"],
			);
			const authData = cat(
				await sha(enc.encode(rpId)),
				new Uint8Array([
					UP_UV,
					(cred.count >> 24) & 255,
					(cred.count >> 16) & 255,
					(cred.count >> 8) & 255,
					cred.count & 255,
				]),
			);
			const cdj = clientData("webauthn.get", pk.challenge);
			const raw = new Uint8Array(
				await crypto.subtle.sign(
					{ name: "ECDSA", hash: "SHA-256" },
					key,
					cat(authData, await sha(cdj)),
				),
			);
			return credential(fromB64u(cred.id), {
				clientDataJSON: cdj.buffer,
				authenticatorData: authData.buffer,
				signature: der(raw).buffer,
				userHandle: fromB64u(cred.user).buffer,
			});
		}) as typeof CredentialsContainer.prototype.get;
	});
}
