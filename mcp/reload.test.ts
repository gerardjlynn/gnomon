import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loneVault } from "./testing.js";
import { VaultRegistry } from "./vault.js";
import type { VaultRegistration } from "./config.js";
import { openVault, watchVaultList } from "./reload.js";

/** A registry serving `first`, re-reading `list.current` the way the server re-reads vaults.json. */
async function running(first: VaultRegistration, list: { current: () => VaultRegistration[] }) {
  const registry = new VaultRegistry();
  await openVault(registry, first.name, first.path);
  watchVaultList(registry, () => list.current());
  return registry;
}

test("a vault added to the list after startup is served without a restart", async () => {
  const a = await loneVault("ana");
  const b = await loneVault("ana");
  try {
    const first = { name: "notes", path: a.seat.path };
    const list = { current: () => [first] };
    const registry = await running(first, list);
    await assert.rejects(registry.find("play"), /Unknown vault 'play'/);

    list.current = () => [first, { name: "play", path: b.seat.path }];
    const entry = await registry.find("play");
    assert.equal(entry.vault.path, b.seat.path);
    assert.deepEqual(registry.list(), ["notes", "play"]);
    assert.equal((await registry.find(undefined)).vault.path, a.seat.path, "the default does not move");
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("a name already being served is not pointed somewhere else", async () => {
  const a = await loneVault("ana");
  const b = await loneVault("ana");
  try {
    const first = { name: "notes", path: a.seat.path };
    const list = { current: () => [first] };
    const registry = await running(first, list);
    list.current = () => [{ name: "notes", path: b.seat.path }];
    assert.equal((await registry.find("notes")).vault.path, a.seat.path);
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("a vault removed from the list stays served until restart", async () => {
  const a = await loneVault("ana");
  try {
    const first = { name: "notes", path: a.seat.path };
    const list = { current: (): VaultRegistration[] => [first] };
    const registry = await running(first, list);
    list.current = () => [];
    assert.equal((await registry.find("notes")).vault.path, a.seat.path);
  } finally {
    await a.cleanup();
  }
});

test("a listed path that is not a directory is neither created nor served", async () => {
  const a = await loneVault("ana");
  try {
    const first = { name: "notes", path: a.seat.path };
    const missing = join(a.seat.path, "not-here");
    const list = { current: () => [first, { name: "ghost", path: missing }] };
    const registry = await running(first, list);
    await assert.rejects(registry.find("ghost"), /Unknown vault 'ghost'/);
    assert.equal(existsSync(missing), false);
  } finally {
    await a.cleanup();
  }
});

test("an unreadable list leaves the served vaults as they were", async () => {
  const a = await loneVault("ana");
  try {
    const first = { name: "notes", path: a.seat.path };
    const list = {
      current: (): VaultRegistration[] => {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    };
    const registry = await running(first, list);
    assert.equal((await registry.find("notes")).vault.path, a.seat.path);
    await assert.rejects(registry.find("play"), /Unknown vault 'play'/);
  } finally {
    await a.cleanup();
  }
});

test("an existing folder that is not a vault is neither written to nor served", async () => {
  const a = await loneVault("ana");
  const plain = await realpath(await mkdtemp(join(tmpdir(), "gnomon-test-plain-")));
  try {
    const first = { name: "notes", path: a.seat.path };
    const list = { current: () => [first, { name: "docs", path: plain }] };
    const registry = await running(first, list);
    await assert.rejects(registry.find("docs"), /Unknown vault 'docs'/);
    assert.deepEqual(readdirSync(plain), [], "nothing was scaffolded into it");
  } finally {
    await a.cleanup();
    await rm(plain, { recursive: true, force: true });
  }
});

test("a vault listed while another call is mid-refresh is still found", async () => {
  const a = await loneVault("ana");
  const b = await loneVault("ana");
  try {
    const first = { name: "notes", path: a.seat.path };
    const list = { current: () => [first] };
    const registry = await running(first, list);
    const earlier = registry.refresh(); // has already read the old list
    list.current = () => [first, { name: "play", path: b.seat.path }];
    const entry = await registry.find("play");
    await earlier;
    assert.equal(entry.vault.path, b.seat.path);
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});
