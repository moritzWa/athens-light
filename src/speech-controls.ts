import type { Reader, ReaderView } from "./speech";

const icons = {
  play: '<svg viewBox="0 0 20 20" class="speech-play" aria-hidden="true"><path d="M5 4v12l10-6Z" fill="currentColor" stroke-linejoin="round"/></svg>',
  pause: '<svg viewBox="0 0 20 20" class="speech-pause" aria-hidden="true"><path d="M7 5v10m6-10v10" stroke-width="3"/></svg>',
  slower: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 10h10"/></svg>',
  faster: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 10h10m-5-5v10"/></svg>',
  exit: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>',
};

/** Seconds as m:ss, or h:mm:ss from an hour up. */
export function clock(seconds: number) {
  const whole = Math.max(0, Math.round(seconds));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(whole / 3600);
  return hours ? `${hours}:${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}` : `${Math.floor(whole / 60)}:${pad(whole % 60)}`;
}

export function mountSpeechControls(reader: Reader) {
  const root = document.createElement("div");
  root.className = "speech-controls";
  root.setAttribute("role", "toolbar");
  root.setAttribute("aria-label", "Reader mode");
  root.hidden = true;

  const button = (label: string, html: string, action: () => void) => {
    const element = document.createElement("button");
    element.type = "button";
    element.setAttribute("aria-label", label);
    element.title = label;
    element.innerHTML = html;
    element.addEventListener("click", action);
    return element;
  };
  // Don't replace the click target on each progress update. The button owns hit-testing
  // even if the icon changes while the pointer is down.
  const toggle = button("Pause", icons.play + icons.pause, reader.toggle);
  const slower = button("Slower", icons.slower, reader.slower);
  const faster = button("Faster", icons.faster, reader.faster);
  const exit = button("Exit reader mode", icons.exit, reader.exit);
  const rate = document.createElement("span");
  rate.className = "speech-rate";
  const message = document.createElement("span");
  message.className = "speech-message";
  message.setAttribute("role", "status");
  const progress = document.createElement("span");
  progress.className = "speech-progress";
  progress.setAttribute("aria-label", "Reading progress");
  const percent = document.createElement("span");
  const time = document.createElement("span");
  progress.append(percent, time);
  const rail = document.createElement("div");
  rail.className = "speech-rail";
  rail.append(toggle, faster, rate, slower, exit);
  root.append(progress, rail, message);
  // Clicking a control must not move the caret out of the document.
  root.addEventListener("mousedown", event => event.preventDefault());
  document.body.append(root);

  function render({ state, rate: speed, message: text, progress: done, total }: ReaderView) {
    const active = state !== "idle";
    root.hidden = !active && !text;
    rail.hidden = !active;
    const label = state === "playing" || state === "loading" ? "Pause" : state === "paused" ? "Resume" : "Read from cursor";
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    rate.textContent = `${speed.toFixed(1)}×`;
    message.textContent = text;
    message.hidden = !text;
    percent.textContent = `${Math.min(100, Math.floor(done * 100))}%`;
    time.textContent = clock(total);
    progress.title = `Estimated read time at ${speed.toFixed(1)}×`;
    progress.hidden = state === "idle" || state === "ready" || !!text;
    root.dataset.state = state;
  }
  render(reader.view());
  const unsubscribe = reader.subscribe(render);

  return { destroy: () => { unsubscribe(); root.remove(); } };
}
