import { expect, jest, test } from "bun:test";
import { act } from "react";
import { PlanStepRow } from "@/routes/window/plan/PlanStepRow";
import type { NoteLinkContext } from "@/routes/window/plan/note-links";
import type { PlanStepDto } from "@shared/api/plans";
import { mount } from "../helpers/mount.js";
import { fakeClock } from "../helpers/fake-clock.js";

const ctx: NoteLinkContext = {
  paneHref: (id) => `/pane/${id}`, paneName: () => undefined, canvasTitle: () => undefined, webBase: null, maxStepId: 0
};

test("a running step's age keeps counting while nothing else renders", () => {
  fakeClock();
  const startedAt = new Date(Date.now() - 30_000).toISOString();
  const step: PlanStepDto = {
    id: 3, title: "run the soak test", status: "in_progress", note: null,
    createdAt: startedAt, startedAt, blockedAt: null, completedAt: null, updatedAt: startedAt
  };
  const container = mount(<ul><PlanStepRow step={step} ctx={ctx} /></ul>).host;
  const meta = () => container.querySelector('[data-slot="plan-step-meta"]')!.textContent;
  expect(meta()).toBe("started just now");
  act(() => { jest.advanceTimersByTime(5 * 60_000); });
  expect(meta()).toBe("started 5m ago");
});
