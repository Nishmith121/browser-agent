// Phase 11 checks: privacy holes and loop faults that the six synthetic sites do not exercise. Real Chromium, built extension,
// a scripted agent server, and small fixture pages served from another origin (added in Settings, like a real site would be).
//
//   node phase11_check.mjs            needs `npm run build` in ../extension; starts everything else itself
//
// Privacy: "show password" fields, vault values in ordinary fields, iframes, shadow DOM, <select>, names that occur only in the
// title or an aria-label, text longer than the NER model's window, more images than the OCR budget.
// Loop: Stop during a model call, a missing vault secret, manual capture during a task, one loop only after a worker restart,
// placeholders in select actions.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const shipped = resolve("../extension/dist");
const MOCK = 8123, SITE = 8124;
const ORIGIN = `http://127.0.0.1:${SITE}`;
// All values are invented.
const PHONE = "9876501234", MAIL = "ananya.krishnan@example.com", NAME = "Ananya Krishnan", FAR_NAME = "Rohan Deshpande";
const SECRET = "kettle-blue-77";

// ---- fixture pages ------------------------------------------------------------------------------------------------
const doc = (title, body) => `<!doctype html><title>${title}</title><style>body{font:16px sans-serif;margin:20px}canvas,iframe{display:block;margin:4px 0}</style>${body}`;
const filler = "The quarterly maintenance window was completed without any problems and all services were restored on time. ".repeat(28);
const card = (i) => `<canvas id="c${i}" width="${420 - i * 10}" height="60"></canvas><script>{const g=document.getElementById("c${i}").getContext("2d");g.fillStyle="#fff";g.fillRect(0,0,420,60);g.fillStyle="#000";g.font="22px monospace";g.fillText("Phone 98765012${30 + i}",10,38)}</script>`;
const PAGES = {
  "/showpw": doc("Sign in", `<label for=u>User</label><input id=u value="user"><br><label for=password>Password</label><input id=password name=password type=text value="tr0ub4dor#9x"><br><label for=n>Note</label><input id=n value="${SECRET}">`),
  "/iframe": doc("Embedded", `<p>Outer page</p><button>Go</button><iframe id=f width=500 height=120 srcdoc="<body style='background:#fff'><p style='font-size:20px'>Call ${PHONE}</p></body>"></iframe>`),
  "/shadow": doc("Component", `<p>Outer page</p><x-card id=h></x-card><script>const r=document.getElementById("h").attachShadow({mode:"closed"});r.innerHTML='<p id=p>Call ${PHONE}</p><label for=q>Query</label><input id=q><button id=b>Inside</button>';window.probe=()=>({p:r.getElementById("p").getBoundingClientRect().toJSON(),q:r.getElementById("q").value,b:window.hit||0});r.getElementById("b").addEventListener("click",()=>{window.hit=1})</script>`),
  "/select": doc("Contact", `<label for=s>Send to</label><select id=s><option>${MAIL}</option><option>Someone else</option></select>`),
  "/title": doc(`${NAME} - Inbox`, `<button aria-label="Message from ${NAME}">Open</button><p>You have one new message.</p>`),
  "/long": doc("Report", `<p id=t style="font-size:9px">${filler}The report was approved by ${FAR_NAME} yesterday.</p><button>Next</button>`),
  "/images": doc("Scans", `<button>Next</button>${[0, 1, 2, 3, 4].map(card).join("")}`),
  "/background": doc("Badge", `<button>Next</button><div id=d style="width:420px;height:60px"></div><script>const c=document.createElement("canvas");c.width=420;c.height=60;const g=c.getContext("2d");g.fillStyle="#fff";g.fillRect(0,0,420,60);g.fillStyle="#000";g.font="22px monospace";g.fillText("Phone 9876501239",10,38);document.getElementById("d").style.background="url("+c.toDataURL()+")"</script>`),
  // Shapes that crashed a WebAssembly detector on a real page: empty, one colour, hairline, noise, half outside the screen.
  "/oddimages": doc("Odd", `<button>Next</button><p>Call ${PHONE}</p>${[[60, 24], [61, 25], [1200, 24], [60, 300], [300, 200], [64, 64]].map(([w, h], i) => `<canvas id=o${i} width=${w} height=${h} style="${i === 4 ? "position:absolute;left:1100px;top:-150px" : ""}"></canvas>`).join("")}<img width=200 height=60 src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='0' height='0'/>"><script>
    const c=(i)=>document.getElementById("o"+i).getContext("2d");
    c(1).fillRect(0,0,61,25);c(2).fillRect(0,11,1200,1);c(3).fillRect(30,0,1,300);
    const d=c(4).createImageData(300,200);let s=7;for(let k=0;k<d.data.length;k++)d.data[k]=k%4==3?255:(s=s*16807%2147483647)&255;c(4).putImageData(d,0,0);
    c(5).fillStyle="#777";c(5).fillRect(0,0,64,64);</script>`),
  "/private": doc("Private", `<style>body{background:#0f0}</style><p style="font-size:40px">Other tab ${PHONE}</p>`),
  "/opens": doc("Opener", `<a id=b href="/plain" target="_blank">Open details</a>`),
  "/clinic": doc("Clinic", `<p>नाम: राहुल शर्मा</p><p>फ़ोन: ९८७६५०१२३४</p><button>आगे</button>`),
  "/plain": doc("Plain", `<button id=b onclick="window.hits=(window.hits||0)+1">Press</button><label for=t>Text</label><input id=t><label for=s>City</label><select id=s><option>-</option><option>${MAIL}</option></select><p>Reach us at ${MAIL}</p>`),
};
const site = createServer((req, res) => {
  const body = PAGES[new URL(req.url, ORIGIN).pathname];
  res.writeHead(body ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" }).end(body ?? "");
});
await new Promise((r) => site.listen(SITE, "127.0.0.1", r));

// ---- scripted agent server ------------------------------------------------------------------------------------------
let script, delayMs, seen;
const mock = createServer((req, res) => {
  if (req.method === "GET") return res.writeHead(200, { "content-type": "application/json" }).end('{"model_reachable":true}'); // the panel's health check
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const { screenshot: _s, ...rest } = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(rest);
    const action = script(rest, seen.length);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: action.type === "done" ? "done" : "continue", action, model: "scripted", latency_ms: 1, message: "" }));
  });
});
await new Promise((r) => mock.listen(MOCK, "127.0.0.1", r));

