import type { Action, AgentEvent, Phase, StepRequest } from "../shared/protocol";
import type { ObserveResult } from "../shared/types";
import { DEFAULTS, getSettings, isAllowedUrl, normaliseOrigin, saveSettings } from "../shared/settings";
import { SECRET_NAME, clearSecrets, loadSecrets, saveSecrets } from "../vault";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const make = (tag: string, cls: string, ...kids: (string | Node)[]) => {
  const n = document.createElement(tag);
  n.className = cls;
  n.append(...kids);
  return n;
};

/** Text with its placeholders ([PHONE_1], {PASSWORD}) drawn as covered values. The text itself is unchanged. */
function marked(text: string): Node[] {
  // split() with one group puts the placeholders at the odd positions.
  return text.split(/(\[[A-Z]+_\d+\]|\{(?:PASSWORD|OTP|SECRET:[\w-]+)\})/)
    .map((t, i) => (i % 2 ? make("span", "ph", t) : document.createTextNode(t)));
}

/** The picture, the counts and the JSON of one request. */
function showSent(image: string, p: Pick<StepRequest, "redaction_summary"> | null, title: string): void {
  $("empty").hidden = true;
  $("view-title").textContent = title;
  const shot = $<HTMLImageElement>("shot");
  shot.src = image;
  shot.hidden = false;
  $("json").replaceChildren(...marked(p ? JSON.stringify(p, null, 2) : "(blocked)"));
  const counts = Object.entries(p?.redaction_summary ?? {});
  const total = counts.reduce((n, [, v]) => n + v, 0);
  $("hidden-count").replaceChildren(make("li", "sum", total ? `${total} hidden` : "Nothing private found"), ...counts.map(([k, v]) => make("li", "", `${k} ${v}`)));
  $("hidden-count").hidden = !p;
}

const FOUND_BY: Record<string, string> = { regex: "Pattern", ner: "Name detector", face: "Face detector", rule: "Field rule", dom: "Field rule", vault: "Saved secret", ocr: "Text in image", video: "Video" };

/** Shows only what the background worker produced for sending: the redacted image and the outgoing JSON. */
function render(r: ObserveResult): void {
  showSent(r.image, r.payload, "What the AI can see");
  $("guard").textContent = r.guard.blocked ? `Leak guard blocked this step (secrets found: ${r.guard.hits.join(", ")})` : "";
  const timing = Object.entries(r.timingMs).map(([k, v]) => `${k} ${v}ms`).join(", ");
  const p = r.payload;
  const backend = r.ml ? ` [ner ${r.ml.backend.ner}${r.ml.backend.nerModel ? ` (${r.ml.backend.nerModel})` : ""}, face ${r.ml.backend.face}]` : "";
  $("info").textContent = (p ? `${p.elements.length} elements, ${r.regions.length} redacted; ${timing}` : timing) + backend;

  const regions = $<HTMLTableElement>("regions");
  regions.replaceChildren();
  for (const g of r.regions) {
    const tr = regions.insertRow();
    tr.insertCell().textContent = g.category;
    tr.insertCell().textContent = FOUND_BY[g.source] ?? g.source;
    tr.insertCell().textContent = g.bbox.map(Math.round).join(", ");
  }

  const table = $<HTMLTableElement>("els");
  table.replaceChildren();
  for (const e of p?.elements ?? []) {
    const tr = table.insertRow();
    tr.insertCell().textContent = String(e.id);
    tr.insertCell().textContent = `${e.tag}${e.type ? `[${e.type}]` : ""}`;
    tr.insertCell().textContent = e.redacted ? `${e.label ?? ""} [hidden]` : e.label || e.text || "";
  }
}

async function refreshVaultInfo(): Promise<void> {
  const names = Object.keys(await loadSecrets());
  $("vault-info").textContent = names.length ? `stored: ${names.join(", ")}` : "empty";
}

$("save-secrets").addEventListener("click", async () => {
  const secrets = await loadSecrets();
  const pw = $<HTMLInputElement>("secret-password");
  const otp = $<HTMLInputElement>("secret-otp");
  if (pw.value) secrets.PASSWORD = pw.value;
  if (otp.value) secrets.OTP = otp.value;
  // Any other secret gets a name; the model asks for it as {SECRET:name}.
  const name = $<HTMLInputElement>("secret-name"), value = $<HTMLInputElement>("secret-value");
  if (name.value.trim() || value.value) {
    if (!SECRET_NAME.test(name.value.trim()) || !value.value) {
      $("vault-info").textContent = "A named secret needs a value and a name made of letters, digits, _ or -";
      return;
    }
    secrets[name.value.trim()] = value.value;
  }
  await saveSecrets(secrets);
  pw.value = otp.value = name.value = value.value = "";
  await refreshVaultInfo();
});

