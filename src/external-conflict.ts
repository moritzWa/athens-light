export type ConflictChoice = "mine" | "theirs" | "both";

const ICONS: Record<ConflictChoice, string> = {
  mine: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  theirs: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v7M5 7.5l3 3 3-3M3.5 13h9"/></svg>',
  both: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 6h6.5v6.5H6zM10 6V3.5H3.5V10H6"/></svg>',
};

// Shown when the file changed on disk and some of the editor's edits clash with that change.
// The window keeps the user's text. Autosave stays paused until one of the three choices is made.
export function showConflict(document: Document, choose: (choice: ConflictChoice) => void): () => void {
  const bar = document.createElement("div");
  bar.id = "external-conflict";
  bar.setAttribute("role", "alert");
  const message = document.createElement("span");
  message.textContent = "This file changed outside Athens Light, and some of its changes clash with your edits. Your text is kept here.";
  bar.append(message);
  const choices: [ConflictChoice, string, string][] = [
    ["mine", "Keep mine", "Save what is in this window over the file"],
    ["theirs", "Take theirs", "Show the file as it is on disk. My version stays in the edit history"],
    ["both", "Keep both", "Show the file on disk and save my version as a separate file next to it"],
  ];
  const actions = document.createElement("div");
  for (const [choice, label, hint] of choices) {
    const button = document.createElement("button");
    button.insertAdjacentHTML("afterbegin", ICONS[choice]);
    button.append(label);
    button.title = hint;
    button.addEventListener("click", () => choose(choice));
    actions.append(button);
  }
  bar.append(actions);
  document.body.append(bar);
  return () => bar.remove();
}
