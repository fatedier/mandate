import { expect, test } from "bun:test";
import { act, useState } from "react";
import { ProviderModels, type ProviderCatalog } from "@/routes/settings/ProviderModels";
import type { ModelForm } from "@/routes/settings/provider-form";
import type { ProviderType, SettingsConfigResponse } from "@shared/settings";
import { mount, settleUntil, typeInto } from "../helpers/mount.js";

// A provider's models: one row each, with a switch, its vendor's mark, its
// id, what Routing and Memory use it for, its protocol when not the default,
// and its image and reasoning; a row opens its settings in place under it,
// and its switch turned off removes it. Each of these saves at once: the
// settings close when the save lands and keep the change when it fails; a
// model in use cannot be removed, and its row says what uses it.

const config = {
  models: { default: { model: "proxy/model-a", reasoningEffort: "provider-default", modelFallbacks: [{ model: "proxy/model-b", reasoningEffort: "provider-default" }] }, providers: {} },
  agent: { modelOverrides: { manager: false, worker: false, personal: false }, managerModel: { model: "proxy/model-a" }, managerModelFallbacks: [], workerModel: { model: "proxy/model-a" }, workerModelFallbacks: [], personalModel: { model: "proxy/model-a" }, personalModelFallbacks: [] },
  memory: { embedding: { model: "proxy/embed-1" } }
} as unknown as SettingsConfigResponse;

