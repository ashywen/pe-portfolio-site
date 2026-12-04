// Cloudflare Pages Function: same contract as the Flask /api/timeline_post route.
// Posts are stored permanently in a D1 database bound to this Pages project as "DB"
// (Pages project > Settings > Bindings > D1 database, variable name: DB).

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const LIMITS = { name: 100, email: 254, content: 2000 };
const MAX_POSTS = 500;
const RATE_LIMIT_SECONDS = 60;

const SCHEMA =
  "CREATE TABLE IF NOT EXISTS timeline_post (" +
  "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
  "name TEXT NOT NULL, " +
  "email TEXT NOT NULL, " +
  "content TEXT NOT NULL, " +
  "created_at TEXT NOT NULL)";

let schemaReady = false;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function getDb(env) {
  if (!env.DB) {
    throw new HttpError(503, "The timeline database isn't connected yet. Please check back soon.");
  }
  if (!schemaReady) {
    await env.DB.prepare(SCHEMA).run();
    schemaReady = true;
  }
  return env.DB;
}

// Wrap each handler so any failure becomes a short JSON error, never a crash page.
function handle(fn) {
  return async (context) => {
    try {
      return await fn(context);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error("timeline_post error:", err);
      return json({ error: "Something went wrong. Please try again later." }, 500);
    }
  };
}

export const onRequestGet = handle(async ({ env }) => {
  const db = await getDb(env);
  // Emails are stored but never returned publicly.
  const { results } = await db
    .prepare(
      "SELECT id, name, content, created_at FROM timeline_post ORDER BY created_at DESC, id DESC LIMIT ?"
    )
    .bind(MAX_POSTS)
    .all();
  return json({ timeline_posts: results });
});

export const onRequestPost = handle(async ({ request, env }) => {
  let form;
  try {
    form = await request.formData();
  } catch {
    throw new HttpError(400, "Invalid form data");
  }

  const name = String(form.get("name") ?? "").trim();
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const content = String(form.get("content") ?? "").trim();

  if (!name || name.length > LIMITS.name) throw new HttpError(400, "Invalid name");
  if (!content || content.length > LIMITS.content) throw new HttpError(400, "Invalid content");
  if (!EMAIL_RE.test(email) || email.length > LIMITS.email) throw new HttpError(400, "Invalid email");

  const db = await getDb(env);
  const now = new Date();

  const since = new Date(now.getTime() - RATE_LIMIT_SECONDS * 1000).toISOString();
  const recent = await db
    .prepare("SELECT 1 FROM timeline_post WHERE email = ? AND created_at > ? LIMIT 1")
    .bind(email, since)
    .first();
  if (recent) {
    throw new HttpError(429, "Rate limit exceeded. Please wait a minute before posting again.");
  }

  const row = await db
    .prepare(
      "INSERT INTO timeline_post (name, email, content, created_at) VALUES (?, ?, ?, ?) " +
        "RETURNING id, name, content, created_at"
    )
    .bind(name, email, content, now.toISOString())
    .first();

  return json(row);
});
