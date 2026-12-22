import assert from "node:assert/strict";
import { test } from "node:test";
import { configUrl, midFromScript, parseConfig } from "../widget/src/config.ts";

test("missing, disabled or broken config renders nothing", () => {
  for (const raw of [null, undefined, "", 42, [], {}, { enabled: false, message: "x" }, { enabled: true }, { enabled: true, message: "  " }]) {
    assert.equal(parseConfig(raw), null, JSON.stringify(raw));
  }
});

test("valid config is used and bad colours fall back", () => {
  assert.deepEqual(parseConfig({ enabled: true, message: " Sale ", backgroundColor: "#ff0000", textColor: "#00ff00" }), {
    message: "Sale",
    backgroundColor: "#ff0000",
    textColor: "#00ff00",
  });
  assert.deepEqual(parseConfig({ enabled: true, message: "Sale", backgroundColor: "red;position:fixed", textColor: 1 }), {
    message: "Sale",
    backgroundColor: "#111827",
    textColor: "#ffffff",
  });
});

test("config URL needs a valid merchant id", () => {
  assert.equal(configUrl("https://cdn.example/cdn/", "starter", "m123"), "https://cdn.example/cdn/starter/m123/config.json");
  assert.equal(configUrl("https://cdn.example/cdn", "starter", ""), null);
  assert.equal(configUrl("https://cdn.example/cdn", "starter", "../etc"), null);
});

test("merchant id comes from data-mid, then the script src", () => {
  assert.equal(midFromScript("https://x/widget.js?mid=abc", "def"), "def");
  assert.equal(midFromScript("https://x/widget.js?mid=abc", undefined), "abc");
  assert.equal(midFromScript("not a url", undefined), "");
  assert.equal(midFromScript(undefined, undefined), "");
});
