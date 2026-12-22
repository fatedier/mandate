function hasFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  return Array.from(data.types ?? []).includes("Files");
}

function isFileInput(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement && target.type === "file";
}

/** Prevent unhandled OS file drops anywhere in the window from navigating the
 *  browser or desktop webview away from Mandate. Runs in the bubble phase so
 *  component drop targets (such as TerminalShell) handle drops first. */
export function installFileDropNavigationGuard(win: Window = window): () => void {
  const onDragOver = (event: DragEvent) => {
    if (event.defaultPrevented || isFileInput(event.target) || !hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
  };
  const onDrop = (event: DragEvent) => {
    if (event.defaultPrevented || isFileInput(event.target) || !hasFiles(event.dataTransfer)) return;
    event.preventDefault();
  };
  win.addEventListener("dragover", onDragOver);
  win.addEventListener("drop", onDrop);
  return () => {
    win.removeEventListener("dragover", onDragOver);
    win.removeEventListener("drop", onDrop);
  };
}
