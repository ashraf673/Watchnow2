const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const CODE_TTL_MS = 10 * 60 * 1000;
const DEVICE_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const ACTIVATION_CODE_PATTERN = /^WN-[A-Z0-9]{12}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function fail(message, status = 400) { return json({ error: message }, status); }
function cors(request, response, env) {
  const origin = request.headers.get("Origin") || "";
  const configured = (env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  const allowed = [...new Set(["https://ashraf673.github.io", ...configured])];
  const headers = new Headers(response.headers);
  if (allowed.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization,Content-Type,Content-Range");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(response.body, { status: response.status, headers });
}
async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function randomActivationCode() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return "WN-" + [...bytes].map(value => alphabet[value % alphabet.length]).join("");
}
function randomToken(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function bodyJson(request) {
  try { return await request.json(); } catch { return null; }
}
async function ownerUid(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;

  // Google/Firebase owner sessions remain supported.
  if (env.FIREBASE_WEB_API_KEY) {
    const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token })
    });
    if (response.ok) {
      const result = await response.json();
      const user = result.users?.[0];
      if (user?.localId) return user.localId;
    }
  }

  // Activation-code login receives a separate, expiring owner session token.
  const tokenHash = await sha256(token);
  const session = await env.DB.prepare(
    "SELECT owner_uid FROM owner_sessions WHERE token_hash=? AND expires_at>? AND revoked_at IS NULL"
  ).bind(tokenHash, Date.now()).first();
  return session?.owner_uid || null;
}
async function deviceAuth(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  await ensureDevicePauseColumn(env);
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    "SELECT device_id, owner_uid, device_name, drive_folder_id, paused_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL AND token_expires_at > ?"
  ).bind(hash, Date.now()).first();
  if (!row || row.paused_at) return null;
  return row;
}

async function ensureDevicePauseColumn(env) {
  try { await env.DB.prepare("ALTER TABLE devices ADD COLUMN paused_at INTEGER").run(); } catch (error) {}
}

async function deviceRowByToken(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  await ensureDevicePauseColumn(env);
  const hash = await sha256(token);
  return await env.DB.prepare(
    "SELECT device_id, owner_uid, revoked_at, paused_at FROM devices WHERE token_hash=? AND token_expires_at>?"
  ).bind(hash, Date.now()).first();
}

async function driveDelete(env, id) {
  if (!id) return true;
  const response = await driveFetch(env, "/files/" + encodeURIComponent(id), { method: "DELETE" });
  return response.ok || response.status === 404;
}

async function deleteDriveChildren(env, folderId, failed) {
  let pageToken = "";
  do {
    const query = "'" + folderId + "' in parents and trashed=false";
    let path = "/files?q=" + encodeURIComponent(query) + "&fields=nextPageToken,files(id,mimeType)&pageSize=100";
    if (pageToken) path += "&pageToken=" + encodeURIComponent(pageToken);
    const response = await driveFetch(env, path);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      failed.push(folderId);
      return;
    }
    const files = body.files || [];
    const folders = files.filter(file => file.mimeType === "application/vnd.google-apps.folder");
    const plain = files.filter(file => file.mimeType !== "application/vnd.google-apps.folder");
    for (let index = 0; index < plain.length; index += 8) {
      const slice = plain.slice(index, index + 8);
      const results = await Promise.all(slice.map(file => driveDelete(env, file.id)));
      slice.forEach((file, item) => { if (!results[item]) failed.push(file.id); });
    }
    for (const folder of folders) await deleteDriveChildren(env, folder.id, failed);
    for (const folder of folders) if (!(await driveDelete(env, folder.id))) failed.push(folder.id);
    pageToken = body.nextPageToken || "";
  } while (pageToken);
}

async function columnValues(env, sql, binds) {
  try {
    const rows = await env.DB.prepare(sql).bind(...binds).all();
    const values = [];
    for (const row of rows.results || []) {
      for (const value of Object.values(row)) if (value) values.push(String(value));
    }
    return values;
  } catch (error) {
    console.error("Device wipe lookup failed", error);
    return [];
  }
}

async function wipeDeviceData(env, uid, deviceId) {
  await ensureDevicePauseColumn(env);
  const device = await env.DB.prepare("SELECT device_id, drive_folder_id FROM devices WHERE device_id=? AND owner_uid=?").bind(deviceId, uid).first();
  if (!device) return null;
  const failed = [];
  const known = [...new Set([
    ...await columnValues(env, "SELECT drive_file_id, original_drive_file_id FROM photos WHERE owner_uid=? AND device_id=?", [uid, deviceId]),
    ...await columnValues(env, "SELECT drive_file_id, preview_drive_file_id FROM videos WHERE owner_uid=? AND device_id=?", [uid, deviceId]),
    ...await columnValues(env, "SELECT drive_file_id FROM device_files WHERE owner_uid=? AND device_id=?", [uid, deviceId])
  ])];
  for (let index = 0; index < known.length; index += 8) {
    const slice = known.slice(index, index + 8);
    const results = await Promise.all(slice.map(id => driveDelete(env, id)));
    slice.forEach((id, item) => { if (!results[item]) failed.push(id); });
  }
  if (device.drive_folder_id) {
    await deleteDriveChildren(env, device.drive_folder_id, failed);
    if (!(await driveDelete(env, device.drive_folder_id))) failed.push(device.drive_folder_id);
  }
  for (const table of ["photos", "upload_sessions", "videos", "video_commands", "video_upload_sessions", "device_files", "file_upload_sessions", "device_commands"]) {
    try { await env.DB.prepare("DELETE FROM " + table + " WHERE owner_uid=? AND device_id=?").bind(uid, deviceId).run(); }
    catch (error) { console.error("Could not clear " + table, error); }
  }
  try { await env.DB.prepare("DELETE FROM device_logs WHERE device_id=?").bind(deviceId).run(); } catch (error) {}
  await env.DB.prepare("UPDATE devices SET revoked_at=?, paused_at=NULL, drive_folder_id=NULL WHERE device_id=? AND owner_uid=?").bind(Date.now(), deviceId, uid).run();
  return { ok: failed.length === 0, failed };
}
let googleToken = "";
let googleTokenUntil = 0;
let googleTokenWait = null;
async function googleAccessToken(env) {
  if (googleToken && Date.now() < googleTokenUntil) return googleToken;
  if (!googleTokenWait) {
    googleTokenWait = (async () => {
      const params = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: env.GOOGLE_REFRESH_TOKEN,
        grant_type: "refresh_token"
      });
      const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: params });
      const data = await response.json();
      if (!response.ok || !data.access_token) {
        googleToken = "";
        googleTokenUntil = 0;
        throw new Error("Google Drive authorization failed: " + (data.error || response.status));
      }
      const seconds = Number(data.expires_in || 3600);
      googleToken = data.access_token;
      googleTokenUntil = Date.now() + Math.max(30, seconds - 120) * 1000;
      return googleToken;
    })();
    googleTokenWait.finally(() => { googleTokenWait = null; });
  }
  return googleTokenWait;
}
async function cachedDriveFile(env, ctx, cacheId, fileId, contentType) {
  const cache = caches.default;
  const key = new Request("https://partypark-media-cache.internal/" + cacheId);
  const hit = await cache.match(key);
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set("cache-control", "private, max-age=86400");
    return new Response(hit.body, { status: hit.status, headers });
  }
  const response = await driveFetch(env, "/files/" + encodeURIComponent(fileId) + "?alt=media");
  if (!response.ok || !response.body) return null;
  const type = contentType || response.headers.get("content-type") || "application/octet-stream";
  const [forClient, forCache] = response.body.tee();
  const store = cache.put(key, new Response(forCache, {
    headers: { "content-type": type, "cache-control": "public, max-age=86400" }
  }));
  if (ctx) ctx.waitUntil(store);
  else await store;
  return new Response(forClient, {
    headers: { "content-type": type, "cache-control": "private, max-age=86400" }
  });
}
async function driveFetch(env, path, options = {}) {
  const accessToken = await googleAccessToken(env);
  // Google Drive resumable uploads use the /upload/drive/v3 endpoint.
  const baseUrl = path.startsWith("/upload/") ? "https://www.googleapis.com" : "https://www.googleapis.com/drive/v3";
  return fetch(baseUrl + path, {
    ...options, headers: { ...(options.headers || {}), Authorization: "Bearer " + accessToken }
  });
}
async function ensureBackupRootFolder(env) {
  if (env.DRIVE_ROOT_FOLDER_ID) return env.DRIVE_ROOT_FOLDER_ID;
  const saved = await env.DB.prepare("SELECT value FROM settings WHERE key='drive_root_folder_id'").first();
  if (saved?.value) return saved.value;

  const q = encodeURIComponent("name='Partypark-Backup' and mimeType='application/vnd.google-apps.folder' and trashed=false");
  const list = await driveFetch(env, `/files?q=${q}&fields=files(id,name)&pageSize=10`);
  const listed = await list.json();
  if (!list.ok) throw new Error("Drive backup-root lookup failed");
  let folderId = listed.files?.[0]?.id;
  if (!folderId) {
    const create = await driveFetch(env, "/files?fields=id", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Partypark-Backup", mimeType: "application/vnd.google-apps.folder" })
    });
    const created = await create.json();
    if (!create.ok || !created.id) throw new Error("Drive backup-root creation failed");
    folderId = created.id;
  }
  await env.DB.prepare("INSERT INTO settings(key,value,updated_at) VALUES('drive_root_folder_id',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .bind(folderId, Date.now()).run();
  return folderId;
}

