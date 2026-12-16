import { createHmac, timingSafeEqual } from "node:crypto";

const MODEL = "agnes-video-2.5-flash";
const DEFAULT_BASE_URL = "https://apihub.agnes-ai.com";

const reply = (statusCode, data) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  },
  body: JSON.stringify(data)
});

async function verifyUser(event) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const authHeader = event.headers?.authorization || event.headers?.Authorization;

  if (!supabaseUrl || !serviceKey) {
    throw new Error("Supabase server configuration is missing.");
  }
  if (!authHeader?.startsWith("Bearer ")) return false;

  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: serviceKey,
      Authorization: authHeader
    }
  });
  if (!response.ok) return null;
  const user = await response.json().catch(() => null);
  return user?.id ? user.id : null;
}

function signJobToken(userId, videoId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId,
    videoId,
    exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60
  })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload)
    .digest("base64url");
  return payload + "." + signature;
}

function verifyJobToken(token, userId) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, suppliedSignature] = parts;
  const expectedSignature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload)
    .digest();
  let actualSignature;
  try { actualSignature = Buffer.from(suppliedSignature, "base64url"); } catch { return null; }
  if (actualSignature.length !== expectedSignature.length ||
      !timingSafeEqual(actualSignature, expectedSignature)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.sub !== userId || typeof data.videoId !== "string" ||
        !data.videoId.trim() || data.videoId.length > 200 ||
        !Number.isInteger(data.exp) || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data.videoId;
  } catch {
    return null;
  }
}

function getConfig() {
  const apiKey = process.env.AGNES_API_KEY;
  if (!apiKey) throw new Error("Agnes API key is missing from Netlify environment variables.");
  const baseUrl = (process.env.AGNES_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return { apiKey, baseUrl };
}

async function agnesRequest(url, apiKey, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Agnes returned an unreadable response (HTTP " + response.status + ").");
  }
  if (!response.ok) {
    throw new Error(data.error?.message || data.message || data.error || ("Agnes request failed (HTTP " + response.status + ")."));
  }
  return data;
}

