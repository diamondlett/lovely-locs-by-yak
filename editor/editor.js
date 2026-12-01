// Lovely Locs website editor (runs in the browser).
import { CONTENT_FILES, LIMITS, validate, formatPhone } from "./shared/schema.mjs";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ---------------------------------------------------------------- state
let R = null;                 // the shared renderer (loaded from the site's source)
let template = "";
let siteBase = "/";
let siteUrl = "/";
let content = null;           // working copy the client is editing
let baseline = {};            // what's published: { name: JSON string }
let library = [];             // photo paths in the site
const pending = new Map();    // new photos not yet published: path → { blob, url, w, h }
const sent = new Set();       // new photos already published (kept for the preview until reload)
let section = "services";
let previewReady = false;
let lastRegions = {};
let publishing = false;
let lastPublishSha = null;
let statusTimer = null;
let remoteState = "unknown";

const SECTIONS = [
  { id: "services", label: "Services & prices", anchor: "services" },
  { id: "gallery", label: "Gallery", anchor: "gallery" },
  { id: "about", label: "About me", anchor: "about" },
  { id: "photos", label: "Top photos", anchor: "home" },
  { id: "contact", label: "Contact", anchor: "book" },
  { id: "help", label: "❓ Help", anchor: null },
];

// ---------------------------------------------------------------- tiny DOM helper
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(k));
  return el;
}

// ---------------------------------------------------------------- API
// Live: the editor page is on the site's domain and the API runs on Cloudflare (address in <meta name="ll-api">).
// Local test server: same origin.
const API = document.querySelector('meta[name="ll-api"]')?.content || "";
const TOKEN_KEY = "ll-editor-token";
const token = {
  get: () => { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; } },
  set: (t) => { try { localStorage.setItem(TOKEN_KEY, t); } catch {} },
  clear: () => { try { localStorage.removeItem(TOKEN_KEY); } catch {} },
};
async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    const t = token.get();
    res = await fetch(API + path, {
      method, credentials: "omit", cache: "no-store",
      headers: { "x-editor": "1", ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error("We couldn’t reach the internet. Check your connection and try again."), { offline: true });
  }
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401 && path !== "/api/login" && path !== "/api/password") { token.clear(); showLogin("You’ve been signed out. Please sign in again — your changes are still here."); throw Object.assign(new Error(data.error || "Please sign in again."), { auth: true }); }
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

// ---------------------------------------------------------------- toast
let toastTimer;
function toast(msg, { error = false, ms = 4200 } = {}) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("is-error", error);
  t.classList.add("is-shown");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("is-shown"), ms);
}

// ---------------------------------------------------------------- sign in
function showLogin(message) {
  $("#login").hidden = false;
  $("#app").hidden = !content; // keep the editor (and unsaved work) behind the sign-in screen
  if (content) $("#login").style.cssText = "position:fixed;inset:0;z-index:100";
  $("#loginSub").textContent = message || "Sign in to update your website.";
  $("#loginError").textContent = "";
  setTimeout(() => $("#loginPassword").focus(), 50);
}
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pw = $("#loginPassword").value;
  const btn = $("#loginBtn");
  if (!pw) { $("#loginError").textContent = "Please type your password."; return; }
  btn.disabled = true; btn.textContent = "Signing in…"; $("#loginError").textContent = "";
  try {
    const r = await api("/api/login", { method: "POST", body: { password: pw } });
    token.set(r.token);
    $("#loginPassword").value = "";
    $("#login").hidden = true; $("#login").style.cssText = "";
    if (!content) await start(); else { $("#app").hidden = false; checkStatus(); }
  } catch (err) {
    $("#loginError").textContent = err.message;
  } finally { btn.disabled = false; btn.textContent = "Sign in"; }
});
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-toggle]");
  if (!t) return;
  const input = document.getElementById(t.dataset.toggle);
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  t.textContent = show ? "Hide" : "Show";
  t.setAttribute("aria-label", show ? "Hide password" : "Show password");
});

// ---------------------------------------------------------------- start
async function boot() {
  try {
    if (!token.get()) return showLogin();
    const s = await api("/api/session");
    if (!s.signedIn) { token.clear(); return showLogin(); }
    await start();
  } catch (e) { if (!e.auth) { showLogin(); $("#loginError").textContent = e.message; } }
}

async function start() {
  const data = await api("/api/bootstrap");
  template = data.template;
  siteBase = new URL(data.siteBase, location.href).href;
  siteUrl = new URL(data.siteUrl, location.href).href;
  library = data.photos;
  R = await import(URL.createObjectURL(new Blob([data.renderer], { type: "text/javascript" })));
  content = data.content;
  for (const n of CONTENT_FILES) baseline[n] = JSON.stringify(content[n]);
  $("#liveLink").href = siteUrl;
  $("#login").hidden = true;
  $("#app").hidden = false;
  buildTabs();
  renderForm();
  loadPreview();
  sizePreview();
  checkStatus();
}

