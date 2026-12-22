import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import {
  CHAT_FONT_SIZES,
  CHAT_FONT_SIZE_DEFAULT,
  applyChatFontSize,
  chatCodeFontSize,
  formatChatFontSize,
  sanitizeChatFontSize
} from "@/lib/chat-font-size";
import { api } from "@/lib/api-paths";
import { MarkdownView } from "@/components/MarkdownView";
import { QuestionCallout } from "@/components/QuestionCallout";
import { GeneralPane } from "@/routes/settings/GeneralPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import { searchSettings } from "@/routes/settings/settings-search";
import { AskLine } from "@/routes/window/chat/AskLine";
import { AssistantMessage } from "@/routes/window/chat/AssistantMessage";
import { CanvasReferenceLink } from "@/routes/window/chat/CanvasReferenceLink";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { QuestionDock } from "@/routes/window/chat/QuestionDock";
import { SharedWords } from "@/routes/window/chat/ShareRow";
import { SideChatSummaryCard } from "@/routes/window/chat/SideChatSummaryCard";
import { UserMessage } from "@/routes/window/chat/UserMessage";
import { VoiceCallSummaryCard } from "@/routes/window/chat/VoiceCallSummaryCard";
import { WorkerReportCard } from "@/routes/window/chat/WorkerReportCard";
import { useUIStore } from "@/store/ui";
import type { AgentMessage } from "@/store/agent-chat";
import type { SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, withFetch } from "../helpers/fetch.js";
import { mount, settleRounds } from "../helpers/mount.js";

function minimalSettingsConfig(): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    agent: {
      preferences: "",
      compressionThresholdTokens: 200000,
      personalAgentName: "",
      idleCompactionEnabled: true,
      idleCompactionLeadMinutes: 5,
      idleCompactionMinTokens: 200000,
      toolReviewEnabled: false,
      toolReviewRules: "",
      decisionModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModelFallbacks: []
    },
    retention: { chatMaxTableBytes: 2 * 1024 ** 3, chatToolResultHeadChars: 2000 }
  } as unknown as SettingsConfigResponse;
}

describe("chat font size helpers", () => {
  test("sanitizes values to the supported ladder and falls back to 14px", () => {
    for (const step of CHAT_FONT_SIZES) {
      expect(sanitizeChatFontSize(step)).toBe(step);
    }
    expect(sanitizeChatFontSize(15.4)).toBe(15);
    expect(sanitizeChatFontSize(15.6)).toBe(16);
    expect(sanitizeChatFontSize(8)).toBe(12);
    expect(sanitizeChatFontSize(99)).toBe(20);
    expect(sanitizeChatFontSize("16")).toBe(CHAT_FONT_SIZE_DEFAULT);
    expect(sanitizeChatFontSize(null)).toBe(CHAT_FONT_SIZE_DEFAULT);
    expect(sanitizeChatFontSize(Number.NaN)).toBe(CHAT_FONT_SIZE_DEFAULT);
  });

  test("formats option labels and derives fenced code size with an 11px floor", () => {
    expect(formatChatFontSize(14)).toBe("14 px (Default)");
    expect(formatChatFontSize(16)).toBe("16 px");
    expect(chatCodeFontSize(12)).toBe(11);
    expect(chatCodeFontSize(14)).toBe(13);
    expect(chatCodeFontSize(20)).toBe(19);
  });

  test("applies --chat-font-size and --chat-code-size onto documentElement", () => {
    const doc = document.implementation.createHTMLDocument("chat-font");
    applyChatFontSize(16, doc);
    expect(doc.documentElement.style.getPropertyValue("--chat-font-size")).toBe("16px");
    expect(doc.documentElement.style.getPropertyValue("--chat-code-size")).toBe("15px");
  });
});

describe("useUIStore chatFontSize persistence", () => {
  afterEach(() => {
    useUIStore.setState({ chatFontSize: CHAT_FONT_SIZE_DEFAULT });
    localStorage.removeItem("mandate.ui");
  });

  test("persists valid updates and snaps or falls back on rehydration", async () => {
    useUIStore.getState().setChatFontSize(17);
    expect(useUIStore.getState().chatFontSize).toBe(17);
    const saved = JSON.parse(localStorage.getItem("mandate.ui") ?? "{}") as { state?: { chatFontSize?: number } };
    expect(saved.state?.chatFontSize).toBe(17);

    for (const [persisted, expected] of [[15.4, 15], [99, 20], [8, 12], ["large", 14], [null, 14]] as const) {
      useUIStore.setState({ chatFontSize: CHAT_FONT_SIZE_DEFAULT });
      localStorage.setItem("mandate.ui", JSON.stringify({ state: { chatFontSize: persisted }, version: 0 }));
      await useUIStore.persist.rehydrate();
      expect(useUIStore.getState().chatFontSize).toBe(expected);
    }
  });
});

