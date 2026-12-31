/** Follows the light or dark choice of the system. Answers with the way to stop. */
export function followSystemTheme(root: HTMLElement): () => void {
	const dark = matchMedia("(prefers-color-scheme: dark)");
	const show = () => {
		root.dataset.theme = dark.matches ? "dark" : "light";
	};
	show();
	dark.addEventListener("change", show);
	return () => dark.removeEventListener("change", show);
}