// ---------------------------------------------------------------- changes, validation, status
function errors() {
  const photoExists = (p) => library.includes(p) || pending.has(p) || sent.has(p);
  const out = {};
  for (const n of CONTENT_FILES) { const r = validate(n, content[n], { photoExists }); if (!r.ok) out[n] = r.error; }
  return out;
}
const changedFiles = () => CONTENT_FILES.filter((n) => JSON.stringify(content[n]) !== baseline[n]);

function changed({ rerender = false } = {}) {
  if (rerender) renderForm();
  updateChrome();
  schedulePreview();
}

function updateChrome() {
  const errs = errors();
  const dirty = changedFiles();
  $$(".tab").forEach((t) => {
    const id = t.dataset.id;
    const dot = $(".dot", t);
    dot.hidden = !(errs[id] || dirty.includes(id));
    dot.classList.toggle("is-error", !!errs[id]);
  });
  const box = $("#form .errorbox");
  if (box) { box.textContent = errs[section] || ""; box.hidden = !errs[section]; }
  $("#publishBtn").disabled = publishing || !dirty.length;
  setStatus(publishing ? "publishing" : dirty.length ? "dirty" : remoteState);
}

const STATUS_TEXT = { live: "Live", dirty: "Unsaved changes", publishing: "Publishing…", problem: "Problem publishing", unknown: "Checking…" };
function setStatus(state) {
  $(".status__dot", $("#status")).className = `status__dot is-${state}`;
  $(".status__label", $("#status")).textContent = STATUS_TEXT[state] || STATUS_TEXT.unknown;
}

async function checkStatus() {
  clearTimeout(statusTimer);
  try {
    const s = await api(`/api/status${lastPublishSha ? `?since=${lastPublishSha}` : ""}`);
    remoteState = s.state === "unknown" ? remoteState : s.state;
    if (s.state === "live" && lastPublishSha) { toast("Your changes are live! 🎉"); lastPublishSha = null; }
  } catch {}
  updateChrome();
  statusTimer = setTimeout(checkStatus, remoteState === "publishing" ? 6000 : 60000);
}
$("#status").addEventListener("click", () => $("#statusDialog").showModal());

window.addEventListener("beforeunload", (e) => {
  if (content && (changedFiles().length || publishing)) { e.preventDefault(); e.returnValue = ""; }
});

// ---------------------------------------------------------------- tabs
function buildTabs() {
  const nav = $("#tabs");
  nav.replaceChildren(...SECTIONS.map((s) => h("button", {
    type: "button", class: "tab", "data-id": s.id, role: "tab", "aria-selected": String(s.id === section),
    onclick: () => { section = s.id; $$(".tab").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.id === section))); renderForm(); scrollPreviewTo(s.anchor); },
  }, s.label, h("span", { class: "dot", hidden: true }))));
}

// ---------------------------------------------------------------- field builders
function textField(label, get, set, { max, multiline = false, hint, placeholder, type = "text", inputmode } = {}) {
  const count = max ? h("span", { class: "field__count" }) : null;
  const input = multiline
    ? h("textarea", { rows: 4, placeholder })
    : h("input", { type, placeholder, inputmode, autocomplete: "off" });
  input.value = get() ?? "";
  const update = () => {
    if (!count) return;
    const left = max - input.value.length;
    count.textContent = left < 0 ? `${-left} too many` : left <= Math.max(10, max * 0.15) ? `${left} left` : "";
    count.className = "field__count" + (left < 0 ? " is-over" : left <= 10 ? " is-near" : "");
  };
  input.addEventListener("input", () => { set(input.value); update(); changed(); });
  update();
  return h("label", { class: "field" }, h("span", { class: "field__label" }, label, count), input, hint ? h("span", { class: "field__hint" }, hint) : null);
}

const resolve = (p) => pending.get(p)?.url || p;
const shown = (p) => pending.get(p)?.url || new URL(p, siteBase).href;
const thumbOf = (p) => { const t = p.replace(/\.jpg$/, "-sm.jpg"); return library.includes(t) || pending.has(t) || sent.has(t) ? t : p; };

function photoField(label, getPath, onPick, { hint } = {}) {
  const img = h("img", { src: shown(thumbOf(getPath())), alt: "" });
  return h("div", { class: "field" },
    h("span", { class: "field__label" }, label),
    h("div", { class: "photo-pick" }, img,
      h("button", { type: "button", class: "btn btn--soft btn--small", onclick: () => pickPhoto(label, getPath(), async (p) => { await onPick(p); changed({ rerender: true }); }) }, "Change photo")),
    hint ? h("span", { class: "field__hint" }, hint) : null);
}

const tools = (arr, i, rerender = true) => h("div", { class: "card__tools" },
  h("button", { type: "button", class: "mini", title: "Move up", "aria-label": "Move up", disabled: i === 0, onclick: () => { [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; changed({ rerender }); } }, "↑"),
  h("button", { type: "button", class: "mini", title: "Move down", "aria-label": "Move down", disabled: i === arr.length - 1, onclick: () => { [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]]; changed({ rerender }); } }, "↓"));

