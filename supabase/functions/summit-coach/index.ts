import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Summit Select coach backend (summit-select/coach.html). Every action needs the coach code,
// checked the same way as phase-play (ADMIN_CODE secret, else the salted hash in admin_config) and
// sharing its lockout (admin_attempts). Kept separate so the camp backend never has to be redeployed for it.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
function clean(v: unknown, max = 200): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function newToken(len = 24): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

// Interphase workout blocks (same keys as phase-play's IP_BLOCKS and interphase/index.html).
const KIOSK_BLOCKS = ["stationary", "motion", "form", "pickup", "pullup", "finishing", "passing"];
// A date in Bend (Pacific time) as YYYY-MM-DD, offset by whole days.
function pacificDate(offsetDays: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(Date.now() + offsetDays * 86400000));
}

// The coach code is checked against ADMIN_CODE (if that secret exists) or else a salted hash in admin_config.
async function codeMatches(code: string): Promise<boolean | null> {
  const envCode = (Deno.env.get("ADMIN_CODE") ?? "").trim();
  if (envCode.length >= 4) return safeEqual(code, envCode);
  const { data, error } = await db.from("admin_config").select("salt, code_hash").eq("id", 1).maybeSingle();
  if (error || !data) return null;
  return safeEqual(await sha256Hex(data.salt + code), data.code_hash);
}

