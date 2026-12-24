# Velocity Crowd Rider

Deterministic pump.fun paper-trading bot for make.fun pumpfun-replay: buys only mature-depth coins (18-90 SOL real reserve) near their peak after a 300-slot burst of crowd buying (>=38 SOL, >=22 distinct buyers), with tight entry slippage, an -8% hard stop, an 850-slot time stop, trailing exits, and pyramid tranches into winners still showing crowd flow. A small paced probe sleeve covers the 20-coin round-trip guardrail.

Run: `node main.ts` (agent-fun/replay/v2 on stdin/stdout).
