// Every `/v1/` route of the workspace service, in the one place the server and its test both take them from: a browser mount's save (`save.mjs`), then the head's read of a file for another
// tool's call (`file-http.mjs`). Chained, because `serveMcp` takes one handler and a second `http:` key would replace the first unseen (`http-chain.mjs`).
import { chainHttp } from "./http-chain.mjs";
import { createFileRoutes } from "./file-http.mjs";
import { createSaveHandler } from "./save.mjs";

export const createRoutes = ({ workspace, authorize, tenant }) => chainHttp(createSaveHandler({ workspace, authorize, tenant }), createFileRoutes({ workspace, authorize }));
