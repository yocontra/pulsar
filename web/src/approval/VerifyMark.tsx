import { FingerprintIcon, KeyRoundIcon, ScanFaceIcon } from "lucide-react";
import { verifyName } from "./faceid.ts";

/** The glyph of this device's verification step: a face only where Face ID exists. */
export function VerifyMark({
	className = "size-5 faceid-mark",
}: {
	className?: string;
}) {
	const name = verifyName();
	const Icon =
		name === "Face ID"
			? ScanFaceIcon
			: name === "Touch ID"
				? FingerprintIcon
				: KeyRoundIcon;
	return <Icon className={className} aria-hidden="true" />;
}
