export function applyFontSize(points: number) {
  document.documentElement.style.setProperty("--font-size", `${points}pt`);
  // Table handles and the comment margin are placed from measured layout.
  window.dispatchEvent(new Event("resize"));
}
