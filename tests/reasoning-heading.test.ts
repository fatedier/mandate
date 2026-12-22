import { expect, test } from "bun:test";
import { ReasoningHeadings } from "../src/shared/reasoning-heading.js";

/** The heading a whole summary has reached, read in one piece. */
function latestReasoningHeading(text: string): string | null {
  const tracker = new ReasoningHeadings();
  tracker.add("whole", text);
  return tracker.latest();
}

test("the heading is the newest line that opens with a bolded phrase", () => {
  expect(latestReasoningHeading("")).toBe(null);
  expect(latestReasoningHeading("I need what merged since 3.21.")).toBe(null);
  expect(latestReasoningHeading("**Gathering merged changes**\n\nI need what merged.")).toBe("Gathering merged changes");
  expect(latestReasoningHeading("**Gathering**\n\nbody\n\n**Checking the changelog format**\n\nmore")).toBe("Checking the changelog format");
  // Markdown heading marks around it are dropped; text after the bold is not part of it.
  expect(latestReasoningHeading("## **Planning the release**")).toBe("Planning the release");
  expect(latestReasoningHeading("**Planning** the release")).toBe("Planning");
});
