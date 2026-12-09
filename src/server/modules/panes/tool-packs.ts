import { buildPanesTool } from "./tools/panes-tools.js";
import { toolPack, type ToolPack } from "../../runtime/tool-packs.js";
import type { PaneReadCursorStore } from "./pane-read-cursor.js";
import type { PaneMonitorManager } from "../agent/pane-monitor-manager.js";

export function buildPaneToolPacks(deps: {
  cursors: PaneReadCursorStore;
  paneMonitorManager?: Pick<PaneMonitorManager, "hasMonitorForPane">;
}): ToolPack[] {
  return [
    toolPack("panes.worker", ["worker"], [
      buildPanesTool(deps)
    ])
  ];
}
