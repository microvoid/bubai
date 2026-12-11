import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { computeNextDialogActionIndex } from "./dialogActionNavigation";

describe("computeNextDialogActionIndex", () => {
  it("moves horizontally with wrap-around in LTR", () => {
    assert.equal(computeNextDialogActionIndex(0, 3, "ArrowRight", false), 1);
    assert.equal(computeNextDialogActionIndex(1, 3, "ArrowRight", false), 2);
    assert.equal(computeNextDialogActionIndex(2, 3, "ArrowRight", false), 0);
    assert.equal(computeNextDialogActionIndex(0, 3, "ArrowLeft", false), 2);
    assert.equal(computeNextDialogActionIndex(2, 3, "ArrowLeft", false), 1);
  });

  it("reverses arrow direction in RTL while preserving Home/End", () => {
    assert.equal(computeNextDialogActionIndex(0, 3, "ArrowRight", true), 2);
    assert.equal(computeNextDialogActionIndex(0, 3, "ArrowLeft", true), 1);
    assert.equal(computeNextDialogActionIndex(1, 3, "Home", true), 0);
    assert.equal(computeNextDialogActionIndex(1, 3, "End", true), 2);
  });

  it("handles Home/End and empty collections safely", () => {
    assert.equal(computeNextDialogActionIndex(2, 3, "Home", false), 0);
    assert.equal(computeNextDialogActionIndex(0, 3, "End", false), 2);
    assert.equal(computeNextDialogActionIndex(0, 0, "ArrowRight", false), -1);
  });
});
