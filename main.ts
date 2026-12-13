// Sharp Flow Sprint entrypoint. The grader runs `node /bot/main.ts`: hello
// arrives first, then one batch per slot, and each reply carries our orders
// for that batch. All strategy logic lives in strategy.ts; the protocol shim
// in vendor/makefun-bot.ts is the kit SDK vendored byte for byte.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