const MODELS: ModelForm[] = [
  { id: "r1", modelId: "model-a", input: ["text", "image"], supportsReasoning: true, protocol: "messages", kind: "chat" },
  { id: "r2", modelId: "model-b", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" },
  { id: "r3", modelId: "embed-1", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" },
  { id: "r4", modelId: "model-c", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" }
];

let current: ModelForm[] = [];
let saves: ModelForm[][] = [];
/** The next save: lands, fails, or waits until released. */
let nextSave: "land" | "fail" | "hold" = "land";
let release: () => void = () => {};

function Harness({
  initial,
  providerType = "custom",
  catalog = { models: [], source: "configured" },
  locked = false,
  settings = config,
  openPickerRequest = null,
  onOpenPickerDone
}: {
  initial: ModelForm[];
  providerType?: ProviderType;
  catalog?: ProviderCatalog;
  locked?: boolean;
  settings?: SettingsConfigResponse;
  openPickerRequest?: { seq: number; reason: "signed-in" | "created" } | null;
  onOpenPickerDone?: () => void;
}) {
  const [models, setModels] = useState(initial);
  current = models;
  return (
    <ProviderModels
      providerKey="proxy"
      providerType={providerType}
      models={models}
      config={settings}
      catalog={catalog}
      locked={locked}
      openPickerRequest={openPickerRequest}
      onOpenPickerDone={onOpenPickerDone}
      onRefreshCatalog={() => {}}
      onSaveModels={async (next) => {
        saves.push(next);
        if (nextSave === "fail") throw new Error("settings write failed");
        if (nextSave === "hold") await new Promise<void>((resolve) => { release = resolve; });
        setModels(next);
      }}
    />
  );
}

function render(
  initial = MODELS,
  locked = false,
  settings = config,
  extra: {
    providerType?: ProviderType;
    catalog?: ProviderCatalog;
    openPickerRequest?: { seq: number; reason: "signed-in" | "created" } | null;
    onOpenPickerDone?: () => void;
  } = {}
): HTMLElement {
  current = [];
  saves = [];
  nextSave = "land";
  return mount(
    <Harness
      initial={initial}
      providerType={extra.providerType}
      catalog={extra.catalog}
      locked={locked}
      settings={settings}
      openPickerRequest={extra.openPickerRequest}
      onOpenPickerDone={extra.onOpenPickerDone}
    />
  ).host;
}

const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-model-row="${id}"]`)!;
const dialog = () => document.querySelector<HTMLElement>('[data-slot="model-editor"]');
const dialogButton = (text: string) => Array.from(dialog()!.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === text)!;
const radio = (text: string) => Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((el) => el.textContent?.includes(text))!;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

async function edit(host: HTMLElement, id: string): Promise<void> {
  act(() => row(host, id).querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await flush();
}

function inlineError(scope: ParentNode | null): { message: string; detail: string | null } | null {
  const el = scope?.querySelector('[data-slot="inline-error"]');
  if (!el) return null;
  return { message: el.querySelector("span")?.textContent ?? "", detail: el.querySelector("p")?.textContent ?? null };
}

test("while its save is on its way the settings say Saving… and do not close", async () => {
  const host = render();
  await edit(host, "model-b");
  act(() => radio("Chat Completions").click());
  nextSave = "hold";
  act(() => dialogButton("Save").click());
  await flush();
  expect(dialogButton("Saving…").disabled).toBe(true);
  expect(dialogButton("Cancel").disabled).toBe(true);
  // What it is saving cannot change under it: a choice made now would be
  // closed away unsaved.
  expect(radio("Messages").disabled).toBe(true);
  expect(Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('[role="switch"]')).map((el) => el.disabled)).toEqual([true, true]);
  // Escape does not close it either.
  act(() => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await flush();
  expect(dialog()).not.toBeNull();
  await act(async () => { release(); });
  await flush();
  expect(dialog() === null).toBe(true);
});

test("a save that fails keeps the settings open with the change, and says why", async () => {
  const host = render();
  await edit(host, "model-b");
  act(() => radio("Chat Completions").click());
  nextSave = "fail";
  act(() => dialogButton("Save").click());
  await flush();
  expect(dialog()).not.toBeNull();
  expect(inlineError(dialog())).toEqual({ message: "Couldn't save.", detail: "settings write failed" });
  expect(radio("Chat Completions").getAttribute("aria-checked")).toBe("true");
  expect(dialogButton("Save").disabled).toBe(false);
  expect(current.find((m) => m.modelId === "model-b")?.protocol).toBe("responses");
});

test("Clear unused appears only when 2+ unused models exist, confirms inline, and preserves in-use models", async () => {
  // MODELS only has 1 unused model (model-c): Clear unused stays hidden.
  const singleUnused = render(MODELS);
  expect(Array.from(singleUnused.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Clear unused")).toBeUndefined();

  const many: ModelForm[] = [
    ...MODELS,
    { id: "r5", modelId: "model-d", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" }
  ];
  const host = render(many);
  const clearBtn = Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Clear unused")!;
  expect(clearBtn).toBeDefined();

  // Clicking Clear unused opens inline confirmation, and Cancel dismisses without saving.
  act(() => clearBtn.click());
  await flush();
  const bar = () => host.querySelector<HTMLElement>('[data-slot="clear-unused-confirm"]');
  expect(bar()).not.toBeNull();
  expect(bar()!.textContent).toContain("Remove 2 unused models?");
  expect(bar()!.textContent).toContain("(3 in use will stay.)");
  act(() => Array.from(bar()!.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Cancel")!.click());
  await flush();
  expect(bar()).toBeNull();
  expect(saves).toStrictEqual([]);

  // Confirming Remove 2 removes only the 2 unused models and keeps all 3 in-use models.
  act(() => clearBtn.click());
  await flush();
  act(() => Array.from(bar()!.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Remove 2")!.click());
  await flush();
  expect(saves.map((list) => list.map((m) => m.modelId))).toStrictEqual([["model-a", "model-b", "embed-1"]]);
  expect(bar()).toBeNull();
  expect(host.querySelector('[data-model-row="model-c"]') === null).toBe(true);
  expect(host.querySelector('[data-model-row="model-d"]') === null).toBe(true);
  expect(host.querySelector('[data-model-row="model-a"]') !== null).toBe(true);
});

test("a Clear unused failure keeps all rows and shows an inline error", async () => {
  const many: ModelForm[] = [
    ...MODELS,
    { id: "r5", modelId: "model-d", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "chat" }
  ];
  const host = render(many);
  nextSave = "fail";
  act(() => Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Clear unused")!.click());
  await flush();
  act(() => Array.from(host.querySelector('[data-slot="clear-unused-confirm"]')!.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Remove 2")!.click());
  await flush();
  expect(inlineError(host)).toEqual({ message: "Couldn't clear unused models.", detail: "settings write failed" });
  expect(host.querySelector('[data-model-row="model-c"]')).not.toBeNull();
  expect(host.querySelector('[data-model-row="model-d"]')).not.toBeNull();
});

test("a model's switch toggles enabled/disabled while keeping settings; in-use models stay on with a reason; Remove model deletes inside the editor", async () => {
  const host = render();
  const toggleOf = (id: string) => row(host, id).querySelector<HTMLButtonElement>('[role="switch"]')!;

  // Plan A: routing use tags are not flattened onto the row; they appear in Used by inside the editor.
  expect(row(host, "model-a").textContent).not.toContain("Default");
  await edit(host, "model-a");
  expect(dialog()!.querySelector('[data-slot="model-used-by"]')?.textContent).toContain("Default");
  expect(dialogButton("Remove model").disabled).toBe(true);
  act(() => dialogButton("Cancel").click());
  await flush();

  // In-use model cannot be turned off.
  act(() => toggleOf("model-a").click());
  await flush();
  expect(saves).toStrictEqual([]);
  expect(host.querySelector('[data-slot="model-in-use"]')?.textContent).toBe("In use by Routing (default model). Change that first.");

  // Unused model turns off in place without deleting or adding a Disabled tag, then turns back on.
  act(() => toggleOf("model-c").click());
  await flush();
  expect(saves.at(-1)?.find((m) => m.modelId === "model-c")?.enabled).toBe(false);
  expect(row(host, "model-c").getAttribute("data-disabled")).toBe("true");
  expect(toggleOf("model-c").getAttribute("aria-checked")).toBe("false");
  expect(row(host, "model-c").textContent).not.toContain("Disabled");

  act(() => toggleOf("model-c").click());
  await flush();
  expect(saves.at(-1)?.find((m) => m.modelId === "model-c")?.enabled).toBeUndefined();
  expect(row(host, "model-c").getAttribute("data-disabled")).toBeNull();
  expect(toggleOf("model-c").getAttribute("aria-checked")).toBe("true");

  // Explicit Remove model inside the editor deletes the unused model.
  await edit(host, "model-c");
  expect(dialogButton("Remove model").disabled).toBe(false);
  act(() => dialogButton("Remove model").click());
  await flush();
  expect(saves.at(-1)?.map((m) => m.modelId)).toStrictEqual(["model-a", "model-b", "embed-1"]);
  expect(host.querySelector('[data-model-row="model-c"]') === null).toBe(true);
});

test("opening a model hidden by an active kind filter resets the filter and opens its inline editor", async () => {
  const mixedModels: ModelForm[] = [
    { id: "r1", modelId: "model-a", input: ["text", "image"], supportsReasoning: true, protocol: "responses", kind: "chat" },
    { id: "r2", modelId: "embed-1", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "embedding" }
  ];
  let setOpenModel!: (id: string | null) => void;
  function FilterHarness() {
    const [openModel, setOpen] = useState<string | null>(null);
    setOpenModel = setOpen;
    return (
      <ProviderModels
        providerKey="proxy"
        providerLabel="Proxy"
        providerType="custom"
        models={mixedModels}
        config={config}
        catalog={{ models: [], source: "configured" }}
        locked={false}
        pricing={null}
        openModel={openModel}
        onOpenModelDone={() => setOpen(null)}
        onRefreshCatalog={() => {}}
        onSaveModels={async () => {}}
      />
    );
  }
  const { host } = mount(<FilterHarness />);
  // Filter to Chat models only -> embed-1 is hidden.
  const chatFilter = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-slot="model-kind-filter"] button')).find((el) =>
    el.textContent?.includes("Chat")
  )!;
  act(() => chatFilter.click());
  await flush();
  expect(host.querySelector('[data-model-row="embed-1"]') === null).toBe(true);

  // Deep-link / rail search jump to embed-1 resets the filter, opens its editor, and scrolls it into view.
  const scrolled: string[] = [];
  const scrollDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const origRaf = globalThis.requestAnimationFrame;
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      if (this.dataset.modelRow) scrolled.push(this.dataset.modelRow);
    }
  });
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  }) as typeof requestAnimationFrame;
  try {
    act(() => setOpenModel("embed-1"));
    await flush();
    expect(host.querySelector('[data-model-row="embed-1"]') !== null).toBe(true);
    expect(document.querySelector('[data-slot="model-editor"]') !== null).toBe(true);
    expect(host.querySelector('[data-model-row="embed-1"] button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("true");
    expect(scrolled).toEqual(["embed-1"]);
  } finally {
    if (scrollDesc) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollDesc);
    else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    globalThis.requestAnimationFrame = origRaf;
  }
});

test("a completed model save does not close another model's editor or allow switching rows mid-save", async () => {
  let resolveSave!: () => void;
  let setOpenModel!: (id: string | null) => void;
  function RaceHarness() {
    const [models, setModels] = useState(MODELS);
    const [openModel, setOpen] = useState<string | null>(null);
    setOpenModel = setOpen;
    return (
      <ProviderModels
        providerKey="proxy"
        providerLabel="Proxy"
        providerType="custom"
        models={models}
        config={config}
        catalog={{ models: [], source: "configured" }}
        locked={false}
        pricing={null}
        openModel={openModel}
        onOpenModelDone={() => setOpen(null)}
        onRefreshCatalog={() => {}}
        onSaveModels={(next) => new Promise<void>((resolve) => {
          resolveSave = () => {
            setModels(next);
            resolve();
          };
        })}
      />
    );
  }
  const { host } = mount(<RaceHarness />);
  await edit(host, "model-b");
  act(() => radio("Chat Completions").click());
  act(() => dialogButton("Save").click());
  await flush();

  // Clicking another row while model-b's save is in flight stays on model-b's saving editor.
  act(() => row(host, "model-c").querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await flush();
  expect(row(host, "model-b").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
  expect(row(host, "model-c").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");

  // Even if navigation switches to model-c mid-save, model-b's save finishing must not close model-c's editor.
  act(() => setOpenModel("model-c"));
  await flush();
  expect(row(host, "model-c").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
  await act(async () => { resolveSave(); });
  await flush();
  expect(row(host, "model-c").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
  expect(dialog() !== null).toBe(true);
});

test("the Add models button cannot close the picker while its save is in flight", async () => {
  let rejectSave!: (err: Error) => void;
  function AddHarness() {
    return (
      <ProviderModels
        providerKey="proxy"
        providerLabel="Proxy"
        providerType="custom"
        models={MODELS}
        config={config}
        catalog={{ models: [{ id: "new-model", input: ["text"] }], source: "live" }}
        locked={false}
        pricing={null}
        onRefreshCatalog={() => {}}
        onSaveModels={() => new Promise<void>((_, reject) => {
          rejectSave = reject;
        })}
      />
    );
  }
  const { host } = mount(<AddHarness />);
  const addButton = () => Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === "Add models")!;
  act(() => addButton().click());
  await flush();
  const picker = () => document.querySelector<HTMLElement>('[data-slot="add-models-panel"]');
  expect(picker() !== null).toBe(true);

  const checkbox = picker()!.querySelector<HTMLInputElement>('[data-catalog-item="new-model"] input[type="checkbox"]')!;
  act(() => checkbox.click());
  await flush();
  const confirm = Array.from(picker()!.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === "Add 1 model")!;
  act(() => confirm.click());
  await flush();

  // While save is pending, the toolbar Add models button is disabled and clicking it keeps the picker open.
  expect(addButton().disabled).toBe(true);
  act(() => addButton().click());
  await flush();
  expect(picker() !== null).toBe(true);

  // When the save fails, the picker stays open with its selection and inline error.
  await act(async () => { rejectSave(new Error("add failed")); });
  await flush();
  expect(picker() !== null).toBe(true);
  expect(picker()!.querySelector<HTMLInputElement>('[data-catalog-item="new-model"] input[type="checkbox"]')?.checked).toBe(true);
  expect(inlineError(picker())).toEqual({ message: "Couldn't save.", detail: "add failed" });
  expect(addButton().disabled).toBe(false);
});

test("switching kind filters while a model editor has unsaved changes preserves the draft when returning", async () => {
  const mixedModels: ModelForm[] = [
    { id: "r1", modelId: "chat-1", input: ["text", "image"], supportsReasoning: true, protocol: "responses", kind: "chat" },
    { id: "r2", modelId: "embed-1", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "embedding" }
  ];
  const host = render(mixedModels);
  await edit(host, "chat-1");
  act(() => radio("Messages").click());
  await flush();
  expect(radio("Messages").getAttribute("aria-checked")).toBe("true");

  const filterBtn = (label: string) =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('[data-slot="model-kind-filter"] button')).find((el) =>
      el.textContent?.includes(label)
    )!;
  // Filter to Embedding: chat-1 row is hidden, editor stays mounted behind hidden wrapper.
  act(() => filterBtn("Embedding").click());
  await flush();
  expect(host.querySelector('[data-model-row="chat-1"]') === null).toBe(true);

  // Return to All: chat-1 editor is still open with the unsaved Messages protocol intact.
  act(() => filterBtn("All").click());
  await flush();
  expect(host.querySelector('[data-model-row="chat-1"]') !== null).toBe(true);
  expect(radio("Messages").getAttribute("aria-checked")).toBe("true");
});

test("Cindy model rows show concrete protocol tags for all chat models", () => {
  const cindyModels: ModelForm[] = [
    { id: "c2", modelId: "resp-model", input: ["text"], supportsReasoning: true, protocol: "responses", kind: "chat" },
    { id: "c3", modelId: "chat-model", input: ["text"], supportsReasoning: true, protocol: "chat", kind: "chat" },
    { id: "c4", modelId: "msg-model", input: ["text"], supportsReasoning: true, protocol: "messages", kind: "chat" }
  ];
  const host = render(cindyModels, false, config, { providerType: "cindy" });
  const rowText = (id: string) => host.querySelector(`[data-model-row="${id}"]`)?.textContent ?? "";
  expect(rowText("resp-model")).toContain("Responses");
  expect(rowText("chat-model")).toContain("Chat Completions");
  expect(rowText("msg-model")).toContain("Messages");
});

test("closing the model editor or Add models dialog restores keyboard focus to the invoking trigger", async () => {
  const host = render();
  const editTrigger = row(host, "model-b").querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  act(() => { editTrigger.focus(); });
  expect(document.activeElement === editTrigger).toBe(true);
  act(() => { editTrigger.click(); });
  await flush();
  expect(dialog() !== null).toBe(true);
  act(() => { dialogButton("Cancel").click(); });
  await flush();
  expect(dialog() === null).toBe(true);
  expect(document.activeElement === editTrigger).toBe(true);

  const addTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (el) => el.textContent?.trim() === "Add models"
  )!;
  act(() => { addTrigger.focus(); });
  expect(document.activeElement === addTrigger).toBe(true);
  act(() => { addTrigger.click(); });
  await flush();
  const picker = document.querySelector<HTMLElement>('[data-slot="add-models-panel"]');
  expect(picker !== null).toBe(true);
  const cancelPicker = Array.from(picker!.querySelectorAll<HTMLButtonElement>("button")).find(
    (el) => el.textContent?.trim() === "Cancel"
  )!;
  act(() => { cancelPicker.click(); });
  await flush();
  expect(document.querySelector('[data-slot="add-models-panel"]') === null).toBe(true);
  expect(document.activeElement === addTrigger).toBe(true);
});

test("legacy bare memory.embedding.model blocks disabling and removing the matching model on the first embedding-capable provider", async () => {
  const bareConfig = {
    models: {
      default: { model: "proxy/model-a", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        proxy: { type: "custom", baseURL: "https://gw.example/v1", models: [{ id: "embed-1", input: ["text"], kind: "embedding" }], apiKeyConfigured: true }
      }
    },
    agent: { modelOverrides: { manager: false, worker: false, personal: false }, managerModel: { model: "proxy/model-a" }, managerModelFallbacks: [], workerModel: { model: "proxy/model-a" }, workerModelFallbacks: [], personalModel: { model: "proxy/model-a" }, personalModelFallbacks: [] },
    memory: { embedding: { model: "embed-1" } }
  } as unknown as SettingsConfigResponse;
  const host = render(
    [{ id: "r-emb", modelId: "embed-1", input: ["text"], supportsReasoning: false, protocol: "responses", kind: "embedding" }],
    false,
    bareConfig
  );
  act(() => row(host, "embed-1").querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  await flush();
  expect(saves).toStrictEqual([]);
  expect(host.querySelector('[data-slot="model-in-use"]')?.textContent).toBe("In use by Memory embeddings. Change that first.");
  await edit(host, "embed-1");
  expect(dialog()!.querySelector('[data-slot="model-used-by"]')?.textContent).toContain("Memory");
  expect(dialogButton("Remove model").disabled).toBe(true);
});

test("ModelRow isolates the switch hit zone and mobile Add models renders inside a BottomSheet", async () => {
  const origMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 767px") || query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  try {
    const host = render();
    const switchZone = row(host, "model-c").querySelector<HTMLElement>('[data-slot="model-switch-zone"]');
    expect(switchZone).not.toBeNull();
    expect(switchZone!.querySelector('[role="switch"]')).not.toBeNull();
    // Clicking the switch toggles enabled without opening the row editor.
    act(() => switchZone!.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await flush();
    expect(dialog()).toBeNull();
    expect(saves).toHaveLength(1);
    expect(saves[0]!.find((m) => m.modelId === "model-c")?.enabled).toBe(false);

    // Clicking Add models on mobile opens inside a BottomSheet (not inline in the card).
    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) => el.textContent?.trim() === "Add models"
    )!;
    act(() => addBtn.click());
    await settleUntil(() => document.querySelector('[data-slot="add-models-sheet"]') !== null, "add models sheet mounted");
    const sheet = document.querySelector<HTMLElement>('[data-slot="add-models-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet!.hasAttribute("data-vaul-no-drag")).toBe(false);
    expect(sheet!.querySelector('[data-slot="add-models-panel"]')).not.toBeNull();
    expect(host.querySelector('[data-slot="add-models-panel"]') === null).toBe(true);

    // While a save is in flight, the sheet disables drag/dismissal so swiping down
    // cannot displace the sheet and hide an error if the save fails.
    nextSave = "hold";
    const byIdInput = sheet!.querySelector<HTMLInputElement>("[data-custom-model]")!;
    typeInto(byIdInput, "model-new");
    const addByIdBtn = Array.from(sheet!.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) => el.textContent?.trim() === "Add"
    )!;
    act(() => addByIdBtn.click());
    const saveBtn = Array.from(sheet!.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) => el.textContent?.trim() === "Add 1 model"
    )!;
    act(() => saveBtn.click());
    await flush();
    expect(sheet!.hasAttribute("data-vaul-no-drag")).toBe(true);
    expect(sheet!.querySelector<HTMLButtonElement>('[aria-label="Close"]')?.disabled).toBe(true);
    nextSave = "land";
    act(() => release());
    await flush();
    expect(document.querySelector('[data-slot="add-models-sheet"]') === null).toBe(true);
  } finally {
    window.matchMedia = origMatchMedia;
  }
});

test("mobile Manage models sheet keeps model list scrollable across multi-step iOS keyboard resizes while searching", async () => {
  const origMatchMedia = window.matchMedia;
  const origInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const origVV = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const listeners = new Map<string, Set<EventListener>>();
  const vvState = { width: 390, height: 844, offsetTop: 0 };
  const fakeVV = {
    get width() { return vvState.width; },
    get height() { return vvState.height; },
    get offsetTop() { return vvState.offsetTop; },
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    }
  };
  const emitVV = (type: "resize" | "scroll") => {
    for (const fn of listeners.get(type) ?? []) fn(new Event(type));
  };

  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 767px") || query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  Object.defineProperty(window, "innerHeight", { configurable: true, get: () => 844 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: fakeVV });

  try {
    const host = render(MODELS, false, config, {
      catalog: {
        source: "live",
        models: [
          { id: "model-a", input: ["text", "image"], supportsReasoning: true },
          { id: "model-d", input: ["text"], supportsReasoning: false },
          { id: "dec-1", input: ["text"], supportsReasoning: false, kind: "decision" }
        ]
      }
    });
    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) => el.textContent?.trim() === "Add models"
    )!;
    act(() => addBtn.click());
    await settleUntil(() => document.querySelector('[data-slot="add-models-sheet"]') !== null, "add models sheet mounted");

    const sheet = document.querySelector<HTMLElement>('[data-slot="add-models-sheet"]')!;
    const scroll = sheet.querySelector<HTMLElement>('[data-slot="add-models-scroll"]')!;
    const searchInput = sheet.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    expect(scroll !== null).toBe(true);
    // Secondary chrome (kind filters, summary, custom model input) scrolls with the list on
    // mobile so pinned chrome never squeezes the list to 0px when the soft keyboard opens.
    expect(scroll.querySelector('[data-slot="model-kind-filter"]') !== null).toBe(true);
    expect(scroll.querySelector('[data-slot="picker-selection-summary"]') !== null).toBe(true);
    expect(scroll.querySelector("[data-custom-model]") !== null).toBe(true);
    expect(scroll.contains(searchInput)).toBe(false);
    // 16px on touch prevents iOS Safari auto-zoom on focus.
    expect(searchInput.className).toContain("pointer-coarse:text-base");
    expect(scroll.querySelector<HTMLInputElement>("[data-custom-model]")!.className).toContain("pointer-coarse:text-base");

    // Simulate a 2-step iOS soft keyboard animation (e.g. keyboard + Chinese IME bar):
    // vaul's built-in repositionInputs toggles keyboardIsOpen back to false on step 2,
    // whereas BottomSheet tracks visualViewport statelessly and stays lifted above it.
    act(() => searchInput.focus());
    vvState.height = 500;
    act(() => emitVV("resize"));
    expect(sheet.getAttribute("data-keyboard-open")).toBe("true");
    expect(sheet.style.bottom).toBe("344px");

    vvState.height = 390;
    act(() => emitVV("resize"));
    expect(sheet.getAttribute("data-keyboard-open")).toBe("true");
    expect(sheet.style.bottom).toBe("454px");
    expect(sheet.style.maxHeight).toContain("390px");
    expect(sheet.className).not.toContain("pb-[env(safe-area-inset-bottom)]");

    // Typing in search filters the list cleanly without losing matching rows.
    typeInto(searchInput, "model-d");
    await flush();
    expect(Array.from(scroll.querySelectorAll("[data-catalog-item]")).map((el) => el.getAttribute("data-catalog-item")))
      .toEqual(["model-d"]);

    // Closing the soft keyboard restores normal sheet positioning and bottom safe-area inset.
    vvState.height = 844;
    act(() => emitVV("resize"));
    expect(sheet.getAttribute("data-keyboard-open") === null).toBe(true);
    expect(sheet.style.bottom).toBe("");
    expect(sheet.style.maxHeight).toBe("");
    expect(sheet.className).toContain("pb-[env(safe-area-inset-bottom)]");
  } finally {
    window.matchMedia = origMatchMedia;
    if (origInnerHeight) Object.defineProperty(window, "innerHeight", origInnerHeight);
    if (origVV) Object.defineProperty(window, "visualViewport", origVV);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  }
});
