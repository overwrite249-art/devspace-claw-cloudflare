// devspace-claw-cf: the Cloudflare mirror of devspace-claw-vercel's bridge MCP server.
// A spare for when Vercel is down or out of quota: the same Telegram tools and long-term memory,
// served as MCP (streamable HTTP, JSON responses) at /mcp. No sandbox here (that needs Workers Paid).
//
// Bindings: KV (namespace "devspace-claw-cf"): memory, the getUpdates offset, recent messages.
// HUB: Durable Object AgentHub (the team of agents and their inboxes), also served at POST /agents.
// Secrets: TELEGRAM_BOT_TOKEN, MCP_AUTH_TOKEN. Var: TELEGRAM_ALLOWED_USERS (comma-separated ids).
// One bot can have one reader: while this mirror reads Telegram, the Vercel bridge doesn't get those messages.
//
// Several agents: each names itself with ?agent=<name> in its MCP URL (default "claw"). The first one is
// the main agent: it reads Telegram and hands out work (agent_send). Sub-agents get their tasks in
// telegram_read and report back with agent_send to "main"; the user sees those messages, and can write
// to one agent by name ("fable, ..."), which answers signed [fable].
// In Telegram: /agents, /main <name>, /watch on|off, /forget <name>.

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
  { name: "agent_send", description: "Send a message to another agent on this bot. The main agent hands out work: to is a sub-agent's name or \"all\". A sub-agent can only report to the main agent (to: \"main\").",
    inputSchema: { type: "object", required: ["to", "text"], properties: { to: { type: "string" }, text: { type: "string" } }, additionalProperties: false } },
  { name: "agents_list", description: "The agents connected to this bot, which one is main and who you are.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false } },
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

// ---- several agents
const DEFAULT_AGENT = "claw";
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export function agentName(req) {
  const raw = new URL(req.url).searchParams.get("agent") || req.headers.get("x-agent") || "";
  return raw.trim().replace(/^@/, "").replace(/[^\p{L}\p{N}_-]+/gu, "").slice(0, 32) || DEFAULT_AGENT;
}
// The team lives in one Durable Object (strongly consistent), shared with the Vercel edition
// through POST /agents (same bearer token), so agents on both servers see each other.
async function hubCall(env, body) {
  const stub = env.HUB.get(env.HUB.idFromName("team"));
  const r = await stub.fetch("https://hub/op", { method: "POST", body: JSON.stringify(body) });
  return r.json();
}
async function registry(env) { return hubCall(env, { op: "registry" }); }
async function touch(env, name) { return hubCall(env, { op: "touch", name }); }
async function isMain(env, name) { const r = await registry(env); return !r.main || same(r.main, name); }
async function deliver(env, to, m) { await hubCall(env, { op: "deliver", to, m }); }
async function drain(env, name) { return hubCall(env, { op: "drain", name }); }
async function setMain(env, name) { return (await hubCall(env, { op: "setMain", name })).found; }
async function forgetAgent(env, name) { return (await hubCall(env, { op: "forget", name })).found; }
async function describeAgents(env) {
  const r = await registry(env); const names = Object.keys(r.agents);
  if (!names.length) return "No agents have connected yet.";
  return "Agents (⭐ = main, talks to you and to the others):\n" + names.map((n) => (r.main && same(r.main, n) ? "⭐ " : "• ") + n + ": " + (Date.now() - Date.parse(r.agents[n].seen) < 600000 ? "online" : "offline") + ", last seen " + r.agents[n].seen.slice(0, 16).replace("T", " ") + " UTC").join("\n") + "\n\n/main <name> picks the main agent.";
}

export class AgentHub {
  constructor(state) { this.storage = state.storage; }
  async reg() { return (await this.storage.get("registry")) || { main: null, agents: {} }; }
  async fetch(req) {
    const b = await req.json();
    const r = await this.reg();
    const find = (n) => Object.keys(r.agents).find((k) => same(k, n));
    const key = (n) => "inbox:" + String(n).toLowerCase();
    switch (b.op) {
      case "registry": return Response.json(r);
      case "touch": {
        const known = find(b.name) || b.name;
        r.agents[known] = { seen: new Date().toISOString() };
        if (!r.main) r.main = known;
        await this.storage.put("registry", r);
        return Response.json(r);
      }
      case "setMain": { const f = find(b.name); if (f) { r.main = f; await this.storage.put("registry", r); } return Response.json({ found: f || null }); }
      case "forget": {
        const f = find(b.name);
        if (f) { delete r.agents[f]; if (r.main && same(r.main, f)) r.main = Object.keys(r.agents)[0] || null; await this.storage.put("registry", r); await this.storage.delete(key(f)); }
        return Response.json({ found: f || null });
      }
      case "deliver": { const l = (await this.storage.get(key(b.to))) || []; l.push(b.m); await this.storage.put(key(b.to), l.slice(-200)); return Response.json({ ok: true }); }
      case "drain": { const l = (await this.storage.get(key(b.name))) || []; if (l.length) await this.storage.put(key(b.name), []); return Response.json(l); }
    }
    return Response.json({ error: "unknown op " + b.op }, { status: 400 });
  }
}
const fmtAgent = (l) => l.map((m) => m.from === "user" ? "[" + m.at + "] the user, to you (chat " + m.chatId + ", msg " + m.messageId + "): " + m.text : "[" + m.at + "] agent " + m.from + ": " + m.text).join("\n");
async function addressed(env, body) {
  const m = /^@?([\p{L}\p{N}_-]{1,32})[\s,:]+([\s\S]+)$/u.exec(body.trim());
  if (!m) return null;
  const r = await registry(env);
  const found = Object.keys(r.agents).find((k) => same(k, m[1]));
  return found && !(r.main && same(r.main, found)) ? [found, m[2].trim()] : null;
}
async function watching(env) { return (await env.KV.get("watch")) !== "off"; }

async function command(env, msg, body) {
  const c = (/^\/([a-z]+)(@\w+)?\b/i.exec(body) || [])[1];
  if (!c) return false;
  const arg = body.replace(/^\/[a-z]+(@\w+)?/i, "").trim();
  const say = (t) => tg(env, "sendMessage", { chat_id: msg.chat.id, text: t });
  switch (c.toLowerCase()) {
    case "agents": await say(await describeAgents(env)); return true;
    case "watch": {
      const on = !/off|0|no|ні/i.test(arg);
      await env.KV.put("watch", on ? "on" : "off");
      await say(on ? "You'll see what the agents tell each other." : "Agent-to-agent messages are hidden now. /watch on shows them again.");
      return true;
    }
    case "main": {
      if (!arg) { await say(await describeAgents(env)); return true; }
      const found = await setMain(env, arg);
      if (found) await deliver(env, found, { from: "user", text: "[You are the main agent now: the user's Telegram messages come to you.]", at: new Date().toISOString() });
      await say(found ? "The main agent is now " + found + ": your messages go to it." : "No agent called " + arg + ". /agents shows who has connected.");
      return true;
    }
    case "forget": {
      const found = await forgetAgent(env, arg);
      await say(found ? "Forgot " + found + "." : "Usage: /forget <name> (see /agents).");
      return true;
    }
  }
  return false;
}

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
    if (!u.edited_message && (await command(env, msg, body.trim()).catch(() => false))) continue;
    const to = u.edited_message ? null : await addressed(env, body).catch(() => null);
    if (to) {
      await deliver(env, to[0], { from: "user", text: to[1], at: new Date(msg.date * 1000).toISOString(), chatId: msg.chat.id, messageId: msg.message_id });
      continue;
    }
    const file = msg.document || (msg.photo && msg.photo[msg.photo.length - 1]) || msg.video || msg.voice || msg.audio;
    if (file) body += (body ? "\n" : "") + "[The user sent a file (" + (file.file_name || "file") + ", " + (file.file_size || "?") + " bytes, file_id " + file.file_id + "); this mirror has no sandbox to save it in.]";
    const m = { id: msg.message_id, chat: msg.chat.id, from: from.id, user: from.username || from.first_name || from.id,
      date: new Date(msg.date * 1000).toISOString(), text: (u.edited_message ? "(edited msg " + msg.message_id + ") " : "") + body };
    out.push(line(m));
    recent.push(m);
    await env.KV.put("last", JSON.stringify({ chat: m.chat, id: m.id }));
  }
  await env.KV.put("recent", JSON.stringify(recent.slice(-50)));
  // Show "typing…" right away: the agent is about to work on what it just read.
  const lastMsg = recent[recent.length - 1];
  if (out.length && lastMsg) await typing(env, lastMsg.chat);
  return out.length ? out.join("\n") : "No new Telegram messages.";
}

