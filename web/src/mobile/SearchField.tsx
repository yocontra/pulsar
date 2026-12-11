import { Searchbar } from "konsta/react";
import { CircleXIcon } from "lucide-react";
import { useEffect, useRef } from "react";

export interface SearchInputProps {
	id: string;
	placeholder: string;
	value: string;
	onText: (text: string) => void;
	focused?: () => boolean;
}

export default function KonstaSearch({
	id,
	placeholder,
	value,
	onText,
	focused,
}: SearchInputProps) {
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (focused?.()) box.current?.querySelector("input")?.focus();
	}, []);
	return (
		<div ref={box} className="p-search-field">
			<Searchbar
				inputId={id}
				placeholder={placeholder}
				value={value}
				onInput={(e: React.FormEvent<HTMLInputElement>) =>
					onText(e.currentTarget.value)
				}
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
