/**
 * The composer's attachments, `@` file menu and Stop (lib/registry.tsx
 * slots `composer.left`, `composer.top`, `composer.right`).
 *
 * Files upload as soon as they are added: one Prove Human check for the
 * batch (the manifest of names, sizes and hashes; on another machine its
 * home node checks the passkey itself), then each file's bytes. Send waits
 * until every file is saved; the message then names them (Attached: lines,
 * lib/composer-draft.ts).
 */
import {
	FileIcon,
	FileTextIcon,
	FolderIcon,
	ImageIcon,
	PaperclipIcon,
	RotateCwIcon,
	SquareIcon,
	XIcon,
} from "lucide-react";
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	ApiError,
	api,
	attachmentProgress,
	errorText,
	ProveCancelled,
	uploadAttachment,
} from "../../api/client.ts";
import type {
	AttachmentFileSpec,
	AttachmentUpload,
	FileHit,
} from "../../api/types.ts";
import { askStop, useStopping } from "../../data/pending.ts";
import { attachedPreviews, humanSize } from "../../lib/attachments.ts";
import {
	ComposerListbox,
	useComposerAutocomplete,
} from "../../lib/composer-autocomplete.tsx";
import {
	type ComposerDraft,
	type DraftFile,
	setInputValue,
	showsStop,
} from "../../lib/composer-draft.ts";
import { useComposerAction } from "../../lib/composer-menu.tsx";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";
import "./composer.css";

const MAX_FILES = 10;
const IMAGE_MAX = 10 * 1024 * 1024;
const FILE_MAX = 25 * 1024 * 1024;
/** A paste this long becomes a .txt attachment. */
const LARGE_PASTE = 32 * 1024;

/** Attachments go to one agent's machine: only a composer for one agent. */
const agentOf = (p: ComposerSlotProps): string | null => {
	if (!can("attachments")) return null;
	if (p.viaParent)
		return p.target.kind === "ids"
			? (p.target.forwardAttachmentParent ?? null)
			: null;
	if (p.target.kind === "agent") return p.target.agent.id;
	if (p.target.kind !== "ids" || p.target.ids.length !== 1) return null;
	return p.target.workspaceAgent === p.target.ids[0]
		? (p.target.workspaceAgent ?? null)
		: null;
};

const forwardedChildOf = (p: ComposerSlotProps): string | undefined => {
	if (!p.viaParent || p.target.kind !== "ids") return;
	const child = p.target.ids[0];
	const parent = p.target.forwardAttachmentParent;
	if (!child || !parent || !child.startsWith(`${parent}/sub:`)) return;
	// The signed manifest is evaluated on the parent's home machine.
	const slash = parent.indexOf("/");
	return slash < 0 ? child : child.slice(slash + 1);
};

// ------------------------------------------------------------- uploading

/** The open upload each draft file belongs to, for its bytes and a Retry. */
const uploads = new Map<
	string,
	{
		agent: string;
		upload: string;
		index: number;
		expiresAt: number;
		resumable: boolean;
		forwarded: boolean;
	}
>();

const hex = (b: ArrayBuffer) =>
	[...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function sha256(file: Blob): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
}

