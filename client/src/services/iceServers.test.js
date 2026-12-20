import assert from "node:assert/strict";
import test from "node:test";
import { parseIceServers } from "./iceServers.js";

test("uses a public STUN server when no custom ICE servers are configured", () => {
  assert.deepEqual(parseIceServers(""), [
    { urls: "stun:stun.l.google.com:19302" }
  ]);
});

test("accepts configured STUN and TURN server lists", () => {
  const iceServers = [
    { urls: ["stun:stun.example.org:3478"] },
    {
      urls: "turn:turn.example.org:3478",
      username: "temporary-user",
      credential: "temporary-credential"
    }
  ];

  assert.deepEqual(parseIceServers(JSON.stringify(iceServers)), iceServers);
});

test("rejects malformed or invalid ICE server configuration", () => {
  assert.throws(() => parseIceServers("{"), /valid JSON array/);
  assert.throws(() => parseIceServers(JSON.stringify({ urls: "stun:example.org" })));
  assert.throws(() => parseIceServers(JSON.stringify([{ urls: [] }])));
});