// ---- harness ------------------------------------------------------------------------------------------------------------
const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${String(detail).slice(0, 200)})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 60_000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) if (await fn()) return true; return false; };

async function scenario(name, path, fn, ext = shipped) {
  seen = []; delayMs = 0; script = () => ({ type: "done", summary: "ok" });
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "ps11-")), {
    headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`], viewport: { width: 1280, height: 800 },
  });
  try {
    let [sw] = ctx.serviceWorkers();
    sw ??= await ctx.waitForEvent("serviceworker");
    await sw.evaluate((v) => chrome.storage.local.set({ settings: v }), { serverUrl: `http://127.0.0.1:${MOCK}`, maxSteps: 8, stepTimeoutMs: 30_000, extraOrigins: [ORIGIN] });
    const page = await ctx.newPage();
    await page.goto(ORIGIN + path);
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, `${ORIGIN}/*`);
    const pp = ctx.waitForEvent("page");
    await sw.evaluate((u) => chrome.windows.create({ url: u, type: "popup", width: 700, height: 1000 }), `chrome-extension://${new URL(sw.url()).host}/src/sidepanel/index.html?tab=${tabId}`);
    const panel = await pp;
    await panel.waitForLoadState();
    const env = {
      ctx, sw, page, panel, tabId,
      capture: () => panel.evaluate((t) => chrome.runtime.sendMessage({ type: "capture", tabId: t }), tabId),
      status: () => panel.textContent("#status"),
      start: async (task) => { await panel.fill("#task", task); await panel.click("#start"); },
      ended: (re, ms) => until(async () => re.test(await panel.textContent("#status")), ms),
      // Share of near-black/near-white transitions in a box of the redacted image: text has many, a black box or a blur has almost none.
      ink: (image, [x, y, w, h]) => panel.evaluate(async ({ image, x, y, w, h }) => {
        const i = new Image(); i.src = image; await i.decode();
        const c = document.createElement("canvas"); c.width = i.naturalWidth; c.height = i.naturalHeight;
        const g = c.getContext("2d"); g.drawImage(i, 0, 0);
        const d = g.getImageData(Math.round(x), Math.round(y), Math.max(2, Math.round(w)), Math.max(2, Math.round(h)));
        let e = 0;
        for (let j = 0; j < d.height; j++) for (let k = 0; k < d.width - 1; k++) { const p = (j * d.width + k) * 4; if (Math.abs(d.data[p] - d.data[p + 4]) > 90) e++; }
        return e / (d.width * d.height);
      }, { image, x, y, w, h }),
    };
    await fn(env);
  } catch (e) {
    check(`${name}: scenario crashed`, false, e);
  } finally {
    await ctx.close();
  }
}
const covered = (regions, [x, y, w, h]) => {
  let n = 0, t = 0;
  for (let j = y + 1; j < y + h; j += 2) for (let i = x + 1; i < x + w; i += 2) { t++; if (regions.some((r) => i >= r.bbox[0] && i < r.bbox[0] + r.bbox[2] && j >= r.bbox[1] && j < r.bbox[1] + r.bbox[3])) n++; }
  return n / t;
};
const boxOf = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
/** Box of `needle` inside the first text node of an element. */
const textBox = (page, sel, needle) => page.$eval(sel, (e, s) => { const n = e.firstChild, i = n.data.indexOf(s), r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + s.length); const b = r.getClientRects()[0]; return [b.x, b.y, b.width, b.height]; }, needle);

