// Entrypoint for the Dec 17 acceleration paper bot.
// The kit shim speaks the replay protocol; strategy.ts decides.
import { runBot } from "./vendor/makefun-bot.ts";
import { createBot } from "./strategy.ts";

await runBot(createBot());
