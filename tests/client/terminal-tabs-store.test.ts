import { afterEach, expect, test } from "bun:test";
import { TERMINAL_TABS_STORAGE_KEY, useTerminalTabsStore } from "@/store/terminal-tabs";

// The Terminals page's open tabs (this browser), dragged into another order.
afterEach(() => { useTerminalTabsStore.setState({ open: [] }); localStorage.removeItem(TERMINAL_TABS_STORAGE_KEY); });

const open = (...ids: string[]) => ids.map((id, i) => ({ paneId: id, pid: 100 + i }));
test("the moved order is kept in this browser", () => {
  useTerminalTabsStore.setState({ open: open("%x", "%y") });
  useTerminalTabsStore.getState().move("%x", 100, "%y", 101);
  expect(JSON.parse(localStorage.getItem(TERMINAL_TABS_STORAGE_KEY)!).state.open.map((t: { paneId: string }) => t.paneId)).toEqual(["%y", "%x"]);
});
