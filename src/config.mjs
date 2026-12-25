// All settings, read once from the environment.
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const DISPLAY_NAME = "Pavii Memory";
export const NAME = "pavii-memory";
const env = process.env;
const num = (v, fallback) => (v?.trim() && Number(v) >= 0 ? Number(v) : fallback);

function dataDir() {
  if (process.platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), NAME);
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", NAME);
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), NAME);
}

/** One memory bank per project folder, unless PAVII_MEMORY_BANK names one. */
export const bankFor = (dir) => env.PAVII_MEMORY_BANK || `${NAME}::${basename(dir)}`;

export const config = Object.freeze({
  home: env.PAVII_MEMORY_HOME || dataDir(),
  api: env.PAVII_MEMORY_API || "http://127.0.0.1:9077",
  bank: bankFor(process.cwd()),
  batch: num(env.PAVII_MEMORY_BATCH, 10), // user prompts per save
  idleMin: num(env.PAVII_MEMORY_IDLE_MIN, 30), // save a smaller batch if the last save is older than this
  dailyTokens: num(env.PAVII_MEMORY_DAILY_TOKENS, 150_000), // input + output tokens per day spent on saving
  serverCmd: env.PAVII_MEMORY_SERVER_CMD || "", // path to the hindsight-api executable
  recallK: num(env.PAVII_MEMORY_RECALL_K, 5), // most facts added to one prompt
  recallTokens: num(env.PAVII_MEMORY_RECALL_TOKENS, 600), // token budget asked of one recall
  idleStopMin: num(env.PAVII_MEMORY_IDLE_STOP_MIN, 60), // stop the server after this long without a hook event; 0 = never
});
