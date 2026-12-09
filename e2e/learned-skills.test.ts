import { afterAll, beforeAll, expect, test } from "bun:test";
import type { BrowserContextOptions, Page } from "playwright";
import { startServer, type RunningServer } from "./helpers/server.js";
import { browserForFile } from "./helpers/browser.js";
import { look, trackPageErrors } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { seedProject } from "../tests/helpers/fixtures.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { LearnedSkillStore } from "../src/server/modules/skills/learned-skill-store.js";
import { waitFor } from "./helpers/wait.js";

// Memory → Skills on a real server: the list, a skill's text and History,
// a revision's change, a notice's link landing on History, the review in
// Activity and Settings → Skills' line — on a desktop and on a phone, where
// nothing may widen the page.
const browser = browserForFile();
let server: RunningServer;
let release = "";
let renewal = "";

// A command line far wider than a phone, in the text and in the change.
const LONG = "openssl x509 -in /etc/kitchen/certs/main-kitchen-primary-certificate-chain.pem -noout -enddate -checkend 2592000 && systemctl reload main-kitchen.service";
const BODY_1 = `## Steps\n\n1. Tag the release.\n2. Build.\n\n\`\`\`\n${LONG}\n\`\`\``;
const BODY_2 = `## Steps\n\n1. Tag the release.\n2. Build and sign.\n\n\`\`\`\n${LONG}\n\`\`\``;
const LONG_REF = "very-long-certificate-renewal-troubleshooting-checklist-v2026.md"; // 64 chars (max permitted)
const LONG_PROJECT = "main-kitchen-certificate-rotation-for-every-branch";

beforeAll(async () => {
  server = await startServer({
    configured: true,
    seed: (dataDir) => {
      const store = new MandateStore(dataDir);
      const project = seedProject(new ProjectsStore(store.db), { name: LONG_PROJECT, tmuxSessionName: "md-skills-e2e" });
      const manager = new AgentStore(store.db).createManagerThread("Bakery");
      const skills = new LearnedSkillStore(store.db, () => new Set());
      const made = skills.create({ name: "release-steps", description: "Cut a release of the kitchen.", body: BODY_1, references: { "troubleshooting.md": "# Troubleshooting\n\nCheck signing cert expiry." }, where: { scope: "user" }, by: "review", threadId: manager.id, reason: "Kept the order that worked." });
      if (!made.ok) throw new Error(made.message);
      release = made.skill.id;
      skills.change(release, 1, { body: BODY_2, references: { "troubleshooting.md": "# Troubleshooting\n\nCheck signing cert expiry and clock skew.", "ci-errors.md": "# CI Errors\n\nRetry once on flaky mirror.", [LONG_REF]: "# Long checklist\n\nAll steps fit cleanly." }, change: "patch", by: "agent", threadId: manager.id, reason: "Unsigned builds are refused." });
      const local = skills.create({ name: "cert-renewal", description: "Renew the kitchen's certificates in every branch.", body: "1. Stop the ovens.\n2. Renew.", where: { scope: "project", projectId: project }, by: "agent", threadId: manager.id, reason: "The user asked." });
      if (!local.ok) throw new Error(local.message);
      renewal = local.skill.id;
      const run = skills.requestReview({ threadId: manager.id, requestedBy: manager.id, focus: "the release order", fromSeq: 1, toSeq: 1 });
      skills.startReview(run.id, "stub", "stub");
      skills.finishReview(run.id, { status: "succeeded", outcome: "created", skillId: release, revision: 1, reason: "Kept the order that worked." });
      // A tidy of all skills that rewrote one of them.
      const tidy = skills.startTidy("stub", "stub");
      skills.change(local.skill.id, 1, { body: "1. Stop the ovens.\n2. Renew.\n3. Start the ovens.", change: "rewrite", by: "tidy", runId: tidy.id, reason: "The ovens have to come back on." });
      skills.finishTidy(tidy.id, { status: "succeeded", changes: 1, reason: "Rewrote cert-renewal as one procedure.", changed: [{ skillId: local.skill.id, revision: 2 }] });
      // An earlier tidy that changed three skills with long names: on a phone its links wrap.
      const wide = skills.startTidy("stub", "stub");
      const names = ["main-kitchen-certificate-rotation-steps", "main-kitchen-release-coordination-steps", "main-kitchen-supplier-check-steps"];
      const wrote = names.map((name) => {
        const m = skills.create({ name, description: "A kitchen procedure.", body: "1. Look.", where: { scope: "user" }, by: "review", reason: "Created." });
        if (!m.ok) throw new Error(m.message);
        const c = skills.change(m.skill.id, 1, { body: "1. Look closely.", change: "rewrite", by: "tidy", runId: wide.id, reason: "Plainer." });
        if (!c.ok) throw new Error(c.message);
        return { skillId: c.skill.id, revision: c.skill.revision };
      });
      skills.finishTidy(wide.id, { status: "succeeded", changes: 3, reason: "Rewrote three kitchen procedures.", changed: wrote });
      store.db.close();
    }
  });
}, 60_000);
afterAll(() => server?.cleanup());

