import { test } from "node:test";
import assert from "node:assert/strict";
import { git, loneVault, post, sharedVault } from "./testing.js";

test("two people post to different talk pages and both reach the shared vault", async () => {
  const v = await sharedVault(["ana", "lee"]);
  try {
    const { ana, lee } = v.seats;
    const a = await post(ana, "budget", "Travel line", "Too low.");
    const l = await post(lee, "hiring", "Timing", "Wait until March.");
    assert.equal(a.pushed, true);
    assert.equal(l.pushed, true);
    assert.equal(l.pulledChanges, true, "lee was behind ana and should have pulled her commit");
    const files = await git(v.origin, "ls-tree", "-r", "--name-only", "main");
    assert.match(files, /talk\/budget\.md/);
    assert.match(files, /talk\/hiring\.md/);
  } finally {
    await v.cleanup();
  }
});

test("two people post to the same talk page at once and both entries are kept", async () => {
  const v = await sharedVault(["ana", "lee"]);
  try {
    const { ana, lee } = v.seats;
    await post(ana, "budget", "Travel line", "Opening note.");
    await git(lee.path, "pull", "-q", "origin", "main");
    // Both now write from the same starting point.
    const a = await post(ana, "budget", "Travel line", "Ana says raise it.");
    const l = await post(lee, "budget", "Travel line", "Lee says hold it.");
    assert.equal(a.pushed, true);
    assert.equal(l.conflict, undefined, "talk pages should merge, not conflict");
    assert.equal(l.pushed, true);
    const page = await git(v.origin, "show", "main:talk/budget.md");
    assert.match(page, /Opening note\./);
    assert.match(page, /Ana says raise it\./);
    assert.match(page, /Lee says hold it\./);
    assert.doesNotMatch(page, /<<<<<<<|>>>>>>>/);
  } finally {
    await v.cleanup();
  }
});

test("two people change the same article: the second stops for a person and nothing is lost", async () => {
  const v = await sharedVault(["ana", "lee"]);
  try {
    const { ana, lee } = v.seats;
    await ana.write("articles/budget.md", (await ana.read("articles/budget.md")).replace("4,000", "6,000"));
    const a = await ana.git.commitAndSync({ message: "edit: ana", files: ["articles/budget.md"] });
    await lee.write("articles/budget.md", (await lee.read("articles/budget.md")).replace("4,000", "3,000"));
    const l = await lee.git.commitAndSync({ message: "edit: lee", files: ["articles/budget.md"] });

    assert.equal(a.pushed, true);
    assert.equal(l.pushed, false);
    assert.deepEqual(l.conflict?.files, ["articles/budget.md"]);
    // Ana's version is the shared one; Lee's commit survives locally; his tree is clean.
    assert.match(await git(v.origin, "show", "main:articles/budget.md"), /6,000/);
    assert.equal(await git(lee.path, "rev-parse", "HEAD"), l.sha);
    assert.match(await lee.read("articles/budget.md"), /3,000/);
    assert.equal(await git(lee.path, "status", "--porcelain"), "");
  } finally {
    await v.cleanup();
  }
});

test("push:false keeps the commit local", async () => {
  const v = await sharedVault(["ana"]);
  try {
    const before = await git(v.origin, "rev-parse", "main");
    const r = await post(v.seats.ana, "budget", "Travel line", "Held.", false);
    assert.equal(r.pushed, false);
    assert.equal(await git(v.origin, "rev-parse", "main"), before);
    assert.equal(await git(v.seats.ana.path, "rev-parse", "HEAD"), r.sha);
  } finally {
    await v.cleanup();
  }
});

test("with no remote the commit is kept and the problem is reported", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    const r = await post(seat, "budget", "Travel line", "Alone.");
    assert.equal(r.pushed, false);
    assert.ok(r.pushError, "expected a pushError");
    assert.equal(await git(seat.path, "rev-parse", "HEAD"), r.sha);
  } finally {
    await cleanup();
  }
});

test("someone's unsaved edit elsewhere doesn't block a sync, and survives it", async () => {
  const v = await sharedVault(["ana", "lee"]);
  try {
    const { ana, lee } = v.seats;
    await post(ana, "budget", "Travel line", "From ana.");
    // Lee has an uncommitted change to the article when his gnome posts.
    await lee.write("articles/budget.md", (await lee.read("articles/budget.md")) + "Lee's half-written line.\n");
    const l = await post(lee, "hiring", "Timing", "From lee.");
    assert.equal(l.pushed, true);
    assert.match(await lee.read("articles/budget.md"), /half-written/);
  } finally {
    await v.cleanup();
  }
});
