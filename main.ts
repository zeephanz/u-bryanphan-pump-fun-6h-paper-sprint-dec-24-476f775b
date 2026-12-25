// Proven-coin concentration: pyramid max-cap adds into the few pump.fun coins whose
// reserve, net inflow and price keep proving themselves; exit whole when flow breaks.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
