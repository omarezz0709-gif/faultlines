/**
 * Faultlines AI proxy (Cloudflare Worker, free plan).
 *
 * - Holds the Gemini key as a Worker secret (GEMINI_API_KEY): the website offers AI answers
 *   on every device without anyone typing a key, and the key never appears in the page.
 * - Only serves the site's own address, only Gemini Flash models, caps answer length.
 * - Remembers answers for 24 hours (Cloudflare cache), so repeated questions cost no quota.
 * - Limits each visitor to a fair number of AI requests, so one person can't use up the free quota.
 * - Logs usage (time, country/city, device, kind, cache hit, status) to a KV namespace bound as LOGS,
 *   readable only with the admin code (Worker secret ADMIN_CODE).
 *
 * - POST models/auto:streamGenerateContent tries, in order: every Gemini model with every Gemini key,
 *   then Groq, then Cloudflare Workers AI, and answers from the first that has quota left.
 *
 * Setup: secrets GEMINI_API_KEY and ADMIN_CODE; KV namespace bound as LOGS (optional: without it,
 * everything works except the admin log).
 * Optional extra capacity: secrets GEMINI_API_KEY_2 ... GEMINI_API_KEY_5 (keys from other Google projects),
 * secret GROQ_API_KEY (free at console.groq.com), and a Workers AI binding named AI.
 */
import { DurableObject } from "cloudflare:workers";

const ALLOWED_ORIGIN = "https://omarezz0709-gif.github.io";
const GOOGLE = "https://generativelanguage.googleapis.com/v1beta";
const MAX_OUTPUT_TOKENS = 8192;
const MAX_BODY_BYTES = 200_000;
const CACHE_SECONDS = 24 * 3600;
const VISITOR_LIMIT = { max: 12, windowMs: 5 * 60_000 };      // AI requests per visitor per 5 minutes
const ADMIN_MAX_TRIES = 5;                                     // wrong admin codes in total before the login locks for everyone
const ADMIN_IP_LIMIT = { max: 5, windowMs: 60 * 60_000 };     // wrong admin codes per visitor per hour
const BACKUP_LIMIT = { max: 5, windowMs: 60 * 60_000 };       // wrong backup codes per visitor per hour
const BACKUP_ALL_LIMIT = { max: 25, windowMs: 60 * 60_000 };  // wrong backup codes from everyone together per hour
const PRIVATE_PASS_MS = 2 * 3600e3;                            // a private-chat pass lasts 2 hours
const LOG_KEEP_MS = 3 * 86400e3;                               // raw log entries kept 3 days (the archive keeps days)
const ARCHIVE_KEEP_DAYS = 90;                                  // archived days kept 90 days

/* SECURITY STORE: one Durable Object (SQLite, free plan) holds the admin lock, the attempt and request counters and
   the usage log. It is strongly consistent and shared by every Cloudflare location and Worker copy, so counters don't
   reset and can't be wiped. If it can't be reached, the admin login and the backup code FAIL CLOSED (refused). */
const guard = env => env.GUARD ? env.GUARD.get(env.GUARD.idFromName("main")) : null;
// one key per visitor: IPv4 address, or the /64 network of an IPv6 address (one IPv6 user can hold billions of addresses)
function ipKey(ip){
  if (!ip || !ip.includes(":")) return ip || "?";
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [], t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return full.slice(0, 4).join(":") + "::/64";
}
// a keyed hash (HMAC-SHA-256): visitor IDs and private-chat passes can't be recomputed without the secret
async function hmac(secret, text){
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
const logSalt = env => env.LOG_SALT || ((env.ADMIN_BACKUP_CODE || "") + "|" + (env.ADMIN_CODE || "")) || "faultlines";
// private-chat pass: "expiry.signature", signed with the backup code, checked on every private AI request
async function privatePass(env){ const exp = Date.now() + PRIVATE_PASS_MS; return `${exp}.${(await hmac(env.ADMIN_BACKUP_CODE, "priv|" + exp)).slice(0, 40)}`; }
async function validPass(env, pass){
  const [exp, sig] = String(pass || "").split(".");
  if (!env.ADMIN_BACKUP_CODE || !exp || !sig || +exp < Date.now() || +exp > Date.now() + PRIVATE_PASS_MS + 60e3) return false;
  return sameSecret(sig, (await hmac(env.ADMIN_BACKUP_CODE, "priv|" + exp)).slice(0, 40));
}
// compares two codes without leaking how many characters matched (both are hashed first)
async function sameSecret(given, real){
  if (!given || !real) return false;
  const [a, b] = await Promise.all([sha256("fl|" + given), sha256("fl|" + real)]);
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0 && a.length === b.length;
}

// in-memory counters: only the fallback for when the security store can't be reached. They can't be the real limit:
// Cloudflare spreads requests over many Worker copies, and 170 in a row from one address never reached any copy's limit
// (its own rate-limiter binding let 200 of 200 through a limit of 30 too). When the map gets big, only stale entries are
// dropped (never everything at once, so rotating addresses can't wipe the counters).
const hits = new Map();
function limited(key, { max, windowMs }) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now); hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) { if (!v.length || now - v[v.length - 1] > 3600e3) hits.delete(k); if (hits.size < 4000) break; }
  return false;
}
// the shared limit (security store), falling back to the in-memory one if the store can't be reached
async function limitedShared(env, key, lim){
  const g = guard(env);
  if (g) try { return !(await g.take(key, lim.max, lim.windowMs)); } catch {}
  return limited(key, lim);
}

function cors(extra = {}) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Faultlines-Kind, X-Faultlines-Q, X-Admin-Code, X-Backup-Code, X-Private-Pass",
    "Access-Control-Expose-Headers": "X-Faultlines-Cache, X-Faultlines-Limit, X-Faultlines-Provider, X-Faultlines-Search, X-Faultlines-Locked, X-Faultlines-Tries",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };
}
const json = (status, obj, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: cors({ "Content-Type": "application/json", ...extra }) });
const deny = (status, message, extra) => json(status, { error: { code: status, message } }, extra);

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function device(ua) {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Other";
  const br = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
    : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Other";
  return `${os} · ${br}`;
}

// crawlers, link-preview fetchers and automated browsers: marked as bots in the admin log
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|discord|slack|headless|lighthouse|pagespeed|phantom|puppeteer|playwright|selenium|python|curl|wget|go-http|java\/|node-fetch|axios/i;
const DATACENTER = /google|amazon|aws|microsoft|azure|cloudflare|digitalocean|ovh|hetzner|linode|akamai|vultr|oracle|alibaba|tencent|contabo|leaseweb|scaleway|choopa|m247|datacamp|fastly|meta platforms|facebook/i;
function isBot(request){
  const ua = request.headers.get("User-Agent") || "", isp = (request.cf && request.cf.asOrganization) || "";
  return BOT_UA.test(ua) || DATACENTER.test(isp) || !ua;
}

// the log resets every night at 00:00 Berlin time: each entry expires at the next Berlin midnight
const berlinWall = ts => {   // milliseconds since Berlin midnight, by the wall clock
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return ((+p.hour * 60 + +p.minute) * 60 + +p.second) * 1000 + (ts % 1000);
};
function berlinMidnightBefore(ts){
  let g = ts - berlinWall(ts);
  const w = berlinWall(g);                              // on clock-change days the first guess is an hour off
  return w === 0 ? g : w > 12 * 3600e3 ? g + (24 * 3600e3 - w) : g - w;
}
// +26 h always lands on the next Berlin day (also on 23/25-hour daylight-saving days)
const nextBerlinMidnight = ts => berlinMidnightBefore(berlinMidnightBefore(ts) + 26 * 3600e3);

