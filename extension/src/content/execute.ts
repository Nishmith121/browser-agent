import type { Action, ExecuteResult } from "../shared/protocol";
import { roots, shadowOf } from "./snapshot";

/** Looks in the page first, then in shadow roots (web components). */
function find(id: number): HTMLElement | null {
  const sel = `[data-ps-id="${id}"]`;
  const el = document.querySelector<HTMLElement>(sel);
  if (el) return el;
  for (const r of roots()) {
    const inner = r.querySelector<HTMLElement>(sel);
    if (inner) return inner;
  }
  return null;
}

/** The focused element, following focus into shadow roots. */
function focused(): HTMLElement {
  let el = document.activeElement;
  for (let s = el && shadowOf(el); s?.activeElement; s = shadowOf(el!)) el = s.activeElement;
  return (el as HTMLElement | null) ?? document.body;
}

function mouse(el: HTMLElement, type: string): void {
  const r = el.getBoundingClientRect();
  // `composed`: a click inside a web component must be visible outside it, as a real one is.
  const init = { bubbles: true, cancelable: true, composed: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0, buttons: /down$/.test(type) ? 1 : 0, detail: 1 };
  const pointer = type.startsWith("pointer") && typeof PointerEvent === "function";
  el.dispatchEvent(pointer ? new PointerEvent(type, { ...init, pointerId: 1, isPrimary: true, pointerType: "mouse" }) : new MouseEvent(type, init));
}

function click(el: HTMLElement): void {
  el.scrollIntoView({ block: "center", inline: "center" });
  el.focus?.();
  // Chrome blocks pop-ups from synthetic clicks, so a link meant for a new tab opens in this one, where the agent can follow it.
  const link = el.closest<HTMLElement>("a[target],area[target]");
  const target = link?.getAttribute("target");
  if (link && target && target !== "_self") {
    link.setAttribute("target", "_self");
    setTimeout(() => link.setAttribute("target", target), 0);
  }
  for (const t of ["pointerover", "mouseover", "mousemove", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) mouse(el, t);
}

/** Sets a value through the native setter so frameworks that track value see the change. */
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
}

/** Rich text editors keep their own document model: only an editing command (as from a keyboard) reaches it. */
function typeRich(el: HTMLElement, text: string, clearFirst: boolean): string {
  el.scrollIntoView({ block: "center" });
  el.focus();
  const sel = window.getSelection();
  sel?.selectAllChildren(el);
  if (!clearFirst) sel?.collapseToEnd();
  const done = typeof document.execCommand === "function" && document.execCommand(text ? "insertText" : "delete", false, text);
  if (!done) {
    el.textContent = clearFirst ? text : (el.textContent ?? "") + text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
  }
  return "ok";
}

const TYPEABLE = "input:not([type=hidden]),textarea,[contenteditable]:not([contenteditable=false])";

