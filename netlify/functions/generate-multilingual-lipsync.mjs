import { createHmac, timingSafeEqual } from "node:crypto";

const BASE_URL = "https://api.sync.so";

const reply = (statusCode, data) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(data)
});

async function verifyUser(event) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const auth = event.headers?.authorization || event.headers?.Authorization;
  if (!supabaseUrl || !serviceKey) throw new Error("Supabase server configuration is missing.");
  if (!auth?.startsWith("Bearer ")) return null;
  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: serviceKey, Authorization: auth }
  });
  if (!response.ok) return null;
  const user = await response.json().catch(() => null);
  return user?.id || null;
}

function signJobToken(userId, jobId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId, jobId, exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60
  })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload).digest("base64url");
  return payload + "." + signature;
}

function verifyJobToken(token, userId) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, supplied] = parts;
  const expected = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY).update(payload).digest();
  const actual = Buffer.from(supplied, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.sub !== userId || typeof data.jobId !== "string" || !data.jobId ||
        !Number.isInteger(data.exp) || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data.jobId;
  } catch { return null; }
}

async function syncRequest(path, apiKey, options = {}) {
  const response = await fetch(BASE_URL + path, {
    ...options,
    headers: { "x-api-key": apiKey, ...(options.headers || {}) }
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error("Lip-sync service returned an unreadable response (HTTP " + response.status + ")."); }
  if (!response.ok) {
    const message = data.message || data.error?.message || data.error || "Lip-sync request failed (HTTP " + response.status + ").";
    throw new Error(typeof message === "string" ? message : "Lip-sync request failed.");
  }
  return data;
}

function decodeDataUrl(value, allowed, maxBytes, label) {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 1.4) + 200) {
    throw new Error(label + " is missing or too large.");
  }
  const match = value.match(/^data:(image\/(?:png|jpeg|webp)|video\/mp4|audio\/(?:wav|mpeg|mp3));base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match || !allowed.includes(match[1].toLowerCase())) {
    throw new Error(label + " has an unsupported file format.");
  }
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > maxBytes) throw new Error(label + " exceeds the upload size limit.");
  return { buffer, mime: match[1].toLowerCase() };
}

async function uploadAsset(apiKey, file, type, name) {
  const extension = file.mime.split("/")[1].replace("jpeg", "jpg").replace("mpeg", "mp3");
  const fileName = name + "." + extension;
  const presign = await syncRequest("/v2/assets/upload", apiKey, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName, contentType: file.mime, size: file.buffer.length })
  });
  if (!presign.uploadUrl || !presign.url) throw new Error("Lip-sync service did not provide an upload destination.");
  const uploaded = await fetch(presign.uploadUrl, {
    method: "PUT", headers: { "Content-Type": file.mime }, body: file.buffer
  });
  if (!uploaded.ok) throw new Error("Could not upload media to the lip-sync service (HTTP " + uploaded.status + ").");
  const registered = await syncRequest("/v2/assets", apiKey, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: presign.url, type, name })
  });
  if (!registered.id) throw new Error("Lip-sync service did not register the uploaded media.");
  return registered.id;
}

function safeError(error) {
  return String(error?.message || "Unknown lip-sync error.")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(api[_ -]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 500);
}

export const handler = async (event) => {
  if (!["GET", "POST"].includes(event.httpMethod)) return reply(405, { error: "Only GET and POST requests are allowed." });
  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before using character lip-sync." });
    const apiKey = process.env.SYNC_API_KEY;
    if (!apiKey) return reply(503, { error: "The lip-sync engine is not connected yet. Add SYNC_API_KEY to the preview site's Netlify environment variables." });

    if (event.httpMethod === "POST") {
      if (Buffer.byteLength(event.body || "", "utf8") > 5_500_000) return reply(413, { error: "The image/video and voice upload is too large. Use smaller files." });
      let body;
      try { body = JSON.parse(event.body || "{}"); } catch { return reply(400, { error: "Invalid lip-sync request." }); }
      let source, audio;
      try {
        source = decodeDataUrl(body.sourceData, ["image/png", "image/jpeg", "image/webp", "video/mp4"], 2_500_000, "Character image/video");
        audio = decodeDataUrl(body.audioData, ["audio/wav", "audio/mpeg", "audio/mp3"], 1_500_000, "Generated dialogue audio");
      } catch (error) { return reply(400, { error: error.message }); }

      const sourceType = source.mime.startsWith("image/") ? "IMAGE" : "VIDEO";
      if (sourceType === "IMAGE" && source.mime !== "image/png" && source.mime !== "image/jpeg" && source.mime !== "image/webp") {
        return reply(400, { error: "Use a PNG, JPG or WebP character image." });
      }
      const [sourceAssetId, audioAssetId] = await Promise.all([
        uploadAsset(apiKey, source, sourceType, "kingsley-character-source"),
        uploadAsset(apiKey, audio, "AUDIO", "kingsley-character-dialogue")
      ]);
      const input = [
        sourceType === "IMAGE" ? { type: "image", assetId: sourceAssetId } : { type: "video", assetId: sourceAssetId },
        { type: "audio", assetId: audioAssetId }
      ];
      const created = await syncRequest("/v2/generate", apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "sync-3",
          input,
          options: { sync_mode: "cut_off" }
        })
      });
      const jobId = created.id;
      if (typeof jobId !== "string" || !jobId.trim()) return reply(502, { error: "Lip-sync service did not return a valid job ID." });
      return reply(202, { lip_sync_id: signJobToken(userId, jobId), status: created.status || "PENDING" });
    }

    const jobId = verifyJobToken(event.queryStringParameters?.lip_sync_id, userId);
    if (!jobId) return reply(403, { error: "This lip-sync task is invalid, expired or belongs to another account." });
    const job = await syncRequest("/v2/generate/" + encodeURIComponent(jobId), apiKey);
    const status = String(job.status || "PENDING").toUpperCase();
    return reply(200, {
      status,
      video_url: status === "COMPLETED" && typeof job.outputUrl === "string" ? job.outputUrl : "",
      error: ["FAILED", "REJECTED", "NO_OP"].includes(status)
        ? (job.error?.message || job.error || "The lip-sync service could not animate this character.")
        : null
    });
  } catch (error) {
    const details = safeError(error);
    console.error("Multilingual lip-sync function error:", details);
    return reply(502, { error: "The character lip-sync request failed.", details });
  }
};
