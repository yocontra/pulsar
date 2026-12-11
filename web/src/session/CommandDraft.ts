import { createContext } from "react";

export const CommandDraft = createContext<{
	id: string;
	viaParent?: boolean;
} | null>(null);
