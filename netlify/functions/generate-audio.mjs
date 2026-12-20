export const handler = async (event) => {
  const reply = (statusCode, data) => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(data)
  });
  if (event.httpMethod !== "POST") return reply(405, { error: "Only POST requests are allowed." });
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return reply(500, { error: "Supabase server configuration is missing." });
  try {
    const authHeader = event.headers?.authorization || event.headers?.Authorization;
    if (!authHeader?.startsWith("Bearer ")) return reply(401, { error: "Please sign in before generating narration." });
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: serviceKey, Authorization: authHeader }
    });
    if (!authResponse.ok) return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    const user = await authResponse.json();
    if (!user.id) return reply(401, { error: "Unable to verify your account." });

    let body;
    try { body = JSON.parse(event.body || "{}"); } catch { return reply(400, { error: "Invalid request." }); }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const language = String(body.language || "English").trim();
    // Accept the studio selector value "Twi" as an alias for the provider label "Twi (Akan)".
    const providerLanguage = language.toLowerCase() === "twi" ? "Twi (Akan)" : language;
    const requestedVoice = String(body.voice || "female").toLowerCase();
    if (!text) return reply(400, { error: "Please enter the narration text." });
    if (text.length > 500) return reply(400, { error: "Please use 500 characters or fewer per narration request." });

    const voiceMap = {
      "english": { female: "akua_eng_medium", male: "kwabena_eng_medium" },
      "twi (akan)": { female: "abena_twi_medium", male: "kofi_twi_medium" },
      "ewe": { male: "mawuli_ewe" },
      "hausa": { male: "abubakar_hau" }
    };
    const languageVoices = voiceMap[providerLanguage.toLowerCase()];
    const voice = languageVoices?.[requestedVoice];
    if (!languageVoices) return reply(400, { error: "The current speech provider does not list " + language + ". Supported languages are English, Twi (Akan), Ewe and Hausa." });
    if (!voice) return reply(400, { error: "The selected voice is not available for " + language + ". Choose a supported voice and gender." });

    const insertResponse = await fetch(`${supabaseUrl}/rest/v1/audio_jobs`, {
      method: "POST",
      headers: {
        apikey: serviceKey, Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json", Prefer: "return=representation"
      },
      body: JSON.stringify({
        user_id: user.id, status: "pending", narration_text: text,
        language: providerLanguage, voice
      })
    });
    const inserted = await insertResponse.json().catch(() => []);
    if (!insertResponse.ok || !Array.isArray(inserted) || !inserted[0]?.id) {
      console.error("Could not create audio job:", inserted);
      return reply(502, { error: "Could not create your narration job. Please try again." });
    }
    const job = inserted[0];

    // The browser starts the background function on the same preview origin.
    // This avoids server-to-server requests being intercepted by Netlify preview login.
    return reply(202, { job_id: job.id, status: "pending" });
  } catch (error) {
    console.error("Audio job submission error:", error);
    return reply(500, { error: "Could not submit the narration request." });
  }
};
