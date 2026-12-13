/**
 * Picking up new vaults while the server runs.
 *
 * The server used to read vaults.json once, at startup, so a vault made with
 * `new-vault` was invisible until every client restarted its copy of the
 * server. Now each tool call re-reads the list and opens whatever is new.
 *
 * Only additions take effect while running:
 *   - a name already served keeps the path it started with, so an edit to the
 *     file cannot point a live name at a different directory;
 *   - a name removed from the file stays served until restart;
 *   - a listed path is opened only if it already has the vault layout
 *     (articles/, talk/ and sources/), and nothing is written to it. Anything
 *     else, whether missing or an ordinary folder, is skipped. Startup still
 *     creates the layout, as before; `new-vault` scaffolds the directory
 *     before it writes the list, so a real new vault always qualifies.
 *
 * The list is only ever edited on disk (the CLI, or by hand). No tool the
 * server offers writes it, so a caller of the server cannot add a path.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import type { VaultRegistration } from "./config.js";
import { GitOps, loadGnomeIdentity } from "./git.js";
import { loadPersonName } from "./signature.js";
import { Vault, VaultRegistry } from "./vault.js";

/**
 * Open the vault at `path` and serve it as `name`. `scaffold` creates the
 * layout if it is missing: right at startup, where a person chose to launch
 * the server on this list, and wrong for a path that turned up while running.
 */
export async function openVault(
  registry: VaultRegistry,
  name: string,
  path: string,
  { scaffold = true }: { scaffold?: boolean } = {},
): Promise<void> {
  const vault = new Vault(path);
  if (scaffold) await vault.ensureLayout();
  const identity = await loadGnomeIdentity(path);
  const person = await loadPersonName(path);
  registry.register(name, vault, new GitOps(path, identity, person));
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** True when `path` already has the layout `new-vault` makes. */
function looksLikeVault(path: string): boolean {
  return ["articles", "talk", "sources"].every((dir) => isDirectory(join(path, dir)));
}

/**
 * Have `registry` re-read the vault list before each lookup and open any vault
 * it is not serving yet. `load` returns the current list (vaults.json).
 * Nothing here throws: a list that cannot be read, or a vault that cannot be
 * opened, is reported on stderr and the vaults already served carry on.
 */
export function watchVaultList(registry: VaultRegistry, load: () => VaultRegistration[]): void {
  const reported = new Set<string>();
  const reportOnce = (key: string, message: string) => {
    if (reported.has(key)) return;
    reported.add(key);
    console.error(message);
  };
  registry.onRefresh(async () => {
    let listed: VaultRegistration[];
    try {
      listed = load();
    } catch (e) {
      reportOnce("list", `gnomon: could not re-read the vault list: ${(e as Error).message}`);
      return;
    }
    reported.delete("list");
    for (const { name, path } of listed) {
      if (registry.has(name)) continue;
      if (!looksLikeVault(path)) {
        reportOnce(
          `${name}=${path}`,
          `gnomon: vault '${name}' not opened: ${path} has no articles/, talk/ and sources/. Restart the server to have it set up.`,
        );
        continue;
      }
      try {
        await openVault(registry, name, path, { scaffold: false });
        console.error(`gnomon: now serving vault '${name}' → ${path}`);
      } catch (e) {
        reportOnce(`${name}=${path}`, `gnomon: vault '${name}' not opened: ${(e as Error).message}`);
      }
    }
  });
}
