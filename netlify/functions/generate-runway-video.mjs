import { createHmac, timingSafeEqual } from "node:crypto";

const BASE_URL = "https://api.dev.runwayml.com";
const API_VERSION = "2024-11-06";
const MODEL = "gen4.5";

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

function signJobToken(userId, taskId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId, taskId, exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60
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
    if (data.sub !== userId || typeof data.taskId !== "string" ||
        !data.taskId || !Number.isInteger(data.exp) ||
        data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data.taskId;
  } catch { return null; }
}

async function runwayRequest(path, apiKey, options = {}) {
  const response = await fetch(BASE_URL + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Runway-Version": API_VERSION,
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error("Runway returned an unreadable response (HTTP " + response.status + ")."); }
  if (!response.ok) {
    const message = data.error?.message || data.error || data.message ||
      ("Runway request failed (HTTP " + response.status + ").");
    throw new Error(typeof message === "string" ? message : "Runway request failed.");
  }
  return data;
}

function safeError(error) {
  const message = String(error?.message || "Unknown Runway error.");
  if (/insufficient.{0,40}credits|not enough credits|credits? (are )?(too low|exhausted|unavailable)/i.test(message)) {
    return "Kingsley AI Studio couldn't generate this video because the selected video service has insufficient generation credits. Please try another available video engine or contact our studio team for assistance.";
  }
  return message
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(api[_ -]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 500);
}

export const handler = async (event) => {
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return reply(405, { error: "Only GET and POST requests are allowed." });
  }

  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before generating or checking a video." });
    const apiKey = process.env.RUNWAY_API_KEY || process.env.RUNWAYML_API_SECRET;
    if (!apiKey) return reply(500, { error: "Runway API key is missing from Netlify." });

    if (event.httpMethod === "POST") {
      if (Buffer.byteLength(event.body || "", "utf8") > 5_000_000) {
        return reply(413, { error: "Video request is too large." });
      }
      let body;
      try { body = JSON.parse(event.body || "{}"); }
      catch { return reply(400, { error: "Invalid request body." }); }

      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const duration = Number(body.duration);
      const mode = body.mode === "image" ? "image" : "text";
      const requestedRatio = typeof body.aspectRatio === "string" ? body.aspectRatio : "16:9";
      const supportedRatios = mode === "image"
        ? { "16:9": "1280:720", "9:16": "720:1280", "1:1": "960:960" }
        : { "16:9": "1280:720", "9:16": "720:1280" };
      const ratio = supportedRatios[requestedRatio];
      if (!ratio) {
        return reply(400, {
          error: mode === "text"
            ? "Runway Gen-4.5 Text to Video supports Landscape 16:9 or Portrait 9:16. Square 1:1 is available with Image to Video."
            : "Runway Gen-4.5 Image to Video supports Landscape 16:9, Portrait 9:16, or Square 1:1."
        });
      }
      if (prompt.length < 5 || prompt.length > 850) {
        return reply(400, { error: "For Runway Gen-4.5, keep the video description between 5 and 850 characters." });
      }
      if (![5, 10].includes(duration)) {
        return reply(400, { error: "Runway Gen-4.5 supports 5- or 10-second clips in this generator." });
      }
      if (mode === "image" && (typeof body.imageData !== "string" ||
          !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(body.imageData) ||
          body.imageData.length > 4_500_000)) {
        return reply(400, { error: "Please upload a valid PNG, JPG or WebP reference image under 3 MB." });
      }

      const promptText = prompt +
        (body.style ? "\nVisual style: " + String(body.style).slice(0, 80) : "") +
        (body.negativePrompt ? "\nAvoid: " + String(body.negativePrompt).slice(0, 120) : "");
      if (promptText.length > 1000) {
        return reply(400, { error: "The combined Runway prompt is too long. Shorten the description or optional style/avoid text." });
      }

      const requestBody = { model: MODEL, promptText, ratio, duration };
      const endpoint = mode === "image" ? "/v1/image_to_video" : "/v1/text_to_video";
      if (mode === "image") requestBody.promptImage = body.imageData;

      const created = await runwayRequest(endpoint, apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      });
      const taskId = created.id || created.task_id;
      if (typeof taskId !== "string" || !taskId.trim() || taskId.length > 200) {
        return reply(502, { error: "Runway did not return a valid video task ID." });
      }
      return reply(200, {
        video_id: signJobToken(userId, taskId),
        status: typeof created.status === "string" ? created.status : "PENDING"
      });
    }

    const taskId = verifyJobToken(event.queryStringParameters?.video_id, userId);
    if (!taskId) return reply(403, { error: "This video task link is invalid, expired, or belongs to another account." });
    const task = await runwayRequest("/v1/tasks/" + encodeURIComponent(taskId), apiKey);
    const status = String(task.status || "PENDING").toLowerCase();
    const output = Array.isArray(task.output) ? task.output : [];
    const videoUrl = output.find(value => typeof value === "string" && /^https:\/\//i.test(value)) || "";
    const failed = ["failed", "cancelled"].includes(status);
    return reply(200, {
      status,
      progress: ["succeeded", "completed"].includes(status) ? 100 : 0,
      video_url: videoUrl,
      error: failed ? safeError({ message: task.failure || task.failureCode || "Runway could not complete this video. Check your Runway account." }) : null
    });
  } catch (error) {
    const details = safeError(error);
    console.error("Runway video function error:", details);
    if (/insufficient.{0,40}credits|not enough credits|credits? (are )?(too low|exhausted|unavailable)/i.test(details)) {
      return reply(402, { error: "Kingsley AI Studio couldn't generate this video because the selected video service has insufficient generation credits. Please try another available video engine or contact our studio team for assistance." });
    }
    return reply(502, { error: "Runway video request failed.", details });
  }
};
