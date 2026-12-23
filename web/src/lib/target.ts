import type { AgentRow } from "../api/types.ts";

export type Target =
	| { kind: "agent"; agent: AgentRow }
	| { kind: "selector"; selector: string; label: string }
	| {
			kind: "ids";
			ids: string[];
			label: string;
			workspaceAgent?: string;
			forwardAttachmentParent?: string;
			commandAgent?: Pick<
				AgentRow,
				"id" | "name" | "harness" | "model" | "status"
			> & { controlsRevision?: string };
	  };
