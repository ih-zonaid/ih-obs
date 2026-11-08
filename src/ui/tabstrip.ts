import { icon } from "./icons";

export interface TabInfo {
  path: string;
  label: string;
}

export interface TabStripHandlers {
  onActivate(index: number): void;
  onClose(index: number): void;
  onContext(index: number, x: number, y: number): void;
  onNew(): void;
}

// The document tab row above the viewer. Purely presentational: it reports the
// index it was rendered with, so the app stays the owner of the tab model.
export class TabStrip {
  private readonly root: HTMLElement;
  private readonly handlers: TabStripHandlers;

  constructor(root: HTMLElement, handlers: TabStripHandlers) {
    this.root = root;
    this.handlers = handlers;
  }

  render(tabs: TabInfo[], active: number): void {
    this.root.innerHTML = "";
    tabs.forEach((tab, i) => {
      const el = document.createElement("div");
      el.className = "tab" + (i === active ? " active" : "");
      el.dataset.path = tab.path;
      el.title = tab.path;

      const label = document.createElement("span");
      label.className = "tab-label";
      label.textContent = tab.label;
      el.appendChild(label);

      const close = document.createElement("button");
      close.className = "tab-close";
      close.type = "button";
      close.title = "close tab";
      close.setAttribute("aria-label", "close tab");
      close.appendChild(icon("x", 12));
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        this.handlers.onClose(i);
      });
      el.appendChild(close);

      el.addEventListener("mousedown", (e) => {
        // Middle click closes, like a browser tab.
        if (e.button === 1) {
          e.preventDefault();
          this.handlers.onClose(i);
        }
      });
      el.addEventListener("click", () => this.handlers.onActivate(i));
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.handlers.onContext(i, e.clientX, e.clientY);
      });
      this.root.appendChild(el);
    });

    const add = document.createElement("button");
    add.className = "tab-new";
    add.type = "button";
    add.title = "open a file in a new tab";
    add.setAttribute("aria-label", add.title);
    add.appendChild(icon("plus", 14));
    add.addEventListener("click", () => this.handlers.onNew());
    this.root.appendChild(add);

    // Keep the active tab visible without touching the document's scroll.
    const current = this.root.querySelector<HTMLElement>(".tab.active");
    if (!current) return;
    const cRect = this.root.getBoundingClientRect();
    const eRect = current.getBoundingClientRect();
    if (eRect.left < cRect.left) this.root.scrollLeft -= cRect.left - eRect.left;
    else if (eRect.right > cRect.right) this.root.scrollLeft += eRect.right - cRect.right;
  }
}
