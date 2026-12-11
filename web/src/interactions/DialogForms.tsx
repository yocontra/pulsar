import { ScanFaceIcon } from "lucide-react";
import { useState } from "react";
import { faceIdLabel, useAsksFaceId } from "../approval/faceid.ts";
import { btn } from "./buttons.ts";
import type { InteractionRendererProps, PromptOf } from "./types.ts";

export function ConfirmForm({
	approval,
	prompt,
	mobile,
	disabled,
	submit,
}: InteractionRendererProps<PromptOf<"confirm">>) {
	const asks = useAsksFaceId(approval);
	const { mode, url } = approval.input;
	const link =
		mode === "url" && typeof url === "string" && URL.canParse(url)
			? new URL(url)
			: null;
	return (
		<div className="ix-confirm">
			<p className="m-0 font-semibold">{prompt.title}</p>
			{prompt.message && (
				<p className="m-0 text-[var(--fg-2)] whitespace-pre-wrap">
					{prompt.message}
				</p>
			)}
			{link?.protocol === "https:" && !link.username && !link.password && (
				<p className="break-all">
					<a
						href={link.href}
						target="_blank"
						rel="noopener noreferrer"
						className="underline"
					>
						Open {link.host}
					</a>
					. Return here to confirm.
				</p>
			)}
			<div className="ix-actions">
				<button
					type="button"
					className={btn(mobile, "secondary")}
					disabled={disabled}
					onClick={() => submit({ kind: "confirm", confirmed: false })}
				>
					No
				</button>
				<button
					type="button"
					className={btn(mobile, "primary")}
					disabled={disabled}
					aria-label={faceIdLabel("Yes", asks)}
					onClick={() => submit({ kind: "confirm", confirmed: true })}
				>
					{mobile && asks && <ScanFaceIcon className="size-5 faceid-mark" />}{" "}
					Yes
				</button>
			</div>
		</div>
	);
}

export function SelectForm({
	approval,
	prompt,
	mobile,
	disabled,
	submit,
}: InteractionRendererProps<PromptOf<"select">>) {
	const choices = approval.input.acpPermissionOptions;
	return (
		<div className="ix-select">
			<p className="m-0 font-semibold">{prompt.title}</p>
			<div
				className="flex flex-col gap-1.5 mt-1.5"
				role="group"
				aria-label={prompt.title}
			>
				{prompt.options.map((o, index) => (
					<button
						key={o.label}
						type="button"
						className={`ix-choice${mobile ? " mobile" : ""}`}
						disabled={
							disabled ||
							(!!approval.guardrail &&
								Array.isArray(choices) &&
								choices[index]?.kind === "allow_always")
						}
						onClick={() => submit({ kind: "select", value: o.label })}
					>
						<span className="font-medium [overflow-wrap:anywhere]">
							{o.label}
						</span>
						{o.description && (
							<span className="text-[var(--fg-2)] text-[0.9em] [overflow-wrap:anywhere]">
								{o.description}
							</span>
						)}
					</button>
				))}
			</div>
			{!(
				Array.isArray(choices) &&
				choices.some((option) => option?.decision !== undefined)
			) && (
				<div className="ix-actions">
					<button
						type="button"
						className={btn(mobile, "secondary")}
						disabled={disabled}
						onClick={() => submit({ kind: "cancel" })}
					>
						Dismiss
					</button>
				</div>
			)}
		</div>
	);
}

export function InputForm({
	approval,
	prompt,
	mobile,
	disabled,
	submit,
}: InteractionRendererProps<PromptOf<"input">>) {
	const asks = useAsksFaceId(approval);
	const [value, setValue] = useState(prompt.prefill ?? "");
	return (
		<form
			className="flex flex-col gap-2 min-w-0"
			onSubmit={(e) => {
				e.preventDefault();
				submit({ kind: "input", value });
			}}
		>
			<label className="m-0 font-semibold" htmlFor="ix-input-field">
				{prompt.title}
			</label>
			{prompt.multiline ? (
				<textarea
					id="ix-input-field"
					className="ix-text"
					rows={6}
					placeholder={prompt.placeholder}
					value={value}
					disabled={disabled}
					onChange={(e) => setValue(e.target.value)}
				/>
			) : (
				<input
					id="ix-input-field"
					className="ix-text"
					type={prompt.secret ? "password" : "text"}
					autoComplete="off"
					placeholder={prompt.placeholder}
					value={value}
					disabled={disabled}
					onChange={(e) => setValue(e.target.value)}
				/>
			)}
			<div className="ix-actions">
				<button
					type="button"
					className={btn(mobile, "secondary")}
					disabled={disabled}
					onClick={() => submit({ kind: "cancel" })}
				>
					Dismiss
				</button>
				<button
					type="submit"
					className={btn(mobile, "primary")}
					disabled={disabled}
					aria-label={faceIdLabel("Send", asks)}
				>
					{mobile && asks && <ScanFaceIcon className="size-5 faceid-mark" />}{" "}
					Send
				</button>
			</div>
		</form>
	);
}
