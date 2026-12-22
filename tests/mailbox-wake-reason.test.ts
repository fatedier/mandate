import { expect, test } from "bun:test";
import { mailboxWakeReason, startupMailboxWakeReason } from "../src/server/runtime/mailbox-wake-reason.js";


// A background command's end wakes its conversation as a subagent's result does.
test("only command results wake for a command result; with a subagent's result, for the results", () => {
  expect(mailboxWakeReason(["command-result"])).toBe("command-result");
  expect(mailboxWakeReason(["command-result", "command-result"])).toBe("command-result");
  expect(mailboxWakeReason(["command-result", "subagent-result"])).toBe("subagent-result");
  expect(mailboxWakeReason(["command-result", "user"])).toBe("user");
  expect(startupMailboxWakeReason(["command-result"])).toBe("user");
});
