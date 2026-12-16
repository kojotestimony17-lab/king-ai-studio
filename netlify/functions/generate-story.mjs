
export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  };

  const reply = (statusCode, data) => ({
    statusCode,
    headers,
    body: JSON.stringify(data)
  });

  if (event.httpMethod !== "POST") {
    return reply(405, {
      error: "Only POST requests are allowed."
    });
  }

  let userId;
  let generationId;
  let creditsReserved = false;
  let creditCost;

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      throw new Error("Gemini API key is missing from Netlify.");
    }

    if (!supabaseUrl || !serviceKey) {
      throw new Error("Supabase server configuration is missing.");
    }

    creditCost = Number(process.env.STORY_CREDIT_COST);

    if (!Number.isSafeInteger(creditCost) || creditCost <= 0) {
      throw new Error("STORY_CREDIT_COST must be configured as a positive whole number.");
    }

    const authHeader = event.headers?.authorization ||
      event.headers?.Authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      return reply(401, {
        error: "Please sign in before generating a story."
      });
    }

    const accessToken = authHeader.substring(7);

    // Verify the customer's Supabase session.
    const authResponse = await fetch(
      `${supabaseUrl}/auth/v1/user`,
      {
        headers: {
          "apikey": serviceKey,
          "Authorization": `Bearer ${accessToken}`
        }
      }
    );

    if (!authResponse.ok) {
      return reply(401, {
        error: "Your session is invalid or expired. Please sign in again."
      });
    }

    const user = await authResponse.json();
    userId = user.id;

    if (!userId) {
      return reply(401, {
        error: "Unable to verify your account."
      });
    }

    if (Buffer.byteLength(event.body || "", "utf8") > 20_000) {
      return reply(413, { error: "Story request is too large." });
    }

    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return reply(400, {
        error: "Invalid request."
      });
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply(400, { error: "Invalid request." });
    }

    const prompt = body.prompt;
    const allowedLanguages = ["English", "Twi (Akan)", "Ga", "Ewe", "Hausa", "Fante", "Dagbani", "French", "Spanish"];
    const language = body.language || "English";
    if (typeof language !== "string" || !allowedLanguages.includes(language)) {
      return reply(400, { error: "Please choose a supported story language." });
    }

    if (
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 10000
    ) {
      return reply(400, {
        error: "Please enter a valid story idea."
      });
    }

    generationId = crypto.randomUUID();

    // Deduct credits securely before calling Gemini.
    const debitResponse = await fetch(
      `${supabaseUrl}/rest/v1/rpc/ks_process_credits`,
      {
        method: "POST",
        headers: {
          "apikey": serviceKey,
          "Authorization": `Bearer ${serviceKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          p_user_id: userId,
          p_amount: -creditCost,
          p_type: "generation",
          p_reference_id: generationId,
          p_description: "AI story generation"
        })
      }
    );

    const debitData = await debitResponse.json().catch(() => null);

    if (!debitResponse.ok || debitData?.success !== true) {
      console.error("Credit deduction failed:", debitData);

      return reply(402, {
        error: "You do not have enough credits, or your credit account is unavailable."
      });
    }

    creditsReserved = true;

    // Generate the story.
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=" + apiKey,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text:
                "Write a complete, original and engaging story in " +
                language +
                ". Include a clear beginning, middle and ending, " +
                "interesting characters, dialogue, vivid scenes, " +
                "and a meaningful lesson. Do not write a project brief.\n\n" +
                "Story idea:\n" + prompt
            }]
          }],
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 4096
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Gemini API error:", data);
      throw new Error(
        data.error?.message || "Gemini could not generate the story."
      );
    }

    const story = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("\n")
      .trim();

    if (!story) {
      throw new Error("Gemini returned an empty story.");
    }

    return reply(200, {
      story,
      creditsUsed: creditCost,
      generationId
    });

  } catch (error) {
    console.error("Story generation error:", error);

    // Return the credits if generation failed.
    if (creditsReserved && userId && generationId) {
      try {
        const refundResponse = await fetch(
          `${supabaseUrl}/rest/v1/rpc/ks_process_credits`,
          {
            method: "POST",
            headers: {
              "apikey": serviceKey,
              "Authorization": `Bearer ${serviceKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              p_user_id: userId,
              p_amount: creditCost,
              p_type: "refund",
              p_reference_id: generationId,
              p_description: "Refund for failed story generation"
            })
          }
        );

        const refundData = await refundResponse.json().catch(() => null);
        if (!refundResponse.ok || refundData?.success !== true) {
          console.error("IMPORTANT: Story refund failed:", refundData);
        }
      } catch (refundError) {
        console.error("Story refund error:", refundError);
      }
    }

    return reply(500, {
      error: "Story generation failed. Please try again."
    });
  }
};
