export type FileVersion = { text: string; hash?: string };

/** Why the last save did not work. Only an open editor can have one. */
export type SaveProblem =
	| { kind: "conflict" }
	| { kind: "error"; text: string };

export type FileEditState =
	| { kind: "reading"; file: FileVersion }
	| {
			kind: "editing";
			file: FileVersion;
			draft: string;
			problem: SaveProblem | null;
	  }
	/** `sent` is the draft that goes to the disk. The user can type more. */
	| { kind: "saving"; file: FileVersion; draft: string; sent: string };

export type FileEditEvent =
	| { type: "edit" }
	| { type: "type"; draft: string }
	/** Ends the edit and drops the draft. */
	| { type: "cancel" }
	| { type: "save" }
	| { type: "saved"; file: FileVersion }
	/** No problem means that the user cancelled the passkey check. */
	| { type: "save-failed"; problem: SaveProblem | null }
	/** The user asked for the version on the disk. */
	| { type: "reload" }
	/** The page has another version of the file. */
	| { type: "file-changed"; file: FileVersion };

//@ verify
//@ ensures editing ==> \result.kind === "editing" && \result.file === file && \result.draft === file.text
//@ ensures !editing ==> \result.kind === "reading" && \result.file === file
export const startFile = (
	file: FileVersion,
	editing: boolean,
): FileEditState =>
	editing
		? { kind: "editing", file, draft: file.text, problem: null }
		: { kind: "reading", file };

/** The next state of the file editor, or null when the event is not allowed. */
//@ verify
//@ ensures event.type === "file-changed" && state.kind !== "reading" ==> \result === null
//@ ensures state.kind === "saving" && (event.type === "save" || event.type === "cancel" || event.type === "edit" || event.type === "reload") ==> \result === null
//@ ensures state.kind === "saving" && event.type === "saved" && state.draft !== state.sent ==> \result !== null && \result.kind === "editing" && \result.draft === state.draft && \result.file === event.file
//@ ensures state.kind === "saving" && event.type === "save-failed" ==> \result !== null && \result.kind === "editing" && \result.draft === state.draft && \result.file === state.file
//@ ensures state.kind === "saving" && \result !== null && \result.kind === "reading" ==> event.type === "saved" && state.draft === state.sent
//@ ensures state.kind === "editing" && \result !== null && \result.kind === "reading" ==> event.type === "cancel"
//@ ensures \result !== null && \result.kind === "saving" && state.kind === "editing" ==> \result.sent === state.draft
export function fileEditTransition(
	state: FileEditState,
	event: FileEditEvent,
): FileEditState | null {
	switch (event.type) {
		case "edit":
			return state.kind === "reading" ? startFile(state.file, true) : null;
		case "type":
			return state.kind === "reading" ? null : { ...state, draft: event.draft };
		case "cancel":
			return state.kind === "editing" ? startFile(state.file, false) : null;
		case "save":
			return state.kind === "editing"
				? {
						kind: "saving",
						file: state.file,
						draft: state.draft,
						sent: state.draft,
					}
				: null;
		case "saved":
			if (state.kind !== "saving") return null;
			// Text typed during the save is not in the file: keep the editor open.
			return state.draft === state.sent
				? { kind: "reading", file: event.file }
				: {
						kind: "editing",
						file: event.file,
						draft: state.draft,
						problem: null,
					};
		case "save-failed":
			return state.kind === "saving"
				? {
						kind: "editing",
						file: state.file,
						draft: state.draft,
						problem: event.problem,
					}
				: null;
		case "reload":
			return state.kind === "editing" ? { ...state, problem: null } : null;
		case "file-changed":
			return state.kind === "reading"
				? { kind: "reading", file: event.file }
				: null;
	}
}