describe("Settings › General › Appearance › Chat font size", () => {
  afterEach(() => {
    useUIStore.setState({ chatFontSize: CHAT_FONT_SIZE_DEFAULT });
    localStorage.removeItem("mandate.ui");
  });

  test("renders on browser and updates store when a new size is picked", async () => {
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig) return jsonResponse(minimalSettingsConfig());
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 1 });
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const { host, unmount } = mount(
          <MemoryRouter>
            <SettingsConfigProvider>
              <GeneralPane />
            </SettingsConfigProvider>
          </MemoryRouter>
        );
        await settleRounds();

        const row = host.querySelector<HTMLElement>("#setting-chat-font-size");
        expect(row).not.toBeNull();
        expect(row!.textContent).toContain("Chat font size");
        expect(row!.textContent).toContain("Only affects conversation text. Saved on this device.");

        const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Chat font size"]')!;
        expect(trigger).not.toBeNull();
        expect(trigger.textContent).toContain("14 px (Default)");

        // Open the Radix Select menu and choose 16 px.
        await act(async () => {
          trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        });
        await settleRounds();
        const option16 = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
          .find((el) => el.textContent?.trim() === "16 px");
        expect(option16).not.toBeUndefined();
        await act(async () => {
          option16!.click();
        });
        await settleRounds();

        expect(useUIStore.getState().chatFontSize).toBe(16);
        expect(trigger.textContent).toContain("16 px");
        unmount();
      }
    );
  });

  test("is searchable in settings index in both browser and desktop modes", () => {
    for (const desktop of [false, true]) {
      const hits = searchSettings("chat font size", { desktop });
      expect(hits[0]?.anchor).toBe("chat-font-size");
    }
  });
});