function nonce(): string {
	const b = crypto.getRandomValues(new Uint8Array(18));
	return btoa(String.fromCharCode(...b))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

let seq = 0;
const newKey = () => `f${Date.now().toString(36)}${(seq++).toString(36)}`;

/** Adds files to the draft and uploads them (checks the limits first). */
export async function attachFiles(
	draft: ComposerDraft,
	agent: string,
	incoming: File[],
	forwardTo?: string,
) {
	const room = MAX_FILES - draft.files.value.length;
	if (incoming.length > room)
		void toast(`You can attach up to ${MAX_FILES} files per message.`, {
			tone: "error",
		});
	const batch: DraftFile[] = [];
	for (const file of incoming.slice(0, Math.max(0, room))) {
		const image = file.type.startsWith("image/");
		const name = file.name || "file";
		if (file.size === 0) {
			void toast(`'${name}' is empty or could not be read.`, { tone: "error" });
			continue;
		}
		if (file.size > (image ? IMAGE_MAX : FILE_MAX)) {
			void toast(`'${name}' is too large to attach.`, {
				tone: "error",
				description: image ? "Images up to 10 MB." : "Files up to 25 MB.",
			});
			continue;
		}
		const f: DraftFile = {
			key: newKey(),
			file,
			name,
			size: file.size,
			image,
			preview: image ? URL.createObjectURL(file) : null,
			state: "preparing",
			progress: 0,
			error: null,
			saved: null,
		};
		draft.add(f);
		batch.push(f);
	}
	if (batch.length) await uploadBatch(draft, agent, batch, forwardTo);
}

async function uploadBatch(
	draft: ComposerDraft,
	agent: string,
	batch: DraftFile[],
	forwardTo?: string,
) {
	const specs: AttachmentFileSpec[] = [];
	const ok: DraftFile[] = [];
	for (const f of batch) {
		if (!f.file) continue;
		try {
			specs.push({
				name: f.name,
				type: f.file.type,
				size: f.size,
				sha256: await sha256(f.file),
			});
			ok.push(f);
		} catch {
			draft.update(f.key, {
				state: "failed",
				error: `'${f.name}' is empty or could not be read.`,
			});
		}
	}
	if (!ok.length) return;
	const manifest = {
		nonce: nonce(),
		files: specs,
		...(forwardTo && { forwardTo }),
	};
	let up: AttachmentUpload;
	try {
		up = await api.actPost<AttachmentUpload>(
			"attachments.upload",
			{ agent },
			`/agents/${encodeURIComponent(agent)}/attachments`,
			{ manifest },
			{ body: { manifest } },
		);
	} catch (e) {
		// Prove Human closed: the files were never sent anywhere.
		if (e instanceof ProveCancelled) {
			for (const f of ok) draft.remove(f.key);
			return;
		}
		for (const f of ok)
			draft.update(f.key, {
				state: "failed",
				error: errorText(e, "Upload failed"),
			});
		return;
	}
	ok.forEach((f, index) =>
		uploads.set(f.key, {
			agent: agent,
			upload: up.upload,
			index,
			expiresAt: up.expiresAt,
			resumable: up.resumable === true,
			forwarded: !!forwardTo,
		}),
	);
	for (const f of ok) await putFile(draft, f.key);
}

async function putFile(draft: ComposerDraft, key: string, retrying = false) {
	const u = uploads.get(key);
	const f = draft.files.value.find((x) => x.key === key);
	if (!u || !f?.file) return;
	const abort = new AbortController();
	draft.update(key, {
		state: "uploading",
		progress: retrying ? f.progress : 0,
		error: null,
		abort,
	});
	// Removed (or the draft cleared) while it uploaded: nothing more to show.
	const gone = () =>
		abort.signal.aborted || !draft.files.value.some((x) => x.key === key);
	try {
		const status =
			retrying && u.resumable
				? await attachmentProgress(u.agent, u.upload, u.index, abort.signal)
				: undefined;
		if (gone()) return;
		const offset = status?.received ?? (u.resumable ? 0 : undefined);
		if (
			offset !== undefined &&
			(!Number.isSafeInteger(offset) || offset < 0 || offset > f.size)
		)
			throw new Error(
				"The home machine returned an invalid attachment offset.",
			);
		if (status) draft.update(key, { progress: status.received / f.size });
		const saved =
			status?.file ??
			(
				await uploadAttachment(
					u.agent,
					u.upload,
					u.index,
					f.file,
					(p) => !gone() && draft.update(key, { progress: p }),
					abort.signal,
					offset,
				)
			).file;
		if (!saved || saved.size !== f.size)
			throw new Error("The home machine did not confirm this attachment.");
		uploads.delete(key);
		if (gone()) return;
		if (u.forwarded && !saved.forwardRef)
			throw new Error(
				"The home machine did not verify this forwarded attachment.",
			);
		if (f.preview) attachedPreviews.set(saved.path, f.preview);
		draft.update(key, {
			state: "done",
			progress: 1,
			saved,
			abort: null,
		});
	} catch (e) {
		if (gone()) {
			uploads.delete(key);
			return;
		}
		// The upload is gone (expired, or the daemon restarted): Retry opens a new one.
		const grantLost =
			e instanceof ApiError && (e.code === "gone" || e.code === "not_found");
		if (grantLost) uploads.delete(key);
		draft.update(key, {
			state: "failed",
			error: errorText(e, "Upload failed"),
			abort: null,
		});
		return grantLost;
	}
}

/** Retry: the same upload while it is open, else a new one (a new check). */
async function retry(
	draft: ComposerDraft,
	agent: string,
	key: string,
	forwardTo?: string,
) {
	const u = uploads.get(key);
	if (u && (u.resumable || u.expiresAt > Date.now() + 10_000)) {
		if (!(await putFile(draft, key, true))) return;
	}
	uploads.delete(key);
	const f = draft.files.value.find((x) => x.key === key);
	if (!f) return;
	draft.update(key, { state: "preparing", error: null, progress: 0 });
	await uploadBatch(draft, agent, [f], forwardTo);
}

// ------------------------------------------------------------ attach button

function AttachButtonImpl(p: ComposerSlotProps) {
	const agent = agentOf(p);
	const files = useRef<HTMLInputElement>(null);
	const photos = useRef<HTMLInputElement>(null);
	if (!agent) return null;
	const pick = (input: HTMLInputElement) => {
		const list = input.files ? [...input.files] : [];
		input.value = "";
		if (list.length)
			void attachFiles(p.draft, agent, list, forwardedChildOf(p));
	};
	const inputs = (
		<>
			<input
				ref={files}
				type="file"
				multiple
				hidden
				tabIndex={-1}
				data-testid="attach-files"
				onChange={(e) => pick(e.currentTarget)}
			/>
			<input
				ref={photos}
				type="file"
				accept="image/*"
				multiple
				hidden
				tabIndex={-1}
				data-testid="attach-photos"
				onChange={(e) => pick(e.currentTarget)}
			/>
		</>
	);
	if (!p.compact)
		return (
			<>
				<button
					type="button"
					className="att-btn"
					title={p.viaParent ? "Attach via parent" : "Attach files"}
					aria-label={p.viaParent ? "Attach via parent" : "Attach files"}
					onClick={() => files.current?.click()}
				>
					<PaperclipIcon aria-hidden="true" />
				</button>
				{inputs}
			</>
		);
	// Phone: Photo Library and Choose Files in the composer's + menu; the
	// inputs stay here so a pick outlives the menu.
	return (
		<AttachActions
			files={files}
			photos={photos}
			inputs={inputs}
			viaParent={p.viaParent}
		/>
	);
}

function AttachActions({
	files,
	photos,
	inputs,
	viaParent,
}: {
	files: RefObject<HTMLInputElement | null>;
	photos: RefObject<HTMLInputElement | null>;
	inputs: ReactNode;
	viaParent?: boolean;
}) {
	useComposerAction({
		id: "attach.photos",
		label: viaParent ? "Forward photo via parent" : "Photo Library",
		icon: <ImageIcon className="size-5" aria-hidden="true" />,
		order: 10,
		run: () => photos.current?.click(),
	});
	useComposerAction({
		id: "attach.files",
		label: viaParent ? "Attach via parent" : "Choose Files",
		icon: <FileIcon className="size-5" aria-hidden="true" />,
		order: 11,
		run: () => files.current?.click(),
	});
	return <>{inputs}</>;
}
export const AttachButton = observer(AttachButtonImpl);

// ------------------------------------------------- tiles, drop, paste, @

function ComposerTopImpl(p: ComposerSlotProps) {
	const agent = agentOf(p);
	const files = p.draft.files.value;
	const mentions = p.draft.mentions.value;
	const [dragging, setDragging] = useState(false);
	const [zoom, setZoom] = useState<DraftFile | null>(null);
	useDropAndPaste(p, p.viaParent ? null : agent, setDragging);
	const [menu, text] = useMentions(p, p.viaParent ? null : agent);
	if (!agent && !files.length) return null;
	const shownMentions = mentions.filter((m) => text.includes(`@${m}`));
	return (
		<>
			{(files.length > 0 || shownMentions.length > 0) && (
				<div
					className="flex flex-wrap gap-2 w-full px-3 pt-2.5 pb-0.5 in-[.m-composer]:px-0 in-[.m-composer]:pt-0.5 in-[.m-composer]:pb-2"
					data-align="block-start"
				>
					{files.map((f) => (
						<Tile
							key={f.key}
							f={f}
							onRemove={() => {
								uploads.delete(f.key);
								p.draft.remove(f.key);
							}}
							onRetry={() => {
								if (agent)
									void retry(p.draft, agent, f.key, forwardedChildOf(p));
							}}
							onZoom={() => setZoom(f)}
						/>
					))}
					{p.viaParent && files.length > 0 && (
						<small className="basis-full text-[var(--ds-text-3)]">
							The parent forwards file paths. The child must open each file and
							may ask you to approve access.
						</small>
					)}
					{!p.viaParent &&
						files.some((file) => file.saved?.imageDelivery === "path") && (
							<small className="basis-full text-[var(--ds-text-3)]">
								The agent opens attached images from their file paths.
							</small>
						)}
					{shownMentions.map((m) => (
						<span
							key={m}
							className="inline-flex items-center gap-1 h-6 pl-1.5 pr-1 rounded-[4px] bg-[var(--ds-accent-soft)] text-[var(--ds-accent-text)] text-[12px] font-medium self-center [&_svg]:size-[1em]"
							title={m}
						>
							{m.endsWith("/") ? (
								<FolderIcon aria-hidden="true" />
							) : (
								<FileTextIcon aria-hidden="true" />
							)}
							<span>{baseName(m)}</span>
							<button
								type="button"
								className="flex p-0.5 border-0 rounded-[3px] bg-transparent text-inherit cursor-pointer hover:bg-accent"
								aria-label={`Remove @${m}`}
								title={`Remove @${m}`}
								onClick={() => removeMention(p, m)}
							>
								<XIcon aria-hidden="true" />
							</button>
						</span>
					))}
				</div>
			)}
			{dragging && (
				<div
					className="absolute inset-2 z-20 flex items-center justify-center border-2 border-dashed border-[color-mix(in_srgb,var(--ds-primary)_60%,transparent)] rounded-2xl bg-[color-mix(in_srgb,var(--ds-primary)_3.5%,var(--ds-surface))] pointer-events-none in-[.m-composer]:inset-1"
					aria-hidden="true"
				>
					<span className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-[var(--ds-border)] rounded-full bg-[var(--ds-surface)] shadow-[var(--ds-shadow-sm)] text-[var(--ds-text)] text-[13px] font-medium [&>svg]:size-3.5">
						<PaperclipIcon />
						Drop files to attach
					</span>
				</div>
			)}
			{menu}
			{zoom?.preview && (
				<div
					className="fixed inset-0 z-[1000] flex items-center justify-center p-8 bg-black/75 cursor-zoom-out [&_img]:max-w-full [&_img]:max-h-full [&_img]:rounded-lg [&_img]:object-contain"
					role="dialog"
					aria-label={zoom.name}
					onClick={() => setZoom(null)}
					onKeyDown={(e) => e.key === "Escape" && setZoom(null)}
				>
					<img src={zoom.preview} alt={zoom.name} />
					<button
						type="button"
						className="absolute top-[max(16px,var(--sat))] right-4 flex p-2 border-0 rounded-full bg-white/15 text-white"
						aria-label="Close preview"
						title="Close preview"
						// biome-ignore lint/a11y/noAutofocus: the preview is a dialog
						autoFocus
						onClick={() => setZoom(null)}
					>
						<XIcon />
					</button>
				</div>
			)}
		</>
	);
}
export const ComposerTop = observer(ComposerTopImpl);

function Tile({
	f,
	onRemove,
	onRetry,
	onZoom,
}: {
	f: DraftFile;
	onRemove: () => void;
	onRetry: () => void;
	onZoom: () => void;
}) {
	const busy = f.state === "preparing" || f.state === "uploading";
	const status =
		f.state === "preparing"
			? "Preparing"
			: f.state === "uploading"
				? `${Math.round(f.progress * 100)}%`
				: null;
	return (
		<div
			className={`att-tile${f.image ? "" : " is-file"}`}
			data-state={f.state}
			data-testid="attachment"
			title={f.error ?? f.name}
		>
			{f.image && f.preview ? (
				<button
					type="button"
					className="block size-full p-0 border-0 bg-transparent cursor-zoom-in [&_img]:size-full [&_img]:object-cover"
					aria-label={`Preview ${f.name}`}
					onClick={onZoom}
				>
					<img src={f.preview} alt="" />
				</button>
			) : (
				<span className="grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_auto] gap-x-2 items-center h-full py-1 pl-2.5 pr-7 text-[12px] [&_svg]:row-span-2 [&_svg]:size-[18px] [&_svg]:text-muted-foreground">
					<FileIcon aria-hidden="true" />
					<span className="truncate text-foreground font-medium">{f.name}</span>
					<span className="text-muted-foreground text-[11px] tabular-nums">
						{humanSize(f.size)}
					</span>
				</span>
			)}
			{(busy || (f.state === "failed" && !f.file)) && (
				<span
					className="absolute inset-x-0 bottom-0 px-1 py-[1px] bg-[color-mix(in_srgb,var(--ds-bg)_85%,transparent)] text-[var(--ds-text-2)] text-[10px] text-center tabular-nums"
					role="status"
				>
					{busy ? status : "Choose again"}
				</span>
			)}
			{f.state === "failed" && f.file && (
				<button
					type="button"
					className="absolute inset-0 flex items-center justify-center border-0 bg-black/45 text-white cursor-pointer [&_svg]:size-[18px]"
					title={f.error ?? "Upload failed"}
					aria-label={`Retry ${f.name}: ${f.error ?? "upload failed"}`}
					onClick={onRetry}
				>
					<RotateCwIcon aria-hidden="true" />
				</button>
			)}
			<button
				type="button"
				className="att-x absolute top-[3px] right-[3px] flex items-center justify-center size-[18px] p-0 border-0 rounded-full bg-black/60 text-white cursor-pointer [&_svg]:size-[11px] in-[.is-file]:top-1/2 in-[.is-file]:-translate-y-1/2 in-[.is-file]:right-1.5 in-[.is-file]:bg-[var(--ds-control)] in-[.is-file]:text-[var(--ds-text-2)]"
				aria-label={`Remove ${f.name}`}
				title={`Remove ${f.name}`}
				onClick={onRemove}
			>
				<XIcon aria-hidden="true" />
			</button>
		</div>
	);
}

/** Files dropped on the composer, and images or long text pasted into it. */
function useDropAndPaste(
	p: ComposerSlotProps,
	agent: string | null,
	setDragging: (v: boolean) => void,
) {
	const latest = useRef({ draft: p.draft, agent });
	latest.current = { draft: p.draft, agent };
	useEffect(() => {
		const ta = p.textarea.current;
		const zone = ta?.closest<HTMLElement>(".composer");
		if (!ta || !zone || !agent) return;
		const add = (list: File[]) => {
			const { draft, agent } = latest.current;
			if (agent && list.length) void attachFiles(draft, agent, list);
		};
		let depth = 0;
		const hasFiles = (e: DragEvent) =>
			[...(e.dataTransfer?.types ?? [])].includes("Files");
		const enter = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			depth++;
			setDragging(true);
		};
		const over = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
		};
		const leave = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			depth = Math.max(0, depth - 1);
			if (!depth) setDragging(false);
		};
		const drop = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			depth = 0;
			setDragging(false);
			add([...(e.dataTransfer?.files ?? [])]);
		};
		const paste = (e: ClipboardEvent) => {
			const data = e.clipboardData;
			if (!data) return;
			const text = data.getData("text/plain");
			// Text wins: Excel, Numbers and Word copy an image of the cells too.
			if (text) {
				if (text.length < LARGE_PASTE) return;
				e.preventDefault();
				const name = `Pasted text ${new Date().toTimeString().slice(0, 8).replace(/:/g, ".")}.txt`;
				add([new File([text], name, { type: "text/plain" })]);
				void toast(`Large paste attached as ${name}`);
				return;
			}
			const images = [...data.files].filter((f) => f.type.startsWith("image/"));
			if (!images.length) return;
			e.preventDefault();
			add(images);
		};
		zone.addEventListener("dragenter", enter);
		zone.addEventListener("dragover", over);
		zone.addEventListener("dragleave", leave);
		zone.addEventListener("drop", drop);
		ta.addEventListener("paste", paste);
		// Drops and pastes are taken from here on (tests wait for this).
		zone.dataset.attach = "ready";
		return () => {
			delete zone.dataset.attach;
			zone.removeEventListener("dragenter", enter);
			zone.removeEventListener("dragover", over);
			zone.removeEventListener("dragleave", leave);
			zone.removeEventListener("drop", drop);
			ta.removeEventListener("paste", paste);
		};
	}, [p.textarea, agent, setDragging]);
}

