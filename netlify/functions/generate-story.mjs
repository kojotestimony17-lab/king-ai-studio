
export default async (req) => {
  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Only POST requests are allowed." }),
      { status: 405, headers: { "Content-Type": "application/json" } }
    );
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      throw new Error("Gemini API key is not configured.");
    }

    const body = await req.json();
    const { prompt, language = "English" } = body;

    if (!prompt || typeof prompt !== "string") {
      return new Response(
        JSON.stringify({ error: "Please enter a story idea." }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: `Write an original, engaging story in ${language}. Use this idea: ${prompt}`
            }]
          }]
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Gemini error:", data);
      return new Response(
        JSON.stringify({ error: "Gemini could not generate the story. Please try again." }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    const story = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("\n");

    if (!story) {
      throw new Error("Gemini returned an empty story.");
    }

    return new Response(
      JSON.stringify({ story }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  } catch (error) {
    console.error("Story generation error:", error);

    return new Response(
      JSON.stringify({ error: error.message || "Something went wrong." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
};
