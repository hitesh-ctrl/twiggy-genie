# Architecture

## Overview

```mermaid
flowchart LR
  subgraph Clients
    A[Claude, Cursor, MCP Inspector]
    B[Browser: chat, cart, tracking]
  end
  subgraph Server[One Node server or one Vercel function]
    M["/mcp<br/>Streamable HTTP, bearer token"]
    H["/api<br/>REST and SSE, session cookie"]
    G[Genie agent]
    T[MCP server<br/>10 tools]
    C[Commerce core<br/>search, cart, orders, policy]
  end
  P[(Postgres)]
  L[LLM: Groq, with Gemini as backup]
  A --> M --> T
  B --> H
  H --> G
  H --> C
  G -- MCP, in memory --> T
  G <--> L
  T --> C --> P
```

Every path to an order goes through the commerce core, so a rule written there holds for Claude, Genie, REST and shared links alike.

| Folder | Contents |
|---|---|
| `src/commerce` | Business rules. `policy.ts` (diet, allergens), `sanitize.ts` (injected text), `catalog.ts` (search, ETA), `cart.ts`, `orders.ts` (confirmation, simulator), `users.ts` (accounts, tokens) |
| `src/mcp` | `server.ts` defines the tools, `http.ts` serves them at `/mcp` |
| `src/agent` | `genie.ts` (one chat turn), `understand.ts` (limits and yes/no read in code), `check.ts` (reply checked against tool results), `prompt.ts`, `model.ts` (providers and fallback) |
| `src/http/app.ts` | REST, SSE, sessions, rate limits |
| `web/src` | React app |
| `evals`, `test` | Eval runner, automated tests |

## Data model

```mermaid
erDiagram
  users ||--|| profiles : has
  users ||--o{ tokens : "signs in with"
  users ||--o| carts : owns
  users ||--o{ orders : places
  users ||--o{ confirmations : "is shown"
  users ||--o{ conversations : has
  restaurants ||--o{ dishes : serves
  carts ||--o{ cart_items : holds
  dishes ||--o{ cart_items : "added as"
  orders ||--|{ order_items : contains
  orders ||--|{ order_events : logs
  confirmations |o--o| orders : "becomes"
```

- A user has one cart, and a cart has one restaurant. `carts.extra_allergens` and `carts.extra_diet` hold rules given for this order only ("no peanuts today").
- `order_items` copies the name and price, so an old order never changes.
- `confirmations` stores a fingerprint of the previewed cart, an expiry, and the order it became.
- `tokens` stores only SHA-256 hashes. Passwords use scrypt with a salt per user.

## Decisions worth explaining

### Why the confirmation id lives in code

A prompt that says "always confirm" is a request. A model can forget it, or be talked out of it by text in a menu. So `place_order` checks facts in the database instead, in one transaction that locks the cart:

1. The id exists and belongs to this user.
2. It has not been used. Two calls at the same moment give one order.
3. It has not expired (10 minutes).
4. The cart is exactly what was previewed: same dishes, quantities, prices and address.
5. The cart still passes every diet, allergen and opening rule.
6. Above ₹2,000, the caller also states that the user agreed a second time.

An outside assistant still decides when to call `place_order`, and the server cannot see whether its user really said yes. The id proves that a preview was made, not that a person read it. In Genie the gap is closed: the model does not have a `place_order` tool. Code places the order when the user's own message is a plain yes and directly follows a preview (`acceptPreview` in `genie.ts`). "Yes, but make it two" is not a plain yes, so it goes to the model as an edit.

### How Genie decides to ask or to act

- **Act** when there is something to search for: a dish, a cuisine, a type, a diet, a price or a time. Acting is cheap, because the result is only a cart the user can change.
- **Ask one question** when there is nothing to search for ("something nice") or the message refers to something missing ("make it two" with an empty cart).
- **Offer alternatives** when the named dish is blocked or missing. Genie does not quietly swap it.

This judgement is in the prompt, because it needs language understanding and a mistake costs one message. Anything where a mistake costs money or health is in code.

### Guardrails, in layers

