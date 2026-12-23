import { detectPII } from "../redaction/regex";
import { classifyField } from "../redaction/rules";
import type { Box, InteractiveElement, MediaBox, PiiSpan, Snapshot, TextNodeBox } from "../shared/types";

const EDITABLE = '[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]';
/** ARIA widgets that are not native controls; the role is sent as their type. */
const WIDGETS = ["checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "combobox", "textbox", "searchbox", "slider", "spinbutton"];
const INTERACTIVE =
  `a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[onclick],${EDITABLE},${WIDGETS.map((r) => `[role=${r}]`).join(",")}`;

function rectOf(r: DOMRect): Box {
  return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
}

function inViewport(r: DOMRect): boolean {
  return (
    r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 &&
    r.top < window.innerHeight && r.left < window.innerWidth
  );
}

type Root = Document | ShadowRoot;

/** The element's open or closed shadow root (chrome.dom sees closed ones; plain DOM only open ones). */
export function shadowOf(el: Element): ShadowRoot | null {
  if (el instanceof HTMLElement && typeof chrome !== "undefined" && chrome.dom?.openOrClosedShadowRoot) {
    return chrome.dom.openOrClosedShadowRoot(el) ?? null;
  }
  return el.shadowRoot;
}

/** The document and every shadow root in it: web components render text and fields that document queries do not see. */
export function roots(): Root[] {
  const out: Root[] = [document];
  for (let i = 0; i < out.length; i++) {
    for (const el of Array.from(out[i].querySelectorAll("*"))) {
      const s = shadowOf(el);
      if (s) out.push(s);
    }
  }
  return out;
}

const queryAll = (scope: Root[], sel: string) => scope.flatMap((r) => Array.from(r.querySelectorAll<HTMLElement>(sel)));

function isHidden(el: Element): boolean {
  const s = getComputedStyle(el);
  return s.visibility === "hidden" || s.display === "none" || s.opacity === "0";
}

function labelFor(el: Element): string | null {
  const id = el.getAttribute("id");
  if (id) {
    const l = (el.getRootNode() as Root).querySelector(`label[for="${(typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id)}"]`);
    if (l?.textContent) return l.textContent.trim();
  }
  const own = el.closest("label")?.textContent?.trim() || el.getAttribute("aria-label");
  if (own) return own;
  const by = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)
    .map((ref) => (el.getRootNode() as Root).getElementById(ref)?.textContent?.trim()).filter(Boolean).join(" ");
  return by ? by.slice(0, 120) : own;
}

/** A name for icon-only links and buttons: tooltip, image description or SVG title. */
function iconName(el: Element): string | null {
  const from = [el.getAttribute("title"), el.querySelector("img[alt]")?.getAttribute("alt"), el.querySelector("svg title")?.textContent, el.querySelector("[aria-label]")?.getAttribute("aria-label"), el.querySelector("[title]")?.getAttribute("title")];
  return from.map((s) => s?.trim()).find(Boolean)?.slice(0, 120) ?? null;
}

function stateOf(el: Element): string | null {
  if (el instanceof HTMLInputElement) return el.type === "checkbox" || el.type === "radio" ? (el.checked ? "checked" : "unchecked") : null;
  const v = el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected");
  return v === "true" ? "checked" : v === "false" ? "unchecked" : null;
}

/** The part of a box that its scrolling or clipping ancestors leave visible; null when nothing is left. */
function clip(el: Element | null, r: DOMRect): { left: number; top: number; right: number; bottom: number } | null {
  let { left, top, right, bottom } = r;
  for (let p = el?.parentElement ?? null; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (s.position === "fixed") break;
    if (!/auto|scroll|hidden|clip/.test(s.overflow + s.overflowX + s.overflowY)) continue;
    const c = p.getBoundingClientRect();
    left = Math.max(left, c.left); right = Math.min(right, c.right);
    top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom);
    if (right - left < 2 || bottom - top < 2) return null;
  }
  return { left, top, right, bottom };
}

