import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { QuestionCallout } from "@/components/QuestionCallout";
import { mount } from "../helpers/mount.js";

// A question is written in Markdown, as the agent writes everything: where it
// stands in full it is drawn as the chat draws a reply (a canvas link opens
// the canvas over the page), and where it is one line, its words alone.

const CANVAS = "/canvas/cnv_qwertyAsdf1";
const QUESTION = `Roll out **staged** per [Rollout plan](${CANVAS}), keeping \`cache.ttl\`?`;
const WORDS = "Roll out staged per Rollout plan, keeping cache.ttl?";
/** Where the router is: a canvas link opens the canvas in place. */
function Where() {
  const location = useLocation();
  return <output data-slot="where">{location.pathname}</output>;
}
const routed = (node: React.ReactNode) => (
  <MemoryRouter initialEntries={["/threads/thr_release"]}>
    <Routes><Route path="*" element={<>{node}<Where /></>} /></Routes>
  </MemoryRouter>
);
const slot = (host: ParentNode, name: string) => host.querySelector<HTMLElement>(`[data-slot="${name}"]`);

// A worker's card draws its question as one line with its links the chat's
// own: a canvas opens over the page, the web in a new tab, and every other
// gesture a link has works as on a link.
test("on a worker's card, a link in the question is a link: a canvas one opens the canvas over the page", async () => {
  const { host } = mount(routed(<QuestionCallout question={QUESTION} onSend={async () => {}} />));
  const line = host.querySelector<HTMLElement>('[data-slot="question-callout"] span[title]')!;
  expect([line.textContent, line.title]).toEqual([WORDS, WORDS]);
  const link = line.querySelector<HTMLAnchorElement>("a")!;
  expect([link.textContent, link.getAttribute("href")]).toEqual(["Rollout plan", CANVAS]);
  await act(async () => { link.click(); });
  expect(slot(host, "where")!.textContent).toBe(CANVAS);
});
