/** The entry of a sign-in process in a test: `signin-main.ts` with the providers replaced by the stand-ins. */
import { guard } from "../src/guard";

guard(process.env.VERA_DOOR!);
const { reroute } = await import("./standin");
reroute(process.env.STANDIN!);
const { signIn } = await import("../src/signin");
await signIn(process.argv[2]!);
