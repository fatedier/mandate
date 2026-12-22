import { expect, test } from "bun:test";
import { act } from "react";
import { QuestionDock } from "@/routes/window/chat/QuestionDock";
import { useHeldAnswers } from "@/routes/window/chat/useHeldAnswers";
import type { OpenQuestion } from "@shared/questions";
import { mount, typeInto } from "../helpers/mount.js";

const AT = "2026-01-12T14:00:00.000Z";
const PUSH: OpenQuestion = {
  id: "q_1", askedAt: AT, question: "Push fix/evict-order and open a pull request?",
  options: [
    { label: "Push and open the PR", description: "The tests pass and the branch is rebased on main." },
    { label: "Push, no PR yet" },
    { label: "Hold it", description: "Nothing leaves this machine until you say so." }
  ]
};
const TAG: OpenQuestion = { id: "q_2", askedAt: AT, question: "Tag it too?", options: [{ label: "Yes" }, { label: "Not yet" }] };

const slot = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-slot="${name}"]`);
const text = (host: HTMLElement, name: string) => slot(host, name)?.textContent ?? null;
const click = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); await Promise.resolve(); }); };
const field = (host: HTMLElement) => slot(host, "question-input") as HTMLTextAreaElement | null;
const press = async (input: HTMLTextAreaElement, key: string, init: KeyboardEventInit = {}) => {
  const win = input.ownerDocument.defaultView as unknown as { KeyboardEvent: typeof KeyboardEvent };
  await act(async () => { input.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); await Promise.resolve(); });
};
type Send = (q: OpenQuestion, label: string) => Promise<string | null>;
type Skip = (q: OpenQuestion) => Promise<string | null>;
/** The dock as a conversation draws it: the conversation holds the answers,
 *  their drafts and refusals, and may mount the dock anew (`docked` false then true). */
let leftForComposer = 0;
function Docked({ questions, send, skip, docked = true, working = false }: { questions: OpenQuestion[]; send: Send; skip?: Skip; docked?: boolean; working?: boolean }) {
  const answers = useHeldAnswers(send, questions, skip);
  return docked && questions.length > 0 ? <QuestionDock questions={questions} answers={answers} working={working} onLeave={() => { leftForComposer += 1; }} /> : null;
}
function render(questions: OpenQuestion[], send: Send = async () => null) {
  const view = mount(<Docked questions={questions} send={send} />);
  return {
    ...view,
    show: (next: OpenQuestion[]) => view.rerender(<Docked questions={next} send={send} />),
    remount: () => { view.rerender(<Docked questions={questions} send={send} docked={false} />); view.rerender(<Docked questions={questions} send={send} />); }
  };
}

test("what is typed in the question stays through folding it: a draft, and words whose send is refused while it is folded", async () => {
  let settle!: (reason: string | null) => void;
  const { host } = render([PUSH], () => new Promise((resolve) => { settle = resolve; }));
  const fold = () => click(host.querySelector('[aria-label="Hide the question"]'));
  const unfold = () => click(slot(host, "question-reminder"));
  typeInto(field(host)!, "Push it later today.");
  await fold();
  await unfold();
  expect(field(host)!.value).toBe("Push it later today.");
  await press(field(host)!, "Enter");
  await fold();
  await act(async () => { settle("That question is no longer open."); await Promise.resolve(); });
  await unfold();
  expect(text(host, "question-error")).toBe("That question is no longer open.");
  expect(field(host)!.value).toBe("Push it later today.");
});

test("paging keeps the focus on the pager", async () => {
  const { host } = render([PUSH, TAG, { ...TAG, id: "q_3", question: "Announce it?" }]);
  const next = () => host.querySelector<HTMLElement>('[aria-label="Next question"]')!;
  next().focus();
  await click(next());
  expect(text(host, "question-text")).toBe("Tag it too?");
  expect(document.activeElement === next()).toBe(true);
  // At the end Next can go no further: the focus goes back the other way.
  await click(next());
  expect(document.activeElement === host.querySelector('[aria-label="Previous question"]')).toBe(true);
});

// After the answer is sent the focus moves away from the block; when the
// question then goes, nothing takes it back.
const awayRows: Array<{
  name: string;
  /** How the focus leaves the block, `outside` being an input beside it. */
  move: (host: HTMLElement, outside: HTMLInputElement) => void;
  /** Where the focus is once the next question shows. */
  focused: "body" | "outside";
}> = [
  {
    name: "the focus moved away after answering is left where it went: nothing is taken back to the block",
    // The user goes on in the composer while the question is still listed,
    // and then clicks somewhere that takes no focus.
    move: (_host, outside) => {
      act(() => { outside.focus(); });
      act(() => { outside.blur(); });
    },
    focused: "body"
  },
  {
    name: "the focus gone where the page cannot follow (into a canvas's frame) is not taken back either",
    // Into a frame the page hears nothing of where the focus landed.
    move: (_host, outside) => {
      outside.addEventListener("focusin", (e) => e.stopPropagation());
      act(() => { outside.focus(); });
    },
    focused: "outside"
  },
  {
    name: "the focus that left to nothing and then went on outside is not taken back",
    // A click on the transcript's text, then the composer, then the transcript again.
    move: (host, outside) => {
      act(() => { field(host)!.blur(); });
      act(() => { outside.focus(); });
      act(() => { outside.blur(); });
    },
    focused: "body"
  }
];

test.each(awayRows)("$name", async ({ move, focused }) => {
  leftForComposer = 0;
  const outside = document.createElement("input");
  document.body.append(outside);
  try {
    const { host, show } = render([PUSH, TAG], async () => null);
    field(host)!.focus();
    typeInto(field(host)!, "Push it.");
    await press(field(host)!, "Enter");
    move(host, outside);
    show([TAG]);
    expect(document.activeElement === (focused === "body" ? document.body : outside)).toBe(true);
    show([]);
    expect(leftForComposer).toBe(0);
  } finally { outside.remove(); }
});

// ---- A long question opens in full from the top right ----

const LONG: OpenQuestion = {
  id: "q_long", askedAt: AT,
  question: Array.from({ length: 12 }, (_, i) => `Point ${i + 1}: the order form keeps multipart fields as written, and n=+1 reaches the bakery unchanged.`).join("\n\n"),
  options: [{ label: "Fix it" }, { label: "Hold it" }]
};

/** happy-dom does no layout: the question's text is taller than its box when
 *  it is long and still clipped, as a browser would measure it. */
function measureQuestions() {
  const proto = HTMLElement.prototype;
  const scroll = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  const client = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  const textOf = (el: HTMLElement) => el.getAttribute("data-slot") === "question-text";
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get(this: HTMLElement) { return textOf(this) ? (this.textContent!.length > 400 ? 900 : 60) : 0; } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLElement) { return textOf(this) ? (this.getAttribute("data-expanded") === "true" ? (this.textContent!.length > 400 ? 900 : 60) : 144) : 0; } });
  return () => {
    if (scroll) Object.defineProperty(proto, "scrollHeight", scroll); else delete (proto as { scrollHeight?: number }).scrollHeight;
    if (client) Object.defineProperty(proto, "clientHeight", client); else delete (proto as { clientHeight?: number }).clientHeight;
  };
}

test("a long question offers Show all at the top right, beside the fold; open, it is all there, and Show less puts it back", async () => {
  const restore = measureQuestions();
  try {
    const { host } = render([LONG, TAG]);
    const expand = () => host.querySelector<HTMLButtonElement>('button[aria-label="Show all"], button[aria-label="Show less"]');
    // In the head's row, before the fold.
    const fold = host.querySelector('[aria-label="Hide the question"]')!;
    expect(expand()!.closest('[data-slot="question-head"]') !== null && fold.closest('[data-slot="question-head"]') === expand()!.closest('[data-slot="question-head"]')).toBe(true);
    expect(expand()!.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([expand()!.getAttribute("aria-label"), expand()!.getAttribute("aria-expanded"), slot(host, "question-text")!.getAttribute("data-expanded")]).toEqual(["Show all", "false", "false"]);
    expect(slot(host, "question-text")!.getAttribute("data-cut")).toBe("true");
    await click(expand());
    expect([expand()!.getAttribute("aria-label"), expand()!.getAttribute("aria-expanded"), slot(host, "question-text")!.getAttribute("data-expanded")]).toEqual(["Show less", "true", "true"]);
    expect(slot(host, "question-text")!.getAttribute("data-cut")).toBe("false");
    await click(expand());
    expect(slot(host, "question-text")!.getAttribute("data-expanded")).toBe("false");
    // Open again, then on to the next question: that one starts as it stands, and it is short: no button.
    await click(expand());
    await click(host.querySelector('[aria-label="Next question"]'));
    expect(text(host, "question-text")).toBe("Tag it too?");
    expect(expand() === null).toBe(true);
    // Back: the long one starts clipped again.
    await click(host.querySelector('[aria-label="Previous question"]'));
    expect(expand()!.getAttribute("aria-label")).toBe("Show all");
  } finally { restore(); }
});

test("read to its end, opened and put back, the question fades at its cut again (it starts from its top)", async () => {
  const restore = measureQuestions();
  try {
    const { host } = render([LONG]);
    const textEl = slot(host, "question-text")!;
    act(() => {
      textEl.scrollTop = 756;
      const win = textEl.ownerDocument.defaultView as unknown as { Event: typeof Event };
      textEl.dispatchEvent(new win.Event("scroll"));
    });
    expect(textEl.getAttribute("data-cut")).toBe("false");
    await click(host.querySelector('button[aria-label="Show all"]'));
    await click(host.querySelector('button[aria-label="Show less"]'));
    expect(slot(host, "question-text")!.getAttribute("data-cut")).toBe("true");
  } finally { restore(); }
});
