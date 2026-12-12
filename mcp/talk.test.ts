import { test } from "node:test";
import assert from "node:assert/strict";
import { loneVault } from "./testing.js";

test("the first post creates the talk page, titled after its article", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    await seat.vault.postToTalk("budget", "Travel line", "**~ana** · 2026-12-12\nToo low.");
    const page = await seat.read("talk/budget.md");
    assert.match(page, /^# Talk: Budget\n/);
    assert.match(page, /## Travel line\n\n\*\*~ana\*\* · 2026-12-12\nToo low\./);
  } finally {
    await cleanup();
  }
});

test("a later post leaves everything before it untouched", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    await seat.vault.postToTalk("budget", "Travel line", "**~ana** · 2026-12-12\nToo low.");
    const before = (await seat.read("talk/budget.md")).trimEnd();
    await seat.vault.postToTalk("budget", "Travel line", "**~lee** · 2026-12-12\nAgreed.");
    const after = await seat.read("talk/budget.md");
    assert.ok(after.startsWith(before), "earlier text was changed");
    assert.equal(after.match(/^## Travel line$/gm)?.length, 1, "the heading should not be repeated");
  } finally {
    await cleanup();
  }
});

/** The text of one thread: from its heading to the next heading or the end. */
function thread(page: string, heading: string): string {
  const parts = page.split(/(?=^## )/m);
  return parts.find((p) => p.startsWith(`## ${heading}\n`)) ?? "";
}

test("a reply to an older thread lands in that thread, not under the newest one", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    await seat.vault.postToTalk("budget", "Travel line", "**~ana** · 2026-12-12\nToo low.");
    await seat.vault.postToTalk("budget", "Software", "**~lee** · 2026-12-12\nRenewals are due.");
    const before = await seat.read("talk/budget.md");
    await seat.vault.postToTalk("budget", "Travel line", "**~lee** · 2026-12-12\nRaise it to 6,000.");
    const page = await seat.read("talk/budget.md");
    assert.match(thread(page, "Travel line"), /Raise it to 6,000\./);
    assert.doesNotMatch(thread(page, "Software"), /Raise it to 6,000\./);
    // Take the reply back out and the page is exactly what it was.
    assert.equal(page.replace("\n\n**~lee** · 2026-12-12\nRaise it to 6,000.", ""), before);
  } finally {
    await cleanup();
  }
});

test("a heading that is the start of another heading still gets its own thread", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    await seat.vault.postToTalk("budget", "Travel line", "**~ana** · 2026-12-12\nToo low.");
    await seat.vault.postToTalk("budget", "Travel", "**~lee** · 2026-12-12\nA different topic.");
    const page = await seat.read("talk/budget.md");
    assert.match(thread(page, "Travel"), /A different topic\./);
  } finally {
    await cleanup();
  }
});