export const handler = async (event) => {
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return reply(405, { error: "Only GET and POST requests are allowed." });
  }

  try {
    const userId = await verifyUser(event);
    if (!userId) {
      return reply(401, { error: "Please sign in before generating or checking a video." });
    }

    const { apiKey, baseUrl } = getConfig();

    if (event.httpMethod === "POST") {
      if (Buffer.byteLength(event.body || "", "utf8") > 5_000_000) {
        return reply(413, { error: "Video request is too large." });
      }

      let body;
      try {
        body = JSON.parse(event.body || "{}");
      } catch {
        return reply(400, { error: "Invalid request body." });
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply(400, { error: "Invalid request body." });
      }

      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const duration = Number(body.duration);
      const ratio = body.aspectRatio || "16:9";
      const mode = body.mode === "image" ? "keyframe" : "text";

      if (prompt.length < 5 || prompt.length > 5000) {
        return reply(400, { error: "Video description must be between 5 and 5,000 characters." });
      }
      if (!Number.isInteger(duration) || duration < 4 || duration > 12) {
        return reply(400, { error: "Video duration must be between 4 and 12 seconds." });
      }


      const requestBody = {
        model: MODEL,
        prompt: prompt + (body.style ? "\\nVisual style: " + String(body.style).slice(0, 80) : "") +
          (body.negativePrompt ? "\\nAvoid: " + String(body.negativePrompt).slice(0, 500) : ""),
        mode,
        seconds: String(duration),
        size: "720P",
        n: 1
      };

      if (mode === "text") {
        if (!["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(ratio)) {
          return reply(400, { error: "Unsupported video aspect ratio." });
        }
        requestBody.aspect_ratio = ratio;
      } else {
        if (typeof body.imageData !== "string" ||
            !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(body.imageData)) {
          return reply(400, { error: "Please upload a valid PNG, JPG or WebP reference image." });
        }
        if (body.imageData.length > 4_500_000) {
          return reply(413, { error: "Reference image is too large. Please choose an image under 3 MB." });
        }
        requestBody.first_frame = body.imageData;
      }

      const usageId = crypto.randomUUID();
      const dailyLimit = Number.parseInt(process.env.VIDEO_DAILY_LIMIT || "3", 10);
      if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000) {
        return reply(500, { error: "Video usage limits are not configured correctly." });
      }
      const usageUrl = process.env.SUPABASE_URL + "/rest/v1/rpc/ks_media_usage_action";
      const usageHeaders = { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY, "Content-Type": "application/json" };
      const reservation = await fetch(usageUrl, { method: "POST", headers: usageHeaders, body: JSON.stringify({
        p_user_id: userId, p_media_type: "video", p_daily_limit: dailyLimit, p_reference_id: usageId, p_action: "reserve"
      }) });
      const reservationData = await reservation.json().catch(() => null);
      if (!reservation.ok || reservationData?.success !== true) {
        return reply(reservationData?.error === "daily_limit_reached" ? 429 : 503, {
          error: reservationData?.error === "daily_limit_reached"
            ? "You have reached your daily video limit (" + dailyLimit + "). Try again tomorrow."
            : "Video usage limits are unavailable. Please try again later."
        });
      }
      const finishUsage = async (action) => {
        const result = await fetch(usageUrl, { method: "POST", headers: usageHeaders, body: JSON.stringify({
          p_user_id: userId, p_media_type: "video", p_daily_limit: dailyLimit, p_reference_id: usageId, p_action: action
        }) });
        const resultData = await result.json().catch(() => null);
        if (!result.ok || resultData?.success !== true) console.error("Video quota update failed:", resultData);
      };

      let created;
      try {
        created = await agnesRequest(baseUrl + "/v1/videos", apiKey, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(requestBody)
        });
      } catch (providerError) {
        await finishUsage("release");
        throw providerError;
      }

      const providerStatus = typeof created.status === "string" ? created.status.toLowerCase() : "";
      if (created.error || ["failed", "error", "cancelled"].includes(providerStatus)) {
        await finishUsage("release");
        console.error("Agnes rejected the video job:", providerStatus || "provider error");
        return reply(502, { error: "Agnes could not start this video. Please try again." });
      }

      const rawVideoId = created.video_id || created.id || created.task_id;
      if ((typeof rawVideoId !== "string" && typeof rawVideoId !== "number") ||
          !String(rawVideoId).trim() || String(rawVideoId).length > 200) {
        console.error("Agnes create response did not include a valid video ID.");
        await finishUsage("release");
        return reply(502, { error: "Agnes did not return a valid video job ID." });
      }
      await finishUsage("consume");
      return reply(200, {
        job_token: signJobToken(userId, String(rawVideoId)),
        status: typeof created.status === "string" ? created.status : "queued"
      });
    }

    const videoId = verifyJobToken(event.queryStringParameters?.job_token, userId);
    if (!videoId) {
      return reply(403, { error: "This video job link is invalid, expired, or belongs to another account." });
    }

    const query = new URLSearchParams({
      video_id: videoId,
      model_name: MODEL
    });
    const result = await agnesRequest(baseUrl + "/agnesapi?" + query.toString(), apiKey);
    const status = typeof result.status === "string" ? result.status : "processing";
    const rawVideoUrl = result.url || result.video_url || result.video?.url || "";
    let videoUrl = "";
    try {
      const parsedUrl = new URL(rawVideoUrl);
      if (parsedUrl.protocol === "https:") videoUrl = parsedUrl.href;
    } catch {}
    const numericProgress = Number(result.progress);
    return reply(200, {
      status,
      progress: Number.isFinite(numericProgress)
        ? Math.max(0, Math.min(100, numericProgress))
        : null,
      video_url: videoUrl,
      error: result.error || ["failed", "error", "cancelled"].includes(status.toLowerCase())
        ? "Agnes could not complete this video. Please try again."
        : null
    });
  } catch (error) {
    console.error("Agnes video function error:", error);
    return reply(500, { error: "Video generation failed. Please try again." });
  }
};
