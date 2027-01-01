/** The entry of the process of one sign-in: the guard first, and only then omp. */
import { guard } from "./guard";

guard(process.env.VERA_DOOR!);
const { signIn } = await import("./signin");
await signIn(process.argv[2]!);
