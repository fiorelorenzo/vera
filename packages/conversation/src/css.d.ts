declare module "*.module.css" {
	const names: Readonly<Record<string, string>>;
	export default names;
}

/* A file read as its text, which Vite gives to a test. */
declare module "*?raw" {
	const text: string;
	export default text;
}
