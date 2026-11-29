// SnapSpend — hybrid on-device + cloud payment-alert parser.
// Firebase AI Logic (firebase/ai) does the extraction. Chrome's built-in
// Gemini Nano runs it on the device when it can; Gemini in the cloud
// takes over when it can't.
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app-check.js";
import {
  getRemoteConfig,
  fetchAndActivate,
  getValue,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-remote-config.js";
import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  InferenceSource,
  Schema,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-ai.js";
import { firebaseConfig, recaptchaEnterpriseSiteKey } from "./firebase-config.js";

// ---------- Firebase setup ----------
if (String(firebaseConfig.apiKey).includes("PASTE_HERE")) {
  document.getElementById("error").textContent =
    "Firebase config missing: copy firebase-config.example.js to firebase-config.js and fill it in (see README).";
  document.getElementById("error").hidden = false;
  throw new Error("firebase-config.js not filled in");
}
const app = initializeApp(firebaseConfig);

// App Check must be ready before any AI Logic call (enforced for AI Logic).
// On localhost we use a debug token: the SDK prints it in the console once,
// then you register it in Firebase console > App Check > Manage debug tokens.
const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
if (isLocal) self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
initializeAppCheck(app, {
  provider: new ReCaptchaEnterpriseProvider(recaptchaEnterpriseSiteKey),
  isTokenAutoRefreshEnabled: true,
});

// Remote Config: categories and the cloud model can change without a redeploy.
const DEFAULTS = {
  categories: "Food,Cafe,Groceries,Transport,Shopping,Bills,Health,Entertainment,Transfer,Other",
  cloud_model: "gemini-3.5-flash-lite",
  default_mode: "prefer_on_device",
};
const rc = getRemoteConfig(app);
rc.settings.minimumFetchIntervalMillis = 60 * 60 * 1000;
rc.defaultConfig = DEFAULTS;
try {
  await fetchAndActivate(rc);
} catch (e) {
  console.warn("Remote Config fetch failed, using defaults", e);
}
const CATEGORIES = getValue(rc, "categories").asString().split(",").map((s) => s.trim()).filter(Boolean);
const CLOUD_MODEL = getValue(rc, "cloud_model").asString() || DEFAULTS.cloud_model;

const ai = getAI(app, { backend: new GoogleAIBackend() });

// ---------- Output schema (same shape for on-device and cloud) ----------
const KINDS = ["purchase", "refund", "cancellation", "transfer_out", "transfer_in", "not_a_payment"];

// Plain JSON Schema for Chrome's Prompt API (responseConstraint).
const jsonSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: KINDS },
    amount: { type: "number" },
    currency: { type: "string" },
    merchant: { type: "string" },
    category: { type: "string", enum: CATEGORIES },
    date: { type: "string" },
    time: { type: "string" },
    payment_method: { type: "string" },
    confidence: { type: "number" },
  },
  required: ["kind", "amount", "currency", "merchant", "category", "date", "time", "payment_method", "confidence"],
  additionalProperties: false,
};

// Same schema for Gemini in the cloud.
const cloudSchema = Schema.object({
  properties: {
    kind: Schema.enumString({ enum: KINDS }),
    amount: Schema.number(),
    currency: Schema.string(),
    merchant: Schema.string(),
    category: Schema.enumString({ enum: CATEGORIES }),
    date: Schema.string(),
    time: Schema.string(),
    payment_method: Schema.string(),
    confidence: Schema.number(),
  },
});

const MODE_MAP = {
  prefer_on_device: InferenceMode.PREFER_ON_DEVICE,
  only_on_device: InferenceMode.ONLY_ON_DEVICE,
  only_in_cloud: InferenceMode.ONLY_IN_CLOUD,
};

// Text requests declare text-only input so they can run on-device even when
// Chrome's multimodal flag is off. Image requests declare text + image.
function makeModel(modeKey, withImage) {
  return getGenerativeModel(ai, {
    mode: MODE_MAP[modeKey],
    onDeviceParams: {
      createOptions: {
        expectedInputs: withImage
          ? [{ type: "text", languages: ["en"] }, { type: "image" }]
          : [{ type: "text", languages: ["en"] }],
        expectedOutputs: [{ type: "text", languages: ["en"] }],
      },
      promptOptions: { responseConstraint: jsonSchema },
    },
    inCloudParams: {
      model: CLOUD_MODEL,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: cloudSchema,
        temperature: 0,
      },
    },
  });
}