function removeBtn(label, arr, i, min) {
  return h("button", {
    type: "button", class: "mini mini--danger", title: `Remove ${label}`, "aria-label": `Remove ${label}`, disabled: arr.length <= min,
    onclick: () => { if (confirm(`Remove this ${label}? (Nothing changes on your live site until you press Publish.)`)) { arr.splice(i, 1); changed({ rerender: true }); } },
  }, "✕");
}

// ---------------------------------------------------------------- section forms
function renderForm() {
  const form = $("#form");
  const scroll = form.scrollTop;
  const views = { services: servicesForm, gallery: galleryForm, about: aboutForm, photos: photosForm, contact: contactForm, help: helpView };
  form.replaceChildren(h("div", { class: "errorbox", role: "alert", hidden: true }), ...views[section]());
  form.scrollTop = scroll;
  updateChrome();
}

const SALE_IDEAS = ["Christmas Sale", "Black Friday Sale", "Valentine’s Day Sale", "Halloween Sale", "Mother’s Day Sale", "Back to School Sale", "New Year Sale"];

function saleCard(S) {
  S.sale ||= { active: false, name: "", message: "" };
  const sale = S.sale;
  const toggle = h("input", { type: "checkbox", role: "switch" });
  toggle.checked = !!sale.active;
  toggle.addEventListener("change", () => { sale.active = toggle.checked; if (sale.active && !sale.name) sale.name = SALE_IDEAS[0]; changed({ rerender: true }); });
  const card = h("div", { class: `card sale-card${sale.active ? " is-on" : ""}` },
    h("div", { class: "sale-card__head" },
      h("div", {}, h("strong", {}, "🏷️ Sale"), h("span", {}, sale.active ? "Your sale is ON — it shows on your website after you publish." : "Run a holiday or seasonal sale.")),
      h("label", { class: "switch" }, toggle, h("span", { class: "switch__track", "aria-hidden": "true" }), h("span", { class: "sr" }, "Run a sale"))));
  if (sale.active) {
    card.append(
      h("div", { class: "field" }, h("span", { class: "field__label" }, "Quick pick"),
        h("div", { class: "ideas" }, ...SALE_IDEAS.map((name) => h("button", { type: "button", class: `idea${sale.name === name ? " is-on" : ""}`, onclick: () => { sale.name = name; changed({ rerender: true }); } }, name)))),
      textField("Sale name", () => sale.name, (v) => (sale.name = v), { max: LIMITS.saleName, placeholder: "e.g. Christmas Sale" }),
      textField("Short message (optional)", () => sale.message, (v) => (sale.message = v), { max: LIMITS.saleMessage, placeholder: "e.g. Book by Dec 20 to lock in holiday pricing" }),
      h("p", { class: "tip", html: "Now add a <b>sale price</b> to each service you’re discounting (below). The regular price shows crossed out. When the sale is over, switch it off and press <b>Publish</b>." }));
  }
  return card;
}

