/**
 * Groom — gathers what a gnome needs to tidy one vault, and writes nothing.
 *
 * The groom task has four passes: stale research, correspondences with
 * other vaults, uses of a term that differ between people, and whether
 * the vault should be closed or merged. This module collects the
 * material for each from what the server already has (lint's age
 * checks, the meaning-search indexes, the signatures on talk entries)
 * and hands it to the gnome with the rules of the task.
 *
 * The rule for every pass: the gnome reads widely, writes only to talk
 * pages, and a person decides. Nothing here edits, moves or deletes.
 */

import { Vault, todayISO } from "./vault.js";
import { lint, daysSince } from "./lint.js";
import { nearMatchesAcross, type Embedder, type NearMatch } from "./semantic.js";

/** The vault-level talk page lint already uses; each run leaves its summary there. */
export const GROOM_TALK_SLUG = "_lint";
/** Heading of a run's summary thread, followed by the date. */
export const GROOM_RUN_HEADING = "Groom run";

export interface StaleItem {
  kind: "source" | "page" | "stub";
  slug: string;
  days: number;
  note: string;
}

export interface Signer {
  /** The person's name, or "" for the unnamed forms `~user` and `~gnome (…)`. */
  person: string;
  own: number; // entries signed by the person
  gnome: number; // entries signed by a gnome working for them
}

export interface GroomMaterial {
  vault: string;
  date: string;
  staleDays: number;
  stale: StaleItem[];
  matches: NearMatch[];
  /** All near matches found; `matches` holds the closest of them. */
  matchCount: number;
  matchError?: string;
  signers: Signer[];
  size: {
    pages: number;
    byStatus: Record<string, number>;
    sources: number;
    talkPages: number;
    lastUpdated?: string;
    /** Other vaults, with how many of this vault's pages have a near match there. */
    overlap: Array<{ vault: string; pages: number }>;
  };
  lastRun?: { date: string; text: string };
}

export interface GroomOptions {
  /** Pages not updated for this many days are listed for a re-check. Default 180. */
  staleDays?: number;
  /** Lowest similarity that counts as a near match. Default 0.6. */
  minScore?: number;
  /** Most near matches to return. Default 20. */
  limit?: number;
  /** Replaces the local model. Tests pass one so they need no download. */
  embedder?: Embedder;
}

/**
 * Who signed the talk entries in `body`. A signature line is
 * `**~ana** · 2026-12-12` or `**~ana's gnome (model-id)** · 2026-12-12`.
 */
