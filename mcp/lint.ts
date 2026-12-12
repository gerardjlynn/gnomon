/**
 * Lint — implements the checks from AGENTS.md §7.
 *
 * Lint findings are observations, not auto-corrections. The lint
 * operation returns a structured list of findings; the gnome is
 * expected to post them to the appropriate talk pages and stop.
 *
 * Active cross-article contradiction detection is intentionally NOT
 * implemented here (per AGENTS.md §7 final point — "lint does not
 * actively scan for contradictions, because that becomes either
 * useless or insufferable"). Contradictions noticed during other
 * operations are surfaced ad-hoc, not via lint.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { Vault, Article, todayISO, slugifyHeading } from "./vault.js";

export type Severity = "info" | "warning" | "error";

export interface LintFinding {
  severity: Severity;
  scope: "vault" | "article" | "talk" | "source";
  slug?: string; // omitted for vault-level findings
  message: string;
  /** Where this finding should be posted (talk page slug, or _lint). */
  postTo: string;
  /** Set on the age checks, so the groom task can pick them out. */
  check?: "stale-source" | "old-stub";
}

const REQUIRED_FRONTMATTER = ["title", "type", "status"] as const;
const VALID_TYPES = ["concept", "context", "practice", "source", "work"] as const;
const VALID_STATUSES = ["current", "draft", "stub", "deprecated"] as const;

/**
 * Run all lint checks against the vault. Returns a flat list of
 * findings. The caller decides what to do with them (post to talk,
 * print to stdout, surface in MCP response).
 */