// ---- privacy ------------------------------------------------------------------------------------------------------------
await scenario("show password", "/showpw", async (e) => {
  await e.sw.evaluate((v) => chrome.storage.session.set({ vault: { PASSWORD: v } }), SECRET);
  const { result: r } = await e.capture();
  check("password made visible by a 'show password' toggle is painted", covered(r.regions, await boxOf(e.page, "#password")) > 0.9);
  check("a vault secret shown in an ordinary field is painted", covered(r.regions, await boxOf(e.page, "#n")) > 0.9);
  check("neither value is in the payload", !/tr0ub4dor|kettle/.test(JSON.stringify(r.payload)));
});
await scenario("iframe", "/iframe", async (e) => {
  const { result: r } = await e.capture();
  check("iframe content (not readable by the detectors) is painted over", covered(r.regions, await boxOf(e.page, "#f")) > 0.9);
});
await scenario("shadow", "/shadow", async (e) => {
  const { result: r } = await e.capture();
  const p = (await e.page.evaluate(() => window.probe())).p;
  const text = r.payload.texts.join("|");
  check("text in a (closed) shadow root is detected and painted", covered(r.regions, [p.x + 42, p.y + 1, 60, p.height - 4]) > 0.9 && /Call \[PHONE_1\]/.test(text), text);
  const q = r.payload.elements.find((x) => x.label === "Query"), b = r.payload.elements.find((x) => x.text === "Inside");
  script = (_r, n) => (n === 1 ? { type: "type", element_id: q?.id ?? 999, text: "hello" } : n === 2 ? { type: "click", element_id: b?.id ?? 999 } : { type: "done", summary: "ok" });
  await e.start("use the component");
  await e.ended(/^done:/);
  const after = await e.page.evaluate(() => window.probe());
  check("the agent can type and click inside a shadow root", after.q === "hello" && after.b === 1, JSON.stringify(after));
});
await scenario("select", "/select", async (e) => {
  const { result: r } = await e.capture();
  check("personal data shown by a <select> is painted", covered(r.regions, await boxOf(e.page, "#s")) > 0.9);
  check("... and sent as a placeholder only", !JSON.stringify(r.payload).includes(MAIL) && r.payload.elements.some((x) => /^\[EMAIL_\d+\]$/.test(x.value ?? "")));
});
await scenario("title", "/title", async (e) => {
  const { result: r } = await e.capture();
  const json = JSON.stringify(r.payload);
  check("a name that is only in the page title or an aria-label is not sent", r.payload && !/Ananya|Krishnan/.test(json), `${r.payload?.title} | ${r.payload?.elements[0]?.label}`);
});
await scenario("long text", "/long", async (e) => {
  const { result: r } = await e.capture();
  check("a name beyond the NER model's 512-token window is found", r.payload && !/Rohan|Deshpande/.test(JSON.stringify(r.payload)) && covered(r.regions, await textBox(e.page, "#t", FAR_NAME)) > 0.9);
});
await scenario("many images", "/images", async (e) => {
  // The last digits of each number: right of the category label that is drawn on a black box.
  const inks = async (r) => { const o = []; for (let i = 0; i < 5; i++) { const [x, y, , h] = await boxOf(e.page, `#c${i}`); o.push(+(await e.ink(r.image, [x + 150, y + 20, 60, h - 36])).toFixed(3)); } return o; };
  const raw = await inks({ image: "data:image/png;base64," + (await e.page.screenshot()).toString("base64") });
  const a = await inks((await e.capture()).result);
  check("images beyond the OCR budget are hidden, not sent unread", raw.every((v) => v > 0.03) && a.every((v) => v < 0.03), `text edges before ${raw} / after ${a}`);
  const second = (await e.capture()).result;
  check("they are read on the next step (cached images are free)", !second.regions.some((r) => r.category === "IMAGE") && second.regions.filter((r) => r.source === "ocr" && r.category === "PHONE").length === 5 && (await inks(second)).every((v) => v < 0.03));
});

