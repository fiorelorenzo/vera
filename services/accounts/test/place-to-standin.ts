/** The entry of a account's process in a test: `place-main.ts` with the providers replaced by the stand-ins. */
import { guard } from "../src/guard";

guard(process.env.VERA_DOOR!);
const { probed, reroute } = await import("./standin");
const upstream = probed(reroute(process.env.STANDIN!));
const { servePlace } = await import("../src/place");
servePlace(upstream);
