import assert from "node:assert/strict";
import test from "node:test";
import { termiiConfigFromEnv } from "../src/termii.js";

test("Termii is disabled when no provider settings are present", () => {
  assert.equal(termiiConfigFromEnv({}), null);
});

test("Termii configuration defaults to the transactional DND channel", () => {
  assert.deepEqual(termiiConfigFromEnv({
    TERMII_BASE_URL: "https://api.ng.termii.com/",
    TERMII_API_KEY: "test-key",
    TERMII_SENDER_ID: "LoanOffice",
  }), {
    baseUrl: "https://api.ng.termii.com",
    apiKey: "test-key",
    senderId: "LoanOffice",
    channel: "dnd",
  });
});

test("partial Termii configuration fails explicitly instead of looking unconfigured", () => {
  assert.throws(
    () => termiiConfigFromEnv({ TERMII_API_KEY: "test-key" }),
    /must be configured together/,
  );
});