async function defaultChat(env, chat) {
  if (chat) return chat;
  const last = await kvJson(env, "last", null);
  return (last && last.chat) || allowed(env)[0];
}

async function typing(env, chat) {
  if (chat) await tg(env, "sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {});
}

/** Never let the server's own secrets reach Telegram, whatever the agent writes. */
function redact(env, s) {
  let out = String(s);
  for (const v of [env.MCP_AUTH_TOKEN, env.TELEGRAM_BOT_TOKEN]) if (v && v.length >= 6) out = out.split(v).join("[redacted]");
  return out;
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

async function callTool(env, name, args, agent = DEFAULT_AGENT) {
  args = args || {};
  const main = await isMain(env, agent);
  switch (name) {
    case "telegram_read": {
      await touch(env, agent);
      if (!main) {
        // Sub-agents listen by default (wait 50 unless told otherwise), so they stay on the line.
        const until = Date.now() + Math.max(0, Math.min(50, Math.floor(args.wait === undefined ? 50 : args.wait))) * 1000;
        for (;;) {
          const got = await drain(env, agent);
          if (got.length) return text(fmtAgent(got));
          if (Date.now() >= until) return text("No new messages for " + agent + " yet. You are a sub-agent: tasks come from the main agent (agent_send), and the user may write to you by name. Don't end your turn: call telegram_read with wait: 50 again right away.");
          await new Promise((ok) => setTimeout(ok, 4000));
        }
      }
      const mine = await drain(env, agent);
      const tgText = await readTelegram(env, mine.length ? { ...args, wait: 0 } : args);
      const parts = [tgText === "No new Telegram messages." && mine.length ? "" : tgText, mine.length ? fmtAgent(mine) : ""].filter(Boolean);
      return text(parts.join("\n"));
    }
    case "agent_send": {
      const r = await touch(env, agent);
      const to = String(args.to || "").trim(); const body = String(args.text || "").trim();
      if (!to || !body) return text("to and text are required", true);
      const isMainAgent = !r.main || same(r.main, agent);
      if (!isMainAgent && !same(to, "main") && !same(to, r.main)) return text("You are a sub-agent: you can only write to the main agent (to: \"main\").", true);
      const targets = same(to, "all") ? Object.keys(r.agents).filter((n) => !same(n, agent)) : same(to, "main") ? (r.main ? [r.main] : []) : Object.keys(r.agents).filter((n) => same(n, to));
      if (!targets.length) return text("No agent \"" + to + "\". agents_list shows who has connected.", true);
      for (const t of targets) await deliver(env, t, { from: agent, text: body, at: new Date().toISOString() });
      const owner = allowed(env)[0];
      if (owner && (await watching(env))) await tg(env, "sendMessage", { chat_id: owner, text: redact(env, "💬 " + agent + " → " + targets.join(", ") + ": " + (body.length > 1500 ? body.slice(0, 1499) + "…" : body)) }).catch(() => {});
      return text("Sent to " + targets.join(", ") + ".");
    }
    case "agents_list": {
      await touch(env, agent);
      return text("You are " + agent + ((await isMain(env, agent)) ? " (main)" : " (sub-agent)") + ".\n" + (await describeAgents(env)));
    }
    case "telegram_send": {
      const chat = await defaultChat(env, args.chat_id);
      if (!chat) return text("No chat yet: the user hasn't written, and TELEGRAM_ALLOWED_USERS is empty.", true);
      const parts = chunks(redact(env, (main ? "" : "[" + agent + "] ") + String(args.text)));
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

async function rpc(env, msg, agent = DEFAULT_AGENT) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    return ok({ protocolVersion: (params && params.protocolVersion) || "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "devspace-claw-cf", version: "1.0.0" },
      instructions: "Cloudflare mirror of devspace-claw-vercel: Telegram + memory only (no sandbox). Call memory_read first.\n\n" + (await team(env, agent)) });
  }
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    try { return ok(await callTool(env, params.name, params.arguments, agent)); }
    catch (e) { return ok(text(String(e && e.message || e), true)); }
  }
  if (id === undefined) return null; // a notification
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
}

async function team(env, agent) {
  const main = (await touch(env, agent), await isMain(env, agent));
  return "Several agents can share this bot. You are \"" + agent + "\" (?agent=<name> in your MCP URL)" + (main
    ? ", the main agent: the user's messages come to you, and you give sub-agents work with agent_send (to: a name or \"all\")."
    : ", a sub-agent: you work for the main agent; report back with agent_send (to: \"main\"), the user sees it. The user can also write to you by name (\"" + agent + ", ...\"): answer with telegram_send, signed [" + agent + "]. Stay connected the whole time: loop on telegram_read with wait: 50 and never end your turn on your own.") + " The user picks the main agent in Telegram with /main <name>.";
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
    if (url.pathname === "/agents" && req.method === "POST") {
      // The team, for the Vercel edition: {op: registry|touch|setMain|forget|deliver|drain, ...}.
      if (!authorized(req, env)) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json(await hubCall(env, await req.json()));
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!authorized(req, env)) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (req.method === "GET") return new Response("Use POST (JSON-RPC).", { status: 405 });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    let body;
    try { body = await req.json(); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 }); }
    const batch = Array.isArray(body);
    const agent = agentName(req);
    const results = (await Promise.all((batch ? body : [body]).map((m) => rpc(env, m, agent)))).filter(Boolean);
    if (!results.length) return new Response(null, { status: 202 });
    return Response.json(batch ? results : results[0], { headers: { "mcp-session-id": req.headers.get("mcp-session-id") || crypto.randomUUID() } });
  },
};