/** True when the user cannot see or click the element: scrolled out of its panel, or behind a dialog or menu. */
function isCovered(el: HTMLElement, r: DOMRect): boolean {
  const c = clip(el, r);
  if (!c) return true;
  const root = el.getRootNode() as Root;
  if (typeof root.elementFromPoint !== "function") return false;
  const label = el.closest("label");
  const dx = (c.right - c.left) * 0.15, dy = (c.bottom - c.top) * 0.15;
  const points = [[(c.left + c.right) / 2, (c.top + c.bottom) / 2], [c.left + dx, c.top + dy], [c.right - dx, c.top + dy], [c.left + dx, c.bottom - dy], [c.right - dx, c.bottom - dy]];
  let seen = 0;
  for (const [x, y] of points) {
    const hit = root.elementFromPoint(x, y);
    if (!hit) continue; // outside the viewport
    seen++;
    // An ancestor means a gap inside the element (a link over two lines) or pointer-events: none, not something on top.
    if (hit === el || el.contains(hit) || hit.contains(el) || label?.contains(hit)) return false;
  }
  return seen > 0;
}

const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "image", "hidden", "range", "color"]);

const MAX_OPTIONS = 40;
const MAX_VALUE = 5000; // long enough for a letter in a <textarea>; the detectors must see everything the screenshot shows

/** Raw value of a non-sensitive text field, or the shown option of a <select>. Stays on the device: the background turns it into a placeholder or drops it. */
function rawValue(el: HTMLInputElement | HTMLSelectElement): { value?: string } {
  if (el instanceof HTMLSelectElement) {
    const shown = Array.from(el.selectedOptions).map((o) => o.text.trim()).join(", ");
    return shown ? { value: shown.slice(0, MAX_VALUE) } : {};
  }
  if (NON_TEXT_INPUTS.has(el.type) || !el.value) return {};
  return { value: el.value.slice(0, MAX_VALUE) };
}

/** Assigns stable numeric ids through data-ps-id and returns the interactive elements in the viewport. */
export function markElements(scope: Root[] = roots()): InteractiveElement[] {
  const out: InteractiveElement[] = [];
  let next = 1;
  for (const el of queryAll(scope, "[data-ps-id]")) {
    next = Math.max(next, Number(el.dataset.psId) + 1);
  }
  for (const el of queryAll(scope, INTERACTIVE)) {
    const r = el.getBoundingClientRect();
    if (isHidden(el) || !inViewport(r)) continue;
    if (!el.dataset.psId) el.dataset.psId = String(next++);
    const isField = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
    const editable = !isField && el.matches(EDITABLE);
    const role = el.getAttribute("role");
    const text = isField ? "" : (el.textContent ?? "").trim().slice(0, 120);
    const label = labelFor(el) ?? (isField || text ? null : iconName(el));
    const state = stateOf(el);
    const redaction = isField
      ? classifyField({
          type: (el as HTMLInputElement).type,
          autocomplete: el.getAttribute("autocomplete"),
          name: el.getAttribute("name"),
          id: el.getAttribute("id"),
          ariaLabel: el.getAttribute("aria-label"),
          placeholder: el.getAttribute("placeholder"),
          label,
        })
      : null;
    out.push({
      id: Number(el.dataset.psId),
      tag: el.tagName.toLowerCase(),
      role,
      type: editable ? "textbox" : (el as HTMLInputElement).type || (role && WIDGETS.includes(role) ? role : ((el as HTMLInputElement).type ?? null)),
      name: el.getAttribute("name"),
      label,
      placeholder: el.getAttribute("placeholder"),
      // Values of sensitive fields are never read. Others are read only to look for PII locally.
      ...(isField && !redaction ? rawValue(el as HTMLInputElement) : {}),
      ...(el instanceof HTMLSelectElement && !redaction ? { options: Array.from(el.options).slice(0, MAX_OPTIONS).map((o) => o.text.trim()) } : {}),
      ...(state ? { state } : {}),
      ...(isCovered(el, r) ? { covered: true as const } : {}),
      text,
      bbox: rectOf(r),
      visible: true,
      redaction,
    });
  }
  return out;
}

