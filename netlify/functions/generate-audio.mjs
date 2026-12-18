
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

    const response = await fetch(
      "https://abena.mobobi.com/playground/api/v1/tts/synthesize/",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          text,
          voice,
          speed: 1.0
        })
      }
    );

    const data = await response.json();

    if (!response.ok || data.status !== "success") {
      return {
        statusCode: 502,
        headers,
        body: JSON.stringify({
          error: data.message || "Narration generation failed."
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