async function logEvent(env, request, rec) {
  const g = guard(env); if (!g) return;
  const cf = request.cf || {};
  const ip = ipKey(request.headers.get("CF-Connecting-IP") || "");
  const day = new Date().toISOString().slice(0, 10);
  const meta = {
    t: Date.now(), k: rec.kind || "?", s: rec.status || 0, c: rec.cached ? 1 : 0, m: (rec.model || "").replace("gemini-", ""),
    co: cf.country || "", ci: (cf.city || "").slice(0, 40), re: (cf.region || "").slice(0, 40),
    // visitor id: a keyed hash of the address and the day (can't be traced back to an IP without the secret), rotates daily
    d: device(request.headers.get("User-Agent") || ""), v: (await hmac(logSalt(env), ip + "|" + day)).slice(0, 10),
    ms: rec.ms || 0,
    pc: (cf.postalCode || "").slice(0, 10), isp: (cf.asOrganization || "").slice(0, 40),   // IP-based, so approximate
    la: cf.latitude ? Math.round(parseFloat(cf.latitude) * 10) / 10 : undefined,          // for the admin map, rounded to ~10 km
    lo: cf.longitude ? Math.round(parseFloat(cf.longitude) * 10) / 10 : undefined,
    b: isBot(request) ? 1 : undefined,                                                    // crawler / preview / data-centre visit
    o: (request.headers.get("Origin") || "").replace(/^https:\/\//, "").slice(0, 40),       // which site address (GitHub or Cloudflare Pages)
    q: rec.q || undefined,                                                                // the question typed in the question box
  };
  try { await g.log(meta); } catch { /* store unreachable: this entry is skipped */ }
}

// the usage log: the security store, plus (for the days around the move) older entries still in KV
async function readLogs(env, since = 0) {
  const out = [];
  const g = guard(env);
  if (g) try { out.push(...(await g.logs(since))); } catch {}
  if (env.LOGS) try {
    let cursor;
    do {
      const page = await env.LOGS.list({ prefix: "l:", limit: 1000, cursor });
      for (const k of page.keys) if (k.metadata && k.metadata.t >= since) out.push(k.metadata);
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor && out.length < 20000);
  } catch {}
  return out;
}

/* ------------------------------------------------------------------ daily archive (backup)
   A Cron Trigger shortly after 00:00 Berlin saves the finished day in the security store, kept 90 days.
   Days archived before the move are still read from KV (they expire there by themselves). */
const berlinDay = ts => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
async function archiveYesterday(env){
  const g = guard(env); if (!g) return "no security store";
  const end = berlinMidnightBefore(Date.now()), start = berlinMidnightBefore(end - 3600e3), day = berlinDay(start);
  const entries = (await readLogs(env, start)).filter(x => x.t >= start && x.t < end).sort((a, b) => a.t - b.t);
  // both summer/winter cron times may fire: the store never replaces an archive with a smaller one
  return g.archive(day, entries, entries.filter(x => x.k === "visit" && !x.b).length);
}
async function listArchive(env){
  const out = [];
  const g = guard(env);
  if (g) try { out.push(...(await g.archiveList())); } catch {}
  if (env.LOGS) try {
    let cursor;
    do {
      const page = await env.LOGS.list({ prefix: "a:", limit: 1000, cursor });
      for (const k of page.keys) if (!out.some(x => x.day === k.name.slice(2))) out.push({ day: k.name.slice(2), n: (k.metadata || {}).n || 0, visits: (k.metadata || {}).visits || 0 });
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  } catch {}
  return out.sort((a, b) => b.day.localeCompare(a.day));
}
async function getArchive(env, day){
  const g = guard(env);
  if (g) try { const a = await g.archiveGet(day); if (a) return a; } catch {}
  return env.LOGS ? env.LOGS.get(`a:${day}`, "json").catch(() => null) : null;
}

/* ------------------------------------------------------------------ automatic fallback chain
   Google's free tier allows ~20 requests a day per model, so one question may need several models.
   Order: every usable Gemini model -> Groq (secret GROQ_API_KEY, free) -> Cloudflare Workers AI (binding AI, free).
   Models that just said "quota used up" are skipped for a while so later questions go straight to one that works. */
const exhausted = new Map();   // model -> time until which it is skipped
const skip = (model, ms) => exhausted.set(model, Date.now() + ms);
const usable = model => (exhausted.get(model) || 0) < Date.now();
// (the small 8B models were dropped: they invent facts, and a "busy, try again" is better than a wrong answer)
const GROQ_MODELS = ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "openai/gpt-oss-20b"];
const CF_MODELS = ["@cf/openai/gpt-oss-120b", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];

async function geminiOrder(env, ctx) {
  const cache = caches.default;
  const ck = new Request("https://faultlines-cache/models");
  let data;
  const hit = await cache.match(ck);
  if (hit) data = await hit.json();
  else {
    const r = await fetch(`${GOOGLE}/models?pageSize=200`, { headers: { "x-goog-api-key": env.GEMINI_API_KEY } });
    if (!r.ok) return ["gemini-3.6-flash", "gemini-3.5-flash-lite"];
    const text = await r.text();
    ctx.waitUntil(cache.put(ck, new Response(text, { headers: { "Cache-Control": "max-age=3600" } })));
    data = JSON.parse(text);
  }
  const names = (data.models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent")).map(m => m.name.split("/").pop());
  const ver = n => parseFloat((n.match(/\d+(?:\.\d+)?/) || ["0"])[0]);
  const stable = n => !/(preview|exp)/.test(n);
  const bad = /(image|tts|audio|live|8b|omni|embed)/;
  const newest = (a, b) => (stable(b) - stable(a)) || (ver(b) - ver(a));
  const flash = names.filter(n => n.startsWith("gemini-") && n.includes("flash") && !n.includes("lite") && !bad.test(n) && ver(n) >= 3).sort(newest);
  const lite = names.filter(n => n.startsWith("gemini-") && n.includes("flash-lite") && !bad.test(n) && (ver(n) >= 3 || n.includes("latest"))).sort(newest);
  const gemma = names.filter(n => n.startsWith("gemma-") && !bad.test(n)).sort((a, b) => (ver(b) - ver(a)) || (b.includes("31b") - a.includes("31b")));
  // fast Flash models first, then the fast Flash-Lite ones; Gemma last (it answers, but a long question can take 2 minutes)
  return [...new Set(["gemini-3.6-flash", ...flash, ...lite, ...gemma])].filter(n => names.includes(n) || !names.length);
}

// a request that must START answering (send its headers) within `ms`; after that the answer may take as long as it needs
async function fetchStarted(url, init, ms){
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(timer); }
}
// one SSE event in Gemini's shape, so the website reads every provider the same way
const asSSE = text => `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] })}\n\n`;

function plainPrompt(body) {
  const sys = ((body.systemInstruction || {}).parts || []).map(p => p.text || "").join("\n");
  const user = (body.contents || []).map(c => (c.parts || []).map(p => p.text || "").join("\n")).join("\n\n");
  return (sys ? sys + "\n\n" : "") + user;
}

async function answerAuto(request, env, ctx, ip, kind) {
  if (+request.headers.get("Content-Length") > MAX_BODY_BYTES) return deny(413, "Request too large.");
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return deny(413, "Request too large.");
  let sent;
  try { sent = JSON.parse(raw); } catch { return deny(400, "Invalid JSON."); }
  // only the shape the site sends, rebuilt from the fields it needs: nothing else reaches the code below or Google
  const isObj = x => !!x && typeof x === "object" && !Array.isArray(x);
  const okParts = p => Array.isArray(p) && p.every(x => isObj(x) && typeof x.text === "string");
  if (!isObj(sent) || !Array.isArray(sent.contents) || !sent.contents.length || !sent.contents.every(c => isObj(c) && okParts(c.parts))
    || (sent.systemInstruction != null && !(isObj(sent.systemInstruction) && okParts(sent.systemInstruction.parts)))
    || (sent.generationConfig != null && !isObj(sent.generationConfig))) return deny(400, "Unsupported request.");
  const gc = sent.generationConfig || {};
  const body = { contents: sent.contents.map(c => ({ role: c.role === "model" ? "model" : "user", parts: c.parts.map(x => ({ text: x.text })) })),
    generationConfig: { maxOutputTokens: Math.min(Math.max(1, +gc.maxOutputTokens || MAX_OUTPUT_TOKENS), MAX_OUTPUT_TOKENS) } };
  if (typeof gc.temperature === "number") body.generationConfig.temperature = Math.min(Math.max(0, gc.temperature), 2);
  if (gc.responseMimeType === "application/json") body.generationConfig.responseMimeType = gc.responseMimeType;
  if (sent.systemInstruction) body.systemInstruction = { parts: sent.systemInstruction.parts.map(x => ({ text: x.text })) };
  const wantsJson = body.generationConfig.responseMimeType === "application/json";
  const started = Date.now();
  // the visitor's own words, for the admin log: question box only (never the private chat, which keeps nothing)
  let q = "";
  if (kind === "ask") try { q = decodeURIComponent(request.headers.get("X-Faultlines-Q") || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200); } catch {}
  const log = (status, model, cached) => ctx.waitUntil(logEvent(env, request, { kind, status, model, cached, ms: Date.now() - started, q }));

  // 1. answered in the last 24 h: from memory
  const cache = caches.default;
  const ck = new Request(`https://faultlines-cache/auto2/${await sha256(JSON.stringify(body))}`);   // auto2: answers since Google Search was added
  // the private chat (opened with the backup code) is never cached, and only with a valid pass from /private/verify
  const keep = kind !== "private";
  if (!keep && !(await validPass(env, request.headers.get("X-Private-Pass")))) {
    log(403, "private-no-pass");
    return deny(403, "The private chat needs the code again.", { "X-Faultlines-Limit": "private" });
  }
  // a speed bump against using this as a free general-purpose AI: requests must be one of the site's own prompts
  if (keep && !/Faultlines/.test(plainPrompt(body).slice(0, 4000))) {
    log(400, "not-a-site-prompt");
    return deny(400, "Unsupported request.");
  }
  const cached = keep ? await cache.match(ck) : null;
  if (cached) { log(200, "memory", true); return new Response(cached.body, { status: 200, headers: cors({ "Content-Type": "text/event-stream", "X-Faultlines-Cache": "hit" }) }); }

  // 2. fair use per visitor (shared counter, so it holds across Cloudflare locations and restarts)
  if (await limitedShared(env, `ai:${ipKey(ip)}`, VISITOR_LIMIT)) {
    if (!limited(`vl:${ipKey(ip)}`, { max: 1, windowMs: VISITOR_LIMIT.windowMs })) log(429, "visitor-limit");   // a flood doesn't fill the log
    return deny(429, "You've asked a lot in the last few minutes. Please wait a moment.", { "X-Faultlines-Limit": "visitor" });
  }
  const remember = text => { if (keep) ctx.waitUntil(cache.put(ck, new Response(text, { headers: { "Content-Type": "text/event-stream", "Cache-Control": `max-age=${CACHE_SECONDS}` } }))); };

  // 3. Gemini models, streamed; every extra key (GEMINI_API_KEY_2 ... _5, each from its own Google project)
  //    has its own daily allowance, so each model is tried with each key
  const keys = [env.GEMINI_API_KEY, env.GEMINI_API_KEY_2, env.GEMINI_API_KEY_3, env.GEMINI_API_KEY_4, env.GEMINI_API_KEY_5].filter(Boolean);
  const order = keys.length ? await geminiOrder(env, ctx) : [];
  // which models are used up / busy right now, as learnt by any Worker copy (security store), so this request goes
  // straight to one that works instead of trying the used-up ones again
  const g = guard(env);
  if (g) try { for (const [k, until] of Object.entries(await g.modelSkips())) exhausted.set(k, Math.max(exhausted.get(k) || 0, until)); } catch {}
  const skipShared = (slot, ms) => { skip(slot, ms); if (g) ctx.waitUntil(g.setModelSkip(slot, Date.now() + ms).catch(() => {})); };
  // every model in turn; a model that hasn't started answering within its time is skipped for a minute
  for (const [ki, key] of keys.entries()) {
    for (const model of order) {
      const slot = `k${ki}:${model}`;
      if (!usable(slot)) continue;
      const b = JSON.parse(JSON.stringify(body));
      if (model.startsWith("gemma")) {   // Gemma: no system instruction or JSON mode
        b.contents = [{ role: "user", parts: [{ text: plainPrompt(body) }] }];
        delete b.systemInstruction; delete b.generationConfig.responseMimeType;
      }
      // Gemini 3 thinks hard by default: 10-40 s before the first word. "low" starts in 2-5 s with answers as good
      // for these questions (the facts come with the prompt)
      const quick = /^gemini-3/.test(model) && !b.generationConfig.thinkingConfig;
      if (quick) b.generationConfig.thinkingConfig = { thinkingLevel: "low" };
      const send = () => fetchStarted(`${GOOGLE}/models/${model}:streamGenerateContent?alt=sse`, {
        method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" }, body: JSON.stringify(b),
      }, model.startsWith("gemma") ? 110_000 : 50_000);
      let r;
      try {
        r = await send();
        if (r.status === 400 && quick) { delete b.generationConfig.thinkingConfig; r = await send(); }   // a model without thinking levels
      } catch { skipShared(slot, 60_000); continue; }   // no start within the time (or no connection): busy, try the next
      if (r.ok && r.body) {
        log(200, keys.length > 1 ? `${model} #${ki + 1}` : model);
        const [toClient, toCache] = r.body.tee();
        ctx.waitUntil(new Response(toCache).text().then(t => { if (t.length > 20) remember(t); }));
        return new Response(toClient, { status: 200, headers: cors({ "Content-Type": "text/event-stream", "X-Faultlines-Cache": "miss",
          "X-Faultlines-Provider": model }) });
      }
      if (r.status === 400 || r.status === 401 || r.status === 403) { if (!model.startsWith("gemma")) break; }   // bad key: next key
      skipShared(slot, r.status === 429 ? 30 * 60_000 : r.status === 503 ? 60_000 : 6 * 3600_000);   // quota / busy / unsupported
    }
  }

  const prompt = plainPrompt(body);
  const maxTokens = Math.min(body.generationConfig.maxOutputTokens, 8192);

  // 4. Groq (free account; OpenAI-compatible API)
  if (env.GROQ_API_KEY) {
    for (const model of GROQ_MODELS.filter(m => usable("groq:" + m))) {
      try {
        const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST", signal: AbortSignal.timeout(60_000),
          headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0.4,
                                 ...(wantsJson ? { response_format: { type: "json_object" } } : {}) }),
        });
        if (!r.ok) { skipShared("groq:" + model, r.status === 429 ? 15 * 60_000 : 6 * 3600_000); continue; }
        const d = await r.json();
        const text = (((d.choices || [])[0] || {}).message || {}).content || "";
        if (!text.trim()) continue;
        log(200, "groq:" + model);
        const sse = asSSE(text); remember(sse);
        return new Response(sse, { status: 200, headers: cors({ "Content-Type": "text/event-stream", "X-Faultlines-Provider": "groq:" + model }) });
      } catch { continue; }
    }
  }

  // 5. Cloudflare Workers AI (binding AI; free daily allowance)
  if (env.AI) {
    for (const model of CF_MODELS.filter(m => usable("cf:" + m))) {
      try {
        const res = await Promise.race([env.AI.run(model, { messages: [{ role: "user", content: prompt }], max_tokens: Math.min(maxTokens, 4096) }),
          new Promise((_, no) => setTimeout(() => no(new Error("timeout")), 60_000))]);
        const text = typeof res === "string" ? res : typeof res.response === "string" ? res.response
          : ((((res.choices || [])[0] || {}).message || {}).content || "");
        if (!text || !String(text).trim()) continue;
        log(200, "cf:" + model.split("/").pop());
        const sse = asSSE(String(text)); remember(sse);
        return new Response(sse, { status: 200, headers: cors({ "Content-Type": "text/event-stream", "X-Faultlines-Provider": "cf:" + model }) });
      } catch { skipShared("cf:" + model, 15 * 60_000); continue; }
    }
  }

  log(429, "all-used-up");
  return deny(429, "All free AI providers are used up for the moment. Please try again later.");
}

