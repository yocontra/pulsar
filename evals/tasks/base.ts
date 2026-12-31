/** Project files that every eval repo starts with. */
export const basePackageJson = (name: string) =>
	JSON.stringify(
		{
			name,
			version: "0.1.0",
			type: "module",
			scripts: { typecheck: "tsc --noEmit" },
		},
		null,
		2,
	);

export const BASE_TSCONFIG = JSON.stringify(
	{
		compilerOptions: {
			target: "ES2023",
			module: "ESNext",
			moduleResolution: "Bundler",
			strict: true,
			noUncheckedIndexedAccess: true,
			allowImportingTsExtensions: true,
			noEmit: true,
			skipLibCheck: true,
		},
		include: ["src/**/*.ts"],
	},
	null,
	2,
);