const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const DESKTOP: BrowserContextOptions = { viewport: { width: 1440, height: 900 } };

async function open(options: BrowserContextOptions, path: string) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  await page.goto(server.baseUrl + path);
  return { page, errors, close: () => context.close() };
}

const row = (page: Page, name: string) => page.locator('[data-slot="skill-row"]').filter({ hasText: name });

for (const [device, options] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test(`${device}: the list opens a skill, its History and a revision's change, and Back returns`, async () => {
    const { page, errors, close } = await open(options, "/memory");
    await page.getByRole("button", { name: "Skills", exact: true }).click();
    await waitFor(row(page, "release-steps"));
    expect(await row(page, "release-steps").textContent()).toContain("v2");
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, `skills-list-${device}`);

    await row(page, "release-steps").locator("button").click();
    await waitFor(page.getByText("Build and sign."));
    await waitFor(page.locator('[data-slot="skill-facts"]'));
    expect(await page.locator('[data-slot="skill-facts"]').textContent()).toContain("Created by Skill review of Bakery");
    await waitFor(page.locator('[data-slot="skill-references-strip"]'));
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, `skills-text-${device}`);

    if (device === "desktop") {
      // Desktop master-detail keeps the list visible beside the detail and lets
      // the user switch skills in place or filter via search without leaving.
      await waitFor(page.locator('[data-slot="skills-workbench"]'));
      await row(page, "cert-renewal").locator("button").click();
      await waitFor(page.getByText("Start the ovens."));
      await row(page, "release-steps").locator("button").click();
      await waitFor(page.getByText("Build and sign."));
    }

    await page.locator('[data-slot="skill-tabs"] button').filter({ hasText: "References" }).click();
    await waitFor(page.locator('[data-slot="skill-references-view"]').getByText("Retry once on flaky mirror."));
    expect(page.url()).toContain(`skill=${release}&ref=ci-errors.md`);
    expect(await pageOverflow(page)).toEqual([]);

    await page.locator('[data-slot="skill-tabs"] button').filter({ hasText: "History" }).click();
    const diff = page.locator('[data-slot="revision-diff"]');
    await waitFor(diff.getByText("2. Build and sign."));
    await waitFor(diff.getByText("references/troubleshooting.md"));
    expect(page.url()).toContain(`skill=${release}&revision=2`);
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, `skills-history-${device}`);

    await page.goBack();
    await waitFor(row(page, "release-steps"));
    expect(errors).toEqual([]);
    await close();
  });
}

test("phone: a skill of a project with a long name stays inside its row", async () => {
  const { page, close } = await open(PHONE, "/memory?view=skills");
  // Both available skills are listed, the project's long name cut.
  await waitFor(row(page, "release-steps"));
  await waitFor(row(page, "cert-renewal"));
  expect(await pageOverflow(page)).toEqual([]);
  const fits = await row(page, "cert-renewal").evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll("*")].every((child) => child.getBoundingClientRect().right <= box.right + 0.5);
  });
  expect(fits).toBe(true);
  // The skill's own name keeps half the row: it is not cut for the project's.
  const nameCut = await row(page, "cert-renewal").locator('[data-slot="skill-name"]').evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(nameCut).toBe(false);
  await close();
});

