import { expect, test } from "bun:test";
import { describeCron } from "../src/server/modules/schedules/cron.js";

test("common crons read in words, the rest as they are", () => {
  expect(describeCron("0 9 * * 1-5")).toBe("Weekdays 09:00");
  expect(describeCron("0 9 * * MON-FRI")).toBe("Weekdays 09:00");
  expect(describeCron("0 * * * *")).toBe("Hourly");
  expect(describeCron("5 * * * *")).toBe("Hourly at :05");
  expect(describeCron("0 */3 * * *")).toBe("Every 3h");
  expect(describeCron("5 */3 * * *")).toBe("Every 3h, 00:05–21:05");
  expect(describeCron("*/15 * * * *")).toBe("Every 15 min");
  expect(describeCron("0 8 * * 7")).toBe("Sun 08:00");
  expect(describeCron("5 9-20/3 * * *")).toBe("Every 3h, 09:05–18:05");
  expect(describeCron("0 9-17 * * *")).toBe("Hourly, 09:00–17:00");
  expect(describeCron("5 9-21/3 * * 1-5")).toBe("Weekdays, every 3h, 09:05–21:05");
  expect(describeCron("*/10 9 * * *")).toBe("Every 10 min, 09:00–09:50");
  expect(describeCron("*/30 9-17 * * 1-5")).toBe("Weekdays, every 30 min, 09:00–17:30");
  expect(describeCron("0 9 * * MON,WED,FRI")).toBe("Mon, Wed, Fri 09:00");
  expect(describeCron("3-58/5 9-22 * * 1-5")).toBe("Weekdays, every 5 min, 09:03–22:58");
  expect(describeCron("* * * * *")).toBe("Every 1 min");
  expect(describeCron("10-20/5 9-22 * * *")).toBe("cron 10-20/5 9-22 * * *");
  expect(describeCron("30 5 * * 2,8")).toBe("cron 30 5 * * 2,8");
  expect(describeCron("0 9 1 * *")).toBe("cron 0 9 1 * *");
  expect(describeCron("*/0 9-21 * * *")).toBe("cron */0 9-21 * * *");
  expect(describeCron("5 21-9/3 * * *")).toBe("cron 5 21-9/3 * * *");
  expect(describeCron(" 0  9 * * * ")).toBe("Daily 09:00");
});
