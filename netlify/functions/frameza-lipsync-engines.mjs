import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

const reply = (statusCode, data) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(data)
});

async function verifyUser(event) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = event.headers || {};
  const auth = headers.authorization || headers.Authorization;
  const publicApiKey = headers.apikey || headers.Apikey ||
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Supabase server configuration is missing.");
  if (!auth?.startsWith("Bearer ")) return null;
  if (!publicApiKey) throw new Error("Supabase public API key is missing from the lip-sync request or Netlify environment.");
  const response = await fetch(url + "/auth/v1/user", {
    headers: { apikey: publicApiKey, Authorization: auth }
  });
  if (!response.ok) return null;
  const user = await response.json().catch(() => null);
  return user?.id || null;
}

function tokenFor(userId, engine, taskId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId, engine, taskId, exp: Math.floor(Date.now() / 1000) + 86400
  })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload).digest("base64url");
  return payload + "." + signature;
}

function readToken(token, userId) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, supplied] = parts;
  const expected = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY).update(payload).digest();
  const actual = Buffer.from(supplied, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (value.sub !== userId || !["wavespeed", "poyo", "kie"].includes(value.engine) ||
        typeof value.taskId !== "string" || !value.taskId ||
        !Number.isInteger(value.exp) || value.exp <= Math.floor(Date.now() / 1000)) return null;
    return value;
  } catch { return null; }
}


async function storageUploadToken(path) {
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!key) throw new Error("Supabase Storage secret key is missing. Check SUPABASE_SECRET_KEY in Netlify.");
  const response = await fetch(process.env.SUPABASE_URL + "/storage/v1/object/upload/sign/frameza-motion-inputs/" + path.split("/").map(encodeURIComponent).join("/"), {
    method: "POST", headers: { apikey: key, "Content-Type": "application/json" }, body: JSON.stringify({ upsert: false })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.token) throw new Error("Could not prepare a private upload (HTTP " + response.status + ").");
  return data.token;
}
async function storageReadUrl(path) {
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!key) throw new Error("Supabase Storage secret key is missing. Check SUPABASE_SECRET_KEY in Netlify.");
  const response = await fetch(process.env.SUPABASE_URL + "/storage/v1/object/sign/frameza-motion-inputs/" + path.split("/").map(encodeURIComponent).join("/"), {
    method: "POST", headers: { apikey: key, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 3600 })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.signedURL) throw new Error("Could not create a temporary private media link.");
  return data.signedURL.startsWith("http") ? data.signedURL : process.env.SUPABASE_URL + "/storage/v1" + data.signedURL;
}

function providerMessage(data, fallback) {
  const nested = data?.error;
  const message = data?.message || data?.msg ||
    (typeof nested === "string" ? nested : nested?.message) ||
    data?.data?.message || data?.data?.error;
  const code = data?.code ?? data?.status_code;
  return (message ? String(message) : fallback) + (code != null ? " (provider code " + code + ")" : "");
}

async function providerJson(url, key, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error("The lip-sync provider returned an unreadable response (HTTP " + response.status + ")."); }
  if (!response.ok) throw new Error(providerMessage(data, "Provider request failed (HTTP " + response.status + ")."));
  return data;
}

function signedInputUrl(value) {
  if (typeof value !== "string" || value.length > 3000) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname === "qfppszrjwrnzqtihtclt.supabase.co" &&
      u.pathname.startsWith("/storage/v1/object/sign/frameza-motion-inputs/");
  } catch { return false; }
}

