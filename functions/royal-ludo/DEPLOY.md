# Royal Ludo private-room beta — Appwrite deployment

The existing offline page, wallet, Rummy, Teen Patti and draw backend are unchanged. This is a separate free-play-only service and a separate, unlinked online preview.

## Provisioning (same Singapore Appwrite project)
Project: `6a7f2add0011a7bfc21a`. Existing database: `6a7f2d1d0035d9815939`.
Create a new collection/table ID `royal_ludo_events` (not rummy_games). Disable client row/document security grants and do not add any client read/write permissions. The function's server-side API key handles all reads/writes.

Create:
- room: string, size 6, required
- rev: integer, required, min 0
- state: string/text, size 8192, required
- index: key type `room_rev` with room ascending and rev descending. No personal profile fields.

Use the legacy Databases document endpoints exposed for the same collection. Each revision is an immutable document with a deterministic ID. The atomic create of that ID rejects a concurrent duplicate. Never change clients to write this collection directly.

Create a separate Appwrite Function with ID `royal_ludo_online`, name Royal Ludo Online, Node.js 22+ runtime, entry point `main.mjs`, root directory `functions/royal-ludo` from the GitHub repository on main. Execute permission: authenticated users only (not Any). Do not enable unauthenticated HTTP domains. Dynamic server API-key scopes: document/row read and write only. Do not use a client API key or paste credentials into GitHub. Environment variables `LUDO_DATABASE_ID` and `LUDO_COLLECTION_ID` may be omitted when using the values above. Do not redeploy the shared VC function.

Ensure the SDK client can execute this function using the existing Samrat account session, and verify that the existing website platform allows samratxtreme.online. Use test accounts in two separate browser sessions. No user IDs, login tokens or player information belong in logs or the repository.

## Before public link
- Check both 2-seat and 4-seat private rooms and WhatsApp invitation.
- Verify authenticated session, permission failures, browser refresh/rejoin, turn timeout and close. Test concurrent actions against actual Appwrite storage; local concurrency tests are not a substitute.
- Test mobile 2D/3D UI and dice tray. No public matchmaking/leaderboard in this first beta.
- Plan event-retention cleanup and per-user room creation throttling. Rooms expire after 24 hours in the service, but old documents are not automatically deleted. Polling is a beta design (2.6 seconds during visible active matches; slower when idle/hidden), not validated for high-scale use. Monitor free-tier usage before enabling broader access.
- Only link to the online page from existing game list once live verification succeeds.

Run unit tests in this folder: `node test.mjs`.
