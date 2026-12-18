import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

const MODEL = "agnes-video-2.5-flash";
const DEFAULT_BASE_URL = "https://apihub.agnes-ai.com";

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

function signJobToken(userId, providerId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId, providerId, exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60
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
  const expected = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload).digest();
  const actual = Buffer.from(supplied, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.sub !== userId || typeof data.providerId !== "string" ||
        !data.providerId || !Number.isInteger(data.exp) ||
        data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data.providerId;
  } catch { return null; }
}

async function agnesRequest(url, apiKey, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${apiKey}`, ...(options.headers || {}) }
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error("Agnes returned an unreadable response (HTTP " + response.status + ")."); }
  if (!response.ok) {
    const providerError = data.error?.message ||
      (typeof data.error === "string" ? data.error : "") ||
      (typeof data.message === "string" ? data.message : "");
    throw new Error(providerError || ("Agnes request failed (HTTP " + response.status + ")."));
  }
  return data;
}

export const handler = async (event) => {
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return reply(405, { error: "Only GET and POST requests are allowed." });
  }

  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before generating or checking a video." });

    // Safe authenticated health check: never contacts Agnes or creates a video job.
    if (event.httpMethod === "GET" && event.queryStringParameters?.auth_check === "1") {
      return reply(200, { ok: true, authenticated: true, agnes_configured: Boolean(process.env.AGNES_API_KEY) });
    }

    // Explicit, low-cost provider authentication test. Uses chat only; never creates a video job.
    if (event.httpMethod === "POST") {
      let body;
      try { body = JSON.parse(event.body || "{}"); }
      catch { return reply(400, { error: "Invalid request body." }); }
      if (body.action === "test_agnes") {
        const testKey = process.env.AGNES_API_KEY;
        if (!testKey) return reply(500, { error: "Agnes API key is missing from Netlify." });
        const testBaseUrl = (process.env.AGNES_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
        try {
          const result = await agnesRequest(testBaseUrl + "/v1/chat/completions", testKey, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "agnes-2.5-flash",
              messages: [{ role: "user", content: "Reply with one short sentence confirming the Agnes AI API works." }]
            })
          });
          const message = result.choices?.[0]?.message?.content;
          if (typeof message !== "string" || !message.trim()) {
            return reply(502, { error: "Agnes responded, but the test reply was empty." });
          }
          return reply(200, { ok: true, provider: "Agnes AI", message: message.trim().slice(0, 300) });
        } catch (error) {
          console.error("Agnes API test failed:", error);
          return reply(502, { error: error.message || "Agnes API test failed." });
        }
      }
    }

    const apiKey = process.env.AGNES_API_KEY;
    if (!apiKey) return reply(500, { error: "Agnes API key is missing from Netlify." });
    const baseUrl = (process.env.AGNES_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");

    if (event.httpMethod === "POST") {
      if (Buffer.byteLength(event.body || "", "utf8") > 5_000_000) {
        return reply(413, { error: "Video request is too large." });
      }
      let body;
      try { body = JSON.parse(event.body || "{}"); }
      catch { return reply(400, { error: "Invalid request body." }); }

      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const duration = Number(body.duration);
      const ratio = body.aspectRatio || "16:9";
      const mode = body.mode === "image" ? "image" : "text";
      if (prompt.length < 5 || prompt.length > 5000) {
        return reply(400, { error: "Video description must be between 5 and 5,000 characters." });
      }
      if (!Number.isInteger(duration) || duration < 4 || duration > 12) {
        return reply(400, { error: "Agnes supports video durations from 4 to 12 seconds." });
      }
      if (mode === "text" && !["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(ratio)) {
        return reply(400, { error: "Unsupported video aspect ratio." });
      }
      if (mode === "image" && (typeof body.imageData !== "string" ||
          !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(body.imageData) ||
          body.imageData.length > 4_500_000)) {
        return reply(400, { error: "Please upload a valid PNG, JPG or WebP reference image under 3 MB." });
      }

      const fullPrompt = prompt +
        (body.style ? "\\nVisual style: " + String(body.style).slice(0, 80) : "") +
        (body.negativePrompt ? "\\nAvoid: " + String(body.negativePrompt).slice(0, 500) : "");
      const requestBody = {
        model: MODEL, prompt: fullPrompt, mode: mode === "image" ? "keyframe" : "text",
        seconds: String(duration), size: body.quality === "1080P" ? "1080P" : "720P", n: 1
      };
      if (mode === "text") requestBody.aspect_ratio = ratio;
      else requestBody.first_frame = body.imageData;
      const created = await agnesRequest(baseUrl + "/v1/videos", apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      });
      const providerId = created.video_id || created.id || created.task_id;
      if ((typeof providerId !== "string" && typeof providerId !== "number") ||
          !String(providerId).trim() || String(providerId).length > 200) {
        return reply(502, { error: "Agnes did not return a valid video job ID." });
      }
      return reply(200, {
        video_id: signJobToken(userId, String(providerId)),
        status: typeof created.status === "string" ? created.status : "queued"
      });
    }

    const token = event.queryStringParameters?.video_id;
    const providerId = verifyJobToken(token, userId);
    if (!providerId) return reply(403, { error: "This video job link is invalid, expired, or belongs to another account." });

    const query = new URLSearchParams({ video_id: providerId, model_name: MODEL });
    const result = await agnesRequest(baseUrl + "/agnesapi?" + query.toString(), apiKey);
    const status = typeof result.status === "string" ? result.status : "processing";
    let videoUrl = "";
    try {
      const parsed = new URL(result.url || result.video_url || result.video?.url || "");
      if (parsed.protocol === "https:") videoUrl = parsed.href;
    } catch {}
    const progress = Number(result.progress);
    return reply(200, {
      status,
      progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : 0,
      video_url: videoUrl,
      error: ["failed", "error", "cancelled"].includes(status.toLowerCase())
        ? "Agnes could not complete this video. Please try again." : null
    });
  } catch (error) {
    const rawMessage = typeof error?.message === "string" ? error.message : "Unknown provider error.";
    const safeDetails = rawMessage
      .replace(/Bearer\\s+\\S+/gi, "Bearer [redacted]")
      .replace(/(api[_ -]?key|token|secret)\\s*[:=]\\s*[^\\s,;]+/gi, "$1=[redacted]")
      .slice(0, 500);
    console.error("Video function error:", safeDetails);
    return reply(502, {
      error: "Video generation failed.",
      details: safeDetails
    });
  }
};
