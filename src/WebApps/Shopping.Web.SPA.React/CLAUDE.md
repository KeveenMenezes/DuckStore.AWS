# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## About this project

React/Next.js 16 SPA for DuckStore — a rubber duck e-commerce store with code challenges. This is the primary frontend (ADR-0006) and is slated to move into its own git repo linked back as a submodule. Uses the App Router, React 19, TypeScript (strict), Tailwind CSS v4, and shadcn/ui.

Package manager is **pnpm**. The full system (DynamoDB Local, Lambda emulator, etc.) is started from the Aspire AppHost one level up.

## Commands

```bash
pnpm dev          # Start Next.js dev server (http://localhost:3000)
pnpm build        # Production build
pnpm lint         # ESLint
```

`next` and `@opennextjs/aws` are upgraded together: OpenNext reimplements Next's cache internals, and a mismatch silently freezes every ISR page (issue #218, ADR-0020). `pnpm test` includes `lib/opennext-compat.test.ts`, which checks the peer range.

TypeScript build errors are intentionally suppressed in `next.config.mjs` (`ignoreBuildErrors: true`) — use `tsc --noEmit` to check types separately.

## Architecture

### Feature-sliced design

Code is organized by feature slice, not by layer:

```
features/
  auth/          components, context, hooks, services, types
  cart/          components, context, hooks, types
  challenges/    components, context, hooks, services, types
  checkout/      components, hooks, services, types
  points/        components, hooks, services, types
  products/      components, hooks, services, types
  reviews/       components, services, types
  theme/         context, hooks, types
shared/
  constants/     routes.ts, storage-keys.ts
  layout/        header, footer, hero-section, providers, user-dropdown
  lib/           format.ts, id.ts, storage.ts
api/             GraphQL client used by client components and Server Components alike
  index.ts               pre-built `gql` instance (endpoint + auth resolved once)
  graphql-client.ts       pure fetch wrapper, `createGqlClient({ endpoint, getToken })`
  endpoint-resolver.ts    picks the GraphQL endpoint for the current runtime context
  auth-provider.ts        resolves the Cognito Access Token server-side (cookie)
  queries/, mutations/, fragments/   one file per operation/entity
components/ui/   shadcn/ui primitives — do not modify these manually
app/             Next.js routes (page.tsx per route) + Route Handlers under app/api/
graphql/         types.ts only — the TS mirror of the shared schema (schema.graphql and
                 the AppSync resolvers live at the monorepo root `graphql/`, ADR-0033)
```

Path alias `@/*` maps to the project root.

### GraphQL layer

The browser and Server Components never talk to AppSync or DynamoDB directly — they always call the `gql` client from `api/index.ts`, which POSTs to a single endpoint resolved by `api/endpoint-resolver.ts`:

- Client-side (browser): relative `/api/graphql`.
- Server-side (RSC/SSG/ISR): absolute `${NEXT_PUBLIC_SITE_URL}/api/graphql` (Node `fetch` needs an absolute URL).
- Escape hatch: if `NEXT_PUBLIC_APPSYNC_URL` is set, the browser calls AppSync directly instead — not used in the deployed config today (see `[[project-appsync-security]]`, which keeps AppSync env vars server-only).

`app/api/graphql/route.ts` is the Next.js Route Handler backing that endpoint. It branches on `GRAPHQL_BACKEND` between two implementations in the same folder:

