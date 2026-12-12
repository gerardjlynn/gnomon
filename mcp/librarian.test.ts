import { test } from "node:test";
import assert from "node:assert/strict";
import { compactTalk } from "./librarian.js";
import { git, loneVault } from "./testing.js";

const PAGE = `# Talk: Budget

---

## Travel line

**Status:** resolved 2026-01-10
**Decision:** Raise travel to 6,000.

**~ana** · 2026-01-05
Too low. Last year ran 12% over.

**~lee** · 2026-01-10
Agreed, with a cap.

---

## Software

**~lee** · 2026-01-06
Renewals are due. Still open.

---

## Hiring

**Status:** resolved 2026-12-10
**Decision:** Wait until March.

**~ana** · 2026-12-10
Settled this week.
`;

async function setUp() {
  const v = await loneVault();
  await v.seat.write("talk/budget.md", PAGE);
  await git(v.seat.path, "add", "-A");
  await git(v.seat.path, "commit", "-q", "-m", "talk");
  return v;
}

test("compaction shortens old settled threads, keeps their decision, and leaves the rest alone", async () => {
  const { seat, cleanup } = await setUp();
  try {
    const r = await compactTalk({
      vault: seat.vault, git: seat.git, slug: "budget",
      thresholdDays: 30, modelId: "model-x", today: new Date("2026-12-12T00:00:00Z"),
    });
    assert.equal(r.compactedCount, 1);
    assert.equal(r.threads[0].heading, "Travel line");

    const page = await seat.read("talk/budget.md");
    // The old settled thread: decision kept, discussion gone.
    assert.match(page, /## Travel line\n\n\*\*Status:\*\* resolved 2026-01-10\n\*\*Decision:\*\* Raise travel to 6,000\./);
    assert.doesNotMatch(page, /Last year ran 12% over/);
    // The open thread and the recently settled one are word for word as they were.
    assert.ok(page.includes("## Software\n\n**~lee** · 2026-01-06\nRenewals are due. Still open.\n"));
    assert.ok(page.includes("## Hiring\n\n**Status:** resolved 2026-12-10\n**Decision:** Wait until March.\n\n**~ana** · 2026-12-10\nSettled this week.\n"));
    // It says who compacted it.
    assert.match(page, /Compacted by ~solo's gnome \(model-x\) on 2026-12-12/);
  } finally {
    await cleanup();
  }
});

test("what compaction removed can be read back from git at the commit it names", async () => {
  const { seat, cleanup } = await setUp();
  try {
    const r = await compactTalk({
      vault: seat.vault, git: seat.git, slug: "budget",
      thresholdDays: 30, today: new Date("2026-12-12T00:00:00Z"),
    });
    const page = await seat.read("talk/budget.md");
    const pointer = page.match(/`git show ([0-9a-f]+):([^`]+)`/);
    assert.ok(pointer, "the compacted thread should point at its original");
    assert.equal(pointer[1], r.sourceSha);
    assert.equal(await git(seat.path, "show", `${pointer[1]}:${pointer[2]}`), PAGE.trim());
  } finally {
    await cleanup();
  }
});

test("with nothing old and settled, compaction changes nothing", async () => {
  const { seat, cleanup } = await setUp();
  try {
    const head = await git(seat.path, "rev-parse", "HEAD");
    const r = await compactTalk({
      vault: seat.vault, git: seat.git, slug: "budget",
      thresholdDays: 400, today: new Date("2026-12-12T00:00:00Z"),
    });
    assert.equal(r.compactedCount, 0);
    assert.equal(await seat.read("talk/budget.md"), PAGE);
    assert.equal(await git(seat.path, "rev-parse", "HEAD"), head);
  } finally {
    await cleanup();
  }
});
