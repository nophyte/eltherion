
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

    // ROOT
    if (url.pathname === "/" && request.method === "GET") {
      return json({
        service: "ETHERION API",
        status: "online",
        endpoints: [
          "/api/health",
          "/api/config",
          "/api/auth/me",
          "/api/realms",
          "/api/realms/{id}/chapters",
        ],
      }, 200, origin);
    }

    // HEALTH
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

    // PUBLIC SUPABASE CONFIG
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

    // PUBLIC ARCHIVE: PUBLISHED REALMS ONLY
    if (url.pathname === "/api/realms" && request.method === "GET") {
      if (!baseUrl || !env.SUPABASE_ANON_KEY) {
        return json({
          ok: false,
          error: "Supabase environment is not configured",
        }, 503, origin);
      }

      try {
        const realmsUrl = new URL(`${baseUrl}/rest/v1/realms`);

        realmsUrl.searchParams.set(
          "select",
          "id,title,slug,synopsis,cover_url,genre,status,visibility,total_views,author_name,release_days,release_time,created_at"
        );

        realmsUrl.searchParams.set("visibility", "eq.published");
        realmsUrl.searchParams.set("order", "created_at.desc");
        realmsUrl.searchParams.set("limit", "100");

        const response = await fetch(realmsUrl, {
          headers: {
            apikey: env.SUPABASE_ANON_KEY,
            Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
            Accept: "application/json",
          },
        });

        const result = await readResponse(response);

        if (!response.ok) {
          return json({
            ok: false,
            error: "Could not load Archive",
            diagnostic: {
              status: response.status,
              details: supabaseError(result.body),
            },
          }, 502, origin);
        }

        return json({
          ok: true,
          realms: Array.isArray(result.data) ? result.data : [],
        }, 200, origin);

      } catch (error) {
        return json({
          ok: false,
          error: "Archive service unavailable",
          diagnostic: {
            message: error.message || "Unknown error",
          },
        }, 502, origin);
      }
    }

    // PUBLIC CHAPTER LIST FOR A PUBLISHED REALM
    const realmChaptersMatch = url.pathname.match(
      /^\/api\/realms\/([0-9a-fA-F-]{36})\/chapters$/
    );

    if (realmChaptersMatch && request.method === "GET") {
      if (!baseUrl || !env.SUPABASE_ANON_KEY) {
        return json({
          ok: false,
          error: "Supabase environment is not configured",
        }, 503, origin);
      }

      try {
        const realmId = realmChaptersMatch[1];

        // Verify that the parent Realm is publicly published.
        const realmCheckUrl = new URL(`${baseUrl}/rest/v1/realms`);

        realmCheckUrl.searchParams.set("select", "id");
        realmCheckUrl.searchParams.set("id", `eq.${realmId}`);
        realmCheckUrl.searchParams.set("visibility", "eq.published");
        realmCheckUrl.searchParams.set("limit", "1");

        const headers = {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
          Accept: "application/json",
        };

        const realmResponse = await fetch(realmCheckUrl, { headers });
        const realmResult = await readResponse(realmResponse);

        if (!realmResponse.ok) {
          return json({
            ok: false,
            error: "Could not verify Realm",
            diagnostic: {
              status: realmResponse.status,
              details: supabaseError(realmResult.body),
            },
          }, 502, origin);
        }

        if (!Array.isArray(realmResult.data) || !realmResult.data.length) {
          return json({
            ok: false,
            error: "Realm not found",
          }, 404, origin);
        }

        const chaptersUrl = new URL(`${baseUrl}/rest/v1/chapters`);

        chaptersUrl.searchParams.set(
          "select",
          "id,realm_id,title,chapter_number,visibility,published_at,created_at"
        );

        chaptersUrl.searchParams.set("realm_id", `eq.${realmId}`);
        chaptersUrl.searchParams.set("visibility", "eq.published");
        chaptersUrl.searchParams.set("order", "chapter_number.asc");

        const response = await fetch(chaptersUrl, { headers });
        const result = await readResponse(response);

        if (!response.ok) {
          return json({
            ok: false,
            error: "Could not load Realm chapters",
            diagnostic: {
              status: response.status,
              details: supabaseError(result.body),
            },
          }, 502, origin);
        }

        return json({
          ok: true,
          chapters: Array.isArray(result.data) ? result.data : [],
        }, 200, origin);

      } catch (error) {
        return json({
          ok: false,
          error: "Chapter service unavailable",
          diagnostic: {
            message: error.message || "Unknown error",
          },
        }, 502, origin);
      }
    }

    // AUTHENTICATED USER PROFILE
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
