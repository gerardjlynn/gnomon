import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanPersonName, gnomeSignature, personSignature } from "./signature.js";

test("a named person signs as themselves", () => {
  assert.equal(personSignature("ana"), "~ana");
});

test("a named person's gnome says whose it is and which model", () => {
  assert.equal(gnomeSignature("ana", "model-x"), "~ana's gnome (model-x)");
});

test("with no name, the single-user forms are kept", () => {
  assert.equal(personSignature(""), "~user");
  assert.equal(gnomeSignature("", "model-x"), "~gnome (model-x)");
  assert.equal(gnomeSignature(""), "~gnome (unknown-model)");
});

test("names can't break the signature line", () => {
  assert.equal(cleanPersonName(" **Ana**\n~Lee "), "Ana Lee");
});

test("named signatures match the site's activity-feed pattern", () => {
  const pattern = /^>?\s*\*\*([^*]*~[^*]+)\*\*\s+·\s+(\d{4}-\d{2}-\d{2})/;
  const line = `**${gnomeSignature("ana", "model-x")}** · 2026-12-12`;
  assert.equal(line.match(pattern)?.[1], "~ana's gnome (model-x)");
});
