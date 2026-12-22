import { expect, test } from "bun:test";
import { Activity } from "lucide-react";
import { ChatProvenanceLine } from "../src/client/routes/window/chat/ChatProvenanceLine.js";
import type { ChatProvenance } from "../src/client/routes/window/chat/chatProvenance.js";
import { mount } from "./helpers/mount.js";

const PROVENANCE: ChatProvenance = {
  label: "Nightly build went quiet for 30s",
  detail: "Wait for the nightly build to finish",
  icon: Activity
};

function mountLine() {
  return mount(<ChatProvenanceLine provenance={PROVENANCE} />);
}

test("the provenance line shows no clock (the transcript's dividers carry the time)", () => {
  const view = mountLine();
  expect(view.host.querySelector("time") === null).toBe(true);
  expect(view.host.textContent).not.toMatch(/\d{2}:\d{2}/);
});
