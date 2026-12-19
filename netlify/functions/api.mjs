// src/nf.ts
import { getStore } from "@netlify/blobs";

// src/availability.ts
function canPay(s, i) {
  if (i === 2) return /^data:image\/(png|jpeg|webp);base64,/.test(qrImage(s) || "");
  return !!(s?.owner?.trim() && s?.["bank" + i]?.trim() && /^[0-9]{6,20}$/.test((s?.["num" + i] || "").replace(/[ -]/g, "")));
}
function qrImage(s) {
  return s?.qrMode === "banner" ? s.banner : s?.qrMode === "image" ? s.maeQR : "";
}

// src/core.ts
async function serve(request, env) {
  const key = env.ADMIN_KEY;
  const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
  async function authorized(req) {
    const input = req.headers.get("x-key") || "";
    const digest = async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
    const [a, b] = await Promise.all([digest(input), digest(key)]);
    return a.reduce((v, x, i) => v | x ^ b[i], 0) === 0;
  }
  const valid = (id) => /^\d{13}-[a-f0-9-]{36}$/.test(id);
  async function read(k) {
    return (await env.BUCKET.get(k))?.json();
  }
  async function GET(req) {
    const q = new URL(req.url).searchParams, id = q.get("id") || "", b = env.BUCKET;
    if (valid(id)) {
      if (q.has("image")) {
        if (!await authorized(req)) return reply({}, 403);
        const pic = await b.get("slip/" + id);
        return new Response(pic?.body, { headers: { "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });
      }
      return reply(await read("orders/" + id) ?? null);
    }
    if (q.has("list")) {
      if (!await authorized(req)) return reply({}, 403);
      const result = await b.list({ prefix: "orders/", limit: 15, cursor: q.get("cursor") || void 0 });
      return reply({ items: await Promise.all(result.objects.map((o) => read(o.key))), cursor: result.truncated ? result.cursor : "" });
    }
    return reply(await read("settings") || {});
  }
  async function POST(req) {
    const b = env.BUCKET;
    if (!req.headers.get("content-type")?.startsWith("application/json") || Number(req.headers.get("content-length")) > 45e5) return reply({}, 400);
    const data = await req.json().catch(() => null);
    if (!data) return reply({}, 400);
    if (data.action === "upload") {
      const { pic, amount, detail, channel, version } = data;
      const settings = await read("settings");
      if (!canPay(settings, channel) || settings.version !== version) return reply({}, 409);
      if (typeof pic !== "string" || !pic.startsWith("data:image/jpeg;base64,/9j/") || pic.length > 36e5 || !Number.isFinite(amount) || amount <= 0 || Number(amount.toFixed(2)) !== amount || amount > 99999999 || typeof detail !== "string" || detail.length > 160 || ![0, 1, 2].includes(channel)) return reply({}, 400);
      const time = Date.now(), id = 9999999999999 - time + "-" + crypto.randomUUID();
      const row = { id, time, amount, detail, channel, bank: channel === 2 ? "\u0E41\u0E21\u0E48\u0E21\u0E13\u0E35 \u2022 QR Code" : settings?.["bank" + channel] || ["\u0E18\u0E19\u0E32\u0E04\u0E32\u0E23", "\u0E1E\u0E23\u0E49\u0E2D\u0E21\u0E40\u0E1E\u0E22\u0E4C"][channel], shop: settings?.name || "Lunelle", status: 0, demo: false, accountEnd: channel === 2 ? "" : settings["num" + channel].replace(/[ -]/g, "").slice(-4) };
      let bytes;
      try {
        bytes = Uint8Array.from(atob(pic.split(",")[1]), (v) => v.charCodeAt(0));
      } catch {
        return reply({}, 400);
      }
      if (bytes.length < 100 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return reply({}, 400);
      const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) => n.toString(16).padStart(2, "0")).join("");
      const lock = "hash/" + fingerprint;
      if (!await b.put(lock, id, { onlyIf: { etagDoesNotMatch: "*" } })) return reply({}, 422);
      try {
        await b.put("slip/" + id, bytes);
        await b.put("orders/" + id, JSON.stringify(row));
      } catch {
        await b.delete([lock, "slip/" + id]);
        return reply({}, 503);
      }
      return reply(row);
    }
    if (!await authorized(req)) return reply({}, 403);
    if (data.action === "save") {
      const s = data.settings;
      if (!s.name?.trim() || JSON.stringify(s).length > 35e5 || s.contact && !/^https:\/\//i.test(s.contact)) return reply({}, 400);
      for (const i of [0, 1]) {
        s["num" + i] = (s["num" + i] || "").trim();
        if (s["num" + i] && !canPay(s, i)) return reply({}, 400);
      }
      if (s.qrMode && s.qrMode !== "off" && !canPay(s, 2)) return reply({}, 400);
      s.version = Date.now();
      await b.put("settings", JSON.stringify(s));
      return reply(s);
    }
    if (valid(data.id) && [1, 2].includes(data.status)) {
      const k = "orders/" + data.id, entry = await b.get(k), row = await entry?.json();
      if (!row || row.demo || row.status || data.status === 1 && !(row.amount > 0)) return reply({}, 400);
      row.status = data.status;
      if (!await b.put(k, JSON.stringify(row), { onlyIf: { etagMatches: entry.etag } })) return reply({}, 409);
      return reply(row);
    }
    return reply({}, 400);
  }
  if (!env.BUCKET || !key || !/^[!-~]{12,128}$/.test(key)) return reply({ setup: true }, 503);
  try {
    if (request.method === "GET") return await GET(request);
    if (request.method === "POST") return await POST(request);
    return reply({}, 405);
  } catch {
    return reply({}, 500);
  }
}

// src/nf.ts
export const config = { path: "/api" };
async function handler(req) {
  const storage = getStore({ name: "lunelle-v1", consistency: "strong" });
  const BUCKET = {
    async get(key) {
      const img = key.startsWith("slip/");
      const val = await storage.getWithMetadata(key, { type: img ? "arrayBuffer" : "json" });
      return val ? { body: val.data, etag: val.etag, json: async () => val.data } : null;
    },
    async put(k, data, opts) {
      const condition = opts?.onlyIf;
      const settings = condition?.etagMatches ? { onlyIfMatch: condition.etagMatches } : condition ? { onlyIfNew: true } : {};
      const r = await storage.set(k, typeof data === "string" ? data : data.buffer, settings);
      return r.modified ? r : null;
    },
    async delete(keys) {
      await Promise.all(keys.map((k) => storage.delete(k)));
    },
    async list({ prefix, limit, cursor }) {
      const { blobs } = await storage.list({ prefix });
      const list = blobs.filter((o) => !cursor || o.key > cursor).sort((a, b) => a.key < b.key ? -1 : 1);
      const objects = list.slice(0, limit);
      return { objects, truncated: list.length > limit, cursor: objects.at(-1)?.key };
    }
  };
  return serve(req, { BUCKET, ADMIN_KEY: process.env.ADMIN_KEY });
}
export {
  handler as default
};
