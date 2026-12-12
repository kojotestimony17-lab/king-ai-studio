
export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json"
  };

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({
        error: "Only POST requests are allowed."
      })
    };
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      throw new Error(
        "Gemini API key is missing from Netlify."
      );
    }

    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: "Invalid request."
        })
      };
    }

    const prompt = body.prompt;
    const language = body.language || "English";

    if (!prompt || typeof prompt !== "string") {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: "Please enter a story idea."
        })
      };
    }

    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=" + apiKey,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text:
                "Write a complete, original and engaging story in " +
                language +
                ". Include a clear beginning, middle and ending, " +
                "interesting characters, dialogue, vivid scenes, " +
                "and a meaningful lesson. Do not write a project brief.\n\n" +
                "Story idea:\n" + prompt
            }]
          }],
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 4096
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Gemini API error:", data);

      return {
        statusCode: 502,
        headers,
        body: JSON.stringify({
          error: data.error?.message ||
            "Gemini could not generate the story.",
          geminiStatus: response.status,
          geminiCode: data.error?.status || "UNKNOWN"
        })
      };
    }

    const story = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("\n")
      .trim();

    if (!story) {
      throw new Error("Gemini returned an empty story.");
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ story })
    };

  } catch (error) {
    console.error("Story generation error:", error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: error.message || "Something went wrong."
      })
    };
  }
};