// Step 1 for screenshots on the device: Gemini Nano reads the text in the image.
// Small models are much better at "copy the text" than at "read and reason" in one go,
// so we transcribe first and then parse the text with the same prompt as pasted alerts.
const reader = getGenerativeModel(ai, {
  mode: InferenceMode.ONLY_ON_DEVICE,
  onDeviceParams: {
    createOptions: {
      expectedInputs: [{ type: "text", languages: ["en"] }, { type: "image" }],
      expectedOutputs: [{ type: "text", languages: ["en"] }],
    },
  },
});
const READ_PROMPT =
  "Transcribe every line of text in this image exactly as written, keeping Korean characters. Output only the text, one line per line.";

function instructions() {
  const today = new Date().toISOString().slice(0, 10);
  return `You extract one expense record from a bank/card payment notification (SMS, push alert, or app screenshot). The text may be Korean or English.
Today is ${today}. Return JSON only.
Rules:
- amount: a plain number with no separators (12,500원 -> 12500). Use the paid amount, not a balance (잔액/누적).
- currency: ISO code (원/KRW -> "KRW", $ -> "USD").
- kind: "purchase" for 승인/결제 완료/approved; "cancellation" for 취소; "refund" for 환불; "transfer_out" for 출금/이체 sent; "transfer_in" for 입금 received; "not_a_payment" for anything else.
- merchant: the shop name (for purchases) or the other person/account (for transfers), copied exactly as written; "" only if truly absent.
- category: pick exactly one of: ${CATEGORIES.join(", ")}. Transfers -> "Transfer". Convenience stores (편의점) and supermarkets (마트) -> "Groceries"; coffee shops (커피/카페) -> "Cafe".
- date: YYYY-MM-DD (assume the current year if missing); time: HH:MM 24h; "" if unknown.
- payment_method: only the card or bank name exactly as written, plus last digits only if they are shown; never a date or time; "" if none.
- confidence: 0 to 1.`;
}

// ---------- UI state ----------
const $ = (id) => document.getElementById(id);
const modeSel = $("mode");
modeSel.value = getValue(rc, "default_mode").asString() || DEFAULTS.default_mode;
let activeTab = "text";
let imagePart = null; // { inlineData: { data, mimeType } }
let lastRecord = null;

// All sample alerts are made up: fictional card issuers, banks and shops.
const SAMPLES = [
  "[Web발신]\n한빛카드(1234)승인\n홍*동\n12,500원 일시불\n11/28 12:41\n모퉁이커피 회기역점\n누적1,234,560원",
  "[Web발신]\n[하늘은행]11/27 19:02\n123456**789\n김철수\n출금 50,000\n잔액1,203,400",
  "Northwind Bank: A $43.18 transaction was made at CORNER MARKET #552 on your card ending in 0921 on Nov 26, 2026 at 6:15 PM ET.",
  "[Web발신] 누리카드 승인취소 홍*동 29,900원 11/25 09:13 온마켓",
];

// ---------- On-device availability ----------
const DEVICE_LABELS = {
  available: ["ok", "Ready · available"],
  downloadable: ["wait", "Not downloaded yet · downloadable"],
  downloading: ["wait", "Downloading… (reload to see progress)"],
  unavailable: ["off", "Not supported here · cloud will be used"],
};
function setDevice(state, text) {
  $("deviceDot").className = "dot " + state;
  $("deviceStatus").textContent = text;
}

async function refreshDeviceStatus() {
  if (!("LanguageModel" in self)) {
    setDevice("off", "Not in this browser · cloud will be used");
    return;
  }
  try {
    const a = await LanguageModel.availability({
      expectedInputs: [{ type: "text", languages: ["en"] }],
      expectedOutputs: [{ type: "text", languages: ["en"] }],
    });
    const [state, text] = DEVICE_LABELS[a] || ["off", a];
    setDevice(state, text);
    $("downloadBtn").hidden = !(a === "downloadable" || a === "downloading");
    if (a === "available") warmUp();
  } catch (e) {
    setDevice("off", "Error: " + e.message);
  }
}

