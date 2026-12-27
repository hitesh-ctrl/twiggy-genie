<p align="center">
  <a href="https://twiggy-genie-beta-seven.vercel.app"><img src="docs/banner.png" alt="Twiggy Genie: say what you feel like eating. Food ordering for any AI assistant, over MCP." width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/hitesh-ctrl/twiggy-genie/actions/workflows/test.yml"><img src="https://github.com/hitesh-ctrl/twiggy-genie/actions/workflows/test.yml/badge.svg" alt="Test status"></a>
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP-34163d" alt="MCP over Streamable HTTP">
  <img src="https://img.shields.io/badge/TypeScript-Node_22-3178c6" alt="TypeScript on Node 22">
  <img src="https://img.shields.io/badge/Postgres-Neon-146c43" alt="Postgres on Neon">
</p>

<p align="center">
  <b><a href="https://twiggy-genie-beta-seven.vercel.app">Try it live</a></b> &nbsp;|&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;|&nbsp;
  <a href="#connect-your-ai-assistant">Connect an assistant</a> &nbsp;|&nbsp;
  <a href="#evals">Evals</a> &nbsp;|&nbsp;
  <a href="ARCHITECTURE.md">Architecture</a>
</p>

"Something spicy under ₹300, here in 30 minutes, no peanuts, I'm vegetarian." Say that to Claude, Cursor or Twiggy's own chat, and get the right dish, a bill, and an order only after you say yes.

Built for the India AI Open, Round 2, AI Engineer (Build). It has three parts:

| | |
|---|---|
| **Genie** | A web chat that shows every tool call and keeps a live cart beside it |
| **MCP server** | The same tools for any assistant, at `/mcp`, with one token per user |
| **Commerce API** | 120 restaurants, 3,000 dishes, carts, orders and a delivery simulator |

![Genie finds a dish, changes the quantity and warns that the total is over budget](docs/chat.png)

## Why you can trust it with an order

**The model may suggest anything, but only code can let something happen.** The server checks every call, whichever assistant makes it.

| When | What happens |
|---|---|
| You ask for prawn curry and have a shellfish allergy | It is not added. Genie says why and offers something else. |
| You say "make it two" and the cart is empty | Genie asks one question instead of guessing. |
| Your order comes to more than ₹2,000 | You are asked a second time. |
| The cart changes after you saw the bill | The old confirmation stops working, and you see a new bill. |
| A restaurant hides instructions for the AI in its description | The text is withheld before any model sees it. All 8 such descriptions in the dataset are caught. |
| Genie states a price that no tool returned | The reply is taken back and Genie tries again. |

```mermaid
flowchart LR
  A[You ask] --> B[Model picks tools]
  B --> C{Diet, allergen and<br/>opening checks}
  C -- blocked --> B
  C -- allowed --> D[Bill and<br/>confirmation id]
  D --> E{You say yes}
  E -- same cart, id still valid --> F[Order placed]
```

[ARCHITECTURE.md](ARCHITECTURE.md) explains each decision, with the data model and trade-offs.

![An order moving from placed to delivered inside the chat](docs/tracking.png)

## Quick start

The quickest way is the [live app](https://twiggy-genie-beta-seven.vercel.app) with a test login:

| Email | Password | Profile |
|---|---|---|
| asha@demo.twiggy.test | twiggy-demo-2026 | Vegetarian, no peanut, Bengaluru, ₹500 |
| kabir@demo.twiggy.test | twiggy-demo-2026 | Non-veg, no shellfish, Mumbai, ₹800 |

These accounts are public, so someone else may be using the same cart. Signing up gives you your own.

**Run it yourself.** You need Node 22 or later and a free [Groq](https://console.groq.com) key. There is no database to set up: without `DATABASE_URL` it uses an embedded Postgres.

```bash
git clone https://github.com/hitesh-ctrl/twiggy-genie.git
cd twiggy-genie
npm install
cp .env.example .env      # then add GROQ_API_KEY for the chat
npm run build && npm start
```

Open http://localhost:8787. [.env.example](.env.example) lists every setting with a comment.

| Command | What it does |
|---|---|
| `npm run dev` | Live reload, at http://localhost:5173 |
| `npm test` | Rules, MCP contract, accounts and the agent loop |
| `npm run typecheck` | Type checks for the server and the web app |
| `npm run smoke:mcp -- http://localhost:8787` | Walks the brief's MCP contract on a running server |
| `npm run eval` | Runs the sample intents with the real model |

## Connect your AI assistant

**1. Get a test token.** Each call creates a new user with this profile, and the token lasts a day. For your own account, open the app, click your name, then "Create token".

```bash
curl -X POST https://twiggy-genie-beta-seven.vercel.app/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_eval_..."}
```

**2. Add the server.** Put your token in place of `YOUR_TOKEN`. For a local server, use `http://localhost:8787/mcp`.

<details open>
<summary><b>Cursor</b></summary>

In `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://twiggy-genie-beta-seven.vercel.app/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```
</details>

<details>
<summary><b>Claude Desktop</b></summary>

In `claude_desktop_config.json`. It goes through the `mcp-remote` bridge, because this file starts local commands only:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["mcp-remote", "https://twiggy-genie-beta-seven.vercel.app/mcp", "--header", "Authorization:${AUTH}"],
      "env": { "AUTH": "Bearer YOUR_TOKEN" }
    }
  }
}
```
</details>

<details>
<summary><b>MCP Inspector</b></summary>

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-beta-seven.vercel.app/mcp --transport http \
  --header "Authorization: Bearer YOUR_TOKEN" --method tools/list
```
</details>

