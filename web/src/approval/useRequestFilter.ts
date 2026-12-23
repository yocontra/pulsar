import type { AttentionItem } from "../api/types.ts";
import { useListFilter } from "../components/ListFilter.tsx";
import { attentionType } from "./attention.ts";
import { requestDetail } from "./requestText.ts";

export function useRequestFilter(items: AttentionItem[]) {
	return useListFilter(items, "Filter requests", (item) =>
		[
			item.agent.name,
			item.agent.machine,
			item.title,
			item.approval?.tool,
			requestDetail(item),
			attentionType(item),
		].join(" "),
	);
}
