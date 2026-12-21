// The Drive calls the `drive-find-contract` and `drive-scan-download` scenarios script (`double/fixtures/drive-find-contract.json`, `drive-scan.json`), as arguments to
// `drive-tools.mjs`: what the `drive` double in `double/aimock.json` answers is what the Drive reads answer for these over the invented archive, and `drive-double.test.mjs`
// keeps the two equal.
import { ANNA } from "./drive-archive.fixture.mjs";

export const DRIVE_DOUBLE = {
  search: { user_google_email: ANNA, query: `fullText contains '"contratto di fornitura"' and fullText contains '2025'`, corpora: "allDrives" },
  read: { user_google_email: ANNA, file_id: "f-acme-2025" },
  download: { user_google_email: ANNA, file_id: "f-borea-2025" },
};

/**
 * How the double answers the download: the link is on the tenant's public address (`double/tenant.det.yaml`'s `domain`, the `fileLinkOrigin` of the `drive` server), as the
 * per-person `gws` writes it, under the one id the double's `attachments` serves (`double/aimock.json`).
 */
export const DRIVE_DOUBLE_LINKS = { linkOrigin: "https://double.invalid", newId: () => "5c1f0e7a-3b2d-4c68-9a4e-7d8b6f1a2c30" };
