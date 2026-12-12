/**
 * Talk-page signatures that say who is speaking.
 *
 * A vault shared by several people needs each entry to name its author:
 * `~ana` for a person, `~ana's gnome (model-id)` for the model working
 * for her. The person's name comes from:
 *
 *   1. Env var GNOMON_PERSON, when set.
 *   2. Otherwise the vault's git `user.name`.
 *
 * It is kept apart from the gnome's commit identity (see git.ts), which
 * may be a shared bot account. With no name available the signatures
 * fall back to the single-user forms, `~user` and `~gnome (model-id)`.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** Remove characters that would break the `**~name** · date` line. */
export function cleanPersonName(raw: string): string {
  return raw.replace(/[*~\r\n]/g, " ").replace(/\s+/g, " ").trim();
}

export async function loadPersonName(vaultPath: string): Promise<string> {
  const fromEnv = cleanPersonName(process.env.GNOMON_PERSON ?? "");
  if (fromEnv) return fromEnv;
  try {
    const { stdout } = await execFileP("git", ["-C", vaultPath, "config", "user.name"]);
    return cleanPersonName(stdout);
  } catch {
    return "";
  }
}

/** `~ana`, or `~user` when no name is known. */
export function personSignature(person: string): string {
  const name = cleanPersonName(person);
  return name ? `~${name}` : "~user";
}

/** `~ana's gnome (model-id)`, or `~gnome (model-id)` when no name is known. */
export function gnomeSignature(person: string, modelId?: string): string {
  const name = cleanPersonName(person);
  const mid = modelId ?? "unknown-model";
  return name ? `~${name}'s gnome (${mid})` : `~gnome (${mid})`;
}
