# English hackathon demo

From the repository root, start the server with

```sh
npm --prefix server start
```

Both dispatcher and citizen Deepgram streams use Nova-3 English
(`language=en`) with `endpointing=150`. `npm start` preloads those settings
before dotenv; the transcription service also enforces them directly. Legacy
environment values such as `DEEPGRAM_TRANSCRIPTION_LANGUAGE=multi`,
`DEEPGRAM_TRANSCRIPTION_LANGUAGE=he`, `DEEPGRAM_ENDPOINTING_MS=10`, or
`DEEPGRAM_LANGUAGE_HINTS_ENABLED=true` cannot switch the service away from
English or change endpointing. No translation is requested in this submission;
the original English transcript remains visible. Configure `DEEPGRAM_API_KEY`
in the server environment as usual.

## Recorded comparison

Four identical English recordings were replayed once per setting with
Deepgram Nova-3 in English mode. All 12 connections succeeded. Audio sent
totaled 112.152 seconds (1.869 minutes), including trailing silence. The
local Bridge used a mock analysis receiver. No other external AI provider
was called.

| Endpointing | Word error rate | Final text segments | Mean time to final text | Mean time to analysis handoff |
| --- | --- | --- | --- | --- |
| 10 ms | 6.25% | 14 | 471 ms | 779 ms |
| 150 ms | 6.25% | 13 | 650 ms | 952 ms |
| 300 ms | 6.25% | 13 | 768 ms | 1,075 ms |

Times start at the estimated end of speech in each recording and exclude
model inference. Accuracy was identical across settings (2.04% word error
after normalizing contractions). At 150 and 300 ms, the initial instruction
and its correction arrived together. The demo uses 150 ms for that continuity
with less delay than 300 ms. These are single runs on a small sample.

## Split negation in the recorded experiment

All three settings separated “Don't” from “open the door.” At 150 ms the
two final results arrived 1,788 ms apart, beyond the Bridge's 300 ms window.
The mock receiver saw separate groups. The experiment did not evaluate a
live model's decision or show that a visual was approved. For the demo,
say the prohibition and its action together and verify the complete
instruction before approval.

### Protection added after the experiment

The Bridge holds a standalone dispatcher “don't” or “do not” for the next
segment in the same session, stream and provider epoch. It keeps both source
IDs and waits 300 ms after a punctuated continuation or 600 ms otherwise. The prefix
alone triggers no provider call.

The coordinator blocks approval and automatic display while the target is
unresolved. Grounded cancellation clears the original visual. A validated
unrelated prohibition can restore approval, and a grounded replacement gets
its own ID. A failed or incomplete analysis cannot unlock a held proposal.
After an interruption, repeat the full instruction or cancel the old visual.
This protection covers standalone English prefixes, not arbitrary fragments.
It was verified with mocks, without repeating the live experiment.
