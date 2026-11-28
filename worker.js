
const ALLOWED_ORIGIN = "https://etherion-archive.pages.dev";

const CHRONICLE_FIELDS =
  "id,archive_code,slug,original_title,translated_title,original_author,translator,source_language,target_language,synopsis,cover_url,genres,tags,status,published_at";

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin":
      origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function supabaseRequest(env, path, token, options = {}) {
  const headers = {
    "apikey": env.SUPABASE_PUBLISHABLE_KEY,
    "Authorization": `Bearer ${token || env.SUPABASE_PUBLISHABLE_KEY}`,
    "Accept": "application/json",
    ...(options.headers || {})
  };

  const response = await fetch(`${env.SUPABASE_URL}${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body
  });

  return {
    status: response.status,
    body: await response.text()
  };
}

async function verifyHighCurator(env, token) {
  if (!token) {
    return { ok: false, status: 401, error: "Authentication required" };
  }

  const user = await supabaseRequest(
    env,
    "/auth/v1/user",
    token
  );

  if (user.status !== 200) {
    return { ok: false, status: 401, error: "Invalid session" };
  }

  const userData = JSON.parse(user.body);

  const params = new URLSearchParams({
    select: "user_id",
    user_id: `eq.${userData.id}`,
    limit: "1"
  });

  const admin = await supabaseRequest(
    env,
    `/rest/v1/high_curators?${params}`,
    token
  );

  if (admin.status !== 200) {
    return {
      ok: false,
      status: 403,
      error: "High Curator verification failed"
    };
  }

  const records = JSON.parse(admin.body);

  if (!records.length) {
    return {
      ok: false,
      status: 403,
      error: "High Curator access required"
    };
  }

  return {
    ok: true,
    user: userData
  };
}

function responseFromSupabase(result, origin) {
  return new Response(result.body, {
    status: result.status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin)
    }
  });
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

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin)
      });
    }

    if (origin && origin !== ALLOWED_ORIGIN) {
      return json({ error: "Origin not allowed" }, 403, origin);
    }

    if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
      return json({ error: "API configuration missing" }, 500, origin);
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const token = request.headers
      .get("Authorization")
      ?.replace(/^Bearer\s+/i, "");

    try {
      // HEALTH
      if (path === "/health" && request.method === "GET") {
        return json({
          status: "connected",
          service: "THE ETHERION ARCHIVE API"
        }, 200, origin);
      }

      // HIGH CURATOR CHECK
      if (path === "/api/admin/check" && request.method === "GET") {
        const check = await verifyHighCurator(env, token);

        if (!check.ok) {
          return json({
            authenticated: check.status !== 401,
            is_high_curator: false,
            error: check.error
          }, check.status, origin);
        }

        return json({
          authenticated: true,
          is_high_curator: true,
          user_id: check.user.id
        }, 200, origin);
      }

      // ADMIN ROUTES REQUIRE VERIFIED HIGH CURATOR
      if (path.startsWith("/api/admin/")) {
        const check = await verifyHighCurator(env, token);

        if (!check.ok) {
          return json({
            error: check.error
          }, check.status, origin);
        }

        // LIST ALL CHRONICLES
        if (
          path === "/api/admin/chronicles" &&
          request.method === "GET"
        ) {
          const params = new URLSearchParams({
            select: CHRONICLE_FIELDS,
            order: "created_at.desc"
          });

          const result = await supabaseRequest(
            env,
            `/rest/v1/chronicles?${params}`,
            token
          );

          return responseFromSupabase(result, origin);
        }

        // CREATE CHRONICLE
        if (
          path === "/api/admin/chronicles" &&
          request.method === "POST"
        ) {
          const input = await request.json();

          const title = String(input.translated_title || "").trim();
          const original = String(input.original_title || "").trim();

          if (!title || !original) {
            return json({
              error: "Judul asli dan judul terjemahan wajib diisi."
            }, 400, origin);
          }

          const slug = safeSlug(input.slug || title);

          if (!slug) {
            return json({ error: "Slug tidak valid." }, 400, origin);
          }

          const status = input.status === "published"
            ? "published"
            : "draft";

          const record = {
            slug,
            original_title: original,
            translated_title: title,
            original_author: String(input.original_author || "").trim(),
            translator: String(input.translator || "").trim(),
            source_language: String(input.source_language || "").trim(),
            target_language: String(input.target_language || "").trim(),
            synopsis: String(input.synopsis || "").trim(),
            cover_url: input.cover_url || null,
            genres: Array.isArray(input.genres) ? input.genres : [],
            tags: Array.isArray(input.tags) ? input.tags : [],
            status,
            published_at: status === "published"
              ? new Date().toISOString()
              : null
          };

          const result = await supabaseRequest(
            env,
            "/rest/v1/chronicles",
            token,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Prefer": "return=representation"
              },
              body: JSON.stringify(record)
            }
          );

          return responseFromSupabase(result, origin);
        }

        // UPDATE CHRONICLE
        const updateMatch = path.match(
          /^\/api\/admin\/chronicles\/([0-9a-f-]+)$/i
        );

        if (updateMatch && request.method === "PATCH") {
          const id = updateMatch[1];
          const input = await request.json();

          const record = {};

          const allowed = [
            "slug",
            "original_title",
            "translated_title",
            "original_author",
            "translator",
            "source_language",
            "target_language",
            "synopsis",
            "cover_url",
            "genres",
            "tags"
          ];

          for (const field of allowed) {
            if (Object.prototype.hasOwnProperty.call(input, field)) {
              record[field] = input[field];
            }
          }

          if (input.status === "draft" || input.status === "published") {
            record.status = input.status;
            record.published_at = input.status === "published"
              ? new Date().toISOString()
              : null;
          }

          const params = new URLSearchParams({
            id: `eq.${id}`,
            select: CHRONICLE_FIELDS
          });

          const result = await supabaseRequest(
            env,
            `/rest/v1/chronicles?${params}`,
            token,
            {
              method: "PATCH",
              headers: {
                "Content-Type": "application/json",
                "Prefer": "return=representation"
              },
              body: JSON.stringify(record)
            }
          );

          return responseFromSupabase(result, origin);
        }

        // DELETE CHRONICLE
        if (updateMatch && request.method === "DELETE") {
          const params = new URLSearchParams({
            id: `eq.${updateMatch[1]}`
          });

          const result = await supabaseRequest(
            env,
            `/rest/v1/chronicles?${params}`,
            token,
            {
              method: "DELETE",
              headers: {
                "Prefer": "return=representation"
              }
            }
          );

          return responseFromSupabase(result, origin);
        }

        // UPLOAD CHRONICLE COVER
        if (
          path === "/api/admin/upload-cover" &&
          request.method === "POST"
        ) {
          const form = await request.formData();
          const file = form.get("file");

          if (!file || typeof file === "string") {
            return json({ error: "File sampul tidak ditemukan." }, 400, origin);
          }

          const allowedTypes = [
            "image/jpeg",
            "image/png",
            "image/webp"
          ];

          if (!allowedTypes.includes(file.type)) {
            return json({
              error: "Format sampul harus JPG, PNG, atau WebP."
            }, 400, origin);
          }

          if (file.size > 5 * 1024 * 1024) {
            return json({
              error: "Ukuran sampul maksimal 5 MB."
            }, 400, origin);
          }

          const extension = file.type === "image/png"
            ? "png"
            : file.type === "image/webp"
              ? "webp"
              : "jpg";

          const filename = `${crypto.randomUUID()}.${extension}`;
          const storagePath = `covers/${filename}`;

          const upload = await fetch(
            `${env.SUPABASE_URL}/storage/v1/object/chronicle-covers/${storagePath}`,
            {
              method: "POST",
              headers: {
                "apikey": env.SUPABASE_PUBLISHABLE_KEY,
                "Authorization": `Bearer ${token}`,
                "Content-Type": file.type,
                "x-upsert": "false"
              },
              body: file
            }
          );

          const uploadBody = await upload.text();

          if (!upload.ok) {
            return new Response(uploadBody, {
              status: upload.status,
              headers: {
                "Content-Type": "application/json",
                ...corsHeaders(origin)
              }
            });
          }

          const publicUrl =
            `${env.SUPABASE_URL}/storage/v1/object/public/chronicle-covers/${storagePath}`;

          return json({
            success: true,
            cover_url: publicUrl,
            path: storagePath
          }, 200, origin);
        }

        return json({
          error: "Admin endpoint not found or method not allowed."
        }, 404, origin);
      }

      // PUBLIC CHRONICLE CATALOG
      if (path === "/api/chronicles" && request.method === "GET") {
        const params = new URLSearchParams({
          select: CHRONICLE_FIELDS,
          status: "eq.published",
          order: "published_at.desc"
        });

        const result = await supabaseRequest(
          env,
          `/rest/v1/chronicles?${params}`,
          token
        );

        return responseFromSupabase(result, origin);
      }

      // CHRONICLE DETAIL
      const chronicleMatch = path.match(
        /^\/api\/chronicles\/([^/]+)$/
      );

      if (chronicleMatch && request.method === "GET") {
        const slug = decodeURIComponent(chronicleMatch[1]);

        const params = new URLSearchParams({
          select: CHRONICLE_FIELDS,
          slug: `eq.${slug}`,
          status: "eq.published",
          limit: "1"
        });

        const result = await supabaseRequest(
          env,
          `/rest/v1/chronicles?${params}`,
          token
        );

        return responseFromSupabase(result, origin);
      }

      // FRAGMENTS OF A CHRONICLE
      const fragmentsMatch = path.match(
        /^\/api\/chronicles\/([^/]+)\/fragments$/
      );

      if (fragmentsMatch && request.method === "GET") {
        const slug = decodeURIComponent(fragmentsMatch[1]);

        const chronicleParams = new URLSearchParams({
          select: "id",
          slug: `eq.${slug}`,
          status: "eq.published",
          limit: "1"
        });

        const chronicle = await supabaseRequest(
          env,
          `/rest/v1/chronicles?${chronicleParams}`,
          token
        );

        if (chronicle.status !== 200) {
          return responseFromSupabase(chronicle, origin);
        }

        const records = JSON.parse(chronicle.body);

        if (!records.length) {
          return json({ error: "Chronicle not found" }, 404, origin);
        }

        const params = new URLSearchParams({
          select: "id,chronicle_id,fragment_number,title,word_count,published_at",
          chronicle_id: `eq.${records[0].id}`,
          status: "eq.published",
          order: "fragment_number.asc"
        });

        const result = await supabaseRequest(
          env,
          `/rest/v1/fragments?${params}`,
          token
        );

        return responseFromSupabase(result, origin);
      }

      // FRAGMENT READER
      const fragmentMatch = path.match(
        /^\/api\/fragments\/([0-9a-f-]+)$/i
      );

      if (fragmentMatch && request.method === "GET") {
        const params = new URLSearchParams({
          select: "id,chronicle_id,fragment_number,title,content,content_text,word_count,published_at",
          id: `eq.${fragmentMatch[1]}`,
          status: "eq.published",
          limit: "1"
        });

        const result = await supabaseRequest(
          env,
          `/rest/v1/fragments?${params}`,
          token
        );

        return responseFromSupabase(result, origin);
      }

      // ARCHIVIST IDENTITY
      if (path === "/api/me" && request.method === "GET") {
        if (!token) {
          return json({ error: "Authentication required" }, 401, origin);
        }

        const user = await supabaseRequest(
          env,
          "/auth/v1/user",
          token
        );

        if (user.status !== 200) {
          return json({ error: "Invalid session" }, 401, origin);
        }

        const userData = JSON.parse(user.body);

        const params = new URLSearchParams({
          select: "user_id,display_name,archivist_id,avatar_url,banner_url,biography,experience,level,is_public,created_at",
          user_id: `eq.${userData.id}`,
          limit: "1"
        });

        const profile = await supabaseRequest(
          env,
          `/rest/v1/archivists?${params}`,
          token
        );

        return responseFromSupabase(profile, origin);
      }

      return json({ error: "Endpoint not found" }, 404, origin);

    } catch (error) {
      return json({
        error: "Internal server error",
        detail: String(error?.message || error)
      }, 500, origin);
    }
  }
};
