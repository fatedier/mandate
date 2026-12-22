import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ProjectsPage } from "@/routes/projects/ProjectsPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useProjectsStore } from "@/store/projects";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { clientProject } from "../helpers/client-builders.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  act(() => {
    useProjectsStore.getState().setProjectsState([]);
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
  });
});

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-slot="project-row"][data-project-id="${id}"]`)!;
const facts = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-slot="project-row-fact"]')].map((n) => n.textContent?.trim());
test("a row's last activity is its threads' activity, never an archiving", async () => {
  mockFetch(() => jsonResponse({ ok: true }));
  act(() => {
    useProjectsStore.getState().setProjectsState([clientProject("prj_atlas", { name: "atlas-api" })]);
    useManagerThreadsStore.getState().replaceAll([]);
    useManagerThreadsStore.setState({ archived: [], archivedLoaded: true });
  });
  const { host } = await mountAsync(<MemoryRouter initialEntries={["/projects"]}><ProjectsPage /></MemoryRouter>);
  act(() => useManagerThreadsStore.setState({
    archived: [{ id: "thr_old", title: "Old", archivedAt: ago(0.5), lastActivityAt: ago(50), workers: 1, canvases: 0, labels: [], projects: ["atlas-api"] }]
  }));
  expect(facts(row(host, "prj_atlas")).at(-1)).toBe("2d ago");
});

test("idle project row hides empty dash cells below 44rem and exposes full name and path tooltips", async () => {
  mockFetch(() => jsonResponse({ ok: true }));
  act(() => {
    useProjectsStore.getState().setProjectsState([
      clientProject("prj_idle", { name: "very-long-idle-project", workingDir: "/home/dev/work/very-long-idle-project" })
    ]);
    useManagerThreadsStore.getState().replaceAll([]);
    useManagerThreadsStore.setState({ archived: [], archivedLoaded: true });
  });
  const { host } = await mountAsync(<MemoryRouter initialEntries={["/projects"]}><ProjectsPage /></MemoryRouter>);
  const r = row(host, "prj_idle");
  expect(r.querySelector<HTMLElement>('[data-slot="project-row-name"]')?.getAttribute("title")).toBe(
    "very-long-idle-project — /home/dev/work/very-long-idle-project"
  );
  const factWrappers = [...r.querySelectorAll<HTMLElement>('[data-slot="project-row-fact"]')].map((el) => el.parentElement!.className);
  expect(factWrappers.every((cls) => cls.includes("hidden") && cls.includes("@[44rem]:flex"))).toBe(true);
});

test("desktop places projects summary inline in PaneHeaderTitle; phone keeps it in page body", async () => {
  mockFetch(() => jsonResponse({ ok: true }));
  act(() => {
    useProjectsStore.getState().setProjectsState([clientProject("prj_atlas", { name: "atlas-api" })]);
    useManagerThreadsStore.getState().replaceAll([]);
    useManagerThreadsStore.setState({ archived: [], archivedLoaded: true });
  });
  const desktop = await mountAsync(
    <MemoryRouter initialEntries={["/projects"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <ProjectsPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  expect(desktop.host.querySelectorAll('[data-slot="projects-summary"]').length).toBe(1);
  expect(desktop.host.querySelector('[data-slot="pane-title"] [data-slot="projects-summary"]')?.textContent).toContain("1 project");

  runCleanups();
  onCleanup(fakePhoneWidth());
  const mobile = await mountAsync(
    <MemoryRouter initialEntries={["/projects"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <ProjectsPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  expect(mobile.host.querySelector('[data-slot="pane-title"] [data-slot="projects-summary"]') === null).toBe(true);
  expect(mobile.host.querySelectorAll('[data-slot="projects-summary"]').length).toBe(1);
});
