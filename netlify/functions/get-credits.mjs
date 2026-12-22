export const handler = async (event) => {
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(data)
  });

  if (event.httpMethod !== "GET") {
    return reply(405, { error: "Only GET requests are allowed." });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const apiKey = process.env.SUPABASE_SECRET_KEY || serviceKey;
  if (!supabaseUrl || !serviceKey || !apiKey) {
    return reply(500, { error: "Supabase server configuration is missing." });
  }

  const authHeader = event.headers?.authorization || event.headers?.Authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return reply(401, { error: "Please sign in to view your credits." });
  }

  try {
    const accessToken = authHeader.substring(7);
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        "apikey": apiKey,
        "Authorization": `Bearer ${accessToken}`
      }
    });

    if (!authResponse.ok) {
      return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    }

    const user = await authResponse.json();
    if (!user.id) {
      return reply(401, { error: "Unable to verify your account." });
    }

    const accountUrl = new URL(`${supabaseUrl}/rest/v1/credit_accounts`);
    accountUrl.searchParams.set("select", "balance");
    accountUrl.searchParams.set("user_id", `eq.${user.id}`);
    accountUrl.searchParams.set("limit", "1");

    const accountResponse = await fetch(accountUrl, {
      headers: {
        "apikey": apiKey,
        // Use the verified user JWT; the sb_secret API key is not a JWT.
        "Authorization": `Bearer ${accessToken}`
      }
    });

    if (!accountResponse.ok) {
      console.error("Credit balance lookup failed:", await accountResponse.text());
      return reply(502, { error: "Could not retrieve your credit balance." });
    }

    const accounts = await accountResponse.json();
    if (!Array.isArray(accounts) || accounts.length === 0) {
      return reply(200, { balance: 0 });
    }

    return reply(200, { balance: Number(accounts[0].balance) });
  } catch (error) {
    console.error("Credit balance error:", error);
    return reply(500, { error: "Could not retrieve your credit balance." });
  }
};