// The two Drive calls the `drive-find-contract` scenario scripts (`double/fixtures/drive-find-contract.json`), as arguments to `drive-tools.mjs`: what the `drive` double in
// `double/aimock.json` answers is what the Drive reads answer for these over the invented archive, and `drive-double.test.mjs` keeps the two equal.
import { ANNA } from "./drive-archive.fixture.mjs";

export const DRIVE_DOUBLE = {
  search: { user_google_email: ANNA, query: `fullText contains '"contratto di fornitura"' and fullText contains '2025'`, corpora: "allDrives" },
  read: { user_google_email: ANNA, file_id: "f-acme-2025" },
};