async function ensureDeviceFolder(env, device) {
  if (device.drive_folder_id) return device.drive_folder_id;
  const rootFolderId = await ensureBackupRootFolder(env);
  const q = encodeURIComponent(`name='Device-${device.device_id}' and mimeType='application/vnd.google-apps.folder' and '${rootFolderId}' in parents and trashed=false`);
  const list = await driveFetch(env, `/files?q=${q}&fields=files(id,name)&pageSize=10`);
  const listed = await list.json();
  if (!list.ok) throw new Error("Drive device-folder lookup failed");
  let folderId = listed.files?.[0]?.id;
  if (!folderId) {
    const create = await driveFetch(env, "/files?fields=id", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Device-" + device.device_id, mimeType: "application/vnd.google-apps.folder", parents: [rootFolderId] })
    });
    const created = await create.json();
    if (!create.ok || !created.id) throw new Error("Drive device-folder creation failed");
    folderId = created.id;
  }
  await env.DB.prepare("UPDATE devices SET drive_folder_id=? WHERE device_id=?").bind(folderId, device.device_id).run();
  return folderId;
}
async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (path === "/health" && request.method === "GET") return json({ ok: true, service: "partypark-backend", version: 1 });
  if (!env.DB) return fail("D1 binding DB is missing", 503);

  if (path === "/v1/owner/sessions" && request.method === "POST") {
    const input = await bodyJson(request);
    const code = String(input?.code || "").trim().toUpperCase();
    if (!ACTIVATION_CODE_PATTERN.test(code)) return fail("A valid permanent activation code is required");
    const owner = await env.DB.prepare(
      "SELECT owner_uid FROM owner_access_codes WHERE code_hash=?"
    ).bind(await sha256(code)).first();
    if (!owner?.owner_uid) return fail("Activation code is invalid", 401);
    const token = randomToken(32);
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO owner_sessions(token_hash,owner_uid,created_at,expires_at) VALUES(?,?,?,?)"
    ).bind(await sha256(token), owner.owner_uid, now, now + 30 * 24 * 60 * 60 * 1000).run();
    return json({ ownerUid: owner.owner_uid, ownerToken: token, expiresAt: now + 30 * 24 * 60 * 60 * 1000 }, 201);
  }

  if (path === "/v1/activation-codes" && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const input = await bodyJson(request);
    const code = String(input?.code || "").trim().toUpperCase();
    if (!ACTIVATION_CODE_PATTERN.test(code)) return fail("A valid permanent WN- activation code is required");
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO owners(uid,created_at) VALUES(?,?)").bind(uid, now).run();
    await env.DB.prepare(
      "INSERT INTO owner_access_codes(owner_uid,code_hash,created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_uid) DO UPDATE SET code_hash=excluded.code_hash,updated_at=excluded.updated_at"
    ).bind(uid, await sha256(code), now, now).run();
    return json({ ok: true, permanent: true });
  }

  if (path === "/v1/devices/redeem" && request.method === "POST") {
    const input = await bodyJson(request);
    const code = String(input?.code || "").trim().toUpperCase();
    if (!input || !ACTIVATION_CODE_PATTERN.test(code) || typeof input.deviceId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(input.deviceId)) return fail("Valid WN- activation code and deviceId are required");
    const claimed = await env.DB.prepare(
      "SELECT owner_uid FROM owner_access_codes WHERE code_hash=?"
    ).bind(await sha256(code)).first();
    if (!claimed?.owner_uid) return fail("Activation code is invalid", 401);
    const now = Date.now();
    const token = randomToken(32);
    const tokenHash = await sha256(token);
    const deviceName = String(input.deviceName || "Android device").slice(0, 80);
    await ensureDevicePauseColumn(env);
    try {
      await env.DB.prepare(
        "INSERT INTO devices(device_id,owner_uid,device_name,token_hash,created_at,last_seen_at,token_expires_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET owner_uid=excluded.owner_uid,device_name=excluded.device_name,token_hash=excluded.token_hash,created_at=excluded.created_at,last_seen_at=excluded.last_seen_at,token_expires_at=excluded.token_expires_at,revoked_at=NULL,paused_at=NULL"
      ).bind(input.deviceId,claimed.owner_uid,deviceName,tokenHash,now,now,now+DEVICE_TOKEN_TTL_MS).run();
    } catch { return fail("Could not register device", 409); }
    return json({ deviceId: input.deviceId, deviceToken: token, ownerUid: claimed.owner_uid, tokenExpiresAt: now + DEVICE_TOKEN_TTL_MS }, 201);
  }

  if (path === "/v1/devices" && request.method === "GET") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const result = await env.DB.prepare("SELECT device_id AS deviceId,device_name AS deviceName,created_at AS createdAt,last_seen_at AS lastSeenAt FROM devices WHERE owner_uid=? AND revoked_at IS NULL ORDER BY created_at DESC").bind(uid).all();
    return json({ devices: result.results || [] });
  }

  const deviceControl = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/(status|pause|resume)$/);
  if (deviceControl && request.method === "GET" && deviceControl[2] === "status") {
    const row = await deviceRowByToken(request, env);
    if (!row || row.device_id !== deviceControl[1]) return fail("Device authentication required", 401);
    const removed = !!row.revoked_at;
    const paused = !!row.paused_at && !removed;
    // The installed Partypark build treats revoked:true or allowed:false as
    // "wipe every local preference", including Watch Together rooms. Pause and
    // delete are reported on new fields so that build keeps its rooms.
    return json({ allowed: true, revoked: false, paused, removed });
  }
  if (deviceControl && request.method === "POST" && (deviceControl[2] === "pause" || deviceControl[2] === "resume")) {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    await ensureDevicePauseColumn(env);
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(deviceControl[1], uid).first();
    if (!owned) return fail("Device not found", 404);
    await env.DB.prepare("UPDATE devices SET paused_at=? WHERE device_id=? AND owner_uid=?").bind(deviceControl[2] === "pause" ? Date.now() : null, deviceControl[1], uid).run();
    return json({ ok: true, paused: deviceControl[2] === "pause" });
  }

  const revokeMatch = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)$/);
  if (revokeMatch && request.method === "DELETE") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const outcome = await wipeDeviceData(env, uid, revokeMatch[1]);
    if (!outcome) return fail("Device not found", 404);
    return json({ ok: outcome.ok, failed: outcome.failed });
  }

  const photoListMatch = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/photos$/);
  if (photoListMatch && request.method === "GET") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    await ensureMediaOrigin(env);

    // Keep gallery listing independent of Google Drive metadata calls.
    // A per-photo Drive verification loop caused large galleries to fan out
    // into dozens or hundreds of serial requests and could fail the whole list.
    // D1 is the source of truth for committed photo records; content endpoints
    // report missing Drive objects when an image is actually opened.
    const result = await env.DB.prepare(
      "SELECT photo_id AS photoId,device_id AS deviceId,file_name AS fileName,mime_type AS mimeType,byte_size AS byteSize,original_byte_size AS originalByteSize,CASE WHEN original_drive_file_id IS NULL THEN 0 ELSE 1 END AS hasOriginal,captured_at AS capturedAt,uploaded_at AS uploadedAt,expires_at AS expiresAt,width,height,COALESCE(origin,'gallery') AS origin,status FROM photos WHERE owner_uid=? AND device_id=? AND status IN ('ready','missing') ORDER BY uploaded_at DESC LIMIT 500"
    ).bind(uid,photoListMatch[1]).all();

    return json({ photos: result.results || [] });
  }

  if (path === "/v1/photos/missing" && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const input = await bodyJson(request) || {};
    const photoId = String(input.photoId || "");
    if (!/^p[a-f0-9]{8,40}$/.test(photoId)) return fail("photoId is required");
    const existing = await env.DB.prepare("SELECT status FROM photos WHERE photo_id=?").bind(photoId).first();
    const now = Date.now();
    await ensureMediaOrigin(env);
    if (!existing) {
      await env.DB.prepare("INSERT INTO photos(photo_id,owner_uid,device_id,drive_file_id,file_name,mime_type,byte_size,captured_at,uploaded_at,expires_at,width,height,status,thumbnail_byte_size,original_byte_size,original_pending) VALUES(?,?,?,'',?,'image/jpeg',0,?,?,0,0,0,'missing',0,0,0)")
        .bind(photoId, device.owner_uid, device.device_id, String(input.fileName || "Photo").slice(0, 240), Number(input.capturedAt || now), now).run();
    } else if (existing.status !== "ready" && existing.status !== "cancelled") {
      await env.DB.prepare("UPDATE photos SET status='missing', file_name=? WHERE photo_id=? AND device_id=?")
        .bind(String(input.fileName || "Photo").slice(0, 240), photoId, device.device_id).run();
    }
    return json({ ok: true, status: "missing" });
  }

  const clearMissingPhoto = path.match(/^\/v1\/photos\/(p[a-f0-9]{8,40})\/clear-missing$/);
  if (clearMissingPhoto && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    await env.DB.prepare("DELETE FROM photos WHERE photo_id=? AND device_id=? AND status='missing'").bind(clearMissingPhoto[1], device.device_id).run();
    return json({ ok: true });
  }

  const cancelPhoto = path.match(/^\/v1\/photos\/(p[a-f0-9]{8,40})\/cancel$/);
  if (cancelPhoto && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    await env.DB.prepare("UPDATE photos SET status='cancelled' WHERE photo_id=? AND owner_uid=? AND status='missing'").bind(cancelPhoto[1], uid).run();
    return json({ ok: true, status: "cancelled" });
  }


  const pendingMatch = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/pending-originals$/);
  if (pendingMatch && request.method === "GET") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const deviceId = pendingMatch[1];
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(deviceId, uid).first();
    if (!owned) return fail("Device not found", 404);
    const rows = await env.DB.prepare("SELECT photo_id AS photoId,file_name AS fileName,captured_at AS capturedAt,original_byte_size AS originalByteSize,thumbnail_byte_size AS thumbnailByteSize FROM photos WHERE owner_uid=? AND device_id=? AND original_pending=1 AND status='ready' ORDER BY captured_at DESC").bind(uid, deviceId).all();
    const totalBytes = (rows.results || []).reduce((sum, photo) => sum + Number(photo.originalByteSize || 0), 0);
    return json({ photos: rows.results || [], totalBytes, thresholdBytes: 104857600, decisionRequired: totalBytes >= 104857600 });
  }

  const decisionMatch = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/original-decisions$/);
  if (decisionMatch && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const deviceId = decisionMatch[1];
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(deviceId, uid).first();
    if (!owned) return fail("Device not found", 404);
    const input = await bodyJson(request) || {};
    const action = String(input.action || "");
    if (!["upload_all","cancel_all","upload_selected"].includes(action)) return fail("Invalid original-upload action");
    let ids = [];
    if (action === "upload_selected") {
      if (!Array.isArray(input.photoIds) || input.photoIds.length < 1 || input.photoIds.length > 500) return fail("Select at least one photo");
      ids = [...new Set(input.photoIds.map(String))];
      const marks = ids.map(() => "?").join(",");
      const found = await env.DB.prepare("SELECT photo_id FROM photos WHERE owner_uid=? AND device_id=? AND original_pending=1 AND photo_id IN ("+marks+")").bind(uid,deviceId,...ids).all();
      if ((found.results || []).length !== ids.length) return fail("Selection contains unavailable photos", 409);
    }
    const commandId = randomToken(18);
    const payload = action === "upload_selected" ? JSON.stringify({ photoIds: ids }) : "{}";
    await env.DB.prepare("INSERT INTO device_commands(command_id,owner_uid,device_id,action,payload_json,created_at,status) VALUES(?,?,?,?,?,?,'pending')").bind(commandId,uid,deviceId,action,payload,Date.now()).run();
    // Mark originals intentionally discarded by the owner as no longer pending.
    // Selected originals remain pending until their Drive upload commits.
    if (action === "cancel_all") {
      await env.DB.prepare("UPDATE photos SET original_pending=0 WHERE owner_uid=? AND device_id=? AND original_pending=1").bind(uid,deviceId).run();
    } else if (action === "upload_selected") {
      const marks = ids.map(() => "?").join(",");
      await env.DB.prepare("UPDATE photos SET original_pending=0 WHERE owner_uid=? AND device_id=? AND original_pending=1 AND photo_id NOT IN ("+marks+")").bind(uid,deviceId,...ids).run();
    }
    return json({ ok: true, commandId, action, selectedCount: ids.length }, 201);
  }

  const commandsMatch = path.match(/^\/v1\/devices\/commands\/([A-Za-z0-9_-]+)$/);
  if (commandsMatch && request.method === "GET") {
    const device = await deviceAuth(request, env);
    if (!device || device.device_id !== commandsMatch[1]) return fail("Device authentication required", 401);
    const rows = await env.DB.prepare("SELECT command_id AS commandId,action,payload_json AS payloadJson,created_at AS createdAt FROM device_commands WHERE device_id=? AND status!='applied' ORDER BY created_at LIMIT 50").bind(device.device_id).all();
    await env.DB.prepare("UPDATE device_commands SET delivered_at=COALESCE(delivered_at,?),status='delivered' WHERE device_id=? AND status='pending'").bind(Date.now(),device.device_id).run();
    return json({ commands: (rows.results || []).map(row => ({...row,payload: JSON.parse(row.payloadJson || "{}")})) });
  }

  const ackMatch = path.match(/^\/v1\/devices\/commands\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/ack$/);
  if (ackMatch && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device || device.device_id !== ackMatch[1]) return fail("Device authentication required", 401);
    await env.DB.prepare("UPDATE device_commands SET status='applied',applied_at=? WHERE command_id=? AND device_id=? AND status!='applied'").bind(Date.now(),ackMatch[2],device.device_id).run();
    return json({ ok: true });
  }

  if (path === "/v1/photos/upload-sessions" && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const input = await bodyJson(request);
    if (!input || typeof input.fileName !== "string" || input.fileName.length > 240) return fail("fileName is required");
    const mimeType = String(input.mimeType || "image/jpeg");
    if (!mimeType.startsWith("image/")) return fail("Only image uploads are supported");
    const byteSize = Number(input.byteSize || 0);
    if (!Number.isSafeInteger(byteSize) || byteSize <= 0) return fail("A positive photo byteSize is required");
    const assetType = input.assetType === "original" ? "original" : "thumbnail";
    const photoId = String(input.photoId || "");
    if (assetType === "original") {
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(photoId)) return fail("photoId is required for original upload");
      const pending = await env.DB.prepare("SELECT photo_id FROM photos WHERE photo_id=? AND owner_uid=? AND device_id=? AND original_pending=1").bind(photoId,device.owner_uid,device.device_id).first();
      if (!pending) return fail("Pending photo not found",404);
    }
    const folderId = await ensureDeviceFolder(env, device);
    const metadata = { name: input.fileName.replace(/[\\/]/g,"_"), mimeType, parents: [folderId], appProperties: { partyparkDeviceId: device.device_id, partyparkPhotoId: photoId, partyparkAssetType: assetType } };
    const response = await driveFetch(env, "/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,createdTime", {
      method: "POST", headers: { "content-type": "application/json", "x-upload-content-type": mimeType, "x-upload-content-length": String(byteSize) }, body: JSON.stringify(metadata)
    });
    if (!response.ok) {
      const details = (await response.text()).slice(0, 300);
      console.error("Google Drive upload-session creation failed", { status: response.status, details });
      return fail(`Google Drive could not start upload (${response.status}): ${details}`, 502);
    }
    const sessionUrl = response.headers.get("Location");
    if (!sessionUrl) {
      const details = (await response.text()).slice(0, 300);
      console.error("Drive upload-session response had no Location header", { status: response.status, details });
      return fail(`Drive did not return an upload session (HTTP ${response.status})`, 502);
    }
    const sessionId = randomToken(18), now = Date.now();
    await env.DB.prepare("INSERT INTO upload_sessions(session_id,owner_uid,device_id,drive_session_url,file_name,mime_type,created_at,expires_at,photo_id,asset_type) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(sessionId,device.owner_uid,device.device_id,sessionUrl,metadata.name,mimeType,now,now+UPLOAD_SESSION_TTL_MS,photoId || null,assetType).run();
    return json({ sessionId, maxChunkBytes: MAX_CHUNK_BYTES }, 201);
  }

  const chunkMatch = path.match(/^\/v1\/photos\/upload-sessions\/([A-Za-z0-9_-]+)$/);
  if (chunkMatch && request.method === "PUT") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const session = await env.DB.prepare("SELECT * FROM upload_sessions WHERE session_id=? AND device_id=? AND expires_at>?").bind(chunkMatch[1],device.device_id,Date.now()).first();
    if (!session) return fail("Upload session not found or expired", 404);
    const data = await request.arrayBuffer();
    if (!data.byteLength || data.byteLength > MAX_CHUNK_BYTES) return fail("Chunk must be between 1 byte and 8 MiB", 413);
    const headers = {};
    for (const name of ["content-range","content-type"]) if (request.headers.has(name)) headers[name] = request.headers.get(name);
    const response = await fetch(session.drive_session_url,{method:"PUT",headers,body:data});
    const textBody = await response.text();
    return new Response(textBody || null,{status:response.status,headers:{"content-type":response.headers.get("content-type") || "application/json","cache-control":"no-store"}});
  }

  const completeMatch = path.match(/^\/v1\/photos\/upload-sessions\/([A-Za-z0-9_-]+)\/complete$/);
  if (completeMatch && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const session = await env.DB.prepare("SELECT * FROM upload_sessions WHERE session_id=? AND device_id=? AND expires_at>?").bind(completeMatch[1],device.device_id,Date.now()).first();
    if (!session) return fail("Upload session not found or expired",404);
    const input = await bodyJson(request) || {};
    const fileId = String(input.driveFileId || "");
    if (!fileId) return fail("driveFileId is required");
    const metaResponse = await driveFetch(env, "/files/"+encodeURIComponent(fileId)+"?fields=id,name,mimeType,size,createdTime,imageMediaMetadata,parents,appProperties");
    const file = await metaResponse.json();
    if (!metaResponse.ok || !file.id || !(file.parents || []).includes(await ensureDeviceFolder(env, device)) || file.appProperties?.partyparkDeviceId !== device.device_id || file.appProperties?.partyparkAssetType !== session.asset_type || (session.asset_type === "original" && file.appProperties?.partyparkPhotoId !== session.photo_id)) return fail("Uploaded Drive file does not belong to this upload session",403);
    const expectedByteSize = Number(input.expectedByteSize || 0);
    const storedByteSize = Number(file.size || 0);
    if (!Number.isSafeInteger(expectedByteSize) || expectedByteSize <= 0 || storedByteSize !== expectedByteSize) {
      const cleanup = await driveFetch(env, "/files/" + encodeURIComponent(fileId), { method: "DELETE" });
      if (!cleanup.ok && cleanup.status !== 404) console.error("Could not remove incomplete Drive photo", { status: cleanup.status });
      await env.DB.prepare("DELETE FROM upload_sessions WHERE session_id=?").bind(session.session_id).run();
      console.error("Drive photo size mismatch", { expectedByteSize, storedByteSize, assetType: session.asset_type });
      return fail(`Google Drive stored ${storedByteSize} bytes; expected ${expectedByteSize} bytes. The incomplete file was rejected.`, 502);
    }
    const now = Date.now();
    const photoId = session.photo_id || randomToken(18);
    if (session.asset_type === "original") {
      await env.DB.prepare("UPDATE photos SET original_drive_file_id=?,original_byte_size=?,original_uploaded_at=?,original_file_name=?,original_mime_type=?,original_pending=0 WHERE photo_id=? AND owner_uid=? AND device_id=?")
        .bind(file.id,Number(file.size||0),now,session.file_name,session.mime_type,photoId,device.owner_uid,device.device_id).run();
    } else {
      await env.DB.prepare("INSERT INTO photos(photo_id,owner_uid,device_id,drive_file_id,file_name,mime_type,byte_size,captured_at,uploaded_at,expires_at,width,height,status,thumbnail_byte_size,original_byte_size,original_pending) VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'ready',?,?,?)")
        .bind(photoId,device.owner_uid,device.device_id,file.id,file.name,file.mimeType || session.mime_type,Number(file.size||0),Number(input.capturedAt||0)||null,now,Number.MAX_SAFE_INTEGER,Number(file.imageMediaMetadata?.width||0)||null,Number(file.imageMediaMetadata?.height||0)||null,Number(file.size||0),Number(input.originalByteSize||0),Number(input.originalByteSize||0)>0?1:0).run();
    }
    if (input.origin === "files" || input.origin === "remote") {
      await ensureMediaOrigin(env);
      await env.DB.prepare("UPDATE photos SET origin=? WHERE photo_id=?").bind(input.origin, photoId).run();
    }
    await env.DB.prepare("DELETE FROM upload_sessions WHERE session_id=?").bind(session.session_id).run();
    return json({ photoId, uploadedAt: now, assetType: session.asset_type, expiresAt: null },session.asset_type === "original" ? 200 : 201);
  }

  const singleDeleteMatch = path.match(/^\/v1\/photos\/([A-Za-z0-9_-]+)$/);
  if (singleDeleteMatch && request.method === "DELETE") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const photo = await env.DB.prepare(
      "SELECT photo_id,drive_file_id,original_drive_file_id FROM photos WHERE photo_id=? AND owner_uid=?"
    ).bind(singleDeleteMatch[1], uid).first();
    if (!photo) return fail("Photo not found", 404);
    const ids = [...new Set([photo.drive_file_id, photo.original_drive_file_id].filter(Boolean))];
    for (const id of ids) {
      const response = await driveFetch(env, "/files/" + encodeURIComponent(id), { method: "DELETE" });
      if (!response.ok && response.status !== 404) return fail("Drive deletion failed; backup record was retained", 502);
    }
    await env.DB.prepare("DELETE FROM photos WHERE photo_id=? AND owner_uid=?").bind(photo.photo_id, uid).run();
    return json({ ok: true, deleted: [photo.photo_id] });
  }

  if (path === "/v1/photos/bulk-delete" && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const input = await bodyJson(request) || {};
    const deviceId = String(input.deviceId || "");
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(deviceId)) return fail("Valid deviceId is required");
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(deviceId,uid).first();
    if (!owned) return fail("Device not found",404);
    if (!Array.isArray(input.photoIds) || input.photoIds.length < 1 || input.photoIds.length > 500) return fail("photoIds must contain 1 to 500 ids");
    const photoIds = [...new Set(input.photoIds.map(String))];
    const marks = photoIds.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      "SELECT photo_id,drive_file_id,original_drive_file_id FROM photos WHERE owner_uid=? AND device_id=? AND photo_id IN (" + marks + ")"
    ).bind(uid,deviceId,...photoIds).all();
    const deleted = [], failed = [];
    for (const photo of rows.results || []) {
      let ok = true;
      const ids = [...new Set([photo.drive_file_id,photo.original_drive_file_id].filter(Boolean))];
      for (const id of ids) {
        const response = await driveFetch(env,"/files/"+encodeURIComponent(id),{method:"DELETE"});
        if (!response.ok && response.status !== 404) { ok = false; break; }
      }
      if (ok) {
        await env.DB.prepare("DELETE FROM photos WHERE photo_id=? AND owner_uid=? AND device_id=?").bind(photo.photo_id,uid,deviceId).run();
        deleted.push(photo.photo_id);
      } else failed.push(photo.photo_id);
    }
    const missing = photoIds.filter(id => !(rows.results || []).some(photo => photo.photo_id === id));
    failed.push(...missing);
    return json({ok:failed.length===0,deleted,failed},failed.length?207:200);
  }

  const clearAllMatch = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/photos$/);
  if (clearAllMatch && request.method === "DELETE") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required",401);
    const deviceId = clearAllMatch[1];
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(deviceId,uid).first();
    if (!owned) return fail("Device not found",404);
    await ensureMediaOrigin(env);
    const origin = url.searchParams.get("origin");
    const scoped = origin === "gallery" || origin === "files" || origin === "remote";

    const rows = await env.DB.prepare(
      scoped
        ? "SELECT photo_id,drive_file_id,original_drive_file_id FROM photos WHERE owner_uid=? AND device_id=? AND COALESCE(origin,'gallery')=?"
        : "SELECT photo_id,drive_file_id,original_drive_file_id FROM photos WHERE owner_uid=? AND device_id=?"
    ).bind(...(scoped ? [uid, deviceId, origin] : [uid, deviceId])).all();
    const photos = rows.results || [];
    const deleted = [], failed = [];
    if (photos.length) {
      // Reuse one OAuth access token and delete Drive objects concurrently.
      // Serial token refresh + Drive deletion per photo could exceed Worker request
      // time limits on large galleries, leaving a partially-cleared library.
      const accessToken = await googleAccessToken(env);
      let next = 0;
      const worker = async () => {
        while (next < photos.length) {
          const photo = photos[next++];
          const ids = [...new Set([photo.drive_file_id,photo.original_drive_file_id].filter(Boolean))];
          let ok = true;
          const results = await Promise.all(ids.map(async id => {
            const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id), {
              method: "DELETE",
              headers: { Authorization: "Bearer " + accessToken }
            });
            return response.ok || response.status === 404;
          }));
          ok = results.every(Boolean);
          if (ok) {
            await env.DB.prepare("DELETE FROM photos WHERE photo_id=? AND owner_uid=? AND device_id=?").bind(photo.photo_id,uid,deviceId).run();
            deleted.push(photo.photo_id);
          } else failed.push(photo.photo_id);
        }
      };
      await Promise.all(Array.from({length: Math.min(12, photos.length)}, () => worker()));
    }
    return json({ok:failed.length===0,deleted,failed,total:photos.length},failed.length?207:200);
  }

  const deviceLog = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/logs\/(photo|video|file|remote)$/);
  if (deviceLog) return handleDeviceLog(request, env, deviceLog[1], deviceLog[2]);

  const storedFiles = await handleStoredFiles(request, env, path);
  if (storedFiles) return storedFiles;

  const contentMatch = path.match(/^\/v1\/photos\/([A-Za-z0-9_-]+)\/content$/);
  if (contentMatch && request.method === "GET") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required",401);
    const variant = url.searchParams.get("variant") === "thumbnail" ? "thumbnail" : "best";
    const sql = variant === "thumbnail" ? "SELECT drive_file_id AS content_file_id,file_name,mime_type FROM photos WHERE photo_id=? AND owner_uid=? AND status='ready'" : "SELECT COALESCE(original_drive_file_id,drive_file_id) AS content_file_id,CASE WHEN original_drive_file_id IS NOT NULL THEN COALESCE(original_file_name,file_name) ELSE file_name END AS file_name,CASE WHEN original_drive_file_id IS NOT NULL THEN COALESCE(original_mime_type,mime_type) ELSE mime_type END AS mime_type FROM photos WHERE photo_id=? AND owner_uid=? AND status='ready'";
    const photo = await env.DB.prepare(sql).bind(contentMatch[1],uid).first();
    if (!photo) return fail("Photo not found",404);
    if (variant === "thumbnail") {
      const media = await cachedDriveFile(env, ctx, "photo-thumb/" + contentMatch[1], photo.content_file_id, photo.mime_type || "image/jpeg");
      if (!media) return fail("Google Drive download failed",502);
      const headers = new Headers(media.headers);
      headers.set("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(photo.file_name)}`);
      return new Response(media.body, { status: media.status, headers });
    }
    const response = await driveFetch(env,"/files/"+encodeURIComponent(photo.content_file_id)+"?alt=media");
    if (!response.ok) return fail("Google Drive download failed",502);
    const headers = new Headers({ "content-type": photo.mime_type, "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(photo.file_name)}`, "cache-control":"private, no-store" });
    return new Response(response.body,{headers});
  }

  const videoResponse = await handleVideo(request, env, path, ctx);
  if (videoResponse) return videoResponse;

  return fail("Not found",404);
}
let videoSchemaReady = false;

async function ensureVideoSchema(env) {
  if (videoSchemaReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS videos (
    video_id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL,
    device_id TEXT NOT NULL,
    file_name TEXT NOT NULL,
    byte_size INTEGER NOT NULL DEFAULT 0,
    captured_at INTEGER NOT NULL DEFAULT 0,
    location TEXT NOT NULL DEFAULT '',
    preview_drive_file_id TEXT,
    drive_file_id TEXT,
    mime_type TEXT,
    status TEXT NOT NULL DEFAULT 'listed',
    uploaded_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    uploaded_at INTEGER
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS video_commands (
    command_id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL,
    device_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    applied_at INTEGER
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS video_upload_sessions (
    session_id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL,
    device_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    drive_session_url TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS video_play_tickets (
    ticket TEXT PRIMARY KEY,
    video_id TEXT NOT NULL,
    owner_uid TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`).run();
  videoSchemaReady = true;
}

async function ensureVideoFolder(env, device) {
  const deviceFolder = await ensureDeviceFolder(env, device);
  const q = encodeURIComponent(`name='Videos' and mimeType='application/vnd.google-apps.folder' and '${deviceFolder}' in parents and trashed=false`);
  const list = await driveFetch(env, `/files?q=${q}&fields=files(id)&pageSize=1`);
  const listed = await list.json();
  if (!list.ok) throw new Error("Drive video-folder lookup failed");
  if (listed.files?.[0]?.id) return listed.files[0].id;
  const create = await driveFetch(env, "/files?fields=id", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Videos", mimeType: "application/vnd.google-apps.folder", parents: [deviceFolder] })
  });
  const created = await create.json();
  if (!create.ok || !created.id) throw new Error("Drive video-folder creation failed");
  return created.id;
}

async function handleVideo(request, env, path, ctx) {
  const isVideoPath = path.startsWith("/v1/videos") || /^\/v1\/devices\/[^/]+\/videos$/.test(path) || /^\/v1\/devices\/[^/]+\/video-commands$/.test(path);
  if (!isVideoPath) return null;
  await ensureVideoSchema(env);
  await ensureMediaOrigin(env);

  if (path === "/v1/videos" && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const input = await bodyJson(request);
    const videoId = String(input?.videoId || "");
    const fileName = String(input?.fileName || "").slice(0, 240);
    const location = String(input?.location || "").slice(0, 2000);
    const byteSize = Number(input?.byteSize || 0);
    const capturedAt = Number(input?.capturedAt || 0);
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(videoId) || !fileName) return fail("videoId and fileName are required");
    const existing = await env.DB.prepare("SELECT video_id,status FROM videos WHERE video_id=?").bind(videoId).first();
    if (!existing) {
      await env.DB.prepare("INSERT INTO videos(video_id,owner_uid,device_id,file_name,byte_size,captured_at,location,status,created_at) VALUES(?,?,?,?,?,?,?,'listed',?)")
        .bind(videoId, device.owner_uid, device.device_id, fileName, byteSize, capturedAt, location, Date.now()).run();
    } else if (existing.status !== "deleted") {
      await env.DB.prepare("UPDATE videos SET file_name=?,captured_at=?,location=?,byte_size=CASE WHEN ?>0 THEN ? ELSE byte_size END WHERE video_id=?")
        .bind(fileName, capturedAt, location, byteSize, byteSize, videoId).run();
    }
    if (input.origin === "files" || input.origin === "remote") {
      await env.DB.prepare("UPDATE videos SET origin=? WHERE video_id=?").bind(input.origin, videoId).run();
    }
    return json({ ok: true, videoId, status: existing?.status || "listed" });
  }

  if (path === "/v1/videos/upload-sessions" && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const input = await bodyJson(request);
    const videoId = String(input?.videoId || "");
    const kind = input?.kind === "full" ? "full" : "preview";
    const fileName = String(input?.fileName || "").slice(0, 240);
    const mimeType = String(input?.mimeType || (kind === "preview" ? "image/jpeg" : "video/mp4"));
    const byteSize = Number(input?.byteSize || 0);
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(videoId) || !fileName || !Number.isSafeInteger(byteSize) || byteSize <= 0) return fail("A valid video upload is required");
    if (kind === "preview" && !mimeType.startsWith("image/")) return fail("Preview must be an image");
    if (kind === "full" && !mimeType.startsWith("video/")) return fail("Only video uploads are supported");
    const video = await env.DB.prepare("SELECT video_id,status FROM videos WHERE video_id=? AND device_id=?").bind(videoId, device.device_id).first();
    if (!video) return fail("Video was not registered", 404);
    if (video.status === "deleted") return fail("Video is deleted", 409);
    const folderId = await ensureVideoFolder(env, device);
    const metadata = {
      name: fileName.replace(/[\\/]/g, "_"),
      mimeType,
      parents: [folderId],
      appProperties: { partyparkDeviceId: device.device_id, partyparkVideoId: videoId, partyparkVideoKind: kind }
    };
    const response = await driveFetch(env, "/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size", {
      method: "POST",
      headers: { "content-type": "application/json", "x-upload-content-type": mimeType, "x-upload-content-length": String(byteSize) },
      body: JSON.stringify(metadata)
    });
    if (!response.ok) return fail(`Google Drive could not start video upload (${response.status})`, 502);
    const sessionUrl = response.headers.get("Location");
    if (!sessionUrl) return fail("Drive did not return a video upload session", 502);
    const sessionId = randomToken(18);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO video_upload_sessions(session_id,owner_uid,device_id,video_id,kind,drive_session_url,file_name,mime_type,byte_size,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .bind(sessionId, device.owner_uid, device.device_id, videoId, kind, sessionUrl, metadata.name, mimeType, byteSize, now, now + UPLOAD_SESSION_TTL_MS).run();
    if (kind === "full") await env.DB.prepare("UPDATE videos SET status='uploading',mime_type=?,byte_size=?,uploaded_bytes=0 WHERE video_id=? AND status!='ready'").bind(mimeType, byteSize, videoId).run();
    return json({ sessionId, maxChunkBytes: MAX_CHUNK_BYTES }, 201);
  }

  const videoChunk = path.match(/^\/v1\/videos\/upload-sessions\/([A-Za-z0-9_-]+)$/);
  if (videoChunk && request.method === "PUT") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const session = await env.DB.prepare("SELECT * FROM video_upload_sessions WHERE session_id=? AND device_id=? AND expires_at>?").bind(videoChunk[1], device.device_id, Date.now()).first();
    if (!session) return fail("Upload session not found or expired", 404);
    const data = await request.arrayBuffer();
    if (!data.byteLength || data.byteLength > MAX_CHUNK_BYTES) return fail("Chunk must be between 1 byte and 8 MiB", 413);
    const headers = {};
    for (const name of ["content-range", "content-type"]) if (request.headers.has(name)) headers[name] = request.headers.get(name);
    const response = await fetch(session.drive_session_url, { method: "PUT", headers, body: data });
    const textBody = await response.text();
    const range = request.headers.get("content-range") || "";
    const sent = Number((range.match(/-(\d+)\//) || [])[1] || 0) + 1;
    if ((response.status === 308 || response.status === 200 || response.status === 201) && sent > 0 && session.kind === "full") {
      await env.DB.prepare("UPDATE videos SET uploaded_bytes=?,status='uploading' WHERE video_id=? AND status!='ready' AND status!='deleted'").bind(sent, session.video_id).run();
    }
    return new Response(textBody || null, { status: response.status, headers: { "content-type": response.headers.get("content-type") || "application/json", "cache-control": "no-store" } });
  }

  const videoComplete = path.match(/^\/v1\/videos\/upload-sessions\/([A-Za-z0-9_-]+)\/complete$/);
  if (videoComplete && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const session = await env.DB.prepare("SELECT * FROM video_upload_sessions WHERE session_id=? AND device_id=? AND expires_at>?").bind(videoComplete[1], device.device_id, Date.now()).first();
    if (!session) return fail("Upload session not found or expired", 404);
    const input = await bodyJson(request) || {};
    const fileId = String(input.driveFileId || "");
    if (!fileId) return fail("driveFileId is required");
    const metaResponse = await driveFetch(env, "/files/" + encodeURIComponent(fileId) + "?fields=id,size,appProperties");
    const file = await metaResponse.json();
    if (!metaResponse.ok || !file.id || file.appProperties?.partyparkVideoId !== session.video_id) return fail("Uploaded Drive file does not belong to this video", 403);
    if (Number(file.size || 0) !== Number(session.byte_size)) {
      await driveFetch(env, "/files/" + encodeURIComponent(fileId), { method: "DELETE" });
      return fail("Video size did not match", 502);
    }
    const current = await env.DB.prepare("SELECT status FROM videos WHERE video_id=? AND device_id=?").bind(session.video_id, device.device_id).first();
    if (current?.status === "deleted") {
      await driveFetch(env, "/files/" + encodeURIComponent(file.id), { method: "DELETE" });
      await env.DB.prepare("DELETE FROM video_upload_sessions WHERE session_id=?").bind(session.session_id).run();
      return json({ ok: true, status: "deleted", videoId: session.video_id });
    }
    if (session.kind === "preview") {
      await env.DB.prepare("UPDATE videos SET preview_drive_file_id=? WHERE video_id=? AND device_id=?").bind(file.id, session.video_id, device.device_id).run();
    } else {
      await env.DB.prepare("UPDATE videos SET drive_file_id=?,mime_type=?,status='ready',uploaded_bytes=?,uploaded_at=? WHERE video_id=? AND device_id=?")
        .bind(file.id, session.mime_type, Number(file.size || 0), Date.now(), session.video_id, device.device_id).run();
    }
    await env.DB.prepare("DELETE FROM video_upload_sessions WHERE session_id=?").bind(session.session_id).run();
    return json({ ok: true, videoId: session.video_id, kind: session.kind });
  }

  const videoList = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/videos$/);
  if (videoList && request.method === "GET") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const result = await env.DB.prepare("SELECT video_id AS videoId,file_name AS fileName,byte_size AS byteSize,captured_at AS capturedAt,location,status,uploaded_bytes AS uploadedBytes,preview_drive_file_id AS previewFileId,drive_file_id AS driveFileId,COALESCE(origin,'gallery') AS origin FROM videos WHERE owner_uid=? AND device_id=? AND status!='deleted' ORDER BY captured_at DESC LIMIT 500")
      .bind(uid, videoList[1]).all();
    return json({ videos: result.results || [] });
  }

  if (videoList && request.method === "DELETE") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const origin = new URL(request.url).searchParams.get("origin");
    if (origin !== "gallery" && origin !== "files" && origin !== "remote") return fail("Choose gallery or files");
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(videoList[1], uid).first();
    if (!owned) return fail("Device not found", 404);
    const rows = await env.DB.prepare("SELECT video_id,drive_file_id,preview_drive_file_id FROM videos WHERE owner_uid=? AND device_id=? AND status!='deleted' AND COALESCE(origin,'gallery')=?").bind(uid, videoList[1], origin).all();
    const outcome = await removeOwnedVideos(env, uid, videoList[1], rows.results || []);
    return json({ ok: outcome.failed.length === 0, deleted: outcome.deleted, failed: outcome.failed }, outcome.failed.length ? 207 : 200);
  }

  if (path === "/v1/videos/bulk-delete" && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const input = await bodyJson(request) || {};
    const deviceId = String(input.deviceId || "");
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(deviceId)) return fail("Valid deviceId is required");
    if (!Array.isArray(input.videoIds) || input.videoIds.length < 1 || input.videoIds.length > 500) return fail("videoIds must contain 1 to 500 ids");
    const ids = [...new Set(input.videoIds.map(String))];
    const marks = ids.map(() => "?").join(",");
    const rows = await env.DB.prepare("SELECT video_id,drive_file_id,preview_drive_file_id FROM videos WHERE owner_uid=? AND device_id=? AND video_id IN (" + marks + ")").bind(uid, deviceId, ...ids).all();
    if ((rows.results || []).length !== ids.length) return fail("Selection contains unavailable videos", 409);
    const outcome = await removeOwnedVideos(env, uid, deviceId, rows.results || []);
    return json({ ok: outcome.failed.length === 0, deleted: outcome.deleted, failed: outcome.failed }, outcome.failed.length ? 207 : 200);
  }

  const requestUpload = path.match(/^\/v1\/videos\/([A-Za-z0-9_-]+)\/request-upload$/);
  if (requestUpload && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const video = await env.DB.prepare("SELECT * FROM videos WHERE video_id=? AND owner_uid=?").bind(requestUpload[1], uid).first();
    if (!video) return fail("Video not found", 404);
    if (video.status === "deleted") return json({ ok: false, status: "deleted" });
    if (video.status === "ready") return json({ ok: true, status: "ready" });
    const pending = await env.DB.prepare("SELECT command_id FROM video_commands WHERE video_id=? AND status!='applied'").bind(video.video_id).first();
    if (pending) return json({ ok: true, status: "uploading", commandId: pending.command_id });
    const commandId = randomToken(18);
    await env.DB.prepare("INSERT INTO video_commands(command_id,owner_uid,device_id,video_id,action,status,created_at) VALUES(?,?,?,?,'upload','pending',?)")
      .bind(commandId, uid, video.device_id, video.video_id, Date.now()).run();
    await env.DB.prepare("UPDATE videos SET status='uploading' WHERE video_id=? AND status IN ('listed','missing')").bind(video.video_id).run();
    return json({ ok: true, status: "uploading", commandId }, 201);
  }

  const commandList = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/video-commands$/);
  if (commandList && request.method === "GET") {
    const device = await deviceAuth(request, env);
    if (!device || device.device_id !== commandList[1]) return fail("Device authentication required", 401);
    const rows = await env.DB.prepare("SELECT command_id AS commandId,video_id AS videoId,action,created_at AS createdAt FROM video_commands WHERE device_id=? AND status!='applied' ORDER BY created_at LIMIT 20").bind(device.device_id).all();
    return json({ commands: rows.results || [] });
  }

  const missing = path.match(/^\/v1\/videos\/([A-Za-z0-9_-]+)\/missing$/);
  if (missing && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const input = await bodyJson(request) || {};
    const video = await env.DB.prepare("SELECT status FROM videos WHERE video_id=? AND device_id=?").bind(missing[1], device.device_id).first();
    if (video && video.status !== "ready" && video.status !== "deleted") {
      await env.DB.prepare("UPDATE videos SET status='missing' WHERE video_id=? AND device_id=?").bind(missing[1], device.device_id).run();
    }
    await env.DB.prepare("UPDATE video_commands SET status='applied',applied_at=? WHERE video_id=? AND device_id=? AND status!='applied'").bind(Date.now(), missing[1], device.device_id).run();
    return json({ ok: true, status: video?.status === "ready" ? "ready" : "missing" });
  }

  const cancelVideo = path.match(/^\/v1\/videos\/([A-Za-z0-9_-]+)\/cancel$/);
  if (cancelVideo && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const video = await env.DB.prepare("SELECT device_id,status FROM videos WHERE video_id=? AND owner_uid=?").bind(cancelVideo[1], uid).first();
    if (!video) return fail("Video not found", 404);
    if (video.status === "missing") {
      await env.DB.prepare("UPDATE videos SET status='listed' WHERE video_id=? AND owner_uid=?").bind(cancelVideo[1], uid).run();
    }
    await env.DB.prepare("UPDATE video_commands SET status='applied',applied_at=? WHERE video_id=? AND device_id=? AND status!='applied'").bind(Date.now(), cancelVideo[1], video.device_id).run();
    return json({ ok: true, status: "listed" });
  }

  const ack = path.match(/^\/v1\/videos\/commands\/([A-Za-z0-9_-]+)\/ack$/);
  if (ack && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    await env.DB.prepare("UPDATE video_commands SET status='applied',applied_at=? WHERE command_id=? AND device_id=?").bind(Date.now(), ack[1], device.device_id).run();
    return json({ ok: true });
  }

  const play = path.match(/^\/v1\/videos\/([A-Za-z0-9_-]+)\/play$/);
  if (play && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    await ensureVideoSchema(env);
    const video = await env.DB.prepare("SELECT file_name,mime_type,drive_file_id,status FROM videos WHERE video_id=? AND owner_uid=?").bind(play[1], uid).first();
    if (!video) return fail("Video not found", 404);
    if (video.status !== "ready" || !video.drive_file_id) return fail("Video is not uploaded", 409);
    const ticket = crypto.randomUUID().replace(/-/g, "");
    const expiresAt = Date.now() + 15 * 60 * 1000;
    await env.DB.prepare("INSERT INTO video_play_tickets(ticket,video_id,owner_uid,expires_at) VALUES(?,?,?,?)").bind(ticket, play[1], uid, expiresAt).run();
    const origin = new URL(request.url).origin;
    return json({
      url: `${origin}/v1/videos/${encodeURIComponent(play[1])}/content?which=full&ticket=${ticket}`,
      fileName: video.file_name,
      mimeType: video.mime_type || "video/mp4",
      expiresAt
    });
  }

  const content = path.match(/^\/v1\/videos\/([A-Za-z0-9_-]+)\/content$/);
  if (content && request.method === "GET") {
    const url = new URL(request.url);
    const which = url.searchParams.get("which") === "full" ? "full" : "preview";
    const ticket = url.searchParams.get("ticket") || "";
    let uid = null;
    if (ticket && which === "full") {
      await ensureVideoSchema(env);
      const row = await env.DB.prepare("SELECT owner_uid,expires_at FROM video_play_tickets WHERE ticket=? AND video_id=?").bind(ticket, content[1]).first();
      if (!row || Number(row.expires_at) <= Date.now()) return fail("Play link expired", 401);
      uid = row.owner_uid;
    } else {
      uid = await ownerUid(request, env);
    }
    if (!uid) return fail("Owner authentication required", 401);
    const video = await env.DB.prepare("SELECT file_name,mime_type,preview_drive_file_id,drive_file_id,status FROM videos WHERE video_id=? AND owner_uid=?").bind(content[1], uid).first();
    if (!video) return fail("Video not found", 404);
    const fileId = which === "full" ? video.drive_file_id : video.preview_drive_file_id;
    if (!fileId) return fail(which === "full" ? "Video is not uploaded" : "Preview is not ready", 404);
    if (which === "preview") {
      const media = await cachedDriveFile(env, ctx, "video-preview/" + content[1], fileId, "");
      if (!media) return fail("Google Drive download failed", 502);
      return media;
    }
    const driveHeaders = {};
    const range = request.headers.get("Range");
    if (which === "full" && range) driveHeaders.Range = range;
    const response = await driveFetch(env, "/files/" + encodeURIComponent(fileId) + "?alt=media", { headers: driveHeaders });
    if (!response.ok && response.status !== 206) return fail("Google Drive download failed", 502);
    const headers = new Headers({
      "content-type": video.mime_type || "video/mp4",
      "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(video.file_name)}`,
      "accept-ranges": "bytes",
      "cache-control": "private, no-store"
    });
    for (const name of ["content-length", "content-range"]) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(response.body, { status: response.status, headers });
  }

  return null;
}

async function handleDeviceLog(request, env, deviceId, kind) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS device_logs (
    device_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (device_id, kind)
  )`).run();
  const uid = await ownerUid(request, env);
  const device = uid ? null : await deviceAuth(request, env);
  if (!uid && !device) return fail("Authentication required", 401);
  if (device && device.device_id !== deviceId) return fail("Device authentication required", 401);
  if (uid) {
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(deviceId, uid).first();
    if (!owned) return fail("Device not found", 404);
  }
  if (request.method === "GET") {
    const row = await env.DB.prepare("SELECT body, updated_at AS updatedAt FROM device_logs WHERE device_id=? AND kind=?").bind(deviceId, kind).first();
    return json({ text: row?.body || "", updatedAt: Number(row?.updatedAt || 0) });
  }
  if (request.method !== "PUT") return fail("Method not allowed", 405);
  const input = await bodyJson(request) || {};
  let text = String(input.text ?? "");
  if (text.length > 700000) text = text.slice(text.length - 700000);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO device_logs(device_id,kind,body,updated_at) VALUES(?,?,?,?) ON CONFLICT(device_id,kind) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at")
    .bind(deviceId, kind, text, now).run();
  return json({ ok: true, updatedAt: now });
}

async function ensureMediaOrigin(env) {
  try { await env.DB.prepare("ALTER TABLE photos ADD COLUMN origin TEXT NOT NULL DEFAULT 'gallery'").run(); } catch (error) {}
  try { await env.DB.prepare("ALTER TABLE videos ADD COLUMN origin TEXT NOT NULL DEFAULT 'gallery'").run(); } catch (error) {}
}

let fileSchemaReady = false;
async function ensureFileSchema(env) {
  if (fileSchemaReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS device_files (
    file_id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL,
    device_id TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT,
    byte_size INTEGER,
    location TEXT,
    saved_at INTEGER,
    uploaded_at INTEGER,
    drive_file_id TEXT,
    status TEXT NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS file_upload_sessions (
    session_id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL,
    device_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    drive_session_url TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    location TEXT,
    saved_at INTEGER,
    expires_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS file_download_tickets (
    ticket TEXT PRIMARY KEY,
    file_id TEXT NOT NULL,
    owner_uid TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`).run();
  fileSchemaReady = true;
}

async function ensureFilesFolder(env, device) {
  const deviceFolder = await ensureDeviceFolder(env, device);
  const q = encodeURIComponent(`name='Files' and mimeType='application/vnd.google-apps.folder' and '${deviceFolder}' in parents and trashed=false`);
  const list = await driveFetch(env, `/files?q=${q}&fields=files(id)&pageSize=1`);
  const listed = await list.json();
  if (!list.ok) throw new Error("Drive files-folder lookup failed");
  if (listed.files?.[0]?.id) return listed.files[0].id;
  const create = await driveFetch(env, "/files?fields=id", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Files", mimeType: "application/vnd.google-apps.folder", parents: [deviceFolder] })
  });
  const created = await create.json();
  if (!create.ok || !created.id) throw new Error("Drive files-folder creation failed");
  return created.id;
}

