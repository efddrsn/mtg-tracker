# MTG Tracker

A mobile-first Magic: The Gathering toolkit: a game tracker for floating mana,
storm count, turn phases, and custom counters — plus a swipe-based deck-building
recommendation app.

## Deck workspace (`/decks`)

Import text or TXT files with quantities, sections and printing IDs. Save named decks, edit, duplicate, trash/restore, copy/download TXT, publish an owner-controlled stable link or keep a deck private. Shared decks connect to store links and Binder; open a saved deck in Swiper and save new choices back. Optional email/password accounts sync private decks; signup does not require a display name. JSON backup works without an account. Contact/news signup is separate from login. Password recovery is not yet available.

**Google sign-in (production setup):** Create an OAuth 2.0 **Web application** client in Google Cloud Console. Add `https://mtg-tracker-production-4ff1.up.railway.app/api/event/auth/google/callback` as an authorized redirect URI. On the Magic Hub Railway service, set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI` (that exact callback URL). Only the client ID is non-secret; store the secret as a protected server variable, never in Vite/client code. If these variables are absent, the Google option stays disabled and password login continues to work. Existing Gmail/password users can link their account automatically after verifying their Google identity. For third-party email domains, sign in with the existing password first to link securely.

**Current security baseline:** Server-side salted scrypt password hashes; 256-bit opaque random session cookies stored only as hashes, with HttpOnly/SameSite=Lax/Secure-over-HTTPS; same-origin write checks; request-size limits; throttling; server-owned authorization and random private sharing tokens; no user workspace exposure to gallery by default. Google OAuth uses authorization code + PKCE, nonce/state and locally validated signed ID tokens (issuer/audience/expiry/email verification). Account records and private decks are stored in the Railway persistent volume, not end-to-end encrypted. This is **not a completed security audit**: account email verification, password resets, persistent distributed rate limiting, session-management UI and managed database/backups remain to be implemented before scaling public adoption.

Audit, priorities, E2E evidence and remaining gaps: [deck workspace audit](docs/deck-workspace-audit.md). Proposed configurable pile-table interaction: [Swiper backlog](docs/swiper-table-backlog.md).

## Swipe Deck Builder (`/swipe`)

A Tinder-style card-discovery feed for building decks. The card image fills
almost the entire screen; everything else stays out of the way.

- **Swipe right-up** — add the card to your wishlist
- **Swipe right-down** — mark the card as already owned
- **Swipe left** — reject it (won't be shown again)
- **Swipe down** — open filters (format, colors, card types, rarity, theme)
- **Swipe up** — open your collections (wishlist + owned)
- **Brazilian market prices** — live lowest LigaMagic marketplace price in BRL
- **CardTutor buying export** — resolves direct product URLs, checks live stock and prices, copies all links, and downloads the wishlist as CSV
- **Editable, versioned lists** — add/remove cards, copy exact printings, save and restore snapshots
- **Hold for a full-card preview** — long-press any list row
- **Printing picker** — choose a specific set/art from a mobile carousel adapted from the Binder Generator UI
- **Deck-aware Commander recommendations** — ranked by
  [Recommander public API](https://recommander.cards/api/) from the commander and cards already
  selected; Scryfall's EDHREC order remains the fallback and powers other formats
- **Commander-first flow** — in Commander, you swipe through legal commanders
  first; picking one **locks the deck to its color identity** and seeds the rest
  of the feed toward its strategy
- **Commander name search** — already know your commander? An optional,
  dismissible overlay lets you search by name and jump straight to it
- **Add a card by name** — the same search-and-pick overlay, available from the
  deck sheet, to drop any specific card straight into your deck
- **Decklist import** — import in My decks, preserving quantities and versions;
  open the saved deck in Swiper to seed recommendations
- **Distinctive openers** — non-Commander formats start with famous *colored*
  cards (rare/mythic), skipping generic colorless staples like Sol Ring
- **Arena filter** — restrict to cards available on MTG Arena (`game:arena`),
  plus Arena-native formats (Alchemy, Historic, Explorer, Timeless, Brawl,
  Gladiator) alongside the paper formats
- **Rarity filter** — narrow to common/uncommon/rare/mythic
- **Adaptive recommendations** — every yes becomes new model input and refreshes
  the ranking; every no is excluded without being misrepresented as a deck card
- **Visible feed source** — the feed indicates live model suggestions, commander picks, or fallback without a secondary explanation drawer
- **Undo**, tap-to-flip double-faced cards, and on-screen buttons as fallbacks
- **Persistent** — your commander, deck, rejections, and filters survive reloads

### Buying and store roadmap

Wishlist → **Links de compra** supports **CardTutor, Mox Vault and Epic One**.
Links and CSV are immediately available, including lists over 60 cards. Select
a store and optionally check prices/stock in batches of three; failures preserve
every card and its exact-search URL. Unknown stock is exported as `unknown`,
not out of stock. Lookup now tries session-preserving HTTP (cookies across redirects,
HTTPS proxy support), then browser-compatible TLS/HTTP2 using curl_cffi,
then Chromium rendering, then optional Firecrawl. Parsed
stock remains unknown when none succeeds; there is no guaranteed CAPTCHA bypass.

The shopping agent has a [temporary browser preview and channel adapter guide](docs/shopping-preview.md).
The method used is shown with each result. The CSV separates the requested printing
from the cheapest available offer; exact-printing equivalence is not guaranteed.

**+ Adicionar loja** accepts a name and HTTPS site for any LigaMagic storefront.
Custom stores persist in this browser and can be removed. Other ecommerce platforms
need a different parser and will show unverified results. Custom origins are validated
server-side, redirects revalidated, private/reserved IPv4 targets rejected, and direct
connections pinned to validated DNS results. IPv6-only stores are unsupported.

API: `POST /api/stores/{cardtutor|moxvault|epicone}/resolve`,
`{cards:[{name,oracleId,setCode,collectorNumber}]}`. For custom stores:
`POST /api/stores/custom/resolve`, with the same cards plus
`store:{name:"My Store",origin:"https://www.store.com.br/"}`.
Legacy batches up to 500 are accepted with an 90-second overall lookup deadline;
the UI uses three-card batches and an 95-second timeout. Cache lifetime: 5 minutes
for parsed offers, 30 seconds for unverified responses, isolated by origin.
For local development, run `npm start` (port 3000) alongside `npm run dev`.

The Docker build installs Chromium and its system dependencies; Railway uses that
Dockerfile. The free TLS fallback is enabled in Docker with a pinned Python virtual environment.
For local TLS testing install `curl_cffi==0.16.3`, set `STORE_TLS_ENABLED=true`,
and optionally `STORE_PYTHON` to the Python executable. Every TLS redirect is
validated and its DNS pinned before connecting; certificates remain verified.
For local browser fallback install with `npx playwright install --with-deps chromium`.
Set `STORE_BROWSER_ENABLED=false` to disable browser fallback. Optionally set
`FIRECRAWL_API_KEY` on the server to enable the final fallback (billable requests;
never sent to the frontend). No external scraping service is required for HTTP/browser
lookups. Firecrawl v2 uses fresh raw HTML (`maxAge:0`) and the same deterministic
parser rather than AI-generated prices. Unconfigured Firecrawl is skipped.

Production validation on 2026-10-15: the Railway HTTP transport returned 403,
but the TLS fallback verified both Sol Ring and Arcane Signet at all three stores.
Sol Ring: CardTutor 102 offers, Mox Vault 38, Epic One 112; Arcane Signet: 65, 29,
and 75 respectively. No paid provider was configured. This is a point-in-time
smoke test, not a guarantee against future store challenges. Browser and
Firecrawl strategy routing are covered by injected tests; external-provider success
is dependent on store challenges and credentials.

The first store adapter resolves exact CardTutor product pages, extracts live
offer details, and exports links or CSV from the wishlist. The next phase adds
more Brazilian stores, exact-printing matching across them, and cart
consolidation that minimizes both total price and the number of stores.

Reach it from the **♥ Deck Builder** button in Settings, or navigate to `/swipe`.

### How the recommender works

For Commander decks, `src/deck/recommanderApi.ts` sends the commander and every
accepted card to Recommander. Its score remains the primary ordering signal. A
small confidence correction based on commander sample size and lift prevents a
high-scoring card seen in only a handful of decks from dominating the cold
start.

Right swipes update the API input after the card animation. Left swipes are
stored as exact exclusions. Recommander's public request has no negative-card
field, so sending rejected cards would incorrectly tell the model that those
cards belong in the deck. Optional type, rarity, Arena, basic-land, and text
filters are applied after Scryfall hydrates the recommendation IDs.

If Recommander is unavailable or its 50-card result runs low, the feed
automatically continues with legal cards in Scryfall EDHREC order. Commander
selection and non-Commander formats continue to use Scryfall directly.

## Game Tracker Features

- **Mana Floating** — Track each color of mana in your pool with fast +/− buttons
- **Storm Counter** — Quick increment for storm-count decks
- **Turn Phases** — Visual phase tracker with tap-to-jump and Next/New Turn buttons
- **Custom Counters** — Add any number of named counters for tokens, life, poison, etc.
- **Grid Layout** — Configurable 2/3/4 column grid, iPhone-widget style
- **Hold-to-Repeat** — Hold +/− to rapidly increment with acceleration
- **Haptic Feedback** — Vibration on every tap for tactile confirmation
- **Per-Counter Reset** — ✕ button on each widget, plus a global reset
- **Persistent State** — All settings and counters survive page reloads (localStorage)
- **Settings Page** — Configure grid columns, mana colors, widget order/size/visibility, new-turn behavior

## Getting Started

```bash
npm install
npm run dev
```

Open on your phone or use browser dev tools in mobile mode.

## Tech Stack

- React + TypeScript + Vite
- Tailwind CSS v4
- Zustand (state management with persistence)
- React Router

### Store access when Railway is rejected

TinyFish Fetch is supported as an external fallback after HTTP/TLS and before the
local browser. Set `TINYFISH_API_KEY` in the server's Railway variables. The ChatGPT
TinyFish connection cannot supply credentials to this deployed app. The key is never
sent to the frontend. No key means this route is disabled; it is not a working fallback
until configured and tested from production.

The adapter calls `https://api.fetch.tinyfish.ai` with `ttl:0` and parses labeled
semantic HTML, because TinyFish strips the storefront CSS classes. It verifies the
card title, product refid and selected shop's canonical host, and keeps unknown stock
unverified. Fixtures from live CardTutor/MoxVault/Epic One responses cover both HTML
shapes observed on 2026-10-17. These prove extraction, not deployed API authentication.

The TLS route now starts a normal store session on the homepage before searching.
Rejections log only host, HTTP status and public error-page metadata (not cookies,
keys or user lists), so provider errors can be distinguished from shop rejection.
