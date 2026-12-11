// Virtual module supplied by the OMP extension loader.
declare module "@oh-my-pi/pi-coding-agent" {
	export const settings: {
		rawValue?(setting: {
			id: string;
			segments: string[];
			definition: object;
		}): unknown;
		get?(id: string): unknown;
	};
}