function servicesForm() {
  const S = content.services;
  return [
    h("h2", {}, "Services ", h("em", {}, "& prices")),
    h("p", { class: "intro" }, "Your service menu. Changes here also update the booking buttons."),
    saleCard(S),
    h("p", { class: "tip", html: "Tip: to make words <b>bold</b>, put two stars around them, like <b>**this**</b>." }),
    ...S.services.map((s, i) => h("div", { class: "card" },
      h("div", { class: "card__head" }, h("strong", {}, s.name || `Service ${i + 1}`), tools(S.services, i), removeBtn("service", S.services, i, LIMITS.services.min)),
      h("div", { class: "row" },
        textField("Service name", () => s.name, (v) => (s.name = v), { max: LIMITS.serviceName }),
        h("label", { class: "field" }, h("span", { class: "field__label" }, "Price"),
          h("span", { class: "price" }, (() => { const inp = h("input", { type: "text", inputmode: "numeric", value: String(s.price) }); inp.addEventListener("input", () => { const n = Number(inp.value.replace(/[^0-9]/g, "")); s.price = inp.value.trim() === "" ? "" : n; changed(); }); return inp; })()))),
      S.sale?.active ? h("label", { class: "field sale-price" }, h("span", { class: "field__label" }, `Sale price — ${S.sale.name || "sale"}`),
        h("span", { class: "price" }, (() => { const inp = h("input", { type: "text", inputmode: "numeric", placeholder: "Leave empty = not on sale", value: s.salePrice == null ? "" : String(s.salePrice) }); inp.addEventListener("input", () => { const v = inp.value.replace(/[^0-9]/g, ""); s.salePrice = v === "" ? null : Number(v); changed(); }); return inp; })()),
        h("span", { class: "field__hint" }, `Regular price: $${s.price}`)) : null,
      textField("Short line under the name", () => s.tagline, (v) => (s.tagline = v), { max: LIMITS.tagline, hint: "Optional — e.g. “The root refresh”." }),
      textField("Description", () => s.description, (v) => (s.description = v), { max: LIMITS.description, multiline: true }),
      h("div", { class: "field" }, h("span", { class: "field__label" }, "What’s included"),
        ...s.includes.map((line, j) => h("div", { class: "list-item" },
          (() => { const inp = h("input", { type: "text", value: line, "aria-label": `Included line ${j + 1}` }); inp.addEventListener("input", () => { s.includes[j] = inp.value; changed(); }); return h("span", { class: "field", style: "flex:1;margin:0" }, inp); })(),
          h("button", { type: "button", class: "mini mini--danger", "aria-label": "Remove line", onclick: () => { s.includes.splice(j, 1); changed({ rerender: true }); } }, "✕"))),
        h("button", { type: "button", class: "add add--small", disabled: s.includes.length >= LIMITS.includes.max, onclick: () => { s.includes.push(""); changed({ rerender: true }); } }, "＋ Add a line")),
      textField("Button text", () => s.button, (v) => (s.button = v), { max: LIMITS.button }),
      h("label", { class: "check" }, (() => { const c = h("input", { type: "checkbox" }); c.checked = !!s.featured; c.addEventListener("change", () => { s.featured = c.checked; changed(); }); return c; })(), "Highlight this service (rose border)"),
      photoField("Photo that appears on hover", () => s.photo, (p) => { s.photo = thumbOf(p); }))),
    h("button", { type: "button", class: "add", disabled: S.services.length >= LIMITS.services.max, onclick: () => {
      S.services.push({ name: "New service", price: 0, tagline: "", description: "Describe this service.", includes: [], button: "Book now", featured: false, photo: S.services[0]?.photo || thumbOf(library[0]) });
      changed({ rerender: true });
    } }, "＋ Add a service"),
    h("h3", {}, "Before your appointment"),
    h("p", { class: "intro" }, "Short notes shown under your services."),
    ...S.notes.map((n, i) => h("div", { class: "card" },
      h("div", { class: "card__head" }, h("strong", {}, `Note ${i + 1}`), tools(S.notes, i), removeBtn("note", S.notes, i, 0)),
      h("label", { class: "field" }, h("span", { class: "field__label" }, "Icon"),
        (() => { const sel = h("select", {}, h("option", { value: "heart" }, "♡  Heart"), h("option", { value: "info" }, "ⓘ  Info")); sel.value = n.icon; sel.addEventListener("change", () => { n.icon = sel.value; changed(); }); return sel; })()),
      textField("Note", () => n.text, (v) => (n.text = v), { max: LIMITS.notes.len, multiline: true }))),
    h("button", { type: "button", class: "add", disabled: S.notes.length >= LIMITS.notes.max, onclick: () => { S.notes.push({ icon: "heart", text: "" }); changed({ rerender: true }); } }, "＋ Add a note"),
  ];
}

function galleryForm() {
  const P = content.gallery.photos;
  return [
    h("h2", {}, "The Lovely ", h("em", {}, "Gallery")),
    h("p", { class: "intro" }, "Your portfolio photos, in the order they appear."),
    h("p", { class: "tip", html: `You have <b>${P.length}</b> photos. With exactly <b>9</b>, the gallery uses its special magazine-style layout; any other number shows a neat grid.` }),
    h("div", { class: "gallery-grid" }, ...P.map((p, i) => h("div", { class: "g-card" },
      h("div", { class: "g-card__img" }, h("img", { src: shown(p.thumb), alt: "" }), h("span", { class: "g-card__num" }, String(i + 1)),
        h("button", { type: "button", class: "btn btn--soft btn--small", style: "margin-top:8px;width:92px;padding:6px 8px", onclick: () => pickPhoto("Change this photo", p.src, async (path) => { Object.assign(p, await galleryPhoto(path)); changed({ rerender: true }); }) }, "Change")),
      h("div", {},
        textField("Title on the photo", () => p.title, (v) => (p.title = v), { max: LIMITS.photoTitle }),
        textField("Description", () => p.alt, (v) => { p.alt = v; p.caption = v; }, { max: LIMITS.photoText, multiline: true, hint: "Shown when the photo is enlarged, and read aloud for visitors who can’t see it." }),
        h("div", { class: "card__tools" }, tools(P, i), removeBtn("photo", P, i, LIMITS.gallery.min)))))),
    h("button", { type: "button", class: "add", style: "margin-top:12px", disabled: P.length >= LIMITS.gallery.max, onclick: () => pickPhoto("Add a photo to your gallery", null, async (path) => {
      P.push({ ...(await galleryPhoto(path)), title: "New look", caption: "", alt: "" }); changed({ rerender: true });
      requestAnimationFrame(() => { $("#form").scrollTop = $("#form").scrollHeight; });
    }) }, "＋ Add a photo"),
  ];
}

