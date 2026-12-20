# Visual instruction coordination

The visual workflow is coordinated server-side and does not add a transcript
Socket.IO or HTTP endpoint. The future speech/transcription integration calls
`processTranscript(transcript)` on the internal coordinator exported by
`services/instructionWorkflow.js`. It accepts the existing
`transcriptHandler` input shape only while the matching room is active.

The coordinator uses the existing transcript result's `sessionId` and
`instructionId` to track one active visual instruction per room. It calls
`visualMatchingService.matchVisualInstruction()` only for a valid `MATCH`.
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
  pending proposal in controlled mode.
- `visual:cancel` — `{ "instructionId": "..." }`, clears the current
  visualization and suppresses it for that instruction.

Controlled mode sends `visual:proposal` to the dispatcher and sends
`visual:display` to the citizen only after approval. Automatic mode sends the
same `visual:proposal` to the dispatcher for preview/cancellation and sends
`visual:display` to the citizen without requiring approval. Both payloads
preserve the media match fields and include the recognized `text`. A new
instruction clears the previous visualization.

The dispatcher also receives `visual:no-match` or `visual:unavailable` with
`{ "sessionId": "...", "instructionId": "..." }` when the current instruction
has no valid visual match or the matching service fails. These events do not
affect the call.

A temporary participant disconnect clears visual state and invalidates pending
results without clearing transcript or conversation history. The same active
`instructionId` is not replayed after reconnect; a new instruction can be
processed normally. Ending a room clears the coordinator and transcript state.
Repeating a canceled instruction does not show it again; a new `instructionId`
starts a new proposal.

The coordinator does not call or alter TTS. Existing TTS approval and playback
remain independent. Room controls use the existing Socket.IO connection and
the role stored by the authenticated room-join flow. Transcript content cannot
be submitted through the new socket controls.
