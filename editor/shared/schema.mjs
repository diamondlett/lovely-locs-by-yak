// Content rules shared by the editor (browser), the API (server) and the site build.
// The server ONLY trusts what passes validate(); everything else is rejected.

export const CONTENT_FILES = ["services", "gallery", "about", "photos", "contact"];
export const contentPath = (name) => `src/content/${name}.json`;

// Photos the site may reference: built-in gallery photos, the portrait, and client uploads (not the logo or pattern).
export const PHOTO_RE = /^assets\/img\/(?:(?:gallery|uploads)\/[a-z0-9][a-z0-9-]{0,80}|ya-ya)\.jpg$/;
export const UPLOAD_RE = /^assets\/img\/uploads\/[a-z0-9][a-z0-9-]{2,70}\.jpg$/;

export const LIMITS = {
  services: { min: 1, max: 4 },
  serviceName: 40,
  tagline: 60,
  description: 300,
  includes: { min: 0, max: 5, len: 60 },
  button: 32,
  price: { min: 0, max: 5000 },
  notes: { min: 0, max: 4, len: 160 },
  saleName: 40,
  saleMessage: 120,
  gallery: { min: 3, max: 16 },
  photoTitle: 32,
  photoText: 160,
  lead: 200,
  paragraphs: { min: 1, max: 3, len: 600 },
  url: 200,
  upload: { fullBytes: 3_000_000, smallBytes: 700_000, maxSide: 2400 },
};

class Bad extends Error {}
const fail = (msg) => { throw new Bad(msg); };

// Plain, clean text: no control characters or line breaks, tidy spaces, length-limited.
export function text(v, label, max, { required = true } = {}) {
  if (v == null) v = "";
  if (typeof v !== "string") fail(`${label} should be text.`);
  const s = v.normalize("NFC").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  if (required && !s) fail(`${label} can’t be empty.`);
  if (s.length > max) fail(`${label} is too long (please keep it under ${max} characters).`);
  return s;
}
const list = (v, label, { min, max }) => {
  if (!Array.isArray(v)) fail(`${label} is missing.`);
  if (v.length < min) fail(min === 1 ? `Please keep at least one ${label}.` : `Please keep at least ${min} ${label}.`);
  if (v.length > max) fail(`You can have up to ${max} ${label}.`);
  return v;
};
const bool = (v) => v === true;
const int = (v, label, { min, max }) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v.replace(/[$,\s]/g, "")) : v;
  if (!Number.isInteger(n)) fail(`${label} should be a whole number, like 70.`);
  if (n < min || n > max) fail(`${label} should be between ${min} and ${max}.`);
  return n;
};
const dim = (v) => (Number.isInteger(v) && v > 0 && v <= 4000 ? v : fail("A photo size looks wrong. Please pick the photo again."));

export function photoPath(v, label, ctx) {
  if (typeof v !== "string" || !PHOTO_RE.test(v)) fail(`${label}: please choose a photo from the library.`);
  if (ctx?.photoExists && !ctx.photoExists(v)) fail(`${label}: that photo couldn’t be found. Please choose it again.`);
  return v;
}

export function url(v, label, hosts) {
  const s = text(v, label, LIMITS.url, { required: false });
  if (!s) return "";
  let u;
  try { u = new URL(s.startsWith("http") ? s : `https://${s}`); } catch { fail(`${label} doesn’t look like a web address.`); }
  if (u.protocol !== "https:" && u.protocol !== "http:") fail(`${label} doesn’t look like a web address.`);
  u.protocol = "https:";
  const host = u.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith("." + h))) fail(`${label} should be a link to ${hosts[0]}.`);
  return u.toString();
}

export function phone(v) {
  const digits = String(v ?? "").replace(/\D/g, "");
  const d = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) fail("The phone number should be a 10-digit US number, like (463) 231-6548.");
  return d;
}

