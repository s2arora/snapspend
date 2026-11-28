# SnapSpend

**Turn a card payment SMS or a payment screenshot into a clean expense record, privately, using hybrid on-device + cloud AI with Firebase AI Logic.**

Drop in a screenshot of a payment screen, or paste a payment alert (Korean or English). SnapSpend pulls out the amount, merchant, category, date, payment method and transaction type (purchase, refund, cancellation, transfer in/out). Chrome's built-in Gemini Nano runs it on your device when it can, and Gemini in the cloud takes over when it can't, or when Nano's answer looks incomplete. A badge shows which one answered and how long it took.

Built for the #BuildHybridAI hackathon (Firebase AI Logic, Nov 2026).

## Why

I kept a budget and two things kept breaking it. My card only sends a free payment text for larger amounts, so the small payments (coffee, the convenience store) never got logged. And budgeting apps counted every transfer as spending, so I couldn't see what I'd really spent.

SnapSpend takes a screenshot of the payment screen, or a pasted alert, and returns one clean record. Transfers are kept out of the spending total. Payment alerts are private (card numbers, balances, where you were and when), so it tries Gemini Nano on your device first. The cloud is a fallback, and you can turn it off ("On-device only").

## How it uses Firebase AI Logic

| Piece | Where |
| --- | --- |
| `getAI` + `GoogleAIBackend` | [`app.js`](app.js) |
| Hybrid inference: `getGenerativeModel(ai, { mode: InferenceMode.PREFER_ON_DEVICE, onDeviceParams, inCloudParams })` | `makeModel()` in [`app.js`](app.js) |
| User-selectable modes: `PREFER_ON_DEVICE`, `ONLY_ON_DEVICE`, `ONLY_IN_CLOUD` | mode selector |
| Structured output on both paths: `onDeviceParams.promptOptions.responseConstraint` (JSON Schema) and `inCloudParams.generationConfig.responseSchema` (`Schema.object`) | top of [`app.js`](app.js) |
| **Two-step on-device screenshots**: Gemini Nano first transcribes the screenshot (`ONLY_ON_DEVICE`, text + image input), then the transcript goes through the same structured-output prompt as a pasted alert. Small models copy text far more reliably than they read and reason in one pass. The transcript is shown in the result. | `reader` + click handler in [`app.js`](app.js) |
| `model.initializeDeviceModel()` with download progress, started from a click | "Download model" button |
| `result.response.inferenceSource` (`on_device` / `in_cloud`) shown in the UI | result badge |
| **Hybrid escalation**: in hybrid mode, if Gemini Nano's answer looks incomplete (a purchase with no merchant, or confidence < 0.6), that one alert is re-run with `ONLY_IN_CLOUD` using the original input (text or image). *On-device only* never escalates. | `extract()` + click handler in [`app.js`](app.js) |
| Small deterministic rules after the model: transfers are always *Transfer*; common shop words (편의점, 커피, taxi, pharmacy…) pin the category so the same shop always lands in the same place; "paid with" keeps the card or bank name and only card digits that really appear in the alert (Nano sometimes invents digits or drags in the date) | `extract()` in [`app.js`](app.js) |
| **App Check** (reCAPTCHA Enterprise, debug token on localhost) | top of [`app.js`](app.js) |
| **Remote Config**: category list, cloud model name and default mode, changeable without redeploying | top of [`app.js`](app.js) |

Text requests declare text-only `expectedInputs`, so they can still run on-device when Chrome's multimodal flag is off. Screenshot requests declare text + image.

Saved records stay in `localStorage`. There is no backend and no database.

## Try it

**Live demo:** https://s2arora.github.io/snapspend/ (desktop Chrome 139+ for on-device; any modern browser falls back to the cloud).

1. Open the page and wait for "On-device model" to say `available`. If it says `downloadable`, click **Download model** once.
2. Click a sample (KR card, KR transfer, US card, KR cancel) and **Extract expense**. The badge shows *On-device · Gemini Nano* or *Cloud · Gemini*.
3. Switch the mode to *Cloud only* or *On-device only* to compare.
4. Open the **Screenshot** tab and click **Use a generated sample screenshot**. Gemini Nano reads the text on the device (shown as *Read on-device*), then parses it. If your Chrome can't take image input on-device, hybrid mode sends the screenshot to the cloud instead (older Chrome: enable `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`).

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
- Gemini Nano can misread rare Korean words in images (in our tests, an uncommon made-up card name). Shop names, amounts and dates were read correctly; hybrid mode re-checks in the cloud when the merchant comes back empty.

## License

[Apache License 2.0](LICENSE)
