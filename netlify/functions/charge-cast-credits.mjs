export const handler = async (event) => {
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(data)
  });

  if (event.httpMethod !== "POST") return reply(405, { error: "Only POST requests are allowed." });

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return reply(500, { error: "Studio credit service is not configured." });

  const authHeader = event.headers?.authorization || event.headers?.Authorization;
  if (!authHeader?.startsWith("Bearer ")) return reply(401, { error: "Please sign in to expand your cast." });

  try {
    const body = JSON.parse(event.body || "{}");
    const projectId = String(body.project_id || "").trim();
    const extraCharacters = Number(body.extra_characters);
    if (!/^lf-[0-9]{10,}$/.test(projectId) || !Number.isSafeInteger(extraCharacters) || extraCharacters < 1 || extraCharacters > 15) {
      return reply(400, { error: "Invalid cast expansion request. Choose between 1 and 20 total characters." });
    }

    const accessToken = authHeader.slice(7);
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${accessToken}` }
    });
    if (!authResponse.ok) return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    const user = await authResponse.json();
    if (!user.id) return reply(401, { error: "Unable to verify your account." });

    const creditsToCharge = extraCharacters * 20;
    const debitResponse = await fetch(`${supabaseUrl}/rest/v1/rpc/ks_process_credits`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        p_user_id: user.id,
        p_amount: -creditsToCharge,
        p_type: "cast_expansion",
        p_reference_id: projectId,
        p_description: `Long-form cast expansion: ${extraCharacters} additional character(s)`
      })
    });

    const debitText = await debitResponse.text();
    let debitResult = null;
    try { debitResult = debitText ? JSON.parse(debitText) : null; } catch {}
    if (!debitResponse.ok || (debitResult && debitResult.success === false)) {
      const accountUrl = new URL(`${supabaseUrl}/rest/v1/credit_accounts`);
      accountUrl.searchParams.set("select", "balance");
      accountUrl.searchParams.set("user_id", `eq.${user.id}`);
      accountUrl.searchParams.set("limit", "1");
      const balanceResponse = await fetch(accountUrl, {
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
      });
      const accounts = balanceResponse.ok ? await balanceResponse.json().catch(() => []) : [];
      const balance = Array.isArray(accounts) && accounts.length ? Number(accounts[0].balance) : 0;
      const insufficient = /insufficient|not enough|balance/i.test(debitText);
      console.error("Studio credit debit failed:", debitText);
      return reply(insufficient ? 402 : 502, {
        error: insufficient ? "Not enough Studio Credits for this cast expansion." : "Could not process Studio Credits. Please try again.",
        required: creditsToCharge,
        balance
      });
    }

    const accountUrl = new URL(`${supabaseUrl}/rest/v1/credit_accounts`);
    accountUrl.searchParams.set("select", "balance");
    accountUrl.searchParams.set("user_id", `eq.${user.id}`);
    accountUrl.searchParams.set("limit", "1");
    const balanceResponse = await fetch(accountUrl, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
    });
    if (!balanceResponse.ok) {
      console.error("Studio credit balance refresh failed:", await balanceResponse.text());
      return reply(200, { success: true, credits_charged: creditsToCharge, balance: null });
    }
    const accounts = await balanceResponse.json();
    const balance = Array.isArray(accounts) && accounts.length ? Number(accounts[0].balance) : 0;
    return reply(200, { success: true, credits_charged: creditsToCharge, balance });
  } catch (error) {
    console.error("Studio cast expansion debit error:", error);
    return reply(400, { error: "Invalid Studio Credit request." });
  }
};