const validators = {
  services(d, ctx) {
    const services = list(d?.services, "services", LIMITS.services).map((s, i) => {
      const n = `Service ${i + 1}`;
      return {
        name: text(s?.name, `${n} name`, LIMITS.serviceName),
        price: int(s?.price, `${n} price`, LIMITS.price),
        tagline: text(s?.tagline, `${n} short line`, LIMITS.tagline, { required: false }),
        description: text(s?.description, `${n} description`, LIMITS.description),
        includes: list(s?.includes ?? [], "“what’s included” lines", LIMITS.includes)
          .map((x, j) => text(x, `${n}, included line ${j + 1}`, LIMITS.includes.len)),
        button: text(s?.button, `${n} button text`, LIMITS.button),
        featured: bool(s?.featured),
        photo: photoPath(s?.photo, `${n} photo`, ctx),
        salePrice: s?.salePrice === "" || s?.salePrice == null ? null : int(s.salePrice, `${n} sale price`, LIMITS.price),
      };
    });
    const sale = {
      active: bool(d?.sale?.active),
      name: text(d?.sale?.name, "The sale name", LIMITS.saleName, { required: false }),
      message: text(d?.sale?.message, "The sale message", LIMITS.saleMessage, { required: false }),
    };
    if (sale.active) {
      if (!sale.name) fail("Please give your sale a name, like “Christmas Sale”.");
      if (!services.some((s) => s.salePrice != null)) fail("Your sale is switched on — please add a sale price to at least one service.");
    }
    services.forEach((s, i) => {
      if (s.salePrice != null && s.salePrice >= s.price) fail(`Service ${i + 1} sale price should be lower than its regular price ($${s.price}).`);
    });
    const notes = list(d?.notes ?? [], "notes", LIMITS.notes).map((x, i) => ({
      icon: x?.icon === "info" ? "info" : "heart",
      text: text(x?.text, `Note ${i + 1}`, LIMITS.notes.len),
    }));
    return { services, notes, sale };
  },
  gallery(d, ctx) {
    const photos = list(d?.photos, "gallery photos", LIMITS.gallery).map((p, i) => {
      const n = `Gallery photo ${i + 1}`;
      return {
        src: photoPath(p?.src, n, ctx),
        thumb: photoPath(p?.thumb, n, ctx),
        w: dim(p?.w), h: dim(p?.h),
        title: text(p?.title, `${n} title`, LIMITS.photoTitle),
        caption: text(p?.caption, `${n} description`, LIMITS.photoText),
        alt: text(p?.alt, `${n} description`, LIMITS.photoText),
      };
    });
    return { photos };
  },
  about(d) {
    return {
      lead: text(d?.lead, "The opening sentence", LIMITS.lead),
      paragraphs: list(d?.paragraphs, "paragraph", LIMITS.paragraphs).map((p, i) => text(p, `Paragraph ${i + 1}`, LIMITS.paragraphs.len)),
    };
  },
  photos(d, ctx) {
    const one = (p, label) => ({ src: photoPath(p?.src, label, ctx), w: dim(p?.w), h: dim(p?.h), alt: text(p?.alt, `${label} description`, LIMITS.photoText) });
    return { heroMain: one(d?.heroMain, "Main top photo"), heroSmall: one(d?.heroSmall, "Small top photo"), portrait: one(d?.portrait, "Your portrait") };
  },
  contact(d) {
    return {
      phone: phone(d?.phone),
      instagram: url(d?.instagram, "Instagram link", ["instagram.com"]),
      facebook: url(d?.facebook, "Facebook link", ["facebook.com", "fb.com", "fb.me"]),
    };
  },
};

/** Returns { ok: true, value } with cleaned data, or { ok: false, error } with a friendly message. */
export function validate(name, data, ctx = {}) {
  if (!CONTENT_FILES.includes(name)) return { ok: false, error: "That part of the site can’t be edited." };
  try { return { ok: true, value: validators[name](data, ctx) }; }
  catch (e) { if (e instanceof Bad) return { ok: false, error: e.message }; throw e; }
}

export const formatPhone = (d) => `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
