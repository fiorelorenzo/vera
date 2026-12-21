// An invented company archive for the Drive tests: one shared drive of client folders with contracts (text PDFs, a Google Doc, scans, a photo), the clutter
// a real archive has (an older contract, a template, a quote, a trashed draft, a run of order forms), and one private file in a person's own My Drive.
// Every name and address here is made up (`example.test`).
import { FOLDER, GOOGLE_DOC, PDF, pdfOf } from "./drive-fake.mjs";

export const ANNA = "anna@example.test";
export const MARCO = "marco@example.test";
export const SHARED_DRIVE = "0AArchiveDrive";

const inDrive = { driveId: SHARED_DRIVE, acl: [], owners: [] };
const folder = (id, name, parent) => ({ id, name, mimeType: FOLDER, parents: [parent ?? SHARED_DRIVE], createdTime: "2023-01-10T09:00:00Z", modifiedTime: "2023-01-10T09:00:00Z", ...inDrive });
const pdf = (id, name, parent, lines, when, extra = {}) => ({ id, name, mimeType: PDF, parents: [parent], bytes: pdfOf(lines), createdTime: when, modifiedTime: when, ...inDrive, ...extra });

const ORDERS = Array.from({ length: 12 }, (_, i) =>
  pdf(`f-order-${i + 1}`, `Ordine ${String(i + 1).padStart(3, "0")} Fornitore ${i + 1}.pdf`, "fld-orders", [`Ordine ${i + 1} a Fornitore ${i + 1}, secondo il contratto quadro. Consegna entro 30 giorni.`], `2025-0${(i % 9) + 1}-15T08:00:00Z`),
);

/** The archive's `{ drives, files }`, as `createDriveFake` takes it. Anna and Marco are both members of the shared drive. */
export const ARCHIVE = {
  drives: [{ id: SHARED_DRIVE, name: "Archivio aziendale", members: [ANNA, MARCO] }],
  files: [
    folder("fld-clients", "Clienti"),
    folder("fld-orders", "Ordini", "fld-clients"),
    folder("fld-acme", "Acme Srl", "fld-clients"),
    folder("fld-acme-contracts", "Contratti", "fld-acme"),
    folder("fld-borea", "Borea SpA", "fld-clients"),
    folder("fld-borea-contracts", "Contratti", "fld-borea"),
    folder("fld-templates", "Modelli"),

    // The contract signed in 2025: a PDF with a text layer, and no year in its name.
    pdf("f-acme-2025", "Acme Srl - Contratto di fornitura.pdf", "fld-acme-contracts", ["Contratto di fornitura tra Acme Srl e il Fornitore", "Firmato a Milano il 14 marzo 2025. Durata 24 mesi, recesso con preavviso di 90 giorni."], "2025-03-14T10:00:00Z"),
    pdf("f-acme-2024", "Acme Srl - Contratto di fornitura (precedente).pdf", "fld-acme-contracts", ["Contratto di fornitura tra Acme Srl e il Fornitore", "Firmato a Milano il 9 maggio 2024. Durata 12 mesi."], "2024-05-09T10:00:00Z"),
    pdf("f-acme-quote", "Acme Srl - Preventivo.pdf", "fld-acme", ["Preventivo per Acme Srl, anno 2025, non ancora accettato."], "2025-02-01T10:00:00Z"),
    pdf("f-acme-draft", "Acme Srl - Contratto bozza.pdf", "fld-acme-contracts", ["Bozza del contratto di fornitura con Acme Srl, 2025, da non usare."], "2025-02-20T10:00:00Z", { trashed: true }),

    // The scans: the 2025 contract has no text layer and nothing Google recognised in it; the 2023 one was recognised.
    pdf("f-borea-2025", "scan0042.pdf", "fld-borea-contracts", [null, null], "2025-06-21T15:30:00Z"),
    pdf("f-borea-2023", "scan0017.pdf", "fld-borea-contracts", [null], "2023-04-03T11:00:00Z", { ocr: "Borea SpA contratto di servizio firmato il 3 aprile 2023" }),
    { id: "f-borea-photo", name: "IMG_2041.jpg", mimeType: "image/jpeg", parents: ["fld-borea-contracts"], bytes: Buffer.from("not really a jpeg, but bytes"), createdTime: "2025-06-22T09:00:00Z", modifiedTime: "2025-06-22T09:00:00Z", ...inDrive },

    // Clutter that matches a content search for the year and the words.
    { id: "f-template", name: "Modello contratto di fornitura", mimeType: GOOGLE_DOC, parents: ["fld-templates"], text: "Modello 2025 di contratto di fornitura. Inserire il nome del cliente e la data di firma.", createdTime: "2025-01-05T09:00:00Z", modifiedTime: "2025-01-05T09:00:00Z", ...inDrive },
    ...ORDERS,

    // A file in Anna's own My Drive that nobody shared.
    { id: "f-private", name: "Appunti trattativa Acme", mimeType: GOOGLE_DOC, parents: ["root-anna"], text: "Trattativa Acme 2025: contratto di fornitura, prezzo minimo riservato.", createdTime: "2025-02-10T09:00:00Z", modifiedTime: "2025-02-11T09:00:00Z", owners: [ANNA], acl: [ANNA] },
  ],
};
