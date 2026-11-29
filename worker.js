
const ALLOWED_ORIGINS = [
  "https://etherion-archive.pages.dev"
];

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8"
};

function response(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...JSON_HEADERS,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS, HEAD",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
      "Vary": "Origin"
    }
  });
}

function getOrigin(request) {
  const origin = request.headers.get("Origin") || "";
  return ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
}

function getToken(request) {
  const auth = request.headers.get("Authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

async function supabaseRequest(env, path, token, options = {}) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;

  const headers = {
    "apikey": env.SUPABASE_PUBLISHABLE_KEY,
    "Authorization": `Bearer ${token || env.SUPABASE_PUBLISHABLE_KEY}`,
    "Content-Type": "application/json",
    ...options.headers
  };

  return fetch(url, {
    ...options,
    headers
  });
}

async function supabaseServiceRequest(env, path, options = {}) {
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY belum dikonfigurasi sebagai Secret di Worker.");
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      "apikey": key,
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
      ...options.headers
    }
  });
}

async function logWandererActivity(env, activity) {
  // Server-only write. Never expose the service-role credential to the browser.
  try {
    const res = await supabaseServiceRequest(env, "wanderer_activities", {
      method: "POST",
      headers: { "Prefer": "return=minimal" },
      body: JSON.stringify(activity)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("Activity log failed:", res.status, detail.slice(0, 300));
    }
  } catch (error) {
    console.error("Activity log unavailable:", error?.message || String(error));
  }
}

async function supabaseAuth(env, token) {
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: {
      "apikey": env.SUPABASE_PUBLISHABLE_KEY,
      "Authorization": `Bearer ${token}`
    }
  });

  if (!res.ok) return null;
  return await res.json();
}

