import { api } from "../../api/client.ts";
import { navigate } from "../../lib/router.ts";

export async function openAgent(p: {
	id?: string;
	name: string;
}): Promise<boolean> {
	if (p.id) {
		navigate({ view: "agent", id: p.id });
		return true;
	}
	try {
		const exact = await api.agents({ selector: `name=${p.name}`, limit: 2 });
		let a = exact.items.find((x) => x.name === p.name);
		if (!a) {
			const page = await api.agents({ selector: p.name, limit: 5 });
			a =
				page.items.find((x) => x.name === p.name || x.id === p.name) ??
				(page.items.length === 1 ? page.items[0] : undefined);
		}
		if (!a) return false;
		navigate({ view: "agent", id: a.id });
		return true;
	} catch {
		return false;
	}
}