$("clear-secrets").addEventListener("click", async () => {
  await clearSecrets();
  await refreshVaultInfo();
});

$<HTMLInputElement>("tech").addEventListener("change", (e) => document.body.classList.toggle("tech", (e.target as HTMLInputElement).checked));

$<HTMLInputElement>("privacy").addEventListener("change", (e) => {
  $("privacy-box").style.display = (e.target as HTMLInputElement).checked ? "" : "none";
});

$("capture").addEventListener("click", async () => {
  $("err").textContent = "";
  const button = $<HTMLButtonElement>("capture");
  button.disabled = true;
  button.textContent = "Looking…";
  // ?tab=<id> lets tests target a tab when the panel is opened as a normal tab.
  const tab = new URLSearchParams(location.search).get("tab");
  const res = await chrome.runtime.sendMessage({ type: "capture", tabId: tab ? Number(tab) : undefined }).catch((e) => ({ ok: false, error: String(e) }));
  button.disabled = false;
  button.textContent = "Capture & mark";
  if (!res?.ok) {
    $("err").textContent = res?.error ?? "capture failed";
    return;
  }
  $("run").hidden = true; // the last task is over; this is a new look at the page
  render(res.result as ObserveResult);
});

void refreshVaultInfo();

// ---- agent task loop UI -------------------------------------------------------------------
const tabParam = () => {
  const t = new URLSearchParams(location.search).get("tab");
  return t ? Number(t) : undefined;
};

/** `text` is the plain status ("done: ..."); the banner says the same in everyday words. */
function setStatus(text: string): void {
  $("status").textContent = text;
  $("run").hidden = !text;
  const [, reason, rest] = text.match(/^(done|ask_user|error|stopped|step_limit): ([\s\S]*)$/) ?? [];
  const banner = $("banner");
  banner.dataset.state = reason === "done" ? "done" : reason === "ask_user" || reason === "step_limit" ? "ask" : reason === "error" ? "error" : reason || text === "running..." || /^resumed/.test(text) ? "" : "error";
  const say = reason === "done" ? `Finished. ${rest}` : reason === "ask_user" ? `The agent asks: ${rest}` : reason ? rest : text === "running..." ? "Working…" : text;
  banner.replaceChildren(...marked(say));
  if (reason) setPhase(undefined);
}

