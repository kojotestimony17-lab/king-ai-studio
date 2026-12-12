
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
        "GEMINI_API_KEY is missing from Netlify environment variables."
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
          error: "Invalid request. Please try again."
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

    const geminiResponse = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + apiKey,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text:
                    "Write a complete, original, engaging story in " +
                    language +
                    ". Do not write a project brief or summary. " +
                    "Create a beginning, middle, and ending with " +
                    "interesting characters, dialogue, vivid scenes, " +
                    "and a meaningful conclusion.\n\nStory idea:\n" +
                    prompt
                }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 4096
          }
        })
      }
    );

    const data = await geminiResponse.json();

    if (!geminiResponse.ok) {
      console.error("Gemini API error:", data);

      return {
        statusCode: 502,
        headers,
        body: JSON.stringify({
          error:
            data.error?.message ||
            "Gemini rejected the request. Please check your API key and quota.",
          geminiStatus: geminiResponse.status,
          geminiCode: data.error?.status || "UNKNOWN"
        })
      };
    }

    const story = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("\n")
      .trim();

    if (!story) {
      console.error("Gemini returned no story:", data);

      throw new Error(
        "Gemini returned an empty response. Please try a different story idea."
      );
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        story: story
      })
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
