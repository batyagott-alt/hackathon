# LiveAid call management, voice, and audio streaming

## Run locally

For the English hackathon demo, run `npm run demo:en` in `server` in place
of `npm start`. See the [demo settings and measured limitations](server/docs/englishDemo.md).

1. Start the server: `cd server`, then `npm start`.
2. In another terminal, start the client: `cd client`, then `npm run dev`.
3. Open the Vite URL, create a call, and open the citizen join link in a second browser window.
4. Once both participants are connected, select **Enable Microphone** in each window and grant microphone access. Audio streaming starts after permission is granted; mute sends silence chunks.

Run the server tests with `cd server` followed by `npm test`.
Run the client tests with `cd client` followed by `npm test`; use `npm run build` and `npm run lint` there to validate the client.

Rooms and participant credentials are held in server memory and are cleared when the server restarts.
Ending a call asks both connected participants to stop their audio streams. The server waits for their
audio-end events and shutdown acknowledgements before disconnecting them, with a five-second timeout
for unexpected disconnects or missing acknowledgements.

## Local audio receiver

Stop the regular server and run `cd server`, then `npm run dev:audio-receiver`. This starts the same local room and Socket.IO server with a temporary receiver for `audio:start`, `audio:chunk`, and `audio:end`. In the regular server, `audio:end` may include the server-issued `streamId` so a retry closes only the stream that originally started. The receiver verifies speaker identity, chunk size, sequence continuity, and stream endings, and prints metadata summaries only after the room ends or an unexpected disconnect occurs. Its report distinguishes normal completion from missing audio-end events. It never saves or logs audio content. Start the client normally and test with a dispatcher and a citizen in two browser windows.

The client uses a public STUN server by default. Override the ICE configuration in `client/.env.local`, for example:

```env
VITE_ICE_SERVERS='[{"urls":"stun:stun.example.org:3478"}]'
```

For TURN, use provider-issued temporary credentials. Values exposed through `VITE_ICE_SERVERS` are delivered to browsers and must not contain long-lived secrets.
