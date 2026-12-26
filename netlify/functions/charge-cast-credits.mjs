export const handler = async (event) => {
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(data)
  });

  if (event.httpMethod !== "POST") return reply(405, { error: "Only POST requests are allowed." });

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  // Prefer the service-role key; use the legacy secret key only as a fallback.
  const apiKey = serviceKey || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey || !apiKey) return reply(500, { error: "Cast credit service is not configured." });

  const authHeader = event.headers?.authorization || event.headers?.Authorization;
  if (!authHeader?.startsWith("Bearer ")) return reply(401, { error: "Please sign in to use more than 5 characters." });

  try {
    const body = JSON.parse(event.body || "{}");
    const projectId = String(body.project_id || "").trim();
    const extraCharacters = Number(body.extra_characters);
    if (!/^lf-[0-9]{10,}$/.test(projectId) || !Number.isSafeInteger(extraCharacters) || extraCharacters < 1) {
      return reply(400, { error: "Invalid cast expansion request." });
    }

    const accessToken = authHeader.slice(7);
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: apiKey, Authorization: `Bearer ${accessToken}` }
    });
    if (!authResponse.ok) return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    const user = await authResponse.json();
    if (!user.id) return reply(401, { error: "Unable to verify your account." });

    const rpcResponse = await fetch(`${supabaseUrl}/rest/v1/rpc/charge_cast_expansion_credits`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        p_user_id: user.id,
        p_project_id: projectId,
        p_extra_characters: extraCharacters
      })
    });
    const result = await rpcResponse.json().catch(() => ({}));
    if (!rpcResponse.ok) {
      console.error("Cast credit debit failed:", result);
      return reply(502, { error: "Could not process Cast Credits. Please try again." });
    }
    if (!result.success) {
      if (result.error === "INSUFFICIENT_CAST_CREDITS") {
        return reply(402, {
          error: "Not enough Cast Credits. Film Generation Credits cannot be used for cast expansion.",
          required: result.required,
          balance: result.balance
        });
      }
      return reply(400, { error: "The cast credit request could not be completed." });
    }
    return reply(200, result);
  } catch (error) {
    console.error("Cast credit debit error:", error);
    return reply(400, { error: "Invalid cast credit request." });
  }
};
