// Every `/v1/` route of the workspace service, in the one place the server and its test both take them from: a browser mount's save (`save.mjs`), the head's put of a chat file (`put.mjs`) and read of a file for another
// tool's call (`file-http.mjs`), then the person's own view for the Files page (`person-http.mjs`) and the run of a project's check the code reader asks for (`check.mjs`). Chained, because `serveMcp` takes one handler and a second `http:` key would replace the first unseen (`http-chain.mjs`).
import { chainHttp } from "./http-chain.mjs";
import { createFileRoutes } from "./file-http.mjs";
import { createPersonRoutes } from "./person-http.mjs";
import { createSaveHandler } from "./save.mjs";
import { createPutHandler } from "./put.mjs";

/** `authorizeFiles` is the Files page's door (`/v1/person/*`): the one that takes somebody outside the installation too. */
export const createRoutes = ({ workspace, authorize, authorizeFiles, tenant, maxBytes, check = null }) =>
  chainHttp(
    ...(check ? [check] : []),
    createSaveHandler({ workspace, authorize, tenant, ...(maxBytes ? { maxBytes } : {}) }),
    createPutHandler({ workspace, authorize, tenant, ...(maxBytes ? { maxBytes } : {}) }),
    createFileRoutes({ workspace, authorize }),
    createPersonRoutes({ workspace, authorize: authorizeFiles, tenant, ...(maxBytes ? { maxBytes } : {}) }),
  );