describe("conversation-only prose scoping", () => {
  test("marks conversation replies, user bubbles, and chat composers without scaling non-chat markdown or task comments", () => {
    const assistantMsg: AgentMessage = {
      id: "msg_1",
      threadId: "thr_1",
      seq: 1,
      role: "assistant",
      source: "self",
      sourceThreadId: null,
      wakeId: null,
      createdAt: "2026-12-21T10:00:00.000Z",
      content: { type: "assistant", text: "Hello **world**" }
    };

    const { host } = mount(
      <div>
        <div data-testid="assistant">
          <AssistantMessage
            message={assistantMsg}
            toolResultsByCallId={new Map()}
            activeToolCallId={null}
          />
        </div>
        <div data-testid="user">
          <UserMessage
            text="Question from user"
            status="persisted"
            answers={[{ id: "q1", question: "Quoted question" }]}
          />
        </div>
        <div data-testid="chat-composer">
          <ChatInput layout="inline" onSend={() => {}} placeholder="Chat composer" />
        </div>
        <div data-testid="task-composer">
          <ChatInput layout="inline" scaleWithChatFont={false} onSend={() => {}} placeholder="Task composer" />
        </div>
        <div data-testid="card-md">
          <MarkdownView text="Non-chat card" />
        </div>
        <div data-testid="small-md">
          <MarkdownView text="Tool quote" small chatProse />
        </div>
        <div data-testid="share-user">
          <SharedWords side="user" text="Shared question" />
        </div>
        <div data-testid="share-agent">
          <SharedWords side="agent" text="Shared reply" />
        </div>
        <div data-testid="headings-md">
          <MarkdownView
            chatProse
            text={"# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five"}
          />
        </div>
      </div>
    );

    expect(host.querySelector('[data-testid="assistant"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(true);
    expect(host.querySelector('[data-testid="user"] [data-slot="bubble-text"]')?.getAttribute("data-chat-prose")).toBe("text");
    expect(host.querySelector('[data-testid="user"] [data-slot="answer-quote"]')?.getAttribute("data-chat-prose")).toBe("quote");
    expect(host.querySelector('[data-testid="chat-composer"] textarea')?.getAttribute("data-chat-prose")).toBe("text");
    expect(host.querySelector('[data-testid="task-composer"] textarea')?.hasAttribute("data-chat-prose")).toBe(false);
    expect(host.querySelector('[data-testid="card-md"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(false);
    expect(host.querySelector('[data-testid="small-md"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(false);
    expect(host.querySelector('[data-testid="share-user"] [data-slot="bubble-text"]')?.getAttribute("data-chat-prose")).toBe("text");
    expect(host.querySelector('[data-testid="share-agent"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(true);

    const headingsRoot = host.querySelector('[data-testid="headings-md"]')!;
    expect(headingsRoot.querySelector('h3[data-md-heading="1"]')?.textContent).toBe("One");
    expect(headingsRoot.querySelector('h4[data-md-heading="2"]')?.textContent).toBe("Two");
    expect(headingsRoot.querySelector('h5[data-md-heading="3"]')?.textContent).toBe("Three");
    const h4s = Array.from(headingsRoot.querySelectorAll("h4"));
    const h5s = Array.from(headingsRoot.querySelectorAll("h5"));
    expect(h4s.find((el) => el.textContent === "Four")?.hasAttribute("data-md-heading")).toBe(false);
    expect(h5s.find((el) => el.textContent === "Five")?.hasAttribute("data-md-heading")).toBe(false);
  });

  test("scales chat question dock, ask history, summary/report cards, and canvas links without scaling compact project question callouts", () => {
    const { host } = mount(
      <MemoryRouter>
        <div data-testid="question-dock">
          <QuestionDock
            questions={[{
              id: "q_1",
              question: "Proceed with **deploy**?",
              options: [{ label: "Yes", description: "Ship now" }],
              askedAt: "2026-12-21T10:00:00.000Z"
            }]}
            answers={{
              held: new Set(),
              refused: null,
              drafts: {},
              setDraft: () => {},
              pick: async () => null
            }}
          />
        </div>
        <div data-testid="project-callout">
          <QuestionCallout
            heading="Worker question"
            question="Compact card question"
            options={[{ label: "OK", description: "Detail" }]}
            onSend={async () => null}
          />
        </div>
        <div data-testid="ask-line">
          <AskLine
            questionId="q_2"
            question="Which option?"
            state="answered"
            options={[{ label: "Alpha", description: "First" }]}
            answer="Custom"
            expanded
          />
        </div>
        <div data-testid="side-chat-summary">
          <SideChatSummaryCard
            part={{ summary: "Summary text", note: "", file: "/tmp/side.md" }}
            open
            onOpenChange={() => {}}
          />
        </div>
        <div data-testid="voice-summary">
          <VoiceCallSummaryCard
            part={{
              callId: "vc_1",
              durationMs: 30_000,
              transcriptFile: "/tmp/vc.md",
              handoffCount: 0,
              protocol: "live",
              model: "voice-model",
              summary: "Call summary"
            }}
          />
        </div>
        <div data-testid="worker-report">
          <WorkerReportCard
            report={{ workerId: "w_1", workerName: "w1", projectId: "p_1", projectName: "proj", key: "done", line: "Finished build" }}
          />
        </div>
        <div data-testid="canvas-ref">
          <CanvasReferenceLink title="Architecture report" path="/canvas/cnv_abc1234567" />
        </div>
      </MemoryRouter>
    );

    expect(host.querySelector('[data-testid="question-dock"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(true);
    expect(host.querySelector('[data-testid="question-dock"] [data-slot="question-option-label"]')?.getAttribute("data-chat-prose")).toBe("text");
    expect(host.querySelector('[data-testid="question-dock"] [data-slot="question-option-description"]')?.getAttribute("data-chat-prose")).toBe("quote");
    expect(host.querySelector('[data-testid="question-dock"] [data-slot="question-input"]')?.getAttribute("data-chat-prose")).toBe("text");

    expect(host.querySelector('[data-testid="project-callout"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(false);
    expect(host.querySelector('[data-testid="project-callout"] [data-slot="question-option-label"]')?.hasAttribute("data-chat-prose")).toBe(false);
    expect(host.querySelector('[data-testid="project-callout"] [data-slot="question-input"]')?.hasAttribute("data-chat-prose")).toBe(false);

    expect(host.querySelector('[data-testid="ask-line"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(true);
    expect(host.querySelector('[data-testid="ask-line"] [data-slot="ask-line-option"] [data-chat-prose="quote"]') !== null).toBe(true);
    expect(host.querySelector('[data-testid="ask-line"] [data-slot="ask-line-option"] [data-chat-prose="sub"]') !== null).toBe(true);
    expect(host.querySelector('[data-testid="ask-line"] [data-slot="ask-line-answer"] [data-chat-prose="quote"]') !== null).toBe(true);

    expect(host.querySelector('[data-testid="side-chat-summary"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(true);
    expect(host.querySelector('[data-testid="voice-summary"] [data-slot="markdown"]')?.hasAttribute("data-chat-prose")).toBe(true);
    expect(host.querySelector('[data-testid="worker-report"] p')?.getAttribute("data-chat-prose")).toBe("text");
    expect(host.querySelector('[data-testid="canvas-ref"] [data-slot="published-canvas"]')?.getAttribute("data-chat-prose")).toBe("text");
  });
});
