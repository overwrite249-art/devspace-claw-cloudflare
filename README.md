# devspace-claw-cloudflare

The Cloudflare Worker edition of devspace-claw: the Telegram bridge and long-term memory as an MCP server, in one file (`worker.js`, no build step). It's the spare for [devspace-claw-vercel](https://github.com/overwrite249-art/devspace-claw-vercel) when Vercel is down or out of quota. The third edition, [devspace-claw](https://github.com/overwrite249-art/devspace-claw), is the Go one for your own PC; the three are kept in sync.

- MCP (streamable HTTP, JSON responses) at `https://devspace-claw-cf.<your-subdomain>.workers.dev/mcp`, with `Authorization: Bearer <MCP_AUTH_TOKEN>` (or `?key=`).
- Tools: `telegram_read` (`wait` up to 50 s, `recent: N` replays), `telegram_send` (`reply_to`, long texts split), `telegram_react`, `memory_read` (`query` / `tag` / `limit`, pinned first), `memory_save` (`id` updates), `agent_send`, `agents_list`, `status`.
- Several agents: each names itself with `?agent=<name>` in its MCP URL (default `claw`); the first is the main agent. Only the main agent reads Telegram; it hands out work (`agent_send`, `to`: a name or `all`) and sub-agents report back (`to: "main"`). You see those messages in Telegram (`💬 claw → fable: …`, `/watch off` hides them), and `fable, …` writes to one agent, which answers signed `[fable]`. Sub-agents are told to stay connected (their `telegram_read` waits 50 s by default). In Telegram: `/agents`, `/main <name>`, `/watch on|off`, `/forget <name>`.
- One team for both servers: `POST /agents` (same bearer token) exposes the team (`{op: registry|touch|setMain|forget|deliver|drain}`); the Vercel edition uses it when its `AGENTS_URL` / `AGENTS_TOKEN` are set, so agents on Vercel and here see each other.
- Strangers get "Not for you" with their user id; only `TELEGRAM_ALLOWED_USERS` reach the agent.
- No sandbox: files the user sends are reported with their `file_id` only. A real computer here needs Workers Paid and Cloudflare Sandbox.
- One bot has one reader: while an agent reads Telegram through this Worker, the Vercel bridge doesn't see those messages, and the other way round. Use one at a time.

## Setup

1. Create a KV namespace and bind it as `KV` (memory, the getUpdates offset, the last 50 messages), and a Durable Object namespace `HUB` for the class `AgentHub` (migration `new_sqlite_classes: ["AgentHub"]`): the team of agents and their inboxes.
2. Var `TELEGRAM_ALLOWED_USERS` (comma-separated Telegram user ids). Secrets `TELEGRAM_BOT_TOKEN` and `MCP_AUTH_TOKEN` (any long random string; the agent's MCP client sends it).
3. Upload `worker.js` as an ES module (`main_module: worker.js`, compatibility date 2026-12-01) and enable its workers.dev route. With wrangler: `wrangler deploy` (see `wrangler.toml`), then `wrangler secret put TELEGRAM_BOT_TOKEN` and `wrangler secret put MCP_AUTH_TOKEN`.
4. Optional: copy the memories from the Vercel edition once (`memory_read limit:200` there, into the KV key `memories` as `[{id, text, tags, pinned, date}]`).
5. Add `https://…/mcp` with the bearer token as a custom MCP server in your agent.

## Check

`npm test` runs `worker.check.mjs`: fake KV and Bot API, no network.

MIT licensed.
