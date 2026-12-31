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
	ProveCancelled,
	uploadAttachment,
} from "../../api/client.ts";
import type {
	AttachmentFileSpec,
	AttachmentUpload,
	FileHit,
} from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { askStop, useStopping } from "../../data/pending.ts";
import { apiErrorText } from "../../lib/api-error.ts";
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
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";
import "./composer.css";

const MAX_FILES = 10;
const IMAGE_MAX = 10 * 1024 * 1024;
const FILE_MAX = 25 * 1024 * 1024;
const LARGE_PASTE = 32 * 1024;
const MENU_ID = "composer-mentions";

const REASON_EMPTY: Record<string, string> = {
	workspace_missing: "The workspace folder is no longer on this machine.",
	not_git: "No git repository in this agent's folder.",
	unavailable: "Couldn't list the files in this agent's folder.",
	no_cwd: "This agent has no folder.",
	unsupported: "That machine runs an older Pulsar.",
};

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
	const child = p.target.ids[0],
		parent = p.target.forwardAttachmentParent;
	if (!child || !parent || !child.startsWith(`${parent}/sub:`)) return;
	const slash = parent.indexOf("/");
	return slash < 0 ? child : child.slice(slash + 1);
};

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
const sha256 = async (file: Blob) =>
	[
		...new Uint8Array(
			await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
		),
	]
		.map((x) => x.toString(16).padStart(2, "0"))
		.join("");
const nonce = () =>
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

