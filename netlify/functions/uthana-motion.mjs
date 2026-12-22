import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

const BUCKET = "frameza-motion-inputs";
const ENDPOINT = "https://uthana.com/graphql";
const CHARACTER_ID = "cXi2eAP19XwQ";
const reply = (statusCode, data, extra = {}) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  body: JSON.stringify(data)
});

async function verifyUser(event) {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const auth = event.headers?.authorization || event.headers?.Authorization;
  const publicKey = event.headers?.apikey || event.headers?.["x-supabase-apikey"];
  if (!url || !serviceKey) throw new Error("Supabase server configuration is missing.");
  if (!auth?.startsWith("Bearer ")) return null;
  const response = await fetch(url + "/auth/v1/user", {
    headers: { apikey: publicKey || serviceKey, Authorization: auth, Accept: "application/json" }
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("Supabase user verification failed:", response.status, detail.slice(0, 240));
    return null;
  }
  const user = await response.json().catch(() => null);
  return user?.id || null;
}

function uthanaAuth() {
  const key = process.env.UTHANA_API_KEY;
  if (!key) throw new Error("Uthana is not configured. Add UTHANA_API_KEY to Netlify.");
  return "Basic " + Buffer.from(key + ":", "utf8").toString("base64");
}

function signJobToken(userId, jobId, motionName) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId, jobId, motionName,
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
  })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload).digest("base64url");
  return payload + "." + signature;
}

function verifyJobToken(token, userId) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, supplied] = parts;
  const expected = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY).update(payload).digest();
  const actual = Buffer.from(supplied, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.sub !== userId || typeof data.jobId !== "string" ||
        !Number.isInteger(data.exp) || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch { return null; }
}

function storageHeaders() {
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!key) throw new Error("Supabase Storage secret key is missing. Add SUPABASE_SECRET_KEY to Netlify Deploy Previews.");
  // Supabase sb_secret_* keys are API keys, not JWTs. Send only as apikey.
  return { apikey: key };
}

async function createStorageUpload(path) {
  const response = await fetch(
    process.env.SUPABASE_URL + "/storage/v1/object/upload/sign/" + BUCKET + "/" + path.split("/").map(encodeURIComponent).join("/"),
    { method: "POST", headers: { ...storageHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ upsert: false }) }
  );
  const raw = await response.text().catch(() => "");
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch {}
  if (!response.ok || !data.token) {
    const detail = String(data.message || data.error || data.error_description || raw || "No token returned").slice(0, 220);
    console.error("Supabase signed upload URL failed:", response.status, detail);
    throw new Error("Supabase Storage upload setup failed (HTTP " + response.status + "): " + detail);
  }
  return data.token;
}

async function createStorageReadUrl(path) {
  const response = await fetch(
    process.env.SUPABASE_URL + "/storage/v1/object/sign/" + BUCKET + "/" + path.split("/").map(encodeURIComponent).join("/"),
    { method: "POST", headers: { ...storageHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 86400 }) }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.signedURL) {
    console.error("Supabase signed read URL failed:", response.status, data.message || data.error || "");
    throw new Error("Could not create a temporary private video link.");
  }
  return data.signedURL.startsWith("http") ? data.signedURL : process.env.SUPABASE_URL + "/storage/v1" + data.signedURL;
}

async function uthanaGraphQL(query, variables) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: uthanaAuth(), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.errors?.length) {
    const detail = data.errors?.map(item => item.message).filter(Boolean).join("; ") || "";
    console.error("Uthana GraphQL request failed:", response.status, detail.slice(0, 500));
    if (response.status === 401 || response.status === 403) throw new Error("Uthana could not authorize the request. Check UTHANA_API_KEY in Netlify.");
    throw new Error(detail || "Uthana could not process the request.");
  }
  return data.data;
}

async function uthanaGraphQLUpload(query, variables, fileBytes, fileName, contentType) {
  const form = new FormData();
  form.set("operations", JSON.stringify({
    query,
    variables: { ...variables, file: null }
  }));
  form.set("map", JSON.stringify({ "0": ["variables.file"] }));
  form.set("0", new Blob([fileBytes], { type: contentType }), fileName);

  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: uthanaAuth() },
    body: form
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.errors?.length) {
    const detail = data.errors?.map(item => item.message).filter(Boolean).join("; ") || "";
    console.error("Uthana multipart upload failed:", response.status, detail.slice(0, 500));
    if (response.status === 401 || response.status === 403) throw new Error("Uthana could not authorize the request. Check UTHANA_API_KEY in Netlify.");
    throw new Error(detail || "Uthana could not accept the uploaded video file.");
  }
  return data.data;
}

async function getJob(jobId) {
  const data = await uthanaGraphQL(
    "query GetFramezaMotionJob($job_id: String!) { job(job_id: $job_id) { id status result } }",
    { job_id: jobId }
  );
  if (!data?.job) throw new Error("Uthana did not return this motion job.");
  return data.job;
}

async function uploadMotionResult(path, bytes, contentType) {
  const response = await fetch(
    process.env.SUPABASE_URL + "/storage/v1/object/" + BUCKET + "/" + path.split("/").map(encodeURIComponent).join("/"),
    { method: "POST", headers: { ...storageHeaders(), "Content-Type": contentType, "x-upsert": "true" }, body: bytes }
  );
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("Supabase motion result upload failed:", response.status, detail.slice(0, 300));
    throw new Error("The motion was created, but Frameza could not save the download file.");
  }
}

