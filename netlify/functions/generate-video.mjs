
export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  };

  const apiKey = process.env.AGNES_API_KEY;

  if (!apiKey) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Agnes API key is missing from Netlify."
      })
    };
  }

  try {
    const apiRoot = "https://apihub.agnes-ai.com";
    const method = event.httpMethod;

    if (method === "POST") {
      let body;

      try {
        body = JSON.parse(event.body || "{}");
      } catch {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Invalid request." })
        };
      }

      const prompt = body.prompt;
      const seconds = Number(body.seconds || 5);
      const aspectRatio = body.aspect_ratio || "16:9";

      if (!prompt || typeof prompt !== "string") {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Enter a video description." })
        };
      }

      if (prompt.length > 3000) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Video description is too long." })
        };
      }

      if (!Number.isInteger(seconds) || seconds < 4 || seconds > 12) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Choose between 4 and 12 seconds." })
        };
      }

      const allowedRatios = [
        "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"
      ];

      if (!allowedRatios.includes(aspectRatio)) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Unsupported video aspect ratio." })
        };
      }

      const response = await fetch(apiRoot + "/v1/videos", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + apiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "agnes-video-2.5-flash",
          prompt,
          mode: "text",
          seconds: String(seconds),
          size: "720P",
          aspect_ratio: aspectRatio,
          n: 1
        })
      });

      const data = await response.json();

      if (!response.ok) {
        console.error("Agnes create error:", data);

        return {
          statusCode: 502,
          headers,
          body: JSON.stringify({
            error: data.error?.message ||
              data.message ||
              "Agnes could not start video generation.",
            providerStatus: response.status
          })
        };
      }

      const videoId = data.video_id || data.id;

      if (!videoId) {
        return {
          statusCode: 502,
          headers,
          body: JSON.stringify({
            error: "Agnes did not return a video job ID."
          })
        };
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          video_id: videoId,
          model: "agnes-video-2.5-flash",
          status: data.status || "submitted",
          message: "Your video generation request was submitted."
        })
      };
    }

    if (method === "GET") {
      const videoId = event.queryStringParameters?.video_id;

      if (!videoId || videoId.length > 300) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "A valid video ID is required." })
        };
      }

      const url = new URL(apiRoot + "/agnesapi");
      url.searchParams.set("video_id", videoId);
      url.searchParams.set("model_name", "agnes-video-2.5-flash");

      const response = await fetch(url.toString(), {
        method: "GET",
        headers: {
          "Authorization": "Bearer " + apiKey
        }
      });

      const data = await response.json();

      if (!response.ok) {
        console.error("Agnes status error:", data);

        return {
          statusCode: 502,
          headers,
          body: JSON.stringify({
            error: data.error?.message ||
              data.message ||
              "Could not check video progress.",
            providerStatus: response.status
          })
        };
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          video_id: data.video_id || videoId,
          status: data.status || "processing",
          progress: data.progress ?? null,
          video_url: data.url || null,
          error: data.error || null
        })
      };
    }

    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: "Method not allowed." })
    };

  } catch (error) {
    console.error("Video function error:", error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Video service temporarily unavailable. Please try again."
      })
    };
  }
};