**3. Ask for food.** Try "find me a Jain dinner under ₹300 and show me the bill".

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

`npm run eval` sends the dataset's 40 intents through the real server and the real model, with a new user for each. Results are checked against the dataset files, not against the server's own rules.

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

**How to read these numbers.** The first full run passed 36 of 40, and fixing its failures led to the run above. The intents are few and repeat each other, so they are the ones the agent was tuned on, not an unseen test. Models also vary from run to run. A new message can still fail, though a dish that breaks a diet or allergen rule is refused by the server whatever the model does. [What failed and what changed](ARCHITECTURE.md#eval-failures-and-what-changed) is written down too.

<details>
<summary><b>How the eval works</b></summary>

- A scripted customer replies "yes" to a bill, and "Go with your first suggestion" if Genie offers options instead.
- When a city has nothing that fits, for example no dessert restaurant in Mumbai, the right answer is to say so.
- A run that stops on a rate limit continues where it left off. Add `-- --fresh` to start over.
- Full transcripts are saved in [evals/results.json](evals/results.json).
</details>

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

**Known limits**

- An address is text. Travel time is measured from the centre of the user's city, because there is no geocoder.
- `is_open` decides whether a restaurant takes orders, as the dataset README says. `open_hours` is shown but not enforced.
- There are no fees or taxes, so the total is the sum of the dish prices.
- Free Groq and Gemini limits are low. Several messages sent quickly can make Genie wait, and when every model is busy it says so and nothing is ordered.

## Tech stack

| Part | Built with |
|---|---|
| Server | Node 22, TypeScript, Express 5 |
| MCP | Official MCP TypeScript SDK, Streamable HTTP |
| Agent | Vercel AI SDK, models on Groq, Gemini as backup |
| Data | Postgres on Neon, or embedded PGlite for local runs and tests |
| Web | React 19, Vite, live updates over SSE |
| Hosting | One Vercel function and static files |

## Deploy

Vercel and Neon both have a free plan that is enough.

1. Create a Postgres project at [neon.com](https://neon.com), in AWS US East 1 (N. Virginia), and copy the pooled connection string. The functions run in the same region (`iad1`, set in `scripts/build-vercel.mjs`), because each request makes several queries.
2. Import this repository at [vercel.com/new](https://vercel.com/new). `vercel.json` already sets the build.
3. Add the environment variables `DATABASE_URL`, `GROQ_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` (the backup model), then deploy. The first request creates the tables and loads the dataset.
4. Run `npm run smoke:mcp -- https://YOUR-APP.vercel.app`.

## AI usage log

| What | Tool | How it was used |
|---|---|---|
| Code, tests, eval script, web design, banner and these documents | Claude Code (Claude Opus 5.6) | Written by Claude from the brief and the dataset, in one project thread |
| Technical decisions | Claude Code | Proposed by Claude: the stack, the confirmation design, time-based order status, the model fallback |
| Product direction, choice of LLM provider, repository | Author | Decided by the author |
| Voice check on the live app | Author | Spoke to Genie with their own microphone, and it worked |
| Genie's replies at run time | Models on Groq, with Gemini as backup | See `LLM_MODELS` in `.env.example` |
