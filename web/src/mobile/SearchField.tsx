import { Searchbar } from "konsta/react";
import { CircleXIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { filter, resetTree } from "../lib/store.ts";

function listFor(box: HTMLElement | null) {
	const side = box?.closest(".p-workspace");
	if (side) return side.querySelector<HTMLElement>(".p-workspace-list");
	return box
		?.closest(".ion-page")
		?.querySelector("ion-content.p-home")
		?.shadowRoot?.querySelector<HTMLElement>('[part="scroll"]');
}

export interface SearchInputProps {
	id: string;
	placeholder: string;
	value: string;
	onText: (text: string) => void;
	focused?: () => boolean;
	onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}

export default function KonstaSearch({
	id,
	placeholder,
	value,
	onText,
	focused,
	onKeyDown,
}: SearchInputProps) {
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const input = box.current?.querySelector("input");
		if (!input) return;
		input.enterKeyHint = "search";
		input.autocapitalize = "none";
		input.spellcheck = false;
		input.setAttribute("autocorrect", "off");
		if (focused?.()) input.focus();
	}, []);
	const savedTop = useRef(0);
	useEffect(() => {
		const query = value.trim();
		if (query === filter.peek()) return;
		let frame = 0;
		const timer = setTimeout(
			() => {
				const list = listFor(box.current);
				if (!filter.peek()) savedTop.current = list?.scrollTop ?? 0;
				filter.value = query;
				resetTree();
				const top = query ? 0 : savedTop.current;
				const end = performance.now() + 1500;
				const restore = () => {
					const el = listFor(box.current);
					if (!el || query !== filter.peek()) return;
					el.scrollTop = top;
					if (el.scrollTop + 1 < top && performance.now() < end)
						frame = requestAnimationFrame(restore);
				};
				frame = requestAnimationFrame(restore);
			},
			query ? 250 : 0,
		);
		return () => {
			clearTimeout(timer);
			cancelAnimationFrame(frame);
		};
	}, [value]);
	return (
		<div ref={box} className="p-search-field">
			<Searchbar
				inputId={id}
				placeholder={placeholder}
				value={value}
				onInput={(e: React.FormEvent<HTMLInputElement>) =>
					onText(e.currentTarget.value)
				}
				onKeyDown={onKeyDown}
				clearButton={false}
			/>
			{value && (
				<button
					type="button"
					className="p-search-clear"
					aria-label="Clear search"
					onPointerDown={(e) => e.preventDefault()}
					onClick={() => {
						onText("");
						box.current?.querySelector("input")?.focus();
					}}
				>
					<CircleXIcon aria-hidden="true" size={18} />
				</button>
			)}
		</div>
	);
}
