import { expect, test } from "bun:test";
import { setupDesktop } from "../src/desktop/desktop.ts";
import {
	candidates,
	desktopAudience,
	exclusive,
	viewer,
} from "../src/desktop/desktop-access.ts";

const host = ["100.80.0.1", "fd7a:115c:a1e0::1"];
const trusted = ["100.80.0.2", "fd7a:115c:a1e0::2"];
const allow = {
	IPProto: [6],
	Srcs: trusted.map((s, i) => s + (i ? "/128" : "/32")),
	Dsts: host.map((Net, i) => ({
		Net: Net + (i ? "/128" : "/32"),
		Ports: { First: 7443, Last: 7443 },
	})),
};
const broad = {
	IPProto: [6, 17],
	Srcs: ["100.64.0.0/10"],
	Dsts: [{ Net: "0.0.0.0/0", Ports: { First: 0, Last: 65535 } }],
};
test("requires exclusive phone access across both address families", () => {
	expect(exclusive([allow], host, trusted)).toBe(true);
	expect(exclusive([allow, broad], host, trusted)).toBe(false);
	expect(
		exclusive(
			[allow, { ...broad, Dsts: [{ ...broad.Dsts[0]!, Net: "::/0" }] }],
			host,
			trusted,
		),
	).toBe(false);
	expect(exclusive([allow, { ...broad, IPProto: [17] }], host, trusted)).toBe(
		true,
	);
	expect(
		exclusive([allow, { ...allow, SrcCaps: ["extra"] }], host, trusted),
	).toBe(false);
	expect(
		exclusive([allow, { ...allow, Srcs: ["100.80.0.3"] }], host, trusted),
	).toBe(false);
	expect(
		exclusive(
			[allow, { ...allow, Dsts: [{ Net: "0.0.0.0/0" }] }],
			host,
			trusted,
		),
	).toBe(false);
	expect(exclusive(null, host, trusted)).toBe(false);
	expect(exclusive([], host, trusted)).toBe(false);
});
test("only verified host and untagged personal peer are eligible", () => {
	const Self = {
		ID: "mac",
		UserID: 1,
		DNSName: "mac.example.ts.net.",
		TailscaleIPs: host,
	};
	const phone = {
		...Self,
		ID: "phone",
		DNSName: "phone.example.ts.net.",
		TailscaleIPs: trusted,
	};
	const n = {
		BackendState: "Running" as const,
		Self,
		Peer: {
			phone,
			other: { ...phone, ID: "other", UserID: 2 },
			tag: { ...phone, ID: "tag", Tags: ["tag:team"] },
		},
		CertDomains: ["mac.example.ts.net"],
	};
	expect(candidates(n)).toEqual([phone]);
	expect(viewer(n, "mac", "phone")?.url).toBe(
		"https://mac.example.ts.net:7443",
	);
	expect(viewer(n, "another", "phone")).toBeNull();
	expect(viewer(n, "mac", "tag")).toBeNull();
	expect(viewer({ ...n, CertDomains: [] }, "mac", "phone")).toBeNull();
});
test("unattended desktop setup cannot enroll", async () => {
	expect(await setupDesktop(true, true, false)).toBe(1);
	expect(await setupDesktop(true, false, true)).toBe(0);
});

test("tailnet access requires opt-in and cannot widen an active private session", () => {
	expect(desktopAudience(false, false)).toBe("blocked");
	expect(desktopAudience(true, true)).toBe("private");
	expect(desktopAudience(false, true)).toBe("tailnet");
	expect(desktopAudience(false, true, false)).toBe("blocked");
	expect(desktopAudience(false, true, true)).toBe("tailnet");
	expect(desktopAudience(false, false, true)).toBe("blocked");
});