async function checkCode(code: unknown): Promise<Response | null> {
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const { count } = await db.from("admin_attempts").select("id", { count: "exact", head: true }).eq("ok", false).gte("at", since);
  if ((count ?? 0) >= 8) return json({ error: "locked", message: "Too many wrong codes. Try again in 15 minutes." }, 429);
  const given = typeof code === "string" ? code.trim() : "";
  const match = await codeMatches(given);
  if (match === null) return json({ error: "admin_code_not_set" }, 503);
  await db.from("admin_attempts").insert({ ok: match });
  if (!match) {
    await sleep(900);
    return json({ error: "wrong_code" }, 401);
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const action = clean(body.action, 40);
  try {
    const denied = await checkCode(body.code);
    if (denied) return denied;

    if (action === "ss_admin") {
      const [r1, r2, r3, r4, r5, r6] = await Promise.all([
        db.from("summit_roster").select("*"),
        db.from("summit_schedule").select("id, starts_at, ends_at, kind, title, location, details").order("starts_at", { ascending: true }),
        db.from("summit_games").select("key, played_on, opponent, result, score, film_url, published").order("played_on", { ascending: false }),
        db.from("summit_notes").select("id, registration_id, kind, title, body, url, created_at").order("created_at", { ascending: false }),
        db.from("summit_attendance").select("schedule_id, registration_id, status, note"),
        db.from("summit_config").select("board_code, team_name").eq("id", 1).maybeSingle(),
      ]);
      const err = r1.error || r2.error || r3.error || r4.error || r5.error || r6.error;
      if (err) throw err;
      const ids = (r1.data ?? []).map((r) => r.registration_id);
      const keys = (r3.data ?? []).map((g) => g.key);
      const [{ data: acc, error: e7 }, { data: res, error: e8 }, { data: sess, error: e9 }] = await Promise.all([
        db.from("interphase_access").select("registration_id, code, active").in("registration_id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]),
        db.from("game_results").select("registration_id, game, stats, value_points, badges, film_url").in("game", keys.length ? keys : ["-"]),
        db.from("interphase_sessions").select("registration_id, block_key, session_no, level, completed_on, test_score")
          .in("registration_id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]).not("completed_on", "is", null)
          .order("completed_on", { ascending: true }),
      ]);
      if (e7 || e8 || e9) throw e7 || e8 || e9;
      const code: Record<string, string> = {};
      for (const a of acc ?? []) if (a.active && a.code) code[a.registration_id] = a.code;
      const roster = (r1.data ?? []).map((r) => ({ ...r, code: code[r.registration_id] ?? null }));
      return json({ roster, schedule: r2.data ?? [], games: r3.data ?? [], notes: r4.data ?? [], attendance: r5.data ?? [], results: res ?? [], config: r6.data ?? null, sessions: sess ?? [], today: pacificDate(0) });
    }

    const ssPlayer = async (id: string) => {
      const { data } = await db.from("summit_roster").select("registration_id").eq("registration_id", id).maybeSingle();
      return !!data;
    };
    const ssTime = (v: unknown) => { const s = clean(v, 40); return s && !isNaN(Date.parse(s)) ? new Date(s).toISOString() : null; };

    if (action === "ss_player_save") {
      const id = clean(body.id, 60);
      if (!id || !(await ssPlayer(id))) return json({ error: "invalid" }, 400);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (["active", "pending", "injured", "inactive"].includes(clean(body.status, 20))) patch.status = clean(body.status, 20);
      for (const k of ["return_label", "status_note", "jersey", "parent1", "parent1_email", "parent1_phone", "parent2", "parent2_email", "parent2_phone", "jersey_size"]) {
        if (typeof body[k] === "string") patch[k] = clean(body[k], k === "status_note" ? 1000 : 200) || null;
      }
      if (typeof body.name === "string" && clean(body.name, 120)) patch.name = clean(body.name, 120);
      if (typeof body.in_workouts === "boolean") patch.in_workouts = body.in_workouts;
      const { error } = await db.from("summit_roster").update(patch).eq("registration_id", id);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "ss_sched_save") {
      const starts_at = ssTime(body.starts_at), ends_at = ssTime(body.ends_at);
      const kind = clean(body.kind, 20), title = clean(body.title, 160);
      if (!starts_at || !title || !["practice", "game", "tournament", "workout", "testing", "other"].includes(kind)) return json({ error: "invalid" }, 400);
      if (ends_at && ends_at < starts_at) return json({ error: "invalid", message: "End is before start." }, 400);
      const row = { starts_at, ends_at, kind, title, location: clean(body.location, 160) || null, details: clean(body.details, 1000) || null };
      const id = Number(body.id) || 0;
      const q = id ? db.from("summit_schedule").update(row).eq("id", id).select("id").single() : db.from("summit_schedule").insert(row).select("id").single();
      const { data, error } = await q;
      if (error) throw error;
      return json({ ok: true, id: data.id });
    }

    if (action === "ss_sched_delete") {
      const { error } = await db.from("summit_schedule").delete().eq("id", Number(body.id) || 0);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "ss_att_save") {
      const sid = Number(body.schedule_id) || 0;
      const rows = Array.isArray(body.rows) ? body.rows as Record<string, unknown>[] : [];
      if (!sid || !rows.length) return json({ error: "invalid" }, 400);
      const { data: ros } = await db.from("summit_roster").select("registration_id");
      const ok = new Set((ros ?? []).map((r) => r.registration_id));
      const up: Record<string, unknown>[] = [], clear: string[] = [];
      for (const r of rows) {
        const id = clean(r.registration_id, 60), st = clean(r.status, 20);
        if (!ok.has(id)) continue;
        if (["present", "late", "excused", "absent", "injured"].includes(st)) up.push({ schedule_id: sid, registration_id: id, status: st, note: clean(r.note, 300) || null, updated_at: new Date().toISOString() });
        else clear.push(id);
      }
      if (up.length) { const { error } = await db.from("summit_attendance").upsert(up); if (error) throw error; }
      if (clear.length) { const { error } = await db.from("summit_attendance").delete().eq("schedule_id", sid).in("registration_id", clear); if (error) throw error; }
      return json({ ok: true, saved: up.length, cleared: clear.length });
    }

    if (action === "ss_game_save") {
      const played_on = clean(body.played_on, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(played_on)) return json({ error: "invalid" }, 400);
      const opponent = clean(body.opponent, 120) || null;
      const film_url = clean(body.film_url, 500);
      const row = { played_on, opponent, result: ["W", "L", "T"].includes(clean(body.result, 2)) ? clean(body.result, 2) : null,
        score: clean(body.score, 20) || null, film_url: /^https:\/\//.test(film_url) ? film_url : null, published: body.published === true };
      let key = clean(body.key, 80);
      if (key) {
        if (!key.startsWith("ss-")) return json({ error: "invalid" }, 400);
        const { error } = await db.from("summit_games").update(row).eq("key", key);
        if (error) throw error;
      } else {
        const tag = (opponent ?? "game").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "game";
        key = "ss-" + played_on + "-" + tag + "-" + newToken(4).toLowerCase();
        const { error } = await db.from("summit_games").insert({ key, ...row });
        if (error) throw error;
      }
      return json({ ok: true, key });
    }

    if (action === "ss_game_delete") {
      const key = clean(body.key, 80);
      if (!key.startsWith("ss-")) return json({ error: "invalid" }, 400);
      const { error: e1 } = await db.from("game_results").delete().eq("game", key);
      if (e1) throw e1;
      const { error } = await db.from("summit_games").delete().eq("key", key);
      if (error) throw error;
      return json({ ok: true });
    }

    // One stat line per player for a Summit game. VP comes from Michael's stat tracker; a row with no VP is removed.
    if (action === "ss_stats_save") {
      const game = clean(body.game, 80);
      const rows = Array.isArray(body.rows) ? body.rows as Record<string, unknown>[] : [];
      if (!game.startsWith("ss-") || !rows.length) return json({ error: "invalid" }, 400);
      const { data: g } = await db.from("summit_games").select("key").eq("key", game).maybeSingle();
      if (!g) return json({ error: "invalid" }, 400);
      const { data: ros } = await db.from("summit_roster").select("registration_id");
      const ok = new Set((ros ?? []).map((r) => r.registration_id));
      const KEYS = ["pts", "reb", "ast", "stl", "blk", "to", "fgm", "fga", "tpm", "tpa", "ftm", "fta"];
      const up: Record<string, unknown>[] = [], clear: string[] = [];
      for (const r of rows) {
        const id = clean(r.registration_id, 60);
        if (!ok.has(id)) continue;
        const vpRaw = r.value_points;
        const vp = vpRaw === "" || vpRaw === null || vpRaw === undefined ? NaN : Number(vpRaw);
        if (!isFinite(vp)) { clear.push(id); continue; }
        const src = (r.stats ?? {}) as Record<string, unknown>;
        const stats: Record<string, unknown> = {};
        for (const k of KEYS) { const n = Number(src[k]); if (isFinite(n) && n >= 0) stats[k] = Math.round(n); }
        const note = clean(src.coach_note, 1000);
        if (note) stats.coach_note = note;
        const film = clean(r.film_url, 500);
        const badges = Array.isArray(r.badges) ? (r.badges as unknown[]).map((b) => clean(b, 40)).filter(Boolean).slice(0, 6) : [];
        up.push({ registration_id: id, game, stats, value_points: Math.round(vp * 10) / 10, grade: 0, badges, film_url: /^https:\/\//.test(film) ? film : null, updated_at: new Date().toISOString() });
      }
      if (up.length) { const { error } = await db.from("game_results").upsert(up, { onConflict: "registration_id,game" }); if (error) throw error; }
      if (clear.length) { const { error } = await db.from("game_results").delete().eq("game", game).in("registration_id", clear); if (error) throw error; }
      return json({ ok: true, saved: up.length, cleared: clear.length });
    }

    if (action === "ss_note_save") {
      const rid = clean(body.registration_id, 60), text = clean(body.body, 4000);
      const kind = ["note", "feedback", "goal", "other"].includes(clean(body.kind, 20)) ? clean(body.kind, 20) : "note";
      const url = clean(body.url, 500);
      if (!rid || !text || !(await ssPlayer(rid))) return json({ error: "invalid" }, 400);
      const row = { registration_id: rid, kind, title: clean(body.title, 160) || null, body: text, url: /^https:\/\//.test(url) ? url : null };
      const id = Number(body.id) || 0;
      const { data, error } = id ? await db.from("summit_notes").update(row).eq("id", id).select("id").single() : await db.from("summit_notes").insert(row).select("id").single();
      if (error) throw error;
      return json({ ok: true, id: data.id });
    }

    if (action === "ss_note_delete") {
      const { error } = await db.from("summit_notes").delete().eq("id", Number(body.id) || 0);
      if (error) throw error;
      return json({ ok: true });
    }

    // ---- Practice kiosk (summit-select/practice.html): players tap their name and log Interphase sessions. ----
    // Rows go to interphase_sessions, the same table each player's own Interphase link writes, so they show on
    // the player's page and the Interphase feed. A session already marked done is never changed from here.
    if (action === "ss_kiosk_load") {
      const { data: all, error } = await db.from("summit_roster").select("registration_id, name, jersey, status, in_workouts");
      if (error) throw error;
      // Inactive players stay off the kiosk unless the coach kept them on the workout list (in_workouts).
      const roster = (all ?? []).filter((r) => r.status !== "inactive" || r.in_workouts);
      const ids = roster.map((r) => r.registration_id);
      const { data: sess, error: e2 } = await db.from("interphase_sessions")
        .select("registration_id, block_key, session_no, level, completed_on")
        .in("registration_id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]).not("completed_on", "is", null);
      if (e2) throw e2;
      return json({
        today: pacificDate(0),
        roster: roster.map((r) => ({ id: r.registration_id, name: r.name, jersey: r.jersey, status: r.status })),
        sessions: sess ?? [],
      });
    }

    if (action === "ss_kiosk_log") {
      const rid = clean(body.registration_id, 60);
      if (!rid || !(await ssPlayer(rid))) return json({ error: "invalid" }, 400);
      const date = clean(body.date, 10);
      const earliest = pacificDate(-14), latest = pacificDate(0);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < earliest || date > latest) return json({ error: "bad_date" }, 400);
      const items = Array.isArray(body.items) ? body.items.slice(0, 20) : [];
      const rows: Record<string, unknown>[] = [];
      for (const it of items as Record<string, unknown>[]) {
        const block = clean(it.block, 40), n = Number(it.session_no);
        if (!KIOSK_BLOCKS.includes(block) || !Number.isInteger(n) || n < 1 || n > 10) return json({ error: "invalid" }, 400);
        const score = it.test_score === null || it.test_score === undefined || it.test_score === "" ? null : Number(it.test_score);
        rows.push({
          registration_id: rid, block_key: block, session_no: n,
          level: block === "stationary" ? (Number(it.level) === 1 ? 1 : 2) : null,
          test_score: block === "pullup" && score !== null && Number.isInteger(score) && score >= 0 && score <= 10 ? score : null,
        });
      }
      if (!rows.length) return json({ error: "invalid" }, 400);
      const { data: have } = await db.from("interphase_sessions").select("block_key, session_no, completed_on")
        .eq("registration_id", rid).in("block_key", rows.map((r) => r.block_key as string));
      const done = new Set((have ?? []).filter((h) => h.completed_on).map((h) => h.block_key + "|" + h.session_no));
      const exists = new Set((have ?? []).map((h) => h.block_key + "|" + h.session_no));
      let logged = 0, already = 0;
      for (const r of rows) {
        const k = r.block_key + "|" + r.session_no;
        if (done.has(k)) { already++; continue; }
        const patch = { completed_on: date, level: r.level, updated_at: new Date().toISOString(), ...(r.test_score !== null ? { test_score: r.test_score } : {}) };
        const { error } = exists.has(k)
          ? await db.from("interphase_sessions").update(patch).eq("registration_id", rid).eq("block_key", r.block_key as string).eq("session_no", r.session_no as number)
          : await db.from("interphase_sessions").insert({ ...r, ...patch, drills: [] });
        if (error) throw error;
        done.add(k);
        logged++;
      }
      const { count } = await db.from("interphase_sessions").select("block_key", { count: "exact", head: true })
        .eq("registration_id", rid).not("completed_on", "is", null);
      return json({ ok: true, logged, already, total: count ?? 0 });
    }

    // Workouts tab: undo a session logged by mistake (it goes back to not done; the player's drill checks are kept).
    if (action === "ss_session_undo") {
      const rid = clean(body.registration_id, 60), block = clean(body.block, 40), n = Number(body.session_no);
      if (!rid || !(await ssPlayer(rid)) || !KIOSK_BLOCKS.includes(block) || !Number.isInteger(n) || n < 1 || n > 10) return json({ error: "invalid" }, 400);
      const { error } = await db.from("interphase_sessions").update({ completed_on: null, updated_at: new Date().toISOString() })
        .eq("registration_id", rid).eq("block_key", block).eq("session_no", n);
      if (error) throw error;
      return json({ ok: true });
    }

    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server_error" }, 500);
  }
});
