#!/usr/bin/env node
/**
 * CLI for running gnomon operations directly (not via MCP). Mostly
 * useful for `npm run lint` in CI or local checks.
 *
 * Usage:
 *   tsx mcp/cli.ts lint [vault-path]
 *   tsx mcp/cli.ts search "<query>" [vault-path]
 *   tsx mcp/cli.ts export <vault-path> <out-dir> [--include-drafts] [--clean] [--force]
 *   tsx mcp/cli.ts new-vault <name> [vault-path]
 *   tsx mcp/cli.ts unregister-vault <name>
 *
 * Default vault path is the current directory.
 */

import { resolve, dirname, join } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Vault } from "./vault.js";
import { lint, formatFindings } from "./lint.js";
import { searchVaultSemantic } from "./semantic.js";
import { exportWorks, ExportDriftError } from "./export.js";
import {
  addVaultToConfig,
  removeVaultFromConfig,
  loadVaultConfig,
  CONFIG_PATH,
} from "./config.js";

/**
 * Work-tree root containing `path`, or null if nothing tracks it. Used to keep
 * `new-vault` from nesting a repo inside one that already covers the directory.
 */
function findEnclosingRepo(path: string): string | null {
  try {
    return execFileSync("git", ["-C", path, "rev-parse", "--show-toplevel"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

async function main() {
  const command = process.argv[2];

  if (command === "lint") {
    const vaultPath = resolve(process.argv[3] ?? ".");
    const vault = new Vault(vaultPath);
    const findings = await lint(vault, loadVaultConfig().map((r) => r.name));
    console.log(formatFindings(findings));
    // Exit non-zero if there are any errors (per severity).
    const hasErrors = findings.some((f) => f.severity === "error");
    process.exit(hasErrors ? 1 : 0);
  } else if (command === "search") {
    const query = process.argv[3];
    const vaultPath = resolve(process.argv[4] ?? ".");
    if (!query) {
      console.error('Usage: tsx mcp/cli.ts search "<query>" [vault-path]');
      process.exit(2);
    }
    const hits = await searchVaultSemantic(vaultPath, query, 8);
    if (hits.length === 0) {
      console.log(`No matches for "${query}".`);
      return;
    }
    for (const h of hits) {
      console.log(`${h.score.toFixed(3)}  ${h.slug} [${h.side}] · ${h.heading}`);
      console.log(`        ${h.snippet}`);
      console.log(`        ${h.path}`);
    }
  } else if (command === "export") {
    const vaultPath = process.argv[3];
    const outDir = process.argv[4];
    if (!vaultPath || !outDir) {
      console.error(
        "Usage: tsx mcp/cli.ts export <vault-path> <out-dir> [--include-drafts] [--clean] [--force]\n" +
          "  Writes type:work articles as clean markdown. The out-dir is disposable —\n" +
          "  regenerate it rather than editing it; the vault stays the source of truth.",
      );
      process.exit(2);
    }
    const flags = process.argv.slice(5);
    let result;
    try {
      result = await exportWorks(new Vault(resolve(vaultPath)), resolve(outDir), {
        includeDrafts: flags.includes("--include-drafts"),
        clean: flags.includes("--clean"),
        force: flags.includes("--force"),
      });
    } catch (err) {
      if (err instanceof ExportDriftError) {
        console.error(err.message);
        process.exit(1);
      }
      throw err;
    }
    for (const slug of result.written) console.log(`  wrote: ${slug}.md`);
    for (const s of result.skipped) console.log(`  skipped: ${s.slug} (${s.reason})`);
    console.log(
      `\n${result.written.length} work(s) -> ${result.outDir}` +
        (result.written.length ? " (plus index.md)" : ""),
    );
  } else if (command === "new-vault") {
    const name = process.argv[3];
    if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) {
      console.error(
        "Usage: tsx mcp/cli.ts new-vault <name> [vault-path]\n" +
          "  <name> is the registry key: lowercase, alphanumeric + hyphens, starting with a letter.",
      );
      process.exit(2);
    }
    const registrations = loadVaultConfig();
    const registered = new Map(registrations.map((r) => [r.name, r.path]));
    if (registered.has(name)) {
      console.error(`Vault '${name}' is already registered → ${registered.get(name)}`);
      process.exit(1);
    }
    // Default path puts the new vault beside the existing ones, derived from the
    // default vault's parent. Vaults live together in their own repo, separate
    // from any project repo and from this server repo; defaulting into a project
    // dir is what scattered them in the first place.
    const explicitPath = process.argv[4];
    if (!explicitPath && registrations.length === 0) {
      console.error(
        `Registry is empty (${CONFIG_PATH}), so there is no vault directory to sit beside.\n` +
          "  Pass the path explicitly: tsx mcp/cli.ts new-vault <name> <vault-path>",
      );
      process.exit(2);
    }
    const vaultPath = explicitPath
      ? resolve(explicitPath)
      : join(dirname(registrations[0].path), name);

    // Scaffold the standard layout (articles/, talk/, sources/, .gitattributes).
    // Reuses the same routine the server runs on every vault at startup.
    await new Vault(vaultPath).ensureLayout();

    // site.json — title-cased name, placeholder tagline. Left alone if present.
    const siteJson = join(vaultPath, "site.json");
    if (!existsSync(siteJson)) {
      const title = name
        .split("-")
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
      writeFileSync(
        siteJson,
        JSON.stringify({ title, tagline: "A new gnomon vault." }, null, 2) + "\n",
      );
    }

    // .gitignore — build artifacts and Finder cruft. Left alone if present.
    const gitignore = join(vaultPath, ".gitignore");
    if (!existsSync(gitignore)) {
      writeFileSync(
        gitignore,
        [".DS_Store", ".gnomon/", "_site/", "_portal/", "_reader/", ".obsidian/", "*.zip"].join(
          "\n",
        ) + "\n",
      );
    }

    // git init on `main` (GitOps commits/pushes there) — but only when nothing
    // already tracks this path. A vault created beside its siblings sits inside
    // the vaults repo, and initialising there would nest a second repo: gnomon
    // would commit to the inner one while the outer saw an opaque gitlink.
    const enclosingRepo = findEnclosingRepo(vaultPath);
    if (!enclosingRepo) {
      execFileSync("git", ["init", "-b", "main", vaultPath], { stdio: "ignore" });
    }

    // Register in vaults.json — appends, so it never displaces the default.
    addVaultToConfig(name, vaultPath);

    console.log(`Vault '${name}' created and registered.`);
    console.log(`  path:     ${vaultPath}`);
    console.log(`  registry: ${CONFIG_PATH}`);
    if (enclosingRepo === vaultPath) {
      console.log("  (existing git repo left as-is)");
    } else if (enclosingRepo) {
      console.log(`  repo:     ${enclosingRepo} (already tracks this path — none created)`);
    }
    console.log("\nA running gnomon MCP server serves it from its next tool call; no restart needed.");
    if (!enclosingRepo) {
      console.log("No remote is configured — drive writes with push:false until you add one.");
    }
  } else if (command === "unregister-vault") {
    const name = process.argv[3];
    if (!name) {
      console.error("Usage: tsx mcp/cli.ts unregister-vault <name>");
      process.exit(2);
    }
    if (!removeVaultFromConfig(name)) {
      console.error(`No vault named '${name}' in the registry.`);
      process.exit(1);
    }
    console.log(`Unregistered '${name}'. Files on disk were left untouched.`);
    console.log("Restart / reconnect the gnomon MCP server to stop serving it.");
  } else {
    console.error(
      'Usage: tsx mcp/cli.ts lint [vault-path]\n' +
        '       tsx mcp/cli.ts search "<query>" [vault-path]\n' +
        "       tsx mcp/cli.ts new-vault <name> [vault-path]\n" +
        "       tsx mcp/cli.ts unregister-vault <name>",
    );
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
