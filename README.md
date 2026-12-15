<div align="center">
  <img src="logo.png" alt="ValVoice Logo" width="180"/>
  <h1>🎙️ ValVoice: The Ultimate Game Chat Assistant</h1>
  <p><strong>Transform your Valorant experience with real-time text-to-voice conversion for in-game chat.</strong></p>
  
  [![Official Website](https://img.shields.io/badge/🌐_Official-Website-brightgreen.svg?style=for-the-badge)](https://valvoice.app/)
  [![Download ValVoice](https://img.shields.io/badge/⬇️_Download-ValVoice-blue.svg?style=for-the-badge)](https://valvoice.app/download.html)
  [![Discord](https://img.shields.io/discord/1234567890?color=7289da&label=Discord&logo=discord&logoColor=white&style=for-the-badge)](https://discord.gg/nzHKWXU9TD)
  [![License](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](#)
</div>

<br/>

## 📖 What is ValVoice?

**ValVoice** is a revolutionary, 100% safe, and fully local accessibility and communication tool designed specifically for Valorant players. It acts as a bridge between players who prefer to type (text chat) and players who rely on voice comms. 

Whenever you type a message in Valorant's text chat (Party, Team, or All chat), ValVoice instantly reads the screen, processes the text, and synthesizes it into highly realistic spoken audio using an advanced local AI engine. This audio is then routed directly into your microphone input, allowing your teammates to hear your text messages as if you were speaking them aloud.

### Why use ValVoice?
- **Toxicity & Anxiety:** Communicate crucial game information without needing to speak on the microphone.
- **Accessibility:** Perfect for players who are non-verbal, have speech impediments, or play in noisy environments.
- **Immersion:** Sound exactly like your favorite Valorant agent using our AI voice cloning engine.

---

## 🎯 Key Features

- **⚡ Instant Text-to-Speech (TTS):** Millisecond-latency screen reading ensures your messages are broadcasted exactly when you hit enter.
- **🤖 Advanced AI Voice Cloning:** Powered by a customized Coqui XTTS v2 engine, providing access to over 30+ highly realistic, emotion-rich agent voices.
- **🛡️ 100% Anti-Cheat Safe (Vanguard Approved):** ValVoice uses pure Screen OCR (Optical Character Recognition). It **does not** inject into the game, read memory, intercept network packets, or modify game files.
- **🔒 Privacy First & Fully Local:** Your game chat and credentials never leave your PC. All AI processing happens completely offline on your local CPU/GPU.
- **🎛️ Smart Audio Routing:** Intelligently routes audio directly into the game via VB-CABLE, ensuring your desktop audio or game sounds don't echo into your mic.

---

## 🏗️ Technical Architecture

Understanding how ValVoice operates under the hood:

1. **OCR Pipeline (C# / .NET 8):** A highly optimized background sidecar (`ValVoiceOCR.exe`) continuously scans a designated anchor region of your screen using Windows Graphics Capture (WGC) and the native Windows OCR API.
2. **Backend Engine (Java 23 / JavaFX):** The core application that handles UI, filters chat, and manages game state tracking. It receives JSON payloads from the OCR pipeline.
3. **AI Synthesizer (Python / PyTorch):** A FastAPI server running Coqui XTTS v2 processes the filtered text and reference `.wav` files to synthesize realistic audio.
4. **Audio Router (Windows SAPI / VB-CABLE):** The synthesized audio is played specifically through a virtual audio cable, which Valorant recognizes as your microphone.

---

## 💻 About This Repository (ValVoice-Site)

This repository contains the source code for the **official ValVoice landing page and promotional website**. It is designed to convert visitors into users with a premium, sleek, and modern aesthetic that matches the gaming ecosystem.

### Tech Stack
- **HTML5:** Semantic structure and accessibility.
- **Vanilla CSS3:** Custom design system, glassmorphism UI, micro-animations, and responsive layouts.
- **Vanilla JavaScript:** Smooth scrolling, dynamic reveals, and mobile navigation.

### Local Development Setup

If you want to contribute to the website's design or content:

1. **Clone the repository:**
   ```bash
   git clone https://github.com/ValoVoice/ValVoice-Site.git
   cd ValVoice-Site
   ```
2. **Serve the site locally:**
   Since this is a static site, you can use any local web server. 
   - *Using Python:* `python -m http.server 8000`
   - *Using Node.js:* `npx serve .`
   - *Using VS Code:* Install the "Live Server" extension and click "Go Live".
3. **View the site:**
   Open your browser and navigate to `http://localhost:8000`.

---

## 🤝 Contributing to the Website

We welcome all contributions! Whether it's fixing a typo, improving SEO, or completely revamping a section with new CSS animations:

1. Fork this repository.
2. Create a new branch (`git checkout -b feature/AmazingDesign`).
3. Commit your changes (`git commit -m 'Add some AmazingDesign'`).
4. Push to the branch (`git push origin feature/AmazingDesign`).
5. Open a Pull Request.

---

## 🔐 Backend Responsibilities & Desktop Integration Contract

> **Phase Status:** Read-only architecture and lifecycle investigations (**Phases 2.1–2.4**) are complete. Website endpoints listed below represent **Verified existing behaviour**; desktop integration on the Java client remains **Proposed architecture** (implementation has **not** started).

### Website / Database Authority (`Verified existing behaviour`)
- **Single Source of Truth:** Supabase PostgreSQL (`public.get_effective_entitlement(p_user_id)`) and Vercel serverless webhooks/sync (`api/webhooks/paddle.js`, `api/entitlements/sync.js`, `api/subscriptions/cancel.js`) own all Monthly, Annual, and Lifetime billing state transitions (`active`, `cancel_at_period_end`, `past_due`, `canceled`, `paused`, `refunded`, `disputed`). Monthly, Annual, and Lifetime all resolve to `tier = "pro"`.
- **Supabase Email OTP Identity:** Both web (`js/valvoice-auth.js`) and planned desktop clients authenticate directly against Supabase GoTrue (`/auth/v1/otp`, `/auth/v1/verify`, `/auth/v1/token?grant_type=refresh_token`); server routes verify bearer JWTs via `GET /auth/v1/user` (`lib/supabase.js`).

### Desktop-Facing Endpoints & `VV1` Contract (`Verified existing behaviour`)
- **`GET /api/config` (`api/config.js`):** Public bootstrap returning `supabaseUrl`, RLS-governed `supabaseAnonKey`, `paddleClientToken`, and `paddleEnvironment` (`Cache-Control: public, max-age=300, s-maxage=300`). Never exposes private signing keys or `service_role` secrets.
- **`GET /api/entitlements/token` (`api/entitlements/token.js`):** Authenticated (`Bearer <supabase_access_token>`), cooldown-free DB lookup issuing `VV1` Ed25519 tokens (`header: {"alg":"EdDSA","typ":"VV1"}`, `iss` set from `TOKEN_ISSUER` in `lib/token.js`, claims `sub`, `display_id`, `tier`, `features`, `is_lifetime`, `valid_until`, `iat`, `exp`). Designed for routine desktop startup/periodic checks (`Proposed architecture` on desktop).
- **`POST /api/entitlements/sync` (`api/entitlements/sync.js`):** Authenticated live Paddle reconciliation + DB expiration sweep (`PATCH` expired subscriptions) + signed `VV1` token + `account` summary. Enforces shared per-`user_id` **15-second** full-sync cooldown and **10-requests-per-60-second** burst limit (`429 RATE_LIMITED` + `Retry-After`) via `public.check_sync_cooldown`. Reserved for explicit manual refresh / checkout reconciliation (`Proposed architecture` on desktop).
- **Expiration & Scoping Rules (`lib/token.js`, `lib/env.js`):**
  - `VV1` binds strictly to `sub` (`user.id`) & `display_id` with **zero** `installation_id`, device activation limit, or seat count.
  - Finite Subscription Pro caps `exp = min(now + ENTITLEMENT_TOKEN_TTL_SECONDS, floor(valid_until))`; Lifetime Pro and Free set `exp = now + ENTITLEMENT_TOKEN_TTL_SECONDS` (`lib/env.js` requires integer `>= 3600`, no default fallback, no upper cap).
  - Pre-issuance safety checks downgrade finite Pro entitlements whose `valid_until <= now` to `tier = "free"`.

### Open Website Decisions Before Desktop Implementation (`Unresolved decision`)
- **Production `ENTITLEMENT_TOKEN_TTL_SECONDS`:** Confirm the configured production Vercel value (test suites use `604800`, which does not prove live configuration).
- **Web Sign-Out Scope (`js/valvoice-auth.js:134`):** Browser `signOut()` calls `_client.auth.signOut()` without `{ scope: 'local' }`, which defaults to global revocation under `@supabase/supabase-js` v2 and can revoke desktop sessions. Confirm whether web sign-out should switch to `{ scope: 'local' }`.
- **Deployment State & Live Config Check:** Confirm production deployment alignment for locally modified website files (`ValVoice-Site`) and confirm live `GET https://valvoice.app/api/config` (`supabaseUrl`) + `ED25519_PUBLIC_KEY_PEM` handoff for desktop bundling.

---

<div align="center">
  <p><strong>Transform the way you communicate.</strong></p>
  <p>Built with ❤️ by the ValVoice Team.</p>
</div>
