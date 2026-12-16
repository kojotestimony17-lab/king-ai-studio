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
  return response.ok;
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
    const authenticated = await verifyUser(event);
    if (!authenticated) {
      return reply(401, { error: "Please sign in before generating or checking a video." });
    }

    const { apiKey, baseUrl } = getConfig();

    if (event.httpMethod === "POST") {
      let body;
      try {
        body = JSON.parse(event.body || "{}");
      } catch {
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
            !/^data:image\/(png|jpeg|webp);base64,/i.test(body.imageData)) {
          return reply(400, { error: "Please upload a valid PNG, JPG or WebP reference image." });
        }
        if (body.imageData.length > 4_500_000) {
          return reply(413, { error: "Reference image is too large. Please choose an image under 3 MB." });
        }
        requestBody.first_frame = body.imageData;
      }

      const created = await agnesRequest(baseUrl + "/v1/videos", apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      });

      const videoId = created.video_id || created.id || created.task_id;
      if (!videoId) {
        console.error("Agnes create response did not include a video ID:", created);
        return reply(502, { error: "Agnes did not return a video job ID." });
      }
      return reply(200, { video_id: videoId, status: created.status || "queued" });
    }

    const videoId = event.queryStringParameters?.video_id;
    if (typeof videoId !== "string" || !videoId.trim() || videoId.length > 200) {
      return reply(400, { error: "A valid video_id is required." });
    }

    const query = new URLSearchParams({
      video_id: videoId,
      model_name: MODEL
    });
    const result = await agnesRequest(baseUrl + "/agnesapi?" + query.toString(), apiKey);
    return reply(200, {
      status: result.status || "processing",
      progress: result.progress,
      video_url: result.url || result.video_url || result.video?.url || "",
      error: result.error || null
    });
  } catch (error) {
    console.error("Agnes video function error:", error);
    return reply(500, { error: "Video generation failed. Please try again." });
  }
};
