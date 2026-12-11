type Choice = { value: string; label: string };

export function boundedArgumentChoices(
	choices: Iterable<Choice>,
	current?: string,
) {
	return boundedCatalog(choices, (choice) => choice.value === current);
}

export function boundedCatalog<T>(
	choices: Iterable<T>,
	isCurrent?: (item: T) => boolean,
	budget = 128 * 1024,
): T[] {
	const result: T[] = [];
	let bytes = 0;
	for (const choice of choices) {
		if (bytes >= budget && !isCurrent?.(choice)) continue;
		const size = Buffer.byteLength(JSON.stringify(choice)) + 1;
		if (size > budget) continue;
		if (bytes + size > budget) {
			if (!isCurrent?.(choice)) continue;
			while (result.length && bytes + size > budget)
				bytes -= Buffer.byteLength(JSON.stringify(result.pop())) + 1;
		}
		bytes += size;
		result.push(choice);
	}
	return result;
}

export function boundedCommands<T>(entries: Iterable<T>): T[] {
	return boundedCatalog(entries, undefined, 512 * 1024);
}