export function signersOf(bodies: string[]): Signer[] {
  const by = new Map<string, Signer>();
  const get = (person: string) => {
    let s = by.get(person);
    if (!s) by.set(person, (s = { person, own: 0, gnome: 0 }));
    return s;
  };
  for (const body of bodies) {
    for (const m of body.matchAll(/^\*\*~([^*\n]+)\*\* · \d{4}-\d{2}-\d{2}/gm)) {
      const who = m[1].trim();
      const named = who.match(/^(.+)'s gnome \(.*\)$/);
      if (named) get(named[1]).gnome++;
      else if (/^gnome \(.*\)$/.test(who)) get("").gnome++;
      else if (who === "user") get("").own++;
      else get(who).own++;
    }
  }
  return [...by.values()].sort((a, b) => a.person.localeCompare(b.person));
}

/** The most recent `## Groom run YYYY-MM-DD` thread on the vault-level talk page. */
export function lastGroomRun(talkBody: string): { date: string; text: string } | undefined {
  const runs: Array<{ date: string; text: string }> = [];
  for (const part of talkBody.split(/(?=^## )/m)) {
    const m = part.match(new RegExp(`^## ${GROOM_RUN_HEADING} (\\d{4}-\\d{2}-\\d{2})[^\\n]*\\n`));
    if (m) runs.push({ date: m[1], text: part.replace(/\n---\s*$/, "").trim() });
  }
  runs.sort((a, b) => a.date.localeCompare(b.date));
  return runs.at(-1);
}

export async function gatherGroom(
  name: string,
  vault: Vault,
  others: Array<{ name: string; path: string }>,
  opts: GroomOptions = {},
): Promise<GroomMaterial> {
  const staleDays = opts.staleDays ?? 180;

  // Pass 1 — old sources and stubs from lint, plus pages not updated lately.
  const stale: StaleItem[] = [];
  for (const f of await lint(vault)) {
    if (!f.check || !f.slug) continue;
    const days = Number(f.message.match(/(\d+) days/)?.[1] ?? 0);
    stale.push({
      kind: f.check === "stale-source" ? "source" : "stub",
      slug: f.slug,
      days,
      note: f.message,
    });
  }
  const byStatus: Record<string, number> = {};
  let lastUpdated: string | undefined;
  const slugs = await vault.listArticleSlugs();
  for (const slug of slugs) {
    let fm;
    try {
      fm = (await vault.readArticle(slug)).frontmatter;
    } catch {
      continue; // lint reports a page that will not parse
    }
    const status = String(fm.status ?? "none");
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    const when = fm.updated || fm.created;
    if (!when) continue;
    if (!lastUpdated || when > lastUpdated) lastUpdated = when;
    const days = daysSince(when);
    // A work is a made thing, not research: it does not go out of date.
    if (fm.type === "work" || fm.status === "stub" || !(days > staleDays)) continue;
    stale.push({
      kind: "page",
      slug,
      days,
      note: `Page last updated ${when} (${days} days ago).`,
    });
  }
  stale.sort((a, b) => b.days - a.days);

  // Pass 2 — near matches in the other vaults.
  let matches: NearMatch[] = [];
  let matchError: string | undefined;
  try {
    matches = await nearMatchesAcross(vault.path, others, {
      minScore: opts.minScore,
      limit: Infinity,
      embedder: opts.embedder,
    });
  } catch (e) {
    matchError = (e as Error).message;
  }

  // Pass 3 — who signs here.
  const talkSlugs = await vault.listTalkSlugs();
  const bodies = await Promise.all(talkSlugs.map(async (s) => (await vault.readTalk(s)).body));
  const signers = signersOf(bodies);

  // Pass 4 — how big the vault is and where its pages overlap.
  const overlapPages = new Map<string, Set<string>>();
  for (const m of matches) {
    if (!overlapPages.has(m.otherVault)) overlapPages.set(m.otherVault, new Set());
    overlapPages.get(m.otherVault)!.add(m.slug);
  }
  const overlap = [...overlapPages.entries()]
    .map(([v, set]) => ({ vault: v, pages: set.size }))
    .sort((a, b) => b.pages - a.pages);
  // The overlap counts every near match; the list keeps the closest.
  const matchCount = matches.length;
  matches = matches.slice(0, opts.limit ?? 20);

  return {
    vault: name,
    date: todayISO(),
    staleDays,
    stale,
    matches,
    matchCount,
    matchError,
    signers,
    size: {
      pages: slugs.length,
      byStatus,
      sources: (await vault.listSourceSlugs()).length,
      talkPages: talkSlugs.length,
      lastUpdated,
      overlap,
    },
    lastRun: lastGroomRun((await vault.readTalk(GROOM_TALK_SLUG)).body),
  };
}

export const GROOM_RULES = `How to groom (the same rule for every pass):
- Read widely: open the pages, sources and talk threads named above before you say anything about them.
- Write only to talk pages. Never edit an article, never settle a difference in meaning, never move, merge, close or delete anything. Nothing should be lost.
- One talk thread per finding, on the talk page of the page it concerns (vault-wide findings go on talk/${GROOM_TALK_SLUG}.md). Quote what you found and end the thread with a question for a person. A person decides.
- Do not raise again what the last run already raised, unless something has changed since.
- When you finish, post a short summary to talk/${GROOM_TALK_SLUG}.md under the heading "${GROOM_RUN_HEADING} <today's date>": what you raised and where, and what you looked at and left alone.
- To sweep every vault, run this once for each registered vault.`;

/** The gathered material as text for the gnome, ending with the rules. */
export function formatGroom(m: GroomMaterial): string {
  const out: string[] = [`Groom material for vault '${m.vault}', gathered ${m.date}. Nothing has been written.`, ""];

  out.push(`## 1. Stale research (${m.stale.length})`);
  out.push(`Sources by their retrieved date, stubs older than 30 days, and pages not updated for ${m.staleDays} days. Works are left out.`);
  if (m.stale.length === 0) out.push("Nothing old enough to re-check.");
  for (const s of m.stale) out.push(`- ${s.kind} '${s.slug}': ${s.note}`);
  out.push("For each one worth it, ask on its talk page whether it should be checked again; say what may have changed.", "");

  out.push(
    `## 2. Correspondences (${m.matches.length}${m.matchCount > m.matches.length ? ` closest of ${m.matchCount}` : ""})`,
  );
  out.push("Pages in other vaults that are close in meaning. Closeness is a lead, not a finding: read both pages first.");
  if (m.matchError) out.push(`The meaning search failed, so this list is empty: ${m.matchError}`);
  else if (m.matches.length === 0) out.push("No near matches in the other vaults.");
  for (const x of m.matches) {
    out.push(
      `- ${x.score.toFixed(2)}  '${x.slug}' (${x.heading}) ~ ${x.otherVault}/'${x.otherSlug}' (${x.otherHeading})\n    ${x.snippet}`,
    );
  }
  out.push("Where two pages are about the same thing, say so on this page's talk and ask whether they should point to each other.", "");

  out.push("## 3. Terms used differently");
  const people = m.signers.filter((s) => s.person);
  const unnamed = m.signers.find((s) => !s.person);
  const line = (s: Signer) => `${s.person || "unnamed (~user, ~gnome)"}: ${s.own} own, ${s.gnome} by their gnome`;
  if (m.signers.length === 0) out.push("No signed talk entries.");
  for (const s of m.signers) out.push(`- ${line(s)}`);
  if (people.length + (unnamed ? 1 : 0) < 2) {
    out.push("One person writes here, so there are no differing uses to compare. Skip this pass.", "");
  } else {
    out.push(
      "More than one person signs here. Look for a term or decision they use differently, in the signed talk entries and the pages. Quote each signed use on a talk thread and ask the people named. Never choose between them.",
      "",
    );
  }

  out.push("## 4. Close or merge");
  const statuses = Object.entries(m.size.byStatus)
    .map(([k, v]) => (k === "none" ? `${v} with no status` : `${v} ${k}`))
    .join(", ");
  out.push(`- ${m.size.pages} page(s)${statuses ? ` (${statuses})` : ""}, ${m.size.sources} source(s), ${m.size.talkPages} talk page(s).`);
  out.push(`- Last page update: ${m.size.lastUpdated ?? "no dated pages"}${m.size.lastUpdated ? ` (${daysSince(m.size.lastUpdated)} days ago)` : ""}.`);
  if (m.size.overlap.length === 0) out.push("- No overlap with other vaults in the list above.");
  for (const o of m.size.overlap) out.push(`- ${o.pages} of ${m.size.pages} page(s) with a near match in '${o.vault}'.`);
  out.push(
    `If the vault looks finished, unused, or mostly covered by another, say so on talk/${GROOM_TALK_SLUG}.md with your reasons and ask. If not, say nothing. Closing or merging is a person's act.`,
    "",
  );

  out.push("## Last run");
  out.push(m.lastRun ? m.lastRun.text : `No earlier groom run recorded on talk/${GROOM_TALK_SLUG}.md.`, "");

  out.push(GROOM_RULES);
  return out.join("\n");
}