/* ------------------------------------------------------------------ live feed (Google News RSS, free) */
const NEWS_LANG = {
  en: "hl=en-US&gl=US&ceid=US:en", fr: "hl=fr&gl=FR&ceid=FR:fr", es: "hl=es&gl=ES&ceid=ES:es", ar: "hl=ar&gl=EG&ceid=EG:ar",
  de: "hl=de&gl=DE&ceid=DE:de", it: "hl=it&gl=IT&ceid=IT:it",
};
const NEWS_QUERIES = {
  en: ["war OR attack OR missile OR drone OR strike", "sanctions OR ceasefire OR coup OR talks OR summit"],
  fr: ["guerre OR attaque OR missile OR frappe", "sanctions OR cessez-le-feu OR coup OR sommet"],
  es: ["guerra OR ataque OR misil OR bombardeo", "sanciones OR alto el fuego OR golpe OR cumbre"],
  ar: ["حرب OR هجوم OR صاروخ OR غارة", "عقوبات OR وقف إطلاق النار OR انقلاب OR قمة"],
  de: ["Krieg OR Angriff OR Rakete OR Drohne OR Luftangriff", "Sanktionen OR Waffenruhe OR Putsch OR Gespräche OR Gipfel"],
  it: ["guerra OR attacco OR missile OR drone OR raid", "sanzioni OR \"cessate il fuoco\" OR golpe OR colloqui OR vertice"],
};
const unxml = s => s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).trim();
/* Trusted outlets' own world-news feeds. Google News blocks requests from Cloudflare, these don't; Google is still
   tried as a bonus. The combined pool is cached for 10 minutes per language and shared by /live and /top. */