await scenario("background image", "/background", async (e) => {
  const { result: r } = await e.capture();
  const [x, y, , h] = await boxOf(e.page, "#d");
  check("text in a CSS background image is read and painted", covered(r.regions, [x + 92, y + 20, 125, h - 38]) > 0.9 && r.regions.some((g) => g.source === "ocr"));
});
await scenario("odd images", "/oddimages", async (e) => {
  const ok = [];
  for (let i = 0; i < 4; i++) { // several steps: three new images are read per step
    const r = await Promise.race([e.capture(), sleep(45_000).then(() => ({ ok: false, error: "no answer" }))]);
    ok.push(r.ok && !/9876501234/.test(JSON.stringify(r.result.payload)) ? "ok" : r.error);
  }
  check("empty, hairline, noisy and half-hidden images do not break the capture", ok.every((x) => x === "ok"), ok.join(", "));
});
{
  // A copy of the build whose picture reader fails as a crashed WebAssembly module does (seen once on a real page).
  const broken = mkdtempSync(join(tmpdir(), "ps11-ext-"));
  cpSync(shipped, broken, { recursive: true, dereference: true });
  writeFileSync(join(broken, "tesseract/worker.min.js"), `onmessage = ({ data: m }) => postMessage({ ...m, status: m.action === "recognize" ? "reject" : "resolve", data: m.action === "recognize" ? "RuntimeError: divide by zero" : {} });`);
  await scenario("detector crash", "/images", async (e) => {
    const r = await e.capture();
    const again = await e.capture();
    const hidden = (x) => (x.ok ? x.result.regions.filter((g) => g.category === "IMAGE").length : 0);
    check("when the picture reader crashes, captures go on and every picture is hidden", hidden(r) === 5 && hidden(again) === 5, `${r.error ?? "captured"}, hidden: ${hidden(r)}, then ${hidden(again)} of 5`);
  }, broken);
  rmSync(broken, { recursive: true, force: true });
}
await scenario("Indian script", "/clinic", async (e) => {
  const json = JSON.stringify((await e.capture()).result.payload);
  check("a name and a phone number in Devanagari are not sent", !/राहुल|शर्मा|९८७६५/.test(json) && /\[PHONE_1\]/.test(json));
});
await scenario("another tab in front", "/plain", async (e) => {
  // The user looks at a different tab while the agent works. Its content must never be in the picture that is sent.
  const other = await e.ctx.newPage();
  await other.goto(ORIGIN + "/private");
  await other.bringToFront();
  const c = await e.capture();
  const green = c.ok ? await e.panel.evaluate(async (src) => {
    const i = new Image(); i.src = src; await i.decode();
    const k = document.createElement("canvas"); k.width = i.naturalWidth; k.height = i.naturalHeight;
    const g = k.getContext("2d"); g.drawImage(i, 0, 0);
    const d = g.getImageData(0, 0, k.width, k.height).data;
    let n = 0;
    for (let p = 0; p < d.length; p += 4) if (d[p] < 40 && d[p + 1] > 215 && d[p + 2] < 40) n++;
    return n / (d.length / 4);
  }, c.result.image) : 1;
  check("the screenshot is always of the task's own tab", green < 0.001, `share of the picture that shows the other tab: ${(100 * green).toFixed(0)}%`);
});