async function removeOwnedVideos(env, uid, deviceId, videos) {
  const deleted = [];
  const failed = [];
  if (!videos.length) return { deleted, failed };
  const accessToken = await googleAccessToken(env);
  let next = 0;
  const worker = async () => {
    while (next < videos.length) {
      const video = videos[next++];
      const ids = [...new Set([video.drive_file_id, video.preview_drive_file_id].filter(Boolean))];
      const results = await Promise.all(ids.map(async id => {
        const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id), {
          method: "DELETE",
          headers: { Authorization: "Bearer " + accessToken }
        });
        return response.ok || response.status === 404;
      }));
      if (results.every(Boolean)) {
        await env.DB.prepare("UPDATE videos SET status='deleted' WHERE video_id=? AND owner_uid=? AND device_id=?").bind(video.video_id, uid, deviceId).run();
        deleted.push(video.video_id);
      } else failed.push(video.video_id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, videos.length) }, () => worker()));
  return { deleted, failed };
}

async function removeOwnedFiles(env, uid, deviceId, files) {
  const deleted = [];
  const failed = [];
  if (!files.length) return { deleted, failed };
  const accessToken = await googleAccessToken(env);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      let ok = true;
      if (file.drive_file_id) {
        const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(file.drive_file_id), {
          method: "DELETE",
          headers: { Authorization: "Bearer " + accessToken }
        });
        ok = response.ok || response.status === 404;
      }
      if (ok) {
        await env.DB.prepare("DELETE FROM device_files WHERE file_id=? AND owner_uid=? AND device_id=?").bind(file.file_id, uid, deviceId).run();
        deleted.push(file.file_id);
      } else failed.push(file.file_id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, files.length) }, () => worker()));
  return { deleted, failed };
}

