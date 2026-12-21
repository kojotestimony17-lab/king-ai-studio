import { createHmac, timingSafeEqual } from "node:crypto";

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

function signJobToken(userId, model, requestId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId, model, requestId, exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60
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
    if (data.sub !== userId || !["fal-ai/pixverse/v6/text-to-video","fal-ai/pixverse/v6/image-to-video","bytedance/seedance-2.5/us/text-to-video","bytedance/seedance-2.5/us/image-to-video"].includes(data.model) ||
        typeof data.requestId !== "string" || !data.requestId ||
        !Number.isInteger(data.exp) || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch { return null; }
}

async function uploadFalImage(dataUri, apiKey) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUri);
  if (!match) throw new Error("Invalid reference image.");
  const contentType = match[1].toLowerCase();
  const extension = contentType === "image/jpeg" ? "jpg" : contentType.split("/")[1];
  const bytes = Buffer.from(match[2], "base64");
  const initiated = await fetch("https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", {
    method: "POST",
    headers: { Authorization: "Key " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ file_name: "frameza-video-reference-" + Date.now() + "." + extension, content_type: contentType })
  });
  const uploadInfo = await initiated.json().catch(() => ({}));
  if (!initiated.ok || !uploadInfo.upload_url || !uploadInfo.file_url) {
    throw new Error(safeProviderError(initiated.status, uploadInfo?.detail || uploadInfo?.error));
  }
  const uploaded = await fetch(uploadInfo.upload_url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: bytes
  });
  if (!uploaded.ok) throw new Error("fal.ai could not upload the reference image. Please try again.");
  return uploadInfo.file_url;
}

function safeProviderError(status, detail) {
  const message = String(detail || "").toLowerCase();
  if (status === 429 || /quota|rate.?limit|exhausted balance|insufficient.*credit|billing|payment required/.test(message)) {
    return "fal.ai is temporarily unavailable because your account has reached its usage limit or balance. Check your fal.ai billing, then try again.";
  }
  if (status === 401 || status === 403 || /unauthorized|invalid.*key|permission/.test(message)) {
    return "fal.ai could not authorize this request. Check the FAL_KEY and its model request permissions in Netlify.";
  }
  return "fal.ai could not process this video request. Please try again later.";
}

