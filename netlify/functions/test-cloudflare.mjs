export const handler = async (event) => {
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(data)
  });
  if (event.httpMethod !== "POST") return reply(405, { error: "Only POST requests are allowed." });
  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const auth = event.headers?.authorization || event.headers?.Authorization;
    if (!supabaseUrl || !serviceKey) return reply(500, { error: "Supabase server configuration is missing." });
    if (!auth?.startsWith("Bearer ")) return reply(401, { error: "Please sign in before testing Cloudflare." });
    const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: serviceKey, Authorization: auth }
    });
    if (!userResponse.ok) return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    if (!accountId || !apiToken) return reply(503, { error: "Cloudflare credentials are not available to this deployed function." });
    const modelId = "@cf/zai-org/glm-4.7-flash";
    const url = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(accountId) + "/ai/models/" + modelId;
    const response = await fetch(url, { headers: { Authorization: "Bearer " + apiToken } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      const detail = data.errors?.map(item => item.message).filter(Boolean).join("; ") || "Cloudflare rejected the credentials or model access.";
      return reply(response.status || 502, { ok: false, provider: "Cloudflare Workers AI", error: detail.slice(0, 300) });
    }
    return reply(200, {
      ok: true, provider: "Cloudflare Workers AI", authenticated: true,
      model: data.result?.model_id || modelId,
      note: "Credentials and model access verified. No story was generated and no generation credits were used."
    });
  } catch (error) {
    return reply(502, { ok: false, provider: "Cloudflare Workers AI", error: String(error?.message || "Cloudflare connection check failed.").slice(0, 300) });
  }
};
