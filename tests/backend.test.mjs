import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handler as story } from "../netlify/functions/generate-story.mjs";
import { handler as video } from "../netlify/functions/generate-video.mjs";
import { handler as audio } from "../netlify/functions/generate-audio.mjs";

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

function setTestEnv() {
  process.env.SUPABASE_URL = "https://unit-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-service-key";
  process.env.GEMINI_API_KEY = "unit-test-gemini-key";
  process.env.STORY_CREDIT_COST = "2";
  process.env.AGNES_API_KEY = "unit-test-agnes-key";
}

function signTestJobToken(userId, videoId) {
  const payload = Buffer.from(JSON.stringify({ sub: userId, videoId, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  const signature = createHmac("sha256", "unit-test-service-key").update(payload).digest("base64url");
  return payload + "." + signature;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function event(method, body, extra = {}) {
  return {
    httpMethod: method,
    headers: {},
    body: body === undefined ? undefined : JSON.stringify(body),
    ...extra
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

test("Story: rejects non-POST methods without calling providers", async () => {
  setTestEnv();
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected fetch"); };
  const result = await story(event("GET"));
  assert.equal(result.statusCode, 405);
  assert.equal(calls, 0);
});

test("Story: requires a signed-in user", async () => {
  setTestEnv();
  globalThis.fetch = async () => { throw new Error("fetch should not be called"); };
  const result = await story(event("POST", { prompt: "A story" }));
  assert.equal(result.statusCode, 401);
});

test("Story: rejects an empty prompt after authentication", async () => {
  setTestEnv();
  globalThis.fetch = async () => jsonResponse({ id: "test-user" });
  const result = await story({
    ...event("POST", { prompt: "  " }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
});

test("Story: completes a generation and returns its result", async () => {
  setTestEnv();
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/rpc/ks_process_credits")) return jsonResponse({ success: true });
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return jsonResponse({ candidates: [{ content: { parts: [{ text: "A test story." }] } }] });
    }
    throw new Error("Unexpected URL: " + url);
  };
  const result = await story({
    ...event("POST", { prompt: "A brave child saves a village", language: "English" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  const data = JSON.parse(result.body);
  assert.equal(result.statusCode, 200);
  assert.equal(data.story, "A test story.");
  assert.equal(data.creditsUsed, 2);
  assert.ok(data.generationId);
  assert.equal(calls, 3);
});

test("Video: rejects unsupported methods", async () => {
  setTestEnv();
  const result = await video(event("PUT"));
  assert.equal(result.statusCode, 405);
});

test("Video: requires authentication before contacting Agnes", async () => {
  setTestEnv();
  globalThis.fetch = async () => { throw new Error("provider must not be called"); };
  const result = await video(event("POST", { prompt: "A short scene", duration: 4 }));
  assert.equal(result.statusCode, 401);
});

test("Video: validates prompt and duration without creating a paid job", async () => {
  setTestEnv();
  globalThis.fetch = async () => jsonResponse({ id: "test-user" });
  const result = await video({
    ...event("POST", { prompt: "tiny", duration: 4 }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
});

test("Video: creates a text-to-video job and returns its ID", async () => {
  setTestEnv();
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).endsWith("/v1/videos")) return jsonResponse({ video_id: "video-test-123", status: "queued" });
    throw new Error("Unexpected URL: " + url);
  };
  const result = await video({
    ...event("POST", { prompt: "A cinematic sunrise over Accra", duration: 4, aspectRatio: "16:9" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 200);
  assert.equal(typeof JSON.parse(result.body).job_token, "string");
  assert.equal(JSON.parse(result.body).video_id, undefined);
  assert.equal(calls, 4);
});

test("Video: polls an existing job and normalizes its response", async () => {
  setTestEnv();
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/agnesapi?")) return jsonResponse({ status: "completed", progress: 100, url: "https://example.invalid/video.mp4" });
    throw new Error("Unexpected URL: " + url);
  };
  const result = await video({
    ...event("GET", undefined, { queryStringParameters: { job_token: signTestJobToken("test-user", "video-test-123") } }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  const data = JSON.parse(result.body);
  assert.equal(result.statusCode, 200);
  assert.equal(data.status, "completed");
  assert.equal(data.progress, 100);
  assert.equal(data.video_url, "https://example.invalid/video.mp4");
});

test("Audio: rejects non-POST methods", async () => {
  const result = await audio(event("GET"));
  assert.equal(result.statusCode, 405);
});

test("Audio: requires a signed-in user", async () => {
  setTestEnv();
  globalThis.fetch = async () => { throw new Error("provider must not be called"); };
  const result = await audio(event("POST", { text: "Maakye" }));
  assert.equal(result.statusCode, 401);
});

test("Audio: rejects empty text after authentication", async () => {
  setTestEnv();
  globalThis.fetch = async () => jsonResponse({ id: "test-user" });
  const result = await audio({
    ...event("POST", { text: "   " }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
});

test("Audio: rejects a voice that does not belong to the selected language", async () => {
  setTestEnv();
  globalThis.fetch = async () => jsonResponse({ id: "test-user" });
  const result = await audio({
    ...event("POST", { text: "Hello there", language: "twi", voice: "not-a-twi-voice" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
});

test("Audio: generates narration through Abena and returns audio data", async () => {
  setTestEnv();
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls++;
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    assert.equal(String(url), "https://abena.mobobi.com/playground/api/v1/tts/synthesize/");
    const sent = JSON.parse(options.body);
    assert.equal(sent.text, "Maakye");
    assert.equal(sent.voice, "abena_twi_medium");
    return jsonResponse({ status: "success", audio_base64: "dGVzdA==", mime_type: "audio/wav" });
  };
  const result = await audio({
    ...event("POST", { text: "Maakye", language: "twi", voice: "abena_twi_medium" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  const data = JSON.parse(result.body);
  assert.equal(result.statusCode, 200);
  assert.equal(data.provider, "abena");
  assert.equal(data.audio_base64, "dGVzdA==");
  assert.equal(calls, 4);
});


test("Story: refunds reserved credits when Gemini fails", async () => {
  setTestEnv();
  let calls = 0;
  let refundPayload;
  globalThis.fetch = async (url, options = {}) => {
    calls++;
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/rpc/ks_process_credits")) {
      const payload = JSON.parse(options.body);
      if (payload.p_type === "refund") refundPayload = payload;
      return jsonResponse({ success: true });
    }
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return jsonResponse({ error: { message: "Simulated provider failure" } }, 500);
    }
    throw new Error("Unexpected URL: " + url);
  };
  const result = await story({
    ...event("POST", { prompt: "A story that will fail" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 500);
  assert.equal(calls, 4);
  assert.equal(refundPayload.p_amount, 2);
  assert.equal(refundPayload.p_type, "refund");
});

test("Video: rejects an invalid reference image before contacting Agnes", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Agnes must not be called");
  };
  const result = await video({
    ...event("POST", { prompt: "Animate this reference image", duration: 4, mode: "image", imageData: "not-an-image" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});

test("Video: reports provider failures without exposing provider internals", async () => {
  setTestEnv();
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    return jsonResponse({ message: "Simulated Agnes outage" }, 503);
  };
  const result = await video({
    ...event("POST", { prompt: "A cinematic mountain sunrise", duration: 4, aspectRatio: "16:9" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 500);
  assert.equal(JSON.parse(result.body).error, "Video generation failed. Please try again.");
  assert.equal(JSON.stringify(result.body).includes("Simulated Agnes outage"), false);
});

test("Audio: rejects an expired session without calling Abena", async () => {
  setTestEnv();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({ message: "Invalid token" }, 401);
  };
  const result = await audio({
    ...event("POST", { text: "Maakye" }),
    headers: { authorization: "Bearer expired-token" }
  });
  assert.equal(result.statusCode, 401);
  assert.equal(calls, 1);
});

test("Frontend: Voice Studio sends an authenticated request", async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /postAuthenticatedFunction\(API\.audio,payload\)/);
  assert.doesNotMatch(html, /postFunction\(API\.audio,payload\)/);
});


test("Story: stops before Gemini when credit reservation is rejected", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/rpc/ks_process_credits")) return jsonResponse({ success: false }, 402);
    if (String(url).includes("generativelanguage.googleapis.com")) providerCalls++;
    throw new Error("Unexpected request");
  };
  const result = await story({
    ...event("POST", { prompt: "A story that should not be generated" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 402);
  assert.equal(providerCalls, 0);
});

test("Video: rejects a missing job ID before contacting Agnes", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Agnes must not be called");
  };
  const result = await video({
    ...event("GET", undefined, { queryStringParameters: {} }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 403);
  assert.equal(providerCalls, 0);
});

test("Audio: rejects narration over 500 characters before calling Abena", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Abena must not be called");
  };
  const result = await audio({
    ...event("POST", { text: "a".repeat(501), language: "twi", voice: "abena_twi_medium" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});


test("Preview frontend: Voice Studio sends an authenticated request", async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../public/preview/index.html", import.meta.url), "utf8");
  assert.equal(html.includes("postAuthenticatedFunction(API.audio,payload)"), true);
  assert.equal(html.includes("postFunction(API.audio,payload)"), false);
});


test("Story: does not call Gemini when credit RPC returns success false with HTTP 200", async () => {
  setTestEnv();
  let geminiCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/rpc/ks_process_credits")) return jsonResponse({ success: false });
    if (String(url).includes("generativelanguage.googleapis.com")) geminiCalls++;
    throw new Error("Unexpected request");
  };
  const result = await story({
    ...event("POST", { prompt: "A story that must not run without credits" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 402);
  assert.equal(geminiCalls, 0);
});

test("Frontend: inline scripts parse in both main and preview pages", async () => {
  const { readFile } = await import("node:fs/promises");
  const vm = await import("node:vm");
  for (const file of ["../public/index.html", "../public/preview/index.html"]) {
    const html = await readFile(new URL(file, import.meta.url), "utf8");
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length > 0, file + " should contain an inline script");
    for (const block of scripts) {
      if (block[1].trim()) new vm.Script(block[1], { filename: file });
    }
  }
});


test("Frontend: both pages clearly distinguish story credits from inactive paid plans", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["../public/index.html", "../public/preview/index.html"]) {
    const html = await readFile(new URL(file, import.meta.url), "utf8");
    assert.equal(html.includes("Story generation uses the Supabase credit balance configured for your account"), true);
    assert.equal(html.includes("No prices, payments, credit deductions"), false);
  }
});

 
test("Frontend: both pages have valid DOM references and wired inline handlers", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["../public/index.html", "../public/preview/index.html"]) {
    const html = await readFile(new URL(file, import.meta.url), "utf8");
    const ids = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]));
    const refs = [...html.matchAll(/\$\(["']([^"']+)["']\)/g)].map(match => match[1]);
    const missing = [...new Set(refs.filter(id => !ids.has(id)))];
    assert.deepEqual(missing, [], file + " contains missing element references");
    const functions = new Set([...html.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map(match => match[1]));
    const handlers = [...html.matchAll(/on(?:click|change|input|submit)=["']([^"']+)["']/gi)].map(match => match[1]);
    const unknown = [...new Set(handlers.map(handler => handler.match(/^\s*([A-Za-z_$][\w$]*)\s*\(/)?.[1]).filter(Boolean).filter(name => !functions.has(name) && !["alert", "confirm"].includes(name)))];
    assert.deepEqual(unknown, [], file + " contains inline handlers without a function");
  }
});

test("Preview frontend: app markup and logic match main apart from isolated storage keys", async () => {
  const { readFile } = await import("node:fs/promises");
  const main = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  let preview = await readFile(new URL("../public/preview/index.html", import.meta.url), "utf8");
  const marker = '<div class="app">';
  preview = preview.slice(preview.indexOf(marker));
  const mainApp = main.slice(main.indexOf(marker));
  preview = preview.replaceAll("kingsley_preview_projects", "kingsley_projects")
    .replaceAll("kingsley_preview_generations", "kingsley_generations")
    .replaceAll("kingsley_preview_plan", "kingsley_plan");
  // The preview intentionally has a safer CDN loader with per-host timeouts;
  // compare the shared app after normalizing that isolated loader difference.
  const loaderPattern = /async function loadSupabaseLibrary\(\)\{[\s\S]*?\n\}/;
  assert.match(mainApp, loaderPattern);
  assert.match(preview, loaderPattern);
  preview = preview.replace(loaderPattern, mainApp.match(loaderPattern)[0]);
  assert.equal(preview, mainApp);
});


test("Audio: sanitizes provider error details before returning them to visitors", async () => {
  setTestEnv();
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    return jsonResponse({ message: "Internal provider stack trace and account details" }, 500);
  };
  const result = await audio({
    ...event("POST", { text: "Maakye", language: "twi", voice: "abena_twi_medium" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 502);
  assert.equal(JSON.parse(result.body).error, "The Abena voice service could not generate narration. Please try again.");
  assert.equal(result.body.includes("Internal provider stack trace"), false);
});


test("Story: rejects malformed JSON without reserving credits", async () => {
  setTestEnv();
  let creditCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/rpc/ks_process_credits")) creditCalls++;
    throw new Error("Unexpected request");
  };
  const result = await story({
    ...event("POST"),
    body: "{not-json",
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(creditCalls, 0);
});

test("Video: rejects malformed JSON without creating a paid job", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Provider must not be called");
  };
  const result = await video({
    ...event("POST"),
    body: "{not-json",
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});

test("Audio: rejects malformed JSON without contacting Abena", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Provider must not be called");
  };
  const result = await audio({
    ...event("POST"),
    body: "{not-json",
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});


test("Deployment: Netlify security headers protect pages from framing and MIME sniffing", async () => {
  const { readFile } = await import("node:fs/promises");
  const headers = await readFile(new URL("../public/_headers", import.meta.url), "utf8");
  assert.ok(headers.includes("X-Content-Type-Options: nosniff"));
  assert.ok(headers.includes("X-Frame-Options: DENY"));
  assert.ok(headers.includes("frame-ancestors 'none'"));
  assert.ok(headers.includes("Referrer-Policy: strict-origin-when-cross-origin"));
  assert.ok(headers.includes("Strict-Transport-Security: max-age=31536000"));
});

test("Deployment: Content Security Policy allows required app services without eval", async () => {
  const { readFile } = await import("node:fs/promises");
  const headers = await readFile(new URL("../public/_headers", import.meta.url), "utf8");
  const scriptPolicy = headers.slice(headers.indexOf("Content-Security-Policy:"));
  assert.ok(scriptPolicy.includes("script-src"));
  assert.ok(scriptPolicy.includes("https://cdn.jsdelivr.net"));
  assert.ok(scriptPolicy.includes("https://unpkg.com"));
  assert.ok(scriptPolicy.includes("https://*.supabase.co"));
  assert.ok(scriptPolicy.includes("media-src"));
  assert.equal(scriptPolicy.includes("unsafe-eval"), false);
});


test("Video: refuses to poll a job token issued to another account", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "different-user" });
    providerCalls++;
    throw new Error("Agnes must not be called for another user's job");
  };
  const result = await video({
    ...event("GET", undefined, {
      queryStringParameters: { job_token: signTestJobToken("test-user", "private-video-123") }
    }),
    headers: { authorization: "Bearer another-user-token" }
  });
  assert.equal(result.statusCode, 403);
  assert.equal(providerCalls, 0);
});

test("Video: rejects unsigned job IDs without contacting Agnes", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Agnes must not be called for unsigned job IDs");
  };
  const result = await video({
    ...event("GET", undefined, { queryStringParameters: { video_id: "guessable-id" } }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 403);
  assert.equal(providerCalls, 0);
});


test("Frontend: video polling uses the account-bound job token", async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.ok(html.includes("checkVideoStatus(jobToken)"));
  assert.ok(html.includes("job_token="));
  assert.equal(html.includes("checkVideoStatus(videoId)"), false);
});


test("Story: reports a failed credit refund even when the RPC returns HTTP 200", async () => {
  setTestEnv();
  const originalConsoleError = console.error;
  let refundFailureLogged = false;
  console.error = (...args) => {
    if (String(args[0]).includes("Story refund failed")) refundFailureLogged = true;
  };
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/rpc/ks_process_credits")) {
      const payload = JSON.parse(options.body);
      return payload.p_type === "refund"
        ? jsonResponse({ success: false })
        : jsonResponse({ success: true });
    }
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return jsonResponse({ error: { message: "Simulated generation failure" } }, 500);
    }
    throw new Error("Unexpected URL: " + url);
  };
  try {
    const result = await story({
      ...event("POST", { prompt: "A story whose refund fails" }),
      headers: { authorization: "Bearer unit-test-token" }
    });
    assert.equal(result.statusCode, 500);
    assert.equal(refundFailureLogged, true);
  } finally {
    console.error = originalConsoleError;
  }
});


test("Video: sanitizes provider status errors and rejects insecure media URLs", async () => {
  setTestEnv();
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).includes("/agnesapi?")) {
      return jsonResponse({
        status: "failed",
        progress: 150,
        url: "http://unsafe.example/video.mp4",
        error: "Internal provider diagnostics and account data"
      });
    }
    throw new Error("Unexpected URL: " + url);
  };
  const result = await video({
    ...event("GET", undefined, {
      queryStringParameters: { job_token: signTestJobToken("test-user", "video-test-456") }
    }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  const data = JSON.parse(result.body);
  assert.equal(result.statusCode, 200);
  assert.equal(data.status, "failed");
  assert.equal(data.progress, 100);
  assert.equal(data.video_url, "");
  assert.equal(data.error, "Agnes could not complete this video. Please try again.");
  assert.equal(result.body.includes("Internal provider diagnostics"), false);
});


test("Story: rejects oversized JSON before calling Gemini or the credit RPC", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("No provider or credit call expected");
  };
  const result = await story({
    ...event("POST", { prompt: "x".repeat(21_000) }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 413);
  assert.equal(providerCalls, 0);
});

test("Story: rejects unsupported language values", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("No provider or credit call expected");
  };
  const result = await story({
    ...event("POST", { prompt: "A valid story prompt", language: "javascript:malicious" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});

test("Video: rejects oversized request bodies before contacting Agnes", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("No provider call expected");
  };
  const result = await video({
    ...event("POST", { prompt: "x".repeat(5_000_100), duration: 8 }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 413);
  assert.equal(providerCalls, 0);
});

test("Video: rejects non-object JSON payloads", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("No provider call expected");
  };
  const result = await video({
    httpMethod: "POST",
    headers: { authorization: "Bearer unit-test-token" },
    body: JSON.stringify(["not", "an", "object"])
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});

test("Audio: rejects oversized request bodies before contacting Abena", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("No provider call expected");
  };
  const result = await audio({
    ...event("POST", { text: "x".repeat(16_100) }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 413);
  assert.equal(providerCalls, 0);
});

test("Audio: rejects non-object JSON payloads", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("No provider call expected");
  };
  const result = await audio({
    httpMethod: "POST",
    headers: { authorization: "Bearer unit-test-token" },
    body: JSON.stringify(["not", "an", "object"])
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});


test("Frontend: narration voice choices update to match the selected language", async () => {
  const { readFile } = await import("node:fs/promises");
  const main = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const preview = await readFile(new URL("../public/preview/index.html", import.meta.url), "utf8");
  const audioBackend = await readFile(new URL("../netlify/functions/generate-audio.mjs", import.meta.url), "utf8");
  for (const html of [main, preview]) {
    assert.ok(html.includes('id="audioLanguage" onchange="updateAudioVoices()"'));
    assert.ok(html.includes("function updateAudioVoices()"));
    for (const voice of [
      "abena_twi_medium", "ama_twi_medium", "yaa_twi_medium", "kofi_twi_medium",
      "akua_eng_medium", "kwabena_eng_medium", "maame_fante_medium",
      "kobby_gpe_medium", "mawuli_ewe", "abubakar_hau", "amani_swh",
      "folami_yor", "james_pcm_medium"
    ]) assert.ok(html.includes(voice), "Missing frontend voice: " + voice);
  }
  for (const voice of [
    "abena_twi_medium", "ama_twi_medium", "yaa_twi_medium", "kofi_twi_medium",
    "akua_eng_medium", "kwabena_eng_medium", "maame_fante_medium",
    "kobby_gpe_medium", "mawuli_ewe", "abubakar_hau", "amani_swh",
    "folami_yor", "james_pcm_medium"
  ]) assert.ok(audioBackend.includes(voice), "Backend does not accept voice: " + voice);
});


test("Frontend: local project rendering filters malformed records and unsafe media URLs", async () => {
  const { readFile } = await import("node:fs/promises");
  const main = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const preview = await readFile(new URL("../public/preview/index.html", import.meta.url), "utf8");
  for (const html of [main, preview]) {
    assert.match(html, /Array\.isArray\(projects\)\?projects\.filter\(project=>project&&typeof project==="object"&&typeof project\.type==="string"\):\[\]/);
    assert.match(html, /return candidates\.find\(v=>typeof v==="string"&&\/\^https:/);
    assert.ok(html.includes('typeof project.url==="string"&&/^https:'));
    assert.ok(html.includes('open.rel="noopener noreferrer"'));
  }
});


test("Video: rejects malformed base64 image data before contacting Agnes", async () => {
  setTestEnv();
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Agnes must not be called for malformed image data");
  };
  const result = await video({
    ...event("POST", {
      prompt: "Animate this reference image",
      duration: 4,
      mode: "image",
      imageData: "data:image/png;base64,not valid base64!"
    }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 400);
  assert.equal(providerCalls, 0);
});

test("Video: rejects malformed provider job IDs before issuing a job token", async () => {
  setTestEnv();
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    if (String(url).endsWith("/v1/videos")) return jsonResponse({ video_id: { internal: "object" } });
    throw new Error("Unexpected URL: " + url);
  };
  const result = await video({
    ...event("POST", { prompt: "A cinematic sunrise over Accra", duration: 4, aspectRatio: "16:9" }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 502);
  assert.equal(JSON.parse(result.body).job_token, undefined);
});


test("Video: rejects expired job tokens before contacting Agnes", async () => {
  setTestEnv();
  const payload = Buffer.from(JSON.stringify({
    sub: "test-user",
    videoId: "expired-video",
    exp: Math.floor(Date.now() / 1000) - 1
  })).toString("base64url");
  const signature = createHmac("sha256", "unit-test-service-key").update(payload).digest("base64url");
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/v1/user")) return jsonResponse({ id: "test-user" });
    if (String(url).includes("/rpc/ks_media_usage_action")) return jsonResponse({ success: true });
    providerCalls++;
    throw new Error("Agnes must not be called for expired jobs");
  };
  const result = await video({
    ...event("GET", undefined, { queryStringParameters: { job_token: payload + "." + signature } }),
    headers: { authorization: "Bearer unit-test-token" }
  });
  assert.equal(result.statusCode, 403);
  assert.equal(providerCalls, 0);
});


test("Deployment: Netlify publishes only the public directory and keeps functions outside it", async () => {
  const { readFile, stat } = await import("node:fs/promises");
  const config = await readFile(new URL("../netlify.toml", import.meta.url), "utf8");
  assert.match(config, /publish\s*=\s*"public"/);
  assert.match(config, /functions\s*=\s*"netlify\/functions"/);
  await stat(new URL("../public/index.html", import.meta.url));
  await stat(new URL("../public/preview/index.html", import.meta.url));
  await stat(new URL("../public/_headers", import.meta.url));
  await stat(new URL("../netlify/functions/generate-story.mjs", import.meta.url));
  await stat(new URL("../netlify/functions/generate-video.mjs", import.meta.url));
  await stat(new URL("../netlify/functions/generate-audio.mjs", import.meta.url));
});


test("Frontend: does not embed server-side credentials or common provider secret keys", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const path of ["../public/index.html", "../public/preview/index.html"]) {
    const html = await readFile(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(html, /SUPABASE_SERVICE_ROLE_KEY\s*=/);
    assert.doesNotMatch(html, /GEMINI_API_KEY\s*=/);
    assert.doesNotMatch(html, /AGNES_API_KEY\s*=/);
    assert.doesNotMatch(html, /AIza[0-9A-Za-z_-]{25,}/);
    assert.doesNotMatch(html, /sk-[A-Za-z0-9]{24,}/);
  }
});


test("Frontend: password reset requests and recovery updates are wired on both pages", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const path of ["../public/index.html", "../public/preview/index.html"]) {
    const html = await readFile(new URL(path, import.meta.url), "utf8");
    assert.ok(html.includes('onclick="requestPasswordReset()"'));
    assert.ok(html.includes('id="passwordRecoveryForm"'));
    assert.ok(html.includes('onclick="completePasswordReset()"'));
    assert.ok(html.includes('auth.resetPasswordForEmail(email,{redirectTo:window.location.origin})'));
    assert.ok(html.includes('auth.updateUser({password})'));
    assert.ok(html.includes('event==="PASSWORD_RECOVERY"'));
    assert.ok(html.indexOf("auth.onAuthStateChange") < html.indexOf("auth.getSession()"));
  }
});