// ---- the loop -----------------------------------------------------------------------------------------------------------------
await scenario("stop", "/plain", async (e) => {
  delayMs = 5000;
  script = (r) => ({ type: "click", element_id: r.elements[0].id });
  await e.start("press the button");
  await until(() => seen.length === 1);
  const t0 = Date.now();
  await e.panel.click("#stop");
  const stopped = await e.ended(/^stopped:/, 15_000);
  const took = Date.now() - t0;
  await sleep(6000);
  const hits = await e.page.evaluate(() => window.hits ?? 0);
  check("Stop during a model call ends the task at once and the action does not run", stopped && took < 2000 && hits === 0, `stopped after ${took} ms, clicks on the page: ${hits}`);
});
await scenario("missing secret", "/plain", async (e) => {
  script = (r, n) => (n <= 2 ? { type: "type", element_id: r.elements.find((x) => x.label === "Text").id, text: "{SECRET:badge}" } : { type: "done", summary: "ok" });
  await e.start("enter my badge code");
  await e.ended(/^ask_user:/);
  const q = await e.status();
  await e.panel.fill("#secret-name", "badge", { timeout: 3000 }).catch(() => {});
  await e.panel.fill("#secret-value", SECRET, { timeout: 3000 }).catch(() => {});
  await e.panel.click("#save-secrets");
  await e.panel.fill("#reply", "done");
  await e.panel.click("#send-reply");
  const ok = await e.ended(/^done:/, 20_000);
  check("a missing vault secret pauses the task; it continues once the secret is added", ok && (await e.page.inputValue("#t")) === SECRET, `${q} -> ${await e.status()}`);
  check("the named secret never leaves the device", !JSON.stringify(seen).includes(SECRET) && seen.at(-1)?.available_secrets?.includes("badge"));
});
await scenario("capture during a task", "/plain", async (e) => {
  delayMs = 3000;
  script = (r, n) => (n === 1 ? { type: "type", element_id: r.elements.find((x) => x.label === "Text").id, text: "[EMAIL_1]" } : { type: "done", summary: "ok" });
  await e.start("copy the address into the box");
  await until(() => seen.length === 1);
  const c = await e.capture();
  await e.ended(/^(done|ask_user|error):/);
  check("a manual capture during a task is refused and does not wipe the task's placeholders", c.ok === false && (await e.page.inputValue("#t")) === MAIL, `${c.error ?? "allowed"} / field "${await e.page.inputValue("#t")}"`);
});
await scenario("select placeholder", "/plain", async (e) => {
  script = (r, n) => (n === 1 ? { type: "select", element_id: r.elements.find((x) => x.tag === "select").id, option: "[EMAIL_1]" } : { type: "done", summary: "ok" });
  await e.start("choose the address");
  await e.ended(/^(done|ask_user|error):/);
  check("a placeholder in a select action is resolved on the device", (await e.page.inputValue("#s")) === MAIL && !JSON.stringify(seen).includes(MAIL), seen[1]?.history?.[0]?.result);
});
await scenario("new tab", "/opens", async (e) => {
  script = (r, n) => (n === 1 ? { type: "click", element_id: r.elements[0].id } : { type: "done", summary: "ok" });
  await e.start("open the details");
  await e.ended(/^(done|error|ask_user):/);
  check("a link that opens a new tab is followed", seen[1]?.title === "Plain", seen[1]?.title);
});
await scenario("abandon", "/plain", async (e) => {
  script = () => ({ type: "ask_user", question: "Which one?" });
  await e.start("ask me");
  await e.ended(/^ask_user:/);
  await e.panel.click("#stop", { timeout: 3000 }).catch(() => {});
  check("a task that is waiting for an answer can be stopped", await e.ended(/^stopped:/, 3000), await e.status());
});
await scenario("one loop after a restart", "/plain", async (e) => {
  script = (r) => (r.step < 4 ? { type: "scroll", direction: "down", amount: 10 * r.step } : { type: "done", summary: "ok" });
  await e.sw.evaluate(async (tab) => {
    await chrome.storage.session.set({ agentLoop: { sessionId: "sdouble", task: "scroll", tabId: tab, step: 2, status: "running", updatedAt: Date.now(), history: [], pending: null } });
  }, e.tabId);
  const cdp = await e.ctx.newCDPSession(e.panel);
  await cdp.send("ServiceWorker.enable");
  const found = new Map();
  cdp.on("ServiceWorker.workerVersionUpdated", (m) => m.versions.forEach((v) => found.set(v.versionId, v)));
  await sleep(1000);
  const v = [...found.values()].find((x) => x.scriptURL.startsWith("chrome-extension:") && x.runningStatus === "running");
  await cdp.send("ServiceWorker.stopWorker", { versionId: v.versionId });
  // The watchdog alarm wakes the worker: start-up code and the alarm listener both try to resume.
  await e.panel.evaluate(() => chrome.alarms.create("privasight-watchdog", { when: Date.now() + 200 }));
  await e.ended(/^done:/, 45_000);
  await sleep(1500);
  const steps = seen.map((r) => r.step).join(",");
  check("the watchdog alarm resumes a task once, not twice", steps === "2,3,4", `request steps ${steps}`);
});

mock.close(); site.close();
const pass = results.filter(Boolean).length;
console.log(`\nphase 11: ${pass}/${results.length} checks passed`);
process.exit(pass === results.length ? 0 : 1);