export const handler = async (event) => {
  if (!["GET", "POST"].includes(event.httpMethod)) return reply(405, { error: "Only GET and POST are allowed." });
  try {
    const userId = await verifyUser(event);
    if (!userId) return reply(401, { error: "Please sign in before using Video-to-3D Motion." });
    if (event.httpMethod === "POST") {
      let body;
      try { body = JSON.parse(event.body || "{}"); }
      catch { return reply(400, { error: "Invalid request body." }); }

      if (body.action === "prepare-upload") {
        const fileName = typeof body.fileName === "string" ? body.fileName : "source.mp4";
        const ext = (fileName.split(".").pop() || "").toLowerCase();
        if (!["mp4", "mov", "avi"].includes(ext)) return reply(400, { error: "Uthana accepts MP4, MOV or AVI video files." });
        const path = userId + "/" + randomUUID() + "." + ext;
        const uploadToken = await createStorageUpload(path);
        return reply(200, { path, uploadToken, bucket: BUCKET });
      }

      if (body.action === "create-job") {
        const path = typeof body.path === "string" ? body.path : "";
        if (!path.startsWith(userId + "/") || path.length > 500 || path.includes("..")) {
          return reply(403, { error: "This uploaded video does not belong to your account." });
        }
        // Derive these from the already-validated uploaded path. The variables
        // declared in prepare-upload are scoped to that separate action branch.
        const ext = (path.split("/").pop()?.split(".").pop() || "").toLowerCase();
        if (!["mp4", "mov", "avi"].includes(ext)) {
          return reply(400, { error: "The uploaded video must be MP4, MOV or AVI." });
        }
        const fileName = path.split("/").pop() || ("source." + ext);
        const motionName = String(body.motionName || "Frameza motion").trim().slice(0, 100) || "Frameza motion";
        const model = ["video-to-motion-3.0", "video-to-motion-2.1", "video-to-motion-2.0"].includes(body.model)
          ? body.model : "video-to-motion-3.0";
        const videoUrl = await createStorageReadUrl(path);
        const videoResponse = await fetch(videoUrl);
        if (!videoResponse.ok) {
          console.error("Supabase source video download failed:", videoResponse.status);
          throw new Error("Frameza could not retrieve the uploaded video from private storage.");
        }
        const videoBytes = Buffer.from(await videoResponse.arrayBuffer());
        const maxBytes = 50 * 1024 * 1024;
        if (!videoBytes.length || videoBytes.length > maxBytes) {
          throw new Error("The uploaded video is empty or exceeds the 50 MiB upload limit.");
        }
        const contentType = ext === "mov" ? "video/quicktime" : ext === "avi" ? "video/x-msvideo" : "video/mp4";
        const data = await uthanaGraphQLUpload(
          "mutation CreateFramezaVideoMotion($file: Upload!, $motion_name: String!, $model: String) { create_video_to_motion(file: $file, motion_name: $motion_name, model: $model) { job { id status } } }",
          { motion_name: motionName, model },
          videoBytes,
          fileName,
          contentType
        );
        const job = data?.create_video_to_motion?.job;
        if (!job?.id) throw new Error("Uthana did not return a motion job ID.");
        return reply(200, {
          job_token: signJobToken(userId, job.id, motionName),
          status: job.status || "RESERVED",
          provider: "Uthana",
          model
        });
      }
      return reply(400, { error: "Unknown Uthana motion action." });
    }

    const params = event.queryStringParameters || {};
    const job = verifyJobToken(params.job_token, userId);
    if (!job) return reply(403, { error: "This motion job link is invalid, expired, or belongs to another account." });

    if (params.action === "status") {
      const current = await getJob(job.jobId);
      const motionId = current.status === "FINISHED" ? current.result?.result?.id : null;
      return reply(200, {
        status: current.status,
        motion_id: typeof motionId === "string" ? motionId : null,
        error: current.status === "FAILED" ? (current.result?.error || current.result?.message || "Uthana could not process this video.") : null
      });
    }

    if (params.action === "download") {
      const format = ["fbx", "glb", "bvh"].includes(String(params.format || "").toLowerCase())
        ? String(params.format).toLowerCase() : "glb";
      const current = await getJob(job.jobId);
      if (current.status !== "FINISHED" || typeof current.result?.result?.id !== "string") {
        return reply(409, { error: "This motion is not ready to download yet." });
      }
      const motionId = current.result.result.id;
      const url = "https://uthana.com/motion/file/motion_viewer/" + CHARACTER_ID + "/" +
        encodeURIComponent(motionId) + "/" + format + "/motion." + format;
      const response = await fetch(url, { headers: { Authorization: uthanaAuth() } });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        console.error("Uthana motion download failed:", response.status, detail.slice(0, 300));
        throw new Error("Uthana created the motion, but the " + format.toUpperCase() + " file could not be downloaded.");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const mime = format === "glb" ? "model/gltf-binary" : format === "fbx" ? "application/octet-stream" : "text/plain";
      const outputPath = "outputs/" + userId + "/" + job.jobId + "." + format;
      await uploadMotionResult(outputPath, bytes, mime);
      const signedUrl = await createStorageReadUrl(outputPath);
      // Ask Supabase Storage to serve the signed object as an attachment,
      // so mobile browsers download BVH text data instead of rendering it.
      const downloadUrl = new URL(signedUrl);
      downloadUrl.searchParams.set("download", "motion." + format);
      return reply(200, { download_url: downloadUrl.toString(), format, file_size: bytes.length });
    }

    return reply(400, { error: "Unknown Uthana motion action." });
  } catch (error) {
    console.error("Frameza Uthana motion function failed:", String(error?.message || "Unknown error").slice(0, 500));
    return reply(502, { error: error?.message || "Uthana motion processing failed. Please try again." });
  }
};
