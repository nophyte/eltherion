const ALLOWED_ORIGINS = new Set([
  "https://etherion-archive.pages.dev",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function corsHeaders(origin) {
  const allowedOrigin = ALLOWED_ORIGINS.has(origin) ? origin : "https://etherion-archive.pages.dev";
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type, apikey",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json({ ok: false, error: "Origin not allowed" }, 403, origin);
    }

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        service: "ETHERION API",
        status: "online",
        endpoints: ["/api/health", "/api/auth/me"],
      }, 200, origin);
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      const configured = Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY);
      return json({
        ok: true,
        service: "ETHERION API",
        status: "online",
        supabaseConfigured: configured,
      }, 200, origin);
    }

    if (url.pathname === "/api/auth/me" && request.method === "GET") {
      const authorization = request.headers.get("Authorization") || "";
      if (!authorization.startsWith("Bearer ")) {
        return json({ ok: false, error: "Authentication required" }, 401, origin);
      }

      if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
        return json({ ok: false, error: "Supabase environment is not configured" }, 503, origin);
      }

      try {
        const authResponse = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
          method: "GET",
          headers: {
            "apikey": env.SUPABASE_ANON_KEY,
            "Authorization": authorization,
          },
        });

        const payload = await authResponse.json().catch(() => ({}));
        if (!authResponse.ok) {
          return json({ ok: false, error: "Invalid or expired session" }, 401, origin);
        }

        return json({
          ok: true,
          user: {
            id: payload.id,
            email: payload.email,
            confirmed_at: payload.email_confirmed_at || null,
          },
        }, 200, origin);
      } catch {
        return json({ ok: false, error: "Authentication service unavailable" }, 502, origin);
      }
    }

    return json({ ok: false, error: "Endpoint not found" }, 404, origin);
  },
};
