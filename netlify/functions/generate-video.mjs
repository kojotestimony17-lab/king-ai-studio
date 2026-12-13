
const API = "https://app2.vaideo.org/api/v1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};

const response = (statusCode, data) => ({
  statusCode,
  headers: { ...corsHeaders, "Content-Type": "application/json" },
  body: JSON.stringify(data)
});

async function getUser(event) {
  const token = event.headers.authorization || event.headers.Authorization;
  if (!token?.startsWith("Bearer ")) return null;

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) throw new Error("Supabase server configuration is missing.");

  const result = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: serviceKey,
      Authorization: token
    }
  });

  if (!result.ok) return null;
  return result.json();
}

async function supabaseRequest(path, method, body) {
  const result = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation"
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await result.json().catch(() => ({}));
  if (!result.ok) {
    throw new Error(data.message || data.error || "Database request failed.");
  }
  return data;
}

export async function handler(event) {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: corsHeaders, body: "" };
  }

  if (!["POST", "GET"].includes(event.httpMethod)) {
    return response(405, { error: "Method not allowed." });
  }

  try {
    const user = await getUser(event);
    if (!user?.id) return response(401, { error: "Please sign in first." });

    const vaideoKey = process.env.VAIDEO_API_KEY;
    if (!vaideoKey) return response(500, { error: "Vaideo API key is not configured." });

    const headers = {
      Authorization: `Bearer ${vaideoKey}`,
      "Content-Type": "application/json"
    };

    if (event.httpMethod === "POST") {
      const body = JSON.parse(event.body || "{}");
      const prompt = String(body.prompt || body.text || "").trim();

      if (prompt.length < 5 || prompt.length > 4000) {
        return response(400, { error: "Your video description must contain 5–4000 characters." });
      }

      // Keep the first tests within the 1-credit price tier.
      const requestedDuration = Number(body.duration_sec || body.duration || 30);
      const duration = Math.max(6, Math.min(60, Math.round(requestedDuration)));

      const aspect = ["9:16", "16:9"].includes(body.aspect_ratio)
        ? body.aspect_ratio
        : "9:16";

      const generationId = crypto.randomUUID();

      const payload = {
        prompt,
        duration_sec: duration,
        aspect_ratio: aspect,
        language: body.language || "en",
        subtitles: body.subtitles !== false,
        ai_images: body.ai_images === true,
        metadata: {
          kingsley_user_id: user.id,
          generation_id: generationId
        }
      };

      if (body.voice) payload.voice = body.voice;
      if (body.style) payload.style = body.style;

      const created = await fetch(`${API}/videos`, {
        method: "POST",
        headers: {
          ...headers,
          "Idempotency-Key": generationId
        },
        body: JSON.stringify(payload)
      });

      const video = await created.json().catch(() => ({}));

      if (!created.ok) {
        return response(created.status, {
          error: video.error?.message || video.error || "Vaideo could not create this video.",
          details: video
        });
      }

      await supabaseRequest("video_generation_jobs", "POST", {
        video_id: video.id,
        user_id: user.id,
        generation_id: generationId,
        credits_charged: Math.max(1, Number(video.credits || 1)),
        status: video.status || "queued"
      });

      return response(200, {
        video_id: video.id,
        status: video.status,
        progress: video.progress || 0,
        model: "vaideo",
        credits: video.credits || 1,
        message: "Your video is being created."
      });
    }

    const params = new URLSearchParams(event.rawQuery || "");
    const videoId = params.get("video_id") || params.get("id");

    if (!videoId) {
      return response(400, { error: "A valid video ID is required." });
    }

    const jobs = await supabaseRequest(
      `video_generation_jobs?video_id=eq.${encodeURIComponent(videoId)}&user_id=eq.${encodeURIComponent(user.id)}&select=video_id,status`,
      "GET"
    );

    if (!jobs.length) return response(404, { error: "Video not found for this account." });

    const result = await fetch(`${API}/videos/${encodeURIComponent(videoId)}`, {
      headers
    });

    const video = await result.json().catch(() => ({}));

    if (!result.ok) {
      return response(result.status, {
        error: video.error?.message || video.error || "Could not check video status."
      });
    }

    await supabaseRequest(
      `video_generation_jobs?video_id=eq.${encodeURIComponent(videoId)}&user_id=eq.${encodeURIComponent(user.id)}`,
      "PATCH",
      { status: video.status || "processing" }
    );

    return response(200, {
      video_id: video.id,
      status: video.status,
      progress: video.progress || 0,
      video_url: video.video_url || null,
      thumbnail_url: video.thumbnail_url || null,
      error: video.error || null,
      model: "vaideo"
    });

  } catch (error) {
    console.error("Video function error:", error);
    return response(500, { error: "The video service encountered a problem. Please try again." });
  }
}