function typeInto(target: HTMLElement, text: string, clearFirst: boolean): string {
  // A custom combo box or search box is often a wrapper around the real field.
  const el = target.matches(TYPEABLE) ? target : (target.querySelector<HTMLElement>(TYPEABLE) ?? target);
  if (el.isContentEditable || el.matches("[contenteditable]:not([contenteditable=false])")) return typeRich(el, text, clearFirst);
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return "element is not a text field";
  el.scrollIntoView({ block: "center" });
  el.focus();
  setValue(el, clearFirst ? text : el.value + text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return "ok";
}

function pressKey(key: string): string {
  const target = focused();
  const init = { key, bubbles: true, cancelable: true };
  const proceed = target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  // Synthetic key events do not trigger default actions, so implement the one that matters.
  if (key === "Enter" && proceed) {
    const form = target.closest("form");
    if (form) form.requestSubmit();
    else if (target instanceof HTMLButtonElement) target.click();
  }
  return "ok";
}

/** Many web apps scroll a panel and not the page: scroll the largest one when the page itself has nowhere to go. */
function scrollView(dy: number): void {
  const page = document.scrollingElement ?? document.documentElement;
  if (page.scrollHeight <= window.innerHeight + 2 || getComputedStyle(document.body).overflowY === "hidden") {
    let best: Element | null = null, area = 0;
    for (const el of roots().flatMap((r) => Array.from(r.querySelectorAll("*")))) {
      if (el.scrollHeight <= el.clientHeight + 8 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
      const a = el.clientWidth * el.clientHeight;
      if (a > area) [best, area] = [el, a];
    }
    if (best) return best.scrollBy(0, dy);
  }
  window.scrollBy(0, dy);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * execute() for the page: editors such as Lexical notice a new focus or selection only in a later task, so typing into one is
 * done in steps, and pasted instead when the editor ignored it.
 */
export async function executeAction(action: Action): Promise<ExecuteResult> {
  if (action.type !== "type") return execute(action);
  const target = find(action.element_id);
  const el = target && (target.matches(TYPEABLE) ? target : target.querySelector<HTMLElement>(TYPEABLE));
  if (!el?.isContentEditable || !action.text) return execute(action);
  const has = () => (el.textContent ?? "").includes(action.text.split("\n")[0]);
  const had = has();
  el.scrollIntoView({ block: "center" });
  el.focus();
  await wait(60);
  const result = execute(action);
  await wait(120);
  if (!had && !has()) {
    window.getSelection()?.selectAllChildren(el);
    if (!(action.clear_first ?? true)) window.getSelection()?.collapseToEnd();
    await wait(60);
    const clipboardData = new DataTransfer(); // a private one: the user's clipboard is not touched
    clipboardData.setData("text/plain", action.text);
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData }));
    await wait(120);
    if (!has()) return { ok: false, result: "the editor did not accept the text" };
  }
  return result;
}

export function execute(action: Action): ExecuteResult {
  const need = (id: number) => {
    const el = find(id);
    if (!el) throw new Error(`element ${id} not found`);
    return el;
  };
  try {
    switch (action.type) {
      case "click":
        click(need(action.element_id));
        return { ok: true, result: "ok" };
      case "type": {
        const r = typeInto(need(action.element_id), action.text, action.clear_first ?? true);
        return { ok: r === "ok", result: r };
      }
      case "select": {
        const el = need(action.element_id);
        if (!(el instanceof HTMLSelectElement)) return { ok: false, result: "element is not a select" };
        const want = action.option.trim().toLowerCase();
        const all = Array.from(el.options);
        const near = all.filter((o) => want && o.text.toLowerCase().includes(want));
        const opt = all.find((o) => o.text.trim().toLowerCase() === want || o.value === action.option) ?? (near.length === 1 ? near[0] : undefined);
        // The model cannot see the options of a closed list, so a miss tells it what there is. (Redacted before it is sent.)
        if (!opt) return { ok: false, result: `option "${action.option}" not found; the options are: ${all.slice(0, 40).map((o) => o.text.trim()).join(" | ")}` };
        el.value = opt.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, result: "ok" };
      }
      case "scroll":
        scrollView((action.direction === "down" ? 1 : -1) * (action.amount ?? 400));
        return { ok: true, result: "ok" };
      case "press_key":
        return { ok: true, result: pressKey(action.key) };
      case "navigate": {
        const url = new URL(action.url, location.href);
        // The background worker only drives tabs on allowed origins, and this script only runs there; same-origin keeps it so.
        if (url.origin !== location.origin) return { ok: false, result: "navigation blocked (same-origin only)" };
        location.href = url.href;
        return { ok: true, result: "ok" };
      }
      case "wait":
        return { ok: true, result: "ok" }; // the background worker does the waiting
      default:
        return { ok: false, result: `not an executable action: ${action.type}` };
    }
  } catch (e) {
    return { ok: false, result: String(e instanceof Error ? e.message : e) };
  }
}
