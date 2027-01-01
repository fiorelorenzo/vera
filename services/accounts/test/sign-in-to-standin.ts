/** The entry of a sign-in process in a test: `signin.ts` with the providers replaced by the stand-ins. */
import { signIn } from "../src/signin";
import { reroute } from "./standin";

reroute(process.env.STANDIN!);
await signIn(process.argv[2]!);
