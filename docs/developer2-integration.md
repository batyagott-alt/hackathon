# LiveAid speech and language integration

The production server attaches transcript handling to the authenticated room
Socket.IO connection. The production room UI now uses the same socket for voice,
visual assistance, transcript, translation, language controls, and TTS.

## Production client wiring

`client/src/App.jsx` passes its existing room socket, session ID, and
authenticated role to `CallTranscriptPanels` while the room is active. The
component creates one `useTranscript` instance and renders `TranscriptPanel`
and `LanguageProfilePanel` for both roles. The dispatcher can update the
language profile and approve/cancel instructions; the citizen sees transcripts,
translations, and detected language state without dispatcher controls.

```jsx
<CallTranscriptPanels
  socket={socket}
  sessionId={room.sessionId}
  speaker={connectionInfo.role}
/>
```

`useTranscript` subscribes only to the supplied socket; it does not create,
connect, or disconnect a socket or microphone. Its listeners are removed on
component cleanup. Dispatcher language profiles are sent through
`language:profile` on initial connection, profile change, and reconnection.
Citizen views do not send a profile.

The existing actions preserve server approval requirements: translated speech
uses the dispatcher's **Confirm and prepare speech** control, and instruction
audio uses **Approve instruction audio**. The instruction player handles only
server-delivered `instruction:audio`; automatic visual mode does not approve or
start TTS. The App keeps the visual assistance components mounted alongside
these panels, and `/visual-demo` continues to use its standalone page.

## Production server services

- `server/services/deepgramService.js` manages one active Nova-3 WebSocket
  per session and speaker. `DEEPGRAM_TRANSCRIPTION_LANGUAGE` defaults to
  `multi` for automatic language detection and switching. Set it to a
  language code such as `he` to use a fixed language for both speakers.
  The service sends 16 kHz mono Linear16 PCM with `interim_results=true`,
  `smart_format=true`, and `endpointing=10` by default. Set
  `DEEPGRAM_ENDPOINTING_MS` to a positive safe integer in milliseconds
  to change the silence threshold for new streams. Invalid values reject
  stream startup. The request omits `punctuate` and `vad_events`. Smart
  formatting handles punctuation. No separate VAD events are requested.
  With a fixed language, that code is used if a result lacks language metadata.

  The instruction bridge waits 300 ms after a dispatcher speech endpoint.
  Further speech restarts the wait and adjacent final fragments are grouped
  for analysis only. Live captions and translation retain their original events.
  A Hebrew and English negation guard suppresses positive matches from
  recognized negative phrases. This heuristic cannot detect omitted words
  or guarantee correct interpretation. Explicit cancellation remains available.
  The dispatcher receives scoped `citizen:transcription` notices for the
  citizen's stream. Retry controls operate on the local speaker only.

  The profile panel reads the language mode and allowed codes via
  `transcription:settings`. Spoken languages are optional dispatcher hints.
  A missing or empty list leaves detection automatic in multilingual mode.
  Hints require `DEEPGRAM_LANGUAGE_HINTS_ENABLED=true` and take effect on
  the next stream. The client shows the hints sent when the stream opens.
  Reconnection notices use `transcription:connection`. The slow connection
  warning indicates at least three queued 100 ms chunks in the browser.
  It does not measure end-to-end latency.

### Isolated endpointing comparison

From the repository root run `node server/dev/compareEndpointing.js` to
print the four synthetic scenarios without network requests. Record each
phrase as raw mono 16 kHz signed 16-bit little-endian PCM (no WAV header)
in a private folder outside Git. Pause briefly after "Do not" and "אל".
Use the same recording for each setting. Only after approval for external
processing and usage charges, run
`node --env-file=server/.env server/dev/compareEndpointing.js --live <folder>`.
This sends 12 test streams to Deepgram and passes results through the
instruction analyzer and visual matcher. Use only staged speech without
personal data. The benchmark never writes application settings.

Compare first text and first final latency from the start of playback,
word error rate (WER), fragment and endpoint counts, and visual matches.
An instruction match on a negated phrase fails even if later cancelled.
Positive examples should produce one open-door match. Inspect the results
manually for missing negation even if no visual was triggered. These four
cases are a smoke test, not a general accuracy estimate.
- `server/services/languageService.js` stabilizes language from final results,
  supports dispatcher overrides, and assigns transcript IDs from one
  service-wide counter. Duplicate final delivery reuses the original ID.
- `server/services/transcriptionService.js` coordinates the stream and
  language services. `subscribeTranscripts(listener, filters)` returns an
  unsubscribe function; `filters` can include `sessionId`, `speaker`, and
  `finalizedOnly`.
- `server/services/translationService.js` and `ttsService.js` retain their
  existing provider implementations and behavior.
- `server/services/instructionTtsService.js` isolates instruction lifecycle,
  translation matching, and instruction-specific TTS state.
- `server/socket/transcriptSocket.js` validates participant context, routes
  existing transcript/translation events, and enforces instruction state.
