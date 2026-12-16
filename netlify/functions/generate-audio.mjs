const ABENA_URL = "https://abena.mobobi.com/playground/api/v1/tts/synthesize/";
const KHAYA_URL = "https://api.khaya.ai/tts/v1/synthesize";

const ABENA_VOICES = {
  twi: ["abena_twi_medium", "ama_twi_medium", "yaa_twi_medium", "kofi_twi_medium"],
  en: ["akua_eng_medium", "kwabena_eng_medium"],
  ewe: ["mawuli_ewe"],
  hau: ["abubakar_hau"]
};

const KHAYA_LANGUAGES = {
  gaa: "gaa",
  fra: "fra"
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
    const body = JSON.parse(event.body || "{}");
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

      const response = await fetch(ABENA_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice, speed: 1.0 })
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || data.status !== "success" || !data.audio_base64) {
        console.error("Abena TTS error:", data);
        return reply(response.status === 429 || response.status === 503 ? 503 : 502, {
          error: data.message || data.error || "The Abena voice service could not generate narration."
        });
      }

      return reply(200, {
        audio_base64: data.audio_base64,
        mime_type: data.mime_type || "audio/wav",
        duration_seconds: data.duration_seconds,
        voice: data.voice || voice,
        provider: "abena"
      });
    }

    if (KHAYA_LANGUAGES[language]) {
      const apiKey = process.env.KHAYA_API_KEY;
      if (!apiKey) {
        return reply(503, {
          error: "Ga and French narration need a KHAYA_API_KEY configured in Netlify. Your Twi, English, Ewe and Hausa options can use Abena."
        });
      }

      const speaker = ["female", "male_low", "male_high"].includes(body.speaker)
        ? body.speaker
        : "female";

      const response = await fetch(KHAYA_URL, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          text,
          language: KHAYA_LANGUAGES[language],
          speaker_id: speaker,
          format: "wav"
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error("Khaya TTS error:", response.status, errorText.slice(0, 1000));
        return reply(response.status === 429 || response.status === 402 || response.status === 403 ? response.status : 502, {
          error: "Khaya could not generate the narration (HTTP " + response.status + "). Check the Khaya API key and available credits."
        });
      }

      const audioBuffer = Buffer.from(await response.arrayBuffer());
      if (!audioBuffer.length) {
        return reply(502, { error: "Khaya returned an empty audio file." });
      }

      return reply(200, {
        audio_base64: audioBuffer.toString("base64"),
        mime_type: response.headers.get("content-type") || "audio/wav",
        voice: speaker,
        provider: "khaya"
      });
    }

    return badRequest("Choose one of the supported languages: English, Twi, Ga, Ewe, Hausa or French.");
  } catch (error) {
    console.error("Narration error:", error);
    return reply(500, {
      error: "Narration generation failed. Please try again."
    });
  }
};
