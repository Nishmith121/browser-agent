// How PrivaSight copes with real public pages (Phase 12). No model and no agent server: only the extension.
//
//   node realsites.mjs [out.json]        needs a network connection and ../extension/dist
//
// Part 1, perception: capture each page and record time, element count, how many controls have a name, and guard blocks.
// Part 2, actions: on demo pages made for UI testing, run one action through the content script and check its effect on the page.
// Every page is opened once per run. Sites that ask automated visitors to stay away (Wikipedia did) are not in the list.
// Only public pages; nothing is submitted except to demo sites that exist for this purpose.
import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OUT = process.argv[2] ?? "reports/phase12/realsites.json";
const SHOTS = process.env.SHOTS; // optional folder for the redacted screenshots
const ext = resolve("../extension/dist");

const PAGES = [
  "https://www.w3.org/", "https://www.iana.org/", "https://www.kernel.org/",
  "https://www.python.org/", "https://docs.python.org/3/library/json.html", "https://pypi.org/search/?q=requests", "https://news.ycombinator.com/",
  "https://arxiv.org/list/cs.AI/recent", "https://www.bbc.com/", "https://www.india.gov.in/", "https://developer.mozilla.org/en-US/docs/Web/HTML",
  "https://nodejs.org/en", "https://rust-lang.org/", "https://www.gutenberg.org/", "https://books.toscrape.com/", "https://quotes.toscrape.com/",
  "https://www.debian.org/", "https://duckduckgo.com/", "https://www.saucedemo.com/", "https://quilljs.com/playground/snow",
];