// ---------------------------------------------------------------- @ menu

const baseName = (path: string) => {
	const p = path.replace(/\/$/, "");
	return p.slice(p.lastIndexOf("/") + 1) || p;
};
const dirName = (path: string) => {
	const p = path.replace(/\/$/, "");
	const i = p.lastIndexOf("/");
	return i > 0 ? p.slice(0, i) : "";
};

/** The `@word` the caret is in, or null. */
function tokenAt(ta: HTMLTextAreaElement): { start: number; q: string } | null {
	if (ta.selectionStart !== ta.selectionEnd) return null;
	const before = ta.value.slice(0, ta.selectionStart);
	const m = /(^|\s)@([^\s@]*)$/.exec(before);
	if (!m) return null;
	return { start: before.length - m[2]!.length - 1, q: m[2]! };
}

function removeMention(p: ComposerSlotProps, path: string) {
	const ta = p.textarea.current;
	if (ta) {
		const at = ta.value.indexOf(`@${path}`);
		if (at >= 0) {
			const end = at + path.length + 1;
			setInputValue(ta, "", at, ta.value[end] === " " ? end + 1 : end, {
				focus: true,
			});
		}
	}
	p.draft.mentions.value = p.draft.mentions.value.filter((m) => m !== path);
}

const MENU_ID = "composer-mentions";

