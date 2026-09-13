# Task 5 audio readiness and track replacement

Status: PASS

Implemented:

- `AudioService` signals microphone ready only after processed track, gain graph, running context, and sender replacement.
- `PeerConnectionService.replaceLocalTrack` snapshots matching senders and awaits every `replaceTrack`.
- Raw capture stays live as gain-graph input. Public local stream carries destination output only.
  Cleanup stops raw and processed tracks, then releases graph resources idempotently.
- Request generation rejects superseded capture completion.
- Suspended contexts attempt resume. Resume failure clears readiness and reports `room.micUserInteraction`.
- Mic level updates current gain node only.
- Peer test fake now provides `close`, so cleanup does not corrupt later clock tests.

TDD evidence:

- RED: focused audio and peer tests failed 8 intended assertions. Missing sender replacement, raw stop, readiness ordering, suspended failure, gain update, cleanup behavior.
- GREEN: `npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/audio.service.spec.ts --include=src/app/services/peer-connection.service.spec.ts --include=src/app/services/peer-orchestrator.service.spec.ts` passed 30/30 after final lifecycle regression.
- Build: `npm run build` passed. Output: `frontend/dist/frontend`.
- Diff check: `git diff --check` passed. Existing CRLF warnings only.

Final review regression evidence:

- RED: audio lifecycle tests failed because raw capture stopped after replacement and cleanup left processed output live.
- GREEN: `requestMicrophoneAccess_KeepsRawSourceLiveAndExposesOnlyProcessedOutput` proves raw source stays live, graph connects source to gain to destination, and public stream exposes processed output only.
- `cleanup_IsIdempotentAndStopsRawAndProcessedTracks` proves both tracks stop once at cleanup.

Scope preserved: no staging, commit, deletion outside Task 5 replacement, or revert. Other dirty work remains untouched.
