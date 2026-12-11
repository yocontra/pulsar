/// <reference types="astro/client" />

declare module "virtual:ionic-css/*" {
	const css: Record<string, string>;
	export default css;
}

declare module "@ionic/core/components/ion-icon.js" {
	export function defineCustomElement(): void;
}