let seq = 0;
const newKey = () => `f${Date.now().toString(36)}${(seq++).toString(36)}`;
const baseName = (path: string) => {
	const p = path.replace(/\/$/, "");
	return p.slice(p.lastIndexOf("/") + 1) || p;
};
const dirName = (path: string) => {
	const p = path.replace(/\/$/, "");
	const i = p.lastIndexOf("/");
	return i > 0 ? p.slice(0, i) : "";
};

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
	const hashed: { f: DraftFile; spec: AttachmentFileSpec }[] = [];
	for (const f of batch) {
		if (!f.file) continue;
		try {
			const spec = {
				name: f.name,
				type: f.file.type,
				size: f.size,
				sha256: await sha256(f.file),
			};
			hashed.push({ f, spec });
		} catch {
			draft.update(f.key, {
				state: "failed",
				error: `'${f.name}' is empty or could not be read.`,
			});
		}
	}
	// Files removed meanwhile need no upload, and no passkey for one.
	const left = hashed.filter(({ f }) =>
		draft.files.peek().some((x) => x.key === f.key),
	);
	if (!left.length) return;
	const ok = left.map(({ f }) => f);
	const manifest = {
		nonce: nonce(),
		files: left.map(({ spec }) => spec),
		...(forwardTo && { forwardTo }),
	};
	let up: AttachmentUpload;
	try {
		up = await api.actPost<AttachmentUpload>(
			"attachments.upload",
			{ agent },
			`/agents/${encodeURIComponent(agent)}/attachments`,
			manifest,
			{ body: { manifest } },
		);
	} catch (e) {
		if (e instanceof ProveCancelled) {
			for (const f of ok) draft.remove(f.key);
			return;
		}
		for (const f of ok)
			draft.update(f.key, {
				state: "failed",
				error: apiErrorText(e, "upload the file"),
			});
		return;
	}
	ok.forEach((f, index) =>
		uploads.set(f.key, {
			agent,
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
	if (!u || !f?.file) {
		uploads.delete(key);
		return;
	}
	const abort = new AbortController();
	draft.update(key, {
		state: "uploading",
		progress: retrying ? f.progress : 0,
		error: null,
		abort,
	});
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
		draft.update(key, { state: "done", progress: 1, saved, abort: null });
	} catch (e) {
		if (gone()) {
			uploads.delete(key);
			return;
		}
		const grantLost =
			e instanceof ApiError && (e.code === "gone" || e.code === "not_found");
		if (grantLost) uploads.delete(key);
		draft.update(key, {
			state: "failed",
			error: apiErrorText(e, "upload the file"),
			abort: null,
		});
		return grantLost;
	}
}

async function retry(
	draft: ComposerDraft,
	agent: string,
	key: string,
	forwardTo?: string,
) {
	const u = uploads.get(key);
	if (
		u &&
		(u.resumable || u.expiresAt > Date.now() + 10_000) &&
		!(await putFile(draft, key, true))
	)
		return;
	uploads.delete(key);
	const f = draft.files.value.find((x) => x.key === key);
	if (!f) return;
	draft.update(key, { state: "preparing", error: null, progress: 0 });
	await uploadBatch(draft, agent, [f], forwardTo);
}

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

function ComposerTopImpl(p: ComposerSlotProps) {
	const agent = agentOf(p);
	const files = p.draft.files.value;
	const mentions = p.draft.mentions.value;
	const [dragging, setDragging] = useState(false);
	const [zoom, setZoom] = useState<DraftFile | null>(null);
	useDropAndPaste(p, p.viaParent ? null : agent, setDragging);
	const [menu, text] = useMentions(p, p.viaParent ? null : agent);
	if (!agent && !files.length) return null;
	const shownMentions = mentions.filter((m) => mentionAt(text, m) >= 0);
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
							onRetry={() =>
								agent && void retry(p.draft, agent, f.key, forwardedChildOf(p))
							}
							onZoom={() => setZoom(f)}
						/>
					))}
					{p.viaParent && files.length > 0 && (
						<small className="basis-full text-[var(--ds-text-3)]">
							The child must open each forwarded path and may need your
							approval.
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
							className="inline-flex items-center gap-1 h-6 pl-1.5 pr-1 rounded-[4px] bg-[var(--ds-primary-soft)] text-[var(--ds-link)] text-[length:var(--ds-text-caption)] font-medium self-center [&_svg]:size-[1em]"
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
					<span className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-[var(--ds-border)] rounded-full bg-[var(--ds-surface)] shadow-[var(--ds-shadow-sm)] text-[var(--ds-text)] text-[length:var(--ds-text-secondary)] font-medium [&>svg]:size-3.5">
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
				<span className="grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_auto] gap-x-2 items-center h-full py-1 pl-2.5 pr-7 text-[length:var(--ds-text-caption)] [&_svg]:row-span-2 [&_svg]:size-[18px] [&_svg]:text-muted-foreground">
					<FileIcon aria-hidden="true" />
					<span className="truncate text-foreground font-medium">{f.name}</span>
					<span className="text-muted-foreground text-[length:var(--ds-text-caption)] tabular-nums">
						{humanSize(f.size)}
					</span>
				</span>
			)}
			{(busy || (f.state === "failed" && !f.file)) && (
				<span
					className="absolute inset-x-0 bottom-0 px-1 py-[1px] bg-[color-mix(in_srgb,var(--ds-bg)_85%,transparent)] text-[var(--ds-text-2)] text-[length:var(--ds-text-caption)] text-center tabular-nums"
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

function useDropAndPaste(
	p: ComposerSlotProps,
	agent: string | null,
	setDragging: (v: boolean) => void,
) {
	const latest = useRef({ draft: p.draft, agent });
	latest.current = { draft: p.draft, agent };
	useEffect(() => {
		const ta = p.textarea.current,
			zone = ta?.closest<HTMLElement>(".composer");
		if (!ta || !zone || !agent) return;
		const add = (list: File[]) =>
			latest.current.agent &&
			list.length &&
			void attachFiles(latest.current.draft, latest.current.agent, list);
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
			// WebKit can include a URL or caption with a photo, or expose it
			// only as a file item. Read synchronously while the paste is active.
			const images = Array.from(data.files ?? []).filter((f) =>
				f.type.startsWith("image/"),
			);
			if (!images.length) {
				for (const item of Array.from(data.items ?? [])) {
					if (item.kind !== "file") continue;
					const file = item.getAsFile();
					if (file?.type.startsWith("image/")) images.push(file);
				}
			}
			if (images.length) {
				e.preventDefault();
				add(images);
				return;
			}
			const text = data.getData("text/plain");
			if (text) {
				if (text.length < LARGE_PASTE) return;
				e.preventDefault();
				const name = `Pasted text ${new Date().toTimeString().slice(0, 8).replace(/:/g, ".")}.txt`;
				add([new File([text], name, { type: "text/plain" })]);
				void toast(`Large paste attached as ${name}`);
				return;
			}
		};
		const zEvs = {
			dragenter: enter,
			dragover: over,
			dragleave: leave,
			drop,
		} as const;
		for (const [k, fn] of Object.entries(zEvs))
			zone.addEventListener(k, fn as EventListener);
		ta.addEventListener("paste", paste);
		zone.dataset.attach = "ready";
		return () => {
			delete zone.dataset.attach;
			for (const [k, fn] of Object.entries(zEvs))
				zone.removeEventListener(k, fn as EventListener);
			ta.removeEventListener("paste", paste);
		};
	}, [p.textarea, agent, setDragging]);
}

function tokenAt(ta: HTMLTextAreaElement): { start: number; q: string } | null {
	if (ta.selectionStart !== ta.selectionEnd) return null;
	const before = ta.value.slice(0, ta.selectionStart);
	const m = /(^|\s)@([^\s@]*)$/.exec(before);
	return m ? { start: before.length - m[2]!.length - 1, q: m[2]! } : null;
}

/** Where the text mentions this whole path, or -1. A longer path that starts
 * with it is a different mention. */
function mentionAt(text: string, path: string): number {
	const token = `@${path}`;
	for (
		let at = text.indexOf(token);
		at >= 0;
		at = text.indexOf(token, at + 1)
	) {
		const after = text.slice(at + token.length);
		if (
			(!at || /\s/.test(text[at - 1]!)) &&
			/^[.,;:!?)\]}"']*(?:\s|$)/.test(after)
		)
			return at;
	}
	return -1;
}

