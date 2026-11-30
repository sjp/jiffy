// Unit test for formatTime: the sub-minute / m:ss switch and its rounding.
import assert from "node:assert/strict";

import { formatTime } from "./time.ts";

assert.equal(formatTime(0), "0.0s");
assert.equal(formatTime(1234), "1.2s");
assert.equal(formatTime(59_900), "59.9s");
assert.equal(formatTime(59_940), "59.9s", "rounds down below the switch");
// 59.95s–59.99s round to a whole minute, so they must print as m:ss, not 60.0s.
assert.equal(formatTime(59_950), "1:00", "rounds up into m:ss");
assert.equal(formatTime(59_999), "1:00");
assert.equal(formatTime(60_000), "1:00");
assert.equal(formatTime(65_000), "1:05");
assert.equal(formatTime(125_000), "2:05");
for (let ms = 0; ms < 120_000; ms += 7) {
  assert.notEqual(formatTime(ms), "60.0s", `no 60.0s at ${ms}ms`);
}

console.log("time.test: OK");
