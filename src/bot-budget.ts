import type { Database } from "bun:sqlite";

export type ModelUsage = { promptTokens?: number; completionTokens?: number; unreliable?: boolean };
export type BudgetOptions = {
  dailyTokenCap?: number;
  dailyCostMicros?: number;
  inputMicrosPerK?: number;
  outputMicrosPerK?: number;
  maxOutputTokens?: number;
};

export function createModelBudget(db: Database, now: () => number, opts: BudgetOptions) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_daily_usage (
    owner_id TEXT NOT NULL, day INTEGER NOT NULL,
    tokens INTEGER NOT NULL, cost_micros INTEGER NOT NULL,
    PRIMARY KEY (owner_id, day)
  )`);
  const setting = (value: number | undefined, key: string, fallback: number, min = 0) => {
    const n = value ?? Number(process.env[key] ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > 1_000_000_000) throw new Error(`Invalid ${key}`);
    return n;
  };
  const tokenCap = setting(opts.dailyTokenCap, "SIMPUL_BOT_DAILY_TOKEN_CAP", 1_000_000);
  const costCap = setting(opts.dailyCostMicros, "SIMPUL_BOT_DAILY_COST_MICROS", 10_000_000);
  const inputRate = setting(opts.inputMicrosPerK, "SIMPUL_BOT_INPUT_MICROS_PER_K", 5_000, 1);
  const outputRate = setting(opts.outputMicrosPerK, "SIMPUL_BOT_OUTPUT_MICROS_PER_K", 20_000, 1);
  const maxOutput = setting(opts.maxOutputTokens, "SIMPUL_BOT_MAX_OUTPUT_TOKENS", 1024, 1);
  const cost = (input: number, output: number) =>
    Number((BigInt(input) * BigInt(inputRate) + BigInt(output) * BigInt(outputRate) + 999n) / 1000n);

  const reserve = db.transaction((ownerId: string, promptTokens: number, outputLimit = maxOutput) => {
    const day = Math.floor(now() / 86_400_000); // UTC; a call settles against the day it started.
    const row = db.query("SELECT tokens,cost_micros FROM bot_daily_usage WHERE owner_id=? AND day=?")
      .get(ownerId, day) as { tokens: number; cost_micros: number } | null;
    const remainingTokens = tokenCap - (row?.tokens ?? 0);
    const remainingCost = costCap - (row?.cost_micros ?? 0);
    if (remainingTokens <= promptTokens) throw new Error("daily_token_cap");
    if (remainingCost < cost(promptTokens, 1)) throw new Error("daily_cost_cap");
    const affordableOutput = Number((BigInt(remainingCost) * 1000n - BigInt(promptTokens) * BigInt(inputRate)) / BigInt(outputRate));
    const maxOutputTokens = Math.min(maxOutput, outputLimit, remainingTokens - promptTokens, affordableOutput);
    const tokens = promptTokens + maxOutputTokens;
    const costMicros = cost(promptTokens, maxOutputTokens);
    db.query(`INSERT INTO bot_daily_usage VALUES (?,?,?,?) ON CONFLICT(owner_id,day) DO UPDATE
      SET tokens=tokens+excluded.tokens,cost_micros=cost_micros+excluded.cost_micros`)
      .run(ownerId, day, tokens, costMicros);
    return { day, maxOutputTokens, promptTokens, tokens, costMicros };
  }).immediate;

  function settle(ownerId: string, hold: ReturnType<typeof reserve>, usage?: ModelUsage, trusted = true) {
    if (!usage) return;
    const { promptTokens, completionTokens } = usage;
    const knownInput = validTokens(promptTokens) ? promptTokens : 0;
    const knownOutput = validTokens(completionTokens) ? completionTokens : 0;
    const overrun = knownInput > hold.promptTokens || knownOutput > hold.maxOutputTokens;
    const refundable = trusted && !usage.unreliable && knownInput > 0 && validTokens(completionTokens);
    if (!refundable && !overrun) return;
    const input = refundable ? knownInput : Math.max(knownInput, hold.promptTokens);
    const output = refundable ? knownOutput : Math.max(knownOutput, hold.maxOutputTokens);
    db.query("UPDATE bot_daily_usage SET tokens=tokens+?,cost_micros=cost_micros+? WHERE owner_id=? AND day=?")
      .run(input + output - hold.tokens, cost(input, output) - hold.costMicros, ownerId, hold.day);
    if (overrun)
      throw new Error("model_budget_overrun");
  }

  return { reserve, settle };
}

export type ModelBudget = ReturnType<typeof createModelBudget>;
export const validTokens = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;

export const estimatePromptTokens = (payload: object) => Buffer.byteLength(JSON.stringify(payload)) + 64;

export function parseModelUsage(usage: unknown): ModelUsage | undefined {
  if (!usage || typeof usage !== "object") return;
  const { prompt_tokens, completion_tokens, total_tokens } = usage as Record<string, unknown>;
  const promptTokens = validTokens(prompt_tokens) ? prompt_tokens : undefined;
  const completionTokens = validTokens(completion_tokens) ? completion_tokens : undefined;
  if (promptTokens === undefined && completionTokens === undefined) return;
  return {
    promptTokens, completionTokens,
    ...(total_tokens != null && total_tokens !== (promptTokens ?? 0) + (completionTokens ?? 0)
      ? { unreliable: true } : {}),
  };
}