export async function lint(
  vault: Vault,
  /** Registered vault names, so `destination:` can be checked for typos. Omit
   *  to skip that check rather than emit false positives. */
  knownVaults?: string[],
): Promise<LintFinding[]> {
  const findings: LintFinding[] = [];

  const articleSlugs = await vault.listArticleSlugs();
  const talkSlugs = await vault.listTalkSlugs();
  const sourceSlugs = await vault.listSourceSlugs();
  const articleSet = new Set(articleSlugs);
  const sourceSet = new Set(sourceSlugs);

  // Load all articles up front; most checks need them. An article whose
  // frontmatter will not parse is itself a finding, not a reason to abort.
  const loaded = await Promise.all(
    articleSlugs.map((slug) =>
      vault.readArticle(slug).then(
        (article) => ({ article }),
        (err: Error) => ({ slug, err }),
      ),
    ),
  );
  const articles: Article[] = [];
  for (const l of loaded) {
    if ("article" in l) {
      articles.push(l.article);
    } else {
      findings.push({
        severity: "error",
        scope: "article",
        slug: l.slug,
        message: `Frontmatter does not parse, so no tool can read this article: ${l.err.message.split("\n")[0].replace(/:\s*$/, "")}. A title containing ': ' must be quoted.`,
        postTo: "_lint",
      });
    }
  }

  // Build a map of talk-slug → set of slugified H2 headings, so anchor
  // references like [talk:foo#some-thread] can be resolved.
  const talkAnchors = new Map<string, Set<string>>();
  for (const slug of talkSlugs) {
    const talk = await vault.readTalk(slug);
    const anchors = new Set<string>();
    for (const line of talk.body.split("\n")) {
      const m = line.match(/^##\s+(.+?)\s*$/);
      if (m) anchors.add(slugifyHeading(m[1]));
    }
    talkAnchors.set(slug, anchors);
  }

  for (const article of articles) {
    findings.push(...checkFrontmatter(article));
    findings.push(...checkDestination(article, knownVaults));
    findings.push(...checkInternalLinks(article, articleSet));
    findings.push(...checkSourceReferences(article, sourceSet));
    findings.push(...checkStubAge(article));
    findings.push(
      ...checkTalkAnchors(
        article.slug,
        "article",
        maskCode(article.body),
        talkAnchors,
      ),
    );
  }

  // Talk pages can also contain anchor refs (e.g., audit scars back-reference
  // the originating thread). Lint those too.
  for (const slug of talkSlugs) {
    const talk = await vault.readTalk(slug);
    findings.push(
      ...checkTalkAnchors(slug, "talk", maskCode(talk.body), talkAnchors),
    );
  }

  findings.push(...checkContains(articles, articleSet));

  // Article/talk pairing.
  for (const slug of articleSlugs) {
    if (!talkSlugs.includes(slug)) {
      findings.push({
        severity: "info",
        scope: "vault",
        message: `Article '${slug}' has no talk page (gnome will create on next read).`,
        postTo: "_lint",
      });
    }
  }
  for (const slug of talkSlugs) {
    if (articleSet.has(slug)) continue;
    // AGENTS.md §7 vault-root exception: a talk page is not orphaned if a
    // file with the same basename exists at the vault root (e.g. talk/AGENTS.md
    // mirrors AGENTS.md). The article/talk split applies to vault-root files
    // as well as to articles/.
    if (existsSync(join(vault.path, `${slug}.md`))) continue;
    // The vault-level talk page (`_lint`) belongs to no article.
    if (slug.startsWith("_")) continue;
    findings.push({
      severity: "warning",
      scope: "vault",
      message: `Talk page 'talk/${slug}.md' has no corresponding article. Surfaced, not deleted.`,
      postTo: "_lint",
    });
  }

  // Source-article pairing for type:source articles.
  for (const article of articles) {
    if (article.frontmatter.type === "source") {
      // The convention is that a type:source article has a corresponding
      // file in sources/ with the same slug (or one named in `sources:`
      // frontmatter). Check that at least one matches.
      const expectedSources =
        article.frontmatter.sources ?? [article.slug];
      const missing = expectedSources.filter((s) => !sourceSet.has(s));
      for (const m of missing) {
        findings.push({
          severity: "warning",
          scope: "article",
          slug: article.slug,
          message: `type:source article references missing source file 'sources/${m}.md'.`,
          postTo: article.slug,
        });
      }
    }
  }

  // Stale source check.
  for (const sourceSlug of sourceSlugs) {
    const source = await vault.readSource(sourceSlug);
    if (source.frontmatter.retrieved) {
      const age = daysSince(source.frontmatter.retrieved);
      // Heuristic from AGENTS.md §6: > 6 months for time-sensitive,
      // > 2 years for stable. Lint can't tell which the source is, so
      // it surfaces both thresholds at different severities.
      if (age > 730) {
        findings.push({
          severity: "warning",
          scope: "source",
          slug: sourceSlug,
          check: "stale-source",
          message: `Source retrieved ${age} days ago (>2 years). Consider re-retrieving.`,
          postTo: "_lint",
        });
      } else if (age > 180) {
        findings.push({
          severity: "info",
          scope: "source",
          slug: sourceSlug,
          check: "stale-source",
          message: `Source retrieved ${age} days ago (>6 months). Consider re-retrieving if time-sensitive.`,
          postTo: "_lint",
        });
      }
    }
  }

  return findings;
}

function checkFrontmatter(article: Article): LintFinding[] {
  const findings: LintFinding[] = [];
  const fm = article.frontmatter as unknown as Record<string, unknown>;

  for (const key of REQUIRED_FRONTMATTER) {
    if (!fm[key]) {
      findings.push({
        severity: "error",
        scope: "article",
        slug: article.slug,
        message: `Frontmatter missing required field: ${key}`,
        postTo: article.slug,
      });
    }
  }

  if (fm.type && !VALID_TYPES.includes(fm.type as (typeof VALID_TYPES)[number])) {
    findings.push({
      severity: "error",
      scope: "article",
      slug: article.slug,
      message: `Invalid type '${fm.type}'. Valid types: ${VALID_TYPES.join(", ")}.`,
      postTo: article.slug,
    });
  }

  if (
    fm.status &&
    !VALID_STATUSES.includes(fm.status as (typeof VALID_STATUSES)[number])
  ) {
    findings.push({
      severity: "error",
      scope: "article",
      slug: article.slug,
      message: `Invalid status '${fm.status}'. Valid statuses: ${VALID_STATUSES.join(", ")}.`,
      postTo: article.slug,
    });
  }

  return findings;
}

/**
 * Validate `contains:` trees. Membership is ordered and directional, so the
 * failure modes are specific: a member that does not exist, a member that is
 * not a work, a piece claimed by two containers, and a cycle. All four are
 * silent otherwise — the tree simply comes out wrong at export.
 */
function checkContains(articles: Article[], articleSet: Set<string>): LintFinding[] {
  const findings: LintFinding[] = [];
  const bySlug = new Map(articles.map((a) => [a.slug, a]));
  const claimedBy = new Map<string, string>();

  for (const article of articles) {
    const members = (article.frontmatter as unknown as Record<string, unknown>)
      .contains as string[] | undefined;
    if (!Array.isArray(members)) continue;

    if (article.frontmatter.type !== "work") {
      findings.push({
        severity: "warning",
        scope: "article",
        slug: article.slug,
        message: `contains: is set on a type:${article.frontmatter.type} page. A container is a work — the book is a made thing.`,
        postTo: article.slug,
      });
    }

    for (const m of members) {
      if (!articleSet.has(m)) {
        findings.push({
          severity: "error",
          scope: "article",
          slug: article.slug,
          message: `contains: '${m}' does not exist in this vault.`,
          postTo: article.slug,
        });
        continue;
      }
      if (bySlug.get(m)?.frontmatter.type !== "work") {
        findings.push({
          severity: "warning",
          scope: "article",
          slug: article.slug,
          message: `contains: '${m}' is type:${bySlug.get(m)?.frontmatter.type}, not a work.`,
          postTo: article.slug,
        });
      }
      const prior = claimedBy.get(m);
      if (prior && prior !== article.slug) {
        findings.push({
          severity: "warning",
          scope: "article",
          slug: article.slug,
          message: `contains: '${m}' is already a member of '${prior}'. A piece in two containers will export twice.`,
          postTo: article.slug,
        });
      } else {
        claimedBy.set(m, article.slug);
      }
    }
  }

  // Cycles: a contains b contains a would recurse forever at export.
  const membersOf = (slug: string): string[] => {
    const c = (bySlug.get(slug)?.frontmatter as unknown as Record<string, unknown> | undefined)
      ?.contains;
    return Array.isArray(c) ? (c as string[]) : [];
  };
  const state = new Map<string, number>(); // 1 = on stack, 2 = done
  const walk = (slug: string, trail: string[]): void => {
    if (state.get(slug) === 2) return;
    if (state.get(slug) === 1) {
      findings.push({
        severity: "error",
        scope: "article",
        slug,
        message: `contains: cycle — ${[...trail, slug].join(" → ")}.`,
        postTo: slug,
      });
      return;
    }
    state.set(slug, 1);
    for (const m of membersOf(slug)) walk(m, [...trail, slug]);
    state.set(slug, 2);
  };
  for (const a of articles) walk(a.slug, []);

  return findings;
}

/**
 * A `destination:` naming a vault that does not exist is a typo that would
 * otherwise sit unnoticed until someone went looking for the material there.
 * Skipped entirely when the registry is unavailable.
 */
function checkDestination(article: Article, knownVaults?: string[]): LintFinding[] {
  const dest = (article.frontmatter as unknown as Record<string, unknown>).destination;
  if (typeof dest !== "string" || !dest) return [];
  if (!knownVaults) return [];
  if (knownVaults.includes(dest)) return [];
  return [
    {
      severity: "warning",
      scope: "article",
      slug: article.slug,
      message: `destination '${dest}' is not a registered vault. Registered: ${knownVaults.join(", ")}.`,
      postTo: article.slug,
    },
  ];
}

/**
 * Blank out code before any link check, so notation is not read as a link.
 * Array indexing (`eps_i[i]`), derivative notation (`d/dx[c]`) and shape
 * diagrams (`[m] [m×n][n]`) all match the `[slug]` pattern, and all of them
 * live in code. Fenced blocks and inline spans become runs of spaces:
 * newlines and offsets are preserved so line numbers stay correct.
 *
 * An unclosed fence masks to end of document, which is the safe direction —
 * a missed link beats a warning the reader has to re-verify by hand.
 */
function maskCode(body: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  let fence: string | null = null;
  return body
    .split("\n")
    .map((line) => {
      const run = line.match(/^\s*(`{3,}|~{3,})/);
      if (fence !== null) {
        // A closing fence uses the same character, at least as long.
        if (run && run[1][0] === fence[0] && run[1].length >= fence.length) {
          fence = null;
        }
        return blank(line);
      }
      if (run) {
        fence = run[1];
        return blank(line);
      }
      return line.replace(/`[^`]*`/g, blank);
    })
    .join("\n");
}

function checkInternalLinks(
  article: Article,
  articleSet: Set<string>,
): LintFinding[] {
  // gnomon convention: [slug] resolves to articles/slug.md. Distinguishes
  // from [text](url) markdown links by the absence of a paren.
  // Match [slug] not followed by ( and not preceded by ! (image syntax).
  //
  // Also not preceded by a word character: a reference-style link follows
  // whitespace or punctuation, whereas a bracket bound to a preceding
  // identifier is subscript or application notation — `E[y]`, `Var[y]`,
  // `a[i]` — which is maths, not a link. maskCode() catches the same
  // collision inside code; this catches it in prose.
  const findings: LintFinding[] = [];
  const linkRe = /(?<![\w!])\[([a-z][a-z0-9-]*)\](?!\()/g;
  const seen = new Set<string>();
  const body = maskCode(article.body);
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(body)) !== null) {
    const slug = match[1];
    if (seen.has(slug)) continue;
    seen.add(slug);
    if (!articleSet.has(slug)) {
      findings.push({
        severity: "warning",
        scope: "article",
        slug: article.slug,
        message: `Internal link [${slug}] does not resolve to an existing article.`,
        postTo: article.slug,
      });
    }
  }
  return findings;
}

/**
 * Resolve `[talk:slug#thread-slug]` anchor references against the actual
 * H2 headings on the named talk page. Both the slug and the thread slug
 * must resolve. The `kind` argument controls where unresolved anchors
 * are posted (back to the source article's talk page, or to _lint for
 * talk-page-originated anchors).
 */
function checkTalkAnchors(
  sourceSlug: string,
  kind: "article" | "talk",
  body: string,
  talkAnchors: Map<string, Set<string>>,
): LintFinding[] {
  const findings: LintFinding[] = [];
  const re = /\[talk:([a-z][a-z0-9-]*)#([a-z0-9-]+)\]/g;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const [whole, slug, threadSlug] = m;
    if (seen.has(whole)) continue;
    seen.add(whole);
    const anchors = talkAnchors.get(slug);
    if (!anchors) {
      findings.push({
        severity: "warning",
        scope: kind === "article" ? "article" : "talk",
        slug: sourceSlug,
        message: `Anchor ${whole} points at talk/${slug}.md, which does not exist.`,
        postTo: sourceSlug,
      });
      continue;
    }
    if (!anchors.has(threadSlug)) {
      findings.push({
        severity: "warning",
        scope: kind === "article" ? "article" : "talk",
        slug: sourceSlug,
        message: `Anchor ${whole} does not match any H2 thread on talk/${slug}.md.`,
        postTo: sourceSlug,
      });
    }
  }
  return findings;
}

function checkSourceReferences(
  article: Article,
  sourceSet: Set<string>,
): LintFinding[] {
  const findings: LintFinding[] = [];
  const declared = new Set(article.frontmatter.sources ?? []);
  for (const slug of declared) {
    if (!sourceSet.has(slug)) {
      findings.push({
        severity: "warning",
        scope: "article",
        slug: article.slug,
        message: `Frontmatter declares source '${slug}' but sources/${slug}.md does not exist.`,
        postTo: article.slug,
      });
    }
  }
  return findings;
}

function checkStubAge(article: Article): LintFinding[] {
  if (article.frontmatter.status !== "stub") return [];
  const age = daysSince(article.frontmatter.created);
  if (age > 30) {
    return [
      {
        severity: "info",
        scope: "article",
        slug: article.slug,
        check: "old-stub",
        message: `Stub article is ${age} days old. Candidate for promotion, deletion, or explicit acceptance of stub state.`,
        postTo: article.slug,
      },
    ];
  }
  return [];
}

export function daysSince(isoDate: string): number {
  const then = new Date(isoDate).getTime();
  const now = Date.now();
  return Math.floor((now - then) / (1000 * 60 * 60 * 24));
}

/**
 * Format findings as plain-text output suitable for stdout or for
 * posting to a talk page.
 */
export function formatFindings(findings: LintFinding[]): string {
  if (findings.length === 0) return "Lint clean. No findings.";
  const lines: string[] = [`Lint run ${todayISO()} — ${findings.length} finding(s):\n`];
  for (const f of findings) {
    const tag = f.slug ? `[${f.slug}]` : `[vault]`;
    lines.push(`- ${f.severity.toUpperCase()} ${tag} ${f.message}`);
  }
  return lines.join("\n");
}
