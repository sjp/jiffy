// Headless unit test for the playback engine.
//
// Run: `npm test`. The engine's clock is injected, so we drive the rAF loop
// deterministically with a fake clock — no real requestAnimationFrame needed.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createEngine } from "./engine.ts";

// ---- fake clock ----------------------------------------------------------
let t = 0;
let pending: (() => void) | null = null;
const clock = {
  now: () => t,
  schedule: (cb: () => void) => {
    pending = cb;
    return 1;
  },
  cancel: () => {
    pending = null;
  },
};
/** Advance wall-clock to `newT` and run the one queued rAF callback. */
function runTickAt(newT: number) {
  t = newT;
  const cb = pending;
  pending = null;
  if (cb) cb();
}

// Two 100ms frames; cumulative end-times [100, 200]; duration 200.
const frames = [
  { time: 100, delay: 100 },
  { time: 200, delay: 100 },
];

const engine = createEngine(frames, 200, clock);

// Record every state pushed to subscribers.
const log: unknown[] = [];
const unsubscribe = engine.subscribe((s) => log.push(s));

// Each case builds on the state the one before it left the shared engine in.
// (`st`, not `t`: `t` is the fake clock's time.)
await test("the shared engine plays, pauses, steps and seeks", async (st) => {
  await st.test("it starts paused on frame 0 with the defaults", () => {
    assert.deepEqual(engine.state, {
      playing: false,
      index: 0,
      frameCount: 2,
      currentTime: 0,
      duration: 200,
      loop: true,
      repeat: Infinity,
      speed: 1,
      reverse: false,
      pingpong: false,
    });
  });

  await st.test("playback advances across frame boundaries and loops", () => {
    t = 0;
    engine.play();
    assert.equal(engine.state.playing, true, "playing after play()");

    runTickAt(50); // within frame 0 — no index change, no extra notify
    assert.equal(engine.state.index, 0, "still frame 0 at t=50");

    runTickAt(100); // crosses into frame 1
    assert.equal(engine.state.index, 1, "frame 1 at t=100");

    runTickAt(200); // reaches duration → wraps to frame 0 (loop)
    assert.equal(engine.state.index, 0, "wrapped to frame 0 at t=200");
    assert.equal(engine.state.currentTime, 0, "clock wrapped to 0");

    // Notifications happened on: play, cross→1, wrap→0 (not on the t=50 tick).
    assert.equal(log.length, 3, "one notify per state change, not per tick");
  });

  await st.test("pause halts advancement", () => {
    engine.pause();
    assert.equal(engine.state.playing, false, "paused");
    const afterPause = log.length;
    runTickAt(500); // no pending callback — nothing should happen
    assert.equal(log.length, afterPause, "no notifications after pause");
  });

  await st.test("step clamps at both ends", () => {
    engine.seekToIndex(0);
    engine.step(1);
    assert.equal(engine.state.index, 1, "step +1 → frame 1");
    assert.equal(engine.state.currentTime, 100, "currentTime = start of frame 1");
    engine.step(1); // clamp at last frame
    assert.equal(engine.state.index, 1, "step +1 clamps at last frame");
    engine.step(-1);
    assert.equal(engine.state.index, 0, "step -1 → frame 0");
    engine.step(-1); // clamp at first frame
    assert.equal(engine.state.index, 0, "step -1 clamps at first frame");
  });

  await st.test("seekToTime maps time to index and clamps out-of-range", () => {
    engine.seekToTime(150);
    assert.equal(engine.state.index, 1, "seekToTime(150) → frame 1");
    assert.equal(engine.state.currentTime, 150, "currentTime is continuous");
    engine.seekToTime(9999);
    assert.equal(engine.state.index, 1, "seekToTime past end clamps to last frame");
    assert.equal(engine.state.currentTime, 200, "clamped to duration");
    engine.seekToTime(-5);
    assert.equal(engine.state.index, 0, "seekToTime below 0 clamps to frame 0");
    assert.equal(engine.state.currentTime, 0, "clamped to 0");
  });

  await st.test("seekToIndex clamps", () => {
    engine.seekToIndex(99);
    assert.equal(engine.state.index, 1, "seekToIndex past end clamps");
    engine.seekToIndex(-1);
    assert.equal(engine.state.index, 0, "seekToIndex below 0 clamps");
  });

  await st.test("play() while on the last frame restarts from 0", () => {
    engine.seekToIndex(1);
    t = 1000;
    engine.play();
    assert.equal(engine.state.index, 0, "play() at end restarts at frame 0");
    assert.equal(engine.state.currentTime, 0, "restart clock = 0");
    engine.pause();
  });

  await st.test("unsubscribe stops the callbacks", () => {
    const before = log.length;
    unsubscribe();
    engine.play();
    engine.step(1);
    assert.equal(log.length, before, "no callbacks after unsubscribe");
  });
});

