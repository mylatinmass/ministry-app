# ChatGPT event drafting

The Ministry app uses a server-side Sign in with ChatGPT integration so each administrator can authorize their own account. The chapel’s Ministry app owner manages the OpenAI client registration and deployment settings.

## Enable the integration

1. Request a confidential hosted OAuth client from OpenAI with explicit approval to use ChatGPT plan inference. Website sign-in alone does not grant inference. Confirm the scopes and model supported by the approved client. See [OpenAI client registration](https://developers.openai.com/siwc/request-client-id) and [website authorization](https://developers.openai.com/siwc/website).
2. Register the HTTPS callback `https://ministry.mylatinmass.com/api/ai/chatgpt/callback` for production. Use the appropriate hostname for an approved staging client.
3. Set the client ID, secret, callback URL, authorized usage scopes, and approved model using the variables in `app/.env.example`. Store a separate random base64-encoded 32-byte encryption key in the deploy environment.
4. Apply migration `20261209_01_add_event_ai.sql` to the isolated Ministry database and confirm the app runtime role can use the new tables.
5. Set `MINISTRY_EVENT_AI_ENABLED=true` and redeploy. Verify sign-in, plan-backed generation, filling the event form with mixed member and volunteer positions, and publication in staging using an eligible ChatGPT account.

## Data and access

An authenticated Ministry administrator grants consent in the event form and signs in on OpenAI’s site. Ministry verifies the callback and keeps access and refresh tokens encrypted server-side. **Disconnect ChatGPT** deletes the saved credentials in Ministry. The user can also manage grants through OpenAI.

The server extracts a generic event type and recognized duties, audience types, and spot counts. It sends only those values and fixed drafting instructions to the Responses endpoint. The request sets `store: false`. The prompt itself, ministry and user identities, exact date, location, title, and event description do not enter the provider request. Ministry does not log or save the raw drafting prompt.

ChatGPT returns the order of the proposed duties and a participation category. The server validates the output against the original extracted duties. The model has no app tools. The browser applies the proposal to the regular Create Event form, along with the event name and date or time it can read from the description locally. The administrator reviews the populated form and publishes through the existing Create Event workflow. This action controls when the event goes live and opens public volunteer signup.

If an account lacks plan access or the provider is unavailable, use the normal Create Event form. When event drafting is disabled, the Use AI button explains why and the normal Create Event form remains available.
