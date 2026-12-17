const ABENA_URL = "https://abena.mobobi.com/playground/api/v1/tts/synthesize/";
const ABENA_VOICES = {
  twi: ["abena_twi_medium", "ama_twi_medium", "yaa_twi_medium", "kofi_twi_medium"],
  en: ["akua_eng_medium", "kwabena_eng_medium"],
  fan: ["maame_fante_medium"],
  gpe: ["kobby_gpe_medium"],
  ewe: ["mawuli_ewe"],
  hau: ["abubakar_hau"],
  swh: ["amani_swh"],
  yor: ["folami_yor"],
  pcm: ["james_pcm_medium"]
};

const reply = (statusCode, data) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  },
  body: JSON.stringify(data)
});

function badRequest(message) {
  return reply(400, { error: message });
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return reply(405, { error: "Only POST requests are allowed." });
  }

  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return reply(500, { error: "Supabase server configuration is missing." });
    }

    const authHeader = event.headers?.authorization || event.headers?.Authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return reply(401, { error: "Please sign in before generating narration." });
    }

    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: serviceKey,
        Authorization: authHeader
      }
    });
    if (!authResponse.ok) {
      return reply(401, { error: "Your session is invalid or expired. Please sign in again." });
    }

    const user = await authResponse.json();
    if (!user.id) {
      return reply(401, { error: "Unable to verify your account." });
    }

    if (Buffer.byteLength(event.body || "", "utf8") > 16_000) {
      return reply(413, { error: "Narration request is too large." });
    }

    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return badRequest("Invalid request body.");
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return badRequest("Invalid request body.");
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    const language = body.language || "twi";
    const voice = body.voice || "abena_twi_medium";

    if (!text) return badRequest("Please provide text to narrate.");
    if (text.length > 500) {
      return badRequest("Please use 500 characters or fewer per narration request.");
    }


    if (ABENA_VOICES[language]) {
      if (!ABENA_VOICES[language].includes(voice)) {
        return badRequest("That voice is not available for the selected language.");
      }

      const usageId = crypto.randomUUID();
      const dailyLimit = Number.parseInt(process.env.AUDIO_DAILY_LIMIT || "10", 10);
      if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000) {
        return reply(500, { error: "Audio usage limits are not configured correctly." });
      }
      const usageUrl = supabaseUrl + "/rest/v1/rpc/ks_media_usage_action";
      const usageHeaders = { apikey: serviceKey, Authorization: "Bearer " + serviceKey, "Content-Type": "application/json" };
      const reservation = await fetch(usageUrl, { method: "POST", headers: usageHeaders, body: JSON.stringify({
        p_user_id: user.id, p_media_type: "audio", p_daily_limit: dailyLimit, p_reference_id: usageId, p_action: "reserve"
      }) });
      const reservationData = await reservation.json().catch(() => null);
      if (!reservation.ok || reservationData?.success !== true) {
        return reply(reservationData?.error === "daily_limit_reached" ? 429 : 503, {
          error: reservationData?.error === "daily_limit_reached"
            ? "You have reached your daily narration limit (" + dailyLimit + "). Try again tomorrow."
            : "Audio usage limits are unavailable. Please try again later."
        });
      }
      const finishUsage = async (action) => {
        const result = await fetch(usageUrl, { method: "POST", headers: usageHeaders, body: JSON.stringify({
          p_user_id: user.id, p_media_type: "audio", p_daily_limit: dailyLimit, p_reference_id: usageId, p_action: action
        }) });
        const resultData = await result.json().catch(() => null);
        if (!result.ok || resultData?.success !== true) console.error("Audio quota update failed:", resultData);
      };

      let response;
      try {
        response = await fetch(ABENA_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, voice, speed: 1.0 })
        });
      } catch (providerError) {
        await finishUsage("release");
        throw providerError;
      }
      const data = await response.json().catch(() => ({}));

      if (!response.ok || data.status !== "success" || !data.audio_base64) {
        console.error("Abena TTS error:", data);
        await finishUsage("release");
        return reply(response.status === 429 || response.status === 503 ? 503 : 502, {
          error: "The Abena voice service could not generate narration. Please try again."
        });
      }

      await finishUsage("consume");
      return reply(200, {
        audio_base64: data.audio_base64,
        mime_type: data.mime_type || "audio/wav",
        duration_seconds: data.duration_seconds,
        voice: data.voice || voice,
        provider: "abena"
      });
    }

    return badRequest("Choose a language supported by Abena: English, Twi, Fante, Ghanaian Pidgin, Ewe, Hausa, Swahili, Yoruba or Nigerian Pidgin.");
  } catch (error) {
    console.error("Narration error:", error);
    return reply(500, {
      error: "Narration generation failed. Please try again."
    });
  }
};
