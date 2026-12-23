/** True in the phone shell (`<html data-platform="phone">`, set by PhoneApp). */
export const isPhoneShell = () =>
	globalThis.document?.documentElement.dataset.platform === "phone";