const OUTLETS = {
  en: [["BBC", "https://feeds.bbci.co.uk/news/world/rss.xml"], ["Al Jazeera", "https://www.aljazeera.com/xml/rss/all.xml"],
       ["Sky News", "https://feeds.skynews.com/feeds/rss/world.xml"], ["The Guardian", "https://www.theguardian.com/world/rss"],
       ["DW", "https://rss.dw.com/rdf/rss-en-world"], ["France 24", "https://www.france24.com/en/rss"], ["NPR", "https://feeds.npr.org/1004/rss.xml"],
       ["New York Times", "https://rss.nytimes.com/services/xml/rss/nyt/World.xml"], ["Euronews", "https://www.euronews.com/rss?level=theme&name=news"],
       ["CBS News", "https://www.cbsnews.com/latest/rss/world"], ["ABC News", "https://abcnews.go.com/abcnews/internationalheadlines"],
       ["PBS NewsHour", "https://www.pbs.org/newshour/feeds/rss/world"]],   // (the Washington Post's feeds have been down since 13 Oct 2026)
  fr: [["France 24", "https://www.france24.com/fr/rss"], ["Le Monde", "https://www.lemonde.fr/international/rss_full.xml"], ["RFI", "https://www.rfi.fr/fr/rss"],
       ["Euronews", "https://fr.euronews.com/rss"], ["franceinfo", "https://www.francetvinfo.fr/monde.rss"], ["Le Figaro", "https://www.lefigaro.fr/rss/figaro_international.xml"],
       ["Libération", "https://www.liberation.fr/arc/outboundfeeds/rss-all/category/international/?outputType=xml"], ["20 Minutes", "https://www.20minutes.fr/feeds/rss-monde.xml"],
       ["Le Parisien", "https://feeds.leparisien.fr/leparisien/rss/international"], ["La Presse", "https://www.lapresse.ca/international/rss"],
       ["Le Temps", "https://www.letemps.ch/articles.rss"], ["TV5Monde", "https://information.tv5monde.com/rss.xml"]],
  es: [["El País", "https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/section/internacional/portada"], ["BBC Mundo", "https://feeds.bbci.co.uk/mundo/rss.xml"],
       ["France 24", "https://www.france24.com/es/rss"], ["DW", "https://rss.dw.com/rdf/rss-sp-all"], ["Euronews", "https://es.euronews.com/rss"]],
  ar: [["BBC Arabic", "https://feeds.bbci.co.uk/arabic/rss.xml"], ["France 24", "https://www.france24.com/ar/rss"], ["DW", "https://rss.dw.com/rdf/rss-ar-all"],
       ["Sky News Arabia", "https://www.skynewsarabia.com/rss.xml"], ["Al Jazeera", "https://www.aljazeera.net/aljazeerarss/a7c186be-1baa-4bd4-9d80-a84db769f779/73d0e1b4-532f-45ef-b135-bfdff8b8cab9"],
       ["Euronews", "https://arabic.euronews.com/rss"], ["Asharq Al-Awsat", "https://aawsat.com/feed"], ["CNN Arabic", "https://arabic.cnn.com/api/v1/rss/rss.xml"],
       ["UN News", "https://news.un.org/feed/subscribe/ar/news/all/rss.xml"]],
  de: [["tagesschau", "https://www.tagesschau.de/ausland/index~rss2.xml"], ["DW", "https://rss.dw.com/rdf/rss-de-all"],
       ["Der Spiegel", "https://www.spiegel.de/ausland/index.rss"], ["Zeit", "https://newsfeed.zeit.de/politik/ausland/index"],
       ["FAZ", "https://www.faz.net/rss/aktuell/politik/ausland/"], ["Süddeutsche", "https://rss.sueddeutsche.de/rss/Politik"],
       ["ZDF", "https://www.zdf.de/rss/zdf/nachrichten"], ["NZZ", "https://www.nzz.ch/international.rss"],
       ["Der Standard", "https://www.derstandard.at/rss/international"], ["Euronews", "https://de.euronews.com/rss"]],
  it: [["ANSA", "https://www.ansa.it/sito/notizie/mondo/mondo_rss.xml"], ["Corriere della Sera", "https://xml2.corriereobjects.it/rss/esteri.xml"],
       ["la Repubblica", "https://www.repubblica.it/rss/esteri/rss2.0.xml"], ["Il Sole 24 Ore", "https://www.ilsole24ore.com/rss/mondo.xml"],
       ["RaiNews", "https://www.rainews.it/rss/esteri"], ["Sky TG24", "https://tg24.sky.it/rss/tg24_mondo.xml"],
       ["Euronews", "https://it.euronews.com/rss"], ["Il Post", "https://www.ilpost.it/mondo/feed/"], ["AGI Agenzia Italia", "https://www.agi.it/estero/rss"]],
};
const stripTags = s => unxml(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function parseFeed(xml, source){
  const out = [];
  for (const m of xml.matchAll(/<(item|entry)[\s>]([\s\S]*?)<\/\1>/g)){
    const b = m[2], g = tag => { const r = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return r ? r[1] : ""; };
    const t = stripTags(g("title")); if (!t) continue;
    const link = stripTags(g("link")) || ((b.match(/<link[^>]+href="([^"]+)"/) || [])[1] || "");
    const d = new Date(stripTags(g("pubDate") || g("dc:date") || g("published") || g("updated")));
    const img = (b.match(/<media:(?:content|thumbnail)[^>]+url="([^"]+)"/) || b.match(/<enclosure[^>]+url="([^"]+\.(?:jpe?g|png|webp)[^"]*)"/i) || [])[1] || "";
    out.push({ t: t.slice(0, 300), d: isNaN(d) ? null : d.toISOString(),
      members: [{ u: link.slice(0, 2000), t: t.slice(0, 300), s: source, img: unxml(img).slice(0, 1000), x: stripTags(g("description") || g("summary")).slice(0, 400) }] });
    if (out.length >= 40) break;
  }
  return out;
}
async function newsPool(lang, ctx){
  const cache = caches.default, ck = new Request(`https://faultlines-cache/pool/${lang}`);
  const hit = await cache.match(ck);
  if (hit) return hit.json();
  // each feed gets 5 seconds; a slow outlet is skipped rather than holding everything up
  // (Google News is not used here: it blocks requests from Cloudflare and only made the first load slow)
  const get = (u, h = {}) => fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (compatible; Faultlines news reader)", ...h }, cf: { cacheTtl: 300 },
    signal: AbortSignal.timeout(5000) }).then(r => r.ok ? r.text() : "").catch(() => "");
  const outlets = await Promise.all(OUTLETS[lang].map(([name, u]) => get(u).then(x => parseFeed(x, name))));
  const pool = { items: outlets.flat(), at: Date.now() };
  if (pool.items.length) ctx.waitUntil(cache.put(ck, new Response(JSON.stringify(pool), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=600" } })));
  return pool;
}
async function liveFeed(lang, ctx){
  if (!Object.hasOwn(NEWS_LANG, lang)) lang = "en";
  const pool = await newsPool(lang, ctx);
  // confirmed stories only (2+ independent outlets), newest first
  const recent = pool.items.filter(it => !it.d || Date.now() - Date.parse(it.d) < 2 * 864e5);
  const items = onePerStory(scoreStories(recent, null).filter(st => st.political), 80, false, null, storyText).map(st => {
    const lead = st.members.find(m => trusted(m.s)) || st.lead;
    return { t: lead.t || st.t, u: lead.u, s: lead.s, d: st.d, n: st.n, also: st.srcs.filter(x => x !== lead.s).slice(0, 4) };
  });
  items.sort((a, b) => (b.d || "").localeCompare(a.d || ""));
  const body = JSON.stringify({ lang, generated: new Date(pool.at).toISOString(), items: items.slice(0, 80) });
  return new Response(body, { status: 200, headers: cors({ "Content-Type": "application/json" }) });   // an empty list is a normal answer
}

/* ------------------------------------------------------------------ real-time search (the question bar's ⚡ mode)
   The newest reports on a question from several free sources at once: Google News and Bing News searches, GDELT
   (a global news index updated every 15 minutes) and the trusted-outlet feeds above. State propaganda outlets are
   dropped, the same story from several outlets is kept once (with how many carry it), newest first. Cached 5 min. */
const RT_STOP = new Set(("who what when where why how which whom whose is are was were be been being do does did the a an and or of to in on for with at by "
  + "from as about into over after before between its it this that these those will would could should can may might has have had not no than then there "
  + "their they them his her he she we you i me my our your current currently now today latest recent recently news tell explain happening going happen "
  + "think right qui que quoi quel quelle pourquoi comment est sont le la les un une des du de et ou en au aux avec pour sur dans ce cette quién qué "
  + "cuál por cómo es son el los las unos unas del y o con para sobre este esta من ما ماذا لماذا كيف هل في على عن مع إلى هذا هذه "
  + "wer was wann wo warum wieso weshalb wie welche welcher welches ist sind war waren der die das den dem des ein eine einen und oder mit von zu im in "
  + "auf für über nach bei aus gerade jetzt heute aktuell aktuelle neueste passiert gibt es sich nicht auch "
  + "chi cosa quando dove perché come quale quali sono il lo gli un una di del della dei delle con per su tra fra da al alla ai nel nella questo questa oggi ora adesso attuale ultime notizie succede").split(" "));
const GDELT_LANG = { en: "english", fr: "french", es: "spanish", ar: "arabic", de: "german", it: "italian" };
function parseBing(xml){
  const out = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)){
    const b = m[1], g = tag => { const r = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return r ? unxml(r[1]) : ""; };
    let u = g("link"); try { const real = new URL(u).searchParams.get("url"); if (real) u = real; } catch {}
    const d = new Date(g("pubDate"));
    const t = stripTags(g("title"));
    if (t && /^https?:\/\//.test(u)) out.push({ t: t.slice(0, 300), u: u.slice(0, 2000), s: stripTags(g("News:Source")).slice(0, 80), d: isNaN(d) ? null : d.toISOString(), x: stripTags(g("description")).slice(0, 300) });
  }
  return out;
}
async function realtimeSearch(q, lang, ctx){
  if (!Object.hasOwn(NEWS_LANG, lang)) lang = "en";
  const kws = [...new Set(q.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter(w => w.length > 1 && !RT_STOP.has(w)))].slice(0, 8);
  if (!kws.length) return json(200, { q, items: [], used: {} });
  const cache = caches.default, ck = new Request(`https://faultlines-cache/rt/${lang}/${encodeURIComponent(kws.join(" "))}`);
  const hit = await cache.match(ck);
  if (hit) return new Response(hit.body, { status: 200, headers: cors({ "Content-Type": "application/json", "X-Faultlines-Cache": "hit" }) });
  // 3.5 seconds per source: a slow one is left out rather than making the answer wait
  // (GDELT was tried too, but it never answered in time from Cloudflare and only made every search 3 s slower)
  const get = (u, type = "text") => fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (compatible; Faultlines news reader)", "Accept-Language": lang },
    signal: AbortSignal.timeout(3500) }).then(r => r.ok ? (type === "json" ? r.json() : r.text()) : null).catch(() => null);
  const query = kws.join(" ");
  const gdelt = [];
  // (Google News isn't asked: it blocks requests from Cloudflare, so every search just waited 3.5 seconds for it)
  const [bing, pool] = await Promise.all([
    get(`https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&qft=${encodeURIComponent('sortbydate="1"')}&setlang=${lang}`).then(x => x ? parseBing(x) : []),
    // the trusted outlets' feeds: stories whose title or summary has most of the question's key words. When the
    // pool isn't cached (every 10 min) it takes up to 5 s to load: wait 1.5 s at most; it keeps loading for the next search
    Promise.race([(() => { const p = newsPool(lang, ctx); ctx.waitUntil(p.catch(() => {})); return p; })(),
                  new Promise(res => setTimeout(() => res({ items: [] }), 1500))]).then(p => p.items.map(it => it.members[0] && { t: it.members[0].t, u: it.members[0].u, s: it.members[0].s, d: it.d, x: it.members[0].x })
      .filter(it => it && kws.filter(k => (it.t + " " + (it.x || "")).toLowerCase().includes(k)).length >= Math.min(2, kws.length))).catch(() => []),
  ]);
  const cutoff = Date.now() - 4 * 864e5;
  const all = [...pool, ...bing, ...gdelt].filter(it => it.t && /^https?:\/\//.test(it.u || "") && !STATE_MEDIA.test((it.s || "").trim())
    && (!it.d || Date.parse(it.d) > cutoff));
  // the same story from several outlets: keep the first (newest), count the others. The searched words themselves
  // don't count as shared (every result says "Strait of Hormuz"), or all the results would melt into one story.
  const stories = [];
  for (const it of all.sort((a, b) => (b.d || "").localeCompare(a.d || ""))){
    const w = new Set([...words(it.t)].filter(x => !kws.some(k => x.startsWith(k) || k.startsWith(x))));
    const same = stories.find(s => { let n = 0; w.forEach(x => { if (s.w.has(x)) n++; }); return n >= 3 && n / Math.min(w.size, s.w.size) >= 0.5; });
    if (same){ if (it.s && !same.srcs.includes(it.s)) same.srcs.push(it.s); if (!same.x && it.x) same.x = it.x; continue; }
    stories.push({ ...it, w, srcs: it.s ? [it.s] : [] });
  }
  const items = stories.slice(0, 15).map(({ w, srcs, ...it }) => ({ ...it, n: srcs.filter(s => !AGGREGATOR.test(s)).length || 1, also: srcs.slice(1, 4) }));
  const body = JSON.stringify({ q, lang, generated: new Date().toISOString(), items,
    used: { outlets: pool.length, bing: bing.length } });
  if (items.length) ctx.waitUntil(cache.put(ck, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" } })));
  return new Response(body, { status: 200, headers: cors({ "Content-Type": "application/json" }) });
}

/* ------------------------------------------------------------------ top stories
   Google News topic feeds already group articles into stories (the <ol> in each item lists other outlets on the
   same story); country searches return single articles, which are grouped here by shared title words.
   A story's score = how many outlets cover it + trusted outlets + how political/foreign-policy it is + recency. */
const TRUSTED = ["reuters", "associated press", "ap news", "afp", "agence france", "bbc", "al jazeera", "sky news", "the guardian",
  "new york times", "nytimes", "washington post", "financial times", "ft.com", "bloomberg", "the economist", "wall street journal", "wsj",
  "dw", "deutsche welle", "france 24", "france24", "rfi", "npr", "pbs", "cnn", "abc news", "cbs news", "nbc news", "politico", "axios",
  "the times", "the telegraph", "the independent", "euronews", "le monde", "le figaro", "libération", "el país", "el pais", "el mundo",
  "la vanguardia", "bbc mundo", "bbc arabic", "al arabiya", "العربية", "الجزيرة", "sky news arabia", "سكاي نيوز", "asharq al-awsat",
  "الشرق الأوسط", "cnn arabic", "nikkei", "south china morning post", "the hindu", "haaretz", "times of israel", "kyiv independent",
  "the moscow times", "der spiegel", "spiegel", "zeit", "süddeutsche", "faz", "frankfurter allgemeine", "tagesschau", "orf", "swissinfo", "cbc", "abc.net.au", "cna", "channel newsasia", "guardian", "channel 4",
  "zdf", "nzz", "neue zürcher", "der standard", "handelsblatt", "welt", "n-tv", "ntv", "deutschlandfunk", "br24", "srf",
  "franceinfo", "20 minutes", "le parisien", "la presse", "le temps", "tv5monde", "bfmtv", "un news",
  "ansa", "corriere", "repubblica", "sole 24 ore", "rainews", "rai news", "sky tg24", "il post", "agenzia italia", "la stampa", "internazionale"];
const trusted = s => { const l = (s || "").toLowerCase(); return TRUSTED.some(t => l === t || l.includes(t)); };
// state-controlled propaganda outlets: never shown, never counted as a confirming source
const STATE_MEDIA = /^(rt|rt news|rt\.com|russia today\b.*|sputnik\b.*|tass|tass\.com|ria novosti\b.*|ria\.ru|press ?tv\b.*|presstv\.ir|tasnim\b.*|fars news\b.*|farsnews\b.*|mehr news\b.*|irna\b.*|global ?times|globaltimes\.cn|cgtn\b.*|china daily\b.*|xinhua\b.*|people'?s daily\b.*|kcna|kcna\.kp|telesur\b.*|al mayadeen\b.*|sana|syrian arab news agency|belta\b.*|granma|pravda\b.*|izvestia|belarus\.by|azertac\b.*|سانا|وكالة سانا|روسيا اليوم|آر تي|سبوتنيك|برس تي في|تسنيم|وكالة تسنيم|فارس|وكالة فارس|مهر|الميادين|شينخوا|وكالة شينخوا|ارنا|إرنا)$/i;
// republishers copy other outlets, so they don't count as an independent confirmation
const AGGREGATOR = /(yahoo|msn|newsbreak|ground ?news|flipboard|head ?topics|newsnow|inkl|devdiscourse|latestly)/i;
const MIN_SOURCES = 2;   // a story is only shown when at least two independent outlets report it
const POLITICAL = [
  [/\b(war|invasion|offensive|front ?line|missiles?|drones?|air ?strikes?|strikes?|shelling|troops|military|army|attacks?|killed|nuclear|guerre|frappes?|armée|militaire|guerra|ataques?|misil(es)?|ejército|militar|krieg\w*|angriff\w*|raketen?\w*|drohnen?\w*|luftangriff\w*|truppen|armee|bundeswehr|militär\w*|getötet|atom\w*|attacc\w*|missil\w*|droni|truppe|esercito|militar\w*|uccis\w*|nuclear\w*)\b|حرب|هجوم|غارة|صاروخ|قصف|جيش|عسكري/i, 3],
  [/\b(sanctions?|ceasefire|truce|peace talks?|talks|negotiations?|summit|treaty|deal|diplomat\w*|embassy|ambassador|foreign minister|un security council|nato|sanctions|cessez-le-feu|négociations?|sommet|accord|diplomat\w*|sanciones|alto el fuego|negociaciones|cumbre|acuerdo|sanktion\w*|waffenruhe|waffenstillstand|verhandlung\w*|gespräche|gipfel\w*|abkommen|botschaft\w*|außenminister\w*|sicherheitsrat|sanzioni|tregua|cessate il fuoco|negoziat\w*|colloqui|vertice|accordo|ambasciat\w*|ministro degli esteri)\b|عقوبات|وقف إطلاق النار|مفاوضات|قمة|اتفاق|دبلوماسي/i, 2],
  [/\b(president|prime minister|government|parliament|election|opposition|protests?|coup|minister|kremlin|white house|président|gouvernement|élection|manifestations?|presidente|gobierno|elecciones|protestas?|golpe|präsident\w*|regierung\w*|kanzler\w*|parlament\w*|wahl\w*|opposition|proteste?|putsch|minister\w*|kreml|governo|presidente del consiglio|premier|elezion\w*|parlamento|opposizione|protest\w*|golpe|ministr\w*|cremlino)\b|رئيس|حكومة|انتخابات|احتجاج|برلمان|انقلاب/i, 1],
];
/* Strictly political news: the state, politics, diplomacy and conflict. Sport, culture, people stories, accidents and
   ordinary crime stay out, whoever is named in them. Checked on every outlet's headline of a story.
   W = whole words in any language (\b only knows a-z); Arabic words take prefixes, so they have no word edges. */
const W = (words, arabic = "", flags = "iu") => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])${arabic ? "|" + arabic : ""}`, flags);
// never political, whoever is in the story
const SOFT = W(String.raw`football\p{L}*|soccer|tennis|nba|nfl|nhl|mlb|fifa|uefa|hockey|cricket\p{L}*|rugby|golfer\p{L}*|pga|baseball|basketball|boxing|formula (?:one|1)|f1|grand prix|olympi\p{L}+|world cup|champions league|premier league|la liga(?! árabe)|serie a|bundesliga|ligue 1|marathon(?! talks| negotiat| session)\p{L}*|athletes?|world champions?|goalkeeper|box office|celebrit\p{L}+|movies?|film (?:star|festival)|oscars?|grammys?|emmys?|eurovision|pop star|rapper|(?<!state )(?<!bad )actor|actress|singer|horoscope|lottery|adventurer|mountaineer|royal (?:wedding|baby)|fußball\p{L}*|handball|eishockey|formel 1|weltmeister\p{L}*|olympia\p{L}*|schauspieler\p{L}*|sänger\p{L}*|promi|prominenten?|horoskop|lotto|ligue des champions|coupe du monde|cyclisme|tour de france|actrice|chanteu\p{L}+|fútbol|baloncesto|copa del mundo|actriz|calcio|coppa del mondo|mondiali di \p{L}+|olimpiad\p{L}+|attore|attrice|cantante`,
  "كرة القدم|مباراة|الدوري|كأس العالم|مطرب|فنانة|فيلم|مسلسل");
// the state, politics and war: political in itself
const STATE = W(String.raw`govern\p{L}*|gouvern\p{L}*|gobier\p{L}*|regier\p{L}*|parliament\p{L}*|parlament\p{L}*|parlement\p{L}*|senat\p{L}*|sénat\p{L}*|senado\p{L}*|congress\p{L}*|congreso|kongress|bundestag|bundesrat|landtag|assemblée nationale|supreme court|verfassung\p{L}*|constitution\p{L}*|constitución|costituzion\p{L}*|lawmakers?|legislat\p{L}*|abgeordnete\p{L}*|\p{L}*minister\p{L}*|ministr\p{L}*|president\p{L}*|président\p{L}*|\p{L}*präsident\p{L}*|\p{L}*kanzler\p{L}*|chancellor|chancelier|canciller|cancelliere|rücktritt|governor|kremlin|kreml|cremlino|white house|weißes haus|maison[- ]blanche|casa blanca|casa bianca|pentagon|downing street|élysée|matignon|election\p{L}*|elected|electoral\p{L}*|élection\p{L}*|électora\p{L}*|elecci\p{L}*|electo\p{L}*|elezion\p{L}*|elettoral\p{L}*|\p{L}*wahl\p{L}*|wähler\p{L}*|midterms?|votes?|voters?|voting|votación|votaciones|voto|scrutin\p{L}*|ballot\p{L}*|referendum\p{L}*|référendum|referéndum|abstimmung\p{L}*|coalition\p{L}*|coalición|coalizione|koalition\p{L}*|opposition\p{L}*|oposición|opposizione|coups?(?! d)|coup d['’]état|putsch\p{L}*|golpe(?! de)|golpe de estado|staatsstreich|machtkampf|democrats?|republicans?|\p{L}*partei\p{L}*|partido\p{L}*|afd|cdu|csu|spd|embass\p{L}*|ambassad\p{L}*|embajad\p{L}*|ambasciat\p{L}*|botschaft\p{L}*|envoys?|diplomat\p{L}*|diplomacia|diplomazia|diplomát\p{L}*|summit|sommet|cumbre|vertice|gipfel\p{L}*|treaty|traité|tratado|trattato|abkommen|sanction\p{L}*|sanci\p{L}*|sanzion\p{L}*|sanktion\p{L}*|ceasefire|truce|cessez-le-feu|trêve|alto el fuego|tregua|cessate il fuoco|waffenruhe|waffenstillstand|peace|paix|paz|friedens\p{L}*|peacekeep\p{L}*|negotiat\p{L}*|négoci\p{L}*|negociaci\p{L}*|negociador\p{L}*|negoziat\p{L}*|verhandl\p{L}*|wars?|warfare|guerre\p{L}*|guerra\p{L}*|\p{L}*krieg\p{L}*|invasion\p{L}*|invasión|invasione|offensive|ofensiva|offensiva|troops|troupes|tropas|truppe\p{L}*|soldiers?|soldats?|soldados?|soldati?|soldat\p{L}*|military|militaire\p{L}*|militar\p{L}*|militär\p{L}*|army|armée\p{L}*|armee|ejército|esercito|bundeswehr|navy|air ?strikes?|luftangriff\p{L}*|frappes?|missil\p{L}*|\p{L}*rakete\p{L}*|drones?|droni|drohne\p{L}*|shelling|beschuss|bombing\p{L}*|bombard\p{L}*|insurgen\p{L}*|rebels?|rebellen|rebelles?|rebeldes?|ribelli|militias?|miliz\p{L}*|milice\p{L}*|milicia\p{L}*|milizi\p{L}*|jihadist\p{L}*|hostages?|geisel\p{L}*|otages?|rehenes|ostaggi?|nuclear\p{L}*|nucléaire\p{L}*|nucleare|atom\p{L}*|nato|otan|united nations|vereinte nationen|nations unies|naciones unidas|nazioni unite|european union|union européenne|unión europea|unione europea|europäische union|european commission|eu-\p{L}+|un-\p{L}+|protest\p{L}*|demonstrations?|demonstrators?|demonstrationen|demonstrant\p{L}*|manifest\p{L}*|riots?|émeutes?|crackdown|dissident\p{L}*|asylum|asyl\p{L}*|refugee\p{L}*|réfugié\p{L}*|refugiad\p{L}*|rifugiat\p{L}*|flüchtling\p{L}*|migrants?|migrant\p{L}*|deport\p{L}*|abschieb\p{L}*|immigration|border|borders|grenz(?:e|en|kontrolle\p{L}*|schutz)|frontière\p{L}*|frontera\p{L}*|frontier\p{L}*|blockade|annex\p{L}*|occupation|occupied|besatzung\p{L}*|sovereignty|independence|regime|régime|junta|dictator\p{L}*|diktat\p{L}*|martial law|state of emergency|curfews?|ausgangssperre\p{L}*|couvre-feu|toque de queda|coprifuoco|foreign (?:relations|policy|affairs)|far[- ]right|right-wing|left-wing|populis\p{L}*|rechtsextrem\p{L}*|extrême droite|extrema derecha|estrema destra|arab league|arabische liga|ligue arabe|liga árabe|lega araba|african union|asean|ecowas|g7|g20|human rights|menschenrechte|tariffs?|zölle|aranceles|dazi`,
  "حكوم|برلمان|انتخاب|استفتاء|معارضة|انقلاب|وزير|وزارة|رئيس|الرئاسة|الكرملين|البيت الأبيض|سفير|سفارة|دبلوماس|قمة|معاهدة|عقوبات|وقف إطلاق النار|هدنة|مفاوضات|حرب|جيش|عسكري|صاروخ|صواريخ|مسيّرة|مسيرات|قصف|غارة|غارات|ضربات|ميليشيا|رهائن|نووي|الناتو|الأمم المتحدة|الاتحاد الأوروبي|احتجاج|مظاهرات|لاجئ|الحدود|جنود|القوات|الهجرة|الإقامة الدائمة");
// an accident, a disaster or ordinary crime: political only if the state is in the story
const MISHAP = W(String.raw`crash(?:es|ed)?|derail\p{L}*|collision|capsiz\p{L}*|shipwreck|wildfires?|blaze|earthquake|quake|floods?|flooding|hurricane|typhoon|cyclone|tornado|landslide|avalanche|storms?|heatwave|murder\p{L}*|stabb\p{L}*|shooting|gunman|jailed|sentenced|convicted|rape|robbery|burglary|kidnap\p{L}*|abuse|exploitation|\p{L}*absturz|abgestürzt|\p{L}*unglück\p{L}*|\p{L}*unfall|erdbeben|hochwasser|überschwemmung\p{L}*|waldbrand\p{L}*|sturm|unwetter|mord\p{L}*|amoklauf|vergewaltig\p{L}*|verurteilt|accident\p{L}*|naufrage|séisme|inondation\p{L}*|incendie\p{L}*|tempête|ouragan|meurtre\p{L}*|condamné\p{L}*|accidente\p{L}*|naufragio|terremoto|sismo|inundaci\p{L}*|incendio\p{L}*|huracán|tormenta|condenad\p{L}*|incidente\p{L}*|alluvione|incendi\p{L}*|uragano|omicidio|femminicidio|condannat\p{L}*|stupro|schiant\p{L}*|estrell\p{L}*`,
  "تحطم|حادث|زلزال|فيضان|حريق|إعصار|جريمة قتل");
// everyday words that often come up in conflicts and trade: they count only when a country is named too
const LOOSE = W(String.raw`attacks?|attacked|cyber-?attacks?|hack\p{L}*|killed|kills?|dead|strikes?|deals?|talks|crisis|tensions?|conflict|threats?|econom\p{L}*|inflation|trade|budget|central bank|shipping|tankers?|forces|clash\p{L}*|bomb\p{L}*|policy|policies|laws?|bills?|reforms?|bans?|visas?|aid|oil|energy|attackiert\p{L}*|attaqué\p{L}*|atacad\p{L}*|attaccat\p{L}*|\p{L}*angriff\p{L}*|gespräch\p{L}*|wirtschaft\p{L}*|krise\p{L}*|konflikt\p{L}*|attaque\p{L}*|pourparlers|économ\p{L}*|crise|ataque\p{L}*|conversaciones|acuerdo\p{L}*|crisis|attacc\p{L}*|colloqui|accordo|crisi`,
  "هجوم|اتفاق|اقتصاد|أزمة|توتر|محادثات");
// leaders: a story about them is political (unless it's a mishap near them)
const LEADERS = W(String.raw`trump|biden|vance|putin\p{L}*|xi jinping|netanyahu|netanjahu|zelensk\p{L}*|selenskyj|macron|starmer|merz|meloni|erdo[gğ]an|modi|kim jong[ -]un|khamenei|chamenei|pezeshkian|lula|bolsonaro|milei|maduro|orb[aá]n|lukashenko|lukaschenko|loukachenko|tusk`,
  "ترامب|بوتين|نتنياهو|زيلينسكي|ماكرون|أردوغان");
// other countries and blocs named in a story: the more foreign actors, the more "foreign policy" it is
const ACTORS = W(String.raw`united states|u\.s\.|us|usa|america|washington|russia|moscow|kremlin|ukraine|kyiv|china|beijing|taiwan|iran|tehran|israel|gaza|palestin\p{L}*|lebanon|hezbollah|hamas|syria|iraq|yemen|houthis?|saudi|emirates|uae|qatar|turkey|türkiye|egypt|libya|sudan|ethiopia|somalia|india|pakistan|afghanistan|north korea|south korea|japan|germany|france|britain|uk|poland|baltic|estonia|latvia|lithuania|finland|belarus|georgia|armenia|azerbaijan|venezuela|cuba|mexico|nato|european union|eu|united nations|un|g7|brics|sahel|mali|niger|vereinigte staaten|russland|moskau|kiew|peking|teheran|libanon|syrien|irak|jemen|saudi-arabien|katar|türkei|ägypten|libyen|äthiopien|indien|nordkorea|südkorea|deutschland|frankreich|großbritannien|polen|mexiko|kuba|brasilien|uno|états-unis|russie|kiev|pékin|chine|téhéran|liban|syrie|yémen|arabie saoudite|turquie|égypte|libye|éthiopie|inde|corée du nord|corée du sud|japon|allemagne|royaume-uni|pologne|mexique|brésil|otan|onu|ue|estados unidos|ee\.? ?uu\.?|rusia|ucrania|pekín|irán|teherán|líbano|siria|arabia saudí|turquía|egipto|libia|etiopía|corea del norte|corea del sur|japón|alemania|francia|reino unido|polonia|méxico|brasil|nahost|nahen osten|naher osten|middle east|moyen-orient|proche-orient|oriente medio|medio oriente|persian gulf|persischen golf|persischer golf|golfe persique|golfo pérsico|golfo persico|hormuz|hormus|ormuz|spain|spanish|spanien|espagne|españa|spagna|italy|italien|italie|italia|canada|kanada|australia|australien|australie|philippines|philippinen|filipinas|filippine|bulgaria|bulgarien|bulgarie|hungary|ungarn|hongrie|hungría|ungheria|romania|rumänien|roumanie|rumania|serbia|serbien|serbie|albania|albanien|albanie|greece|griechenland|grèce|grecia|netherlands|niederlande|pays-bas|países bajos|paesi bassi|belgium|belgien|belgique|bélgica|belgio|sweden|schweden|suède|suecia|svezia|austria|österreich|autriche|switzerland|schweiz|suisse|suiza|svizzera|argentina|argentinien|argentine|colombia|kolumbien|colombie|chile|peru|bangladesh|myanmar|thailand|vietnam|indonesia|indonesien|indonésie|nigeria|kenya|kenia|south africa|südafrika|afrique du sud|sudáfrica|sudafrica|congo|kongo|haiti|haïti|ecuador|bolivia|bolivien|bolivie|nicaragua|kosovo|moldova|moldau|jordan|jordanien|jordanie|jordania|giordania|morocco|marokko|maroc|marruecos|marocco|algeria|algerien|algérie|argelia|tunisia|tunesien|tunisie|túnez|kuwait|oman|bahrain|cyprus|zypern|chypre|chipre|cipro|stati uniti|mosca|ucraina|pechino|cina|israele|libano|arabia saudita|turchia|egitto|etiopia|corea del nord|giappone|germania|regno unito|messico|brasile`,
  "روسيا|أوكرانيا|الصين|إيران|إسرائيل|غزة|أمريكا|الولايات المتحدة|تركيا|السعودية|الناتو|إسبان|فرنس|ألمان|بريطان|إيطالي|باكستان|الهند|سوريا|لبنان|العراق|اليمن|مصر|قطر|السودان|ليبيا|فنزويلا", "giu");
// the countries named in a text: "us" and "un" only in capitals and "usa" or "uno" with a capital, or every "tell us"
// and every Italian "uno" would count as a country
const realName = a => a.length > 3 || a === a.toUpperCase() || (a.length === 3 && a[0] !== a[0].toLowerCase());
const actorsIn = text => (text.match(ACTORS) || []).filter(realName).map(a => a.toLowerCase());
function isPolitical(text, extraPlaces = 0){
  if (SOFT.test(text)) return false;
  if (STATE.test(text)) return true;
  if (MISHAP.test(text)) return false;
  const places = new Set(actorsIn(text)).size + extraPlaces;
  return LEADERS.test(text) || places >= 2 || (places >= 1 && LOOSE.test(text));
}
function relItems(descHtml){
  const out = [];
  for (const m of unxml(descHtml).matchAll(/<li><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>(?:&nbsp;|\s)*<font[^>]*>([\s\S]*?)<\/font><\/li>/g))
    out.push({ u: m[1], t: unxml(m[2]), s: unxml(m[3]) });
  return out;
}
function parseRssClusters(xml){
  const out = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)){
    const b = m[1], g = tag => { const r = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return r ? r[1] : ""; };
    let t = unxml(g("title")); const s = unxml(g("source")), d = new Date(unxml(g("pubDate")));
    if (s && t.endsWith(" - " + s)) t = t.slice(0, -(s.length + 3));
    const rel = relItems(g("description"));
    const members = rel.length ? rel : [{ u: unxml(g("link")), t, s }];
    if (t) out.push({ t, d: isNaN(d) ? null : d.toISOString(), members });
  }
  return out;
}
const STOP = new Set("the a an and or of to in on for with at by from as is are was were be been after over into says said amid new more than its his her their this that will would could about against between under what how why who latest live update updates news report reports les des une pour dans sur avec par est son ses qui que del los las por para con una sobre der die das und mit von für auf ist den dem des ein eine einen nach über bei wie zum zur sich nicht auch als oder wird werden hat haben gli della delle degli dello nella nelle sono dopo contro anche come più".split(" "));
const words = t => new Set(t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(w => w.length > 3 && !STOP.has(w)));
// names in a headline (capitalised words after the first): outlets word the same story differently but name the same actors
const names = t => new Set((t.match(/(?<!^)\b\p{Lu}[\p{L}'’-]{2,}/gu) || []).map(x => x.toLowerCase().replace(/[’']s$/, "")).filter(x => !STOP.has(x)));
function scoreStories(items, focus, minSources = MIN_SOURCES){
  // merge items that share enough title words, or enough of the same names, into one story
  const stories = [];
  for (let it of items){
    const members = it.members.filter(m => !STATE_MEDIA.test((m.s || "").trim()));
    if (!members.length) continue;
    it = { ...it, members };
    const w = words(it.t), nm = names(it.t);
    let best = null, bestSim = 0;
    for (const st of stories){
      let inter = 0; w.forEach(x => st.w.has(x) && inter++);
      let ni = 0; nm.forEach(x => st.nm.has(x) && ni++);
      const sim = Math.max(inter >= 2 ? inter / Math.max(1, Math.min(w.size, st.w.size)) : 0, ni >= 2 ? ni / Math.max(2, Math.min(nm.size, st.nm.size)) * 0.9 : 0);
      if (sim > bestSim){ bestSim = sim; best = st; }
    }
    // join a story without widening its words, so stories can't chain into unrelated ones
    if (best && bestSim >= 0.45){ best.members.push(...it.members); if (it.d && (!best.d || it.d > best.d)) best.d = it.d; }
    else stories.push({ t: it.t, d: it.d, w, nm, members: [...it.members] });
  }
  const now = Date.now();
  for (const st of stories){
    const srcs = [...new Set(st.members.map(x => x.s).filter(s => s && !AGGREGATOR.test(s)))];   // independent outlets only
    const trustedSrcs = srcs.filter(trusted);
    const text = st.t + " " + st.members.map(x => x.t).join(" ");
    const pol = POLITICAL.reduce((a, [re, w]) => a + (re.test(text) ? w : 0), 0);
    const hours = st.d ? (now - Date.parse(st.d)) / 36e5 : 48;
    const lead = st.members.find(x => trusted(x.s)) || st.members[0];
    const actors = new Set(actorsIn(text).filter(a => !focus || !focus.test(a)));   // other countries than the selected one
    // the selected country or place counts as one named, also if it isn't on the list of big countries
    const political = isPolitical(text, focus && focus.test(text) ? 1 : 0);
    Object.assign(st, { lead, srcs, n: srcs.length, trustedN: trustedSrcs.length, political,
      score: srcs.length * 2 + trustedSrcs.length * 3 + pol * 2 + Math.min(actors.size, 4) * 2.5
        - Math.min(hours, 72) / 8
        + (focus && !focus.test(text) ? -15 : 0) });
  }
  // confirmed stories only: several independent outlets, at least one of them trusted
  return stories.filter(st => st.n >= minSources && st.trustedN >= 1).sort((a, b) => b.score - a.score);
}
/* One item per story. Outlets word the same story very differently ("Spain's Feijoo proclaims victory", "Sánchez concedes
   Spain election", "Spain heads to the polls"), so word matching alone left three Spain videos out of five.
   Short lists (Top Story, videos): one item per country or leader besides the selected one, or per two shared words.
   The ticker, a long list: only near-repeats go (two shared names and a shared word, or three shared words). */