await test("loop off parks on the last frame at the end instead of wrapping", () => {
  const once = createEngine(frames, 200, clock);
  assert.equal(once.state.loop, true, "loops by default");
  once.setLoop(false);
  assert.equal(once.state.loop, false, "setLoop(false) disables looping");

  t = 0;
  once.play();
  runTickAt(100); // into frame 1
  assert.equal(once.state.index, 1, "frame 1 at t=100");
  runTickAt(200); // reaches the end
  assert.equal(once.state.index, 1, "parks on the last frame (no wrap)");
  assert.equal(once.state.playing, false, "stops playing at the end");
  assert.equal(once.state.currentTime, 200, "clock parked at duration");

  // play() at the end replays from the start.
  t = 300;
  once.play();
  assert.equal(once.state.index, 0, "play() after end replays from frame 0");
  assert.equal(once.state.playing, true, "playing again after replay");
  once.pause();
});

// What the image itself declared (GIF NETSCAPE count, APNG num_plays, …): the
// engine counts wraps and stops, instead of treating any count as "forever".
const twice = createEngine(frames, 200, clock);
// Each case builds on the repeat budget the one before it left.
await test("a finite repeat count parks after the last declared pass", async (st) => {
  await st.test("the declared passes play, then it parks", () => {
    twice.setRepeat(1); // one repeat = two plays
    assert.equal(twice.state.loop, true, "a repeating image reads as looping");
    assert.equal(twice.state.repeat, 1, "the declared count is visible in state");

    t = 0;
    twice.play();
    runTickAt(200); // end of the first pass → spends the one repeat and wraps
    assert.equal(twice.state.playing, true, "still playing: a repeat was left");
    assert.equal(twice.state.index, 0, "wrapped back to frame 0");
    assert.equal(twice.state.repeat, 0, "the repeat was spent");
    runTickAt(400); // end of the second pass → nothing left
    assert.equal(twice.state.playing, false, "stops after the declared repeats");
    assert.equal(twice.state.index, 1, "parks on the last frame");
  });

  await st.test("the play button replays the whole thing, budget and all", () => {
    t = 500;
    twice.play();
    assert.equal(twice.state.repeat, 1, "replaying refills the repeat budget");
    twice.pause();
  });

  // The Loop toggle is an override, not a mirror of the count. Its default is
  // read back from `loop`, so applySettings re-asserting `true` on an unrelated
  // change must leave a finite count alone...
  await st.test("the Loop toggle overrides the count only when turned off and on again", () => {
    twice.setLoop(true);
    assert.equal(twice.state.repeat, 1, "setLoop(true) on a repeating image is a no-op");
    // ...but turning it off and on again is a deliberate override: play forever.
    twice.setLoop(false);
    assert.equal(twice.state.repeat, 0, "setLoop(false) → play once");
    assert.equal(twice.state.loop, false, "…and reads back as not looping");
    twice.setLoop(true);
    assert.equal(twice.state.repeat, Infinity, "setLoop(true) overrides with forever");
  });
});

await test("a one-shot image (repeat 0) parks at the end", () => {
  const declaredOnce = createEngine(frames, 200, clock);
  declaredOnce.setRepeat(0);
  assert.equal(declaredOnce.state.loop, false, "repeat 0 reads as not looping");
  t = 0;
  declaredOnce.play();
  runTickAt(200);
  assert.equal(declaredOnce.state.playing, false, "repeat 0 stops at the end");
});

