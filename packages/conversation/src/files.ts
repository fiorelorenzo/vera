import type { FileRef } from "@vera/client";
import { createContext, useContext } from "react";

/** What can be done with the files of the conversation on the screen. */
export type Files = {
	/** The bytes of one, from the device or the server. */
	content(file: FileRef): Promise<ArrayBuffer>;
	/** Writes a copy in the downloads, and gives its name there. */
	save(file: FileRef): Promise<string>;
	show(file: FileRef): Promise<void>;
	/** With the system's program for it: a PDF. */
	open(file: FileRef): Promise<void>;
	/** Where a window can give a file to another by dragging it. */
	drag?: ((file: FileRef) => Promise<void>) | undefined;
};

export const FilesContext = createContext<Files | null>(null);

export const useFiles = (): Files | null => useContext(FilesContext);

export const isPicture = (file: FileRef) => file.media !== "pdf" && file.media !== "other";

/** An address the page draws a picture from, for the bytes of one. The caller lets it go. */
export const address = (content: ArrayBuffer, file: FileRef) =>
	URL.createObjectURL(new Blob([content], { type: `image/${file.media}` }));
