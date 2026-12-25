/**
 * makefun-crowd-dip-ladder-clean | Variant B
 * Confirm dips and breakouts with independent buyers. Scale only after
 * profitable fills and keep one slot available for small qualifying trips.
 * Revision B1 — require broader demand, commit less capital per coin,
 * and take profits earlier with tighter stops and trailing exits.
 */
import { runBot } from './vendor/makefun-bot.ts'
import { createStrategy, PARAMS_B } from './strategy.ts'

await runBot(createStrategy(PARAMS_B))
