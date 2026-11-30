const ALLOWED_ORIGINS = new Set([
  "https://etherion-archive.pages.dev",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type,apikey",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (ALLOWED_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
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
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json({ ok: false, error: "Origin not allowed" }, 403, origin);
    }

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        service: "ETHERION API",
        status: "online",
        endpoints: ["/api/health", "/api/config", "/api/auth/me"],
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

    // The Supabase anon/publishable key is designed for browser use.
    // Never return or expose a service_role key from this endpoint.
    if (url.pathname === "/api/config" && request.method === "GET") {
      if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
        return json({ ok: false, error: "Supabase public configuration is missing" }, 503, origin);
      }
      return json({
        ok: true,
        supabaseUrl: env.SUPABASE_URL,
        supabaseAnonKey: env.SUPABASE_ANON_KEY,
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
          headers: {
            apikey: env.SUPABASE_ANON_KEY,
            Authorization: authorization,
          },
        });
        const user = await authResponse.json().catch(() => ({}));
        if (!authResponse.ok || !user.id) {
          return json({ ok: false, error: "Invalid or expired session" }, 401, origin);
        }

        const headers = {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: authorization,
          Accept: "application/json",
        };
        const profileUrl = new URL(`${env.SUPABASE_URL}/rest/v1/profiles`);
        profileUrl.searchParams.set("id", `eq.${user.id}`);
        profileUrl.searchParams.set("select", "username,display_name,avatar_url,aether,xp,level");
        const roleUrl = new URL(`${env.SUPABASE_URL}/rest/v1/user_roles`);
        roleUrl.searchParams.set("user_id", `eq.${user.id}`);
        roleUrl.searchParams.set("select", "role");

        const [profileResponse, roleResponse] = await Promise.all([
          fetch(profileUrl, { headers }),
          fetch(roleUrl, { headers }),
        ]);
        const [profiles, roles] = await Promise.all([
          profileResponse.json().catch(() => []),
          roleResponse.json().catch(() => []),
        ]);
        if (!profileResponse.ok || !roleResponse.ok) {
          return json({ ok: false, error: "Could not load account profile" }, 502, origin);
        }

        return json({
          ok: true,
          user: {
            id: user.id,
            email: user.email,
            confirmed_at: user.email_confirmed_at || null,
          },
          profile: profiles[0] || null,
          role: roles[0]?.role || "seeker",
        }, 200, origin);
      } catch {
        return json({ ok: false, error: "Authentication service unavailable" }, 502, origin);
      }
    }

    return json({ ok: false, error: "Endpoint not found" }, 404, origin);
  },
};
