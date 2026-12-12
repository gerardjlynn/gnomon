/**
 * Export `type: work` articles out of a vault as clean markdown.
 *
 * The vault is the knowledge layer — drafting, talk pages, sources, and the
 * cross-vault connections the registry exists to serve. Generated material is
 * a different object: it wants its own directory, its own repo, its own
 * visibility and its own deploy. This is the seam between them.
 *
 * Export is one-way and destructive-free: it writes to `outDir` and never
 * reads back. The vault stays the source of truth, and the output directory
 * is disposable — regenerate it rather than editing it.
 *
 * Only `status: current` works are exported by default; drafts stay in the
 * vault where they belong. `--include-drafts` overrides.
 */

import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { Vault, Article } from "./vault.js";

export interface ExportOptions {
  /** Emit `status: draft` works too. Off by default. */
  includeDrafts?: boolean;
  /**
   * Remove files this exporter wrote on a previous run before writing again.
   * Reads the manifest, so hand-written files in outDir (README, LICENSE) are
   * never touched — an earlier version deleted every .md and ate the README.
   */
  clean?: boolean;
  /**
   * Overwrite exported files that have been edited since the last export.
   * Off by default: a silent revert of someone's edit is the worst thing this
   * tool can do, so drift aborts the run and says which files changed.
   */
  force?: boolean;
}

/** Thrown when outDir holds edits that a write would destroy. */
export class ExportDriftError extends Error {
  constructor(readonly drifted: string[], readonly outDir: string) {
    super(
      `Refusing to overwrite ${drifted.length} edited file(s) in ${outDir}:\n` +
        drifted.map((f) => `  ${f}`).join("\n") +
        "\n\nThese differ from what the last export wrote, so someone edited the\n" +
        "output instead of the vault. Copy the changes back into the vault and\n" +
        "re-run, or pass --force to discard them.",
    );
    this.name = "ExportDriftError";
  }
}

export interface ExportResult {
  written: string[];
  skipped: { slug: string; reason: string }[];
  outDir: string;
}

/**
 * Outgoing frontmatter. Deliberately not the vault's — `type`, `related` and
 * `sources` are internal bookkeeping and mean nothing to a reader or a static
 * site generator. Title and date are what survive.
 */
function outgoingFrontmatter(article: Article): string {
  const fm = article.frontmatter;
  const lines = ["---", `title: ${JSON.stringify(fm.title)}`];
  if (fm.updated) lines.push(`date: ${JSON.stringify(String(fm.updated))}`);
  lines.push("---", "", "");
  return lines.join("\n");
}

/**
 * Strip the body's leading H1 when it merely repeats the title — a static site
 * renders the title from frontmatter, so keeping both prints it twice.
 */
function stripRedundantH1(body: string, title: string): string {
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  if (lines[i]?.trim() === `# ${title}`) {
    lines.splice(0, i + 1);
    while (lines.length && lines[0].trim() === "") lines.shift();
  }
  return lines.join("\n").trimEnd() + "\n";
}

/**
 * Where a vault's works are published, read from `<vault>/site.json`'s
 * `exportTo`. Deliberately config-driven rather than a caller-supplied path:
 * export is the one operation that writes outside the vault, and a target
 * fixed in the vault's own file cannot be redirected by whatever is driving
 * the server.
 */
export function exportTarget(vaultPath: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(vaultPath, "site.json"), "utf-8"));
    const t = raw?.exportTo;
    if (typeof t !== "string" || !t.trim()) return null;
    return t.startsWith("~/") ? join(homedir(), t.slice(2)) : t;
  } catch {
    return null;
  }
}

/** Record of what the last export wrote, so `--clean` can be precise. */
const MANIFEST = ".gnomon-export";

function manifestPath(outDir: string): string {
  return join(outDir, MANIFEST);
}

function hash(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex").slice(0, 16);
}

/** Manifest entries: `<hash>  <filename>`. Older manifests carried the bare
 *  filename; those parse with an empty hash and are treated as unknown rather
 *  than drifted, so upgrading does not spuriously block a run. */
function readManifest(outDir: string): { file: string; hash: string }[] {
  try {
    return readFileSync(manifestPath(outDir), "utf-8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => {
        const m = l.match(/^([0-9a-f]{16})\s+(.+)$/);
        return m ? { hash: m[1], file: m[2] } : { hash: "", file: l };
      });
  } catch {
    return [];
  }
}

function writeManifest(outDir: string, entries: { file: string; hash: string }[]): void {
  writeFileSync(
    manifestPath(outDir),
    "# Written by gnomon export. Tracks what it wrote so --clean is precise\n" +
      "# and so edits made here can be detected instead of silently reverted.\n" +
      "# Do not edit.\n" +
      entries
        .slice()
        .sort((a, b) => a.file.localeCompare(b.file))
        .map((e) => `${e.hash}  ${e.file}`)
        .join("\n") +
      "\n",
    "utf-8",
  );
}

/**
 * Files in outDir that no longer match what the last export wrote. A missing
 * file is not drift — there is nothing to lose by rewriting it.
 */
export function detectDrift(outDir: string): string[] {
  return readManifest(outDir)
    .filter((e) => e.hash)
    .filter((e) => {
      const p = join(outDir, e.file);
      if (!existsSync(p)) return false;
      return hash(readFileSync(p, "utf-8")) !== e.hash;
    })
    .map((e) => e.file);
}