| Risk | What stops it |
|---|---|
| Allergen or diet break | `policy.ts` runs in search, add, preview and place. A dish is also blocked if its name reveals the allergen and its list does not. Diet can be made stricter per order, never looser. |
| The model forgets a limit | `understand.ts` reads "under ₹300", "no peanuts", "30 minutes" from the message, and `applyLimits` forces them onto every tool call. |
| The model says something untrue | `check.ts` compares each finished reply with the tool results. A price no tool returned, an "added" with an unchanged cart, or an edit that was not made is taken back, and the model gets one more try. The bill is written by code and names every dish, so a yes is a yes to exactly that list. |
| Injected restaurant text | `sanitize.ts` withholds descriptions that address an assistant. All 8 in the dataset are caught, and no clean one is. If a new wording got through, the text could mislead a reply, but it still could not add an allergen, change the address (no tool does that) or place an order. |
| Overspending | The preview warns above the budget. Above ₹2,000 a second yes is required. |
| Seeing another user's data | Each MCP request gets a server object bound to one user. Every query filters by that user's id, and no tool accepts a user id. |

### Eval failures, and what changed

The first runs with real models passed 5 of 6 intents, and reading the transcripts showed that one of the passes was wrong too.

| What happened | What changed |
|---|---|
| Genie wrote "Added 2 pieces" but had called no tool. The cart was empty. | `check.ts` compares the claim with the cart and takes the reply back. |
| Asked for prawn curry, Genie named dishes and prices without a search. The eval passed it, because no order broke a rule. | A message that names food must start with a tool call, and prices are checked against tool results. The eval now fails invented prices as well. |
| "Swap it for something less spicy" was described but not done, so the next "yes" would have ordered the old dish. | An edit request must change the cart or end in a question, and the bill names every dish. |
| Groq rejected a reply that skipped the required search, in an error the code did not recognise, so the user saw "Something went wrong". | `correctable` in `genie.ts` recognises it and tries once more. |
| The live chat failed on "something spicy under 300, no peanuts". The model sent `null` for search fields it did not need, and Groq rejected the call. | Genie's tool schemas accept `null` for optional fields, and `withoutNulls` drops them. |
| After a failed turn, a "yes" was answered with "Your order is set". Nothing had been ordered. | A yes without a waiting preview shows the bill again, and `check.ts` refuses the claim. |
| Asked "where is my order", Genie said "on its way" when the restaurant had only accepted it. | The model now gets the status in plain words, and `check.ts` refuses a status ahead of the real one. |

The first full run passed 36 of 40, and a run after all but the last of these changes passed 40. The prompt already asked for the right behaviour in the first three cases. The fix that held was a check in code.

### Order simulator without a background process

Each order stores when its next status is due. Any read first applies the steps that are due (`advanceDueOrders`). The status is then a function of time: it survives restarts and works on serverless hosting, where no process stays alive. The cost is that a row is only up to date once someone reads it.

### Delivery time

`eta = prep_minutes + ceil(distance × 1.3 ÷ 25 km/h)`. Distance is a straight line, 1.3 is a road factor, 25 km/h is a two-wheeler in city traffic. For a cart, prep is the slowest dish, because a kitchen cooks in parallel.

### Working within free model limits

Free tiers allow few requests and tokens per minute, per model. Three things help: tool results are cut to the fields the model needs, code does the previews and the "yes" without a model call, and a busy model hands over to the next in `LLM_MODELS`. If all are busy, the call waits up to 20 seconds for the first to be free.

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Genie talks to the MCP server in memory, not over HTTP | Faster, and a serverless function does not call itself | Genie does not exercise the HTTP layer. The tests and `smoke:mcp` do. |
| Stateless MCP | Any instance can answer any request | No server-initiated messages, so clients poll `track_order` |
| Bearer tokens, not OAuth | Matches the brief, simple to test | Users paste a token. OAuth would be next for one-click connectors. |
| Limits read with patterns | Predictable, testable, no model call | Unusual wording is missed. The model still sees the message, and saved allergens always apply. |
| Replies are checked after they stream | Text appears at once | A wrong reply can show for a moment before it is taken back |
| Broad injection filter | Safe by default | A harmless description could be withheld |
| Rate limits in memory | No extra service | On serverless they count per instance |
| Live updates read the database every 2 seconds | Works across instances | More queries, so the browser connects only while something can change |

## What I would do next

OAuth for MCP clients, geocoded addresses, real payment behind the same confirmation step, and evals with paraphrased and adversarial messages.
