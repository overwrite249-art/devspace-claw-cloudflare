// devspace-claw-cf: the Cloudflare mirror of devspace-claw-vercel's bridge MCP server.
// A spare for when Vercel is down or out of quota: the same Telegram tools and long-term memory,
// served as MCP (streamable HTTP, JSON responses) at /mcp. No sandbox here (that needs Workers Paid).
//
// Bindings: KV (namespace "devspace-claw-cf"): memory, the getUpdates offset, recent messages.
// Secrets: TELEGRAM_BOT_TOKEN, MCP_AUTH_TOKEN. Var: TELEGRAM_ALLOWED_USERS (comma-separated ids).
// One bot can have one reader: while this mirror reads Telegram, the Vercel bridge doesn't get those messages.

const TOOLS = [
  { name: "telegram_read", description: "Read the user's new Telegram messages (each is returned once). wait: seconds to wait for one (default 0, at most 50). recent: N shows the last N messages again.",
    inputSchema: { type: "object", properties: { wait: { type: "number" }, recent: { type: "number" } }, additionalProperties: false } },
  { name: "telegram_send", description: "Send a message to the user in Telegram. chat_id defaults to the chat that wrote last (or the first allowed user).",
    inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" }, chat_id: { type: "number" }, reply_to: { type: "number" } }, additionalProperties: false } },
  { name: "telegram_react", description: "React to the user's message with an emoji (default 👀). message_id defaults to the last message read.",
    inputSchema: { type: "object", properties: { emoji: { type: "string" }, chat_id: { type: "number" }, message_id: { type: "number" } }, additionalProperties: false } },
  { name: "memory_read", description: "Read your long-term memories. Without query: pinned first, then the most recent.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, tag: { type: "string" }, limit: { type: "number" } }, additionalProperties: false } },
  { name: "memory_save", description: "Save a long-term memory (one short self-contained note). Pass id to update one instead of adding.",
    inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" }, tags: { type: "array", items: { type: "string" } }, pinned: { type: "boolean" }, id: { type: "string" } }, additionalProperties: false } },
  { name: "status", description: "Mirror status: bot, Telegram webhook state, memory count.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false } },
];

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

async function tg(env, method, body) {
  const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({ ok: false, description: "bad JSON from Telegram" }));
  if (!j.ok) throw new Error(method + ": " + (j.description || r.status));
  return j.result;
}

const allowed = (env) => String(env.TELEGRAM_ALLOWED_USERS || "").split(",").map((s) => Number(s.trim())).filter(Boolean);

async function kvJson(env, key, dflt) { return (await env.KV.get(key, "json")) ?? dflt; }

function line(m) {
  return "[" + m.date + "] @" + (m.user || m.from) + " (chat " + m.chat + ", msg " + m.id + "): " + m.text;
}

async function readTelegram(env, args) {
  if (args.recent) {
    const rec = await kvJson(env, "recent", []);
    const n = Math.max(1, Math.min(50, Math.floor(args.recent)));
    return rec.length ? "Already read (recent):\n" + rec.slice(-n).map(line).join("\n") : "No messages yet.";
  }
  const wait = Math.max(0, Math.min(50, Math.floor(args.wait || 0)));
  const offset = await kvJson(env, "offset", 0);
  // getUpdates fails while a webhook is set; this mirror only polls.
  let updates;
  try {
    updates = await tg(env, "getUpdates", { offset: offset || undefined, timeout: wait, allowed_updates: ["message", "message_reaction", "edited_message"] });
  } catch (e) {
    if (String(e).includes("webhook")) { await tg(env, "deleteWebhook", { drop_pending_updates: false }); return "The bot had a webhook; removed it. Read again."; }
    throw e;
  }
  if (!updates.length) return "No new Telegram messages.";
  await env.KV.put("offset", JSON.stringify(updates[updates.length - 1].update_id + 1));
  const ok = allowed(env);
  const out = [];
  const recent = await kvJson(env, "recent", []);
  for (const u of updates) {
    const msg = u.message || u.edited_message;
    if (u.message_reaction) {
      const r = u.message_reaction;
      if (ok.length && !ok.includes(r.user && r.user.id)) continue;
      const emo = (r.new_reaction || []).map((x) => x.emoji || "").join("");
      out.push("[" + new Date(r.date * 1000).toISOString() + "] [reacted " + (emo || "(removed)") + " to msg " + r.message_id + "]");
      continue;
    }
    if (!msg) continue;
    const from = msg.from || {};
    if (ok.length && !ok.includes(from.id)) {
      await tg(env, "sendMessage", { chat_id: msg.chat.id, text: "Not for you, sorry. Your Telegram user id is " + from.id + "." }).catch(() => {});
      continue;
    }
    let body = msg.text || msg.caption || "";
    const file = msg.document || (msg.photo && msg.photo[msg.photo.length - 1]) || msg.video || msg.voice || msg.audio;
    if (file) body += (body ? "\n" : "") + "[The user sent a file (" + (file.file_name || "file") + ", " + (file.file_size || "?") + " bytes, file_id " + file.file_id + "); this mirror has no sandbox to save it in.]";
    const m = { id: msg.message_id, chat: msg.chat.id, from: from.id, user: from.username || from.first_name || from.id,
      date: new Date(msg.date * 1000).toISOString(), text: (u.edited_message ? "(edited msg " + msg.message_id + ") " : "") + body };
    out.push(line(m));
    recent.push(m);
    await env.KV.put("last", JSON.stringify({ chat: m.chat, id: m.id }));
  }
  await env.KV.put("recent", JSON.stringify(recent.slice(-50)));
  return out.length ? out.join("\n") : "No new Telegram messages.";
}

async function defaultChat(env, chat) {
  if (chat) return chat;
  const last = await kvJson(env, "last", null);
  return (last && last.chat) || allowed(env)[0];
}

function chunks(s, n = 4000) { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out.length ? out : [""]; }

async function memories(env) { return kvJson(env, "memories", []); }

async function memoryRead(env, args) {
  let list = await memories(env);
  if (args.tag) list = list.filter((m) => (m.tags || []).includes(args.tag));
  if (args.query) { const words = args.query.toLowerCase().split(/\s+/).filter(Boolean); list = list.filter((m) => words.every((w) => m.text.toLowerCase().includes(w))); }
  list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || String(b.date).localeCompare(String(a.date)));
  const limit = Math.max(1, Math.min(200, Math.floor(args.limit || 30)));
  if (!list.length) return "No memories" + (args.query || args.tag ? " match." : " yet.");
  return list.slice(0, limit).map((m) => "[" + m.id + "]" + (m.pinned ? " 📌" : "") + (m.tags && m.tags.length ? " " + m.tags.map((t) => "#" + t).join(" ") : "") + " (" + String(m.date).slice(0, 10) + ")\n" + m.text).join("\n\n");
}

async function memorySave(env, args) {
  const list = await memories(env);
  const now = new Date().toISOString();
  if (args.id) {
    const m = list.find((x) => x.id === args.id);
    if (!m) return text("No memory " + args.id + "; memory_read shows the ids.", true);
    m.text = args.text; if (args.tags) m.tags = args.tags; if (args.pinned !== undefined) m.pinned = args.pinned; m.date = now;
    await env.KV.put("memories", JSON.stringify(list));
    return text("Updated " + m.id + (m.pinned ? " (pinned)." : "."));
  }
  const id = "m_" + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  list.push({ id, text: args.text, tags: args.tags || [], pinned: !!args.pinned, date: now });
  await env.KV.put("memories", JSON.stringify(list));
  return text("Saved " + id + (args.pinned ? " (pinned)." : "."));
}

async function callTool(env, name, args) {
  args = args || {};
  switch (name) {
    case "telegram_read": return text(await readTelegram(env, args));
    case "telegram_send": {
      const chat = await defaultChat(env, args.chat_id);
      if (!chat) return text("No chat yet: the user hasn't written, and TELEGRAM_ALLOWED_USERS is empty.", true);
      const parts = chunks(String(args.text));
      for (let i = 0; i < parts.length; i++) {
        await tg(env, "sendMessage", { chat_id: chat, text: parts[i], ...(i === 0 && args.reply_to ? { reply_parameters: { message_id: args.reply_to, allow_sending_without_reply: true } } : {}) });
      }
      return text("Sent to chat " + chat + (parts.length > 1 ? " in " + parts.length + " parts." : "."));
    }
    case "telegram_react": {
      const last = await kvJson(env, "last", null);
      const chat = await defaultChat(env, args.chat_id);
      const id = args.message_id || (last && last.id);
      if (!id) return text("No message to react to yet.", true);
      const emoji = args.emoji === undefined ? "👀" : args.emoji;
      await tg(env, "setMessageReaction", { chat_id: chat, message_id: id, reaction: emoji ? [{ type: "emoji", emoji }] : [] });
      return text(emoji ? "Reacted " + emoji + " to msg " + id + "." : "Removed the reaction on msg " + id + ".");
    }
    case "memory_read": return text(await memoryRead(env, args));
    case "memory_save": return memorySave(env, args);
    case "status": {
      const me = await tg(env, "getMe");
      const wh = await tg(env, "getWebhookInfo");
      return text("Mirror up. Bot @" + me.username + ". Webhook: " + (wh.url || "none (polling)") + ". Memories: " + (await memories(env)).length + ". No sandbox in this mirror.");
    }
  }
  return text("Unknown tool " + name + ".", true);
}

async function rpc(env, msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    return ok({ protocolVersion: (params && params.protocolVersion) || "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "devspace-claw-cf", version: "1.0.0" },
      instructions: "Cloudflare mirror of devspace-claw-vercel: Telegram + memory only (no sandbox). Call memory_read first." });
  }
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    try { return ok(await callTool(env, params.name, params.arguments)); }
    catch (e) { return ok(text(String(e && e.message || e), true)); }
  }
  if (id === undefined) return null; // a notification
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
}

function authorized(req, env) {
  const h = req.headers.get("authorization") || "";
  const key = new URL(req.url).searchParams.get("key") || "";
  return !!env.MCP_AUTH_TOKEN && (h === "Bearer " + env.MCP_AUTH_TOKEN || key === env.MCP_AUTH_TOKEN);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/" && req.method === "GET") return new Response("devspace-claw-cf: MCP mirror at /mcp\n", { headers: { "content-type": "text/plain" } });
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!authorized(req, env)) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (req.method === "GET") return new Response("Use POST (JSON-RPC).", { status: 405 });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    let body;
    try { body = await req.json(); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 }); }
    const batch = Array.isArray(body);
    const results = (await Promise.all((batch ? body : [body]).map((m) => rpc(env, m)))).filter(Boolean);
    if (!results.length) return new Response(null, { status: 202 });
    return Response.json(batch ? results : results[0], { headers: { "mcp-session-id": req.headers.get("mcp-session-id") || crypto.randomUUID() } });
  },
};
