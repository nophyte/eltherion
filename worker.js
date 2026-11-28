
const ALLOWED_ORIGIN = "https://etherion-archive.pages.dev";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const corsHeaders = {
      "Access-Control-Allow-Origin":
        origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, apikey",
      "Vary": "Origin"
    };

    const respond = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json"
        }
      });

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    if (origin && origin !== ALLOWED_ORIGIN) {
      return respond({ error: "Origin not allowed" }, 403);
    }

    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return respond({
        status: "connected",
        service: "THE ETHERION ARCHIVE API"
      });
    }

    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
      return respond({ error: "API configuration missing" }, 500);
    }

    if (request.method !== "GET") {
      return respond({ error: "Method not allowed" }, 405);
    }

    const headers = {
      "apikey": env.SUPABASE_ANON_KEY,
      "Authorization":
        request.headers.get("Authorization") ||
        `Bearer ${env.SUPABASE_ANON_KEY}`,
      "Accept": "application/json"
    };

    try {
      if (url.pathname === "/api/chronicles") {
        const query = new URLSearchParams({
          select: "id,archive_code,slug,original_title,translated_title,original_author,translator,source_language,synopsis,cover_url,genres,tags,status,published_at",
          status: "eq.published",
          order: "published_at.desc"
        });

        const response = await fetch(
          `${env.SUPABASE_URL}/rest/v1/chronicles?${query}`,
          { headers }
        );

        return respond(
          await response.json(),
          response.status
        );
      }

      if (url.pathname.startsWith("/api/chronicles/")) {
        const slug = decodeURIComponent(
          url.pathname.slice("/api/chronicles/".length)
        );

        if (!slug || slug.length > 150) {
          return respond({ error: "Invalid slug" }, 400);
        }

        const query = new URLSearchParams({
          select: "id,archive_code,slug,original_title,translated_title,original_author,translator,source_language,synopsis,cover_url,genres,tags,status,published_at,fragments(id,fragment_number,title,word_count,published_at,status)",
          slug: `eq.${slug}`,
          status: "eq.published",
          "fragments.status": "eq.published"
        });

        const response = await fetch(
          `${env.SUPABASE_URL}/rest/v1/chronicles?${query}`,
          { headers }
        );

        return respond(
          await response.json(),
          response.status
        );
      }

      return respond({ error: "Endpoint not found" }, 404);

    } catch (error) {
      return respond({
        error: "Internal server error"
      }, 500);
    }
  }
};