function aboutForm() {
  const A = content.about;
  return [
    h("h2", {}, "About ", h("em", {}, "me")),
    h("p", { class: "intro" }, "The words next to your portrait, under “Hi, I’m Ya Ya.”"),
    textField("Opening sentence (shown larger)", () => A.lead, (v) => (A.lead = v), { max: LIMITS.lead, multiline: true }),
    ...A.paragraphs.map((p, i) => h("div", { class: "card" },
      h("div", { class: "card__head" }, h("strong", {}, `Paragraph ${i + 1}`), tools(A.paragraphs, i), removeBtn("paragraph", A.paragraphs, i, LIMITS.paragraphs.min)),
      textField("Text", () => A.paragraphs[i], (v) => (A.paragraphs[i] = v), { max: LIMITS.paragraphs.len, multiline: true }))),
    h("button", { type: "button", class: "add", disabled: A.paragraphs.length >= LIMITS.paragraphs.max, onclick: () => { A.paragraphs.push(""); changed({ rerender: true }); } }, "＋ Add a paragraph"),
  ];
}

function photosForm() {
  const P = content.photos;
  const slot = (key, label, hint, useThumb) => h("div", { class: "card" },
    photoField(label, () => P[key].src, async (path) => { const src = useThumb ? thumbOf(path) : path; P[key] = { ...P[key], src, ...(await sizeOf(src)) }; }, { hint }),
    textField("Description", () => P[key].alt, (v) => (P[key].alt = v), { max: LIMITS.photoText, hint: "Read aloud for visitors who can’t see the photo." }));
  return [
    h("h2", {}, "Top ", h("em", {}, "photos")),
    h("p", { class: "intro" }, "The photos at the very top of your website, and your portrait."),
    slot("heroMain", "Big arch photo (top of the page)", "Tall photos work best.", false),
    slot("heroSmall", "Small round photo (top of the page)", null, true),
    slot("portrait", "Your portrait (About me)", "A photo of you, ideally from the shoulders up.", false),
  ];
}

function contactForm() {
  const C = content.contact;
  return [
    h("h2", {}, "Contact ", h("em", {}, "details")),
    h("p", { class: "intro" }, "Where people reach you. Every “Book” button texts this number."),
    textField("Your phone number (for texts)", () => (/^\d{10}$/.test(C.phone) ? formatPhone(C.phone) : C.phone), (v) => { const d = v.replace(/\D/g, ""); C.phone = d.length === 11 && d[0] === "1" ? d.slice(1) : d.length === 10 ? d : v; }, { type: "tel", inputmode: "tel", placeholder: "(463) 231-6548" }),
    textField("Instagram link", () => C.instagram, (v) => (C.instagram = v), { type: "url", placeholder: "https://www.instagram.com/yourname", hint: "Leave empty to hide the Instagram button." }),
    textField("Facebook link", () => C.facebook, (v) => (C.facebook = v), { type: "url", placeholder: "https://www.facebook.com/yourpage", hint: "Leave empty to hide the Facebook button." }),
  ];
}

