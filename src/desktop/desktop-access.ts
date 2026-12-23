import { BlockList, isIP } from "node:net";
import { z } from "zod";

const device = z.object({
	ID: z.string().min(1),
	UserID: z.number().int().positive(),
	DNSName: z.string(),
	TailscaleIPs: z.array(z.union([z.ipv4(), z.ipv6()])).min(1),
	Tags: z.array(z.string()).nullish(),
	ShareeNode: z.boolean().optional(),
});
export const network = z.object({
	BackendState: z.literal("Running"),
	Self: device,
	Peer: z.record(z.string(), device),
	CertDomains: z.array(z.string()),
});
export type Network = z.infer<typeof network>;
export function candidates(n: Network) {
	const self = n.Self;
	if (self.Tags?.length || self.ShareeNode) return [];
	return Object.values(n.Peer).filter(
		(p) =>
			p.UserID === self.UserID &&
			!p.Tags?.length &&
			!p.ShareeNode &&
			p.ID !== self.ID,
	);
}
const rule = z.object({
	IPProto: z.array(z.number()).min(1),
	SrcCaps: z.array(z.unknown()).nullish(),
	Srcs: z.array(z.string()),
	Dsts: z.array(
		z.object({
			Net: z.string(),
			Ports: z.object({ First: z.number().int(), Last: z.number().int() }),
		}),
	),
});
function contains(net: string, ip: string) {
	const [addr, bits, ...rest] = net.split("/");
	if (
		!addr ||
		!isIP(addr) ||
		rest.length ||
		(bits !== undefined && !/^\d+$/.test(bits))
	)
		throw Error();
	const family = isIP(addr) === 6 ? "ipv6" : "ipv4";
	const list = new BlockList();
	list.addSubnet(addr, Number(bits ?? (family === "ipv6" ? 128 : 32)), family);
	return list.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}
// Check the union of effective inbound grants. A second broad rule defeats a narrow allow.
export function exclusive(raw: unknown, host: string[], trusted: string[]) {
	try {
		const rules = z.array(rule).parse(raw);
		const seen = new Set<string>();
		for (const r of rules) {
			if (!r.IPProto.includes(6)) continue;
			if (
				!r.Dsts.some(
					(d) =>
						d.Ports.First <= 7443 &&
						d.Ports.Last >= 7443 &&
						host.some((ip) => contains(d.Net, ip)),
				)
			)
				continue;
			if (r.SrcCaps?.length || !r.Srcs.length) return false;
			for (const src of r.Srcs) {
				const ip = trusted.find(
					(x) =>
						isIP(x) &&
						(src === x || src === `${x}/${isIP(x) === 6 ? 128 : 32}`),
				);
				if (!ip) return false;
				seen.add(ip);
			}
		}
		return (
			!!host.length && !!trusted.length && trusted.every((ip) => seen.has(ip))
		);
	} catch {
		return false;
	}
}
export function viewer(n: Network, host: string, peer: string) {
	const dns = n.Self.DNSName.replace(/\.$/, "");
	const phone = candidates(n).find((p) => p.ID === peer);
	if (
		n.Self.ID !== host ||
		!phone ||
		!n.CertDomains.includes(dns) ||
		!/^[-a-z0-9]+\.[-a-z0-9]+\.ts\.net$/.test(dns)
	)
		return null;
	return { url: `https://${dns}:7443`, phone };
}

// This is a review fragment. It cannot replace the administrator's tailnet policy.
export function policyReview(n: Network, peer: string) {
	const v = viewer(n, n.Self.ID, peer);
	if (!v) throw Error("Unknown device");
	const dst = n.Self.TailscaleIPs;
	const src = v.phone.TailscaleIPs;
	const tests = Object.values(n.Peer).flatMap((p) =>
		p.TailscaleIPs.flatMap((ip) => {
			const targets = dst
				.filter((d) => isIP(ip) === isIP(d))
				.map((d) => (isIP(d) === 6 ? `[${d}]:7443` : `${d}:7443`));
			return targets.length
				? [
						{
							src: ip,
							proto: "tcp",
							[p.ID === peer ? "accept" : "deny"]: targets,
						},
					]
				: [];
		}),
	);
	return { grants: [{ src, dst, ip: ["tcp:7443"] }], tests };
}

// Never widen a running private session if the network policy changes.
export function desktopAudience(
	privateOnly: boolean,
	allowTailnet: boolean,
	active?: boolean,
) {
	if (active === true) return allowTailnet ? "tailnet" : "blocked";
	if (privateOnly) return "private";
	return active === undefined && allowTailnet ? "tailnet" : "blocked";
}