export const handler = async (event) => {
  if (!["POST", "GET"].includes(event.httpMethod)) return reply(405, { error: "Only GET and POST are supported." });
  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before generating AI lip-sync." });

    if (event.httpMethod === "POST") {
      if (Buffer.byteLength(event.body || "", "utf8") > 20000) return reply(413, { error: "Lip-sync request is too large." });
      let body;
      try { body = JSON.parse(event.body || "{}"); } catch { return reply(400, { error: "Invalid request." }); }
      if (body.action === "prepare-upload") {
        const fileName = typeof body.fileName === "string" ? body.fileName : "";
        const ext = (fileName.split(".").pop() || "").toLowerCase();
        const kind = body.kind === "audio" ? "audio" : "image";
        const allowed = kind === "image" ? ["png", "jpg", "jpeg", "webp"] : ["mp3", "wav", "m4a", "aac", "ogg", "webm", "flac"];
        if (!allowed.includes(ext)) return reply(400, { error: "Unsupported " + kind + " file format." });
        const path = userId + "/lipsync/" + randomUUID() + "." + ext;
        return reply(200, { path, uploadToken: await storageUploadToken(path) });
      }
      if (body.action === "sign-url") {
        const path = typeof body.path === "string" ? body.path : "";
        if (!path.startsWith(userId + "/lipsync/") || path.includes("..") || path.length > 500) return reply(403, { error: "This media file does not belong to your account." });
        return reply(200, { signedUrl: await storageReadUrl(path) });
      }
      const { engine, imageUrl, audioUrl, prompt = "", resolution = "720p" } = body;
      if (!["wavespeed", "poyo", "kie"].includes(engine)) return reply(400, { error: "Choose a supported lip-sync engine." });
      if (!signedInputUrl(imageUrl) || !signedInputUrl(audioUrl)) return reply(400, { error: "Upload your character image and audio again before generating." });
      if (typeof prompt !== "string" || prompt.length > 1500) return reply(400, { error: "The animation prompt is too long." });

      let data, taskId;
      if (engine === "wavespeed") {
        const key = process.env.WAVESPEED_API_KEY;
        if (!key) return reply(503, { error: "WaveSpeed is not connected. Check WAVESPEED_API_KEY in Netlify Deploy Preview." });
        data = await providerJson("https://api.wavespeed.ai/api/v3/wavespeed-ai/infinitetalk-fast", key, {
          method: "POST", body: JSON.stringify({ image: imageUrl, audio: audioUrl, ...(prompt ? { prompt } : {}) })
        });
        taskId = data.data?.id || data.id;
      } else if (engine === "poyo") {
        const key = process.env.POYO_API_KEY;
        if (!key) return reply(503, { error: "OmniHuman is not connected. Check POYO_API_KEY in Netlify Deploy Preview." });
        data = await providerJson("https://api.poyo.ai/api/generate/submit", key, {
          method: "POST", body: JSON.stringify({ model: "omnihuman-2.0", input: { image_urls: [imageUrl], audio_url: audioUrl, ...(prompt ? { prompt } : {}) } })
        });
        if (data.code != null && Number(data.code) !== 200) throw new Error(providerMessage(data, "OmniHuman rejected the request."));
        taskId = data.data?.task_id;
      } else {
        const key = process.env.KIE_API_KEY;
        if (!key) return reply(503, { error: "LongCat is not connected. Check KIE_API_KEY in Netlify Deploy Preview." });
        data = await providerJson("https://api.kie.ai/api/v1/jobs/createTask", key, {
          method: "POST", body: JSON.stringify({ model: "longcat/avatar-1-6", input: { image_url: imageUrl, audio_url: audioUrl, ...(prompt ? { prompt } : {}), resolution: resolution === "480p" ? "480p" : "720p" } })
        });
        if (data.code != null && Number(data.code) !== 200) throw new Error(providerMessage(data, "LongCat rejected the request."));
        taskId = data.data?.taskId;
      }
      if (!taskId) throw new Error("The provider did not return a task ID. Check the provider dashboard before submitting again.");
      return reply(200, { job_token: tokenFor(userId, engine, taskId), engine, status: "queued" });
    }

    const job = readToken(event.queryStringParameters?.job_token, userId);
    if (!job) return reply(403, { error: "This lip-sync job token is invalid or expired." });
    let data, status = "processing", videoUrl = "", error = "";
    if (job.engine === "wavespeed") {
      const key = process.env.WAVESPEED_API_KEY;
      if (!key) return reply(503, { error: "WaveSpeed API key is missing." });
      data = await providerJson("https://api.wavespeed.ai/api/v3/predictions/" + encodeURIComponent(job.taskId) + "/result", key);
      const result = data.data || data;
      status = result.status === "completed" ? "completed" : ["failed", "cancelled", "timeout", "deleted"].includes(result.status) ? "failed" : "processing";
      videoUrl = Array.isArray(result.outputs) ? result.outputs.find(x => typeof x === "string" && x.startsWith("https://")) || "" : "";
      error = result.error || "";
    } else if (job.engine === "poyo") {
      const key = process.env.POYO_API_KEY;
      if (!key) return reply(503, { error: "OmniHuman API key is missing." });
      data = await providerJson("https://api.poyo.ai/api/generate/status/" + encodeURIComponent(job.taskId), key);
      const result = data.data || {};
      status = result.status === "finished" ? "completed" : result.status === "failed" ? "failed" : "processing";
      videoUrl = result.files?.find(x => x.file_url)?.file_url || "";
      error = result.error || "";
    } else {
      const key = process.env.KIE_API_KEY;
      if (!key) return reply(503, { error: "LongCat API key is missing." });
      data = await providerJson("https://api.kie.ai/api/v1/jobs/recordInfo?taskId=" + encodeURIComponent(job.taskId), key);
      if (data.code && data.code !== 200) throw new Error(data.msg || "Could not check LongCat job status.");
      const result = data.data || {};
      status = result.state === "success" ? "completed" : result.state === "fail" ? "failed" : "processing";
      try { videoUrl = JSON.parse(result.resultJson || "{}").resultUrls?.[0] || ""; } catch {}
      error = result.failMsg || "";
    }
    if (status === "completed" && !videoUrl) return reply(502, { error: "The provider marked the job complete but did not return a video URL." });
    return reply(200, { status, video_url: videoUrl, error: error ? String(error).slice(0, 400) : "" });
  } catch (error) {
    return reply(502, { error: String(error?.message || "Lip-sync request failed.").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 500) });
  }
};
