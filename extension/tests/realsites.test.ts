// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { execute } from "../src/content/execute";
import { markElements } from "../src/content/snapshot";
import { isOrdinary, promoteWholeNode } from "../src/offscreen/align";
import { onMedia } from "../src/offscreen/faces";
import { RedactionMap } from "../src/redaction/redactionMap";
import { detectPII } from "../src/redaction/regex";
import { buildOutgoing, offered } from "../src/redaction/regions";
import { validateSettings } from "../src/shared/settings";
import type { Box, InteractiveElement, Snapshot } from "../src/shared/types";

const box = () => ({ x: 10, y: 10, width: 200, height: 30, top: 10, left: 10, right: 210, bottom: 40 }) as DOMRect;
Element.prototype.getBoundingClientRect = box;
Range.prototype.getBoundingClientRect = box;
Element.prototype.scrollIntoView = () => {};

describe("ordinary words are not names", () => {
  it("drops words, keeps names", () => {
    for (const w of ["HTML", "Small", "Dark", "Earth", "Wikipedia", "Recent changes", "Today's featured article", "From (DD/MM/YYYY)"]) expect(isOrdinary(w), w).toBe(true);
    for (const w of ["Asha", "Mark", "Grace", "Khan", "Ravi Shankar", "James Brown", "K. Brown", "Mr Brown", "Dr. Young", "", "42"]) expect(isOrdinary(w), w).toBe(false);
    expect(isOrdinary("Brown", "Thank you, Mr. ")).toBe(false);
  });
  it("keeps every name of the hand-written NER test list", () => {
    const hard = ["K. Ramesh", "S. Lakshmi Narayanan", "A. P. J. Abdul Kalam", "M. S. Dhoni", "Harpreet Kaur Gill", "Mohd. Arif Khan", "Fatima Begum", "Mary Joseph", "Thomas Mathew", "Mamata Sen",
      "Prakash Jha", "Tenzin Dorjee", "Biju Thomas", "Rukmini Devi", "Smita Patil", "Rohan Joshi", "Ravi Shankar Prasad"];
    expect(hard.filter((n) => isOrdinary(n))).toEqual([]);
  });
  it("does not widen to a whole label", () => {
    expect(promoteWholeNode("Recent Changes", [{ start: 0, end: 6, tag: "PER" }])).toBeNull();
    expect(promoteWholeNode("Asha Rao", [{ start: 0, end: 4, tag: "PER" }])).toEqual({ start: 0, end: 8 });
  });
});

describe("full-page face detections", () => {
  const pics: Box[] = [[100, 100, 200, 200], [400, 100, 200, 200]];
  it("are dropped away from pictures, kept on them, and cut to the pictures when huge", () => {
    expect(onMedia([700, 500, 60, 60], pics, 1e6)).toEqual([]);
    expect(onMedia([150, 120, 90, 90], pics, 1e6)).toEqual([[150, 120, 90, 90]]);
    expect(onMedia([50, 50, 900, 700], pics, 1e6)).toEqual(pics);
  });
});

describe("Indian scripts", () => {
  const found = (t: string, o = {}) => detectPII(t, o).map((s) => [s.category, s.value]);
  it("finds numbers written in Devanagari or Kannada digits, and keeps the original text", () => {
    expect(found("फ़ोन ९८७६५०१२३४")).toEqual([["PHONE", "९८७६५०१२३४"]]);
    expect(found("ದೂರವಾಣಿ ೯೮೭೬೫೦೧೨೩೪")).toEqual([["PHONE", "೯೮೭೬೫೦೧೨೩೪"]]);
    const m = new RedactionMap();
    expect(m.assign("PHONE", "९८७६५०१२३४")).toBe(m.assign("PHONE", "9876501234"));
  });
  it("finds names after a title or a name label", () => {
    expect(found("श्री राहुल शर्मा")).toEqual([["NAME", "राहुल शर्मा"]]);
    expect(found("ಶ್ರೀಮತಿ ಆಶಾ ರಾವ್")).toEqual([["NAME", "ಆಶಾ ರಾವ್"]]);
    expect(found("नाम: राहुल शर्मा")).toEqual([["NAME", "राहुल शर्मा"]]);
    expect(found("ಆಶಾ ರಾವ್", { before: "ಹೆಸರು " })).toEqual([["NAME", "ಆಶಾ ರಾವ್"]]);
    expect(found("भारत का इतिहास")).toEqual([]);
    expect(found("उपनाम: सूची")).toEqual([]); // "नाम" inside another word
  });
});

