import { test } from "node:test";
import assert from "node:assert/strict";
import { git, loneVault, post } from "./testing.js";
import { formatGroom, gatherGroom, lastGroomRun, signersOf, GROOM_TALK_SLUG } from "./groom.js";
import { lint } from "./lint.js";

/** A stand-in for the model: one dimension per word, so shared words score high. */
const WORDS = ["budget", "travel", "spending", "garden", "roses", "soil"];
async function wordEmbedder(texts: string[]): Promise<number[][]> {
  return texts.map((t) => {
    const v = WORDS.map((w) => (t.toLowerCase().includes(w) ? 1 : 0));
    const len = Math.hypot(...v) || 1;
    return v.map((x) => x / len);
  });
}

const page = (title: string, updated: string, body: string, type = "concept") =>
  `---\ntitle: ${title}\ntype: ${type}\nstatus: current\ncreated: ${updated}\nupdated: ${updated}\n---\n${body}\n`;

test("old sources and old pages are listed for a re-check; works and recent pages are not", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    const today = new Date().toISOString().slice(0, 10);
    await seat.write("sources/fares.md", `---\nslug: fares\nretrieved: 2020-01-01\n---\nFares table.\n`);
    await seat.write("articles/old-notes.md", page("Old notes", "2021-03-01", "Travel spending."));
    await seat.write("articles/poem.md", page("Poem", "2021-03-01", "Roses.", "work"));
    await seat.write("articles/fresh.md", page("Fresh", today, "Soil."));
    const m = await gatherGroom("solo", seat.vault, [], { embedder: wordEmbedder });
    const found = m.stale.map((s) => `${s.kind}:${s.slug}`);
    assert.deepEqual(found.sort(), ["page:old-notes", "source:fares"]);
  } finally {
    await cleanup();
  }
});

test("a page about the same thing in another vault is a near match; an unrelated one is not", async () => {
  const a = await loneVault("ana");
  const b = await loneVault("lee");
  try {
    await a.seat.write("articles/trips.md", page("Trips", "2026-12-01", "Travel spending and the budget."));
    await b.seat.write("articles/budget.md", page("Budget", "2026-12-01", "The travel budget and spending."));
    await b.seat.write("articles/garden.md", page("Garden", "2026-12-01", "Roses want good soil."));
    const m = await gatherGroom("mine", a.seat.vault, [{ name: "theirs", path: b.seat.path }], {
      embedder: wordEmbedder,
    });
    const pairs = m.matches.map((x) => `${x.slug}~${x.otherVault}/${x.otherSlug}`);
    assert.ok(pairs.includes("trips~theirs/budget"), pairs.join(", "));
    assert.ok(!pairs.some((p) => p.endsWith("/garden")), "the garden page should not match");
    assert.deepEqual(m.size.overlap[0].vault, "theirs");
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("signatures are counted by person, a gnome under the person it works for", () => {
  const signers = signersOf([
    "## Travel\n\n**~ana** · 2026-12-12\nToo low.\n\n**~ana's gnome (model-x)** · 2026-12-12\nNoted.\n",
    "## Software\n\n**~lee** · 2026-12-12\nRenewals.\n\n**~gnome (model-x)** · 2026-11-01\nOld form.\n",
  ]);
  assert.deepEqual(signers, [
    { person: "", own: 0, gnome: 1 },
    { person: "ana", own: 1, gnome: 1 },
    { person: "lee", own: 1, gnome: 0 },
  ]);
});

test("with one person signing, the differing-terms pass is skipped; with two it is not", async () => {
  const { seat, cleanup } = await loneVault("ana");
  try {
    await post(seat, "budget", "Travel line", "Too low.", false);
    const one = formatGroom(await gatherGroom("solo", seat.vault, [], { embedder: wordEmbedder }));
    assert.match(one, /One person writes here.*Skip this pass/);
    await seat.vault.postToTalk("budget", "Travel line", "**~lee** · 2026-12-12\nBudget means the whole year.");
    const two = formatGroom(await gatherGroom("solo", seat.vault, [], { embedder: wordEmbedder }));
    assert.match(two, /More than one person signs here/);
    assert.match(two, /Never choose between them/);
  } finally {
    await cleanup();
  }
});

test("the last run's summary comes back, so the next run can leave those things alone", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    const sig = "**~ana's gnome (model-x)** · ";
    await seat.vault.postToTalk(GROOM_TALK_SLUG, "Groom run 2026-11-01", `${sig}2026-11-01\nAsked about fares.`);
    await seat.vault.postToTalk(GROOM_TALK_SLUG, "Another matter", `${sig}2026-11-15\nUnrelated.`);
    await seat.vault.postToTalk(GROOM_TALK_SLUG, "Groom run 2026-12-01", `${sig}2026-12-01\nAsked about old-notes.`);
    const m = await gatherGroom("solo", seat.vault, [], { embedder: wordEmbedder });
    assert.equal(m.lastRun?.date, "2026-12-01");
    assert.match(m.lastRun!.text, /Asked about old-notes\./);
    assert.doesNotMatch(m.lastRun!.text, /fares|Unrelated/);
    assert.equal(lastGroomRun("# Talk: _lint\n"), undefined);
    // The vault-level talk page has no article, and lint does not call it orphaned.
    const orphans = (await lint(seat.vault)).filter((f) => f.message.includes(`talk/${GROOM_TALK_SLUG}.md`));
    assert.deepEqual(orphans, []);
  } finally {
    await cleanup();
  }
});

test("gathering changes nothing that git tracks", async () => {
  const { seat, cleanup } = await loneVault();
  try {
    await seat.write(".gitignore", ".gnomon/\n");
    await git(seat.path, "add", "-A");
    await git(seat.path, "commit", "-q", "-m", "ignore the index");
    const head = await git(seat.path, "rev-parse", "HEAD");
    const text = formatGroom(await gatherGroom("solo", seat.vault, [], { embedder: wordEmbedder }));
    assert.match(text, /Write only to talk pages/);
    assert.equal(await git(seat.path, "status", "--porcelain"), "");
    assert.equal(await git(seat.path, "rev-parse", "HEAD"), head);
  } finally {
    await cleanup();
  }
});