- `server/services/transcriptInstructionBridge.js` owns one server-wide
  finalized-transcript subscription and coordinates audio draining and
  permanent cleanup. Recognition results retain the existing stale-analysis
  protection when model requests complete out of order.
- `server/server.js` registers `registerTranscriptSocket` only after
  `room:join` validates the participant token. It derives `participantId`
  server-side from the authenticated session and role; clients cannot choose
  the transcription identity.

The existing PCM stream is consumed from `audio:start`, `audio:chunk`, and
`audio:end` on the room's existing socket. The audio format is unchanged. Successful `audio:start` acknowledgements include a server-issued `streamId`. The `audio:end` payload accepts an optional `streamId` for scoped cleanup; legacy callers may omit it. Audio chunks are sent reliably rather than using volatile emits. Room signaling validates chunks while the transcript socket
forwards each chunk once to transcription. Room termination waits for stream
closure and a bounded drain of pending finalized-transcript processing.

## Reconnection and session lifecycle

In production, the authenticated room-join flow registers each socket
internally. Applications must not set `socket.data.liveAidParticipant`, call
`registerTranscriptSocket` themselves, or send participant identity fields
from the client.

`reconnectionGracePeriodMs` is optional (default `30_000`) and can also be set
for the server process with `LIVEAID_RECONNECTION_GRACE_PERIOD_MS`. A temporary
disconnect closes only that socket's stream and retains the participant role
and session state for the grace period. Reconnection must use the same
authenticated `sessionId`, speaker, and `participantId`; it cancels the pending
grace timer. A different participant cannot take over a disconnected role
during that period.

After reconnecting, send the existing `audio:start` event again. Its new stream
starts with sequence `0` and receives a new `streamId`. If the old stream is
still closing, the service waits for its close before opening the replacement.
Closing an old socket's stream is scoped to its original `streamId`, so delayed
cleanup cannot close the replacement.

The server retains up to 200 finalized transcript records per session in
memory only. `useTranscript` registers its `transcript:update` listener and
then requests recovery with `transcript:resume` on each socket connection,
passing its authenticated `sessionId` and speaker. The server verifies both
values and returns the history using the existing `transcript:update` event.
Direct Socket.IO integrations should make the same request after registering
their listener:

```js
socket.emit("transcript:resume", { sessionId, speaker }, (result) => {
  if (!result?.ok) handleResumeError(result);
});
```

`useTranscript` upserts by `(sessionId, transcriptId)`, so replayed records do
not create duplicate transcript entries. History is session-scoped, bounded,
and removed when the session ends; it is not written to disk.

Temporary participant disconnect is not permanent session termination. When
all participants disconnect, the configured grace period begins. If nobody
reconnects before it expires, the server ends the session. A session owner can
also explicitly and permanently end it:

```js
await endTranscriptionSession(sessionId);
```

`endTranscriptionSession(sessionId)` is idempotent and cleans up Deepgram
streams, language state, transcript history, translations, TTS, instructions,
pending TTS timers, participant state, and the reconnection timer. It
disconnects session sockets and rejects late reconnects. A bounded in-memory
tombstone cache prevents recently ended sessions from being reopened. Call
this function only for permanent termination; production room termination
invokes it after draining final transcripts. The transcription session's
`session:cleaned` lifecycle event also ends the room when the reconnection
grace period expires. Use socket disconnect for temporary participant loss.

## Instruction detection and handoff

The server installs exactly one finalized-transcript subscription through
`transcriptInstructionBridge.js` and forwards final records to
`instructionWorkflow.processTranscript()`. Existing transcript-handler
revision checks discard stale analysis results when model requests complete
out of order. The coordinator's single recognition result is shared with
visual matching and `publishInstruction`/`cancelInstruction`; do not add a
second instruction detector subscription. Interim transcripts are not passed
to instruction detection. Speech boundaries remain separate events.

The final transcript shape remains:

```js
{
  sessionId,
  transcriptId,
  speaker,
  text,
  language,
  isFinal,
  speechFinal,
  confidence,
  timestamp
}
```

Existing Socket.IO event names are unchanged, including `transcript:update`,
`speech:start`, `speech:end`, `instruction:update`, `instruction:audio`, and
`instruction:cancelled`.

## Internal instruction handoff contract

The production server bridge invokes this existing internal contract with the
same recognized `sessionId`, `instructionId`, `transcriptIds`, and `text` for
visual matching and instruction TTS. It passes `replacesInstructionId` when
the prior instruction is still active in TTS; already-cancelled instructions
are not named as active replacements. It routes detected cancellation to
both cleanup paths. A visual cancellation also cancels the matching pending
TTS instruction.
Automatic visual mode only changes display behavior; it never approves or
starts TTS. Existing dispatcher approval for TTS remains required.

Do not infer replacement order from `instructionId` strings. The detector
provides `replacesInstructionId` explicitly, and the bridge preserves it when
the instruction remains active in TTS.