// The first Nano run after a page load can take 15+ seconds while Chrome loads
// the model into memory. Open (and close) one session early so it's warm by
// the time someone taps Extract. Nothing is sent anywhere.
let warmed = false;
async function warmUp() {
  if (warmed) return;
  warmed = true;
  try {
    const s = await LanguageModel.create({
      expectedInputs: [{ type: "text", languages: ["en"] }, { type: "image" }],
      expectedOutputs: [{ type: "text", languages: ["en"] }],
    });
    s.destroy();
  } catch (e) {
    console.info("Warm-up skipped", e.message);
  }
}

$("downloadBtn").addEventListener("click", async () => {
  // Model download must start from a user gesture.
  const bar = $("dlProgress");
  bar.hidden = false;
  $("downloadBtn").disabled = true;
  setDevice("wait", "Downloading…");
  const m = makeModel("prefer_on_device", false);
  try {
    await m.initializeDeviceModel((loaded) => {
      bar.value = loaded;
      setDevice("wait", `Downloading… ${Math.round(loaded * 100)}%`);
      if (loaded >= 1) setTimeout(refreshDeviceStatus, 1500);
    });
  } catch (e) {
    setDevice("off", "Download failed: " + e.message);
    $("downloadBtn").disabled = false;
  }
});

// ---------- Tabs, samples, image ----------
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    activeTab = t.dataset.tab;
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    document.querySelectorAll(".pane").forEach((p) => (p.hidden = p.dataset.pane !== activeTab));
  })
);

document.querySelectorAll(".sample[data-i]").forEach((b) =>
  b.addEventListener("click", () => ($("alertText").value = SAMPLES[+b.dataset.i]))
);

$("imageInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!["image/png", "image/jpeg"].includes(file.type)) return showError("Please use a PNG or JPEG image.");
  setImage(await fileToDataUrl(file), file.type);
});

$("sampleImg").addEventListener("click", () => setImage(drawSampleScreenshot(), "image/png"));

function setImage(dataUrl, mimeType) {
  imagePart = { inlineData: { data: dataUrl.split(",")[1], mimeType } };
  const img = $("preview");
  img.src = dataUrl;
  img.hidden = false;
}

function fileToDataUrl(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}

// A made-up "payment complete" screen drawn on a canvas, so the demo needs no real data.
// This is the screen you'd screenshot for a small payment that never sent a text.
function drawSampleScreenshot() {
  const W = 540, H = 720;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, W, H);
  g.fillStyle = "#2f6fed";
  g.beginPath();
  g.arc(W / 2, 120, 44, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = "#fff";
  g.lineWidth = 9;
  g.lineCap = g.lineJoin = "round";
  g.beginPath();
  g.moveTo(W / 2 - 20, 122);
  g.lineTo(W / 2 - 4, 138);
  g.lineTo(W / 2 + 22, 106);
  g.stroke();
  g.textAlign = "center";
  g.fillStyle = "#111";
  g.font = "bold 34px sans-serif";
  g.fillText("결제 완료", W / 2, 222);
  g.font = "bold 54px sans-serif";
  g.fillText("4,800원", W / 2, 300);
  g.fillStyle = "#eee";
  g.fillRect(40, 350, W - 80, 2);
  g.font = "30px sans-serif";
  const rows = [["가맹점", "동네편의점 이문점"], ["결제수단", "누리카드"], ["일시", "2026.11.28 08:05"], ["할부", "일시불"]];
  rows.forEach(([k, v], i) => {
    const y = 410 + i * 62;
    g.textAlign = "left";
    g.fillStyle = "#888";
    g.fillText(k, 48, y);
    g.textAlign = "right";
    g.fillStyle = "#111";
    g.fillText(v, W - 48, y);
  });
  g.fillStyle = "#2f6fed";
  g.beginPath();
  g.roundRect(40, 640, W - 80, 60, 14);
  g.fill();
  g.fillStyle = "#fff";
  g.textAlign = "center";
  g.font = "bold 28px sans-serif";
  g.fillText("확인", W / 2, 680);
  return c.toDataURL("image/png");
}

// Common shop words win over the model's guess, so the same shop always lands
// in the same category (small models wobble between close categories).
const CATEGORY_HINTS = [
  [/편의점|마트|슈퍼|market|grocer/i, "Groceries"],
  [/커피|카페|coffee|cafe|café/i, "Cafe"],
  [/택시|버스|지하철|철도|taxi|transit|metro/i, "Transport"],
  [/약국|병원|의원|pharmacy|clinic/i, "Health"],
];

