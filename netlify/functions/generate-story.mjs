
export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json"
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
  let failureStage = "configuration";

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

    failureStage = "session verification";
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

    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return reply(400, {
        error: "Invalid request."
      });
    }

    const prompt = body.prompt;
    const language = body.language || "English";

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
    failureStage = "credit reservation";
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

    if (!debitResponse.ok) {
      console.error("Credit deduction failed:", debitData);

      return reply(402, {
        error: "You do not have enough credits, or your credit account is unavailable."
      });
    }

    creditsReserved = true;

    // Generate the story.
    failureStage = "Gemini story generation";
    const geminiUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=" + apiKey;
    const geminiRequest = {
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
    };

    // Retry once when Gemini reports temporary overload or rate limiting.
    let response;
    let data;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(geminiUrl, geminiRequest);
      data = await response.json().catch(() => ({}));

      if (response.ok) break;

      const geminiMessage = data.error?.message || "";
      const temporaryCapacityIssue =
        response.status === 429 ||
        response.status === 503 ||
        /high demand|overload|temporar(il)?y unavailable|resource exhausted/i.test(geminiMessage);

      if (!temporaryCapacityIssue || attempt === 1) {
        console.error("Gemini API error:", data);
        throw new Error(
          geminiMessage || "Gemini could not generate the story."
        );
      }

      console.warn("Gemini is temporarily busy; retrying once.");
      await new Promise(resolve => setTimeout(resolve, 900));
    }

    if (!response?.ok) {
      throw new Error(data?.error?.message || "Gemini could not generate the story.");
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
    console.error("Story generation error at stage:", failureStage, error);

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

        if (!refundResponse.ok) {
          console.error(
            "IMPORTANT: Story refund failed:",
            await refundResponse.text()
          );
        }
      } catch (refundError) {
        console.error("Story refund error:", refundError);
      }
    }

    const safeDetail = String(error?.message || "Unknown server error")
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted API key]")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .slice(0, 300);

    return reply(500, {
      error: "Story generation failed.",
      details: `${failureStage}: ${safeDetail}`
    });
  }
};
