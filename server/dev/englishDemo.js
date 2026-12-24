"use strict";

// Only npm run demo:en preloads these overrides, before server.js loads dotenv.
process.env.DEEPGRAM_ENDPOINTING_MS = "150";
process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE = "en";
