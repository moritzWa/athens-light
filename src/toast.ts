function createToast(document: Document, duration: number) {
  const window = document.defaultView!;
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.setAttribute("aria-atomic", "true");
  document.body.append(toast);
  let timer: number | undefined;

  return (message: string) => {
    window.clearTimeout(timer);
    toast.textContent = message;
    toast.classList.add("visible");
    timer = window.setTimeout(() => toast.classList.remove("visible"), duration);
  };
}

export function createPathCopiedToast(document: Document) {
  const show = createToast(document, 1500);
  return () => show("Path copied");
}

export function createNotice(document: Document) {
  return createToast(document, 5000);
}
