/** The entry of a person's process in a test: `person-main.ts` with the providers replaced by the stand-ins. */
import { guard } from "../src/guard";

guard(process.env.VERA_DOOR!);
const { probed, reroute } = await import("./standin");
const upstream = probed(reroute(process.env.STANDIN!));
const { servePerson } = await import("../src/person");
servePerson(upstream);
