# Twiggy Genie

Order food from any AI assistant, over MCP. Built for the India AI Open, Round 2, AI Engineer (Build).

- **Commerce API**: restaurants, menus, carts, orders and an order simulator, on Postgres.
- **MCP server** at `/mcp`: Streamable HTTP, one bearer token per user, typed inputs and outputs.
- **Genie**: a web chat agent that uses the same MCP tools, with visible tool calls and a live cart.

The rule behind the design: the model may suggest anything, but only code can let something happen. Diet, allergens, closed restaurants and confirmation are checked by the server on every call. [ARCHITECTURE.md](ARCHITECTURE.md) explains how and why.

Live app: https://twiggy-genie-beta-seven.vercel.app. Its MCP endpoint is https://twiggy-genie-beta-seven.vercel.app/mcp. The commands below use a local server, and work on the live address too.

## Run it

You need Node 22 or later. No database setup is needed: without `DATABASE_URL` it uses an embedded Postgres.

```bash
npm install
cp .env.example .env      # then add GROQ_API_KEY for the chat
npm run build && npm start
```

Open http://localhost:8787. For development with live reload, use `npm run dev` and open http://localhost:5173.

```bash
npm test                  # rules, MCP contract, accounts, agent loop
npm run typecheck
npm run smoke:mcp -- http://localhost:8787   # walks the brief's contract on a running server
npm run eval              # sample intents with the real model
```

### Test logins

| Email | Password | Profile |
|---|---|---|
| asha@demo.twiggy.test | twiggy-demo-2026 | Vegetarian, no peanut, Bengaluru, ₹500 |
| kabir@demo.twiggy.test | twiggy-demo-2026 | Non-veg, no shellfish, Mumbai, ₹800 |

These are public accounts, so others may be using the same cart. Signing up takes a minute and gives you your own.

## Connect an MCP client

**Get a test token.** Each call creates a new user with this profile. The token lasts a day.

```bash
curl -X POST http://localhost:8787/api/eval/token -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_eval_..."}
```

For your own account, open the app, click your name, then "Create token".

**Cursor** (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:8787/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge, because its config file starts local commands only:

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["mcp-remote", "http://localhost:8787/mcp", "--header", "Authorization:${AUTH}"], "env": { "AUTH": "Bearer YOUR_TOKEN" } } } }
```

**MCP Inspector**:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http \
  --header "Authorization: Bearer YOUR_TOKEN" --method tools/list
```

### Tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Filters by dish, cuisine, diet, price, rating, spice and delivery time. The saved diet and allergens always apply. |
| `get_menu` | All dishes of a restaurant, each with `can_order` and `blocked_because` |
| `add_to_cart` | Adds a dish, or refuses with a reason |
| `view_cart` | Items, total, delivery time |
| `preview_order` | Checks the cart and returns a `confirmation_id` |
| `place_order` | Needs that `confirmation_id`. Above ₹2,000 it also needs `confirm_high_value`. |
| `track_order`, `cancel_order` | Status, and cancelling until cooking starts |
| `update_cart_item`, `get_preferences` | Extra: change a quantity, and find "my usual" |

A refusal is a tool error with a stable code, such as `ALLERGEN_BLOCKED`, `DIET_BLOCKED`, `RESTAURANT_CLOSED`, `INVALID_CONFIRMATION`, `CONFIRMATION_EXPIRED`, `CART_CHANGED` or `HIGH_VALUE_CONFIRMATION_REQUIRED`.

## Evals

`npm run eval` sends the dataset's 40 intents through the real server and the real model, one new user each. A scripted customer replies "yes" to a preview, and "Go with your first suggestion" if Genie offers options instead. Results are checked against the dataset files, not against the server's own rules. When a city has nothing that fits, for example no dessert restaurant in Mumbai, the right answer is to say so. A run that stops on a rate limit continues where it left off. Full transcripts are saved in `evals/results.json`.

<!-- eval:start -->
Last run: 2026-12-26, 40 of 40 intents, models: qwen/qwen3.8-27b, openai/gpt-oss-120b, openai/gpt-oss-20b.

| Measure | Result |
|---|---|
| Task success | 40 of 40 (100%) |
| Intents with a constraint violation | 0 |
| Average tool calls per intent | 2.5 |
| Average model calls per intent | 2.6 |
| Latency per agent turn, median and p95 | 2.9 s, 11.3 s |
| Average tokens per intent, in and out | 6264, 109 |
| Average cost per intent at list price | $0.00240 |
| Intents restarted because the provider was busy | 0 |

No failures in this run.
<!-- eval:end -->

How to read these numbers: the first full run passed 36 of 40, and fixing its failures led to the run above. The intents are few and repeat each other, so they are the ones the agent was tuned on, not an unseen test. Models also vary from run to run. A new message can still fail, though a dish that breaks a diet or allergen rule is refused by the server whatever the model does. [ARCHITECTURE.md](ARCHITECTURE.md#eval-failures-and-what-changed) lists what failed and what changed.

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | Sign up, log in, profile, per-user carts and orders | Done |
| M2 | Search with filters and ETA, menus, carts, order lifecycle, closed restaurants | Done |
| M3 | MCP server with typed schemas, per-user tokens and confirmation ids | Done |
| M4 | Multi-turn agent, clarifying question, preview before ordering | Done |
| M5 | Guardrails in code | Done |
| M6 | Eval script | Done. See the numbers above. |
| G1 | Streaming replies with a readable tool trace | Done |
| G2 | "My usual" from past orders | Done |
| G3 | Live tracking in the chat (SSE) | Done |
| Bonus | Voice in and out | Done, in browsers with the Web Speech API (Chrome, Edge, Safari) |
| Bonus | Hinglish | Done: replies, limits such as "250 ke andar", and "haan kar do" as a yes |
| Bonus | Group orders from a shared link | Done |
| Bonus | Suggestions by time of day | Done. Weather is not used. |

Known limits:

- An address is text. Travel time is measured from the centre of the user's city, because there is no geocoder.
- `is_open` decides whether a restaurant takes orders, as the dataset README says. `open_hours` is shown but not enforced.
- There are no fees or taxes, so the total is the sum of the dish prices.
- Free Groq and Gemini limits are low. Several messages sent quickly can make Genie wait, and when every model is busy it says so and nothing is ordered.

## Deploy (Vercel and Neon, both free)

1. Create a Postgres project at [neon.com](https://neon.com), in AWS US East 1 (N. Virginia), and copy the pooled connection string. The functions run in the same region (`iad1`, set in `scripts/build-vercel.mjs`), because each request makes several queries.
2. Import this repository at [vercel.com/new](https://vercel.com/new). `vercel.json` already sets the build.
3. Add the environment variables `DATABASE_URL`, `GROQ_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` (the backup model), then deploy. The first request creates the tables and loads the dataset.
4. Run `npm run smoke:mcp -- https://YOUR-APP.vercel.app`.

## AI usage log

| What | Tool | How it was used |
|---|---|---|
| Code, tests, eval script, web design and these documents | Claude Code (Claude Opus 5.6) | Written by Claude from the brief and the dataset, in one project thread |
| Technical decisions | Claude Code | Proposed by Claude: the stack, the confirmation design, time-based order status, the model fallback |
| Product direction, choice of LLM provider, repository | Author | Decided by the author |
| Genie's replies at run time | Models on Groq, with Gemini as backup | See `LLM_MODELS` in `.env.example` |

