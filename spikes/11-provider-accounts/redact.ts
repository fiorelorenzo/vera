/** A provider's words, or omp's about them, can quote a token: nothing that long and unbroken is passed on. */
export const redact = (text: string) => text.replace(/[\w.~+/=-]{32,}/g, "…");

/** An error as the page and the log may show it: its first line, redacted and short. */
export const short = (error: unknown) => redact((error instanceof Error ? error.message : String(error)).split("\n")[0]!).slice(0, 300);
