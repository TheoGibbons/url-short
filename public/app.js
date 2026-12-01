import qrcode from "/vendor/qrcode.mjs";

const HISTORY_KEY = "url-short.history.v1";
const HISTORY_LIMIT = 100;
const QUIET_ZONE = 4; // modules of white border the QR specification requires
const SVG_NS = "http://www.w3.org/2000/svg";

const $ = (id) => document.getElementById(id);
const form = $("shorten-form");
const urlInput = $("url");
const urlCount = $("url-count");
const expirySelect = $("expiry");
const customExpiry = $("custom-expiry");
const customAmount = $("custom-amount");
const customUnit = $("custom-unit");
const submitButton = $("submit");
const errorBox = $("error");
const result = $("result");
const resultLink = $("result-link");
const resultOriginal = $("result-original");
const resultExpiry = $("result-expiry");
const copyButton = $("copy");
const downloadButton = $("download");
const qrBox = $("qr");
const historyList = $("history-list");
const historyEmpty = $("history-empty");
const clearHistoryButton = $("clear-history");

const numberFormat = new Intl.NumberFormat();
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
// "always", so it says "in 1 year" rather than "next year", which could mean
// next January.
const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });

let history = loadHistory();
let current = null;

// ----------------------------------------------------------------- history ---

function isEntry(entry) {
  return Boolean(entry) && typeof entry.code === "string" && typeof entry.shortUrl === "string" && typeof entry.url === "string";
}

function loadHistory() {
  try {
    const items = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(items) ? items.filter(isEntry).slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

// Long URLs add up, so when storage is full drop the oldest entries until the
// rest fit. If storage is unavailable altogether, keep the list for this visit.
function saveHistory() {
  let items = history.slice(0, HISTORY_LIMIT);
  for (;;) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(items));
      history = items;
      return;
    } catch {
      if (items.length <= 1) return;
      items = items.slice(0, -1);
    }
  }
}

function addToHistory(entry) {
  history = [entry, ...history.filter((item) => item.code !== entry.code)];
  saveHistory();
  renderHistory();
}

function removeFromHistory(code) {
  history = history.filter((item) => item.code !== code);
  saveHistory();
  renderHistory();
}

// ------------------------------------------------------------------ format ---

