#!/usr/bin/env node
/**
 * Daily Instagram publisher — cloud edition (GitHub Actions).
 * Zero dependencies. Phone ki zaroorat nahi.
 *
 * Env:
 *   IG_ACCESS_TOKEN   required  Meta long-lived token
 *   IG_USER_ID        required  IG professional account user id
 *   NO_PUBLISH=1      optional  host + container banao, publish mat karo
 *
 * Flow: pick item -> (optional) generate image -> upload public URL ->
 *       IG container -> wait FINISHED -> publish -> state.json update
 */
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://graph.facebook.com/v23.0";
const MIN_BYTES = 10 * 1024;
const MAX_BYTES = 8 * 1024 * 1024; // IG image limit

// ---------- env ----------
function loadDotEnv() {
  const f = join(ROOT, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim().replace(/^["']|["']$/g, "");
    if (!process.env[m[1]]) process.env[m[1]] = v;
  }
}
loadDotEnv();

const TOKEN = process.env.IG_ACCESS_TOKEN;
const IG_ID = process.env.IG_USER_ID;
const NO_PUBLISH = process.env.NO_PUBLISH === "1";

if (!TOKEN || !IG_ID) {
  console.error("Missing IG_ACCESS_TOKEN / IG_USER_ID");
  process.exit(1);
}

// ---------- utils ----------
const log = (...a) => console.log(new Date().toISOString(), ...a);
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const writeJson = (p, o) => writeFileSync(join(ROOT, p), JSON.stringify(o, null, 2) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);

function hash32(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

// ---------- Instagram ----------
async function ig(path, { method = "GET", params = {}, body } = {}) {
  const url = new URL(`${API}/${path.replace(/^\//, "")}`);
  const form = new URLSearchParams({ ...params, ...(body || {}), access_token: TOKEN });
  if (method !== "POST") url.search = form.toString();
  const res = await fetch(url, {
    method,
    headers: method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : undefined,
    body: method === "POST" ? form.toString() : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (json.error) {
    const e = json.error;
    throw new Error(`${e.message} (code ${e.code}${e.error_subcode ? "/" + e.error_subcode : ""})`);
  }
  return json;
}

async function waitContainer(id, timeoutMs = 180000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await ig(id, { params: { fields: "status_code,status" } });
    if (r.status_code === "FINISHED") return r;
    if (r.status_code === "ERROR" || r.status_code === "EXPIRED") {
      throw new Error(`Container ${id} failed: ${r.status_code} ${r.status || ""}`);
    }
    log("  container:", r.status_code || "PENDING");
    await sleep(4000);
  }
  throw new Error(`Container ${id} not ready after ${timeoutMs}ms`);
}

// ---------- hosting ----------
// Priority: ImgBB (agar key ho) -> GitHub raw (Actions me) -> catbox -> litterbox.
// Sab fail ho to error; IG ko public direct image URL chahiye.

async function imgbbUpload(file, key) {
  if (!key) return null;
  const b64 = readFileSync(file).toString("base64");
  const form = new FormData();
  form.append("key", key);
  form.append("image", b64);
  const res = await fetch("https://api.imgbb.com/1/upload", { method: "POST", body: form });
  const json = await res.json().catch(() => ({}));
  const url = json?.data?.url;
  if (!json.success || !url) throw new Error(`ImgBB: ${json?.error?.message || res.status}`);
  return url;
}

async function githubUpload(file, name) {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !token) return null;

  const branch = process.env.GITHUB_REF_NAME || "main";
  const path = `images/${today()}-${name}.jpg`;
  const b64 = readFileSync(file).toString("base64");

  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ message: `asset: ${path}`, content: b64, branch }),
  });
  if (!res.ok) {
    log(`  GitHub asset upload failed: ${res.status} ${(await res.text()).slice(0, 160)}`);
    return null;
  }

  const url = `https://raw.githubusercontent.com/${repo}/${branch}/${path}`;
  for (let i = 0; i < 10; i++) {
    const h = await fetch(url, { method: "HEAD" });
    const type = h.headers.get("content-type") || "";
    if (h.ok && type.startsWith("image/")) return url;
    log(`  waiting for raw asset… (${h.status} ${type})`);
    await sleep(3000);
  }
  return null;
}

