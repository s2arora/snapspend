# SnapSpend

**Turn a card payment SMS or a payment screenshot into a clean expense record, privately, using hybrid on-device + cloud AI with Firebase AI Logic.**

Paste a payment alert (Korean or English) or drop a screenshot. SnapSpend pulls out the amount, merchant, category, date, payment method and transaction type (purchase, refund, cancellation, transfer in/out). Chrome's built-in Gemini Nano runs it on your device when it can, and Gemini in the cloud takes over when it can't, or when Nano's answer looks incomplete. A badge shows which one answered and how long it took.

Built for the #BuildHybridAI hackathon (Firebase AI Logic, Nov 2026).

## Why

Payment alerts are some of the most private text on a phone: card numbers, balances, where you were and when. Most budgeting apps send them to a server to parse them. SnapSpend tries the on-device model first, so in the common case the alert never leaves the browser. The cloud model is only a fallback, and you can turn it off ("On-device only").

The alerts are also messy. Korean card SMS mix the paid amount with running totals (누적) and balances (잔액), a 승인취소 (cancellation) looks almost the same as a 승인 (purchase), and bank transfers look like spending. A regex breaks on every new card format; a small model with a fixed JSON schema doesn't.

## How it uses Firebase AI Logic

| Piece | Where |
| --- | --- |
| `getAI` + `GoogleAIBackend` | [`app.js`](app.js) |
| Hybrid inference: `getGenerativeModel(ai, { mode: InferenceMode.PREFER_ON_DEVICE, onDeviceParams, inCloudParams })` | `makeModel()` in [`app.js`](app.js) |
| User-selectable modes: `PREFER_ON_DEVICE`, `ONLY_ON_DEVICE`, `ONLY_IN_CLOUD` | mode selector |
| Structured output on both paths: `onDeviceParams.promptOptions.responseConstraint` (JSON Schema) and `inCloudParams.generationConfig.responseSchema` (`Schema.object`) | top of [`app.js`](app.js) |
| Multimodal on-device: PNG/JPEG screenshot as `inlineData` | screenshot tab |
| `model.initializeDeviceModel()` with download progress, started from a click | "Download model" button |
| `result.response.inferenceSource` (`on_device` / `in_cloud`) shown in the UI | result badge |
| **Hybrid escalation**: in hybrid mode, if Gemini Nano's answer looks incomplete (a purchase with no merchant, or confidence < 0.6), that one alert is re-run with `ONLY_IN_CLOUD`. *On-device only* never escalates. | `extract()` + click handler in [`app.js`](app.js) |
| **App Check** (reCAPTCHA Enterprise, debug token on localhost) | top of [`app.js`](app.js) |
| **Remote Config**: category list, cloud model name and default mode, changeable without redeploying | top of [`app.js`](app.js) |

Text requests declare text-only `expectedInputs`, so they can still run on-device when Chrome's multimodal flag is off. Screenshot requests declare text + image.

Saved records stay in `localStorage`. There is no backend and no database.

## Try it

**Live demo:** https://s2arora.github.io/snapspend/ (desktop Chrome 139+ for on-device; any modern browser falls back to the cloud).

1. Open the page and wait for "On-device model" to say `available`. If it says `downloadable`, click **Download model** once.
2. Click a sample (KR card, KR transfer, US card, KR cancel) and **Extract expense**. The badge shows *On-device · Gemini Nano* or *Cloud · Gemini*.
3. Switch the mode to *Cloud only* or *On-device only* to compare.
4. For on-device screenshots, enable `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`, restart Chrome, then use the **Screenshot** tab.

## Run it yourself

1. Create a Firebase project and add a **Web app**.
2. **AI Logic**: Firebase console > AI Logic > Get started > **Gemini Developer API** (free tier).
3. **App Check**: create a score-based reCAPTCHA Enterprise web key (checkbox challenge off) for your domain and register it for the web app in App Check. App Check is enforced for Firebase AI Logic.
4. **Remote Config** (optional): add `categories` (comma-separated), `cloud_model` and `default_mode` (`prefer_on_device` / `only_on_device` / `only_in_cloud`). Defaults are built in.
5. Copy `firebase-config.example.js` to `firebase-config.js` and fill in your web config and reCAPTCHA site key. `firebase-config.js` is git-ignored, so no keys end up in the repository.
6. Serve the folder over HTTP:
   ```bash
   python3 -m http.server 5173
   ```
   and open `http://localhost:5173`. On localhost, App Check runs in debug mode: copy the debug token from the browser console and add it in Firebase console > App Check > Apps > Manage debug tokens.

No build step. The Firebase JS SDK (v13.4.0) is loaded as ES modules from `gstatic.com`.

### Deploying (GitHub Pages)

[`.github/workflows/pages.yml`](.github/workflows/pages.yml) deploys the site on every push to `main`. It writes `firebase-config.js` from two repository secrets, so the config never lives in git:

- `FIREBASE_WEB_CONFIG`: the web app config, pasted exactly as the Firebase console shows it (`const firebaseConfig = { apiKey: "...", ... };`) or as JSON
- `RECAPTCHA_SITE_KEY`: the reCAPTCHA Enterprise site key

Then set Settings > Pages > Source to **GitHub Actions**.

## Limitations

- On-device inference needs desktop Chrome with Gemini Nano downloaded. Other browsers always use the cloud.
- The sample alerts and the generated sample screenshot are made up (fictional banks and shops). Don't commit real alerts.
- It extracts one transaction per alert.

## License

[Apache License 2.0](LICENSE)