// ---------- Extraction ----------
async function extract(modeKey, withImage, parts) {
  const result = await makeModel(modeKey, withImage).generateContent(parts);
  const source =
    result.response.inferenceSource || (modeKey === "only_in_cloud" ? InferenceSource.IN_CLOUD : "unknown");
  const record = JSON.parse(stripFences(result.response.text()));
  record.category = CATEGORIES.includes(record.category) ? record.category : "Other";
  if (record.kind === "purchase" || record.kind === "refund" || record.kind === "cancellation") {
    const hit = CATEGORY_HINTS.find(([re, cat]) => re.test(record.merchant || "") && CATEGORIES.includes(cat));
    if (hit) record.category = hit[1];
  }
  // Small models sometimes miss this one; a transfer is always a transfer.
  if ((record.kind === "transfer_out" || record.kind === "transfer_in") && CATEGORIES.includes("Transfer")) {
    record.category = "Transfer";
  }
  return { record, source };
}

$("parseBtn").addEventListener("click", async () => {
  hideError();
  const btn = $("parseBtn");
  let parts;
  if (activeTab === "text") {
    const text = $("alertText").value.trim();
    if (!text) return showError("Paste a payment alert first.");
    parts = [{ text: `${instructions()}\n\nNotification:\n"""${text}"""` }];
  } else {
    if (!imagePart) return showError("Choose a screenshot first.");
    parts = [{ text: `${instructions()}\n\nThe notification is in this screenshot.` }, imagePart];
  }

  btn.disabled = true;
  setBusy(true);
  const t0 = performance.now();
  let phase = "Extracting";
  const paint = () => (btn.textContent = `${phase}… ${Math.floor((performance.now() - t0) / 1000)}s`);
  paint();
  const tick = setInterval(paint, 250);
  try {
    let withImage = activeTab === "image";
    let transcript = "";
    // Screenshots, on-device path: read the text with Nano first, then parse it as text.
    // If Nano can't run here, fall through to the single image request (cloud in hybrid mode).
    if (withImage && modeSel.value !== "only_in_cloud") {
      phase = "Reading screenshot on-device";
      try {
        const read = await reader.generateContent([{ text: READ_PROMPT }, imagePart]);
        transcript = read.response.text().trim();
      } catch (e) {
        if (modeSel.value === "only_on_device") throw e;
        console.warn("On-device read failed; sending the image instead", e);
      }
      phase = "Extracting";
    }
    const imageParts = parts;
    if (transcript) {
      parts = [{ text: `${instructions()}\n\nNotification (read from a screenshot):\n"""${transcript}"""` }];
      withImage = false;
    }
    let record, source;
    let escalated = false;
    try {
      ({ record, source } = await extract(modeSel.value, withImage, parts));
    } catch (e) {
      // Gemini Nano occasionally fails outright (e.g. kErrorUnknown on a cold start).
      // In hybrid mode that is one more reason to ask the cloud.
      if (modeSel.value !== "prefer_on_device") throw e;
      console.warn("On-device run failed; asking the cloud", e);
      ({ record, source } = await extract("only_in_cloud", activeTab === "image", imageParts));
      escalated = true;
    }
    // Hybrid escalation: in "prefer on-device" mode, if Gemini Nano's answer looks
    // incomplete (a purchase with no merchant, or low confidence), ask the cloud
    // model once, with the original input. "On-device only" never escalates.
    if (
      !escalated &&
      modeSel.value === "prefer_on_device" &&
      source === InferenceSource.ON_DEVICE &&
      ((record.kind === "purchase" && !record.merchant) || (record.confidence ?? 1) < 0.6)
    ) {
      try {
        ({ record, source } = await extract("only_in_cloud", activeTab === "image", imageParts));
        escalated = true;
      } catch (e) {
        console.warn("Cloud escalation failed; keeping on-device result", e);
      }
    }
    // Grounding check on "paid with": keep the card/bank name, and keep card digits
    // only if they really appear in the alert (Nano sometimes invents them or
    // drags in the date).
    const sourceText = transcript || (activeTab === "text" ? $("alertText").value : "");
    if (sourceText && record.payment_method) record.payment_method = cleanPaymentMethod(record.payment_method, sourceText);
    if (transcript && !escalated) {
      record.merchant = fullMerchantLine(record.merchant, transcript);
      record.read_on_device = transcript;
    }
    const ms = Math.round(performance.now() - t0);
    lastRecord = { ...record, source, escalated, ms, savedAt: Date.now() };
    renderResult(lastRecord);
  } catch (e) {
    console.error(e);
    showError(
      modeSel.value === "only_on_device"
        ? `On-device model couldn't run here (${e.message}). Try "Prefer on-device".`
        : `Extraction failed: ${e.message}`
    );
  } finally {
    clearInterval(tick);
    setBusy(false);
    btn.disabled = false;
    btn.textContent = "Extract expense";
  }
});

