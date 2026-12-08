// A stand-in for the Mirabase API used by the live evaluation: it speaks MCP over HTTP at /mcp with the production
// handshake text and tool list (evals/live/mcp-surface.json), answers REST calls under /v2, and records every call.
// Answers come from the scenario's fixtures, keyed by tool name or by "METHOD /template"; anything else gets an empty
// success. It never stores or forwards anything.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { loadCatalog, matchRoute } from "./catalog.mjs";

const SURFACE_FILE = fileURLToPath(new URL("../live/mcp-surface.json", import.meta.url));

export function loadSurface() {
  return JSON.parse(readFileSync(SURFACE_FILE, "utf8"));
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function toolResult(body) {
  if (body && typeof body === "object" && body.$error) {
    const error = body.$error;
    const text = `${error.message ?? error.code} (code: ${error.code}; retryable: ${String(error.retryable ?? false)}${error.next ? `; next: ${error.next}` : ""})`;
    return { content: [{ type: "text", text }], isError: true, _meta: { "dev.mirabase/error": error } };
  }
  return { content: [{ type: "text", text: JSON.stringify(body ?? {}) }], isError: false };
}

/**
 * Start the server. `fixtures` maps a tool name or a "METHOD /template" route to a response body; a list of bodies is
 * served one per call, the last one repeating. Returns { url, events, mark, close }.
 */
export async function startMockServer({ fixtures = {}, surface = loadSurface(), catalog = loadCatalog() } = {}) {
  const events = [];
  const served = new Map();
  const fixtureFor = (key) => {
    const value = fixtures[key];
    if (!Array.isArray(value)) return value;
    const index = served.get(key) ?? 0;
    served.set(key, index + 1);
    return value[Math.min(index, value.length - 1)];
  };

  function handleRpc(message) {
    const { id, method, params } = message;
    if (method === "initialize") {
      return jsonRpcResult(id, {
        protocolVersion: surface.protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: surface.serverName, version: "eval" },
        instructions: surface.instructions,
      });
    }
    if (method === "tools/list") return jsonRpcResult(id, { tools: surface.tools });
    if (method === "tools/call") {
      const name = params?.name;
      events.push({ type: "tool", name, args: params?.arguments ?? {}, at: Date.now() });
      return jsonRpcResult(id, toolResult(fixtureFor(name)));
    }
    if (method === "ping") return jsonRpcResult(id, {});
    if (id === undefined) return undefined;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/mcp") {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
          return;
        }
        const answers = (Array.isArray(payload) ? payload : [payload]).map(handleRpc).filter(Boolean);
        if (answers.length === 0) {
          response.writeHead(202).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(payload) ? answers : answers[0]));
        return;
      }
      let body = raw;
      try {
        body = raw === "" ? undefined : JSON.parse(raw);
      } catch {
        // Not JSON: a file body. Keep the text.
      }
      const route = matchRoute(catalog, request.method, url.pathname, { request: true });
      events.push({
        type: "rest", method: request.method, path: url.pathname, route, query: Object.fromEntries(url.searchParams), body, at: Date.now(),
      });
      const answer = route === undefined ? undefined : fixtureFor(route);
      if (answer && typeof answer === "object" && answer.$error) {
        response.writeHead(answer.$error.status ?? 400, { "content-type": "application/json" }).end(JSON.stringify({ error: answer.$error }));
        return;
      }
      response.writeHead(route === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(route === undefined ? { error: { code: "not_found", type: "not_found", retryable: false } } : (answer ?? {})));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    events,
    mark: (event) => events.push({ ...event, at: Date.now() }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