const LEADERS_ALL = new RegExp(LEADERS.source, "giu");
const LIST_STOP = new Set("news live video videos watch breaking latest update full report reports analysis interview explained today tonight week weekly daily what know livestream stream nachrichten aktuell actualités noticias notizie أخبار killed dead deaths people says said plus après avant depuis contre entre sans selon leur leurs elle elles mais sont aussi encore morts tués deux trois two three zwei drei dos tres due tre más tras ante desde sobre según hasta muertos dopo prima contro più sono anche ancora oltre morti nach gegen seit mehr noch auch bereits tote toten".split(" "));   // everyday words: sharing them says nothing
const stem = w => /\p{Script=Arabic}/u.test(w)
  ? w.replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة$/, "ه").replace(/^و(?=\p{L}{4})/u, "").replace(/^ال(?=\p{L}{3})/u, "")
  : w.replace(/(?<=\p{L}{4})s$/u, "");
function storyKeys(text, focus){
  const ents = new Set([...(text.match(ACTORS) || []).filter(realName), ...(text.match(LEADERS_ALL) || [])]
    .filter(x => !focus || !focus.test(x)).map(x => stem(x.toLowerCase())));
  const ws = new Set([...words(text)].filter(w => !LIST_STOP.has(w)).map(stem).filter(w => !ents.has(w) && !LIST_STOP.has(w)));
  const nm = new Set([...(text.match(/(?<!^)(?<![\p{L}\p{N}])\p{Lu}[\p{L}'’-]{4,}/gu) || []).filter(x => !focus || !focus.test(x)).map(x => stem(x.toLowerCase().replace(/['’]s$/, ""))),
                      ...[...ws].filter(w => /\p{Script=Arabic}/u.test(w) && w.length >= 6)].filter(x => !ents.has(x) && !LIST_STOP.has(x)));
  return { ents, ws, nm };
}
function sameStory(a, b, short){
  let e = 0, w = 0, n = 0;
  a.ents.forEach(x => { if (b.ents.has(x)) e++; });
  a.ws.forEach(x => { if (b.ws.has(x)) w++; });
  a.nm.forEach(x => { if (b.nm.has(x)) n++; });
  return short ? e + n >= 1 || w >= 2 : (e >= 2 && w >= 1) || (w >= 3 && w / Math.min(a.ws.size, b.ws.size) >= 0.4);   // the long ticker: only clear repeats
}
function onePerStory(list, n, short, focus, textOf){
  const kept = [];
  for (const it of list){
    const k = storyKeys(textOf(it), focus);
    if (kept.some(o => sameStory(o.k, k, short))) continue;
    kept.push({ it, k });
    if (kept.length >= n) break;
  }
  return kept.map(o => o.it);
}
const storyText = st => st.t + " " + st.members.map(m => m.t).join(" ");
async function topStories(lang, q, en, ctx){
  if (!Object.hasOwn(NEWS_LANG, lang)) lang = "en";
  // both names in the key: with q alone, one crafted request could fill "Germany" with another country's stories for everyone
  const key = `https://faultlines-cache/top/${lang}/${encodeURIComponent(q.toLowerCase())}/${encodeURIComponent(en)}`;
  const cache = caches.default, hit = await cache.match(key);
  if (hit) return new Response(hit.body, { status: 200, headers: cors({ "Content-Type": "application/json", "X-Faultlines-Cache": "hit" }) });
  const pool = await newsPool(lang, ctx);
  // a country or place: only stories that name it (page language or English, plus capital/leader/"US"-style aliases)
  const focus = focusRegex(q, en);
  const recent = it => !it.d || Date.now() - Date.parse(it.d) < (focus ? 5 : 2) * 864e5;
  const items = pool.items.filter(it => recent(it) && (!focus || focus.test(it.t + " " + it.members.map(m => m.t + " " + (m.x || "")).join(" "))));
  const ranked = scoreStories(items, focus).filter(st => st.political);   // politics only (nothing left: the site falls back to the world's top stories)
  const stories = onePerStory(ranked, 6, true, focus, storyText).map(st => {
    const lead = st.members.find(m => trusted(m.s) && m.img) || st.lead;   // prefer a trusted outlet with a photo
    return { t: lead.t || st.t, u: lead.u, s: lead.s, d: st.d, n: st.n, img: (st.members.find(m => m.img) || {}).img || "",
             also: st.srcs.filter(x => x !== lead.s).slice(0, 6) };
  });
  const body = JSON.stringify({ lang, q, generated: new Date().toISOString(), stories });
  if (stories.length) ctx.waitUntil(cache.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=600" } })));
  return new Response(body, { status: 200, headers: cors({ "Content-Type": "application/json", "X-Faultlines-Cache": "miss" }) });   // an empty list is a normal answer
}

/* how headlines name the major countries besides their official name (capital, leader, "US", "Kremlin" ...) */
const COUNTRY_ALIASES = {
  "United States": ["U\\.S\\.", "US", "USA", "America", "American", "Washington", "White House", "Trump", "Pentagon"],
  "United Kingdom": ["UK", "U\\.K\\.", "Britain", "British", "London", "Downing Street", "Starmer"],
  "Russia": ["Russian", "Kremlin", "Moscow", "Putin"], "China": ["Chinese", "Beijing", "Xi Jinping", "Xi"],
  "Ukraine": ["Ukrainian", "Kyiv", "Zelensky", "Zelenskyy"], "Israel": ["Israeli", "Netanyahu", "IDF", "Jerusalem"],
  "Palestine": ["Palestinian", "Gaza", "West Bank", "Hamas"], "Iran": ["Iranian", "Tehran", "Khamenei", "Pezeshkian"],
  "Germany": ["German", "Berlin", "Merz", "Bundeswehr", "Deutschland", "[Dd]eutsch\\w*", "Bundesregierung", "Bundestag", "Allemagne", "Alemania", "Germania", "tedesc\\w*", "allemand\\w*", "alemán", "alemana"],
  "France": ["French", "Paris", "Macron", "Élysée", "Elysee", "Frankreich", "Francia", "[Ff]ran[cç]ais\\w*", "[Ff]ranzösisch\\w*", "francese?", "francesi", "Parigi", "Quai d'Orsay"],
  "Italy": ["Italian", "Rome", "Meloni", "Italia", "[Ii]talian[oaie]", "Roma", "Mattarella", "Palazzo Chigi", "Farnesina", "Italien", "italienisch\\w*", "Italie", "italien\\w*", "italiano", "italiana"],
  "Spain": ["Spanish", "Madrid", "Sánchez", "España", "[Ee]spañol\\w*", "Moncloa", "Espagne", "espagnol\\w*", "Spanien", "spanisch\\w*", "Spagna", "spagnol\\w*"],
  "Egypt": ["Egyptian", "Cairo", "Sisi", "Suez"], "Türkiye": ["Turkey", "Turkish", "Ankara", "Erdogan", "Erdoğan"],
  "India": ["Indian", "New Delhi", "Delhi", "Modi"], "Pakistan": ["Pakistani", "Islamabad"], "Japan": ["Japanese", "Tokyo"],
  "Saudi Arabia": ["Saudi", "Riyadh"], "North Korea": ["Pyongyang", "Kim Jong Un"], "South Korea": ["Seoul", "South Korean"],
  "Taiwan": ["Taiwanese", "Taipei"], "Syria": ["Syrian", "Damascus"], "Lebanon": ["Lebanese", "Beirut", "Hezbollah"],
  "Yemen": ["Yemeni", "Houthi", "Houthis", "Sanaa"], "Sudan": ["Sudanese", "Khartoum", "RSF"], "Venezuela": ["Venezuelan", "Caracas", "Maduro"],
  "Poland": ["Polish", "Warsaw"], "Iraq": ["Iraqi", "Baghdad"], "Afghanistan": ["Afghan", "Kabul", "Taliban"],
};
function focusRegex(q, en){
  const aliases = Object.hasOwn(COUNTRY_ALIASES, en) ? COUNTRY_ALIASES[en] : null;
  const names = [q, en].filter(Boolean).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).concat(aliases || []);
  return names.length ? new RegExp(`(^|[^\\p{L}])(${names.join("|")})(?![\\p{L}])`, aliases ? "u" : "iu") : null;   // aliases like "US" are case-sensitive
}

