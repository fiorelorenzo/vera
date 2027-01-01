/** The entry of the process of one account: the guard first, and only then omp. */
import { guard } from "./guard";

guard(process.env.VERA_DOOR!);
const { servePlace } = await import("./place");
servePlace();
