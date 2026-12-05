// Every test runs with a throwaway home folder, so nothing can find, read or run the real
// T3 Code (`~/.t3`) or touch the real Hark folder (`~/.hark`) of the machine running the tests.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "hark-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.T3CODE_HOME;
delete process.env.T3CODE_CLI_PATH;
delete process.env.HARK_HOME;
delete process.env.OPENAI_API_KEY;
