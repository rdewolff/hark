import { join } from "node:path";
import { Menu, nativeImage, Tray } from "electron";

import {
  type MenuItemModel,
  menuModel,
  tooltip,
  type TrayAction,
  trayGlyph,
  type TrayState,
} from "./tray-model.ts";

/** The tray icon and its menu, drawn from one state. */
export class TrayIcon {
  private readonly tray: Tray;
  private readonly dir: string;
  private readonly platform: NodeJS.Platform;
  private glyph = "";
  /** The menu last drawn, for the end-to-end tests. */
  items: MenuItemModel[] = [];

  constructor(options: {
    dir: string;
    platform: NodeJS.Platform;
    onAction: (action: TrayAction) => void;
    onToggleWindow: () => void;
  }) {
    this.dir = options.dir;
    this.platform = options.platform;
    this.tray = new Tray(this.image("idle"));
    this.onAction = options.onAction;
    // Windows: left click shows or hides the window, right click opens the menu.
    // macOS: a click opens the menu (the context menu does that by itself).
    if (this.platform === "win32") this.tray.on("click", () => options.onToggleWindow());
  }

  private readonly onAction: (action: TrayAction) => void;

  private image(glyph: "idle" | "call" | "muted") {
    const name = glyph[0]!.toUpperCase() + glyph.slice(1);
    const file = this.platform === "darwin" ? `tray${name}Template.png` : `tray-${glyph}.png`;
    const image = nativeImage.createFromPath(join(this.dir, file));
    if (this.platform === "darwin") image.setTemplateImage(true);
    return image;
  }

  render(state: TrayState, options: { now: number; updateReady: boolean; setupComplete: boolean }) {
    const glyph = trayGlyph(state);
    if (glyph !== this.glyph) {
      this.tray.setImage(this.image(glyph));
      this.glyph = glyph;
    }
    this.tray.setToolTip(tooltip(state));
    this.items = menuModel(state, options);
    this.tray.setContextMenu(
      Menu.buildFromTemplate(
        this.items.map((item) =>
          item.type === "separator"
            ? { type: "separator" as const }
            : {
                label: item.label,
                enabled: item.enabled,
                ...(item.type === "checkbox"
                  ? { type: "checkbox" as const, checked: item.checked ?? false }
                  : {}),
                click: () => item.id !== "status" && this.onAction(item.id as TrayAction),
              },
        ),
      ),
    );
  }

  destroy(): void {
    this.tray.destroy();
  }
}
