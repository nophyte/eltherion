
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
  // PostgreSQL accepts any 128-bit UUID value. Imported Fragment IDs are
  // deterministic MD5-derived UUIDs and do not necessarily carry RFC version bits.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(value || "")
  );
}

function wordCount(value) {
  return String(value || "").trim().split(/\s+/).filter(Boolean).length;
}

// One content contract for imported stories and new Etherion fragments.
// The database stores TipTap JSON; only explicitly supported nodes/marks survive.
const TIPTAP_NODES = new Set([
  "doc", "text", "paragraph", "heading", "blockquote", "bulletList", "orderedList",
  "listItem", "horizontalRule", "hardBreak", "image", "systemBox", "chatBox", "footnote"
]);
const TIPTAP_MARKS = new Set(["bold", "italic", "underline", "strike", "code", "link", "textStyle"]);
const SAFE_IMAGE_HOSTS = new Set([
  "ksjsfxlmmvpnfuunzsrs.supabase.co",
  "*.supabase.co"
]);

function safeStoryUrl(value, image = false) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 2048) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    if (image && u.protocol !== "https:") return "";
    if (image && !([...SAFE_IMAGE_HOSTS].some(host => host === u.hostname || (host.startsWith("*.") && u.hostname.endsWith(host.slice(1)))))) return "";
    return u.href;
  } catch { return ""; }
}

function cleanTextStyle(attrs = {}) {
  const out = {};
  const color = String(attrs.color || "").trim();
  const fontSize = String(attrs.fontSize || "").trim();
  if (/^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%]+\)|[a-z]{1,20})$/i.test(color)) out.color = color;
  if (/^(\d{1,3}(\.\d{1,2})?(px|pt|em|rem|%))$/i.test(fontSize)) out.fontSize = fontSize;
  return out;
}

function sanitizeTipTapDocument(input, depth = 0) {
  if (!input || typeof input !== "object" || Array.isArray(input) || depth > 40) {
    return { type: "doc", content: [] };
  }
  const sanitizeNode = (node, level) => {
    if (!node || typeof node !== "object" || Array.isArray(node) || level > 40) return null;
    const type = String(node.type || "");
    if (!TIPTAP_NODES.has(type)) return null;
    const out = { type };
    if (type === "text") {
      out.text = String(node.text || "").slice(0, 200000);
      if (Array.isArray(node.marks)) {
        out.marks = node.marks.filter(m => m && TIPTAP_MARKS.has(m.type)).map(m => {
          const mark = { type: m.type };
          if (m.type === "link") {
            const href = safeStoryUrl(m.attrs?.href, false);
            if (!href) return null;
            mark.attrs = { href, target: "_blank", rel: "noopener noreferrer" };
          }
          if (m.type === "textStyle") mark.attrs = cleanTextStyle(m.attrs);
          return mark;
        }).filter(Boolean);
        if (!out.marks.length) delete out.marks;
      }
      return out;
    }
    if (type === "heading") {
      const levelNum = Number(node.attrs?.level || 2);
      out.attrs = { level: Math.max(1, Math.min(4, Number.isInteger(levelNum) ? levelNum : 2)) };
    }
    if (type === "paragraph" || type === "heading" || type === "systemBox" || type === "chatBox" || type === "footnote") {
      const align = String(node.attrs?.textAlign || "");
      const attrs = {};
      if (["left", "center", "right", "justify"].includes(align)) attrs.textAlign = align;
      if (type === "systemBox" || type === "chatBox" || type === "footnote") {
        const label = String(node.attrs?.label || "").slice(0, 100);
        if (label) attrs.label = label;
      }
      if (Object.keys(attrs).length) out.attrs = { ...(out.attrs || {}), ...attrs };
    }
    if (type === "image") {
      const src = safeStoryUrl(node.attrs?.src, true);
      if (!src) return null;
      const attrs = { src };
      for (const key of ["alt", "title"]) if (node.attrs?.[key] != null) attrs[key] = String(node.attrs[key]).slice(0, 500);
      const width = String(node.attrs?.width || "").trim();
      if (/^(\d{1,4}(px|%)?)$/i.test(width)) attrs.width = width;
      const align = String(node.attrs?.align || node.attrs?.textAlign || "");
      if (["left", "center", "right"].includes(align)) attrs.align = align;
      out.attrs = attrs;
    }
    if (Array.isArray(node.content)) {
      out.content = node.content.map(child => sanitizeNode(child, level + 1)).filter(Boolean);
    }
    return out;
  };
  if (input.type !== "doc") return { type: "doc", content: [] };
  const result = sanitizeNode(input, depth);
  return result || { type: "doc", content: [] };
}

function tiptapToPlainText(doc) {
  const parts = [];
  const walk = node => {
    if (!node || typeof node !== "object") return;
    if (node.type === "text") parts.push(node.text || "");
    if (node.type === "image") parts.push(node.attrs?.alt || "");
    if (Array.isArray(node.content)) node.content.forEach(walk);
    if (["paragraph", "heading", "blockquote", "systemBox", "chatBox", "footnote", "listItem"].includes(node.type)) parts.push("\n");
  };
  walk(doc);
  return parts.join("").replace(/[ \t]+\n/g, "\n").trim();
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
      status: body.status === "published" ? "published" : "draft",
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
    const status = body.status === "published" ? "published" : "draft";

    const payload = {
      chronicle_id: body.chronicle_id,
      fragment_number: Number(body.fragment_number),
      title: String(body.title).trim(),
      content: sanitizeTipTapDocument(body.content),
      content_text: textContent || tiptapToPlainText(sanitizeTipTapDocument(body.content)),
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
      payload.content = sanitizeTipTapDocument(body.content);
      if (!Object.prototype.hasOwnProperty.call(body, "content_text")) {
        payload.content_text = tiptapToPlainText(payload.content);
        payload.word_count = wordCount(payload.content_text);
      }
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
      `gathering_messages?select=id,channel_id,user_id,body,created_at&channel_id=eq.${channels[0].id}&order=created_at.desc&limit=60`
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
      "gathering_messages?select=id,channel_id,user_id,body,created_at",
      token,
      {
        method: "POST",
        headers: { "Prefer": "return=representation" },
        body: JSON.stringify({
          channel_id: channels[0].id,
          user_id: user.id,
          body: message
        })
      }
    );
    const inserted = await insertRes.json().catch(() => []);
    if (!insertRes.ok) return response(jsonError(inserted.message || "Pesan gagal dikirim. Periksa izin database."), insertRes.status, origin);
    return response(inserted[0] || null, 201, origin);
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
