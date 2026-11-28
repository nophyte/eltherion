
const ALLOWED_ORIGIN = "https://etherion-archive.pages.dev";

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin":
      origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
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

async function supabaseRequest(env, path, token) {
  const response = await fetch(`${env.SUPABASE_URL}${path}`, {
    headers: {
      "apikey": env.SUPABASE_PUBLISHABLE_KEY,
      "Authorization": `Bearer ${
        token || env.SUPABASE_PUBLISHABLE_KEY
      }`,
      "Accept": "application/json"
    }
  });

  const body = await response.text();

  return {
    status: response.status,
    body
  };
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

    if (!["GET", "HEAD"].includes(request.method)) {
      return json({ error: "Method not allowed" }, 405, origin);
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const token = request.headers
      .get("Authorization")
      ?.replace(/^Bearer\s+/i, "");

    try {
      // HEALTH CHECK
      if (path === "/health") {
        return json({
          status: "connected",
          service: "THE ETHERION ARCHIVE API"
        }, 200, origin);
      }

      // HIGH CURATOR VERIFICATION
      if (path === "/api/admin/check") {
        if (!token) {
          return json({
            authenticated: false,
            is_high_curator: false,
            error: "Authentication required"
          }, 401, origin);
        }

        const user = await supabaseRequest(
          env,
          "/auth/v1/user",
          token
        );

        if (user.status !== 200) {
          return json({
            authenticated: false,
            is_high_curator: false,
            error: "Invalid session"
          }, 401, origin);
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
          return json({
            authenticated: true,
            is_high_curator: false,
            error: "Admin verification failed"
          }, 403, origin);
        }

        const adminRecords = JSON.parse(admin.body);
        const isHighCurator = adminRecords.length > 0;

        return json({
          authenticated: true,
          is_high_curator: isHighCurator,
          user_id: userData.id
        }, 200, origin);
      }

      // PUBLIC CHRONICLE CATALOG
      if (path === "/api/chronicles") {
        const params = new URLSearchParams({
          select: "id,archive_code,slug,original_title,translated_title,original_author,translator,source_language,target_language,synopsis,cover_url,genres,tags,published_at",
          status: "eq.published",
          order: "published_at.desc"
        });

        const result = await supabaseRequest(
          env,
          `/rest/v1/chronicles?${params}`,
          token
        );

        return new Response(result.body, {
          status: result.status,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders(origin)
          }
        });
      }

      // CHRONICLE DETAIL
      const chronicleMatch = path.match(
        /^\/api\/chronicles\/([^/]+)$/
      );

      if (chronicleMatch) {
        const slug = decodeURIComponent(chronicleMatch[1]);

        const params = new URLSearchParams({
          select: "id,archive_code,slug,original_title,translated_title,original_author,translator,source_language,target_language,synopsis,cover_url,genres,tags,published_at",
          slug: `eq.${slug}`,
          status: "eq.published",
          limit: "1"
        });

        const result = await supabaseRequest(
          env,
          `/rest/v1/chronicles?${params}`,
          token
        );

        return new Response(result.body, {
          status: result.status,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders(origin)
          }
        });
      }

      // FRAGMENTS OF A CHRONICLE
      const fragmentsMatch = path.match(
        /^\/api\/chronicles\/([^/]+)\/fragments$/
      );

      if (fragmentsMatch) {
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
          return new Response(chronicle.body, {
            status: chronicle.status,
            headers: corsHeaders(origin)
          });
        }

        const records = JSON.parse(chronicle.body);

        if (!records.length) {
          return json({
            error: "Chronicle not found"
          }, 404, origin);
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

        return new Response(result.body, {
          status: result.status,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders(origin)
          }
        });
      }

      // FRAGMENT READER
      const fragmentMatch = path.match(
        /^\/api\/fragments\/([0-9a-f-]+)$/i
      );

      if (fragmentMatch) {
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

        return new Response(result.body, {
          status: result.status,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders(origin)
          }
        });
      }

      // ARCHIVIST IDENTITY
      if (path === "/api/me") {
        if (!token) {
          return json({
            error: "Authentication required"
          }, 401, origin);
        }

        const user = await supabaseRequest(
          env,
          "/auth/v1/user",
          token
        );

        if (user.status !== 200) {
          return json({
            error: "Invalid session"
          }, 401, origin);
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

        return new Response(profile.body, {
          status: profile.status,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders(origin)
          }
        });
      }

      return json({
        error: "Endpoint not found"
      }, 404, origin);

    } catch (error) {
      return json({
        error: "Internal server error"
      }, 500, origin);
    }
  }
};