// ---------------------------------------------------------------- help
const HELP = [
  ["How do I change something on my website?", `<ol><li>Tap a section at the top: <b>Services &amp; prices</b>, <b>Gallery</b>, <b>About me</b>, <b>Top photos</b> or <b>Contact</b>.</li><li>Type your changes. The preview shows exactly how it will look (on a phone, tap <b>Preview</b> to see it).</li><li>When you’re happy, tap <b>Publish</b>. Your website updates in about a minute.</li></ol><p>Nothing changes on your real website until you press Publish.</p>`],
  ["How do I run a holiday sale?", `<ol><li>Go to <b>Services &amp; prices</b> and flip the <b>Sale</b> switch on.</li><li>Tap a name (Christmas, Valentine’s Day, Halloween, Black Friday…) or type your own.</li><li>Add a short message if you like, e.g. “Book by Dec 20”.</li><li>On each service you’re discounting, fill in the <b>Sale price</b>. Leave it empty for services that aren’t on sale.</li><li>Tap <b>Publish</b>.</li></ol><p>Your regular price shows crossed out, with a sale banner and a little sale ribbon at the top of your website. <b>When the sale ends,</b> flip the switch off and Publish — your regular prices come right back.</p>`],
  ["How do I add or change photos?", `<p>In <b>Gallery</b>, tap <b>＋ Add a photo</b> (or <b>Change</b> on any photo). Pick one you’ve already used, or tap <b>Upload a new photo</b> to choose one from your phone or computer — big photos are shrunk for you.</p><p>Give each photo a short <b>title</b> and a <b>description</b>. Use ↑ ↓ to reorder and ✕ to remove.</p><p>Tip: with exactly <b>9</b> photos your gallery uses its special magazine-style layout.</p>`],
  ["What do the colors on the status light mean?", `<p><b>🟠 Unsaved changes</b> — you’ve made edits only you can see. Press Publish when ready.<br><b>🔵 Publishing…</b> — on its way, usually 1–2 minutes.<br><b>🟢 Live</b> — everyone sees the latest version.<br><b>🔴 Problem publishing</b> — your changes are safe but didn’t go live. Let your web designer know.</p>`],
  ["I made a mistake — how do I fix it?", `<ul><li><b>Haven’t published yet?</b> Change it back, or close the editor and choose to leave — nothing went live.</li><li><b>Already published?</b> Change it back and Publish again. Every version is saved, so your web designer can also put back an older version for you.</li><li><b>A red message or red dot?</b> Something small needs fixing — like an empty description or text that’s too long. The message tells you what.</li><li><b>Deleted a photo or service by accident?</b> If you haven’t published, just close the editor without publishing. If you have, ask your web designer to restore it.</li></ul><p>Don’t worry — you can’t break your website’s design from here.</p>`],
  ["My website doesn’t show my change yet", `<p>Wait for the green <b>Live</b> light, then refresh your website. On a phone, close the tab and open it again. Still not there after a few minutes? Let your web designer know.</p>`],
  ["How do I make words bold?", `<p>In descriptions and notes, put two stars around the words, like <b>**this**</b>. They’ll show up bold on your website.</p>`],
  ["How do I change my password?", `<p>Tap the <b>⋯</b> button at the top right, then <b>Change my password</b>. Type your current password and your new one (at least 10 characters — a short phrase works great). You’ll be signed out everywhere; sign back in with your new password.</p><p><b>Forgot your password?</b> Your web designer can reset it for you.</p>`],
  ["Signed out, or a photo won’t upload?", `<p><b>Signed out?</b> Just sign in again — anything you were typing is still there. You stay signed in for 30 days on each device.</p><p><b>Photo won’t upload?</b> Try a different photo. On an iPhone, choosing it from your Photos app usually works best.</p>`],
  ["Can I use the editor on my phone?", `<p>Yes! Use the <b>Edit / Preview</b> switch at the top to flip between typing and seeing your page. Tip: in Safari, tap Share → <b>Add to Home Screen</b> so your editor is one tap away.</p>`],
];
function helpView() {
  return [
    h("h2", {}, "Need a ", h("em", {}, "hand?")),
    h("p", { class: "intro" }, "Tap a question to see the answer."),
    h("div", { class: "help" }, ...HELP.map(([q, a], i) => h("details", { open: i === 0 }, h("summary", {}, q), h("div", { class: "help__a", html: a })))),
    h("p", { class: "tip", style: "margin-top:16px", html: "<b>Still stuck?</b> Your web designer is happy to help — nothing you do here can break your website." }),
  ];
}

// ---------------------------------------------------------------- photos
function sizeOf(path) {
  const p = pending.get(path);
  if (p) return Promise.resolve({ w: p.w, h: p.h });
  return new Promise((ok, fail) => {
    const img = new Image();
    img.onload = () => ok({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => fail(new Error("That photo couldn’t be loaded."));
    img.src = shown(path);
  });
}
async function galleryPhoto(path) {
  const thumb = thumbOf(path);
  return { src: path, thumb, ...(await sizeOf(thumb)) };
}

let pickCallback = null;
function pickPhoto(title, current, cb) {
  pickCallback = cb;
  $("#photoDialogTitle").textContent = title;
  $("#uploadNote").textContent = "From your phone or computer. Big photos are shrunk automatically.";
  $("#uploadNote").classList.remove("is-error");
  const full = [...new Set([...library, ...pending.keys(), ...sent])].filter((p) => !p.endsWith("-sm.jpg"));
  full.sort((a, b) => (b.includes("/uploads/") - a.includes("/uploads/")) || a.localeCompare(b));
  const cur = current && current.replace(/-sm\.jpg$/, ".jpg");
  $("#library").replaceChildren(...full.map((p) => h("button", {
    type: "button", class: p === cur ? "is-current" : null, "aria-label": `Use photo ${p.split("/").pop()}`,
    onclick: () => choose(p),
  }, h("img", { src: shown(thumbOf(p)), alt: "", loading: "lazy" }), pending.has(p) ? h("span", { class: "badge" }, "New") : null)));
  $("#photoDialog").showModal();
}
async function choose(path) {
  $("#photoDialog").close();
  try { await pickCallback?.(path); } catch (e) { toast(e.message, { error: true }); }
}

$("#uploadInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const note = $("#uploadNote");
  note.classList.remove("is-error");
  try {
    if (!/^image\//.test(file.type) && !/\.(jpe?g|png|heic|heif|webp)$/i.test(file.name)) throw new Error("That file isn’t a photo. Please choose a JPG or PNG photo.");
    if (file.size > 30_000_000) throw new Error("That photo is very large. Please choose one under 30 MB.");
    note.textContent = "Getting your photo ready…";
    const img = await loadImage(file);
    const base = `${(file.name.replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "photo").slice(0, 40)}-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random().toString(36).slice(2, 6)}`.replace(/^-+/, "");
    const path = `assets/img/uploads/${/^[a-z0-9]/.test(base) ? base : "p" + base}.jpg`;
    const full = await resize(img, 1800, LIMITS.upload.fullBytes);
    const small = await resize(img, 720, LIMITS.upload.smallBytes);
    pending.set(path, full);
    pending.set(path.replace(/\.jpg$/, "-sm.jpg"), small);
    note.textContent = "Photo added!";
    await choose(path);
  } catch (err) {
    note.textContent = err.message;
    note.classList.add("is-error");
  }
});
function loadImage(file) {
  return new Promise((ok, fail) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = () => fail(new Error("This photo type can’t be opened here. Try a JPG or PNG — on an iPhone, choosing the photo from your Photos app usually works."));
    img.src = URL.createObjectURL(file);
  });
}
async function resize(img, maxSide, maxBytes) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale), hgt = Math.round(img.naturalHeight * scale);
  const canvas = Object.assign(document.createElement("canvas"), { width: w, height: hgt });
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, hgt);
  ctx.drawImage(img, 0, 0, w, hgt);
  for (let q = 0.85; q >= 0.45; q -= 0.1) {
    const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", q));
    if (blob && blob.size <= maxBytes) return { blob, url: URL.createObjectURL(blob), w, h: hgt };
  }
  throw new Error("That photo is too detailed to shrink. Please try a different photo.");
}
const toBase64 = (blob) => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1]); r.onerror = fail; r.readAsDataURL(blob); });