- `local.ts` (`GRAPHQL_BACKEND=local`, dev) — runs `graphql-yoga` against DynamoDB Local via AWS SDK v3 (`AWS_ENDPOINT_URL_DYNAMODB`, injected by Aspire's `WithReference(dynamoDb)`) and invokes the Basket Lambda through the Aspire Lambda emulator (`AWS_ENDPOINT_URL_LAMBDA`). It strips the `@aws_api_key`/`@aws_cognito_user_pools` directives from the repo-root `graphql/schema.graphql` (ADR-0033) before building the schema, since Yoga doesn't understand AppSync-only directives.
- `appsync.ts` (`GRAPHQL_BACKEND=appsync`, staging/prod) — a **BFF proxy**: reads the Cognito Access Token from the httpOnly `access_token` cookie (set by `/api/auth/callback`) and forwards the request to real AppSync as `Authorization: Bearer`, falling back to `x-api-key` for guest/public queries. The browser never sees the AppSync URL or API key.

Both handlers run every basket request through `prepareBasketRequest` (`lib/basket-bff.ts`), which calls `resolveOwner()` (`lib/identity.ts`) — the single source of truth for the caller's identity — and injects a server-resolved **`ownerId`** into the GraphQL variables of `basket`/`storeBasket`/`deleteBasket` (they declare `$ownerId` but the browser never sends it). `ownerId` is `USER#<cognito-sub>` when the `access_token` cookie is present, else `GUEST#<guestId>` from an httpOnly `guest_id` cookie (minted on first visit, 15-day sliding window renewed on guest writes). `checkoutBasket`/`mergeBasket` are Cognito-only and derive the owner from `ctx.identity` in the resolver. On login, `/api/auth/callback` calls the `mergeBasket` mutation with the `guest_id` cookie to fold the visitor cart into the user cart, then clears the cookie. See ADR-0016 and `[[project-appsync-security]]`.

Auth token resolution for **server-side** `gql` calls (Server Components, Route Handlers) goes through `api/auth-provider.ts`, which dynamic-imports `next/headers` to read the same `access_token` cookie — kept dynamic so bundlers don't choke when the module is pulled into a Client Component's import graph. Client-side callers never need this: they always go through the `/api/graphql` BFF, which adds the header itself.

`/api/auth/{login,callback,logout,me}` implement the Cognito Hosted UI PKCE flow. See `[[project-appsync-security]]` for the full Cognito/AppSync security architecture (auth-per-operation table, Groups, env vars).

The files under the monorepo root `graphql/resolvers/<domain>/<queries|mutations>/<Type>.<field>.js` (ADR-0033 — outside this SPA) are **AppSync JS resolver** units (request/response functions using `@aws-appsync/utils`) — not run locally, deployed to AppSync separately. Resolvers are organized by bounded context first (`basket/`, `products/`, `categories/`, `pricing/`, `orders/`, `reviews/`, `user/` — mirroring `src/Services/*`), then by operation kind (`queries/`/`mutations/`); `infra/constructs/appsync-api.ts` wires each field to its file via a `domain` string passed to `this.resolver(...)`. This SPA's `graphql/types.ts` holds TypeScript interfaces that mirror the root `graphql/schema.graphql` — keep them in sync when the schema changes.

### Lambda response casing

The .NET Lambda functions use `DefaultLambdaJsonSerializer`, which emits **PascalCase** JSON. `app/api/graphql/local.ts` normalizes this to camelCase for the schema (e.g. the Basket item stored in the `Data` attribute is PascalCase JSON from the .NET serializer). When adding new Lambda-backed resolvers, remember to map `Item.PropertyName → item.propertyName`.

### State management

All state is React Context — no external store:

- `ThemeProvider` → `AuthProvider` → `CartProvider` → `ScoreProvider` (nesting order in `shared/layout/providers.tsx`)
- **Auth**: hybrid. `AuthProvider` first checks for a real Cognito session via `GET /api/auth/me`; if that returns nothing it falls back to the localStorage-only simulation (`features/auth/services/auth.service.ts`). `loginWithCognito()` kicks off the PKCE flow; `login`/`register` are the local-simulation path.
- **Cart**: React state, hydrated on mount from the Basket Lambda (`GET_BASKET` GraphQL query — no identity argument; the BFF injects `ownerId`) and kept in sync continuously — every change is pushed back via a 300ms-debounced `syncCartToBasket` call (`features/cart/services/basket.service.ts`), not just at checkout. The client never computes or sends an identity (the old `localStorage` `guest-<uuid>` is gone — see ADR-0016); the httpOnly `guest_id` cookie plus BFF injection handle it. `features/checkout/services/checkout.service.ts` relies on the sync and no longer calls `storeBasket` itself before `checkoutBasket`.
- **Score**: hydrated from `myChallengeProgress` (ADR-0045 §10). `/challenges` fetches it server-side (SSR — see the route table) and seeds `ScoreProvider` via `hydrate()`; every other page (e.g. the header's score badge) falls back to `ScoreProvider`'s own client-side fetch on mount, same pattern as `CartProvider`. Signed-out visitors can view and try every challenge but `submitChallengeAnswer`/`revealChallengeHint` are Cognito-only, so scoring prompts a sign-in instead of calling the mutation.

Each feature exposes a custom hook (`use-auth.ts`, `use-cart.ts`, etc.) that wraps `useContext` — always use the hook, never `useContext` directly.

### Product catalog

Driven by GraphQL through the `api/` client: `features/products/services/products.service.ts` calls `getProducts()`/`getProduct()`/`getRawCategories()`, which resolve to `/api/graphql` (dev: Yoga + DynamoDB Local; prod: BFF proxy to AppSync). There is no static/mock product data file anymore — everything is fetched.

### Real-user monitoring

CloudWatch RUM (ADR-0022 §6): `shared/layout/rum-monitor.tsx`, rendered by `app/layout.tsx`, lazy-loads `aws-rum-web` in the browser only when `NEXT_PUBLIC_RUM_APP_MONITOR_ID` is set (SST passes it from the `DuckStoreMonitoringStack-RumAppMonitorId` export, and the SST deploy fails without it; local and Aspire run without RUM). Its settings live in `lib/observability/rum-config.ts`, tested by `pnpm test`: no RUM cookies, no signing or X-Ray, `/checkout`, `/my-*` and `/api/*` excluded, HTTP telemetry only for `/api/graphql`, whose latency is recorded by the `performance` telemetry (its `ignore` lets those fetches through; aws-rum-web's `http` events have no duration). A new page holding personal data needs its own `pagesToExclude` entry and test. `next.config.mjs` adds the RUM dataplane to the CSP's `connect-src` only when the id is set.

### Pages

Per the `rendering-strategy` skill: SSR for personalized data, SSG for content identical to every user, ISR (invalidated by webhook, never TTL) for static content that changes on writes elsewhere.

| Route | File | Strategy | Notes |
|---|---|---|---|
| `/` | `app/page.tsx` | ISR (`revalidate=false`) | Fetches products/categories tagged `products` (generic, home-wide). Invalidated by the `revalidator` Lambda (`revalidator/index.mjs`, wired in `sst.config.ts`), which reacts to `CatalogViewProductSyncedEvent`/`CatalogViewProductDeletedEvent` off EventBridge (ADR-0031/ADR-0035) and calls the SPA's own `POST /api/webhooks/revalidate` (HMAC-signed, server-to-server only) to trigger `revalidateTag()`. `ProductCatalog` (`"use client"`) only does client-side category filtering on the props it receives — no fetch of its own. |
| `/products/[id]` | `app/products/[id]/page.tsx` | ISR (`revalidate=false`) | Tags `products:{id}` (product data/rating) and `reviews:{id}` (that product's reviews) — granular per-product, not the home page's generic `products` tag, so one product changing doesn't revalidate every other product's page. Both tags are invalidated exclusively by the `revalidator` Lambda reacting to `CatalogViewProductSyncedEvent`/`CatalogViewProductDeletedEvent`/`ReviewCreatedEvent`/`ReviewUpdatedEvent`/`ReviewDeletedEvent` off EventBridge and calling `POST /api/webhooks/revalidate` — there is deliberately no client-side trigger from `review-form.tsx` (see ADR-0020: a client-triggered call only covers reviews submitted through that one form, a silent blind spot for reviews created any other way). The reviewer sees their own new review instantly regardless, via local React state in `reviews-section.tsx`, which also fetches `myReview` client-side (only buyers get the form — ADR-0049). |
| `/checkout` | `app/checkout/page.tsx` | SSG (`revalidate=false`) | Server shell only; `CheckoutView` (`"use client"`) hydrates cart/auth client-side. |
| `/challenges` | `app/challenges/page.tsx` | SSR (`dynamic=force-dynamic`) | Progress is personalized (ADR-0045 §10), so this can't be pre-rendered. The Server Component fetches the public challenge list plus (if signed in) `myChallengeProgress` via `getSession()`, and passes both to `ChallengesView`, which seeds `ScoreProvider`. Signed-out visitors see and can try every challenge but are prompted to sign in before scoring. |
| `/my-profile` | `app/my-profile/page.tsx` | SSG (`revalidate=false`) | Server shell only; `ProfileView` (`"use client"`) hydrates auth/user data client-side. |
| `/my-orders` | `app/my-orders/page.tsx` | SSG (`revalidate=false`) | Server shell only; `OrdersView` (`"use client"`) hydrates auth/order data client-side. |
| `/my-points` | `app/my-points/page.tsx` | SSG (`revalidate=false`) | Server shell only; `PointsHistoryView` (`"use client"`) hydrates the balance and the `myPointsHistory` ledger (ADR-0048) client-side; visitors are sent to sign in. |
| `/cart` | `app/cart/page.tsx` | CSR | Whole page is `"use client"` — reads `CartProvider` state directly, no server fetch. |