/* ------------------------------------------------------------------ news videos
   Trusted news channels' public YouTube feeds (latest ~15 videos each, no key needed). Videos are grouped into
   stories and ranked like the top stories; world videos that match today's biggest stories get a boost. */
const CHANNELS = {
  en: [["Al Jazeera English", "UCNye-wNBqNL5ZzHSJj3l8Bg"], ["Sky News", "UCoMdktPbSTixAyNGwb-UYkQ"], ["DW News", "UCknLrEdhRCp1aegoMqRaCZg"],
       ["France 24 English", "UCQfwfsi5VrQ8yKZ-UWmAEFg"], ["BBC News", "UC16niRr50-MSBwiO3YDb3RA"], ["Reuters", "UChqUTb7kYRX8-EiaN3XFrSQ"],
       ["Associated Press", "UC52X5wxOL_s5yw0dQk7NtgA"], ["CNA", "UC83jt4dlz1Gjl58fzQrrKZg"], ["Guardian News", "UCIRYBXDze5krPDzAEOxFGVA"],
       ["PBS NewsHour", "UC6ZFN9Tx6xh-skXCuRHCDpQ"], ["Channel 4 News", "UCTrQ7HXWRRxr7OsOtodr2_w"], ["euronews", "UCSrZ3UV4jOidv8ppoVuvW9Q"],
       ["CBS News", "UC8p1vwvWtl6T73JiExfWs1g"], ["NBC News", "UCeY0bbntWzzVIaj2z3QigXg"], ["ABC News", "UCBi2mrWuNuyYy4gbM6fU18Q"]],
  fr: [["France 24", "UCCCPCZNChQdGa9EkATeye4g"], ["Euronews", "UCW2QcKZiU8aUGg4yxCIditg"], ["DW News", "UCknLrEdhRCp1aegoMqRaCZg"],
       ["BFMTV", "UCXwDLMDV86ldKoFVc_g8P0g"], ["Le Monde", "UCYpRDnhk5H8h16jpS84uqsA"]],
  es: [["France 24 Español", "UCUdOoVWuWmgo1wByzcsyKDQ"], ["DW Español", "UCT4Jg8h03dD0iN3Pb5L0PMA"]],
  ar: [["Al Jazeera Arabic", "UCfiwzLy-8yKzIbsmZTzxDgw"], ["Sky News Arabia", "UCIJXOvggjKtCagMfxvcCzAA"], ["France 24 Arabic", "UCdTyuXgmJkG_O8_75eqej-w"],
       ["DW Arabic", "UC30ditU5JI16o5NbFsHde_Q"], ["BBC News Arabic", "UCelk6aHijZq-GJBBB9YpReA"], ["Al Arabiya", "UCahpxixMCwoANAftn6IxkTg"]],
  de: [["tagesschau", "UC5NOEUbkLheQcaaRldYW5GA"], ["ZDFheute Nachrichten", "UCeqKIgPQfNInOswGRWt48kQ"], ["DW Deutsch", "UCMIgOXM2JEQ2Pv2d0_PVfcg"],
       ["WELT Nachrichtensender", "UCZMsvbAhhRblVGXmEXW8TSA"], ["phoenix", "UCwyiPnNlT8UABRmGmU0T9jg"], ["ntv Nachrichten", "UCSeil5V81-mEGB1-VNR7YEA"]],
  it: [["euronews (in Italiano)", "UC1mX9vuLOYf8fhaXS_KcDRg"], ["ANSA", "UC7dCZ28JQUZYno7TSlLKNoQ"], ["Il Sole 24 ORE", "UCCuZicOOisRgknWUSQArudg"],
       ["La7", "UCxrPzaf2B_l6NvnmIRp5EKg"]],
};
// 24/7 live news streams per language (the "LIVE TV" button)
const LIVE_TV = { en: "UCNye-wNBqNL5ZzHSJj3l8Bg", fr: "UCCCPCZNChQdGa9EkATeye4g", es: "UCUdOoVWuWmgo1wByzcsyKDQ", ar: "UCfiwzLy-8yKzIbsmZTzxDgw", de: "UCZMsvbAhhRblVGXmEXW8TSA" };
function parseYouTube(xml, channel){
  const out = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)){
    const b = m[1], g = tag => { const r = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return r ? unxml(r[1]) : ""; };
    const id = g("yt:videoId"), t = g("title"), d = new Date(g("published"));
    if (!/^[\w-]{6,20}$/.test(id) || !t || /#shorts?\b/i.test(t)) continue;
    out.push({ t: t.slice(0, 300), d: isNaN(d) ? null : d.toISOString(),
      members: [{ u: `https://www.youtube.com/watch?v=${id}`, t: t.slice(0, 300), s: channel, id, d: isNaN(d) ? null : d.toISOString(), img: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, x: g("media:description").slice(0, 400) }] });
  }
  return out;
}
async function videoPool(lang, ctx){
  const cache = caches.default, ck = new Request(`https://faultlines-cache/vpool/${lang}`);
  const hit = await cache.match(ck);
  if (hit) return hit.json();
  const lists = await Promise.all(CHANNELS[lang].map(([name, id]) => fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`, { cf: { cacheTtl: 300 }, signal: AbortSignal.timeout(5000) })
    .then(r => r.ok ? r.text() : "").then(x => parseYouTube(x, name)).catch(() => [])));
  const pool = { items: lists.flat(), at: Date.now() };
  if (pool.items.length) ctx.waitUntil(cache.put(ck, new Response(JSON.stringify(pool), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=600" } })));
  return pool;
}
async function topVideos(lang, q, en, ctx){
  if (!Object.hasOwn(CHANNELS, lang)) lang = "en";
  const key = `https://faultlines-cache/videos/${lang}/${encodeURIComponent(q.toLowerCase())}/${encodeURIComponent(en)}`;
  const cache = caches.default, hit = await cache.match(key);
  if (hit) return new Response(hit.body, { status: 200, headers: cors({ "Content-Type": "application/json", "X-Faultlines-Cache": "hit" }) });
  const pool = await videoPool(lang, ctx);
  const focus = focusRegex(q, en);
  const recent = it => !it.d || Date.now() - Date.parse(it.d) < (focus ? 7 : 2) * 864e5;
  // which country a video is about: its title only, without the channel's brand ("• FRANCE 24 English" is not about France;
  // descriptions carry boilerplate like "DW is Germany's international broadcaster")
  const unbrand = t => t.replace(/\s*[•|]\s*[^•|]*(france\s*24|dw|euronews|sky news|al jazeera|bbc|cna)[^•|]*$/i, "").replace(/france\s*24|france24|radio france|deutsche welle/gi, " ");
  let items = pool.items.filter(it => recent(it) && (!focus || focus.test(unbrand(it.t))));
  // A video is shown only if its story is confirmed by 2+ independent organisations: other channels, or news outlets
  // reporting the same story (the channel and the same outlet's website count once: "Al Jazeera English" = "Al Jazeera").
  const news = await newsPool(lang, ctx);
  const newsItems = news.items.filter(it => (!it.d || Date.now() - Date.parse(it.d) < (focus ? 5 : 2) * 864e5)
    && (!focus || focus.test(it.t + " " + it.members.map(m => m.t + " " + (m.x || "")).join(" "))));
  const org = s => (s || "").toLowerCase().replace(/\b(english|news|arabic|español|en français|tv|online|world|international)\b/g, "").replace(/[^\p{L}\p{N}]/gu, "");
  const newsStories = scoreStories(newsItems, focus, 1);
  const topWords = scoreStories(newsItems, focus).slice(0, 8).map(st => st.nm);
  const overlap = (tw, st) => { let names = 0, ws = 0; st.nm.forEach(x => tw.has(x) && names++); st.w.forEach(x => tw.has(x) && ws++); return names >= 2 || ws >= 3; };
  const wholeShow = /\bfull (?:episode|broadcast|show)\b|heute journal vom|tagesschau \d|nachrichten vom|journal de \d+h|telegiornale|\bTG\d/i;   // a whole show, not a report on one story
  const ranked = scoreStories(items, focus, 1).filter(st => st.political && !wholeShow.test(st.t)).filter(st => {
    const tw = words(st.t + " " + st.members.map(m => m.t).join(" "));
    const orgs = new Set(st.srcs.map(org));
    newsStories.filter(ns => overlap(tw, ns)).forEach(ns => ns.srcs.forEach(s => orgs.add(org(s))));
    st.confirmedBy = orgs.size;
    return orgs.size >= MIN_SOURCES;
  }).map(st => {
    const tw = words(st.t + " " + st.members.map(m => m.t).join(" "));
    const hot = focus ? 0 : topWords.reduce((a, nms) => { let k = 0; nms.forEach(x => tw.has(x) && k++); return Math.max(a, k); }, 0);
    const format = /\b(replay|highlights|podcast|compilation)\b/i.test(st.t) ? 6 : 0;   // prefer news reports over recordings
    return Object.assign(st, { score: st.score + Math.min(hot, 3) * 4 - format });
  }).sort((a, b) => b.score - a.score);
  const stories = onePerStory(ranked, 5, true, focus, st => st.members.map(m => unbrand(m.t)).join(" ")).map(st => {
    const lead = st.members.slice().sort((a, b) => (b.d || "").localeCompare(a.d || ""))[0];   // newest video on the story
    return { id: lead.id, t: lead.t, s: lead.s, d: lead.d || st.d, n: st.confirmedBy || st.n, also: st.srcs.filter(x => x !== lead.s).slice(0, 4) };
  });
  const body = JSON.stringify({ lang, q, live: LIVE_TV[lang], generated: new Date().toISOString(), videos: stories });
  if (stories.length) ctx.waitUntil(cache.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=600" } })));
  return new Response(body, { status: 200, headers: cors({ "Content-Type": "application/json", "X-Faultlines-Cache": "miss" }) });
}

// the site's addresses, exactly: GitHub Pages, and this Cloudflare Pages project (with its own preview builds,
// <build>.faultlines-1pw.pages.dev). Other Pages projects, even ones named "faultlines-something", are refused.
// (Scripts outside a browser can fake this header; the limits, the prompt check and the security store cover that.)
const ALLOWED_ORIGINS = [/^https:\/\/omarezz0709-gif\.github\.io$/, /^https:\/\/([a-z0-9-]+\.)?faultlines-1pw\.pages\.dev$/];
const allowedOrigin = o => ALLOWED_ORIGINS.some(re => re.test(o || ""));

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    // an unexpected error gets a normal answer, not Cloudflare's bare error page (which the site can't even read)
    let res;
    try { res = await handle(request, env, ctx, origin); }
    catch (e) { console.error(e); res = deny(500, "Something went wrong here. Please try again."); }
    if (!allowedOrigin(origin)) return res;
    // answer with the caller's own address, so both site addresses work
    const out = new Response(res.body, res);
    out.headers.set("Access-Control-Allow-Origin", origin);
    return out;
  },
  // Cron Trigger (Worker → Settings → Triggers): "10 22,23 * * *" = 00:10 Berlin in summer and winter
  async scheduled(event, env, ctx) {
    const berlinHour = +new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date(event.scheduledTime));
    if (berlinHour !== 0) return;   // the other (summer/winter) trigger: not our slot
    ctx.waitUntil(archiveYesterday(env));
  },
};

