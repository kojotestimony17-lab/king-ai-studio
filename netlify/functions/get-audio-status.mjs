export const handler = async (event) => {
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(data)
  });
  if (event.httpMethod !== "GET") return reply(405, { error: "Only GET requests are allowed." });
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return reply(500, { error: "Supabase server configuration is missing." });
  try {
    const authHeader = event.headers?.authorization || event.headers?.Authorization;
    if (!authHeader?.startsWith("Bearer ")) return reply(401, { error: "Please sign in to check narration status." });
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: serviceKey, Authorization: authHeader }
    });
    if (!authResponse.ok) return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    const user = await authResponse.json();
    if (!user.id) return reply(401, { error: "Unable to verify your account." });
    const params = new URL(event.rawUrl || "https://localhost").searchParams;
    const jobId = params.get("job_id") || "";
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return reply(400, { error: "A valid narration job ID is required." });
    const url = new URL(`${supabaseUrl}/rest/v1/audio_jobs`);
    url.searchParams.set("select", "id,status,audio_base64,mime_type,error_message");
    url.searchParams.set("id", `eq.${jobId}`);
    url.searchParams.set("user_id", `eq.${user.id}`);
    url.searchParams.set("limit", "1");
    const response = await fetch(url, { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } });
    const rows = await response.json().catch(() => []);
    if (!response.ok) return reply(502, { error: "Could not check narration status." });
    if (!rows[0]) return reply(404, { error: "Narration job not found." });
    const job = rows[0];
    return reply(200, {
      job_id: job.id, status: job.status,
      ...(job.status === "completed" ? { audio_base64: job.audio_base64, mime_type: job.mime_type } : {}),
      ...(job.status === "failed" ? { error: job.error_message || "Narration generation failed." } : {})
    });
  } catch (error) {
    console.error("Audio status error:", error);
    return reply(500, { error: "Could not check narration status." });
  }
};