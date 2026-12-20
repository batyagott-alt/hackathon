"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

test("instruction playback cancellation stops only its audio and prevents replay", async () => {
  const { createInstructionAudioPlayer } = await import(
    "../../client/src/services/instructionAudioPlayer.js"
  );
  const players = [];
  const revokedUrls = [];
  class MockAudio {
    constructor(url) {
      this.url = url;
      this.currentTime = 0;
      this.paused = false;
      players.push(this);
    }

    play() {
      return Promise.resolve();
    }

    pause() {
      this.paused = true;
    }
  }
  let nextUrl = 0;
  const player = createInstructionAudioPlayer({
    Audio: MockAudio,
    urlApi: {
      createObjectURL() {
        nextUrl += 1;
        return `blob:instruction-${nextUrl}`;
      },
      revokeObjectURL(url) {
        revokedUrls.push(url);
      }
    }
  });
  const older = {
    sessionId: "playback-session",
    instructionId: "older",
    audio: Buffer.from([1])
  };
  const newer = { ...older, instructionId: "newer", audio: Buffer.from([2]) };

  assert.equal(player.enqueue(older), true);
  assert.equal(player.enqueue(newer), true);
  assert.deepEqual(player.getState(), {
    activeInstructionId: "older",
    queuedInstructionIds: ["newer"]
  });
  assert.equal(player.cancel({
    sessionId: "playback-session",
    instructionId: "older"
  }), true);
  assert.equal(player.cancel({
    sessionId: "playback-session",
    instructionId: "older"
  }), false);
  assert.equal(players[0].paused, true);
  assert.deepEqual(player.getState(), {
    activeInstructionId: "newer",
    queuedInstructionIds: []
  });
  assert.equal(player.enqueue(older), false);
  assert.equal(player.cancel({
    sessionId: "different-session",
    instructionId: "newer"
  }), true);
  assert.equal(player.getState().activeInstructionId, "newer");
  assert.deepEqual(revokedUrls, ["blob:instruction-1"]);
  player.cleanup();
});

test("instruction playback releases an object URL when player construction fails", async () => {
  const { createInstructionAudioPlayer } = await import(
    "../../client/src/services/instructionAudioPlayer.js"
  );
  const revokedUrls = [];
  const errors = [];
  const player = createInstructionAudioPlayer({
    Audio() {
      throw new Error("Audio is unavailable.");
    },
    urlApi: {
      createObjectURL() {
        return "blob:failed-player";
      },
      revokeObjectURL(url) {
        revokedUrls.push(url);
      }
    },
    onError(error) {
      errors.push(error);
    }
  });

  assert.equal(player.enqueue({
    sessionId: "failed-player-session",
    instructionId: "failed-player",
    audio: Buffer.from([1])
  }), true);
  assert.deepEqual(revokedUrls, ["blob:failed-player"]);
  assert.equal(errors.length, 1);
  assert.equal(player.getState().activeInstructionId, null);
});