async function handle(request, env, ctx, origin) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
    if (!allowedOrigin(origin)) return deny(403, "This AI proxy only serves the Faultlines site.");

    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/+/, "");
    const ip = request.headers.get("CF-Connecting-IP") || "?";
    if (!["GET", "HEAD", "POST"].includes(request.method)) return deny(405, "Method not allowed.");
    if (request.method === "POST" && ["live", "top", "videos", "search", "models"].includes(path)) return deny(405, "Method not allowed.");
    // the site's own kinds of request only: nobody can write fake "admin" or "visit" entries into the log
    const sentKind = request.headers.get("X-Faultlines-Kind") || "";
    const kind = /^(ai|pair|country|poi|group|ask|diag|private|facts-[a-z0-9_-]{1,14})$/.test(sentKind) ? sentKind : "ai";

    // --- visit ping (one per browser session; a flood of pings is dropped before anything is stored) ---
    if (path === "hit") {
      if (!(await limitedShared(env, `hit:${ipKey(ip)}`, { max: 10, windowMs: 10 * 60_000 }))) ctx.waitUntil(logEvent(env, request, { kind: "visit", status: 200 }));
      return new Response(null, { status: 204, headers: cors() });
    }

    // --- real-time search for the question bar's ⚡ mode (fair use: 20 searches per visitor per 5 minutes) ---
    if (path === "search") {
      if (await limitedShared(env, `rt:${ipKey(ip)}`, { max: 20, windowMs: 5 * 60_000 })) return deny(429, "Too many searches in a few minutes. Please wait a moment.", { "X-Faultlines-Limit": "visitor" });
      return realtimeSearch((url.searchParams.get("q") || "").slice(0, 300), url.searchParams.get("lang") || "en", ctx);
    }

    // --- live feed: latest world headlines from Google News, cached 10 minutes per language ---
    if (path === "live") return liveFeed(url.searchParams.get("lang") || "en", ctx);

    // --- news videos: the top stories as videos from trusted news channels (world, or one country) ---
    if (path === "videos") return topVideos(url.searchParams.get("lang") || "en", (url.searchParams.get("q") || "").slice(0, 60),
                                            (url.searchParams.get("en") || "").slice(0, 60), ctx);

    // --- top stories: the biggest stories right now (world, or one country), ranked by how widely they're covered ---
    if (path === "top") return topStories(url.searchParams.get("lang") || "en", (url.searchParams.get("q") || "").slice(0, 60),
                                          (url.searchParams.get("en") || "").slice(0, 60), ctx);

    // --- the backup code (secret ADMIN_BACKUP_CODE): unlocks a locked admin login, and opens the private chat.
    //     Counted in the security store: 5 wrong per visitor per hour, 25 from everyone together per hour.
    //     If the store can't be reached, the backup code is refused (fail closed). ---
    const backup = request.headers.get("X-Backup-Code");
    const g = guard(env), ipk = ipKey(ip);
    const closed = () => deny(503, "The login is temporarily unavailable (security store unreachable). Try again later.");
    const checkBackup = async () => {   // null = right; otherwise the refusal to send
      if (!env.ADMIN_BACKUP_CODE) return deny(500, "ADMIN_BACKUP_CODE secret is not set on the Worker.");
      if (!g) return closed();
      try {
        const mineKey = `backupfail:${ipk}`, tooMany = () => deny(429, "Too many wrong backup codes. Try again in an hour.");
        if (!(await g.take(mineKey, BACKUP_LIMIT.max, BACKUP_LIMIT.windowMs))) return tooMany();
        if (!(await g.take("backupfail:all", BACKUP_ALL_LIMIT.max, BACKUP_ALL_LIMIT.windowMs))) { await g.give(mineKey); return tooMany(); }
        if (await sameSecret(backup || "", env.ADMIN_BACKUP_CODE)) {   // the right code doesn't use up a try
          await Promise.all([g.give(mineKey), g.give("backupfail:all")]).catch(() => {});
          return null;
        }
        ctx.waitUntil(logEvent(env, request, { kind: path === "private/verify" ? "private" : "unlock", status: 401 }));
        const left = Math.max(0, BACKUP_LIMIT.max - await g.count(mineKey, BACKUP_LIMIT.windowMs));
        return deny(401, "Wrong backup code.", { "X-Faultlines-Tries": String(left) });
      } catch { return closed(); }
    };
    if (path === "private/verify") {
      const no = await checkBackup(); if (no) return no;
      ctx.waitUntil(logEvent(env, request, { kind: "private", status: 200 }));
      return json(200, { ok: true, pass: await privatePass(env) });   // the pass the private chat's AI requests must carry
    }

    // --- admin: usage log. 5 wrong codes in total (from anyone) lock it for everyone, and 5 per visitor per hour;
    //     only the backup code (sent instead of the admin code) unlocks it, and it opens the logs too.
    //     Everything is decided in the security store, and refused if the store can't be reached. ---
    if (path === "admin/logs" || path === "admin/archive") {
      if (!env.ADMIN_CODE) return deny(500, "ADMIN_CODE secret is not set on the Worker.");
      if (!g) return closed();
      const code = request.headers.get("X-Admin-Code") || "";
      try {
        if (backup) {
          const no = await checkBackup(); if (no) return no;
          if (await g.adminUnlock()) ctx.waitUntil(logEvent(env, request, { kind: "unlock", status: 200 }));
        } else {
          if (!code) return deny(401, "Enter the admin code.");   // no code at all (a bot or a crawler): not counted as a try
          const r = await g.adminAttempt(await sameSecret(code, env.ADMIN_CODE), ipk, ADMIN_MAX_TRIES, ADMIN_IP_LIMIT.max, ADMIN_IP_LIMIT.windowMs);
          if (r.locked) {
            if (r.justLocked) ctx.waitUntil(logEvent(env, request, { kind: "admin", status: 423 }));
            return deny(423, "Locked after 5 wrong codes. Enter the backup code to unlock.", { "X-Faultlines-Locked": "1" });
          }
          if (r.ipBlocked) return deny(429, "Too many wrong codes from here. Try again in an hour.");
          if (!r.ok) {
            ctx.waitUntil(logEvent(env, request, { kind: "admin", status: 401 }));
            const left = ADMIN_MAX_TRIES - r.fails;
            return deny(401, `Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.`, { "X-Faultlines-Tries": String(left) });
          }
        }
      } catch { return closed(); }
      if (path === "admin/archive"){   // ?day=YYYY-MM-DD opens one archived day; without it: the list of archived days
        const day = url.searchParams.get("day") || "";
        if (!day) return json(200, { days: await listArchive(env) }, { "Cache-Control": "no-store" });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return deny(400, "Bad day.");
        const a = await getArchive(env, day);
        return a ? json(200, { day, logs: a.entries || [], saved: a.saved }, { "Cache-Control": "no-store" }) : deny(404, "No archive for that day.");
      }
      const since = Date.now() - 36 * 3600e3;   // the panel shows today (since 00:00 Berlin); a day and a half covers it
      return json(200, { logs: await readLogs(env, since), generated: new Date().toISOString(), archive: (await listArchive(env)).slice(0, 60) }, { "Cache-Control": "no-store" });
    }

    // --- generate with automatic fallback: Gemini keys/models -> Groq -> Cloudflare Workers AI ---
    if (request.method === "POST" && path === "models/auto:streamGenerateContent") {
      return answerAuto(request, env, ctx, ip, kind);
    }

    if (!env.GEMINI_API_KEY) return deny(500, "The GEMINI_API_KEY secret is not set on this Worker.");

    // --- list models ---
    if (request.method === "GET" && path === "models") {
      const cache = caches.default;
      const ck = new Request("https://faultlines-cache/models");
      const hit = await cache.match(ck);
      if (hit) return new Response(hit.body, { status: 200, headers: cors({ "Content-Type": "application/json" }) });
      const r = await fetch(`${GOOGLE}/models?pageSize=200`, { headers: { "x-goog-api-key": env.GEMINI_API_KEY } });
      const body = await r.text();
      if (r.ok) ctx.waitUntil(cache.put(ck, new Response(body, { headers: { "Cache-Control": "max-age=3600" } })));
      return new Response(body, { status: r.status, headers: cors({ "Content-Type": "application/json" }) });
    }

    // (the old direct route to a single Gemini model is gone: every AI request goes through models/auto above, which
    //  applies the prompt check, the private-chat pass and the shared limits)
    return deny(404, "Unsupported request.");
}


