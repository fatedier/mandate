import { expect, test } from "bun:test";
import { getPaneDisplayCommand } from "../src/client/lib/render.js";
// currentCommand is what tmux reports; command is the pane's one foreground
// process; display is the name the pane is shown under.
const displayCases = [
  { name: "handles Windows-style paths from WSL-like output", currentCommand: "node", command: "node C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd", display: "codex" },
  { name: "unwraps node options before script path", currentCommand: "node", command: "node --watch src/server/server.ts", display: "server.ts" },
  { name: "unwraps package manager exec commands", currentCommand: "npm", command: "npm exec @playwright/mcp@latest --headless --isolated", display: "mcp" },
  { name: "keeps package manager run scripts readable", currentCommand: "npm", command: "npm run dev", display: "npm:dev" },
  { name: "unwraps python modules", currentCommand: "python3", command: "python3 -m pytest tests", display: "pytest" },
  { name: "unwraps python scripts", currentCommand: "python", command: "python scripts/worker.py", display: "worker.py" }
];

test.each(displayCases)("getPaneDisplayCommand $name", ({ currentCommand, command, display }) => {
  expect(getPaneDisplayCommand({ currentCommand, foregroundProcesses: [{ command }] })).toBe(display);
});