/** find: chooses the element from the outgoing payload (what the model would see). ok: checks the page afterwards. */
const text = (s) => (e) => (e.text || e.label || "").trim().toLowerCase().includes(s.toLowerCase());
const ACTIONS = [
  { name: "rich text editor (Lexical)", at: "[contenteditable=true]", url: "https://playground.lexical.dev/", find: (e) => e.tag === "div" && /textbox|editable/.test(`${e.type}`), act: (id) => ({ type: "type", element_id: id, text: "hello from the agent" }), ok: () => /hello from the agent/.test(document.querySelector("[contenteditable=true]")?.innerText ?? "") },
  { name: "rich text editor (ProseMirror)", at: ".ProseMirror", url: "https://prosemirror.net/examples/basic/", find: (e) => e.tag === "div" && /textbox|editable/.test(`${e.type}`), act: (id) => ({ type: "type", element_id: id, text: "hello from the agent" }), ok: () => /hello from the agent/.test(document.querySelector(".ProseMirror")?.innerText ?? "") },
  { name: "rich text editor (Trix)", at: "trix-editor", url: "https://trix-editor.org/", find: (e) => e.type === "textbox", act: (id) => ({ type: "type", element_id: id, text: "hello from the agent" }), ok: () => /hello from the agent/.test(document.querySelector("trix-editor")?.innerText ?? "") },
  { name: "ARIA tabs", at: "[role=tab]", url: "https://www.w3.org/WAI/ARIA/apg/patterns/tabs/examples/tabs-manual/", find: (() => { let n = 0; return (e) => e.tag === "button" && /^(\[NAME|Maria|Carl|Ida|Peter)/.test(e.text) && ++n === 3; })(), act: (id) => ({ type: "click", element_id: id }), ok: () => document.querySelectorAll("[role=tab]")[2].getAttribute("aria-selected") === "true" },
  { name: "ARIA checkbox", at: "[role=checkbox]", url: "https://www.w3.org/WAI/ARIA/apg/patterns/checkbox/examples/checkbox/", find: text("Lettuce"), act: (id) => ({ type: "click", element_id: id }), ok: () => [...document.querySelectorAll("[role=checkbox]")].some((t) => /Lettuce/.test(t.textContent) && t.getAttribute("aria-checked") === "true") },
  { name: "ARIA switch", at: "[role=switch]", url: "https://www.w3.org/WAI/ARIA/apg/patterns/switch/examples/switch/", find: text("Notifications"), act: (id) => ({ type: "click", element_id: id }), ok: () => document.querySelector("[role=switch]")?.getAttribute("aria-checked") === "true" },
  { name: "ARIA radio group", at: "[role=radio]", url: "https://www.w3.org/WAI/ARIA/apg/patterns/radio/examples/radio/", find: text("Deep dish"), act: (id) => ({ type: "click", element_id: id }), ok: () => [...document.querySelectorAll("[role=radio]")].some((t) => /Deep dish/.test(t.textContent) && t.getAttribute("aria-checked") === "true") },
  { name: "link that opens a new tab", url: "https://the-internet.herokuapp.com/windows", find: text("Click Here"), act: (id) => ({ type: "click", element_id: id }), ok: () => /New Window/.test(document.body.innerText) && location.pathname === "/windows/new", follow: true },
  { name: "native checkbox", url: "https://the-internet.herokuapp.com/checkboxes", find: (e) => e.type === "checkbox", act: (id) => ({ type: "click", element_id: id }), ok: () => document.querySelector("input[type=checkbox]").checked },
  { name: "native select", url: "https://the-internet.herokuapp.com/dropdown", find: (e) => e.tag === "select", act: (id) => ({ type: "select", element_id: id, option: "Option 2" }), ok: () => document.querySelector("select").value === "2" },
  { name: "text field and textarea", url: "https://www.selenium.dev/selenium/web/web-form.html", find: (e) => e.tag === "textarea", act: (id) => ({ type: "type", element_id: id, text: "hello" }), ok: () => document.querySelector("textarea").value === "hello" },
  { name: "React login form (saucedemo)", url: "https://www.saucedemo.com/", find: (e) => e.placeholder === "Username", act: (id) => ({ type: "type", element_id: id, text: "standard_user" }), ok: () => document.querySelector("#user-name").value === "standard_user" },
  { name: "React to-do list: add with Enter", url: "https://todomvc.com/examples/react/dist/", find: (e) => /needs to be done/i.test(e.placeholder ?? ""), act: (id) => ({ type: "type", element_id: id, text: "buy milk" }), then: { type: "press_key", key: "Enter" }, ok: () => [...document.querySelectorAll(".todo-list li")].some((l) => /buy milk/.test(l.textContent)) },
  { name: "scrolling inside a panel", url: "https://the-internet.herokuapp.com/tinymce", html: `<body style="margin:0;height:100vh;overflow:hidden"><div id=s style="height:100vh;overflow:auto"><div style="height:4000px">long</div></div>`, find: () => true, act: () => ({ type: "scroll", direction: "down", amount: 500 }), ok: () => document.getElementById("s").scrollTop > 0 },
];

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "ps12-")), {
  headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`], viewport: { width: 1280, height: 800 },
  proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: "localhost,127.0.0.1" } : undefined,
});
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
await sw.evaluate((origins) => chrome.storage.local.set({ settings: { serverUrl: "http://127.0.0.1:9", maxSteps: 15, stepTimeoutMs: 20000, extraOrigins: origins } }),
  [...new Set([...PAGES, ...ACTIONS.map((a) => a.url)].map((u) => new URL(u).origin))]);
const page = ctx.pages()[0] ?? (await ctx.newPage()); // the browser's own first tab
const p2 = ctx.waitForEvent("page");
await sw.evaluate((u) => chrome.windows.create({ url: u, type: "popup", width: 500, height: 600 }), `chrome-extension://${new URL(sw.url()).host}/src/sidepanel/index.html`);
const panel = await p2;
await panel.waitForLoadState();
const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => !t.url.startsWith("chrome-extension:")).id);
const capture = () => panel.evaluate((t) => Promise.race([
  chrome.runtime.sendMessage({ type: "capture", tabId: t }), new Promise((r) => setTimeout(() => r({ ok: false, error: "timeout (60 s)" }), 60_000)),
]), tabId);
const visit = async (url) => { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 40_000 }); await page.waitForTimeout(2500); };