/**
 * The `@` menu, docked above the composer: its element (or null), and the
 * field's text (for the chips of picked paths).
 */
function useMentions(
	p: ComposerSlotProps,
	agent: string | null,
): [ReactNode, string] {
	const [text, setText] = useState("");
	const [items, setItems] = useState<FileHit[]>([]);
	const [loading, setLoading] = useState(false);
	const [reason, setReason] = useState<string | null>(null);
	const [truncated, setTruncated] = useState(false);

	const { open, active, setActive, listRef, pick } = useComposerAutocomplete<
		{ start: number; q: string },
		FileHit
	>({
		textarea: p.textarea,
		enabled: Boolean(agent),
		menuId: MENU_ID,
		detect: tokenAt,
		tokenChanged: (t, dismissed) => t?.start !== dismissed,
		tokenEqual: (a, b) => a.start === b.start && a.q === b.q,
		dismissKey: (t) => t.start,
		items,
		onTextChange: setText,
		deps: [p.draft],
		onPick: (h, o, ta) => {
			const path = h.kind === "dir" ? `${h.path}/` : h.path;
			// A folder keeps the menu open on what it holds.
			setInputValue(
				ta,
				`@${path}${h.kind === "dir" ? "" : " "}`,
				o.start,
				ta.selectionStart,
				{ focus: true },
			);
			if (!p.draft.mentions.value.includes(path))
				p.draft.mentions.value = [...p.draft.mentions.value, path];
			return { keepOpen: h.kind === "dir" };
		},
		onExtraKeyDown: (e, ta) => {
			// A picked `@path` deletes like one character.
			if (e.key === "Backspace" && ta.selectionStart === ta.selectionEnd) {
				const before = ta.value.slice(0, ta.selectionStart);
				for (const m of p.draft.mentions.value) {
					const token = `@${m}`;
					const tail = before.endsWith(`${token} `)
						? `${token} `
						: before.endsWith(token)
							? token
							: null;
					if (!tail) continue;
					const at = before.length - tail.length;
					if (at > 0 && !/\s/.test(before[at - 1]!)) continue;
					e.preventDefault();
					setInputValue(ta, "", at, ta.selectionStart, { focus: true });
					return true;
				}
			}
			return false;
		},
	});

	// Search as the query changes (debounced, the last one wins).
	const q = open?.q ?? null;
	useEffect(() => {
		if (q === null || !agent) return;
		const ac = new AbortController();
		setLoading(true);
		const t = setTimeout(() => {
			api.files(agent, q, ac.signal).then(
				(r) => {
					setItems(r.items);
					setReason(r.available ? null : (r.reason ?? null));
					setTruncated(r.truncated === true);
					setActive(0);
					setLoading(false);
				},
				(e: unknown) => {
					if ((e as Error).name === "AbortError") return;
					setItems([]);
					setReason(errorText(e, "Upload failed"));
					setLoading(false);
				},
			);
		}, 120);
		return () => {
			clearTimeout(t);
			ac.abort();
		};
	}, [q, agent, setActive]);

	if (!open || !agent) return [null, text];
	const empty =
		reason === "workspace_missing"
			? "The workspace folder is no longer on this machine."
			: reason === "not_git"
				? "No git repository in this agent's folder."
				: reason === "unavailable"
					? "Couldn't list the files in this agent's folder."
					: reason === "no_cwd"
						? "This agent has no folder."
						: reason === "unsupported"
							? "That machine runs an older Pulsar."
							: (reason ?? "No matching files or folders.");
	// Docked above the whole composer (the field's box clips what overflows it).
	return [
		<ComposerListbox
			key={MENU_ID}
			textarea={p.textarea}
			className="mention-menu"
			menuId={MENU_ID}
			ariaLabel="Files"
			listRef={listRef}
		>
			{loading && !items.length ? (
				<p className="m-0 p-2 text-muted-foreground text-[12px]" role="status">
					Searching files…
				</p>
			) : !items.length ? (
				<p className="m-0 p-2 text-muted-foreground text-[12px]">{empty}</p>
			) : (
				<>
					{items.map((h, i) => (
						<div
							key={h.path}
							id={`${MENU_ID}-${i}`}
							role="option"
							tabIndex={-1}
							aria-selected={i === active}
							className="mention-item"
							// Keep the field's focus and caret.
							onMouseDown={(e) => {
								e.preventDefault();
								pick(h);
							}}
							onMouseEnter={() => setActive(i)}
						>
							{h.kind === "dir" ? (
								<FolderIcon aria-hidden="true" />
							) : (
								<FileTextIcon aria-hidden="true" />
							)}
							<span className="flex-none max-w-[45%] font-medium ds-ellipsis">
								{baseName(h.path)}
							</span>
							<span className="min-w-0 text-[var(--ds-text-3)] ds-ellipsis">
								{dirName(h.path)}
							</span>
						</div>
					))}
					{truncated && (
						<p className="m-0 p-2 text-muted-foreground text-[12px]">
							This folder is large: only its first 200,000 files are searched.
						</p>
					)}
				</>
			)}
		</ComposerListbox>,
		text,
	];
}

// ------------------------------------------------------------------ Stop

function ComposerStopImpl(p: ComposerSlotProps) {
	const agent = p.target.kind === "agent" ? p.target.agent : null;
	const stopping = useStopping(agent?.id ?? "");
	if (!agent || !showsStop(agent, p.hasText, p.draft)) return null;
	const label = stopping ? "Stopping…" : "Stop";
	return (
		<button
			type="button"
			className={p.compact ? "m-send att-stop" : "send-btn att-stop"}
			// Named apart from the header's Stop, which stays "Stop".
			aria-label={stopping ? "Stopping…" : "Stop turn"}
			title={label}
			disabled={stopping}
			onClick={() =>
				p.compact
					? void import("../../mobile/actions.ts").then((m) =>
							m.confirmStop(agent),
						)
					: askStop(agent.id)
			}
		>
			<SquareIcon aria-hidden="true" />
		</button>
	);
}
export const ComposerStop = observer(ComposerStopImpl);