async function verifyHighCurator(env, request) {
  const token = getToken(request);
  if (!token) return null;

  const user = await supabaseAuth(env, token);
  if (!user?.id) return null;

  const check = await supabaseRequest(
    env,
    `high_curators?select=user_id&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,
    token
  );

  if (!check.ok) return null;

  const rows = await check.json();
  return rows.length ? { user, token } : null;
}

function safeSlug(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);
}

function validUUID(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || "")
  );
}

function wordCount(value) {
  return String(value || "").trim().split(/\s+/).filter(Boolean).length;
}

function jsonError(message, status = 400) {
  return { error: message, status };
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function uploadImage(env, token, bucket, folder, body, maxSize) {
  const base64 = String(body?.fileBase64 || "");
  const contentType = String(body?.contentType || "").toLowerCase();
  const fileName = String(body?.fileName || "image");

  const allowed = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif"
  ];

  if (!allowed.includes(contentType)) {
    return { error: "Format gambar tidak didukung." };
  }

  if (!base64) {
    return { error: "File gambar kosong." };
  }

  const cleanBase64 = base64.replace(/^data:[^,]+,/, "");
  let binary;

  try {
    const decoded = atob(cleanBase64);
    binary = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
      binary[i] = decoded.charCodeAt(i);
    }
  } catch {
    return { error: "Data gambar tidak valid." };
  }

  if (binary.byteLength > maxSize) {
    return { error: "Ukuran gambar terlalu besar." };
  }

  const extension = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif"
  }[contentType];

  const randomName = crypto.randomUUID();
  const path = `${folder}/${randomName}.${extension}`;

  const upload = await fetch(
    `${env.SUPABASE_URL}/storage/v1/object/${bucket}/${path}`,
    {
      method: "POST",
      headers: {
        "apikey": env.SUPABASE_PUBLISHABLE_KEY,
        "Authorization": `Bearer ${token}`,
        "Content-Type": contentType,
        "x-upsert": "true"
      },
      body: binary
    }
  );

  const result = await upload.json().catch(() => ({}));

  if (!upload.ok) {
    return {
      error: result.message || result.error || "Upload gagal."
    };
  }

  return {
    url: `${env.SUPABASE_URL}/storage/v1/object/public/${bucket}/${path}`,
    path
  };
}

async function handleRequest(request, env) {
  const origin = getOrigin(request);
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS, HEAD",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
        "Vary": "Origin"
      }
    });
  }

  if (!["GET", "POST", "PATCH", "DELETE", "HEAD"].includes(method)) {
    return response(jsonError("Method tidak diizinkan.", 405), 405, origin);
  }

  if (path === "/health") {
    return response({
      status: "connected",
      service: "THE ETHERION ARCHIVE API"
    }, 200, origin);
  }

  // PUBLIC SUPABASE AUTH CONFIG (publishable key is intended for client use)
  if (path === "/api/auth/config" && method === "GET") {
    if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
      return response(jsonError("Konfigurasi Supabase Auth belum tersedia di Worker.", 503), 503, origin);
    }
    return response({
      supabaseUrl: env.SUPABASE_URL,
      publishableKey: env.SUPABASE_PUBLISHABLE_KEY
    }, 200, origin);
  }

  // AUTHENTICATION CHECK
  if (path === "/api/admin/check" && method === "GET") {
    const admin = await verifyHighCurator(env, request);
    return response({
      authenticated: !!admin,
      role: admin ? "High Curator" : null
    }, admin ? 200 : 401, origin);
  }

  // PUBLIC CHRONICLE CATALOG
  if (path === "/api/chronicles" && method === "GET") {
    const res = await supabaseRequest(
      env,
      "chronicles?select=*&status=eq.published&order=published_at.desc"
    );

    const data = await res.json().catch(() => []);
    return response(res.ok ? data : jsonError(data.message || "Gagal memuat Repository."), res.ok ? 200 : res.status, origin);
  }

  // ADMIN CHRONICLE LIST
  if (path === "/api/admin/chronicles" && method === "GET") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const res = await supabaseRequest(
      env,
      "chronicles?select=*&order=created_at.desc",
      admin.token
    );

    const data = await res.json().catch(() => []);
    return response(res.ok ? data : jsonError(data.message || "Gagal memuat Chronicle."), res.ok ? 200 : res.status, origin);
  }

  // CREATE CHRONICLE
  if (path === "/api/admin/chronicles" && method === "POST") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const body = await readBody(request);
    if (!body?.original_title || !body?.translated_title) {
      return response(jsonError("Judul asli dan judul terjemahan wajib diisi."), 400, origin);
    }

    const payload = {
      slug: safeSlug(body.slug || body.translated_title),
      original_title: body.original_title,
      translated_title: body.translated_title,
      original_author: body.original_author || "",
      translator: body.translator || "",
      source_language: body.source_language || "",
      target_language: body.target_language || "Indonesia",
      synopsis: body.synopsis || "",
      cover_url: body.cover_url || null,
      genres: Array.isArray(body.genres) ? body.genres : [],
      tags: Array.isArray(body.tags) ? body.tags : [],
      status: ["draft", "published", "archived"].includes(body.status) ? body.status : "draft",
      published_at: body.status === "published" ? new Date().toISOString() : null
    };

    const res = await supabaseRequest(
      env,
      "chronicles",
      admin.token,
      {
        method: "POST",
        headers: { "Prefer": "return=representation" },
        body: JSON.stringify(payload)
      }
    );

    const data = await res.json().catch(() => ({}));
    return response(res.ok ? data : jsonError(data.message || "Gagal membuat Chronicle."), res.ok ? 201 : res.status, origin);
  }

  // UPDATE CHRONICLE
  const chronicleMatch = path.match(/^\/api\/admin\/chronicles\/([0-9a-f-]+)$/i);

  if (chronicleMatch && method === "PATCH") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const id = chronicleMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Chronicle tidak valid."), 400, origin);

    const body = await readBody(request);
    const allowed = [
      "slug", "original_title", "translated_title", "original_author",
      "translator", "source_language", "target_language", "synopsis",
      "cover_url", "genres", "tags", "status"
    ];

    const payload = {};
    for (const key of allowed) {
      if (body && Object.prototype.hasOwnProperty.call(body, key)) {
        payload[key] = body[key];
      }
    }

    if (payload.slug) payload.slug = safeSlug(payload.slug);

    if (payload.status === "published") {
      payload.published_at = new Date().toISOString();
    } else if (payload.status === "draft" || payload.status === "archived") {
      payload.published_at = null;
    }

    payload.updated_at = new Date().toISOString();

    const res = await supabaseRequest(
      env,
      `chronicles?id=eq.${id}`,
      admin.token,
      {
        method: "PATCH",
        headers: { "Prefer": "return=representation" },
        body: JSON.stringify(payload)
      }
    );

    const data = await res.json().catch(() => ({}));
    return response(res.ok ? data : jsonError(data.message || "Gagal memperbarui Chronicle."), res.ok ? 200 : res.status, origin);
  }

  // DELETE CHRONICLE
  if (chronicleMatch && method === "DELETE") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const id = chronicleMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Chronicle tidak valid."), 400, origin);

    const res = await supabaseRequest(
      env,
      `chronicles?id=eq.${id}`,
      admin.token,
      { method: "DELETE" }
    );

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return response(jsonError(data.message || "Gagal menghapus Chronicle."), res.status, origin);
    }

    return response({ success: true }, 200, origin);
  }

  // UPLOAD CHRONICLE COVER
  if (path === "/api/admin/upload-cover" && method === "POST") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const body = await readBody(request);
    const result = await uploadImage(
      env,
      admin.token,
      "chronicle-covers",
      "covers",
      body,
      5 * 1024 * 1024
    );

    return response(result.error ? jsonError(result.error) : result, result.error ? 400 : 200, origin);
  }

  // ADMIN FRAGMENT LIST
  if (path === "/api/admin/fragments" && method === "GET") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const chronicleId = url.searchParams.get("chronicle_id");
    if (!validUUID(chronicleId)) {
      return response(jsonError("chronicle_id tidak valid."), 400, origin);
    }

    const res = await supabaseRequest(
      env,
      `fragments?select=*&chronicle_id=eq.${chronicleId}&order=fragment_number.asc`,
      admin.token
    );

    const data = await res.json().catch(() => []);
    return response(res.ok ? data : jsonError(data.message || "Gagal memuat Fragment."), res.ok ? 200 : res.status, origin);
  }

  // CREATE FRAGMENT
  if (path === "/api/admin/fragments" && method === "POST") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const body = await readBody(request);

    if (!validUUID(body?.chronicle_id)) {
      return response(jsonError("Chronicle wajib dipilih."), 400, origin);
    }

    if (!Number.isInteger(Number(body?.fragment_number)) || Number(body.fragment_number) < 1) {
      return response(jsonError("Nomor Fragment tidak valid."), 400, origin);
    }

    if (!String(body?.title || "").trim()) {
      return response(jsonError("Judul Fragment wajib diisi."), 400, origin);
    }

    const textContent = String(body.content_text || "");
    const status = ["draft", "published", "archived"].includes(body.status) ? body.status : "draft";

    const payload = {
      chronicle_id: body.chronicle_id,
      fragment_number: Number(body.fragment_number),
      title: String(body.title).trim(),
      content: body.content && typeof body.content === "object"
        ? body.content
        : { type: "doc", content: [] },
      content_text: textContent,
      word_count: wordCount(textContent),
      status,
      published_at: status === "published" ? new Date().toISOString() : null,
      updated_at: new Date().toISOString()
    };

    const res = await supabaseRequest(
      env,
      "fragments",
      admin.token,
      {
        method: "POST",
        headers: { "Prefer": "return=representation" },
        body: JSON.stringify(payload)
      }
    );

    const data = await res.json().catch(() => ({}));
    return response(res.ok ? data : jsonError(data.message || "Gagal membuat Fragment."), res.ok ? 201 : res.status, origin);
  }

  // UPDATE FRAGMENT
  const fragmentMatch = path.match(/^\/api\/admin\/fragments\/([0-9a-f-]+)$/i);

  if (fragmentMatch && method === "PATCH") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const id = fragmentMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Fragment tidak valid."), 400, origin);

    const body = await readBody(request);
    const payload = {};

    if (body && Object.prototype.hasOwnProperty.call(body, "fragment_number")) {
      const number = Number(body.fragment_number);
      if (!Number.isInteger(number) || number < 1) {
        return response(jsonError("Nomor Fragment tidak valid."), 400, origin);
      }
      payload.fragment_number = number;
    }

    if (body && Object.prototype.hasOwnProperty.call(body, "title")) {
      if (!String(body.title || "").trim()) {
        return response(jsonError("Judul Fragment tidak boleh kosong."), 400, origin);
      }
      payload.title = String(body.title).trim();
    }

    if (body && Object.prototype.hasOwnProperty.call(body, "content")) {
      if (!body.content || typeof body.content !== "object") {
        return response(jsonError("Format content tidak valid."), 400, origin);
      }
      payload.content = body.content;
    }

    if (body && Object.prototype.hasOwnProperty.call(body, "content_text")) {
      payload.content_text = String(body.content_text || "");
      payload.word_count = wordCount(payload.content_text);
    }

    if (body && Object.prototype.hasOwnProperty.call(body, "status")) {
      if (!["draft", "published", "archived"].includes(body.status)) {
        return response(jsonError("Status Fragment tidak valid."), 400, origin);
      }

      payload.status = body.status;
      payload.published_at = body.status === "published"
        ? new Date().toISOString()
        : null;
    }

    payload.updated_at = new Date().toISOString();

    const res = await supabaseRequest(
      env,
      `fragments?id=eq.${id}`,
      admin.token,
      {
        method: "PATCH",
        headers: { "Prefer": "return=representation" },
        body: JSON.stringify(payload)
      }
    );

    const data = await res.json().catch(() => ({}));
    return response(res.ok ? data : jsonError(data.message || "Gagal memperbarui Fragment."), res.ok ? 200 : res.status, origin);
  }

  // DELETE FRAGMENT
  if (fragmentMatch && method === "DELETE") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const id = fragmentMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Fragment tidak valid."), 400, origin);

    const res = await supabaseRequest(
      env,
      `fragments?id=eq.${id}`,
      admin.token,
      { method: "DELETE" }
    );

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return response(jsonError(data.message || "Gagal menghapus Fragment."), res.status, origin);
    }

    return response({ success: true }, 200, origin);
  }

  // UPLOAD FRAGMENT IMAGE
  if (path === "/api/admin/upload-fragment-image" && method === "POST") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);

    const body = await readBody(request);
    const result = await uploadImage(
      env,
      admin.token,
      "fragment-assets",
      "images",
      body,
      10 * 1024 * 1024
    );

    return response(result.error ? jsonError(result.error) : result, result.error ? 400 : 200, origin);
  }

  // PUBLIC CHRONICLE DETAIL
  const detailMatch = path.match(/^\/api\/chronicles\/([^/]+)$/);

  if (detailMatch && method === "GET") {
    const slug = decodeURIComponent(detailMatch[1]);

    const res = await supabaseRequest(
      env,
      `chronicles?select=*&slug=eq.${encodeURIComponent(slug)}&status=eq.published&limit=1`
    );

    const data = await res.json().catch(() => []);
    if (!res.ok) return response(jsonError(data.message || "Gagal memuat Chronicle."), res.status, origin);
    if (!data.length) return response(jsonError("Chronicle tidak ditemukan.", 404), 404, origin);

    return response(data[0], 200, origin);
  }

  // PUBLIC FRAGMENT LIST FOR CHRONICLE
  const publicFragmentsMatch = path.match(/^\/api\/chronicles\/([^/]+)\/fragments$/);

  if (publicFragmentsMatch && method === "GET") {
    const slug = decodeURIComponent(publicFragmentsMatch[1]);

    const chronicleRes = await supabaseRequest(
      env,
      `chronicles?select=id&slug=eq.${encodeURIComponent(slug)}&status=eq.published&limit=1`
    );

    const chronicles = await chronicleRes.json().catch(() => []);
    if (!chronicleRes.ok || !chronicles.length) {
      return response(jsonError("Chronicle tidak ditemukan.", 404), 404, origin);
    }

    const res = await supabaseRequest(
      env,
      `fragments?select=id,chronicle_id,fragment_number,title,word_count,published_at&chronicle_id=eq.${chronicles[0].id}&status=eq.published&order=fragment_number.asc`
    );

    const data = await res.json().catch(() => []);
    return response(res.ok ? data : jsonError(data.message || "Gagal memuat Fragment."), res.ok ? 200 : res.status, origin);
  }

  // PUBLIC FRAGMENT READER
  const readerMatch = path.match(/^\/api\/fragments\/([0-9a-f-]+)$/i);

  if (readerMatch && method === "GET") {
    const id = readerMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Fragment tidak valid."), 400, origin);

    const res = await supabaseRequest(
      env,
      `fragments?select=id,chronicle_id,fragment_number,title,content,content_text,word_count,published_at&id=eq.${id}&status=eq.published&limit=1`
    );

    const data = await res.json().catch(() => []);
    if (!res.ok) return response(jsonError(data.message || "Gagal memuat Fragment."), res.status, origin);
    if (!data.length) return response(jsonError("Fragment tidak ditemukan.", 404), 404, origin);

    return response(data[0], 200, origin);
  }


  // MARGINALIA: USE THE EXISTING ETHERION ANNOTATION TABLE
  const marginaliaFragmentMatch = path.match(/^\/api\/fragments\/([0-9a-f-]+)\/marginalia$/i);
  if (marginaliaFragmentMatch && (method === "GET" || method === "POST")) {
    const fragmentId = marginaliaFragmentMatch[1];
    if (!validUUID(fragmentId)) return response(jsonError("ID Fragment tidak valid."), 400, origin);
    const fragmentCheck = await supabaseRequest(env,
      `fragments?select=id,chronicle_id&id=eq.${fragmentId}&status=eq.published&limit=1`);
    const fragmentRows = await fragmentCheck.json().catch(() => []);
    if (!fragmentCheck.ok || !fragmentRows.length) return response(jsonError("Fragment tidak ditemukan atau belum diterbitkan.", 404), 404, origin);

    if (method === "GET") {
      const rowsRes = await supabaseRequest(env,
        `marginalia?select=id,fragment_id,user_id,parent_id,block_id,content_version,start_offset,end_offset,selected_text,quote_context,body,created_at,updated_at&fragment_id=eq.${fragmentId}&order=created_at.asc&limit=300`);
      const rows = await rowsRes.json().catch(() => []);
      return response(rowsRes.ok ? rows : jsonError(rows.message || "Gagal memuat Marginalia."), rowsRes.ok ? 200 : rowsRes.status, origin);
    }

    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan untuk menulis Marginalia.", 401), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid.", 401), 401, origin);
    const body = await readBody(request);
    const note = String(body?.body || "").trim();
    const parentId = body?.parent_id ? String(body.parent_id) : null;
    if (!note || note.length > 3000) return response(jsonError("Marginalia wajib diisi dan maksimal 3.000 karakter."), 400, origin);
    let parentAuthorId = null;
    if (parentId) {
      if (!validUUID(parentId)) return response(jsonError("ID catatan induk tidak valid."), 400, origin);
      const parentRes = await supabaseRequest(env,
        `marginalia?select=id,user_id&id=eq.${parentId}&fragment_id=eq.${fragmentId}&limit=1`, token);
      const parents = await parentRes.json().catch(() => []);
      if (!parentRes.ok || !parents.length) return response(jsonError("Catatan induk tidak ditemukan pada Fragment ini.", 404), 404, origin);
      parentAuthorId = parents[0].user_id || null;
    }
    const insertRes = await supabaseRequest(env,
      "marginalia?select=id,fragment_id,user_id,parent_id,block_id,content_version,start_offset,end_offset,selected_text,quote_context,body,created_at,updated_at", token, {
        method: "POST", headers: { "Prefer": "return=representation" },
        body: JSON.stringify({ fragment_id: fragmentId, user_id: user.id, parent_id: parentId, body: note, content_version: 1 })
      });
    const inserted = await insertRes.json().catch(() => []);
    if (!insertRes.ok) return response(jsonError(inserted.message || "Marginalia gagal disimpan."), insertRes.status, origin);

    const savedNote = inserted[0] || null;

    // Record only a Marginalia action that was actually accepted by the database.
    await logWandererActivity(env, {
      user_id: user.id,
      activity_type: parentId ? "marginalia_replied" : "marginalia_created",
      chronicle_id: fragmentRows[0]?.chronicle_id || null,
      fragment_id: fragmentId,
      visibility: "public",
      metadata: { marginalia_id: savedNote?.id || null }
    });

    // A reply creates an Echo for the original note's author. Notification failure
    // must never roll back or hide a successfully published Marginalia.
    if (parentAuthorId && parentAuthorId !== user.id && savedNote?.id) {
      try {
        await supabaseRequest(env, "echoes", token, {
          method: "POST",
          headers: { "Prefer": "return=minimal" },
          body: JSON.stringify({
            recipient_id: parentAuthorId,
            actor_id: user.id,
            notification_type: "marginalia_reply",
            title: "A Wanderer replied to your Marginalia",
            message: note.slice(0, 240),
            chronicle_id: null,
            fragment_id: fragmentId,
            marginalia_id: savedNote.id,
            is_read: false
          })
        });
      } catch (_) { /* best-effort notification */ }
    }
    return response(savedNote, 201, origin);
  }

  // HIGH CURATOR: REVIEW EXISTING MARGINALIA RECORDS
  if (path === "/api/admin/marginalia" && method === "GET") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan.", 401), 401, origin);
    const rowsRes = await supabaseRequest(env,
      "marginalia?select=id,fragment_id,user_id,parent_id,block_id,content_version,selected_text,quote_context,body,created_at,updated_at&order=created_at.desc&limit=300", admin.token);
    const rows = await rowsRes.json().catch(() => []);
    return response(rowsRes.ok ? rows : jsonError(rows.message || "Gagal memuat Marginalia."), rowsRes.ok ? 200 : rowsRes.status, origin);
  }

  // MARGINALIA: AUTHOR OR HIGH CURATOR MAY DELETE A NOTE
  const marginaliaMatch = path.match(/^\/api\/marginalia\/([0-9a-f-]+)$/i);
  if (marginaliaMatch && method === "DELETE") {
    const id = marginaliaMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Marginalia tidak valid."), 400, origin);
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan."), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid."), 401, origin);
    const delRes = await supabaseRequest(env, `marginalia?id=eq.${id}`, token, { method: "DELETE" });
    if (!delRes.ok) { const err = await delRes.json().catch(() => ({})); return response(jsonError(err.message || "Marginalia gagal dihapus."), delRes.status, origin); }
    return response({ deleted: true }, 200, origin);
  }

  // GATHERING: PUBLIC ACTIVE CHANNELS
  if (path === "/api/gathering/channels" && method === "GET") {
    const res = await supabaseRequest(
      env,
      "gathering_channels?select=id,slug,name,description,sort_order&is_active=eq.true&order=sort_order.asc"
    );
    const data = await res.json().catch(() => []);
    return response(res.ok ? data : jsonError(data.message || "Gagal memuat channel Gathering."), res.ok ? 200 : res.status, origin);
  }

  // GATHERING: RECENT MESSAGES IN A CHANNEL
  if (path === "/api/gathering/messages" && method === "GET") {
    const channelSlug = String(url.searchParams.get("channel") || "").trim();
    if (!channelSlug || !/^[a-z0-9-]{1,60}$/.test(channelSlug)) {
      return response(jsonError("Channel tidak valid."), 400, origin);
    }

    const channelRes = await supabaseRequest(
      env,
      `gathering_channels?select=id&slug=eq.${encodeURIComponent(channelSlug)}&is_active=eq.true&limit=1`
    );
    const channels = await channelRes.json().catch(() => []);
    if (!channelRes.ok) return response(jsonError(channels.message || "Gagal memeriksa channel."), channelRes.status, origin);
    if (!channels.length) return response(jsonError("Channel tidak ditemukan.", 404), 404, origin);

    const messagesRes = await supabaseRequest(
      env,
      `gathering_messages?select=id,channel_id,user_id,body:content,created_at&channel_id=eq.${channels[0].id}&order=created_at.desc&limit=60`
    );
    const messages = await messagesRes.json().catch(() => []);
    return response(messagesRes.ok ? messages.reverse() : jsonError(messages.message || "Gagal memuat pesan."), messagesRes.ok ? 200 : messagesRes.status, origin);
  }

  // GATHERING: AUTHENTICATED MESSAGE POST
  if (path === "/api/gathering/messages" && method === "POST") {
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan untuk mengirim pesan.", 401), 401, origin);

    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi login tidak valid.", 401), 401, origin);

    const body = await readBody(request);
    const channelSlug = String(body?.channel || "").trim();
    const message = String(body?.body || "").trim();

    if (!channelSlug || !/^[a-z0-9-]{1,60}$/.test(channelSlug)) {
      return response(jsonError("Channel tidak valid."), 400, origin);
    }
    if (!message || message.length > 1000) {
      return response(jsonError("Pesan wajib diisi dan maksimal 1.000 karakter."), 400, origin);
    }

    const channelRes = await supabaseRequest(
      env,
      `gathering_channels?select=id&slug=eq.${encodeURIComponent(channelSlug)}&is_active=eq.true&limit=1`
    );
    const channels = await channelRes.json().catch(() => []);
    if (!channelRes.ok) return response(jsonError(channels.message || "Gagal memeriksa channel."), channelRes.status, origin);
    if (!channels.length) return response(jsonError("Channel tidak ditemukan.", 404), 404, origin);

    const insertRes = await supabaseRequest(
      env,
      "gathering_messages?select=id,channel_id,user_id,body:content,created_at",
      token,
      {
        method: "POST",
        headers: { "Prefer": "return=representation" },
        body: JSON.stringify({
          channel_id: channels[0].id,
          user_id: user.id,
          content: message
        })
      }
    );
    const inserted = await insertRes.json().catch(() => []);
    if (!insertRes.ok) return response(jsonError(inserted.message || "Pesan gagal dikirim. Periksa izin database."), insertRes.status, origin);
    return response(inserted[0] || null, 201, origin);
  }

  // PHASE 5: FRAGMENT APPRECIATIONS
  const appreciationMatch = path.match(/^\/api\/fragments\/([0-9a-f-]+)\/appreciations$/i);
  if (appreciationMatch && ["GET", "POST", "DELETE"].includes(method)) {
    const fragmentId = appreciationMatch[1];
    if (!validUUID(fragmentId)) return response(jsonError("ID Fragment tidak valid."), 400, origin);
    const fragmentRes = await supabaseRequest(env,
      `fragments?select=id,chronicle_id&id=eq.${fragmentId}&status=eq.published&limit=1`);
    const fragments = await fragmentRes.json().catch(() => []);
    if (!fragmentRes.ok || !fragments.length) return response(jsonError("Fragment tidak ditemukan atau belum diterbitkan.", 404), 404, origin);

    if (method === "GET") {
      const countRes = await supabaseRequest(env,
        `fragment_appreciation_counts?select=fragment_id,appreciation_count&fragment_id=eq.${fragmentId}`);
      const countRows = await countRes.json().catch(() => []);
      if (!countRes.ok) return response(jsonError("Gagal memuat jumlah Appreciation."), countRes.status, origin);
      const token = getToken(request);
      let appreciated = false;
      if (token) {
        const user = await supabaseAuth(env, token);
        if (user?.id) {
          const ownRes = await supabaseRequest(env,
            `fragment_appreciations?select=id&fragment_id=eq.${fragmentId}&user_id=eq.${encodeURIComponent(user.id)}&limit=1`, token);
          const ownRows = await ownRes.json().catch(() => []);
          appreciated = ownRes.ok && ownRows.length > 0;
        }
      }
      return response({ fragment_id: fragmentId, count: Number(countRows?.[0]?.appreciation_count || 0), appreciated }, 200, origin);
    }

    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan untuk memberi Appreciation.", 401), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid."), 401, origin);

    if (method === "POST") {
      const writeRes = await supabaseRequest(env, "fragment_appreciations?select=id,fragment_id,user_id,created_at", token, {
        method: "POST", headers: { "Prefer": "return=representation" },
        body: JSON.stringify({ fragment_id: fragmentId, user_id: user.id })
      });
      const result = await writeRes.json().catch(() => []);
      if (!writeRes.ok) {
        // A repeated tap is idempotent; an existing appreciation is not an error.
        if (writeRes.status === 409 || result.code === "23505") {
          const existingRes = await supabaseRequest(env,
            `fragment_appreciations?select=id,fragment_id,user_id,created_at&fragment_id=eq.${fragmentId}&user_id=eq.${encodeURIComponent(user.id)}&limit=1`, token);
          const existing = await existingRes.json().catch(() => []);
          if (existingRes.ok && existing.length) return response({ ...existing[0], appreciated: true, already_appreciated: true }, 200, origin);
        }
        return response(jsonError(result.message || "Appreciation gagal disimpan."), writeRes.status, origin);
      }
      const saved = result[0] || { fragment_id: fragmentId, user_id: user.id };
      await logWandererActivity(env, {
        user_id: user.id,
        activity_type: "fragment_appreciated",
        chronicle_id: fragments[0].chronicle_id,
        fragment_id: fragmentId,
        visibility: "public",
        metadata: { appreciation_id: saved.id || null }
      });
      return response({ ...saved, appreciated: true }, 201, origin);
    }

    const deleteRes = await supabaseRequest(env,
      `fragment_appreciations?fragment_id=eq.${fragmentId}&user_id=eq.${encodeURIComponent(user.id)}`, token, { method: "DELETE" });
    if (!deleteRes.ok) {
      const err = await deleteRes.json().catch(() => ({}));
      return response(jsonError(err.message || "Appreciation gagal dibatalkan."), deleteRes.status, origin);
    }
    return response({ fragment_id: fragmentId, appreciated: false }, 200, origin);
  }

  // PHASE 5: WANDERER ACTIVITY HISTORY (private to the authenticated owner).
  if (path === "/api/me/activities" && method === "GET") {
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan."), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid."), 401, origin);
    const res = await supabaseRequest(env,
      `wanderer_activities?select=id,activity_type,chronicle_id,fragment_id,visibility,metadata,created_at&user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=100`, token);
    const rows = await res.json().catch(() => []);
    return response(res.ok ? rows : jsonError(rows.message || "Gagal memuat Activity Trace."), res.ok ? 200 : res.status, origin);
  }

  // PHASE 5: MODERATION REPORT SUBMISSION AND REPORTER HISTORY.
  if (path === "/api/moderation/reports" && (method === "GET" || method === "POST")) {
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan untuk mengakses laporan moderasi."), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid."), 401, origin);

    if (method === "GET") {
      const res = await supabaseRequest(env,
        `moderation_reports?select=id,target_type,target_marginalia_id,target_message_id,target_chronicle_id,target_fragment_id,target_user_id,reason,details,status,created_at,reviewed_at,resolution_note&reporter_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=100`, token);
      const rows = await res.json().catch(() => []);
      return response(res.ok ? rows : jsonError(rows.message || "Gagal memuat laporan."), res.ok ? 200 : res.status, origin);
    }

    const body = await readBody(request);
    const targetType = String(body?.target_type || "");
    const targetId = String(body?.target_id || "");
    const reason = String(body?.reason || "").trim();
    const details = String(body?.details || "").trim();
    const targetColumns = {
      marginalia: "target_marginalia_id",
      gathering_message: "target_message_id",
      chronicle: "target_chronicle_id",
      fragment: "target_fragment_id",
      archivist: "target_user_id"
    };
    if (!Object.prototype.hasOwnProperty.call(targetColumns, targetType) || !validUUID(targetId))
      return response(jsonError("Target laporan tidak valid."), 400, origin);
    if (reason.length < 3 || reason.length > 80)
      return response(jsonError("Alasan laporan harus 3–80 karakter."), 400, origin);
    if (details.length > 2000)
      return response(jsonError("Detail laporan maksimal 2.000 karakter."), 400, origin);
    if (targetType === "archivist" && targetId === user.id)
      return response(jsonError("Kamu tidak dapat melaporkan profil sendiri."), 400, origin);

    const targetCheck = await supabaseRequest(env,
      `${targetType === "gathering_message" ? "gathering_messages" : targetType === "archivist" ? "archivists" : targetType === "marginalia" ? "marginalia" : targetType === "chronicle" ? "chronicles" : "fragments"}?select=${targetType === "archivist" ? "user_id" : "id"}&${targetType === "archivist" ? "user_id" : "id"}=eq.${encodeURIComponent(targetId)}&limit=1`, token);
    const targetRows = await targetCheck.json().catch(() => []);
    if (!targetCheck.ok || !targetRows.length) return response(jsonError("Objek yang dilaporkan tidak ditemukan atau tidak dapat diakses."), 404, origin);

    const payload = { reporter_id: user.id, target_type: targetType, [targetColumns[targetType]]: targetId, reason, details: details || null, status: "open" };
    const insertRes = await supabaseRequest(env, "moderation_reports?select=id,target_type,reason,details,status,created_at", token, {
      method: "POST", headers: { "Prefer": "return=representation" }, body: JSON.stringify(payload)
    });
    const inserted = await insertRes.json().catch(() => []);
    return response(insertRes.ok ? (inserted[0] || { submitted: true }) : jsonError(inserted.message || "Laporan gagal dikirim."), insertRes.ok ? 201 : insertRes.status, origin);
  }

  // PHASE 5: HIGH CURATOR MODERATION QUEUE.
  if (path === "/api/admin/moderation/reports" && method === "GET") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan."), 401, origin);
    const res = await supabaseRequest(env,
      "moderation_reports?select=id,reporter_id,target_type,target_marginalia_id,target_message_id,target_chronicle_id,target_fragment_id,target_user_id,reason,details,status,reviewed_by,reviewed_at,resolution_note,created_at&order=created_at.desc&limit=200", admin.token);
    const rows = await res.json().catch(() => []);
    return response(res.ok ? rows : jsonError(rows.message || "Gagal memuat moderation queue."), res.ok ? 200 : res.status, origin);
  }

  const reportReviewMatch = path.match(/^\/api\/admin\/moderation\/reports\/([0-9a-f-]+)$/i);
  if (reportReviewMatch && method === "PATCH") {
    const admin = await verifyHighCurator(env, request);
    if (!admin) return response(jsonError("Akses High Curator diperlukan."), 401, origin);
    const reportId = reportReviewMatch[1];
    if (!validUUID(reportId)) return response(jsonError("ID laporan tidak valid."), 400, origin);
    const body = await readBody(request);
    const status = String(body?.status || "");
    const resolutionNote = String(body?.resolution_note || "").trim();
    if (!["reviewing", "resolved", "dismissed"].includes(status)) return response(jsonError("Status moderasi tidak valid."), 400, origin);
    if (resolutionNote.length > 2000) return response(jsonError("Catatan penyelesaian maksimal 2.000 karakter."), 400, origin);
    const res = await supabaseRequest(env, `moderation_reports?id=eq.${reportId}&select=id,status,reviewed_by,reviewed_at,resolution_note`, admin.token, {
      method: "PATCH", headers: { "Prefer": "return=representation" },
      body: JSON.stringify({ status, reviewed_by: admin.user.id, reviewed_at: new Date().toISOString(), resolution_note: resolutionNote || null })
    });
    const rows = await res.json().catch(() => []);
    return response(res.ok ? (rows[0] || { updated: true }) : jsonError(rows.message || "Laporan gagal diperbarui."), res.ok ? 200 : res.status, origin);
  }

  // PERSONAL RECORDS: authenticate every request; RLS scopes rows to auth.uid().
  const personalMatch = path.match(/^\/api\/me\/(reading-trace|collection)$/);
  if (personalMatch) {
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan.", 401), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid.", 401), 401, origin);
    const resource = personalMatch[1];

    if (resource === "reading-trace" && method === "GET") {
      const res = await supabaseRequest(env,
        `reading_trace?select=id,fragment_id,progress,last_position,last_read_at&user_id=eq.${encodeURIComponent(user.id)}&order=last_read_at.desc&limit=50`, token);
      const data = await res.json().catch(() => []);
      return response(res.ok ? data : jsonError(data.message || "Gagal memuat Reading Trace."), res.ok ? 200 : res.status, origin);
    }

    if (resource === "reading-trace" && method === "POST") {
      const body = await readBody(request);
      const fragmentId = String(body?.fragment_id || "");
      const progress = Number(body?.progress);
      if (!validUUID(fragmentId) || !Number.isFinite(progress) || progress < 0 || progress > 100) {
        return response(jsonError("Data Reading Trace tidak valid."), 400, origin);
      }
      const fragmentRes = await supabaseRequest(env,
        `fragments?select=id,chronicle_id&id=eq.${fragmentId}&status=eq.published&limit=1`, token);
      const fragments = await fragmentRes.json().catch(() => []);
      if (!fragmentRes.ok || !fragments.length) return response(jsonError("Fragment tidak ditemukan atau belum diterbitkan.", 404), 404, origin);

      const existingRes = await supabaseRequest(env,
        `reading_trace?select=id,last_read_at&user_id=eq.${encodeURIComponent(user.id)}&fragment_id=eq.${fragmentId}&order=last_read_at.desc&limit=1`, token);
      const existing = await existingRes.json().catch(() => []);
      if (!existingRes.ok) return response(jsonError("Gagal memeriksa Reading Trace."), existingRes.status, origin);
      const payload = { user_id: user.id, fragment_id: fragmentId, progress,
        last_position: body?.last_position && typeof body.last_position === "object" ? body.last_position : {},
        last_read_at: new Date().toISOString() };
      const writeRes = existing.length
        ? await supabaseRequest(env, `reading_trace?id=eq.${existing[0].id}`, token, { method: "PATCH", headers: { "Prefer": "return=representation" }, body: JSON.stringify(payload) })
        : await supabaseRequest(env, "reading_trace", token, { method: "POST", headers: { "Prefer": "return=representation" }, body: JSON.stringify(payload) });
      const written = await writeRes.json().catch(() => []);
      if (writeRes.ok) {
        // Reading Trace is updated repeatedly while a Wanderer scrolls. Its
        // last_read_at therefore cannot be used as the activity cooldown clock.
        // Base the 30-minute cooldown on the last actual fragment_read event.
        try {
          const activityRes = await supabaseServiceRequest(env,
            `wanderer_activities?select=created_at&user_id=eq.${encodeURIComponent(user.id)}&activity_type=eq.fragment_read&fragment_id=eq.${encodeURIComponent(fragmentId)}&order=created_at.desc&limit=1`);
          if (activityRes.ok) {
            const activityRows = await activityRes.json().catch(() => []);
            const lastActivityAt = activityRows?.[0]?.created_at ? Date.parse(activityRows[0].created_at) : 0;
            if (!lastActivityAt || Date.now() - lastActivityAt >= 30 * 60 * 1000) {
              await logWandererActivity(env, {
                user_id: user.id,
                activity_type: "fragment_read",
                chronicle_id: fragments[0].chronicle_id || null,
                fragment_id: fragmentId,
                visibility: "public",
                metadata: { progress }
              });
            }
          } else {
            console.error("Reading activity cooldown check failed:", activityRes.status);
          }
        } catch (activityError) {
          console.error("Reading activity cooldown check unavailable:", activityError?.message || String(activityError));
        }
      }
      return response(writeRes.ok ? (written[0] || { saved: true }) : jsonError(written.message || "Reading Trace gagal disimpan."), writeRes.ok ? 200 : writeRes.status, origin);
    }

    if (resource === "collection" && method === "GET") {
      const res = await supabaseRequest(env,
        `sealed_collection?select=id,chronicle_id,created_at&user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc`, token);
      const data = await res.json().catch(() => []);
      return response(res.ok ? data : jsonError(data.message || "Gagal memuat Sealed Collection."), res.ok ? 200 : res.status, origin);
    }

    if (resource === "collection" && method === "POST") {
      const body = await readBody(request);
      const chronicleId = String(body?.chronicle_id || "");
      if (!validUUID(chronicleId)) return response(jsonError("ID Chronicle tidak valid."), 400, origin);
      const chronicleRes = await supabaseRequest(env,
        `chronicles?select=id&id=eq.${chronicleId}&status=eq.published&limit=1`, token);
      const chronicles = await chronicleRes.json().catch(() => []);
      if (!chronicleRes.ok || !chronicles.length) return response(jsonError("Chronicle tidak ditemukan atau belum diterbitkan.", 404), 404, origin);
      const checkRes = await supabaseRequest(env,
        `sealed_collection?select=id,chronicle_id,created_at&user_id=eq.${encodeURIComponent(user.id)}&chronicle_id=eq.${chronicleId}&limit=1`, token);
      const existing = await checkRes.json().catch(() => []);
      if (!checkRes.ok) return response(jsonError("Gagal memeriksa koleksi."), checkRes.status, origin);
      if (existing.length) return response(existing[0], 200, origin);
      const writeRes = await supabaseRequest(env, "sealed_collection", token, {
        method: "POST", headers: { "Prefer": "return=representation" },
        body: JSON.stringify({ user_id: user.id, chronicle_id: chronicleId })
      });
      const written = await writeRes.json().catch(() => []);
      if (writeRes.ok) await logWandererActivity(env, {
        user_id: user.id,
        activity_type: "chronicle_saved",
        chronicle_id: chronicleId,
        visibility: "public",
        metadata: {}
      });
      return response(writeRes.ok ? (written[0] || { saved: true, chronicle_id: chronicleId }) : jsonError(written.message || "Chronicle gagal disimpan."), writeRes.ok ? 201 : writeRes.status, origin);
    }

    if (resource === "collection" && method === "DELETE") {
      const chronicleId = String(url.searchParams.get("chronicle_id") || "");
      if (!validUUID(chronicleId)) return response(jsonError("ID Chronicle tidak valid."), 400, origin);
      const delRes = await supabaseRequest(env,
        `sealed_collection?user_id=eq.${encodeURIComponent(user.id)}&chronicle_id=eq.${chronicleId}`, token, { method: "DELETE" });
      if (!delRes.ok) { const data = await delRes.json().catch(() => ({})); return response(jsonError(data.message || "Chronicle gagal dihapus dari koleksi."), delRes.status, origin); }
      return response({ removed: true, chronicle_id: chronicleId }, 200, origin);
    }
  }

  // ECHOES: CURRENT WANDERER NOTIFICATIONS (EXISTING TABLE)
  const echoesReadMatch = path.match(/^\/api\/me\/echoes\/([0-9a-f-]+)\/read$/i);
  if (echoesReadMatch && method === "PATCH") {
    const id = echoesReadMatch[1];
    if (!validUUID(id)) return response(jsonError("ID Echo tidak valid."), 400, origin);
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan."), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid."), 401, origin);
    const updateRes = await supabaseRequest(env,
      `echoes?id=eq.${id}&recipient_id=eq.${encodeURIComponent(user.id)}`, token, {
        method: "PATCH", headers: { "Prefer": "return=representation" },
        body: JSON.stringify({ is_read: true, read_at: new Date().toISOString() })
      });
    const updated = await updateRes.json().catch(() => []);
    return response(updateRes.ok ? (updated[0] || { marked_read: true }) : jsonError(updated.message || "Echo gagal diperbarui."), updateRes.ok ? 200 : updateRes.status, origin);
  }

  if (path === "/api/me/echoes" && method === "GET") {
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan."), 401, origin);
    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid."), 401, origin);
    const echoesRes = await supabaseRequest(env,
      `echoes?select=id,recipient_id,actor_id,notification_type,title,message,chronicle_id,fragment_id,marginalia_id,is_read,read_at,created_at&recipient_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=100`, token);
    const echoes = await echoesRes.json().catch(() => []);
    return response(echoesRes.ok ? echoes : jsonError(echoes.message || "Gagal memuat Echoes."), echoesRes.ok ? 200 : echoesRes.status, origin);
  }

  // CURRENT ARCHIVIST
  if (path === "/api/me" && method === "GET") {
    const token = getToken(request);
    if (!token) return response(jsonError("Login diperlukan.", 401), 401, origin);

    const user = await supabaseAuth(env, token);
    if (!user?.id) return response(jsonError("Sesi tidak valid.", 401), 401, origin);

    const res = await supabaseRequest(
      env,
      `archivists?select=*&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,
      token
    );

    const data = await res.json().catch(() => []);
    return response(res.ok ? (data[0] || null) : jsonError(data.message || "Gagal memuat Identity."), res.ok ? 200 : res.status, origin);
  }

  return response(jsonError("Endpoint tidak ditemukan.", 404), 404, origin);
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      return response({
        error: "Terjadi kesalahan pada API.",
        detail: error?.message || String(error)
      }, 500, getOrigin(request));
    }
  }
};