// Background tabs pause rAF, so the first tick back can see a gap of many
// durations. The engine caps how far one tick moves the clock (at least 250ms,
// or the longest frame delay), so playback picks up where it left off and
// spends at most one repeat, rather than landing somewhere arbitrary with the
// repeats that the gap covered never counted.
await test("a long gap between ticks resumes instead of skipping ahead", () => {
  const resumed = createEngine(frames, 200, clock);
  resumed.setRepeat(2);
  t = 0;
  resumed.play();
  runTickAt(50);
  runTickAt(50 + 10 * 200); // ten whole durations pass in one tick
  assert.equal(resumed.state.playing, true, "still playing after the gap");
  assert.equal(resumed.state.repeat, 1, "the gap spends at most one repeat");
  assert.equal(resumed.state.currentTime, 100, "the clock moved by the cap, not the gap");
  resumed.pause();
});

// The cap never cuts a normal tick short: a frame longer than 250ms still
// advances by its full delay in one tick.
await test("the cap never cuts a normal tick short", () => {
  const slowFrames = createEngine(
    [
      { time: 1000, delay: 1000 },
      { time: 1100, delay: 100 },
    ],
    1100,
    clock,
  );
  t = 0;
  slowFrames.play();
  runTickAt(1000);
  assert.equal(slowFrames.state.index, 1, "a 1s tick crosses a 1s frame");
  assert.equal(slowFrames.state.currentTime, 1000, "uncapped up to the longest delay");
  slowFrames.pause();
});

// At 2× a 100ms wall-clock delta moves the position 200ms, so one tick jumps
// straight across frame 0 into frame 1.
const fast = createEngine(frames, 200, clock);
// The second case reads the speed the first one set.
await test("speed scales how fast the clock advances", async (st) => {
  await st.test("at 2× a tick moves the position twice as far", () => {
    assert.equal(fast.state.speed, 1, "speed defaults to 1");
    fast.setSpeed(2);
    assert.equal(fast.state.speed, 2, "setSpeed(2) updates the rate");

    t = 0;
    fast.play();
    runTickAt(50); // 50ms wall → 100ms position → into frame 1
    assert.equal(fast.state.index, 1, "at 2× a 50ms tick reaches frame 1");
    assert.equal(fast.state.currentTime, 100, "position advanced by delta × speed");
    fast.pause();
  });

  // Non-positive / NaN rates are ignored so the loop can't stall or reverse.
  await st.test("non-positive rates are ignored", () => {
    fast.setSpeed(0);
    assert.equal(fast.state.speed, 2, "setSpeed(0) ignored");
    fast.setSpeed(-1);
    assert.equal(fast.state.speed, 2, "negative speed ignored");
  });
});

// A fractional rate slows playback: 50ms wall at 0.5× → 25ms position.
await test("a fractional rate slows playback", () => {
  const slow = createEngine(frames, 200, clock);
  slow.setSpeed(0.5);
  t = 0;
  slow.play();
  runTickAt(50); // 50ms wall → 25ms position → still frame 0
  assert.equal(slow.state.index, 0, "at 0.5× a 50ms tick stays on frame 0");
  assert.equal(slow.state.currentTime, 25, "position advanced at half rate");
  slow.pause();
});

// With loop on, hitting the start wraps back to the end and keeps playing.
await test("reverse runs the clock backwards and wraps with loop on", () => {
  const rev = createEngine(frames, 200, clock);
  rev.setReverse(true);
  assert.equal(rev.state.reverse, true, "setReverse(true) updates state");

  // Seek to the very end, then play backwards.
  rev.seekToTime(200);
  t = 0;
  rev.play();
  runTickAt(50); // 200 → 150, still frame 1
  assert.equal(rev.state.index, 1, "reverse: at 150 still on frame 1");
  runTickAt(120); // 150 → 80, into frame 0
  assert.equal(rev.state.index, 0, "reverse: crossed back into frame 0");
  runTickAt(220); // 80 → -20 → wraps to 180 (loop on), back on frame 1
  assert.equal(rev.state.index, 1, "reverse + loop wraps from start back to end");
  assert.equal(rev.state.currentTime, 180, "reverse wrap lands at duration - 20");
  rev.pause();
});