async function catboxUpload(file) {
  const bytes = readFileSync(file);
  const name = basename(file);

  const c = new FormData();
  c.append("reqtype", "fileupload");
  c.append("fileToUpload", new Blob([bytes], { type: "image/jpeg" }), name);
  let txt = (await (await fetch("https://catbox.moe/user/api.php", { method: "POST", body: c })).text()).trim();
  if (/^https:\/\/files\.catbox\.moe\//.test(txt)) return txt;

  log("  catbox failed, trying litterbox…", txt.slice(0, 120));
  const l = new FormData();
  l.append("reqtype", "fileupload");
  l.append("time", "1h");
  l.append("fileToUpload", new Blob([bytes], { type: "image/jpeg" }), name);
  txt = (await (await fetch("https://litterbox.catbox.moe/resources/internals/api.php", { method: "POST", body: l })).text()).trim();
  if (/^https:\/\/litter\.catbox\.moe\//.test(txt)) return txt;

  throw new Error(`catbox/litterbox: ${txt.slice(0, 160)}`);
}

async function upload(file, name) {
  const errors = [];
  const strategies = [
    ["imgbb", () => imgbbUpload(file, process.env.IMGBB_API_KEY)],
    ["github", () => githubUpload(file, name)],
    ["catbox", () => catboxUpload(file)],
  ];

  for (const [label, fn] of strategies) {
    try {
      const url = await fn();
      if (!url) continue; // strategy not configured
      log(`  hosted via ${label}`);
      return url;
    } catch (e) {
      log(`  ${label} failed: ${e.message.slice(0, 160)}`);
      errors.push(`${label}: ${e.message}`);
    }
  }
  throw new Error(`All upload strategies failed:\n${errors.join("\n")}`);
}

// ---------- content ----------
function pickContent() {
  const state = readJson("data/state.json");
  const posted = new Set(state.posted.map((p) => p.id));
  const queue = readJson("data/queue.json").items || [];

  const next = queue.find((i) => !posted.has(i.id));
  if (next) return { item: { ...next, source: "queue" }, state };

  // Fallback: free text-to-image (Pollinations), deterministic prompt-of-the-day.
  const prompts = readJson("data/prompts.json").items;
  const day = Math.floor(Date.now() / 86400000);
  const p = prompts[day % prompts.length];
  return {
    item: {
      id: `gen-${today()}`,
      title: p.title || null,
      caption: p.caption,
      prompt: p.prompt,
      source: "generated",
    },
    state,
  };
}

async function ensureImage(item) {
  if (item.image) {
    const p = join(ROOT, item.image);
    if (!existsSync(p)) throw new Error(`Queue image missing: ${p}`);
    return p;
  }
  if (!item.prompt) throw new Error(`Item ${item.id} has no image or prompt`);

  // 4:5 portrait, no watermark, deterministic per item id.
  const seed = hash32(item.id) % 999983;
  const model = process.env.IMAGE_MODEL || "turbo";
  const key = process.env.POLLINATIONS_TOKEN ? `&token=${encodeURIComponent(process.env.POLLINATIONS_TOKEN)}` : "";
  const url =
    "https://image.pollinations.ai/prompt/" +
    encodeURIComponent(`${item.prompt}, cinematic movie poster artwork, 4:5 portrait, high detail, no text, no watermark, no logo`) +
    `?width=1080&height=1350&nologo=true&model=${model}&seed=${seed}${key}`;

  log("generating image…", url.slice(0, 120) + "…");

  // Free tier: 1 image / 45s. 402 pe thoda ruk ke dobara try karo.
  let res;
  let buf;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(url, { signal: AbortSignal.timeout(150000) });
    if (res.status === 402) {
      const wait = 50000 * attempt;
      log(`  rate limited (402), waiting ${wait / 1000}s…`);
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new Error(`Image generation HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
    break;
  }
  if (!buf) throw new Error("Image generation gave up after 3 attempts (rate limit 402)");
  if (buf.length < MIN_BYTES) throw new Error(`Generated image too small (${buf.length} B)`);
  if (buf.length > MAX_BYTES) throw new Error(`Generated image too large (${buf.length} B)`);

  const dir = join(tmpdir(), "ig-daily");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${item.id}.jpg`);
  writeFileSync(out, buf);
  return out;
}

// Free-tier images me "pollinations.ai" watermark aata hai. Bottom ~5% crop + 1080px upscale.
function cleanImage(file) {
  const dir = join(tmpdir(), "ig-daily");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${basename(file, ".jpg")}-clean.jpg`);
  const filters = "crop=iw:ih*0.95:0:0,scale=1080:-2:flags=lanczos";

  const runners = [
    ["ffmpeg", ["-y", "-loglevel", "error", "-i", file, "-vf", filters, "-q:v", "2", out]],
    ["magick", [file, "-gravity", "north", "-crop", "100%x95%+0+0", "+repage", "-resize", "1080x", out]],
    ["convert", [file, "-gravity", "north", "-crop", "100%x95%+0+0", "+repage", "-resize", "1080x", out]],
  ];
  for (const [bin, args] of runners) {
    const r = spawnSync(bin, args, { stdio: "ignore" });
    if (r.status === 0 && existsSync(out) && statSync(out).size > MIN_BYTES) {
      log(`  cleaned via ${bin} (watermark crop + upscale)`);
      return out;
    }
  }
  log("  WARN: no ffmpeg/imagemagick — original image use ho rahi hai (watermark ho sakta hai)");
  return file;
}

function buildCaption(item) {
  const tags = readFileSync(join(ROOT, "data/hashtags.txt"), "utf8")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((t) => (t.startsWith("#") ? t : `#${t}`))
    .join(" ");

  const body = (item.caption || "").trim();
  const title = item.title ? `🎬 ${item.title}` : "";
  return [body, title, tags].filter(Boolean).join("\n\n");
}

// ---------- main ----------
const { item, state } = pickContent();
log("today:", today(), "| item:", item.id, "| source:", item.source);

const file = await ensureImage(item);
const cleaned = cleanImage(file);
const st = statSync(cleaned);
log("image:", cleaned, `${(st.size / 1024).toFixed(0)} KB`);
if (st.size < MIN_BYTES) throw new Error("Image under IG minimum size");

const publicUrl = await upload(cleaned, item.id);
log("hosted:", publicUrl);

if (process.env.SKIP_IG === "1") {
  log("SKIP_IG=1 → image + hosting OK, IG steps skipped");
  process.exit(0);
}

const caption = buildCaption(item);
log("caption:\n" + caption);

const container = await ig(`${IG_ID}/media`, {
  method: "POST",
  body: { image_url: publicUrl, caption },
});
log("container:", container.id);

await waitContainer(container.id);

let mediaId = null;
if (NO_PUBLISH) {
  log("NO_PUBLISH=1 → container ready but NOT published:", container.id);
} else {
  const pub = await ig(`${IG_ID}/media_publish`, {
    method: "POST",
    body: { creation_id: container.id },
  });
  mediaId = pub.id;
  log("published:", mediaId);
}

state.posted.push({
  date: today(),
  id: item.id,
  title: item.title || null,
  source: item.source,
  media_id: mediaId,
  container_id: container.id,
  caption: caption.slice(0, 300),
});
writeJson("data/state.json", state);
log("state updated:", state.posted.length, "posted so far");