export const handler = async (event) => {
  if (!["GET", "POST"].includes(event.httpMethod)) return reply(405, { error: "Only GET and POST requests are allowed." });
  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before generating or checking a video." });
    const apiKey = process.env.FAL_KEY;
    if (!apiKey) return reply(503, { error: "fal.ai is not configured. Add FAL_KEY to Netlify environment variables." });

    if (event.httpMethod === "POST") {
      if (Buffer.byteLength(event.body || "", "utf8") > 5_000_000) return reply(413, { error: "Video request is too large." });
      let body;
      try { body = JSON.parse(event.body || "{}"); }
      catch { return reply(400, { error: "Invalid request body." }); }

      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const mode = body.mode === "image" ? "image" : "text";
      const seedance = body.provider === "seedance";
      if (!prompt || Buffer.byteLength(prompt, "utf8") > (seedance ? 4000 : 2048)) {
        return reply(400, { error: seedance ? "Seedance prompts must be under 4,000 UTF-8 bytes." : "PixVerse V6 prompts must be between 1 and 2,048 UTF-8 bytes." });
      }
      const model = seedance
        ? (mode === "image" ? "bytedance/seedance-2.5/us/image-to-video" : "bytedance/seedance-2.5/us/text-to-video")
        : (mode === "image" ? "fal-ai/pixverse/v6/image-to-video" : "fal-ai/pixverse/v6/text-to-video");
      const duration = Number(body.duration || (seedance ? 8 : 5));
      if (!Number.isInteger(duration) || duration < (seedance ? 4 : 1) || duration > (seedance ? 30 : 15)) return reply(400, { error: seedance ? "Seedance 2.5 supports clips from 4 to 30 seconds." : "PixVerse V6 supports clips from 1 to 15 seconds." });
      const aspectRatio = ["16:9", "9:16", "1:1", "4:3", "3:4", "2:3", "3:2", "21:9"].includes(body.aspectRatio) ? body.aspectRatio : "16:9";
      const resolution = seedance
        ? (["480p", "720p", "1080p", "4k"].includes(String(body.quality || "").toLowerCase()) ? String(body.quality).toLowerCase() : "480p")
        : (["360p", "540p", "720p", "1080p"].includes(String(body.quality || "").toLowerCase()) ? String(body.quality).toLowerCase() : "720p");
      const input = seedance ? {
        prompt, duration: String(duration), resolution,
        aspect_ratio: mode === "image" ? "auto" : aspectRatio,
        generate_audio: true
      } : {
        prompt, aspect_ratio: aspectRatio, resolution, duration,
        negative_prompt: String(body.negativePrompt || "").slice(0, 1500),
        generate_audio_switch: body.generateAudio === true, enable_safety_checker: true
      };
      if (mode === "image") {
        if (typeof body.imageData !== "string" ||
            !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(body.imageData) ||
            body.imageData.length > 4_500_000) {
          return reply(400, { error: "Upload a valid PNG, JPG or WebP reference image under 3 MB." });
        }
        try { input.image_url = await uploadFalImage(body.imageData, apiKey); }
        catch (error) { return reply(502, { error: error.message || "fal.ai could not upload the reference image." }); }
      }
      const response = await fetch("https://queue.fal.run/" + model, {
        method: "POST",
        headers: { Authorization: "Key " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ input })
      });
      const created = await response.json().catch(() => ({}));
      if (!response.ok) return reply(response.status === 429 ? 429 : 502, { error: safeProviderError(response.status, created?.detail || created?.error || created?.message) });
      const requestId = created.request_id || created.requestId;
      if (typeof requestId !== "string" || !requestId) return reply(502, { error: "fal.ai did not return a valid video job ID." });
      return reply(200, { video_id: signJobToken(userId, model, requestId), status: "IN_QUEUE", provider: "fal.ai", model: seedance ? "Seedance 2.5" : "PixVerse V6" });
    }

    const job = verifyJobToken(event.queryStringParameters?.video_id, userId);
    if (!job) return reply(403, { error: "This video job link is invalid, expired, or belongs to another account." });
    const base = "https://queue.fal.run/" + job.model + "/requests/" + encodeURIComponent(job.requestId);
    const statusResponse = await fetch(base + "/status", { headers: { Authorization: "Key " + apiKey } });
    const statusData = await statusResponse.json().catch(() => ({}));
    if (!statusResponse.ok) return reply(statusResponse.status === 429 ? 429 : 502, { error: safeProviderError(statusResponse.status, statusData?.detail || statusData?.error) });
    const status = String(statusData.status || "IN_QUEUE").toUpperCase();
    if (status === "FAILED") return reply(200, { status: "failed", progress: 0, error: "fal.ai could not complete this video. Please try again." });
    if (status !== "COMPLETED") return reply(200, { status: status.toLowerCase(), progress: status === "IN_PROGRESS" ? 50 : 0, video_url: "" });

    const resultResponse = await fetch(base, { headers: { Authorization: "Key " + apiKey } });
    const result = await resultResponse.json().catch(() => ({}));
    if (!resultResponse.ok) return reply(502, { error: safeProviderError(resultResponse.status, result?.detail || result?.error) });
    const videoUrl = result?.video?.url || result?.output?.video?.url || result?.url || "";
    if (typeof videoUrl !== "string" || !/^https:\/\//i.test(videoUrl)) return reply(502, { error: "fal.ai completed the request but did not return a playable video." });
    return reply(200, { status: "completed", progress: 100, video_url: videoUrl, provider: "fal.ai", model: job.model.includes("seedance") ? "Seedance 2.5" : "PixVerse V6" });
  } catch (error) {
    console.error("fal.ai video function failed:", String(error?.message || "Unknown error").slice(0, 300));
    return reply(502, { error: "fal.ai video generation failed. Please try again or check the provider connection." });
  }
};
