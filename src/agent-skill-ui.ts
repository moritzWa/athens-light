export type SkillStatus = { answer: "installed" | "skipped" | null; targets: string[] };
export type SkillBackend = {
  status: () => Promise<SkillStatus>;
  install: () => Promise<SkillStatus>;
  uninstall: () => Promise<SkillStatus>;
  skip: () => Promise<SkillStatus>;
};

// Opt-in setup for coding agents, on the start screen: an instruction file that tells them to edit
// the documents open here in place. Shown once until answered, then a quiet line to undo or redo it.
export async function mountAgentSkill(parent: HTMLElement, backend: SkillBackend): Promise<void> {
  const box = document.createElement("div");
  box.id = "agent-skill";
  parent.append(box);

  const button = (label: string, run: () => Promise<SkillStatus>, quiet = false) => {
    const el = document.createElement("button");
    el.textContent = label;
    el.className = quiet ? "quiet" : "";
    el.addEventListener("click", async () => {
      el.disabled = true;
      try {
        render(await run());
      } catch (error) {
        el.disabled = false;
        box.dataset.error = String(error);
      }
    });
    return el;
  };
  const line = (text: string) => {
    const p = document.createElement("p");
    p.textContent = text;
    return p;
  };

  function render(status: SkillStatus) {
    box.replaceChildren();
    delete box.dataset.error;
    if (!status.targets.length) return;
    const where = status.targets.map(path => path.replace(/^.*?(\/\.[^/]+.*)\/athens-light$/, "~$1")).join(" and ");
    if (status.answer === null) {
      box.append(
        line("Coding agents can overwrite a file you have open here."),
        line(`Install a short instruction that tells Claude Code and OpenCode to edit open files in place instead. It adds one folder, athens-light, to ${where}. Nothing else changes, and you can remove it any time.`),
        button("Install", backend.install),
        button("Not now", backend.skip, true),
      );
    } else if (status.answer === "installed") {
      box.append(line("Coding agents are told to edit open files in place."), button("Uninstall", backend.uninstall, true));
    } else {
      box.append(button("Tell coding agents not to overwrite open files", backend.install, true));
    }
  }

  try {
    render(await backend.status());
  } catch (error) {
    console.warn("Could not read the agent setup", error);
  }
}
