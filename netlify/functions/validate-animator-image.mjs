export default async (request) => {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers });
  if (request.method !== "POST") return reply(405, { error: "Use POST to check an image." });

  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_STUDIO_API_KEY;
  if (!apiKey) return reply(503, { error: "The image checker is not configured yet. Please contact the studio administrator." });

  let input;
  try { input = await request.json(); }
  catch { return reply(400, { error: "The image check request was not valid." }); }

  const imageData = String(input.imageData || "");
  const mimeType = String(input.mimeType || "");
  if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) return reply(400, { error: "Upload a PNG, JPG or WebP image." });
  const match = imageData.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match || match[1] !== mimeType) return reply(400, { error: "The uploaded image data is invalid." });
  if (match[2].length > 11_200_000) return reply(413, { error: "This image is too large. Please upload an image under 8 MB." });

  const instruction = "Classify the uploaded artwork for a 2D character animation editor. Accept only clearly two-dimensional artwork such as hand-drawn illustrations, flat vector art, 2D cartoons, anime drawings, comic art, or painted 2D storybook illustrations. Reject 3D CGI, 3D character renders, 3D game assets, photorealistic images, ordinary photographs, and images where dimensional style is uncertain. Do not infer from file extension. If uncertain, set is2D to false. Return only JSON with is2D boolean and a short reason suitable for an end user.";
  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + encodeURIComponent(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: instruction }, { inlineData: { mimeType, data: match[2] } }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: { is2D: { type: "BOOLEAN" }, reason: { type: "STRING" } },
            required: ["is2D", "reason"]
          }
        }
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return reply(502, { error: "The image checker is temporarily unavailable. Please try again later." });
    const raw = data?.candidates?.[0]?.content?.parts?.find(p => p.text)?.text || "";
    let result;
    try { result = JSON.parse(raw); } catch { return reply(502, { error: "The image checker could not confidently assess this image. Please try another 2D illustration." }); }
    if (typeof result.is2D !== "boolean") return reply(502, { error: "The image checker returned an unclear result. Please try again." });
    return reply(200, { is2D: result.is2D, reason: String(result.reason || "").slice(0, 180) });
  } catch {
    return reply(502, { error: "Could not connect to the image checker. Please try again." });
  }
};
