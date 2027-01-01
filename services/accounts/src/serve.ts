/** The service itself, in the home `main.ts` made for it. */
import { serve } from "./service";

const most = Number(process.env.VERA_ACCOUNTS_PROCESSES);
const server = await serve({
	secret: process.env.VERA_ACCOUNTS_SECRET!,
	port: Number(process.env.VERA_ACCOUNTS_PORT),
	...(most > 0 && { places: { most } }),
});
process.stdout.write(`listening on http://127.0.0.1:${server.port}\n`);