const pages = [];
for (const url of PAGES) {
  const row = { url };
  try {
    await visit(url);
    const t0 = Date.now();
    const r = await capture();
    row.ms = Date.now() - t0;
    row.ok = r.ok;
    if (!r.ok) row.error = r.error;
    else {
      const p = r.result.payload;
      row.blocked = r.result.guard.blocked ? r.result.guard.hits.join(", ") : "";
      row.elements = p?.elements.length ?? 0;
      row.named = p?.elements.filter((e) => e.label || e.text || e.placeholder).length ?? 0;
      row.texts = p?.texts.length ?? 0;
      row.promptChars = p ? JSON.stringify(p.elements.map((e) => [e.id, e.tag, e.type, e.label, e.text, e.placeholder, e.value])).length + p.texts.slice(0, 60).join("").length : 0;
      row.regions = r.result.regions.reduce((o, g) => ({ ...o, [`${g.category}/${g.source}`]: (o[`${g.category}/${g.source}`] ?? 0) + 1 }), {});
      row.timing = r.result.timingMs;
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); writeFileSync(join(SHOTS, `${new URL(url).host}.png`), Buffer.from(r.result.image.split(",")[1], "base64")); }
    }
  } catch (e) { row.ok = false; row.error = String(e).split("\n")[0].slice(0, 160); }
  pages.push(row);
  console.log(`${row.ok && !row.blocked ? "ok  " : "FAIL"} ${decodeURI(url).slice(8, 60).padEnd(52)} ${String(row.ms ?? "-").padStart(6)} ms  ${row.elements ?? "-"} elements (${row.named ?? "-"} named)  prompt ${row.promptChars ?? "-"} chars  ${row.error ?? row.blocked ?? ""}`);
}

const actions = [];
for (const a of ACTIONS) {
  const row = { name: a.name, url: a.url, ok: false };
  try {
    await visit(a.url);
    if (a.html) await page.evaluate((h) => { document.documentElement.innerHTML = h; }, a.html);
    // Only what is on screen is listed: bring the demo into view first, as the agent would by scrolling.
    if (a.at) { await page.locator(a.at).first().evaluate((e) => e.scrollIntoView({ block: "center", behavior: "instant" }), null, { timeout: 8000 }); await page.waitForTimeout(600); }
    const r = await capture();
    if (!r.ok || !r.result.payload) throw new Error(r.error ?? `blocked: ${r.result.guard.hits}`);
    const el = r.result.payload.elements.find(a.find);
    if (process.env.SHOTS) writeFileSync(join(SHOTS, `act-${a.name.replace(/\W+/g, "_")}.png`), Buffer.from(r.result.image.split(",")[1], "base64"));
    if (!el && !a.html) row.note = "the control is not in the element list";
    else {
      const send = (action) => sw.evaluate(({ t, action }) => chrome.tabs.sendMessage(t, { type: "execute", action }), { t: tabId, action });
      row.note = (await send(a.act(el?.id))).result;
      if (a.then) await send(a.then);
      await page.waitForTimeout(1800);
      row.ok = !!(await page.evaluate(a.ok));
    }
  } catch (e) { row.note = String(e).split("\n")[0].slice(0, 160); }
  for (const p of ctx.pages()) if (p !== page && p !== panel && !p.url().startsWith("chrome-extension")) await p.close().catch(() => {});
  actions.push(row);
  console.log(`${row.ok ? "PASS" : "FAIL"} ${a.name.padEnd(36)} ${row.note ?? ""}`);
}
await ctx.close();
mkdirSync(resolve(OUT, ".."), { recursive: true });
writeFileSync(OUT, JSON.stringify({ date: new Date().toISOString().slice(0, 10), pages, actions }, null, 1));
console.log(`\npages captured: ${pages.filter((p) => p.ok && !p.blocked).length}/${pages.length}; actions: ${actions.filter((a) => a.ok).length}/${actions.length}`);