// While a run is going, lock the inputs so the answer matches what's on screen.
function setBusy(on) {
  document.querySelectorAll(".tab, .sample, #mode, #alertText").forEach((x) => (x.disabled = on));
  $("drop").classList.toggle("locked", on);
}

// Nano sometimes returns only part of a shop name ("이문점" for "동네편의점 이문점").
// If the transcript has a short merchant line that contains the answer, use the whole line.
function fullMerchantLine(merchant, transcript) {
  if (!merchant) return merchant;
  for (const raw of transcript.split("\n")) {
    const line = raw.replace(/^\s*(가맹점|상호|사용처|결제처|merchant|store)\s*[:：]?\s*/i, "").trim();
    if (line.length > merchant.length && line.length <= 30 && line.includes(merchant) && !/\d/.test(line)) return line;
  }
  return merchant;
}

function cleanPaymentMethod(pm, src) {
  pm = pm.replace(/X{2,}/g, "").trim();
  const name = (pm.match(/^[^\d(]+/) || [""])[0].trim();
  const tail = (pm.match(/\(\d{3,4}\)|\d{2,}\*+\d+|\d{4}$/) || [])[0];
  if (tail && src.includes(tail.replace(/[()]/g, ""))) return tail.startsWith("(") ? name + tail : `${name} ${tail}`.trim();
  return name;
}

function stripFences(s) {
  return s.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
}

function fmtAmount(r) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: r.currency || "KRW" }).format(r.amount);
  } catch {
    return `${r.amount} ${r.currency}`;
  }
}

const KIND_LABELS = {
  purchase: "Purchase",
  refund: "Refund",
  cancellation: "Cancellation",
  transfer_out: "Transfer out",
  transfer_in: "Transfer in",
  not_a_payment: "Not a payment",
};
const CATEGORY_ICONS = {
  Food: "🍜", Cafe: "☕", Groceries: "🛒", Transport: "🚇", Shopping: "🛍️",
  Bills: "🧾", Health: "💊", Entertainment: "🎬", Transfer: "🔁", Other: "•",
};
const isInflow = (r) => ["refund", "cancellation", "transfer_in"].includes(r.kind);