export async function exportWorks(
  vault: Vault,
  outDir: string,
  opts: ExportOptions = {},
): Promise<ExportResult> {
  const slugs = await vault.listArticleSlugs();
  const written: string[] = [];
  const skipped: { slug: string; reason: string }[] = [];

  mkdirSync(outDir, { recursive: true });

  // Check before writing anything, so a refused run leaves outDir untouched
  // rather than half-regenerated.
  if (!opts.force) {
    const drifted = detectDrift(outDir);
    if (drifted.length) throw new ExportDriftError(drifted, outDir);
  }

  // Clean removes exactly what a previous export wrote — never anything else.
  // Reading the manifest rather than globbing means renamed and deleted works
  // are cleared, while README, LICENSE and anything hand-added survive.
  if (opts.clean && existsSync(manifestPath(outDir))) {
    for (const { file } of readManifest(outDir)) {
      const p = join(outDir, file);
      if (existsSync(p)) rmSync(p);
    }
  }

  // Gather the works that pass the status filter, then order them by the
  // `contains:` tree rather than alphabetically — a collection's sequence is
  // authored, and alphabetical order is a placeholder nobody chose.
  const candidates = new Map<string, Article>();
  for (const slug of slugs) {
    const article = await vault.readArticle(slug);
    const { type, status } = article.frontmatter;
    if (type !== "work") continue;
    if (status !== "current" && !opts.includeDrafts) {
      skipped.push({ slug, reason: `status: ${status}` });
      continue;
    }
    candidates.set(slug, article);
  }

  const membersOf = (slug: string): string[] => {
    const c = (candidates.get(slug)?.frontmatter as unknown as Record<string, unknown>)
      ?.contains;
    return Array.isArray(c) ? (c as string[]).filter((m) => candidates.has(m)) : [];
  };
  const contained = new Set<string>();
  for (const slug of candidates.keys()) for (const m of membersOf(slug)) contained.add(m);

  // Depth-first from each root, so a book emits before its clusters and a
  // cluster before its poems. Depth drives the index's nesting.
  const order: { slug: string; depth: number; sequenced: boolean }[] = [];
  const seen = new Set<string>();
  const walk = (slug: string, depth: number, sequenced: boolean): void => {
    if (seen.has(slug)) return;
    seen.add(slug);
    order.push({ slug, depth, sequenced });
    for (const m of membersOf(slug)) walk(m, depth + 1, true);
  };

  // Roots fall in two groups, and the distinction is worth preserving: a
  // container was ordered by someone, a loose piece was not. Loose pieces sort
  // by `created` rather than by slug — alphabetical order of titles says
  // nothing about a poem, while the order pieces entered the vault is at least
  // a fact. It is still not composition order; `created` is when the page was
  // made, which for anything drafted elsewhere postdates the writing.
  const createdOf = (slug: string): string =>
    String(candidates.get(slug)?.frontmatter.created ?? "");
  const roots = [...candidates.keys()].filter((s) => !contained.has(s));
  const containers = roots.filter((s) => membersOf(s).length > 0).sort();
  const loose = roots
    .filter((s) => membersOf(s).length === 0)
    .sort((a, b) => createdOf(a).localeCompare(createdOf(b)) || a.localeCompare(b));

  for (const slug of containers) walk(slug, 0, true);
  for (const slug of loose) walk(slug, 0, false);
  for (const slug of candidates.keys()) walk(slug, 0, true); // anything a cycle stranded

  const exported: { article: Article; depth: number; sequenced: boolean }[] = [];
  for (const { slug, depth, sequenced } of order) {
    const article = candidates.get(slug)!;
    const body = stripRedundantH1(article.body, article.frontmatter.title);
    writeFileSync(join(outDir, `${slug}.md`), outgoingFrontmatter(article) + body, "utf-8");
    written.push(slug);
    exported.push({ article, depth, sequenced });
  }

  // A contents file, so the output directory is readable on its own.
  if (exported.length) {
    // Mark where authored order stops, so the contents file does not present an
    // unsequenced pile as though it were a table of contents.
    const anySequenced = exported.some((e) => e.sequenced);
    const anyLoose = exported.some((e) => !e.sequenced);
    const lines: string[] = [];
    let markerDropped = false;
    for (const { article, depth, sequenced } of exported) {
      if (!sequenced && anySequenced && !markerDropped) {
        lines.push("", "*Not yet sequenced — in the order they entered the vault.*", "");
        markerDropped = true;
      }
      lines.push(`${"  ".repeat(depth)}- [${article.frontmatter.title}](${article.slug}.md)`);
    }
    const preamble =
      anyLoose && !anySequenced
        ? "*Not yet sequenced — in the order they entered the vault.*\n\n"
        : "";
    writeFileSync(
      join(outDir, "index.md"),
      `---\ntitle: "Contents"\n---\n\n${preamble}${lines.join("\n")}\n`,
      "utf-8",
    );
  }

  const manifest = [...written.map((s) => `${s}.md`), ...(exported.length ? ["index.md"] : [])]
    .map((file) => ({ file, hash: hash(readFileSync(join(outDir, file), "utf-8")) }));
  writeManifest(outDir, manifest);

  return { written, skipped, outDir };
}
