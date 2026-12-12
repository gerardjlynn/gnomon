import { test } from "node:test";
import assert from "node:assert/strict";
import { git, loneVault, post, sharedVault } from "./testing.js";
import { editReport } from "./git.js";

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

test("a gnome commit takes only its own files; a person's staged work stays theirs", async () => {
  const v = await sharedVault(["ana"]);
  try {
    const { ana } = v.seats;
    await ana.write("articles/budget.md", "---\ntitle: Budget\ntype: note\nstatus: stub\n---\nTravel is 9,000.\n");
    await git(ana.path, "add", "articles/budget.md");
    const r = await post(ana, "hiring", "Timing", "Wait until March.");
    assert.equal(r.pushed, true);
    assert.equal(await git(ana.path, "show", "--name-only", "--format=", r.sha), "talk/hiring.md");
    // The person's edit is still staged, uncommitted, and has not reached the shared vault.
    assert.equal(await git(ana.path, "diff", "--cached", "--name-only"), "articles/budget.md");
    assert.match(await git(v.origin, "show", "main:articles/budget.md"), /4,000/);
  } finally {
    await v.cleanup();
  }
});

test("on a branch other than main, nothing is pushed and the result says so", async () => {
  const v = await sharedVault(["ana"]);
  try {
    const { ana } = v.seats;
    const before = await git(v.origin, "rev-parse", "main");
    await git(ana.path, "checkout", "-q", "-b", "draft");
    const r = await post(ana, "budget", "Travel line", "Too low.");
    assert.equal(r.pushed, false, "reported pushed, but main did not move");
    assert.match(r.pushError ?? "", /draft/);
    assert.equal(await git(v.origin, "rev-parse", "main"), before);
    assert.equal(await git(ana.path, "rev-parse", "--abbrev-ref", "HEAD"), "draft");
    assert.equal(await git(ana.path, "rev-parse", "HEAD"), r.sha, "the commit is kept on the branch");
  } finally {
    await v.cleanup();
  }
});

test("an edit whose talk notice did not sync says so", async () => {
  const v = await sharedVault(["ana"]);
  try {
    const { ana } = v.seats;
    await ana.write("articles/budget.md", "---\ntitle: Budget\ntype: note\nstatus: stub\n---\nTravel is 6,000.\n");
    const edit = await ana.git.commitAndSync({ message: "edit: raise travel", files: ["articles/budget.md"] });
    assert.equal(edit.pushed, true);
    // The remote goes away between the edit and its notice.
    await git(ana.path, "remote", "set-url", "origin", `${v.root}/gone.git`);
    const notice = await post(ana, "budget", "Edit 2026-12-12", "Applied.");
    assert.equal(notice.pushed, false);
    const text = editReport(edit, notice);
    assert.match(text, /Edit committed and pushed/);
    assert.match(text, /Talk notice committed as [0-9a-f]{7}; not pushed/);
  } finally {
    await v.cleanup();
  }
});

test("a slug with a glob character commits only the file of that name", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    await seat.write("talk/a.md", "# Talk: a\n");
    await seat.write("talk/[ab].md", "# Talk: odd\n");
    const r = await seat.git.commitAndSync({ message: "talk: odd", files: ["talk/[ab].md"], push: false });
    assert.equal(await git(seat.path, "show", "--name-only", "--format=", r.sha), "talk/[ab].md");
  } finally {
    await cleanup();
  }
});

test("a detached checkout is not pushed either, and is called that", async () => {
  const v = await sharedVault(["ana"]);
  try {
    const { ana } = v.seats;
    await git(ana.path, "checkout", "-q", "--detach");
    const r = await post(ana, "budget", "Travel line", "Too low.");
    assert.equal(r.pushed, false);
    assert.match(r.pushError ?? "", /detached/);
  } finally {
    await v.cleanup();
  }
});