async function handleStoredFiles(request, env, path) {
  const list = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)\/files$/);
  const waiting = path === "/v1/files/waiting";
  const missingFile = path === "/v1/files/missing";
  const cancelFile = path.match(/^\/v1\/files\/(f[a-f0-9]{8,40})\/cancel$/);
  const session = path === "/v1/files/upload-sessions";
  const chunk = path.match(/^\/v1\/files\/upload-sessions\/([A-Za-z0-9_-]+)$/);
  const complete = path.match(/^\/v1\/files\/upload-sessions\/([A-Za-z0-9_-]+)\/complete$/);
  const bulk = path === "/v1/files/bulk-delete";
  const download = path.match(/^\/v1\/files\/(f[a-f0-9]{8,40})\/download$/);
  const content = path.match(/^\/v1\/files\/(f[a-f0-9]{8,40})\/content$/);
  if (!list && !waiting && !missingFile && !cancelFile && !session && !chunk && !complete && !bulk && !download && !content) return null;
  await ensureFileSchema(env);
  if (list && request.method === "GET") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const rows = await env.DB.prepare("SELECT file_id AS fileId,file_name AS fileName,mime_type AS mimeType,byte_size AS byteSize,location,saved_at AS savedAt,uploaded_at AS uploadedAt,status FROM device_files WHERE owner_uid=? AND device_id=? ORDER BY COALESCE(uploaded_at,saved_at) DESC LIMIT 500")
      .bind(uid, list[1]).all();
    return json({ files: rows.results || [] });
  }
  if (list && request.method === "DELETE") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const status = new URL(request.url).searchParams.get("status");
    if (status !== "ready" && status !== "waiting") return fail("Choose uploaded or waiting");
    const owned = await env.DB.prepare("SELECT device_id FROM devices WHERE device_id=? AND owner_uid=? AND revoked_at IS NULL").bind(list[1], uid).first();
    if (!owned) return fail("Device not found", 404);
    const rows = await env.DB.prepare("SELECT file_id,drive_file_id FROM device_files WHERE owner_uid=? AND device_id=? AND status=?").bind(uid, list[1], status).all();
    const outcome = await removeOwnedFiles(env, uid, list[1], rows.results || []);
    return json({ ok: outcome.failed.length === 0, deleted: outcome.deleted, failed: outcome.failed }, outcome.failed.length ? 207 : 200);
  }
  if (bulk && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const input = await bodyJson(request) || {};
    const deviceId = String(input.deviceId || "");
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(deviceId)) return fail("Valid deviceId is required");
    if (!Array.isArray(input.fileIds) || input.fileIds.length < 1 || input.fileIds.length > 500) return fail("fileIds must contain 1 to 500 ids");
    const ids = [...new Set(input.fileIds.map(String))];
    const marks = ids.map(() => "?").join(",");
    const rows = await env.DB.prepare("SELECT file_id,drive_file_id FROM device_files WHERE owner_uid=? AND device_id=? AND file_id IN (" + marks + ")").bind(uid, deviceId, ...ids).all();
    if ((rows.results || []).length !== ids.length) return fail("Selection contains unavailable files", 409);
    const outcome = await removeOwnedFiles(env, uid, deviceId, rows.results || []);
    return json({ ok: outcome.failed.length === 0, deleted: outcome.deleted, failed: outcome.failed }, outcome.failed.length ? 207 : 200);
  }
  if (download && request.method === "POST") {
    const uid = await ownerUid(request, env);
    if (!uid) return fail("Owner authentication required", 401);
    const row = await env.DB.prepare("SELECT drive_file_id FROM device_files WHERE file_id=? AND owner_uid=? AND status='ready'").bind(download[1], uid).first();
    if (!row?.drive_file_id) return fail("File not found", 404);
    await env.DB.prepare("DELETE FROM file_download_tickets WHERE expires_at<=?").bind(Date.now()).run();
    const ticket = randomToken(18);
    const expiresAt = Date.now() + 10 * 60 * 1000;
    await env.DB.prepare("INSERT INTO file_download_tickets(ticket,file_id,owner_uid,expires_at) VALUES(?,?,?,?)").bind(ticket, download[1], uid, expiresAt).run();
    const origin = new URL(request.url).origin;
    return json({ url: `${origin}/v1/files/${download[1]}/content?ticket=${encodeURIComponent(ticket)}`, expiresAt });
  }
  if (content && request.method === "GET") {
    const ticket = new URL(request.url).searchParams.get("ticket") || "";
    let uid = null;
    if (ticket) {
      const pass = await env.DB.prepare("SELECT file_id,owner_uid,expires_at FROM file_download_tickets WHERE ticket=?").bind(ticket).first();
      if (!pass || pass.file_id !== content[1] || Number(pass.expires_at) <= Date.now()) return fail("Download link expired", 401);
      await env.DB.prepare("DELETE FROM file_download_tickets WHERE ticket=?").bind(ticket).run();
      uid = pass.owner_uid;
    } else {
      uid = await ownerUid(request, env);
      if (!uid) return fail("Owner authentication required", 401);
    }
    const row = await env.DB.prepare("SELECT file_name,mime_type,drive_file_id FROM device_files WHERE file_id=? AND owner_uid=? AND status='ready'").bind(content[1], uid).first();
    if (!row?.drive_file_id) return fail("File not found", 404);
    const response = await driveFetch(env, "/files/" + encodeURIComponent(row.drive_file_id) + "?alt=media");
    if (!response.ok) return fail("Google Drive download failed", 502);
    const headers = new Headers({
      "content-type": row.mime_type || "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.file_name || "file")}`,
      "cache-control": "private, no-store"
    });
    const length = response.headers.get("content-length");
    if (length) headers.set("content-length", length);
    return new Response(response.body, { headers });
  }
  if (download || content) return fail("Method not allowed", 405);
  const device = await deviceAuth(request, env);
  if (!device) return fail("Device authentication required", 401);
  const input = request.method === "PUT" ? null : await bodyJson(request);
  if (waiting && request.method === "POST") {
    const fileId = String(input?.fileId || "");
    if (!/^f[a-f0-9]{8,40}$/.test(fileId)) return fail("fileId is required");
    await env.DB.prepare("INSERT INTO device_files(file_id,owner_uid,device_id,file_name,mime_type,byte_size,location,saved_at,uploaded_at,drive_file_id,status) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,'waiting') ON CONFLICT(file_id) DO UPDATE SET file_name=excluded.file_name,byte_size=excluded.byte_size,location=excluded.location,saved_at=excluded.saved_at")
      .bind(fileId, device.owner_uid, device.device_id, String(input.fileName || "file").slice(0, 240), "application/octet-stream", Number(input.byteSize || 0), String(input.location || "").slice(0, 2000), Number(input.savedAt || Date.now())).run();
    return json({ ok: true, status: "waiting" });
  }
  if (missingFile && request.method === "POST") {
    const device = await deviceAuth(request, env);
    if (!device) return fail("Device authentication required", 401);
    const input = await bodyJson(request) || {};
    const fileId = String(input.fileId || "");
    if (!/^f[a-f0-9]{8,40}$/.test(fileId)) return fail("fileId is required");
    const existing = await env.DB.prepare("SELECT status FROM device_files WHERE file_id=?").bind(fileId).first();
    if (existing?.status === "ready" || existing?.status === "cancelled") return json({ ok: true, status: existing.status });
    await env.DB.prepare("INSERT INTO device_files(file_id,owner_uid,device_id,file_name,mime_type,byte_size,location,saved_at,uploaded_at,drive_file_id,status) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,'missing') ON CONFLICT(file_id) DO UPDATE SET status='missing',file_name=excluded.file_name,byte_size=excluded.byte_size,location=excluded.location,saved_at=excluded.saved_at WHERE device_files.status NOT IN ('ready','cancelled')")
      .bind(fileId, device.owner_uid, device.device_id, String(input.fileName || "file").slice(0, 240), "application/octet-stream", Number(input.byteSize || 0), String(input.location || "").slice(0, 2000), Number(input.savedAt || Date.now())).run();
    return json({ ok: true, status: "missing" });
  }
  if (cancelFile && request.method === "POST") {
    const device = await deviceAuth(request, env);
    const uid = device ? device.owner_uid : await ownerUid(request, env);
    if (!uid) return fail("Authentication required", 401);
    await env.DB.prepare("UPDATE device_files SET status='cancelled' WHERE file_id=? AND owner_uid=? AND status='missing'").bind(cancelFile[1], uid).run();
    return json({ ok: true, status: "cancelled" });
  }
  if (session && request.method === "POST") {
    const fileId = String(input?.fileId || "");
    const fileName = String(input?.fileName || "file").slice(0, 240);
    const mimeType = String(input?.mimeType || "application/octet-stream");
    const byteSize = Number(input?.byteSize || 0);
    if (!/^f[a-f0-9]{8,40}$/.test(fileId) || !Number.isSafeInteger(byteSize) || byteSize <= 0) return fail("A valid file upload is required");
    const folderId = await ensureFilesFolder(env, device);
    const metadata = { name: fileName.replace(/[\\/]/g, "_"), mimeType, parents: [folderId], appProperties: { partyparkDeviceId: device.device_id, partyparkFileId: fileId } };
    const response = await driveFetch(env, "/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size", {
      method: "POST",
      headers: { "content-type": "application/json", "x-upload-content-type": mimeType, "x-upload-content-length": String(byteSize) },
      body: JSON.stringify(metadata)
    });
    if (!response.ok) return fail("Google Drive could not start the file upload", 502);
    const sessionUrl = response.headers.get("Location");
    if (!sessionUrl) return fail("Drive did not return a file upload session", 502);
    const sessionId = randomToken(18);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO file_upload_sessions(session_id,owner_uid,device_id,file_id,drive_session_url,file_name,mime_type,byte_size,location,saved_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .bind(sessionId, device.owner_uid, device.device_id, fileId, sessionUrl, metadata.name, mimeType, byteSize, String(input.location || ""), Number(input.savedAt || now), now + UPLOAD_SESSION_TTL_MS).run();
    return json({ sessionId }, 201);
  }
  if (chunk && request.method === "PUT") {
    const row = await env.DB.prepare("SELECT * FROM file_upload_sessions WHERE session_id=? AND device_id=? AND expires_at>?").bind(chunk[1], device.device_id, Date.now()).first();
    if (!row) return fail("Upload session not found or expired", 404);
    const data = await request.arrayBuffer();
    if (!data.byteLength || data.byteLength > MAX_CHUNK_BYTES) return fail("Chunk must be between 1 byte and 8 MiB", 413);
    const headers = {};
    for (const name of ["content-range", "content-type"]) if (request.headers.has(name)) headers[name] = request.headers.get(name);
    const response = await fetch(row.drive_session_url, { method: "PUT", headers, body: data });
    const textBody = await response.text();
    return new Response(textBody || null, { status: response.status, headers: { "content-type": response.headers.get("content-type") || "application/json", "cache-control": "no-store" } });
  }
  if (complete && request.method === "POST") {
    const row = await env.DB.prepare("SELECT * FROM file_upload_sessions WHERE session_id=? AND device_id=? AND expires_at>?").bind(complete[1], device.device_id, Date.now()).first();
    if (!row) return fail("Upload session not found or expired", 404);
    const fileId = String(input?.driveFileId || "");
    if (!fileId) return fail("driveFileId is required");
    const metaResponse = await driveFetch(env, "/files/" + encodeURIComponent(fileId) + "?fields=id,size,appProperties");
    const file = await metaResponse.json();
    if (!metaResponse.ok || !file.id || file.appProperties?.partyparkFileId !== row.file_id) return fail("Uploaded Drive file does not belong to this file", 403);
    if (Number(file.size || 0) !== Number(row.byte_size)) {
      await driveFetch(env, "/files/" + encodeURIComponent(fileId), { method: "DELETE" });
      return fail("File size did not match", 502);
    }
    const now = Date.now();
    await env.DB.prepare("INSERT INTO device_files(file_id,owner_uid,device_id,file_name,mime_type,byte_size,location,saved_at,uploaded_at,drive_file_id,status) VALUES(?,?,?,?,?,?,?,?,?,?,'ready') ON CONFLICT(file_id) DO UPDATE SET status='ready',drive_file_id=excluded.drive_file_id,uploaded_at=excluded.uploaded_at,byte_size=excluded.byte_size,file_name=excluded.file_name,location=excluded.location")
      .bind(row.file_id, device.owner_uid, device.device_id, row.file_name, row.mime_type, Number(file.size || 0), row.location, row.saved_at, now, file.id).run();
    await env.DB.prepare("DELETE FROM file_upload_sessions WHERE session_id=?").bind(row.session_id).run();
    return json({ ok: true, fileId: row.file_id });
  }
  return fail("Method not allowed", 405);
}

async function cleanupVideoSessions(env) {
  try {
    await ensureVideoSchema(env);
    await env.DB.prepare("DELETE FROM video_upload_sessions WHERE expires_at<=?").bind(Date.now()).run();
    await env.DB.prepare("DELETE FROM video_play_tickets WHERE expires_at<=?").bind(Date.now()).run();
  } catch (error) {
    console.error("Video session cleanup failed", error);
  }
}
export default {
  async fetch(request, env, ctx) {
    let response;
    try { response = await handle(request, env, ctx); }
    catch (error) { console.error("Partypark backend error", error); response = fail("Internal backend error",500); }
    return cors(request,response,env);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      await env.DB.prepare("DELETE FROM activation_codes WHERE expires_at<=? OR consumed_at IS NOT NULL").bind(Date.now()-CODE_TTL_MS).run();
      await env.DB.prepare("DELETE FROM upload_sessions WHERE expires_at<=?").bind(Date.now()).run();
      await cleanupVideoSessions(env);
    })());
  }
};
