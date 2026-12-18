
import { randomUUID } from "node:crypto";

export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json"
  };

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({
        error: "Only POST requests are allowed."
      })
    };
  }

  try {
    const body = JSON.parse(event.body || "{}");

    const text = body.text;
    const requestedVoice = String(body.voice || "female").toLowerCase();
    const language = String(body.language || "Twi (Akan)").trim().toLowerCase();
    const voiceMap = {
      "english": { female: "akua_eng_medium", male: "kwabena_eng_medium" },
      "twi (akan)": { female: "abena_twi_medium", male: "kofi_twi_medium" },
      "twi": { female: "abena_twi_medium", male: "kofi_twi_medium" },
      "ewe": { male: "mawuli_ewe" },
      "hausa": { male: "abubakar_hau" }
    };
    const languageVoices = voiceMap[language];
    const voice = languageVoices?.[requestedVoice] ||
      (languageVoices && Object.values(languageVoices).includes(requestedVoice) ? requestedVoice : "");
    const allowedVoices = [
      "akua_eng_medium", "kwabena_eng_medium",
      "abena_twi_medium", "ama_twi_medium", "yaa_twi_medium", "kofi_twi_medium",
      "mawuli_ewe", "abubakar_hau"
    ];

    if (!text || typeof text !== "string") {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: "Please provide text to narrate."
        })
      };
    }

    if (text.length > 500) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: "Please use 500 characters or fewer per narration request."
        })
      };
    }

    if (!voice || !allowedVoices.includes(voice)) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: languageVoices
            ? "The selected voice is not available for " + body.language + ". Choose a supported voice and gender."
            : "The speech provider does not currently support " + (body.language || "this language") + ". Available languages include English, Twi (Akan), Ewe and Hausa."
        })
      };
    }

    // Keep this request below the synchronous Netlify function gateway limit.
    // The provider may take longer on a cold voice; fail cleanly rather than letting
    // the gateway return an HTML 504 page to the studio.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 18000);
    let response;
    let raw;
    try {
      response = await fetch(
        "https://abena.mobobi.com/playground/api/v1/tts/synthesize/",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
            ...(process.env.ABENA_API_KEY
              ? { "Authorization": `Bearer ${process.env.ABENA_API_KEY}`, "Idempotency-Key": randomUUID() }
              : {})
          },
          body: JSON.stringify({ text, voice, speed: 1.0 }),
          signal: controller.signal
        }
      );
      raw = await response.text();
    } catch (providerError) {
      if (providerError.name === "AbortError") {
        return {
          statusCode: 504,
          headers,
          body: JSON.stringify({
            error: "The speech provider took too long to respond. Please wait briefly and try again."
          })
        };
      }
      throw providerError;
    } finally {
      clearTimeout(timeout);
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return {
        statusCode: 502,
        headers,
        body: JSON.stringify({
          error: "The speech provider returned an unreadable response. Please try again shortly."
        })
      };
    }

    if (!response.ok || data.status !== "success") {
      const retryAfter = response.headers.get("retry-after");
      return {
        statusCode: [401, 402, 429, 503].includes(response.status) ? response.status : 502,
        headers: retryAfter ? { ...headers, "Retry-After": retryAfter } : headers,
        body: JSON.stringify({
          error: data.message || data.error || "Narration generation failed.",
          retry_after: retryAfter || undefined
        })
      };
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        audio_base64: data.audio_base64,
        mime_type: data.mime_type || "audio/wav",
        duration_seconds: data.duration_seconds,
        voice: data.voice
      })
    };

  } catch (error) {
    console.error("Narration error:", error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: error.message || "Something went wrong."
      })
    };
  }
};
