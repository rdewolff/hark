import { powerSaveBlocker } from "electron";

/** No system sleep from call start to call end. The display may still sleep. */
export class SleepBlocker {
  private id: number | undefined;

  set(active: boolean): void {
    if (active && this.id === undefined) this.id = powerSaveBlocker.start("prevent-app-suspension");
    if (!active && this.id !== undefined) {
      powerSaveBlocker.stop(this.id);
      this.id = undefined;
    }
  }

  get active(): boolean {
    return this.id !== undefined && powerSaveBlocker.isStarted(this.id);
  }
}
