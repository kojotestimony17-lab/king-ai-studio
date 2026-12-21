export default async (request) => {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers });
  const safeProviderError = (providerName, status, detail) => {
    const message = String(detail || "").toLowerCase();
    if (status === 429 || /quota|rate.?limit|free.?tier|exhausted balance|user is locked|insufficient.*credit|billing/.test(message)) {
      return providerName + " is temporarily unavailable because its usage limit or balance has been reached. Please choose another image provider or try again later.";
    }
    if (status === 401 || status === 403 || /api.?key|unauthorized|forbidden|permission denied/.test(message)) {
      return providerName + " could not authorize this request. Please contact the studio administrator.";
    }
    return providerName + " could not generate the image right now. Please try again or choose another provider.";
  };
  if (request.method !== "POST") return reply(405, { error: "Use POST to generate an image." });

  const provider = String((await request.clone().json().catch(() => ({}))).provider || "gemini").toLowerCase();
  let input;
  try { input = await request.json(); }
  catch { return reply(400, { error: "The image request was not valid JSON." }); }
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_STUDIO_API_KEY;
  if (provider === "gemini" && !apiKey) return reply(503, { error: "Google AI Studio is not configured yet. Add GEMINI_API_KEY in Netlify environment variables." });
  if (provider === "cloudflare" && (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN)) return reply(503, { error: "Cloudflare Workers AI is not configured. Add CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in Netlify." });

  const prompt = String(input.prompt || "").trim();
  const type = String(input.type || "Character");
  const style = String(input.style || "2D cartoon animation");
  if (!prompt) return reply(400, { error: "Enter a prompt describing the image you want." });
  if (prompt.length > 1800) return reply(400, { error: "Please keep the image prompt under 1,800 characters." });
  const allowed = ["Character", "Background", "Building", "Object / Prop", "Vehicle", "Animal", "Other"];
  if (!allowed.includes(type)) return reply(400, { error: "Choose a valid image type." });

  let imagePrompt = prompt + ". " + style + ", high-quality 2D animation artwork, clear shapes, appealing colours.";
  if (type === "Character") imagePrompt += " Show one complete character from head to toe, centered in a readable pose, isolated against a simple clean plain white background. No text, no labels, no collage.";
  else if (type === "Background") imagePrompt += " Create a wide 16:9 environment background only. No characters, no people, no text, no labels.";
  else imagePrompt += " Show one main " + type.toLowerCase() + " clearly, centered, isolated against a simple clean plain white background. No text, no labels, no collage.";

  const model = String(input.model || "").trim();
  if (provider === "cloudflare") {
    try {
      const account = process.env.CLOUDFLARE_ACCOUNT_ID;
      const cfModel = "@cf/black-forest-labs/flux-1-schnell";
      const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + "/ai/run/" + cfModel, {
        method: "POST",
        headers: { "authorization": "Bearer " + process.env.CLOUDFLARE_API_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ prompt: imagePrompt, num_steps: 4 })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.success === false) return reply(response.status === 429 ? 429 : 502, { error: safeProviderError("Cloudflare", response.status, data?.errors?.[0]?.message) });
      const result = data?.result || {};
      const b64 = result.image || result.images?.[0] || "";
      if (typeof b64 !== "string" || !b64) return reply(502, { error: "Cloudflare returned no image data." });
      return reply(200, { image: b64.startsWith("data:") ? b64 : "data:image/png;base64," + b64, provider: "cloudflare", model: cfModel });
    } catch (error) {
      return reply(502, { error: safeProviderError("Cloudflare", 502, error?.message) });
    }
  }

  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=" + encodeURIComponent(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: imagePrompt }] }],
        generationConfig: { responseModalities: ["IMAGE"] }
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data?.error?.message || "";
      return reply(response.status === 429 ? 429 : 502, { error: safeProviderError("Gemini", response.status, detail) });
    }
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find(part => part.inlineData?.data || part.inline_data?.data);
    const inline = imagePart?.inlineData || imagePart?.inline_data;
    if (!inline?.data) return reply(502, { error: "Google returned no image. Try a clearer or shorter prompt." });
    const mimeType = inline.mimeType || inline.mime_type || "image/png";
    return reply(200, { image: "data:" + mimeType + ";base64," + inline.data, model: "gemini-2.5-flash-image" });
  } catch (error) {
    return reply(502, { error: safeProviderError("Gemini", 502, error?.message) });
  }
};