```js
const {
  publishInstruction,
  cancelInstruction
} = require("./socket/transcriptSocket");

// First active instruction in the session:
publishInstruction(io, {
  sessionId,
  instructionId: "instruction-a",
  transcriptIds: ["dispatcher-transcript-17"],
  text: "Move to the safe entrance."
});

// Explicitly replaces the current active instruction:
publishInstruction(io, {
  sessionId,
  instructionId: "instruction-b",
  replacesInstructionId: "instruction-a",
  transcriptIds: ["dispatcher-transcript-18"],
  text: "Use the north entrance instead."
});

cancelInstruction(io, { sessionId, instructionId: "instruction-b" });
```

The first instruction may omit `replacesInstructionId`. If a session already
has an active instruction, a new ID must name that exact active ID in
`replacesInstructionId`; a missing or stale value is rejected. Replacement
supersedes the previous instruction, cancels its pending generation, clears
its server-side audio, and broadcasts `instruction:cancelled` for the
superseded ID. Superseded instructions cannot be approved or played. A delayed
cancellation for an older ID affects only that ID and never the current one.
Duplicate cancellations are idempotent.

Cancellation from a connected dispatcher uses
`instruction:cancelled` with `{ sessionId, instructionId }`. Trusted server code
may call `cancelInstruction(io, payload)`. Cancellation does not cancel
ordinary conversation translation or TTS.

### Instruction translation safety

Instruction TTS uses only a verified existing conversation translation whose
`transcriptId`, original text, source language, and target language match. If
the source and target languages match, the original text may be spoken in that
same language. If they differ, the exact original wording must have a matching
successful translation before generation is allowed. Otherwise approval
returns `INSTRUCTION_TRANSLATION_PENDING`; retry after the ordinary
`translation:update` arrives. Instruction text that is a paraphrase or does
not exactly match one of its supplied `transcriptIds` is not synthesized.
No translation is fabricated and no additional provider is called.

## Production and preview-only files

Production integration components:

- `client/src/App.jsx` — owns the room socket and mounts the in-call panels.
- `client/src/components/CallTranscriptPanels.jsx` and
  `client/src/components/CallTranscriptPanels.css` — compose the transcript
  and language UI around one hook instance.
- `client/src/services/callLanguageProfile.js` — reapplies dispatcher profile
  state on the existing socket after connection or reconnection.
- `client/src/hooks/useTranscript.js` — reusable hook for an existing socket.
- `client/src/services/transcriptState.js` — session/speaker/stream-scoped
  interim state and bounded final transcript history.
- `client/src/services/translationDisplayStatus.js` — user-facing translation
  progress states without exposing provider diagnostics.
- `client/src/services/instructionAudioPlayer.js` — instruction-only playback
  queue and cancellation.
- `client/src/components/TranscriptPanel.jsx` — transcript, translation status,
  and dispatcher-only instruction controls.
- `client/src/components/LanguageProfilePanel.jsx` — language profile and
  override UI.
- The listed `server/services/` and `server/socket/` modules above.

Preview-only files:

- `client/src/preview/useLiveAidSession.js` — owns the preview socket and
  microphone/AudioWorklet capture; do not use it in production.
- `client/src/Developer2Preview.jsx` and
  `client/src/styles/developer2-preview.css` — standalone preview UI/styles.
- `client/src/developer2PreviewEntry.jsx`,
  `client/developer2-preview.html`, and `client/public/pcm-worklet.js` —
  preview Vite entry and audio worklet.
- `server/tests/developer2PreviewServer.js` and
  `server/tests/microphoneDemo.html` — local development demo assets.

The preview loads its server URL from `VITE_LIVEAID_SOCKET_URL`, falling back
to `http://127.0.0.1:3002`. Production code must use the shared socket injected
by its owner; it must not copy this address or create another socket.

## Local preview

1. Copy `server/.env.example` to `server/.env` and add server-only credentials.
   Never place credentials in Vite variables or browser code.
2. From the project root, build the separate preview entry:

   ```powershell
   Set-Location .\client
   npm run build
   Set-Location ..
   ```

3. Start the loopback-only preview backend:

   ```powershell
   node .\server\tests\developer2PreviewServer.js
   ```

4. Open `http://127.0.0.1:3002`. Use **Open citizen view** to create a second
   tab in the same local preview session.
5. Press **Start microphone** to explicitly start a Deepgram stream. Build,
   tests, and opening the page do not call paid APIs.

The preview server loads `server/.env` by explicit path and binds only to
`127.0.0.1`. Its query-based role assignment is for local preview only and
must not be copied into production authentication. Audio is streamed in memory
and is not persisted.

## Validation

Run the mock-only server suite and client checks:

```powershell
Set-Location .\server
$tests = Get-ChildItem .\tests\*.test.js |
  Where-Object { $_.Name -ne "visualMatching.test.js" } |
  ForEach-Object { $_.FullName }
node --test $tests
Set-Location ..\client
npm test
npm run lint
npm run build
```

Tests mock the external Deepgram, Azure, and AI dependencies; Socket.IO
integration tests use real local clients. They do not make paid API calls.
`visualMatching.test.js` loads the external matching model and is run
separately when its model dependency is available.