function truncate(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function relative(ms) {
  const seconds = Math.round(ms / 1000);
  const abs = Math.abs(seconds);
  // Each unit runs to twice the next one up, so rounding never moves a value
  // by more than a quarter: 90 minutes stays "90 minutes", not "2 hours".
  if (abs < 60) return relativeFormat.format(Math.sign(seconds) || 1, "minute");
  if (abs < 2 * 3600) return relativeFormat.format(Math.round(seconds / 60), "minute");
  if (abs < 2 * 86400) return relativeFormat.format(Math.round(seconds / 3600), "hour");
  if (abs < 60 * 86400) return relativeFormat.format(Math.round(seconds / 86400), "day");
  if (abs < 2 * 365 * 86400) return relativeFormat.format(Math.round(seconds / (30 * 86400)), "month");
  return relativeFormat.format(Math.round(seconds / (365 * 86400)), "year");
}

function isExpired(entry) {
  return entry.expiresAt !== null && Date.parse(entry.expiresAt) <= Date.now();
}

function describeExpiry(entry) {
  if (entry.expiresAt === null) return "Never expires";
  if (isExpired(entry)) return `Expired ${dateFormat.format(new Date(entry.expiresAt))}`;
  return `Expires ${relative(Date.parse(entry.expiresAt) - Date.now())}`;
}

// ---------------------------------------------------------------------- QR ---

function qrMatrix(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return { count: qr.getModuleCount(), isDark: (row, col) => qr.isDark(row, col) };
}

// Always black on white, whatever the page theme: plenty of scanners cannot
// read an inverted code.
function renderQr(text) {
  const { count, isDark } = qrMatrix(text);
  const size = count + QUIET_ZONE * 2;
  let d = "";
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (isDark(row, col)) d += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`;
    }
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("aria-hidden", "true");
  const background = document.createElementNS(SVG_NS, "rect");
  background.setAttribute("width", size);
  background.setAttribute("height", size);
  background.setAttribute("fill", "#fff");
  const modules = document.createElementNS(SVG_NS, "path");
  modules.setAttribute("d", d);
  modules.setAttribute("fill", "#000");
  svg.append(background, modules);
  qrBox.replaceChildren(svg);
}

function downloadQr(entry) {
  const { count, isDark } = qrMatrix(entry.shortUrl);
  const size = count + QUIET_ZONE * 2;
  const scale = Math.max(8, Math.ceil(1024 / size));
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size * scale;
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#000";
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (isDark(row, col)) context.fillRect((col + QUIET_ZONE) * scale, (row + QUIET_ZONE) * scale, scale, scale);
    }
  }
  canvas.toBlob((blob) => {
    if (!blob) return;
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = `qr-${entry.code}.png`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }, "image/png");
}

// -------------------------------------------------------------- clipboard ---

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers, or a page not served from a secure origin.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "offscreen";
    document.body.append(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    area.remove();
    return copied;
  }
}

const flashTimers = new WeakMap();
function flash(button, text) {
  if (!button.dataset.label) button.dataset.label = button.textContent;
  button.textContent = text;
  clearTimeout(flashTimers.get(button));
  flashTimers.set(button, setTimeout(() => { button.textContent = button.dataset.label; }, 1600));
}

async function copyInto(button, text) {
  flash(button, (await copyText(text)) ? "Copied" : "Copy failed");
}

// --------------------------------------------------------------------- UI ---

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function hideError() {
  errorBox.hidden = true;
  errorBox.textContent = "";
}

function updateCount() {
  const length = urlInput.value.trim().length;
  urlCount.textContent = length ? `${numberFormat.format(length)} characters` : "";
}

function showResult(entry) {
  current = entry;
  resultLink.href = entry.shortUrl;
  // When it has to wrap, wrap after the last slash, never inside the code.
  const prefix = entry.shortUrl.slice(0, entry.shortUrl.length - entry.code.length);
  resultLink.replaceChildren(prefix, document.createElement("wbr"), entry.code);
  // Screen readers would otherwise read the <wbr> as a gap in the URL.
  resultLink.setAttribute("aria-label", entry.shortUrl);
  resultOriginal.textContent = truncate(entry.url, 300);
  resultOriginal.title = truncate(entry.url, 2000);
  resultExpiry.textContent = describeExpiry(entry);
  resultExpiry.classList.toggle("expired", isExpired(entry));
  renderQr(entry.shortUrl);
  copyButton.textContent = copyButton.dataset.label || copyButton.textContent;
  result.hidden = false;
}

function button(label, className, onClick, ariaLabel) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = label;
  if (ariaLabel) element.setAttribute("aria-label", ariaLabel);
  element.addEventListener("click", onClick);
  return element;
}

function renderItem(entry) {
  const item = document.createElement("li");
  item.className = "history-item";
  if (isExpired(entry)) item.classList.add("expired");

  const main = document.createElement("div");
  main.className = "history-main";
  const link = document.createElement("a");
  link.className = "history-short";
  link.href = entry.shortUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = entry.shortUrl.replace(/^https?:\/\//, "");
  const original = document.createElement("p");
  original.className = "history-original";
  original.textContent = truncate(entry.url, 300);
  original.title = truncate(entry.url, 2000);
  const meta = document.createElement("p");
  meta.className = "history-meta";
  meta.textContent = `${dateFormat.format(new Date(entry.createdAt))} · ${describeExpiry(entry)}`;
  main.append(link, original, meta);

  const actions = document.createElement("div");
  actions.className = "history-actions";
  const copy = button("Copy", "button small", () => copyInto(copy, entry.shortUrl), `Copy ${entry.shortUrl}`);
  const show = button("QR", "button small", () => {
    showResult(entry);
    result.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, `Show the QR code for ${entry.shortUrl}`);
  const remove = button("×", "button small ghost", () => removeFromHistory(entry.code), `Remove ${entry.shortUrl} from this list`);
  actions.append(copy, show, remove);

  item.append(main, actions);
  return item;
}

function renderHistory() {
  historyList.replaceChildren(...history.map(renderItem));
  historyEmpty.hidden = history.length > 0;
  clearHistoryButton.hidden = history.length === 0;
}

function expiryValue() {
  if (expirySelect.value !== "custom") return expirySelect.value;
  const amount = Number(customAmount.value);
  if (!Number.isInteger(amount) || amount < 1) throw new Error("Enter a whole number of at least 1 for the custom expiry.");
  return `${amount}${customUnit.value}`;
}

// The server needs a scheme; people often paste a bare domain.
function withScheme(raw) {
  const value = raw.trim();
  if (!value) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
}

async function shorten() {
  hideError();
  let url;
  let expiresIn;
  try {
    url = withScheme(urlInput.value);
    if (!url) throw new Error("Paste a URL to shorten.");
    expiresIn = expiryValue();
  } catch (error) {
    showError(error.message);
    return;
  }

  submitButton.disabled = true;
  submitButton.textContent = "Shortening…";
  try {
    const response = await fetch("/gen", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ url, expires_in: expiresIn }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `The server answered ${response.status}. Try again.`);
    const entry = {
      code: data.code,
      shortUrl: data.short_url,
      url: data.url,
      createdAt: data.created_at,
      expiresAt: data.expires_at,
    };
    addToHistory(entry);
    showResult(entry);
    urlInput.value = "";
    updateCount();
  } catch (error) {
    showError(error instanceof TypeError ? "Could not reach the server. Check your connection and try again." : error.message);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = "Shorten";
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  shorten();
});

// A URL has no line breaks, so Enter submits.
urlInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});
urlInput.addEventListener("input", () => {
  updateCount();
  hideError();
});

expirySelect.addEventListener("change", () => {
  customExpiry.hidden = expirySelect.value !== "custom";
  if (!customExpiry.hidden) customAmount.focus();
});

copyButton.addEventListener("click", () => current && copyInto(copyButton, current.shortUrl));
downloadButton.addEventListener("click", () => current && downloadQr(current));

clearHistoryButton.addEventListener("click", () => {
  if (!confirm("Remove every link from this list? The short links keep working.")) return;
  history = [];
  saveHistory();
  renderHistory();
});

// Another tab shortened or removed something.
window.addEventListener("storage", (event) => {
  if (event.key !== HISTORY_KEY) return;
  history = loadHistory();
  renderHistory();
});

// The API link shows the full address, which is what other sites need.
for (const node of document.querySelectorAll("[data-origin]")) node.textContent = location.origin;

renderHistory();
// Keeps "Expires in …" honest on a page left open.
setInterval(renderHistory, 60_000);
