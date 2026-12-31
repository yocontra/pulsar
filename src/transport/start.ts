import type { Tailnet } from "../net/tailnet.ts";
import type { HttpTransport } from "./http.ts";

export class TailscaleNotReady extends Error {}

export interface RemoteApp {
	transport: HttpTransport;
	hosts: string[];
	close: () => Promise<void>;
}

export interface RemoteOptions {
	onAddressesChanged?: (ips: string[]) => void;
}

export function watchAddresses<T extends Tailnet>(
	tailnet: T,
	served: string[],
	onChange: (ips: string[]) => void,
): T {
	let wasDown = false;
	const status = tailnet.status.bind(tailnet);
	tailnet.status = async () => {
		const st = await status();
		const ips = st?.self.ips;
		if (!st || !ips?.length) {
			wasDown = true;
			return st;
		}
		if (wasDown || !sameAddresses(ips, served)) {
			wasDown = false;
			onChange(ips);
		}
		return st;
	};
	return tailnet;
}

export function sameAddresses(a: string[], b: string[]): boolean {
	const set = new Set(a);
	return set.size === new Set(b).size && b.every((x) => set.has(x));
}
