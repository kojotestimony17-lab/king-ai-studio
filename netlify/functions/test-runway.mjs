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

export const handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, { error: "Only POST requests are allowed." });
  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before checking Runway." });

    const apiKey = process.env.RUNWAY_API_KEY || process.env.RUNWAYML_API_SECRET;
    if (!apiKey) return reply(500, { error: "Runway API key is missing from Netlify." });

    // This endpoint only lists available models. It never creates a generation task.
    const response = await fetch("https://api.dev.runwayml.com/v1/model_catalog?includePrice=false", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Runway-Version": "2024-11-06"
      }
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); }
    catch { return reply(502, { error: "Runway returned an unreadable response (HTTP " + response.status + ")." }); }

    if (!response.ok) {
      const detail = data.error || data.message || ("Runway API check failed (HTTP " + response.status + ").");
      return reply(response.status, { error: typeof detail === "string" ? detail.slice(0, 300) : "Runway API check failed." });
    }
    const models = Array.isArray(data.models) ? data.models.length : Array.isArray(data.ungroupedEntries) ? data.ungroupedEntries.length : null;
    return reply(200, {
      ok: true,
      provider: "Runway Dev",
      authenticated: true,
      models_listed: models,
      note: "Connection verified. No video generation task was created and no generation credits were used."
    });
  } catch (error) {
    const message = typeof error?.message === "string" ? error.message : "Unknown connection error.";
    console.error("Runway connection check failed:", message.slice(0, 300));
    return reply(502, { error: message.slice(0, 300) });
  }
};