function removeMention(p: ComposerSlotProps, path: string) {
	const ta = p.textarea.current;
	if (ta) {
		const at = mentionAt(ta.value, path);
		if (at >= 0) {
			const end = at + path.length + 1;
			setInputValue(ta, "", at, ta.value[end] === " " ? end + 1 : end, {
				focus: true,
			});
		}
	}
	p.draft.mentions.value = p.draft.mentions.value.filter((m) => m !== path);
}

function useMentions(
	p: ComposerSlotProps,
	agent: string | null,
): [ReactNode, string] {
	const [text, setText] = useState("");
	const [items, setItems] = useState<FileHit[]>([]);
	const [loading, setLoading] = useState(false);
	const [reason, setReason] = useState<string | null>(null);
	const [truncated, setTruncated] = useState(false);

	// The query that the shown files belong to.
	const found = useRef<string | null>(null);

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
			// Enter before the search ends: the row is for the query before.
			if (found.current !== o.q) return { keepOpen: true };
			const path = h.kind === "dir" ? `${h.path}/` : h.path;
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

	const q = open?.q ?? null;
	useEffect(() => {
		found.current = null;
		if (q === null || !agent) return;
		const ac = new AbortController();
		setLoading(true);
		const t = setTimeout(() => {
			api.files(agent, q, ac.signal).then(
				(r) => {
					found.current = q;
					setItems(r.items);
					setReason(r.available ? null : (r.reason ?? null));
					setTruncated(r.truncated === true);
					setActive(0);
					setLoading(false);
				},
				(e: unknown) => {
					if ((e as Error).name === "AbortError") return;
					setItems([]);
					setReason(apiErrorText(e, "search the files"));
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
		(reason && REASON_EMPTY[reason]) ??
		reason ??
		"No matching files or folders.";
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
				<p
					className="m-0 p-2 text-muted-foreground text-[length:var(--ds-text-caption)]"
					role="status"
				>
					Searching files…
				</p>
			) : !items.length ? (
				<p className="m-0 p-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
					{empty}
				</p>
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
							onMouseDown={(e) => {
								e.preventDefault();
								// A click names its row, also while a search runs.
								found.current = open.q;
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
						<p className="m-0 p-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
							This folder is large: only its first 200,000 files are searched.
						</p>
					)}
				</>
			)}
		</ComposerListbox>,
		text,
	];
}

function ComposerStopImpl(p: ComposerSlotProps) {
	const agent = p.target.kind === "agent" ? p.target.agent : null;
	const stopping = useStopping(agent?.id ?? "");
	if (!agent || !showsStop(agent, p.hasText, p.draft)) return null;
	const label = stopping ? "Stopping…" : "Stop";
	return (
		<button
			type="button"
			className={p.compact ? "m-send att-stop" : "send-btn att-stop"}
			aria-label={stopping ? "Stopping…" : "Stop turn"}
			title={label}
			disabled={stopping}
			onClick={() =>
				p.compact
					? void import("../../components/confirm-stop.ts").then((m) =>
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
