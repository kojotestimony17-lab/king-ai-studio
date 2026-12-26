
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
    const requestedProvider = (() => { try { const value=JSON.parse(event.body || "{}").provider; return ["openai","gemini","cloudflare-glm-4.7"].includes(value)?value:"gemini"; } catch { return "gemini"; } })();
    const geminiApiKey = process.env.GEMINI_API_KEY;
    const openaiApiKey = process.env.OPENAI_API_KEY;
    const cloudflareAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const cloudflareApiToken = process.env.CLOUDFLARE_API_TOKEN;
    if (requestedProvider === "openai" && !openaiApiKey) throw new Error("OpenAI API key is missing from Netlify.");
    if (requestedProvider === "gemini" && !geminiApiKey) throw new Error("Gemini API key is missing from Netlify.");
    if (requestedProvider === "cloudflare-glm-4.7" && (!cloudflareAccountId || !cloudflareApiToken)) throw new Error("Cloudflare GLM-4.7-Flash is not fully connected. Add CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to Netlify environment variables.");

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

    // Generate with the selected provider. If Gemini is temporarily overloaded,
    // automatically fall back to GPT-6.1 Terra when its API key is configured.
    const storyInstruction = "Write a complete, original and engaging story in " + language +
      ". Include a clear beginning, middle and ending, interesting characters, dialogue, vivid scenes, and a meaningful lesson. Do not write a project brief.\\n\\nStory idea:\\n" + prompt;
    let story = "";
    let providerUsed = requestedProvider;
    let fallbackUsed = false;

    const generateWithOpenAI = async () => {
      failureStage = "OpenAI story generation";
      const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${openaiApiKey}` },
        body: JSON.stringify({ model: "gpt-6.1-terra", input: storyInstruction, max_output_tokens: 4096 })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error("OpenAI API error:", { status: response.status, error: data.error?.message });
        throw new Error(data.error?.message || "OpenAI could not generate the story.");
      }
      return (data.output_text || data.output?.flatMap(item => item.content || []).map(part => part.text || "").join("\\n") || "").trim();
    };

    const generateWithGemini = async () => {
      failureStage = "Gemini story generation";
      const geminiUrl = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=" + geminiApiKey;
      const geminiRequest = {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: storyInstruction }] }], generationConfig: { temperature: 0.8, maxOutputTokens: 4096 } })
      };
      let response, data;
      for (let attempt = 0; attempt < 2; attempt++) {
        response = await fetch(geminiUrl, geminiRequest);
        data = await response.json().catch(() => ({}));
        if (response.ok) break;
        const geminiMessage = data.error?.message || "";
        const temporaryCapacityIssue = response.status === 429 || response.status === 503 ||
          /high demand|overload|temporar(il)?y unavailable|resource exhausted/i.test(geminiMessage);
        if (!temporaryCapacityIssue || attempt === 1) {
          const error = new Error(geminiMessage || "Gemini could not generate the story.");
          error.temporaryCapacityIssue = temporaryCapacityIssue;
          console.error("Gemini API error:", data);
          throw error;
        }
        console.warn("Gemini is temporarily busy; retrying once.");
        await new Promise(resolve => setTimeout(resolve, 900));
      }
      return data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("\\n").trim() || "";
    };


    const generateWithCloudflareGLM = async () => {
      failureStage = "Cloudflare GLM-4.7-Flash story generation";
      const endpoint = "https://api.cloudflare.com/client/v4/accounts/" +
        encodeURIComponent(cloudflareAccountId) +
        "/ai/run/@cf/zai-org/glm-4.7-flash";
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${cloudflareApiToken}`
        },
        body: JSON.stringify({
          messages: [
            { role: "system", content: "You are a skilled multilingual screenwriter. Follow the requested language exactly." },
            { role: "user", content: storyInstruction }
          ],
          max_tokens: 4096,
          temperature: 0.8
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        const message = data.errors?.map(item => item.message).filter(Boolean).join("; ") ||
          data.error?.message || "Cloudflare GLM could not generate the story.";
        console.error("Cloudflare GLM API error:", { status: response.status, message });
        throw new Error(message);
      }
      return (
        data.result?.response ||
        data.result?.choices?.[0]?.message?.content ||
        data.response ||
        ""
      ).trim();
    };

    if (requestedProvider === "openai") {
      story = await generateWithOpenAI();
    } else if (requestedProvider === "cloudflare-glm-4.7") {
      providerUsed = "cloudflare-glm-4.7-flash";
      story = await generateWithCloudflareGLM();
    } else {
      try {
        story = await generateWithGemini();
      } catch (geminiError) {
        if (!geminiError.temporaryCapacityIssue) throw geminiError;

        if (cloudflareAccountId && cloudflareApiToken) {
          console.warn("Gemini is at capacity; falling back to Cloudflare GLM-4.7-Flash.");
          providerUsed = "cloudflare-glm-4.7-flash";
          fallbackUsed = true;
          try {
            story = await generateWithCloudflareGLM();
          } catch (glmError) {
            if (!openaiApiKey) throw glmError;
            console.warn("Cloudflare GLM failed; trying configured OpenAI fallback.");
            providerUsed = "openai";
            story = await generateWithOpenAI();
          }
        } else if (openaiApiKey) {
          console.warn("Gemini is at capacity; falling back to GPT-6.1 Terra.");
          providerUsed = "openai";
          fallbackUsed = true;
          story = await generateWithOpenAI();
        } else {
          throw geminiError;
        }
      }
    }

    if (!story) {
      throw new Error((providerUsed === "openai" ? "GPT-6.1 Terra" : "Gemini") + " returned an empty story.");
    }

    return reply(200, {
      story,
      creditsUsed: creditCost,
      generationId,
      providerUsed,
      fallbackUsed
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