test("a notice's link lands on History at its revision, in light and dark", async () => {
  const { page, errors, close } = await open(DESKTOP, `/memory?view=skills&skill=${release}&revision=1`);
  const open1 = page.locator('[data-slot="skill-revision"][data-open="true"] [data-slot="revision-head"]');
  await waitFor(open1);
  expect(await open1.textContent()).toContain("Revision 1");
  await waitFor(page.locator('[data-slot="revision-diff"]').getByText("2. Build."));
  await page.emulateMedia({ colorScheme: "light" });
  await look(page, "skills-revision-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await look(page, "skills-revision-dark");
  expect(errors).toEqual([]);
  await close();
});

test("Activity shows the review, and its link opens the skill's History", async () => {
  const { page, close } = await open(DESKTOP, "/memory?view=activity");
  const review = page.locator('[data-slot="review-event"]').first();
  await waitFor(review);
  expect(await review.locator('[data-slot="review-title"]').textContent()).toBe("Skill review of Bakery");
  await review.getByRole("button", { name: "Wrote release-steps" }).click();
  await waitFor(page.locator('[data-slot="skill-revision"][data-open="true"]'));
  expect(page.url()).toContain(`skill=${release}&revision=1`);
  await close();
});

test("Activity shows the skill tidy; its link opens the revision it wrote, authored Skill tidy; on a phone it stays inside the page, light and dark", async () => {
  for (const [device, options] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
    for (const colorScheme of ["light", "dark"] as const) {
      const { page, errors, close } = await open({ ...options, colorScheme }, "/memory?view=activity");
      const tidy = page.locator('[data-slot="tidy-event"]').filter({ hasText: "Rewrote cert-renewal as one procedure." });
      await waitFor(tidy);
      expect(await tidy.locator('[data-slot="review-title"]').textContent()).toBe("Skill tidy");
      expect(await pageOverflow(page)).toEqual([]);
      await look(page, `skills-tidy-${device}-${colorScheme}`);
      if (device === "desktop" && colorScheme === "light") {
        await tidy.getByRole("button", { name: "Changed cert-renewal" }).click();
        const open = page.locator('[data-slot="skill-revision"][data-open="true"]');
        await waitFor(open);
        expect(page.url()).toContain(`skill=${renewal}&revision=2`);
        expect(await open.locator('[data-slot="revision-head"]').textContent()).toContain("Skill tidy");
      }
      expect(errors).toEqual([]);
      await close();
    }
  }
}, 60_000);

test("phone: a tidy's links that wrap keep their touch areas apart", async () => {
  const { page, close } = await open(PHONE, "/memory?view=activity");
  const tidy = page.locator('[data-slot="tidy-event"]').filter({ hasText: "Rewrote three kitchen procedures." });
  await waitFor(tidy);
  const boxes = await tidy.locator('[data-slot="review-state"]').evaluateAll((links) => links.map((l) => l.getBoundingClientRect()).map((r) => ({ top: r.top, bottom: r.bottom })));
  expect(boxes.length).toBe(3);
  const rows = [...new Set(boxes.map((b) => Math.round(b.top)))];
  expect(rows.length).toBeGreaterThan(1);
  // A touch area is 44 px tall round each link: the rows sit far enough apart.
  for (let i = 1; i < boxes.length; i++) {
    const [above, below] = [boxes[i - 1]!, boxes[i]!];
    if (Math.round(below.top) === Math.round(above.top)) continue;
    const reach = (b: { top: number; bottom: number }) => Math.max(0, (44 - (b.bottom - b.top)) / 2);
    expect(below.top - reach(below)).toBeGreaterThanOrEqual(above.bottom + reach(above) - 0.5);
  }
  await close();
});

test("Settings → Skills says where learned skills are, and links there", async () => {
  const { page, close } = await open(DESKTOP, "/settings?tab=skills");
  await waitFor(page.getByText("Skills agents learn are on the"));
  await page.getByRole("button", { name: "Memory page, under Skills" }).click();
  await waitFor(row(page, "release-steps"));
  await close();
});

test("desktop: a long skill body scrolls to its bottom (even in a short window) and resets scroll on tab switch", async () => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 600 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  const longDescription = "Long archived skill description explaining every prerequisite and operational check across branches. ".repeat(3).trim();
  const longBody = [
    ...Array.from({ length: 40 }, (_, i) => `### Step ${i + 1}\n\nVerify step ${i + 1} before proceeding.`),
    "END OF SKILL"
  ].join("\n\n");
  const longRef = [
    "# Reference Guide",
    ...Array.from({ length: 40 }, (_, i) => `### Ref Section ${i + 1}\n\nReference detail ${i + 1}.`),
    "END OF REF"
  ].join("\n\n");
  await page.route(`**/api/skills/learned/${release}`, async (route) => {
    const response = await route.fetch();
    const json = await response.json() as { skill: Record<string, unknown>; versions: unknown[] };
    await route.fulfill({
      response,
      json: {
        ...json,
        skill: {
          ...json.skill,
          status: "archived",
          archivedReason: "Superseded by the automated release checklist",
          description: longDescription,
          body: longBody,
          references: [
            { path: "troubleshooting.md", content: longRef, chars: longRef.length },
            { path: "ci-errors.md", content: "# CI Errors\n\nRetry once on flaky mirror.", chars: 41 }
          ]
        }
      }
    });
  });

  await page.goto(`${server.baseUrl}/memory?view=skills&skill=${release}`);
  const scroller = page.locator('[data-slot="skill-body-scroll"]');
  await waitFor(scroller.getByText("Step 1", { exact: true }));
  const metrics = await scroller.evaluate((el) => {
    const before = { clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    el.scrollTop = el.scrollHeight;
    return { before, afterScrollTop: el.scrollTop };
  });
  expect(metrics.before.scrollHeight).toBeGreaterThan(metrics.before.clientHeight);
  expect(metrics.afterScrollTop).toBeGreaterThan(0);

  const end = scroller.getByText("END OF SKILL", { exact: true });
  const visibleInPane = await end.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const pane = el.closest('[data-slot="skill-body-scroll"]')!.getBoundingClientRect();
    return box.top >= pane.top && box.bottom <= pane.bottom + 1;
  });
  expect(visibleInPane).toBe(true);

  // Clicking a reference chip at the bottom of a long skill resets scrollTop
  // so the References header and file chooser start in view.
  await page.locator('[data-slot="skill-references-strip"] button').filter({ hasText: "troubleshooting.md" }).click();
  await waitFor(page.locator('[data-slot="skill-references-view"]').getByText("Reference Guide"));
  const afterTabSwitch = await scroller.evaluate((el) => el.scrollTop);
  expect(afterTabSwitch).toBe(0);

  expect(await pageOverflow(page)).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});
