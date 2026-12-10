export interface WorkerSlice {
	id: string;
	title: string;
	ownedFile: string;
	instructions: string;
}

export interface EvalTask {
	id: string;
	title: string;
	specMarkdown: string;
	/** Public barrel + types contract filenames expected in repo. */
	contractFile: string;
	indexFile: string;
	seedFiles: Record<string, string>;
	slices: [WorkerSlice, WorkerSlice, WorkerSlice];
	/** External hidden Bun test source (never written into workspace during solve). */
	gradeTestCode: string;
}