// ---------------------------------------------------------------- publish
$("#publishBtn").addEventListener("click", publish);
async function publish() {
  const names = changedFiles();
  if (!names.length) return;
  const errs = errors();
  const bad = names.find((n) => errs[n]);
  if (bad) {
    section = bad; buildTabs(); renderForm();
    toast(`Almost! ${errs[bad]}`, { error: true, ms: 6000 });
    return;
  }
  publishing = true; updateChrome();
  $("#publishBtn").textContent = "Publishing…";
  try {
    const used = new Set(JSON.stringify(names.map((n) => content[n])).match(/assets\/img\/uploads\/[a-z0-9-]+\.jpg/g) || []);
    const uploads = [];
    for (const p of used) {
      for (const path of [p.replace(/-sm\.jpg$/, ".jpg"), p.replace(/(-sm)?\.jpg$/, "-sm.jpg")]) {
        if (pending.has(path) && !uploads.some((u) => u.path === path)) uploads.push({ path, data: await toBase64(pending.get(path).blob) });
      }
    }
    const body = { content: Object.fromEntries(names.map((n) => [n, content[n]])), uploads };
    const res = await api("/api/publish", { method: "POST", body });
    for (const u of uploads) { sent.add(u.path); library.push(u.path); }
    for (const n of names) baseline[n] = JSON.stringify(content[n]);
    lastPublishSha = res.sha;
    remoteState = "publishing";
    toast("Published! Your changes will be live in a minute or two.");
  } catch (err) {
    if (!err.auth) toast(err.message, { error: true, ms: 7000 });
  } finally {
    publishing = false;
    $("#publishBtn").textContent = "Publish";
    updateChrome();
    checkStatus();
  }
}

// ---------------------------------------------------------------- preview
const PREVIEW_CSS = `<style id="editor-preview">
.loader,.cursor,.float-book,.toast{display:none!important}
[data-reveal],[data-intro],.hero__title .line__inner,.hero__arch,.hero__pebble,.badge-ring{opacity:1!important;transform:none!important}
.hero__pebble{transform:rotate(-6deg)!important}.about__signature{transform:rotate(-8deg)!important}.hello{transform:rotate(-2deg)!important}
[data-reveal] img,.g-item img,.hero__arch,.hero__arch img{clip-path:none!important;transform:none!important}
.statement__text .w{opacity:1!important}html{scroll-behavior:auto!important}
</style>`;
const PREVIEW_JS = `<script src="${new URL("preview-helper.js", location.href).href}"></script>`;

function loadPreview() {
  previewReady = false;
  let html = R.renderPage(template, content, { resolve });
  html = html.replace(/<head>/i, `<head><base href="${siteBase}">${PREVIEW_CSS}${PREVIEW_JS}`);
  const frame = $("#preview");
  frame.onload = () => { previewReady = true; lastRegions = R.renderRegions(content, { resolve }).regions; scrollPreviewTo(SECTIONS.find((s) => s.id === section).anchor, true); };
  frame.srcdoc = html;
}

