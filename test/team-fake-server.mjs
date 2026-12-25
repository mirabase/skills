// A fake Mirabase API for the team tests (node:http, no dependencies). Only the routes the team hooks and
// `mirabase-team` use, with the request and response shapes of the public developer spec:
//
//   GET    /v2/whoami                                     DevWhoami (+ display_name when `features.g1`)
//   GET    /v2/spaces/{s}/files?path=&view=               raw bytes + ETag; view=meta DevEntry; view=text DevEntryContent
//   PUT    /v2/spaces/{s}/files?path=&metadata=&session_id=&memory_exclude=
//                                                        If-Match / If-None-Match: *; 412 precondition_failed;
//                                                        403 proposal_required (member in proposal mode, someone else's file);
//                                                        428 precondition_required (`require_if_match_for_agents`, G4)
//   GET    /v2/spaces/{s}/tree?path=&recursive=&limit=&cursor=   next_cursor paging, not ordered by time
//   GET    /v2/spaces/{s}/activity?days=&actor_id=&exclude_actor=&session_id=   G2 filters when `features.g2`
//   GET    /v2/spaces/{s}/changes?cursor=&limit=&actor_id=&exclude_actor=&session_id=
//          `cursor` left out means from now; a page reads `limit` events before filtering; `ops` 422 without
//          `features.memoryEvents`; `sp.expiredBefore` makes older cursors 410
//   GET    /v2/spaces, /v2/spaces/{s}/members              names, external ids, descriptions, is_default (of its owner, like the engine); members with the owner
//   GET    /v2/memories/{id}                               what `remember()` below saved
//   POST   /v2/spaces/{s}/ingest                           kept in `ingested`
//   GET    /v2/spaces/{s}/proposals
//   POST   /v2/retrieval/context                          keyword scoring, enough to test the flow
//   admin: POST /v2/principals, PATCH /v2/principals/{id}, POST /v2/api-keys, POST /v2/api-keys/{id}/rotate,
//          DELETE /v2/api-keys/{id}, PUT /v2/spaces/ext:{id}, GET|PATCH /v2/spaces/{id}, PUT /v2/spaces/{s}/members/{p}
//
// An engine without G1 rejects `display_name` (422, the request schemas are strict); without G2 it rejects the actor
// filters (422). Errors are DevErrorResponse. The request log never holds a key.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

/**
 * What a Claude Code session start printed, as two readers get it: `stdout` is what the agent gets, `shown` the line the
 * host shows the person (then the output is one JSON object, else plain text). Any other output stays as it is.
 */
export function splitNotice(stdout) {
  if (!stdout.startsWith('{"systemMessage":')) return { stdout };
  const out = JSON.parse(stdout);
  return out.hookSpecificOutput?.hookEventName === "SessionStart" ? { stdout: `${out.hookSpecificOutput.additionalContext}\n`, shown: out.systemMessage } : { stdout };
}

const id = (p) => `${p}_${randomBytes(8).toString("hex")}`;
const now = () => new Date().toISOString();

