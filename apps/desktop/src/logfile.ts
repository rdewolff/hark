import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_BYTES = 1024 * 1024;

/** `~/.hark/hark.log`, renamed to `hark.log.1` (replacing the previous one) past 1 MB. */
export function logFileSink(home: string, maxBytes = MAX_BYTES): (line: string) => void {
  const path = join(home, "hark.log");
  return (line) => {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (existsSync(path) && statSync(path).size + line.length > maxBytes)
        renameSync(path, `${path}.1`);
      appendFileSync(path, line, { mode: 0o600 });
    } catch {
      // the log must never take the app down
    }
  };
}