const PHASES: Phase[] = ["see", "hide", "check", "ask", "act"];
const PHASE_TEXT: Record<Phase, string> = {
  see: "looking at the page", hide: "hiding private data", check: "checking for leaks", ask: "waiting for the AI", act: "acting on the page",
};
function setPhase(phase: Phase | undefined, step?: number): void {
  const at = phase ? PHASES.indexOf(phase) : -1;
  $("loop").querySelectorAll("li").forEach((li, i) => {
    li.className = i < at ? "past" : i === at ? "now" : "";
    if (i === at) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
  if (phase) $("banner").textContent = `Step ${step}: ${PHASE_TEXT[phase]}`;
}

/** The model's action in words, with the control's label from the request it answered. */
function describe(a: Action, p: StepRequest): string {
  const name = (id: number) => {
    const e = p.elements.find((x) => x.id === id);
    const t = e?.label || e?.text || e?.placeholder;
    return t ? `“${t.length > 40 ? `${t.slice(0, 40)}…` : t}”` : `control ${id}`;
  };
  switch (a.type) {
    case "click": return `Click ${name(a.element_id)}`;
    case "type": return `Type ${a.text} in ${name(a.element_id)}`;
    case "select": return `Choose ${a.option} in ${name(a.element_id)}`;
    case "scroll": return `Scroll ${a.direction}`;
    case "press_key": return `Press ${a.key}`;
    case "navigate": return `Open ${a.url}`;
    case "wait": return "Wait for the page";
    case "ask_user": return "Ask the user";
    case "done": return "Task finished";
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function addStep(e: Extract<AgentEvent, { type: "agent:step" }>): void {
  const p = JSON.parse(e.payloadJson) as StepRequest;
  const timing = Object.entries(e.timings).map(([k, v]) => `${k} ${v}ms`).join(", ");
  const { capture = 0, ml = 0, map = 0, rules = 0, paint = 0, server = 0 } = e.timings;
  const typed = e.action.type === "type" ? e.action.text : e.action.type === "select" ? e.action.option : "";
  const filled = /\[[A-Z]+_\d+\]|\{[A-Z]/.test(typed) ? "Real value filled in on this device. " : "";
  // The first child is the exact action as the model gave it; the checks in eval/ read it.
  const raw = make("div", "raw", `step ${e.step}: ${JSON.stringify(e.action)} [${e.status}] ${timing}`);
  if (e.note) raw.append(document.createElement("br"), `note: ${e.note}`);
  const img = document.createElement("img");
  img.src = e.image;
  img.alt = "";
  const thumb = make("button", "thumb", img);
  thumb.title = `Show what was sent in step ${e.step}`;
  thumb.setAttribute("aria-label", thumb.title);
  const show = () => {
    showSent(e.image, p, `What the AI saw in step ${e.step}`);
    document.querySelectorAll(".thumb").forEach((t) => t.setAttribute("aria-pressed", String(t === thumb)));
  };
  thumb.addEventListener("click", () => {
    show();
    $("view").scrollIntoView({ behavior: "smooth" });
  });
  $("log").append(make("div", "step", raw, make("span", "num", String(e.step)), make("div", "what", ...marked(describe(e.action, p))),
    make("div", "more", `${filled}Hiding ${seconds(capture + ml + map + rules + paint)}, AI ${seconds(server)}`), thumb));
  // The Privacy view always shows exactly what left the device for the latest step.
  show();
}

function setRunning(running: boolean): void {
  $<HTMLButtonElement>("start").disabled = running;
  $<HTMLButtonElement>("stop").disabled = !running;
  $<HTMLButtonElement>("clear-panel").disabled = running;
}

$("start").addEventListener("click", async () => {
  const task = $<HTMLInputElement>("task").value.trim();
  if (!task) return;
  cleared = false;
  $("log").replaceChildren();
  $("err").textContent = $("guard").textContent = $("info").textContent = "";
  $("regions").replaceChildren(); // these two describe a manual capture, not the task
  $("els").replaceChildren();
  showQuestion(undefined);
  setStatus("running...");
  const res = await chrome.runtime.sendMessage({ type: "agent:start", task, tabId: tabParam() });
  if (res?.ok) setRunning(true);
  else setStatus(res?.error ?? "could not start");
});

let cleared = false;
/** Back to an empty panel. Saved secrets and settings stay; a task that waits for an answer is given up. */
$("clear-panel").addEventListener("click", async () => {
  if ($("reply-box").style.display !== "none") {
    cleared = true; // its "stopped" message belongs to what is being cleared
    await chrome.runtime.sendMessage({ type: "agent:stop" });
  }
  $<HTMLInputElement>("task").value = $<HTMLInputElement>("reply").value = "";
  for (const id of ["log", "regions", "els", "json", "hidden-count", "info", "err", "guard"]) $(id).replaceChildren();
  $("hidden-count").hidden = true;
  $<HTMLImageElement>("shot").removeAttribute("src");
  $("shot").hidden = true;
  $("empty").hidden = false;
  $("view-title").textContent = "What the AI can see";
  showQuestion(undefined);
  setRunning(false);
  setStatus("");
  $("task").focus();
});

$("stop").addEventListener("click", () => void chrome.runtime.sendMessage({ type: "agent:stop" }));

// ---- settings -----------------------------------------------------------------------------
async function showSettings(): Promise<void> {
  const s = await getSettings();
  $<HTMLInputElement>("set-server").value = s.serverUrl;
  $<HTMLInputElement>("set-steps").value = String(s.maxSteps);
  $<HTMLInputElement>("set-timeout").value = String(Math.round(s.stepTimeoutMs / 1000));
  $<HTMLTextAreaElement>("set-origins").value = s.extraOrigins.join("\n");
  $<HTMLInputElement>("set-places").checked = s.redactPlaces;
}

const currentTab = async () => {
  const id = tabParam();
  return id ? chrome.tabs.get(id) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
};

async function allowSite(): Promise<void> {
  const tab = await currentTab();
  const origin = normaliseOrigin(tab?.url ?? "");
  if (!origin) {
    $("settings-msg").textContent = "This page cannot be used (only http and https sites can).";
    return;
  }
  const s = await getSettings();
  await saveSettings({ ...s, extraOrigins: [...s.extraOrigins, origin] });
  await showSettings();
  $("settings-msg").textContent = `${origin} is allowed now`;
}
$("allow-site").addEventListener("click", () => void allowSite());
$("site-allow").addEventListener("click", () => void allowSite());

/** Offers "Allow this site" only while the page in front cannot be used. */
async function refreshSite(): Promise<void> {
  const url = (await currentTab().catch(() => undefined))?.url;
  const origin = normaliseOrigin(url ?? "");
  $("site").hidden = isAllowedUrl(url, (await getSettings()).extraOrigins);
  $("site-allow").hidden = !origin;
  $("site-text").textContent = origin ? `${new URL(origin).host} is not allowed yet` : "Open a website to use PrivaSight";
}
chrome.tabs.onActivated.addListener(() => void refreshSite());
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.url || change.status === "complete") void refreshSite();
});
chrome.storage.onChanged.addListener((c) => {
  if (c.settings) {
    void refreshSite();
    void refreshServer();
  }
});

async function refreshServer(): Promise<void> {
  const h = await chrome.runtime.sendMessage({ type: "server:health" }).catch(() => undefined);
  const el = $("server");
  el.dataset.state = h?.up && h.modelReady ? "ok" : "bad";
  el.textContent = !h?.up ? "AI server is off" : h.modelReady ? "AI is ready" : "AI server is on, but its model is not";
  el.title = h?.model ? `Model: ${h.model}` : "Start the server, or check its address in Settings";
}

$("save-settings").addEventListener("click", async () => {
  const origins = $<HTMLTextAreaElement>("set-origins").value.split("\n").map((x) => x.trim()).filter(Boolean);
  const res = await saveSettings({
    serverUrl: $<HTMLInputElement>("set-server").value,
    maxSteps: Number($<HTMLInputElement>("set-steps").value),
    stepTimeoutMs: Number($<HTMLInputElement>("set-timeout").value) * 1000,
    extraOrigins: origins,
    redactPlaces: $<HTMLInputElement>("set-places").checked,
  });
  $("settings-msg").textContent = res.errors.length ? res.errors.join(" ") : "saved";
  if (!res.errors.length) await showSettings();
});

$("reset-settings").addEventListener("click", async () => {
  await saveSettings(DEFAULTS);
  await showSettings();
  $("settings-msg").textContent = "defaults restored";
});

// ---- answering ask_user ---------------------------------------------------------------------
function showQuestion(question: string | undefined): void {
  $("reply-box").style.display = question ? "" : "none";
  if (question) {
    setStatus(`ask_user: ${question}`);
    $<HTMLButtonElement>("stop").disabled = false; // a waiting task can be abandoned
  }
}

$("send-reply").addEventListener("click", async () => {
  const answer = $<HTMLInputElement>("reply").value.trim();
  if (!answer) return;
  const res = await chrome.runtime.sendMessage({ type: "agent:reply", answer });
  if (res?.ok) {
    $<HTMLInputElement>("reply").value = "";
    showQuestion(undefined);
    setStatus("running...");
    setRunning(true);
  } else setStatus(res?.error ?? "could not send the answer");
});

// Reopening the panel (or a restarted worker) must show what the agent is doing now.
void showSettings();
void refreshSite();
void refreshServer();
setInterval(() => void refreshServer(), 20_000);
$("task").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !$<HTMLButtonElement>("start").disabled) $("start").click();
});
void chrome.runtime.sendMessage({ type: "agent:status" }).then((s: { running: boolean; waiting?: string } | undefined) => {
  if (s?.running) {
    setRunning(true);
    setStatus("running...");
  } else showQuestion(s?.waiting);
});

chrome.runtime.onMessage.addListener((e: AgentEvent) => {
  if (e.type === "agent:step") {
    addStep(e);
  } else if (e.type === "agent:phase") {
    $("run").hidden = false;
    setPhase(e.phase, e.step);
  } else if (e.type === "agent:resumed") {
    setStatus(`resumed at step ${e.step} after the browser restarted the agent`);
    setRunning(true);
  } else if (e.type === "agent:end") {
    if (cleared && e.reason === "stopped") return void (cleared = false);
    setStatus(`${e.reason}: ${e.message}`);
    setRunning(false);
    showQuestion(e.reason === "ask_user" ? e.message : undefined);
  }
});