/* ------------------------------------------------------------------ the security store
   A Durable Object with its own SQLite database (free plan): ONE instance for the whole site, so the admin lock,
   the attempt/request counters and the usage log are the same for every Cloudflare location and never reset.
   The Worker calls these methods directly (RPC). Old rows are cleaned up every 10 minutes. */
export class Guard extends DurableObject {
  constructor(ctx, env){
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS hits (k TEXT, t INTEGER)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS hits_kt ON hits (k, t)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS log (t INTEGER, j TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS log_t ON log (t)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS archive (day TEXT PRIMARY KEY, saved TEXT, n INTEGER, visits INTEGER, j TEXT)");
    this.pruned = 0;
  }
  prune(){
    const now = Date.now();
    if (now - this.pruned < 10 * 60e3) return;
    this.pruned = now;
    this.sql.exec("DELETE FROM hits WHERE t < ?", now - 26 * 3600e3);
    this.sql.exec("DELETE FROM log WHERE t < ?", now - LOG_KEEP_MS);
    this.sql.exec("DELETE FROM archive WHERE day < ?", new Date(now - ARCHIVE_KEEP_DAYS * 86400e3).toISOString().slice(0, 10));
  }
  // counters: how many times a key was counted in the window; take() counts one more if still under the limit, give() undoes it
  give(key){ this.sql.exec("DELETE FROM hits WHERE rowid = (SELECT rowid FROM hits WHERE k = ? ORDER BY t DESC LIMIT 1)", key); }
  count(key, windowMs){ return this.sql.exec("SELECT COUNT(*) AS n FROM hits WHERE k = ? AND t > ?", key, Date.now() - windowMs).one().n; }
  take(key, max, windowMs){
    this.prune();
    if (this.count(key, windowMs) >= max) return false;
    this.sql.exec("INSERT INTO hits (k, t) VALUES (?, ?)", key, Date.now());
    return true;
  }
  getState(k, dflt){ const r = this.sql.exec("SELECT v FROM state WHERE k = ?", k).toArray()[0]; return r ? JSON.parse(r.v) : dflt; }
  setState(k, v){ this.sql.exec("INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v)); }
  // one admin login attempt, decided in one step (no race between two attempts):
  // locked for everyone after maxTries wrong codes; a visitor with ipMax wrong codes in the window is refused
  // even with the right code (so blocked visitors can't keep testing codes)
  adminAttempt(ok, ipk, maxTries, ipMax, ipWindowMs){
    const s = this.getState("admin", { fails: 0, locked: false });
    if (s.locked) return { locked: true, fails: s.fails };
    if (this.count(`adminfail:${ipk}`, ipWindowMs) >= ipMax) return { ipBlocked: true, fails: s.fails };
    if (ok) { if (s.fails) this.setState("admin", { fails: 0, locked: false }); return { ok: true, fails: 0 }; }
    this.sql.exec("INSERT INTO hits (k, t) VALUES (?, ?)", `adminfail:${ipk}`, Date.now());
    const fails = (s.fails || 0) + 1, locked = fails >= maxTries;
    this.setState("admin", { fails, locked, at: new Date().toISOString() });
    return locked ? { locked: true, justLocked: true, fails } : { ok: false, fails };
  }
  // models that are used up or busy, shared by every Worker copy: {slot: until}
  modelSkips(){ const s = this.getState("modelskips", {}), now = Date.now(); for (const k in s) if (s[k] < now) delete s[k]; return s; }
  setModelSkip(slot, until){
    const s = this.getState("modelskips", {}), now = Date.now();
    s[slot] = Math.max(s[slot] || 0, until);
    for (const k in s) if (s[k] < now) delete s[k];
    this.setState("modelskips", s);
  }
  adminUnlock(){
    const s = this.getState("admin", { fails: 0, locked: false });
    if (!s.locked && !s.fails) return false;
    this.setState("admin", { fails: 0, locked: false });
    return true;
  }
  // usage log
  log(meta){ this.prune(); this.sql.exec("INSERT INTO log (t, j) VALUES (?, ?)", meta.t, JSON.stringify(meta)); }
  logs(since){ return this.sql.exec("SELECT j FROM log WHERE t >= ? ORDER BY t DESC LIMIT 20000", since || 0).toArray().map(r => JSON.parse(r.j)); }
  // archived days (never replaced by a smaller copy)
  archive(day, entries, visits){
    const old = this.sql.exec("SELECT n FROM archive WHERE day = ?", day).toArray()[0];
    if (old && old.n >= entries.length) return `${day}: kept existing archive (${old.n})`;
    this.sql.exec("INSERT INTO archive (day, saved, n, visits, j) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET saved = excluded.saved, n = excluded.n, visits = excluded.visits, j = excluded.j",
      day, new Date().toISOString(), entries.length, visits, JSON.stringify(entries));
    return `${day}: archived ${entries.length}`;
  }
  archiveList(){ return this.sql.exec("SELECT day, n, visits FROM archive ORDER BY day DESC").toArray().map(r => ({ day: r.day, n: r.n, visits: r.visits })); }
  archiveGet(day){ const r = this.sql.exec("SELECT day, saved, j FROM archive WHERE day = ?", day).toArray()[0]; return r ? { day: r.day, saved: r.saved, entries: JSON.parse(r.j) } : null; }
}