export function createFakeMirabase({ keys, latencyMs = 0, features = { g1: true, g2: true, g4: true }, keyLimit = Infinity }) {
  // keys: { "<key>": { principal_id, kind, roles, capabilities, allowed_space_ids?, write_mode?, display_name? } }
  const spaces = new Map();
  const principals = new Map();
  const keyIds = new Map();
  const log = [];
  const memories = new Map();
  const ingested = [];
  for (const [secret, k] of Object.entries(keys)) {
    k.key_id ??= id("key");
    keyIds.set(k.key_id, secret);
    principals.set(k.principal_id, { id: k.principal_id, display_name: k.display_name ?? null, roles: k.roles ?? [] });
  }

  const space = (s) => {
    if (!spaces.has(s)) spaces.set(s, { id: s, name: s, files: new Map(), changes: [], seq: 0, members: new Map(), require_if_match_for_agents: false });
    return spaces.get(s);
  };

  const send = (res, status, body, headers = {}) => {
    const isBuf = Buffer.isBuffer(body);
    const payload = body === undefined ? "" : isBuf ? body : JSON.stringify(body);
    res.writeHead(status, { "X-Request-Id": id("req"), ...(isBuf || body === undefined ? {} : { "Content-Type": "application/json" }), ...headers });
    res.end(payload);
  };
  const fail = (res, status, code, message, extra = {}) =>
    send(res, status, { error: { code, status, message, request_id: id("req"), retryable: status >= 500 || status === 429, ...extra } });

  const parseEtag = (raw) => {
    const t = raw.trim();
    if (t === "*") return "*";
    const v = t.startsWith('W/"') ? t.slice(2) : t;
    return v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
  };

  const nameOf = (principalId) => (features.g1 ? principals.get(principalId)?.display_name ?? null : undefined);

  const entryJson = (s, e) => {
    const v = e.versions.at(-1);
    return {
      id: e.id, space_id: s, title: e.path.split("/").pop(), latest_version_id: v.id, metadata: e.metadata, created_at: e.created_at, updated_at: v.created_at,
      file: { path: e.path, size: v.bytes.length, media_type: v.media_type, etag: `"${v.id}"`, modified_at: v.created_at },
      knowledge: { state: "readable" }, memory: null, memory_exclude: e.memory_exclude,
    };
  };

  const record = (sp, op, e, actor, sessionId) => {
    sp.seq += 1;
    sp.changes.push({ seq: sp.seq, op, entry_id: e.id, path: e.path, version_id: e.versions.at(-1)?.id, actor_principal_id: actor, ...(sessionId ? { session_id: sessionId } : {}), created_at: now(), event_id: id("evt") });
  };

  async function body(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
  }
  const json = async (req) => {
    const raw = (await body(req)).toString("utf8");
    return raw ? JSON.parse(raw) : {};
  };

  /** The G2 actor filters of activity and changes; an engine without them answers 422 to the unknown parameters. */
  function actorFilter(res, q, key) {
    const asked = ["actor_id", "exclude_actor", "session_id"].filter((name) => q.has(name));
    if (asked.length === 0) return () => true;
    if (!features.g2) {
      fail(res, 422, "validation_error", `unknown query parameter ${asked[0]}`, { field: asked[0] });
      return undefined;
    }
    const me = (value) => (value === "me" ? key.principal_id : value);
    const actor = q.has("actor_id") ? me(q.get("actor_id")) : undefined;
    const exclude = q.has("exclude_actor") ? me(q.get("exclude_actor")) : undefined;
    if (actor !== undefined && actor === exclude) {
      fail(res, 422, "validation_error", "actor_id and exclude_actor name the same principal", { field: "exclude_actor" });
      return undefined;
    }
    const session = q.get("session_id") ?? undefined;
    return (c) => (actor === undefined || c.actor_principal_id === actor) && (exclude === undefined || c.actor_principal_id !== exclude) && (session === undefined || c.session_id === session);
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, "http://fake");
    const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), if_match: req.headers["if-match"], if_none_match: req.headers["if-none-match"], ua: req.headers["user-agent"] };
    if (server.pause) await new Promise((r) => setTimeout(r, server.pause));
    if (server.pauseDelete && req.method === "DELETE") await new Promise((r) => setTimeout(r, server.pauseDelete));
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
    const origEnd = res.end.bind(res);
    res.end = (...a) => {
      entry.status = res.statusCode;
      log.push(entry);
      return origEnd(...a);
    };

    if (server.answerWith === 200) return send(res, 200, Buffer.from("<html>Sign in to this network</html>"), { "Content-Type": "text/html" });
    if (server.answerWith) return fail(res, server.answerWith, "test", "answered by the test");
    // One route that fails while the others work: `(method, path) => status`.
    const failing = server.failing?.(req.method, url.pathname);
    if (failing) return fail(res, failing, "test", "answered by the test");
    const auth = /^Bearer (.+)$/u.exec(req.headers.authorization || "")?.[1];
    const key = auth && keys[auth];
    if (!key || key.revoked) return fail(res, 401, "unauthenticated", "missing or invalid API key");
    entry.principal = key.principal_id;
    const admin = (key.roles ?? []).includes("tenant_admin");

    if (req.method === "GET" && url.pathname === "/v2/whoami") {
      const name = nameOf(key.principal_id);
      return send(res, 200, {
        tenant_id: "ten_fake",
        principal: { id: key.principal_id, kind: key.kind || "agent", roles: key.roles || [], capabilities: key.capabilities, ...(name === undefined ? {} : { display_name: name }), created_at: "2026-12-01T00:00:00Z" },
        key: { id: key.key_id, prefix: "mb_test", capabilities: key.capabilities, ...(features.g1 ? { key_name: key.name ?? null } : {}), ...(key.allowed_space_ids ? { allowed_space_ids: key.allowed_space_ids } : {}) },
        effective_capabilities: key.capabilities,
      });
    }

    const reaches = (s) => !key.allowed_space_ids || key.allowed_space_ids.includes(s);
    // `default`, once a test says whose default a Space is: the caller's own, else the only one it reaches, else 404.
    if (/^\/v2\/spaces\/default(?:\/|$)/u.test(url.pathname) && [...spaces.values()].some((s) => s.default_of !== undefined)) {
      const seen = [...spaces.values()].filter((s) => reaches(s.id) && s.id !== "default");
      const mine = seen.find((s) => s.default_of === key.principal_id) ?? (seen.length === 1 ? seen[0] : undefined);
      if (mine === undefined) return fail(res, 404, "not_found", "space not found");
      url.pathname = url.pathname.replace("/default", `/${mine.id}`);
    }
    if (req.method === "GET" && url.pathname === "/v2/spaces") {
      const data = [...new Set([...(key.allowed_space_ids ?? []), ...spaces.keys()])].filter(reaches).map(space)
        .map((s) => ({ id: s.id, name: s.name, ...(s.external_id ? { external_id: s.external_id } : {}), ...(s.description ? { description: s.description } : {}), is_default: s.default_of !== undefined, ...(key.write_root ? { write_root: key.write_root } : {}), access_role: s.default_of === key.principal_id ? "owner" : s.members.get(key.principal_id)?.role ?? "editor" }));
      // `features.spaceFields: false`: a server that sends a Space's id and name only.
      return send(res, 200, { data: features.spaceFields === false ? data.map(({ id: s, name }) => ({ id: s, name })) : data });
    }
    const membersRoute = /^\/v2\/spaces\/([^/]+)\/members$/u.exec(url.pathname);
    if (membersRoute && req.method === "GET") {
      const s = decodeURIComponent(membersRoute[1]);
      if (!reaches(s)) return fail(res, 404, "not_found", "space not found");
      if (features.members === false) return fail(res, 403, "forbidden", "not allowed");
      return send(res, 200, { data: [...space(s).members].map(([principal_id, m]) => ({ principal_id, ...m })) });
    }
    const memoryRoute = /^\/v2\/memories\/([^/]+)$/u.exec(url.pathname);
    if (memoryRoute && req.method === "GET") {
      const memory = memories.get(decodeURIComponent(memoryRoute[1]));
      return memory && reaches(memory.space_id) ? send(res, 200, memory) : fail(res, 404, "not_found", "memory not found");
    }
    const ingestRoute = /^\/v2\/spaces\/([^/]+)\/ingest$/u.exec(url.pathname);
    if (ingestRoute && req.method === "POST") {
      const s = decodeURIComponent(ingestRoute[1]);
      if (!reaches(s)) return fail(res, 404, "not_found", "space not found");
      if (space(s).members.get(key.principal_id)?.role === "viewer") return fail(res, 403, "forbidden", "viewers cannot write");
      ingested.push({ space: s, by: key.principal_id, text: JSON.stringify(await json(req)) });
      return send(res, 202, { id: id("ing") });
    }

    // ---------- administration ----------
    if (url.pathname === "/v2/principals" && req.method === "POST") {
      if (!admin) return fail(res, 403, "forbidden", "tenant_admin required");
      const b = await json(req);
      if (b.display_name !== undefined && !features.g1) return fail(res, 422, "validation_error", "unrecognized key display_name", { field: "display_name" });
      const p = { id: id("prn"), display_name: b.display_name ?? null, roles: b.kind === "agent" ? ["agent"] : ["member"], capabilities: b.grant_capabilities ?? [] };
      principals.set(p.id, p);
      return send(res, 201, { id: p.id, kind: b.kind, roles: p.roles, capabilities: p.capabilities, ...(features.g1 ? { display_name: p.display_name } : {}), created_at: now() });
    }
    const principalRoute = /^\/v2\/principals\/([^/]+)$/u.exec(url.pathname);
    if (principalRoute && req.method === "PATCH") {
      if (!admin) return fail(res, 403, "forbidden", "tenant_admin required");
      const b = await json(req);
      if (b.display_name !== undefined && !features.g1) return fail(res, 422, "validation_error", "unrecognized key display_name", { field: "display_name" });
      const p = principals.get(decodeURIComponent(principalRoute[1]));
      if (!p) return fail(res, 404, "not_found", "principal not found");
      if (b.display_name !== undefined) p.display_name = b.display_name;
      return send(res, 200, { id: p.id, roles: p.roles, display_name: p.display_name });
    }
    if (url.pathname === "/v2/api-keys" && req.method === "POST") {
      if (!admin) return fail(res, 403, "forbidden", "tenant_admin required");
      const b = await json(req);
      const p = principals.get(b.actor_id);
      if (!p) return fail(res, 404, "not_found", "principal not found", { field: "actor_id" });
      if ([...keyIds.values()].filter((t) => !keys[t].revoked).length >= keyLimit) return fail(res, 409, "tenant_limit_reached", "this tenant has reached its limit of live API keys", { field: "actor_id" });
      const token = `mb_test_${randomBytes(16).toString("hex")}`;
      const k = { principal_id: p.id, kind: "agent", roles: p.roles, capabilities: b.grant_capabilities, allowed_space_ids: b.allowed_space_ids, key_id: id("key"), name: b.name };
      keys[token] = k;
      keyIds.set(k.key_id, token);
      return send(res, 201, { id: k.key_id, name: b.name, token });
    }
    const keyRoute = /^\/v2\/api-keys\/([^/]+)(\/rotate)?$/u.exec(url.pathname);
    if (keyRoute) {
      if (!admin) return fail(res, 403, "forbidden", "tenant_admin required");
      const secret = keyIds.get(decodeURIComponent(keyRoute[1]));
      if (!secret || keys[secret].revoked) return fail(res, 404, "not_found", "key not found");
      if (req.method === "DELETE" && !keyRoute[2]) {
        keys[secret].revoked = true;
        return send(res, 200, { id: keys[secret].key_id, revoked: true });
      }
      if (req.method === "POST" && keyRoute[2]) {
        const token = `mb_test_${randomBytes(16).toString("hex")}`;
        const k = { ...keys[secret], key_id: id("key") };
        keys[secret].revoked = true;
        keys[token] = k;
        keyIds.set(k.key_id, token);
        return send(res, 200, { id: k.key_id, token });
      }
    }
    const extRoute = /^\/v2\/spaces\/(ext%3A[^/]+|ext:[^/]+)$/u.exec(url.pathname);
    if (extRoute && req.method === "PUT") {
      const s = space(decodeURIComponent(extRoute[1]));
      return send(res, 200, { id: s.id, name: s.id, require_if_match_for_agents: s.require_if_match_for_agents });
    }
    const spaceRoute = /^\/v2\/spaces\/([^/]+)$/u.exec(url.pathname);
    if (spaceRoute && (req.method === "GET" || req.method === "PATCH")) {
      const s = space(decodeURIComponent(spaceRoute[1]));
      if (req.method === "PATCH") {
        const b = await json(req);
        if (b.require_if_match_for_agents !== undefined) {
          if (!features.g4) return fail(res, 422, "validation_error", "unrecognized key require_if_match_for_agents", { field: "require_if_match_for_agents" });
          s.require_if_match_for_agents = Boolean(b.require_if_match_for_agents);
        }
      }
      return send(res, 200, { id: s.id, name: s.id, ...(features.g4 ? { require_if_match_for_agents: s.require_if_match_for_agents } : {}) });
    }
    const memberRoute = /^\/v2\/spaces\/([^/]+)\/members\/([^/]+)$/u.exec(url.pathname);
    if (memberRoute && req.method === "PUT") {
      if (!admin) return fail(res, 403, "forbidden", "owner required");
      const b = await json(req);
      const s = space(decodeURIComponent(memberRoute[1]));
      const principalId = decodeURIComponent(memberRoute[2]);
      s.members.set(principalId, b);
      for (const k of Object.values(keys)) if (k.principal_id === principalId) k.write_mode = b.write_mode;
      return send(res, 200, { principal_id: principalId, ...b });
    }

    if (req.method === "POST" && url.pathname === "/v2/retrieval/context") {
      let b;
      try {
        b = await json(req);
      } catch {
        return fail(res, 422, "validation_error", "body is not JSON");
      }
      if (typeof b.task !== "string" || b.task.trim() === "") return fail(res, 422, "validation_error", "task is required", { field: "task" });
      const budget = b.budget_tokens ?? 4000;
      if (budget < 500 || budget > 16000) return fail(res, 422, "validation_error", "budget_tokens must be 500..16000", { field: "budget_tokens" });
      const ids = b.space_ids || [...spaces.keys()];
      const terms = new Set(b.task.toLowerCase().match(/[a-z0-9]{3,}|[一-鿿]{2}/gu) || []);
      const scored = [];
      for (const s of ids) {
        if (key.allowed_space_ids && !key.allowed_space_ids.includes(s)) continue;
        for (const e of space(s).files.values()) {
          // The engine does not know the team's folders: handoffs and leases are found like any file.
          const text = e.versions.at(-1).bytes.toString("utf8");
          const words = text.toLowerCase().match(/[a-z0-9]{3,}|[一-鿿]{2}/gu) || [];
          const hit = words.filter((w) => terms.has(w)).length;
          if (hit > 0) scored.push({ s, e, text, score: hit / Math.sqrt(words.length + 1) });
        }
      }
      scored.sort((a, b2) => b2.score - a.score);
      const items = [];
      let used = 0;
      for (const [i, x] of scored.entries()) {
        const t = Math.ceil(x.text.length / 4);
        if (used + t > budget) continue;
        used += t;
        items.push({ entry_id: x.e.id, version_id: x.e.versions.at(-1).id, space_id: x.s, title: x.e.path.split("/").pop(), text: x.text, citation_id: `c${i + 1}`, path: x.e.path });
      }
      // As the engine renders it: the team's memories before the first item, and not in `items`.
      const team = [...memories.values()].filter((m) => ids.includes(m.space_id) && m.scope === "project").map((m) => `- [m1] ${m.text}`);
      const rendered = [team.length > 0 ? `Memory:\n${team.join("\n")}` : "", ...items.map((it) => `[${it.citation_id}] ${it.path}\n${it.text}`)].filter(Boolean).join("\n\n");
      return send(res, 200, {
        pack_id: id("pack"), items, tokens_used: used, budget_tokens: budget,
        ...(b.render === "compact" ? { rendered: { text: rendered, tokens: Math.ceil(rendered.length / 4) } } : {}),
      });
    }

    const m = /^\/v2\/spaces\/([^/]+)\/(files|tree|activity|changes|proposals)$/u.exec(url.pathname);
    if (!m) return fail(res, 404, "not_found", "no such route");
    const s = decodeURIComponent(m[1]);
    if (key.allowed_space_ids && !key.allowed_space_ids.includes(s)) return fail(res, 404, "not_found", "space not found");
    const sp = space(s);
    const q = url.searchParams;

    if (m[2] === "files") {
      const path = q.get("path");
      if (!path || !path.startsWith("/")) return fail(res, 422, "validation_error", "path must start with /", { field: "path" });
      const e = sp.files.get(path);
      if (req.method === "GET") {
        if (!e) return fail(res, 404, "not_found", "file not found");
        const v = e.versions.at(-1);
        const etag = `"${v.id}"`;
        const h = { ETag: etag };
        const view = q.get("view") || "raw";
        // As the engine does: the memory file is written by the service and only has its raw view.
        if (path.startsWith("/.mirabase/") && (view !== "raw" || q.has("max_chars"))) return fail(res, 422, "view_not_available", "this file only has view=raw", { field: "view" });
        if (view === "meta") return send(res, 200, entryJson(s, e), h);
        if (view === "text") {
          const text = v.bytes.toString("utf8");
          const max = Number(q.get("max_chars") || 100000);
          return send(res, 200, { entry_id: e.id, version_id: v.id, view: "text", text: text.slice(0, max) }, h);
        }
        return send(res, 200, v.bytes, { ...h, "Content-Type": v.media_type });
      }
      const ifMatch = req.headers["if-match"];
      const ifNone = req.headers["if-none-match"];
      if (ifMatch !== undefined && ifNone !== undefined) return fail(res, 422, "validation_error", "send If-Match or If-None-Match, not both", { field: "If-None-Match" });
      const latest = e?.versions.at(-1).id;
      if (ifNone !== undefined && ifNone.trim() !== "*") return fail(res, 422, "validation_error", "If-None-Match only accepts *", { field: "If-None-Match" });
      if (ifNone !== undefined && latest !== undefined) {
        return fail(res, 412, "precondition_failed", "a file already exists at this path", { field: "If-None-Match", current_version_id: latest });
      }
      if (ifMatch !== undefined) {
        const want = parseEtag(ifMatch);
        if (latest === undefined || (want !== "*" && want !== latest)) {
          return fail(res, 412, "precondition_failed", "the file is not at the version this request expected", { field: "If-Match", ...(latest ? { current_version_id: latest } : {}) });
        }
      }
      if (req.method === "DELETE") {
        if (!e) return fail(res, 404, "not_found", "file not found");
        if (key.write_mode === "proposal" && e.owner !== key.principal_id) return fail(res, 403, "proposal_required", "this member writes in proposal mode", { field: "path" });
        sp.files.delete(path);
        record(sp, "delete", e, key.principal_id);
        return send(res, 200, { entry_id: e.id, deleted: true });
      }
      if (req.method !== "PUT") return fail(res, 405, "method_not_allowed", "method not allowed");
      if (!key.capabilities.includes("knowledge:write")) return fail(res, 403, "insufficient_capability", "knowledge:write required");
      // G4: an agent replacing an existing file without If-Match, in a Space that asks for it. Creating is not affected.
      if (features.g4 && sp.require_if_match_for_agents && e && ifMatch === undefined && (key.kind ?? "agent") === "agent" && !(key.roles ?? []).includes("tenant_admin")) {
        return fail(res, 428, "precondition_required", "this Space requires agents to send If-Match to replace a file", { field: "If-Match", current_version_id: latest });
      }
      let metadata = {};
      if (q.get("metadata")) {
        try {
          metadata = JSON.parse(q.get("metadata"));
        } catch {
          return fail(res, 422, "validation_error", "metadata must be a JSON object", { field: "metadata" });
        }
      }
      const bytes = await body(req);
      if (e && key.write_mode === "proposal" && e.owner !== key.principal_id && !/handling=proposal/u.test(req.headers.prefer || "")) {
        return fail(res, 403, "proposal_required", "this member writes in proposal mode; send Prefer: handling=proposal to propose the change", { field: "path" });
      }
      if (key.write_root && !path.startsWith(key.write_root)) return fail(res, 403, "forbidden", "outside the member's write root", { field: "path" });
      const version = { id: id("ver"), bytes, media_type: req.headers["content-type"] || "application/octet-stream", created_at: now(), actor: key.principal_id };
      const created = !e;
      const target = e || { id: id("ent"), path, versions: [], metadata: {}, created_at: version.created_at, memory_exclude: false, owner: key.principal_id };
      const previous = target.versions.at(-1)?.id;
      target.versions.push(version);
      if (q.get("metadata")) target.metadata = metadata;
      if (q.get("memory_exclude") === "true") target.memory_exclude = true;
      sp.files.set(path, target);
      record(sp, created ? "create" : "update", target, key.principal_id, q.get("session_id") ?? undefined);
      return send(res, created ? 201 : 200, { entry: entryJson(s, target), version_id: version.id, ...(previous ? { previous_version_id: previous } : {}), version_created: true }, { ETag: `"${version.id}"` });
    }

    if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "method not allowed");

    if (m[2] === "tree") {
      const base = (q.get("path") || "/").replace(/\/+$/u, "") || "";
      const recursive = q.get("recursive") === "true";
      const limit = Number(q.get("limit") || 20);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(res, 422, "validation_error", "limit must be 1..100", { field: "limit" });
      const nodes = new Map();
      for (const e of sp.files.values()) {
        if (!e.path.startsWith(`${base}/`)) continue;
        const rest = e.path.slice(base.length + 1);
        const v = e.versions.at(-1);
        if (recursive || !rest.includes("/")) {
          nodes.set(e.path, { path: e.path, name: rest.split("/").pop(), kind: "file", entry_id: e.id, version_id: v.id, etag: `"${v.id}"`, modified_at: v.created_at, updated_at: v.created_at });
        } else {
          const dir = `${base}/${rest.split("/")[0]}`;
          if (!nodes.has(dir)) nodes.set(dir, { path: dir, name: rest.split("/")[0], kind: "dir", updated_at: v.created_at });
        }
      }
      // Ordered as the engine orders (by node id when recursive, by name otherwise), not by time; next_cursor pages.
      const all = recursive ? [...nodes.values()] : [...nodes.values()].sort((x, y) => x.name.localeCompare(y.name));
      const offset = Number(q.get("cursor") || 0);
      const page = all.slice(offset, offset + limit);
      return send(res, 200, { data: page, ...(offset + limit < all.length ? { next_cursor: String(offset + limit) } : {}) });
    }

    if (m[2] === "activity") {
      const days = Number(q.get("days") || 7);
      if (!Number.isInteger(days) || days < 1 || days > 30) return fail(res, 422, "validation_error", "days must be 1..30", { field: "days" });
      const keep = actorFilter(res, q, key);
      if (keep === undefined) return undefined;
      const since = new Date(Date.now() - days * 86400000).toISOString();
      const byActor = new Map();
      for (const c of sp.changes) {
        if (c.created_at < since || !keep(c)) continue;
        const name = nameOf(c.actor_principal_id);
        const a = byActor.get(c.actor_principal_id) || { principal_id: c.actor_principal_id, ...(name === undefined ? {} : { display_name: name }), last_changed_at: c.created_at, change_count: 0, files: new Map() };
        a.change_count += 1;
        a.last_changed_at = c.created_at;
        const f = a.files.get(c.entry_id) || { entry_id: c.entry_id, change_count: 0 };
        Object.assign(f, { path: c.path, op: c.op, version_id: c.version_id, changed_at: c.created_at, change_count: f.change_count + 1 });
        a.files.set(c.entry_id, f);
        byActor.set(c.actor_principal_id, a);
      }
      const data = [...byActor.values()]
        .sort((x, y) => y.last_changed_at.localeCompare(x.last_changed_at))
        .map((a) => ({ ...a, files: [...a.files.values()].sort((x, y) => y.changed_at.localeCompare(x.changed_at)) }));
      return send(res, 200, { since, truncated: false, data });
    }

    if (m[2] === "changes") {
      const keep = actorFilter(res, q, key);
      if (keep === undefined) return undefined;
      if (q.has("ops") && !features.memoryEvents) return fail(res, 422, "validation_error", "unknown query parameter ops", { field: "ops" });
      if (!q.has("cursor")) return send(res, 200, { data: [], cursor: String(sp.seq), has_more: false });
      const cursor = Number(q.get("cursor"));
      if (cursor < (sp.expiredBefore ?? 0)) return fail(res, 410, "cursor_expired", "the cursor is older than the feed keeps");
      const limit = Math.min(Number(q.get("limit") || 100), 100);
      const page = sp.changes.filter((c) => c.seq > cursor).slice(0, limit);
      const last = page.at(-1)?.seq ?? cursor;
      const data = page.filter((c) => keep(c) && (features.memoryEvents || !c.op.startsWith("memory_")))
        .map((c) => ({ ...c, ...(features.g1 ? { actor_display_name: nameOf(c.actor_principal_id) } : {}) }));
      return send(res, 200, { data, cursor: String(last), has_more: sp.seq > last });
    }

    if (m[2] === "proposals") return send(res, 200, { data: [] });
    return fail(res, 404, "not_found", "no such route");
  };

  const server = createServer((req, res) => {
    handler(req, res).catch((err) => fail(res, 500, "internal", String(err)));
  });
  return {
    server, spaces, log, principals, keys, keyIds, ingested,
    /** Describes a Space: `{ name, external_id, description, default_of, members: { prn: { role } } }`. */
    describe(s, { members = {}, ...rest }) {
      Object.assign(space(s), rest);
      for (const [principalId, member] of Object.entries(members)) space(s).members.set(principalId, member);
      return space(s);
    },
    /** Saves a memory as another client would: the feed shows a create without a path, and with memory events that too. */
    remember(s, text, principal = "prn_other", { scope = "project", status = "confirmed" } = {}) {
      const sp = space(s);
      const e = { id: id("ent"), path: undefined, versions: [] };
      memories.set(e.id, { id: e.id, entry_id: e.id, space_id: s, scope, kind: "decision", status, text, created_at: now(), updated_at: now() });
      if (features.memoryEvents) {
        record(sp, "memory_created", e, principal);
        sp.changes.at(-1).memory_id = e.id;
      } else record(sp, "create", e, principal);
      return e.id;
    },
    listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    /** Writes a file as another client would. */
    put(s, path, text, principal = "prn_other") {
      const sp = space(s);
      const e = sp.files.get(path) || { id: id("ent"), path, versions: [], metadata: {}, created_at: now(), memory_exclude: false, owner: principal };
      e.versions.push({ id: id("ver"), bytes: Buffer.from(text), media_type: "text/markdown", created_at: now(), actor: principal });
      const created = !sp.files.has(path);
      sp.files.set(path, e);
      record(sp, created ? "create" : "update", e, principal);
      return e;
    },
    read(s, path) {
      const e = space(s).files.get(path);
      return e ? { text: e.versions.at(-1).bytes.toString("utf8"), versions: e.versions.length, metadata: e.metadata } : undefined;
    },
  };
}
