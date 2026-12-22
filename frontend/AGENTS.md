# Frontend Agent Notes

## Scope
- Applies to everything under `frontend/`.
- Frontend stack: Angular standalone components + WebRTC audio + WebSocket signaling.

## Run And Test
- Install deps: `npm ci`
- Dev server: `npm start`
- Build: `npm run build`
- Tests: `npm test -- --watch=false --browsers=ChromeHeadless`

## Code Rules
- Keep room behavior fail-fast: unhealthy local connection/audio should drop the current user from the call.
- Keep controls minimal: mute, speaker volume, mic level.
- Avoid reconnect/recovery loops unless explicitly requested. Exception: when the mobile microphone track ends, `RoomComponent` recovers it immediately, also while the page is hidden, retrying on a bounded backoff (2s, 4s, 8s, 16s, 30s) and on return to the foreground. A failed attempt while visible drops the user.
- Exception, requested by the user: signaling reconnect keeps trying after 1, 2, 4, 8 s and then every 10 s (14 attempts, about 115 s), abandons a socket stuck connecting for 10 s, and retries at once on `online` or on return to the foreground. The server holds the participant for `Room__DisconnectGraceSeconds` (default 45). A rejoin after a completed join resumes the session: live peers are kept, the others receive `participant-resumed`, and only peers that are not live are rebuilt.
- Close a socket that the client abandons with `4000`. A `1000` or `1001` close removes the participant without grace.
- A raw track `mute` only sets `AudioService.microphoneSuspended$`; it never releases the microphone or drops the user. While the microphone is interrupted, rejoin sends a muted join and the unmute is announced after recovery.
- Keep `index.html` non-cached in deployment setup; hashed JS/CSS can be cached long-term.

## Safety Checks Before Commit
- Angular build passes.
- Unit tests pass.
- Multi-user smoke test: join room from two browsers and verify bidirectional audio, mute, and clean leave.