describe("controls of real pages", () => {
  beforeEach(() => (document.body.innerHTML = ""));

  it("lists ARIA widgets, editors and icon buttons with a name and a state", () => {
    document.body.innerHTML = `<div role="checkbox" aria-checked="true" tabindex="0">Tomato</div><div role="tab" aria-selected="false">Two</div>
      <div contenteditable="true">draft</div><a href="#"><img alt="Search"></a><button title="Close"></button><input type="checkbox" checked aria-label="Terms">`;
    const e = markElements();
    expect(e.map((x) => [x.type, x.label ?? x.text, x.state])).toEqual([
      ["checkbox", "Tomato", "checked"], ["tab", "Two", "unchecked"], ["textbox", "draft", undefined], ["", "Search", undefined], ["submit", "Close", undefined], ["checkbox", "Terms", "checked"],
    ]);
  });

  it("types into a rich text editor, and into the field inside a wrapper", () => {
    document.body.innerHTML = `<div contenteditable="true">old</div><div role="combobox"><input></div>`;
    const [ed, combo] = markElements();
    expect(execute({ type: "type", element_id: ed.id, text: "new" }).ok).toBe(true);
    expect(document.querySelector("[contenteditable]")!.textContent).toBe("new");
    expect(execute({ type: "type", element_id: combo.id, text: "abc" }).ok).toBe(true);
    expect(document.querySelector("input")!.value).toBe("abc");
  });

  it("opens a new-tab link in the same tab and restores the link", async () => {
    document.body.innerHTML = `<a href="#x" target="_blank">more</a>`;
    const a = document.querySelector("a")!;
    let during = "";
    a.addEventListener("click", () => (during = a.target));
    execute({ type: "click", element_id: markElements()[0].id });
    expect(during).toBe("_self");
    await new Promise((r) => setTimeout(r, 5));
    expect(a.target).toBe("_blank");
  });

  it("accepts a unique partial option and lists the options on a miss", () => {
    document.body.innerHTML = `<select><option>Casual leave</option><option>Sick leave</option></select>`;
    const id = markElements()[0].id;
    expect(execute({ type: "select", element_id: id, option: "sick" }).ok).toBe(true);
    expect(execute({ type: "select", element_id: id, option: "Annual" }).result).toContain("Casual leave | Sick leave");
    expect(execute({ type: "select", element_id: id, option: "leave" }).ok).toBe(false); // two match
  });
});

describe("what the model is offered", () => {
  const el = (id: number, over: Partial<InteractiveElement> = {}): InteractiveElement =>
    ({ id, tag: "a", role: null, type: "", name: null, label: null, placeholder: null, text: `link ${id}`, bbox: [0, 0, 1, 1], visible: true, redaction: null, ...over });
  it("leaves out covered elements and clipped text, and stops at 150", () => {
    const s: Snapshot = {
      url: "https://x.org/", title: "t", viewport: { width: 1280, height: 800, dpr: 1 }, media: [],
      elements: [el(1, { covered: true }), ...Array.from({ length: 300 }, (_, i) => el(i + 2, i ? {} : { state: "checked", options: ["secret option"] }))],
      textNodes: [{ nodeId: 0, text: "seen", bbox: [0, 0, 1, 1] }, { nodeId: 1, text: "scrolled away", bbox: [0, 0, 1, 1], clipped: true }],
    };
    expect(offered(s)).toHaveLength(150);
    const p = buildOutgoing(s, {}, [], new RedactionMap());
    expect(p.elements[0]).toMatchObject({ id: 2, value: "checked" });
    expect(p.texts).toEqual(["seen"]);
    expect(JSON.stringify(p)).not.toContain("secret option");
  });
  it("place names are hidden unless the user turns that off", () => {
    expect(validateSettings({}).settings.redactPlaces).toBe(true);
    expect(validateSettings({ redactPlaces: false }).settings.redactPlaces).toBe(false);
    expect(validateSettings({ redactPlaces: "no" }).settings.redactPlaces).toBe(true);
  });
});
