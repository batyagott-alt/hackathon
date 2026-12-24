# Visual instruction coordination

The visual workflow is coordinated server-side and does not add a transcript
Socket.IO or HTTP endpoint. `server/services/transcriptInstructionBridge.js`
owns one server-wide subscription to finalized transcripts and serializes
them by session before calling `processTranscript(transcript)` on the internal
coordinator exported by `services/instructionWorkflow.js`. It accepts the
existing `transcriptHandler` input shape only while the matching room is
active.

The coordinator uses the existing transcript result's `sessionId` and
`instructionId` to track one active visual instruction per room. It calls
`mediaSelection.resolveSelection()` only for a valid `MATCH`.
The same recognition result is published to the instruction TTS service with
the same `instructionId`, `transcriptIds`, and text. A replacement ID is
passed only when the previous TTS instruction remains active; canceled
instructions are not treated as active replacements. No second instruction
detector should process the same transcript.
No-match and model errors do not display media or stop room/audio handling.
Late results are discarded if the active instruction has changed or the room
has been cleaned up.

## Modes and dispatcher controls

The default mode is `controlled`. Automatic mode is disabled unless the server
is explicitly configured with `VISUAL_DEMO_MODE=true`; leave it unset or set it
to any other value outside demo deployments. Only a connected, authenticated
`dispatcher` may use these events:

- `visual:mode:get` — acknowledgement with the current mode.
- `visual:mode:set` — `{ "mode": "automatic" | "controlled" }`.
- `visual:approve` — `{ "instructionId": "..." }`, only for the current
  pending proposal in controlled mode or an approval-required proposal in automatic mode.
- `visual:cancel` — `{ "instructionId": "..." }`, clears the current
  visualization and suppresses it for that instruction.

Controlled mode sends `visual:proposal` to the dispatcher and sends
`visual:display` to the citizen only after approval. Automatic mode sends the
same `visual:proposal` to the dispatcher for preview/cancellation and sends
`visual:display` to the citizen without requiring approval only for catalog
items with `requiresDispatcherApproval: false`. Items marked as requiring
approval stay pending until the dispatcher approves them, including in
automatic mode. Both payloads preserve the media match fields and include the
recognized `text`. External links are always dispatcher-gated, and their
`linkDetails` and safety metadata remain in the proposal and display payload.
Per-item notes, display warnings, usage restrictions, and playback metadata are
also forwarded to the client; notes and restrictions are shown with the visual.
A new instruction clears the previous visualization.

The server validates each match's `medicalReviewStatus` and
`requiresDispatcherApproval` before publishing it. Unreviewed medical
prototypes and reference-checked-but-not-clinically-approved medical visuals
are blocked by default. A designated prototype deployment may set
`VISUAL_PROTOTYPE_DEMO_MODE=true`; this permits them only in controlled mode,
where a dispatcher must approve them. The dispatcher proposal and citizen
display include a prominent warning that the visual is not clinically approved
and for demonstration only. Medical prototype visuals are never displayed in
automatic mode.

The server reads the active catalog and checks local assets synchronously
before requesting a selection and again before creating a proposal. It rejects
duplicates, changed records, missing assets and matching `doNotMatch` phrases.
Deferred entries in `server/data/deferredMediaCatalog.json` remain excluded.
All 27 animations require prototype mode. The Israel-only AED locator remains
eligible by default. All 28 items require dispatcher approval. SVG playback
metadata and link restrictions come from the server catalog.

The legacy `/api/visual-match` endpoint returns JSON null for valid free-text
requests. The standalone demo explains the active-call requirement locally.

The dispatcher also receives `visual:no-match` or `visual:unavailable` with
`{ "sessionId": "...", "instructionId": "..." }` when the current instruction
has no valid visual match or the matching service fails. These events do not
affect the call.

A temporary participant disconnect clears visual state and invalidates pending
results without clearing transcript or conversation history. The same active
`instructionId` is not replayed after reconnect; a new instruction can be
processed normally. Ending a room drains finalized transcript work within a
bounded period, then clears the coordinator, transcription, translation, and
TTS state. If every participant stays disconnected through the configured
reconnection grace period, session cleanup ends the room as well. Repeating a
canceled instruction does not show it again; a new `instructionId` starts a
new proposal.

Visual matching does not synthesize or play TTS. Automatic visual mode never
approves TTS; instruction speech still requires the existing dispatcher
approval. Canceling or replacing an instruction clears its visual and TTS
state. Room controls and PCM use the existing Socket.IO connection, and the
transcript socket receives a server-derived identity only after authenticated
room join. Transcript content cannot be submitted through a client socket
control.
