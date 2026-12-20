# LiveAid speech and language integration

This integration leaves the existing `server.js` and `App.jsx` untouched.
Production code can use the transcript hook and UI components without importing
the Developer 2 preview.

## Production client imports

Developer 1 can attach transcript functionality to the existing shared
Socket.IO connection and render the transcript panel:

```jsx
import { useTranscript } from "./hooks/useTranscript.js";
import TranscriptPanel from "./components/TranscriptPanel.jsx";

function LiveConversation({ socket, sessionId, speaker }) {
  const live = useTranscript({ socket, sessionId, speaker });

  return (
    <TranscriptPanel
      transcripts={live.transcripts}
      translations={live.translations}
      translationErrors={live.translationErrors}
      instructions={live.instructions}
      speaker={speaker}
      onClear={live.clearTranscripts}
      onConfirmSpeech={live.confirmSpeech}
      onApproveInstruction={live.approveInstruction}
      onCancelInstruction={live.cancelInstruction}
    />
  );
}
```

Call `useTranscript` once for a given socket/session/speaker. Pass its state and
callbacks to child components rather than mounting a second hook instance;
each instance owns its own listeners and instruction player.

`useTranscript({ socket, sessionId, speaker })` subscribes to the existing
Socket.IO instance. It does not create, connect, disconnect, or take ownership
of that socket. On cleanup it calls `socket.off(event, itsOwnListener)` only
for handlers it registered. `speaker` must be `"dispatcher"` or `"citizen"`.

Developer 4 can import the language-profile UI. The parent passes through
`languageState` and `onOverride` from the single `useTranscript` instance; this
avoids adding duplicate socket listeners or audio players. The profile update
remains an ordinary application event:

```jsx
import { useState } from "react";
import LanguageProfilePanel from "./components/LanguageProfilePanel.jsx";

const languageOptions = ["en", "es", "fr", "he", "tr"];

function DispatcherLanguageSettings({
  socket,
  sessionId,
  languageState,
  onOverride
}) {
  const speaker = "dispatcher";
  const [profile, setProfile] = useState({
    primaryLanguage: "en",
    supportedLanguages: ["en", "fr", "he"]
  });

  function updateProfile(nextProfile) {
    setProfile(nextProfile);
    socket.emit("language:profile", { sessionId, profile: nextProfile }, (result) => {
      if (!result?.ok) console.error("Language profile update failed.");
    });
  }

  return (
    <LanguageProfilePanel
      speaker={speaker}
      profile={profile}
      languageState={languageState}
      languageOptions={languageOptions}
      onProfileChange={updateProfile}
      onOverride={onOverride}
    />
  );
}
```

The parent wires the two components to its one hook instance:

```jsx
const live = useTranscript({ socket, sessionId, speaker });
return (
  <>
    <TranscriptPanel
      transcripts={live.transcripts}
      translations={live.translations}
      translationErrors={live.translationErrors}
      instructions={live.instructions}
      speaker={speaker}
      onClear={live.clearTranscripts}
      onConfirmSpeech={live.confirmSpeech}
      onApproveInstruction={live.approveInstruction}
      onCancelInstruction={live.cancelInstruction}
    />
    <DispatcherLanguageSettings
      socket={socket}
      sessionId={sessionId}
      languageState={live.languageStates}
      onOverride={live.overrideLanguage}
    />
  </>
);
```

`TranscriptPanel` expects `transcripts`, `translations`, optional
`translationErrors`, `instructions`, `speaker`, `onClear`,
`onConfirmSpeech`, `onApproveInstruction`, and `onCancelInstruction`.
`LanguageProfilePanel` expects `speaker`, `profile`, `languageState`,
`languageOptions`, `onProfileChange`, and `onOverride`.
The shared application may supply its own styling; neither component depends
on `Developer2Preview.jsx`.

## Production server services

- `server/services/deepgramService.js` owns one multilingual Nova-3 WebSocket
  per session and speaker. Its existing configuration is unchanged.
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

## Reconnection and session lifecycle

Register each authenticated Socket.IO connection with its existing session and
participant identity:

```js
const {
  registerTranscriptSocket,
  endTranscriptionSession
} = require("./socket/transcriptSocket");

const unregister = registerTranscriptSocket(io, socket, {
  reconnectionGracePeriodMs: 30_000
});
```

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
this function only for permanent termination; use socket disconnect for
temporary participant loss.

## Developer 3 transcript subscription

Developer 3 should subscribe to final transcript events using the existing
service API. Every final transcript includes the agreed fields; interim
transcripts may have a null `transcriptId`. Speech boundaries remain separate
events and are emitted even when no new transcript text accompanies them.

```js
const { transcriptionService } =
  require("./services/transcriptionService");

const unsubscribe = transcriptionService.subscribeTranscripts(
  (transcript) => {
    // Final transcript IDs are stable for duplicates and unique across sessions.
    consumeTranscript(transcript);
  },
  { sessionId, finalizedOnly: true }
);

const unsubscribeSpeechStart = transcriptionService.on(
  "speech:start",
  (event) => consumeSpeechBoundary(event)
);
const unsubscribeSpeechEnd = transcriptionService.on(
  "speech:end",
  (event) => consumeSpeechBoundary(event)
);

// Call all three returned functions when the session is disposed.
```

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

## Developer 3 instruction handoff and replacement

The current handoff fields alone do not identify which active instruction a
new instruction replaces. Developer 3 must include the additional
`replacesInstructionId` field when publishing a replacement. Do not infer
order from `instructionId` strings.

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

Run the mock-only backend suite from the project root:

```powershell
node --test .\server\tests\*.test.js
```

The tests stub Deepgram and Azure boundaries; they do not make paid API calls.
