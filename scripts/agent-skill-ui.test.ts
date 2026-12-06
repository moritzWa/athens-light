import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { mountAgentSkill, type SkillBackend, type SkillStatus } from "../src/agent-skill-ui";

const claude = "/Users/x/.claude/skills/athens-light";
const opencode = "/Users/x/.config/opencode/skills/athens-light";

function setup(initial: SkillStatus) {
  const dom = new JSDOM("<body><div id='editor'></div></body>");
  (globalThis as any).document = dom.window.document;
  let status = initial;
  const calls: string[] = [];
  const to = (name: string, answer: SkillStatus["answer"]) => async () => {
    calls.push(name);
    status = { ...status, answer };
    return status;
  };
  const backend: SkillBackend = { status: async () => status, install: to("install", "installed"), uninstall: to("uninstall", "skipped"), skip: to("skip", "skipped") };
  const box = () => dom.window.document.querySelector("#agent-skill")!;
  const click = async (label: string) => {
    [...box().querySelectorAll("button")].find(b => b.textContent === label)!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { dom, backend, calls, box, click, parent: dom.window.document.getElementById("editor")! };
}

test("first run offers the install, says what it does, and installs only on Install", async () => {
  const t = setup({ answer: null, targets: [claude, opencode] });
  await mountAgentSkill(t.parent, t.backend);
  expect(t.box().textContent).toContain("athens-light");
  expect(t.box().textContent).toContain("~/.claude/skills");
  expect(t.box().textContent).toContain("~/.config/opencode/skills");
  expect(t.calls).toEqual([]);
  await t.click("Install");
  expect(t.calls).toEqual(["install"]);
  expect(t.box().textContent).toContain("edit open files in place");
  await t.click("Uninstall");
  expect(t.calls).toEqual(["install", "uninstall"]);
  expect(t.box().textContent).toContain("Tell coding agents not to overwrite open files");
  t.dom.window.close();
});

test("Not now skips without installing and leaves a way back", async () => {
  const t = setup({ answer: null, targets: [claude] });
  await mountAgentSkill(t.parent, t.backend);
  await t.click("Not now");
  expect(t.calls).toEqual(["skip"]);
  expect([...t.box().querySelectorAll("button")].map(b => b.textContent)).toEqual(["Tell coding agents not to overwrite open files"]);
  t.dom.window.close();
});

test("nothing shows when no coding agent is installed", async () => {
  const t = setup({ answer: null, targets: [] });
  await mountAgentSkill(t.parent, t.backend);
  expect(t.box().children.length).toBe(0);
  t.dom.window.close();
});