function renderResult(r) {
  $("resultCard").hidden = false;
  const badge = $("sourceBadge");
  const onDevice = r.source === InferenceSource.ON_DEVICE;
  badge.textContent = onDevice ? "📱 On-device · Gemini Nano" : r.source === InferenceSource.IN_CLOUD ? "☁️ Cloud · Gemini" : r.source;
  badge.className = "badge " + (onDevice ? "device" : "cloud");
  const how = onDevice
    ? r.read_on_device ? "Read + parsed on your device" : "Parsed on your device"
    : r.escalated ? "Nano unsure, Gemini cloud checked" : "Gemini via Firebase AI Logic";
  $("sourceMeta").textContent = `${how} · ${(r.ms / 1000).toFixed(1)} s`;
  $("kindChip").textContent = KIND_LABELS[r.kind] || r.kind;
  const amt = $("amountBig");
  amt.textContent = (isInflow(r) ? "+" : "") + fmtAmount(r);
  amt.className = "amount" + (isInflow(r) ? " plus" : "");
  $("merchantBig").textContent =
    r.merchant || (r.kind === "transfer_out" || r.kind === "transfer_in" ? "Bank transfer" : "Unknown merchant");
  const rows = [
    ["Category", `${CATEGORY_ICONS[r.category] || ""} ${r.category}`],
    ["When", [r.date, r.time].filter(Boolean).join(" ") || "—"],
    [r.kind === "transfer_out" || r.kind === "transfer_in" ? "Bank" : "Paid with", r.payment_method || "—"],
    ["Confidence", Math.round((r.confidence || 0) * 100) + "%"],
  ];
  // What Nano read from the screenshot, one line per line (as on the screen).
  $("readBox").hidden = !r.read_on_device;
  $("readText").textContent = (r.read_on_device || "").split("\n").map((s) => s.trim()).filter(Boolean).join("\n");
  $("result").replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      return [dt, dd];
    })
  );
  $("raw").textContent = JSON.stringify(r, null, 2);
  $("saveBtn").disabled = r.kind === "not_a_payment";
  $("saveBtn").textContent = "Save to my list";
  $("resultCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// ---------- Local list (never leaves the browser) ----------
const KEY = "snapspend.history.v1";
function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || [];
  } catch {
    return [];
  }
}
function saveHistory(h) {
  try {
    localStorage.setItem(KEY, JSON.stringify(h));
  } catch {}
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function renderHistory() {
  const h = loadHistory();
  if (!h.length) {
    $("history").replaceChildren(el("li", "li-sub", "Nothing saved yet. Extract an alert and tap Save."));
    $("total").textContent = "";
    return;
  }
  $("history").replaceChildren(
    ...h.map((r) => {
      const li = el("li");
      li.append(el("span", "ico", CATEGORY_ICONS[r.category] || "•"));
      const main = el("div", "li-main");
      const isMove = r.kind === "transfer_out" || r.kind === "transfer_in";
      const title = r.merchant || (isMove ? ["Transfer", r.payment_method].filter(Boolean).join(" · ") : KIND_LABELS[r.kind] || r.kind);
      main.append(el("div", "li-title", title));
      // Each piece stays on one line; a narrow screen wraps only between pieces.
      const sub = el("div", "li-sub");
      [r.date ? r.date.slice(5).replace("-", "/") : "", isMove ? "Not spending" : r.category, r.source === InferenceSource.ON_DEVICE ? "📱 on-device" : "☁️ cloud"]
        .filter(Boolean)
        .forEach((t, i) => {
          if (i) sub.append(" · ");
          sub.append(el("span", "nw", t));
        });
      main.append(sub);
      li.append(main);
      li.append(el("span", "li-amt" + (isInflow(r) ? " plus" : "") + (isMove ? " move" : ""), (isInflow(r) ? "+" : "−") + fmtAmount(r)));
      const del = el("button", "li-del", "×");
      del.type = "button";
      del.setAttribute("aria-label", "Remove this entry");
      del.addEventListener("click", () => {
        saveHistory(loadHistory().filter((x) => x.savedAt !== r.savedAt));
        renderHistory();
      });
      li.append(del);
      return li;
    })
  );
  // Spending per currency: purchases minus refunds/cancellations.
  // Transfers are money moving, not money spent, so they're counted on their own.
  const spent = {};
  const moved = {};
  for (const r of h) {
    const s = { purchase: 1, refund: -1, cancellation: -1 }[r.kind];
    if (s) spent[r.currency] = (spent[r.currency] || 0) + s * r.amount;
    if (r.kind === "transfer_out" || r.kind === "transfer_in") moved[r.currency] = (moved[r.currency] || 0) + r.amount;
  }
  const fmtAll = (o) => Object.entries(o).map(([c, a]) => fmtAmount({ amount: a, currency: c })).join(" · ");
  const tile = (label, value, cls) => {
    const t = el("div", "stat " + cls);
    t.append(el("div", "stat-label", label), el("div", "stat-value", value));
    return t;
  };
  $("total").replaceChildren(tile("Spent", Object.keys(spent).length ? fmtAll(spent) : "—", "spent"));
  if (Object.keys(moved).length) $("total").append(tile("Transfers · not spending", fmtAll(moved), "moved"));
}

$("saveBtn").addEventListener("click", () => {
  if (!lastRecord) return;
  saveHistory([lastRecord, ...loadHistory()].slice(0, 200));
  renderHistory();
  $("saveBtn").disabled = true;
  $("saveBtn").textContent = "Saved ✓";
});
$("clearBtn").addEventListener("click", () => {
  saveHistory([]);
  renderHistory();
});

function showError(m) {
  const e = $("error");
  e.textContent = m;
  e.hidden = false;
}
function hideError() {
  $("error").hidden = true;
}

refreshDeviceStatus();
renderHistory();