const BLOCK = "div,p,li,tr,td,th,dd,dt,section,form,label,article,header,main";

function boxesFor(n: Text, from: number, to: number): Box[] {
  const range = document.createRange();
  range.setStart(n, from);
  range.setEnd(n, to);
  const rects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
  const list = rects.length ? rects : [range.getBoundingClientRect()];
  return list.filter(inViewport).map(rectOf);
}

/** Text nodes of the last snapshot, so the background can ask for on-screen boxes of detected character ranges. */
let registry: { node: Text; lead: number }[] = [];

function* textIn(scope: Root[]): Generator<Text> {
  for (const root of scope) {
    const walker = document.createTreeWalker(root instanceof Document ? root.body : root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) yield n as Text;
  }
}

export function textNodes(scope: Root[] = roots()): TextNodeBox[] {
  const out: TextNodeBox[] = [];
  registry = [];
  let id = 0;
  for (const n of textIn(scope)) {
    const raw = n.textContent ?? "";
    const text = raw.trim();
    const parent = n.parentElement ?? (n.parentNode instanceof ShadowRoot ? n.parentNode.host : null);
    if (!text || !parent || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(parent.tagName) || isHidden(parent)) continue;
    // Option/textarea text is field content (could be a sensitive value), not page text.
    if (parent.closest("select,textarea")) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (!inViewport(r)) continue;

    // Labels live in sibling nodes ("Account number" next to its value), so give the detectors the block text.
    const block = (parent.closest(BLOCK)?.textContent ?? "").replace(/\s+/g, " ");
    const flat = text.replace(/\s+/g, " ");
    const at = block.indexOf(flat);
    const found = detectPII(text, {
      before: at >= 0 ? block.slice(Math.max(0, at - 40), at) : "",
      after: at >= 0 ? block.slice(at + flat.length, at + flat.length + 40) : "",
    });
    const lead = raw.length - raw.trimStart().length;
    const spans: PiiSpan[] = found.map((f) => ({ ...f, boxes: boxesFor(n, lead + f.start, lead + f.end) }));
    registry[id] = { node: n, lead };
    out.push({ nodeId: id++, text, bbox: rectOf(r), ...(spans.length ? { spans } : {}), ...(clip(n.parentElement, r) ? {} : { clipped: true as const }) });
  }
  return out;
}

/** On-screen boxes for character ranges [start,end) of snapshot text nodes (offsets into the trimmed text). */
export function boxesForRanges(items: { nodeId: number; start: number; end: number }[]): Box[][] {
  return items.map(({ nodeId, start, end }) => {
    const e = registry[nodeId];
    return e && e.node.isConnected ? boxesFor(e.node, e.lead + start, e.lead + end) : [];
  });
}

export function media(scope: Root[] = roots()): MediaBox[] {
  const out: MediaBox[] = [];
  // Frames and plug-ins are separate documents: the detectors cannot read them, so the background paints them over.
  for (const el of queryAll(scope, "iframe,frame,embed,object")) {
    const r = el.getBoundingClientRect();
    if (!isHidden(el) && inViewport(r)) out.push({ kind: "frame", bbox: rectOf(r) });
  }
  // Pictures set in CSS. Page text on top of one is read from the DOM, so OCR is only needed when there is none.
  for (const el of queryAll(scope, "*")) {
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40 || !inViewport(r) || !getComputedStyle(el).backgroundImage.includes("url(") || isHidden(el)) continue;
    out.push({ kind: "img", bbox: rectOf(r), ...(el.textContent?.trim() || el.childElementCount ? { hasText: true as const } : {}) });
  }
  for (const el of queryAll(scope, "img,video,canvas,svg image")) {
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24 || isHidden(el) || !inViewport(r)) continue;
    out.push({ kind: el.tagName === "image" ? "img" : (el.tagName.toLowerCase() as MediaBox["kind"]), bbox: rectOf(r) });
  }
  return out;
}

export function snapshot(): Snapshot {
  const scope = roots();
  return {
    url: location.href,
    title: document.title,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    elements: markElements(scope),
    textNodes: textNodes(scope),
    media: media(scope),
  };
}
