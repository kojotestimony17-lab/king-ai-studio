
export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  };

  const reply = (statusCode, data) => ({
    statusCode,
    headers,
    body: JSON.stringify(data)
  });

  const apiKey = process.env.AGNES_API_KEY;

  if (!apiKey) {
    return reply(500, {
      error: "Agnes API key is missing from Netlify."
    });
  }

  const apiRoot = "https://apihub.agnes-ai.com";
  const model = "agnes-video-2.5-flash";

  async function readJson(response) {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        "The video provider returned an invalid response."
      );
    }
  }

  try {
    if (event.httpMethod === "POST") {
      let body;

      try {
        body = JSON.parse(event.body || "{}");
      } catch {
        return reply(400, { error: "Invalid request body." });
      }

      const prompt = String(body.prompt || "").trim();
      const seconds = Number(body.duration ?? body.seconds ?? 5);
      const aspectRatio = body.aspectRatio || body.aspect_ratio || "16:9";
      const image = body.imageData || body.image || "";

      if (!prompt) {
        return reply(400, { error: "Enter a video description." });
      }

      if (prompt.length > 5000) {
        return reply(400, { error: "Your video description is too long." });
      }

      if (!Number.isInteger(seconds) || seconds < 4 || seconds > 12) {
        return reply(400, {
          error: "Video duration must be between 4 and 12 seconds."
        });
      }

      const allowedRatios = [
        "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"
      ];

      if (!allowedRatios.includes(aspectRatio)) {
        return reply(400, { error: "Unsupported aspect ratio." });
      }

      const style = String(body.style || "").trim();
      const negativePrompt = String(body.negativePrompt || "").trim();

      let finalPrompt = prompt;

      if (style) {
        finalPrompt += "\nVisual style: " + style + ".";
      }

      if (negativePrompt) {
        finalPrompt += "\nAvoid: " + negativePrompt + ".";
      }

      const requestBody = {
        model,
        prompt: finalPrompt,
        mode: "text",
        seconds: String(seconds),
        size: "720P",
        aspect_ratio: aspectRatio,
        n: 1
      };

      if (body.mode === "image") {
        if (typeof image !== "string" || !image.startsWith("data:image/")) {
          return reply(400, {
            error: "Please upload a valid reference image."
          });
        }

        if (image.length > 7 * 1024 * 1024) {
          return reply(400, {
            error: "The uploaded image is too large. Choose a smaller image."
          });
        }

        // Agnes image-to-video uses keyframe mode.
        requestBody.mode = "keyframe";
        requestBody.first_frame = image;

        // Keyframe mode does not use aspect_ratio.
        delete requestBody.aspect_ratio;
      }

      const response = await fetch(apiRoot + "/v1/videos", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + apiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(requestBody)
      });

      const data = await readJson(response);

      if (!response.ok) {
        console.error("Agnes video creation error:", data);

        return reply(502, {
          error:
            data.error?.message ||
            data.message ||
            "Agnes could not start video generation.",
          providerStatus: response.status
        });
      }

      const videoId = data.video_id || data.id;

      if (!videoId) {
        console.error("Agnes response missing video ID:", data);

        return reply(502, {
          error: "Agnes did not return a video job ID."
        });
      }

      return reply(200, {
        success: true,
        video_id: videoId,
        status: data.status || "queued",
        progress: data.progress ?? 0,
        model
      });
    }

    if (event.httpMethod === "GET") {
      const videoId = event.queryStringParameters?.video_id;

      if (!videoId || videoId.length > 300) {
        return reply(400, {
          error: "A valid video ID is required."
        });
      }

      const url = new URL(apiRoot + "/agnesapi");
      url.searchParams.set("video_id", videoId);
      url.searchParams.set("model_name", model);

      const response = await fetch(url.toString(), {
        method: "GET",
        headers: {
          "Authorization": "Bearer " + apiKey
        }
      });

      const data = await readJson(response);

      if (!response.ok) {
        console.error("Agnes video status error:", data);

        return reply(502, {
          error:
            data.error?.message ||
            data.message ||
            "Could not check video progress.",
          providerStatus: response.status
        });
      }

      return reply(200, {
        success: true,
        video_id: data.video_id || videoId,
        status: data.status || "processing",
        progress: data.progress ?? null,
        video_url: data.url || data.video_url || null,
        error: data.error || null
      });
    }

    return reply(405, { error: "Method not allowed." });

  } catch (error) {
    console.error("Video function error:", error);

    return reply(500, {
      error: error.message ||
        "Video service temporarily unavailable."
    });
  }
};
