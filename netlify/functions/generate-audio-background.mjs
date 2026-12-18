import { randomUUID } from "node:crypto";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const handler = async (event) => {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  if (!supabaseUrl || !serviceKey) return reply(500, { error: "Supabase server configuration is missing." });
  // Verify the signed-in user before processing their narration job.
  const authHeader = event.headers?.authorization || event.headers?.Authorization;
  if (!authHeader?.startsWith("Bearer ")) return reply(401, { error: "Please sign in before starting narration." });
  const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: serviceKey, Authorization: authHeader }
  });
  if (!authResponse.ok) return reply(401, { error: "Your session is invalid or expired." });
  const authenticatedUser = await authResponse.json();
  if (!authenticatedUser.id) return reply(401, { error: "Unable to verify your account." });

  let jobId;
  try {
    const body = JSON.parse(event.body || "{}");
    jobId = String(body.job_id || "");
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return reply(400, { error: "Invalid narration job ID." });

    const jobUrl = new URL(`${supabaseUrl}/rest/v1/audio_jobs`);
    jobUrl.searchParams.set("select", "id,user_id,status,narration_text,language,voice");
    jobUrl.searchParams.set("id", `eq.${jobId}`);
    jobUrl.searchParams.set("limit", "1");
    const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
    const lookup = await fetch(jobUrl, { headers });
    const rows = await lookup.json().catch(() => []);
    if (!lookup.ok || !rows[0]) return reply(404, { error: "Narration job was not found." });
    const job = rows[0];
    if (job.user_id !== authenticatedUser.id) return reply(403, { error: "You cannot start this narration job." });
    if (job.status === "completed") return reply(200, { status: "already_completed" });
    if (job.status === "processing") return reply(200, { status: "already_processing" });

    const patchJob = async data => {
      const res = await fetch(`${supabaseUrl}/rest/v1/audio_jobs?id=eq.${jobId}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify({ ...data, updated_at: new Date().toISOString() })
      });
      if (!res.ok) throw new Error("Could not update narration job status.");
    };
    await patchJob({ status: "processing", error_message: null });

    const providerHeaders = {
      "Content-Type": "application/json", "Accept": "application/json",
      ...(process.env.ABENA_API_KEY ? {
        "Authorization": `Bearer ${process.env.ABENA_API_KEY}`,
        "Idempotency-Key": job.id || randomUUID()
      } : {})
    };
    let providerResponse, raw, providerData;
    for (let attempt = 0; attempt < 4; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120000);
      try {
        providerResponse = await fetch("https://abena.mobobi.com/playground/api/v1/tts/synthesize/", {
          method: "POST", headers: providerHeaders,
          body: JSON.stringify({ text: job.narration_text, voice: job.voice, speed: 1.0 }),
          signal: controller.signal
        });
        raw = await providerResponse.text();
      } catch (error) {
        if (error.name === "AbortError") throw new Error("The speech provider timed out while processing this narration.");
        throw error;
      } finally { clearTimeout(timer); }

      try { providerData = JSON.parse(raw); }
      catch { throw new Error("The speech provider returned an unreadable response."); }

      const retryAfter = Number(providerResponse.headers.get("retry-after") || providerData.retry_after || 0);
      const pending = providerResponse.status === 202 ||
        ["pending", "processing", "queued"].includes(String(providerData.status || "").toLowerCase());
      const temporarilyBusy = providerResponse.status === 503;
      if ((pending || temporarilyBusy) && attempt < 3) {
        await sleep(Math.min(Math.max(retryAfter * 1000, 3000), 30000));
        continue;
      }
      break;
    }

    if (!providerResponse?.ok || providerData?.status !== "success" ||
        typeof providerData.audio_base64 !== "string" || !providerData.audio_base64) {
      const message = providerData?.message || providerData?.error ||
        (providerResponse?.status === 402 ? "The Abena account needs more narration credits." : "Narration generation failed.");
      await patchJob({ status: "failed", error_message: String(message).slice(0, 500) });
      return reply(200, { status: "failed" });
    }

    await patchJob({
      status: "completed",
      audio_base64: providerData.audio_base64,
      mime_type: providerData.mime_type || "audio/wav",
      error_message: null
    });
    return reply(200, { status: "completed" });
  } catch (error) {
    console.error("Audio background job failed:", jobId, error);
    if (jobId) {
      try {
        await fetch(`${supabaseUrl}/rest/v1/audio_jobs?id=eq.${jobId}`, {
          method: "PATCH",
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ status: "failed", error_message: String(error.message || "Narration failed.").slice(0, 500), updated_at: new Date().toISOString() })
        });
      } catch (updateError) { console.error("Could not mark audio job failed:", updateError); }
    }
    return reply(200, { status: "failed" });
  }
};