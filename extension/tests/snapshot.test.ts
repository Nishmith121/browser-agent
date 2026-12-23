// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { execute } from "../src/content/execute";
import { markElements, media, textNodes } from "../src/content/snapshot";
import { MAX_SEGMENT, mergeOverlaps, segments } from "../src/offscreen/align";
import { leakGuard } from "../src/redaction/leakGuard";
import { RedactionMap } from "../src/redaction/redactionMap";
import { buildOutgoing, regionsFor, sanitiseText } from "../src/redaction/regions";
import { classifyField } from "../src/redaction/rules";
import type { Snapshot } from "../src/shared/types";

// jsdom has no layout: give everything a box so the viewport filter keeps it.
const box = () => ({ x: 10, y: 10, width: 200, height: 30, top: 10, left: 10, right: 210, bottom: 40 }) as DOMRect;
Element.prototype.getBoundingClientRect = box;
Range.prototype.getBoundingClientRect = box;
Element.prototype.scrollIntoView = () => {};

function shadow(html: string): ShadowRoot {
  const host = document.body.appendChild(document.createElement("x-card"));
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = html;
  return root;
}

describe("content the document queries do not see", () => {
  beforeEach(() => (document.body.innerHTML = ""));

  it("reads text and fields in nested shadow roots", () => {
    const outer = shadow(`<p>Call 9876501234</p><x-inner></x-inner>`);
    const inner = outer.querySelector("x-inner")!.attachShadow({ mode: "open" });
    inner.innerHTML = `<label for="q">Query</label><input id="q">bare text`;
    const t = textNodes();
    expect(t.map((n) => n.text)).toEqual(["Call 9876501234", "Query", "bare text"]);
    expect(t[0].spans?.[0].category).toBe("PHONE");
    const [q] = markElements();
    expect(q.label).toBe("Query");
    expect(execute({ type: "type", element_id: q.id, text: "hi" }).ok).toBe(true);
    expect(inner.querySelector("input")!.value).toBe("hi");
  });

  it("reports iframes as frames", () => {
    document.body.innerHTML = `<iframe></iframe><img>`;
    expect(media().map((m) => m.kind)).toEqual(["frame", "img"]);
  });

  it("reads the shown option of a select, but not of a sensitive one", () => {
    document.body.innerHTML = `<select aria-label="Send to"><option>a@example.com</option><option>b@example.com</option></select>
      <select aria-label="Account"><option>1234567890</option></select>`;
    const [a, b] = markElements();
    expect(a.value).toBe("a@example.com");
    expect(b.redaction).toBe("ACCOUNT");
    expect(b.value).toBeUndefined();
  });
});

describe("password fields made visible", () => {
  it("are recognised by name or label, but the toggle itself is not a password", () => {
    expect(classifyField({ type: "text", name: "password" })).toBe("PASSWORD");
    expect(classifyField({ type: "text", label: "Login passcode" })).toBe("PASSWORD");
    expect(classifyField({ type: "checkbox", label: "Show password" })).toBeNull();
  });
});

describe("long text", () => {
  it("is covered completely, in pieces the model can read, cut at spaces", () => {
    const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const s = segments(text);
    expect(s[0].start).toBe(0);
    expect(s.at(-1)!.end).toBe(text.length);
    for (const [i, p] of s.entries()) {
      expect(p.end - p.start).toBeLessThanOrEqual(MAX_SEGMENT);
      if (i) expect(p.start).toBeLessThan(s[i - 1].end);
      if (p.end < text.length) expect(text[p.end]).toBe(" ");
    }
    expect(segments("short")).toEqual([{ start: 0, end: 5 }]);
  });
  it("terminates and stays complete without any spaces", () => {
    const s = segments("x".repeat(5000));
    expect(s.at(-1)!.end).toBe(5000);
  });
  it("prefers the uncut copy of a name found in two pieces", () => {
    expect(mergeOverlaps([{ start: 90, end: 95 }, { start: 90, end: 102 }, { start: 5, end: 9 }])).toEqual([{ start: 5, end: 9 }, { start: 90, end: 102 }]);
  });
});

describe("outgoing payload", () => {
  const snap = (over: Partial<Snapshot>): Snapshot => ({
    url: "http://localhost:8080/", title: "t", viewport: { width: 1280, height: 800, dpr: 1 }, elements: [], textNodes: [], media: [], ...over,
  });

  it("replaces a name that only the title held, everywhere", () => {
    const map = new RedactionMap();
    const s = snap({ title: "Asha Rao - Inbox", textNodes: [{ nodeId: 0, text: "for Asha Rao only", bbox: [0, 0, 1, 1] }] });
    const p = buildOutgoing(s, {}, [], map, [{ start: 0, end: 8, category: "NAME", value: "Asha Rao" }]);
    expect(p.title).toBe("[NAME_1] - Inbox");
    expect(p.texts).toEqual(["for [NAME_1] only"]);
    expect(leakGuard(JSON.stringify(p), {}, map.originals())).toEqual([]);
    expect(map.entities().map((e) => e.value)).toEqual(["Asha Rao"]);
  });

  it("paints an ordinary field that shows a vault value", () => {
    const s = snap({ elements: [{ id: 1, tag: "input", role: null, type: "text", name: null, label: "Note", placeholder: null, text: "", bbox: [1, 2, 3, 4], visible: true, redaction: null, value: "x kettle-77" }] });
    expect(regionsFor(s, { PASSWORD: "kettle-77" }).map((r) => r.category)).toEqual(["SECRET"]);
  });

  it("replaces a secret that contains another secret whole", () => {
    expect(sanitiseText("abcd1234", { A: "abcd", B: "abcd1234" })).toBe("[REDACTED_SECRET]");
  });

  it("the leak guard sees secrets that JSON escapes", () => {
    const secret = 'pa"ss\\word';
    expect(leakGuard(JSON.stringify({ t: `my ${secret}` }), { PASSWORD: secret })).toEqual(["PASSWORD"]);
  });
});
