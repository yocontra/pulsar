import { CornerDownLeftIcon } from "lucide-react";
import {
	type ComponentProps,
	type DragEvent,
	type HTMLAttributes,
	useRef,
} from "react";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupTextarea,
} from "@/ds/ui/input-group";
import { Spinner } from "@/ds/ui/spinner";
import { cn } from "@/lib/utils";

type PromptInputProps = Omit<ComponentProps<"form">, "onSubmit"> & {
	keepTextOnSubmit?: boolean;
	onSubmit: (text: string) => void;
};

function keepFileDropInForm(event: DragEvent<HTMLFormElement>) {
	if (event.dataTransfer.types.includes("Files")) event.preventDefault();
}

export function PromptInput({
	children,
	className,
	keepTextOnSubmit,
	onSubmit,
	...props
}: PromptInputProps) {
	return (
		<form
			className={cn("w-full", className)}
			onDragOver={keepFileDropInForm}
			onDrop={keepFileDropInForm}
			onSubmit={(event) => {
				event.preventDefault();
				const form = event.currentTarget;
				const text = new FormData(form).get("message");
				if (!keepTextOnSubmit) form.reset();
				onSubmit(typeof text === "string" ? text : "");
			}}
			{...props}
		>
			<InputGroup className="overflow-hidden [.ld-composer_&]:overflow-visible [.m-prompt>&]:overflow-visible [.m-prompt>&]:h-auto [.m-prompt>&]:items-end [.m-prompt>&]:border-0 [.m-prompt>&]:rounded-none [.m-prompt>&]:bg-transparent [.m-prompt>&]:shadow-none [.m-prompt>&]:p-0 [.m-prompt>&]:has-[[data-slot=input-group-control]:focus-visible]:border-0 [.m-prompt>&]:has-[[data-slot=input-group-control]:focus-visible]:ring-0">
				{children}
			</InputGroup>
		</form>
	);
}

export type PromptInputBodyProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputBody = ({
	className,
	...props
}: PromptInputBodyProps) => (
	<div className={cn("contents", className)} {...props} />
);

export function PromptInputTextarea({
	className,
	onKeyDown,
	...props
}: ComponentProps<typeof InputGroupTextarea>) {
	const composing = useRef(false);
	return (
		<InputGroupTextarea
			name="message"
			className={cn(
				"field-sizing-content max-h-48 min-h-16 [.m-prompt_&]:min-h-9",
				className,
			)}
			onCompositionStart={() => {
				composing.current = true;
			}}
			onCompositionEnd={() => {
				composing.current = false;
			}}
			onKeyDown={(event) => {
				onKeyDown?.(event);
				if (
					event.defaultPrevented ||
					composing.current ||
					event.nativeEvent.isComposing ||
					event.key !== "Enter" ||
					!(event.metaKey || event.ctrlKey)
				)
					return;
				event.preventDefault();
				const form = event.currentTarget.form;
				if (
					form?.querySelector<HTMLButtonElement>('button[type="submit"]')
						?.disabled
				)
					return;
				form?.requestSubmit();
			}}
			{...props}
		/>
	);
}

export type PromptInputFooterProps = Omit<
	ComponentProps<typeof InputGroupAddon>,
	"align"
>;

export const PromptInputFooter = ({
	className,
	...props
}: PromptInputFooterProps) => (
	<InputGroupAddon
		align="block-end"
		className={cn("justify-between gap-1", className)}
		{...props}
	/>
);

export type PromptInputToolsProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTools = ({
	className,
	...props
}: PromptInputToolsProps) => (
	<div
		className={cn("flex min-w-0 items-center gap-1", className)}
		{...props}
	/>
);

export function PromptInputSubmit({
	children,
	pending = false,
	...props
}: ComponentProps<typeof InputGroupButton> & { pending?: boolean }) {
	return (
		<InputGroupButton variant="default" size="icon-sm" type="submit" {...props}>
			{children ??
				(pending ? <Spinner /> : <CornerDownLeftIcon className="size-4" />)}
		</InputGroupButton>
	);
}
