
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
    const voice = body.voice || "abena_twi_medium";

    const allowedVoices = [
      "abena_twi_medium",
      "ama_twi_medium",
      "yaa_twi_medium",
      "kofi_twi_medium"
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

    if (!allowedVoices.includes(voice)) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: "Invalid narrator voice."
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
