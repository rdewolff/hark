/** Plain stderr logging. `HARK_LOG=debug` shows tool calls; `HARK_LOG=silent` mutes everything. */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 } as const;
type Level = keyof typeof LEVELS;

function threshold(): number {
  const value = (process.env.HARK_LOG ?? "info") as Level;
  return LEVELS[value] ?? LEVELS.info;
}

let sink: (line: string) => void = (line) => process.stderr.write(line);

/** Sends log lines somewhere other than stderr (the desktop app writes them to `hark.log`). */
export function setSink(write: (line: string) => void): void {
  sink = write;
}

function write(level: Exclude<Level, "silent">, message: string): void {
  if (LEVELS[level] < threshold()) return;
  const now = new Date();
  const time = `${now.toTimeString().slice(0, 8)}.${String(now.getMilliseconds()).padStart(3, "0")}`;
  sink(`${time} ${level.toUpperCase().padEnd(5)} ${message}\n`);
}

export const log = {
  debug: (message: string) => write("debug", message),
  info: (message: string) => write("info", message),
  warn: (message: string) => write("warn", message),
  error: (message: string) => write("error", message),
  setSink,
};
