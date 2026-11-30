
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

  if (ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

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

function supabaseError(body) {
  if (!body) return null;

  try {
    const parsed = JSON.parse(body);

    return {
      code: parsed.code || null,
      message: parsed.message || parsed.msg || null,
      details: parsed.details || null,
      hint: parsed.hint || null,
    };
  } catch {
    return {
      message: body.slice(0, 400),
    };
  }
}

async function readResponse(response) {
  const body = await response.text();

  let data = null;

  try {
    data = body ? JSON.parse(body) : null;
  } catch {
    data = body;
  }

  return { data, body };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return new Response(null, { status: 403 });
      }

      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin),
      });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json(
        { ok: false, error: "Origin not allowed" },
        403,
        origin
      );
    }

    const baseUrl = (env.SUPABASE_URL || "").replace(/\/+$/, "");

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        service: "ETHERION API",
        status: "online",
        endpoints: [
          "/api/health",
          "/api/config",
          "/api/auth/me",
        ],
      }, 200, origin);
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      const configured = Boolean(
        baseUrl && env.SUPABASE_ANON_KEY
      );

      return json({
        ok: true,
        service: "ETHERION API",
        status: "online",
        supabaseConfigured: configured,
      }, 200, origin);
    }

    if (url.pathname === "/api/config" && request.method === "GET") {
      if (!baseUrl || !env.SUPABASE_ANON_KEY) {
        return json({
          ok: false,
          error: "Supabase public configuration is missing",
        }, 503, origin);
      }

      return json({
        ok: true,
        supabaseUrl: baseUrl,
        supabaseAnonKey: env.SUPABASE_ANON_KEY,
      }, 200, origin);
    }

    if (url.pathname === "/api/auth/me" && request.method === "GET") {
      const authorization =
        request.headers.get("Authorization") || "";

      if (!authorization.startsWith("Bearer ")) {
        return json({
          ok: false,
          error: "Authentication required",
        }, 401, origin);
      }

      if (!baseUrl || !env.SUPABASE_ANON_KEY) {
        return json({
          ok: false,
          error: "Supabase environment is not configured",
        }, 503, origin);
      }

      try {
        // 1. Verify the user's access token.
        const authResponse = await fetch(
          `${baseUrl}/auth/v1/user`,
          {
            headers: {
              apikey: env.SUPABASE_ANON_KEY,
              Authorization: authorization,
            },
          }
        );

        const authResult = await readResponse(authResponse);
        const user = authResult.data;

        if (
          !authResponse.ok ||
          !user ||
          !user.id
        ) {
          return json({
            ok: false,
            error: "Invalid or expired session",
            diagnostic: {
              stage: "authentication",
              status: authResponse.status,
              details: supabaseError(authResult.body),
            },
          }, 401, origin);
        }

        // 2. Prepare requests using the user's own JWT.
        const headers = {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: authorization,
          Accept: "application/json",
        };

        const profileUrl = new URL(
          `${baseUrl}/rest/v1/profiles`
        );

        profileUrl.searchParams.set(
          "id",
          `eq.${user.id}`
        );

        profileUrl.searchParams.set(
          "select",
          "username,display_name,avatar_url,aether,xp,level"
        );

        const roleUrl = new URL(
          `${baseUrl}/rest/v1/user_roles`
        );

        roleUrl.searchParams.set(
          "user_id",
          `eq.${user.id}`
        );

        roleUrl.searchParams.set(
          "select",
          "role"
        );

        // 3. Read profile and role independently.
        const [profileResponse, roleResponse] =
          await Promise.all([
            fetch(profileUrl, { headers }),
            fetch(roleUrl, { headers }),
          ]);

        const [profileResult, roleResult] =
          await Promise.all([
            readResponse(profileResponse),
            readResponse(roleResponse),
          ]);

        // 4. Return precise diagnostics if either query fails.
        if (
          !profileResponse.ok ||
          !roleResponse.ok
        ) {
          return json({
            ok: false,
            error: "Could not load account profile",
            diagnostic: {
              profile: {
                status: profileResponse.status,
                error: profileResponse.ok
                  ? null
                  : supabaseError(profileResult.body),
              },
              userRole: {
                status: roleResponse.status,
                error: roleResponse.ok
                  ? null
                  : supabaseError(roleResult.body),
              },
            },
          }, 502, origin);
        }

        const profiles = Array.isArray(profileResult.data)
          ? profileResult.data
          : [];

        const roles = Array.isArray(roleResult.data)
          ? roleResult.data
          : [];

        // 5. Return verified account information.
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

      } catch (error) {
        return json({
          ok: false,
          error: "Authentication service unavailable",
          diagnostic: {
            stage: "worker",
            message: error.message || "Unknown error",
          },
        }, 502, origin);
      }
    }

    return json({
      ok: false,
      error: "Endpoint not found",
    }, 404, origin);
  },
};
