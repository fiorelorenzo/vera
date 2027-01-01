/** The entry of the process of one person: the guard first, and only then omp. */
import { guard } from "./guard";

guard(process.env.VERA_DOOR!);
const { servePerson } = await import("./person");
servePerson();