// Reverse + loop OFF parks on the first frame and stops.
await test("reverse with loop off parks on the first frame", () => {
  const revOnce = createEngine(frames, 200, clock);
  revOnce.setReverse(true);
  revOnce.setLoop(false);
  revOnce.seekToTime(200);
  t = 0;
  revOnce.play();
  runTickAt(250); // run past the start
  assert.equal(revOnce.state.index, 0, "reverse, no loop: parks on frame 0");
  assert.equal(revOnce.state.playing, false, "reverse, no loop: stops at start");
  assert.equal(revOnce.state.currentTime, 0, "clock parked at 0");
  // play() while parked at the reverse-end replays from the far edge (the end).
  t = 300;
  revOnce.play();
  assert.equal(revOnce.state.index, 1, "reverse replay restarts from the last frame");
  assert.equal(revOnce.state.currentTime, 200, "reverse replay clock = duration");
  revOnce.pause();
});

await test("ping-pong bounces between the ends forever, ignoring loop", () => {
  const pp = createEngine(frames, 200, clock);
  pp.setLoop(false); // ping-pong repeats regardless of loop
  pp.setPingPong(true);
  assert.equal(pp.state.pingpong, true, "setPingPong(true) updates state");

  t = 0;
  pp.play();
  runTickAt(100); // 0 → 100, frame 1
  assert.equal(pp.state.index, 1, "ping-pong: forward into frame 1");
  runTickAt(250); // 100 → 250 → bounce at 200, dir flips, still playing
  assert.equal(pp.state.playing, true, "ping-pong keeps playing past the end");
  runTickAt(300); // now moving backward: 200 → 150
  assert.equal(pp.state.index, 1, "ping-pong: heading back, on frame 1 at 150");
  runTickAt(450); // 150 → 0, bounce at the start back to forward
  assert.equal(pp.state.playing, true, "ping-pong bounces at the start too");
  assert.equal(pp.state.index, 0, "ping-pong: turned around on frame 0");
  pp.pause();
});

// play() on an end in ping-pong bounces off it instead of replaying from the
// far edge. Paused while heading back, then sent to frame 0: plays forward.
await test("play() on frame 0 in ping-pong heads forward", () => {
  const ppHome = createEngine(frames, 200, clock);
  ppHome.setPingPong(true);
  t = 0;
  ppHome.play();
  runTickAt(150); // 0 → 150, frame 1
  runTickAt(250); // 150 → bounce at 200, heading back
  runTickAt(300); // 200 → 150, still moving backward
  ppHome.pause();
  ppHome.seekToIndex(0);
  t = 400;
  ppHome.play();
  assert.equal(ppHome.state.index, 0, "ping-pong: play on frame 0 stays there");
  assert.equal(ppHome.state.currentTime, 0, "ping-pong: play on frame 0 keeps the clock");
  runTickAt(500); // 0 → 100, forward
  assert.equal(ppHome.state.index, 1, "ping-pong: play on frame 0 heads forward");
  assert.equal(ppHome.state.currentTime, 100, "ping-pong: clock moved forward from 0");
  ppHome.pause();
});

// Mirror: paused while heading forward, then sent to the last frame: plays back.
await test("play() on the last frame in ping-pong heads backward", () => {
  const ppEnd = createEngine(frames, 200, clock);
  ppEnd.setPingPong(true);
  t = 0;
  ppEnd.play();
  runTickAt(50); // 0 → 50, still forward
  ppEnd.pause();
  ppEnd.seekToIndex(1);
  t = 100;
  ppEnd.play();
  assert.equal(ppEnd.state.index, 1, "ping-pong: play on the last frame stays there");
  assert.equal(ppEnd.state.currentTime, 100, "ping-pong: play on the last frame keeps the clock");
  runTickAt(150); // 100 → 50, backward
  assert.equal(ppEnd.state.index, 0, "ping-pong: play on the last frame heads backward");
  assert.equal(ppEnd.state.currentTime, 50, "ping-pong: clock moved backward from the last frame");
  ppEnd.pause();
});

// Mutually exclusive at the engine level too: enabling one resets direction so
// the live behaviour matches whichever was turned on last.
await test("enabling ping-pong after reverse takes over the direction", () => {
  const dirEngine = createEngine(frames, 200, clock);
  dirEngine.setReverse(true);
  assert.equal(dirEngine.state.reverse, true, "reverse on");
  dirEngine.setPingPong(true); // pingpong begins forward
  dirEngine.seekToIndex(0);
  t = 0;
  dirEngine.play();
  runTickAt(100); // forward despite reverse still set, because pingpong drives dir
  assert.equal(dirEngine.state.index, 1, "pingpong takes over direction (forward)");
  dirEngine.pause();
});