let previewTimer;
function schedulePreview() { clearTimeout(previewTimer); previewTimer = setTimeout(patchPreview, 120); }
function patchPreview() {
  if (!previewReady) return;
  const doc = $("#preview").contentDocument;
  if (!doc) return;
  let regions;
  try { regions = R.renderRegions(content, { resolve }).regions; } catch { return; } // half-typed values: wait for the next keystroke
  for (const [name, html] of Object.entries(regions)) {
    if (lastRegions[name] === html) continue;
    replaceRegion(doc, name, html);
  }
  lastRegions = regions;
}
function replaceRegion(doc, name, html) {
  const walker = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_COMMENT);
  let start = null, end = null;
  while (walker.nextNode()) {
    const v = walker.currentNode.nodeValue;
    if (v === `edit:${name}`) start = walker.currentNode;
    else if (v === `/edit:${name}` && start) { end = walker.currentNode; break; }
  }
  if (!start || !end) return;
  while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove();
  const range = doc.createRange();
  range.setStartAfter(start);
  end.parentNode.insertBefore(range.createContextualFragment(html), end);
}
function scrollPreviewTo(anchor, instant) {
  const doc = $("#preview").contentDocument;
  const el = doc?.getElementById(anchor);
  if (el) el.scrollIntoView({ behavior: instant ? "auto" : "smooth", block: "start" });
}

// Desktop / Phone size
let size = "desktop";
$$(".seg--size button").forEach((b) => b.addEventListener("click", () => {
  size = b.dataset.size;
  $$(".seg--size button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  sizePreview();
}));
function sizePreview() {
  const wrap = $("#frameWrap"), frame = $("#frame");
  const narrowScreen = matchMedia("(max-width: 860px)").matches;
  const mode = narrowScreen ? "fit" : size;
  const W = wrap.clientWidth - 28, H = wrap.clientHeight - 28;
  if (W <= 0 || H <= 0) return;
  const design = mode === "desktop" ? 1280 : mode === "phone" ? 390 : W;
  let scale = Math.min(1, W / design);
  let height = H / scale;
  if (mode === "phone") { scale = Math.min(1, W / 390, H / 760); height = Math.min(H / scale, 844); }
  frame.classList.toggle("is-phone", mode === "phone");
  frame.style.width = `${design}px`;
  frame.style.height = `${height}px`;
  frame.style.transform = `translateX(-50%) scale(${scale})`;
}
new ResizeObserver(sizePreview).observe($("#frameWrap"));

// Edit / Preview on phones
$$(".seg--view button").forEach((b) => b.addEventListener("click", () => {
  $$(".seg--view button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  $(".workspace").dataset.view = b.dataset.view;
  requestAnimationFrame(() => { sizePreview(); scrollPreviewTo(SECTIONS.find((s) => s.id === section).anchor, true); });
}));

// ---------------------------------------------------------------- menu: live site, password, sign out
$("#moreBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const m = $("#moreMenu"); m.hidden = !m.hidden;
  $("#moreBtn").setAttribute("aria-expanded", String(!m.hidden));
});
document.addEventListener("click", (e) => { if (!e.target.closest(".more")) { $("#moreMenu").hidden = true; $("#moreBtn").setAttribute("aria-expanded", "false"); } });

$("#signOutBtn").addEventListener("click", async () => {
  if (changedFiles().length && !confirm("You have changes that aren’t published yet. Sign out anyway? They’ll be lost.")) return;
  try { await api("/api/logout", { method: "POST" }); } catch {}
  token.clear();
  content = null;
  location.reload();
});

$("#passwordBtn").addEventListener("click", () => {
  $("#moreMenu").hidden = true;
  $("#passwordForm").reset(); $("#pwError").textContent = "";
  $$("#passwordForm input[type=text]").forEach((i) => (i.type = "password"));
  $("#passwordDialog").showModal();
});
$$("#passwordDialog [data-close]").forEach((b) => b.addEventListener("click", () => $("#passwordDialog").close()));
$("#pwShow").addEventListener("change", (e) => { for (const id of ["pwCurrent", "pwNew", "pwRepeat"]) $("#" + id).type = e.target.checked ? "text" : "password"; });
$("#passwordForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const current = $("#pwCurrent").value, next = $("#pwNew").value, again = $("#pwRepeat").value;
  const err = $("#pwError");
  if (!current) return (err.textContent = "Please type your current password.");
  if (next.length < 10) return (err.textContent = "Your new password needs at least 10 characters.");
  if (next !== again) return (err.textContent = "The two new passwords don’t match. Please type them again.");
  if (changedFiles().length) return (err.textContent = "Please publish (or undo) your changes first — changing your password signs you out.");
  $("#pwSave").disabled = true; $("#pwSave").textContent = "Saving…"; err.textContent = "";
  try {
    await api("/api/password", { method: "POST", body: { current, next } });
    token.clear();
    $("#passwordDialog").close();
    content = null;
    $("#app").hidden = true;
    showLogin("Password changed! Please sign in with your new password.");
  } catch (e2) { err.textContent = e2.message; }
  finally { $("#pwSave").disabled = false; $("#pwSave").textContent = "Save new password"; }
});

boot();
