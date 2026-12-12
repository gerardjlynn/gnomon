/**
 * Test helpers: throwaway vaults in temporary git repositories.
 *
 * `sharedVault(["ana", "lee"])` makes a bare origin and one clone per
 * person, each with its own Vault and GitOps, the way several people
 * would share one vault.
 */

import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GitOps } from "./git.js";
import { Vault } from "./vault.js";

const execFileP = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", args, { cwd });
  return stdout.trim();
}

export interface Seat {
  name: string;
  path: string;
  vault: Vault;
  git: GitOps;
  read(file: string): Promise<string>;
  write(file: string, text: string): Promise<void>;
}

async function seat(name: string, path: string): Promise<Seat> {
  await git(path, "config", "user.name", name);
  await git(path, "config", "user.email", `${name}@example.invalid`);
  await git(path, "config", "commit.gpgsign", "false");
  return {
    name,
    path,
    vault: new Vault(path),
    git: new GitOps(path, { name, email: `${name}@example.invalid` }, name),
    read: (file) => readFile(join(path, file), "utf-8"),
    write: async (file, text) => {
      await mkdir(join(path, file, ".."), { recursive: true });
      await writeFile(join(path, file), text, "utf-8");
    },
  };
}

export const ARTICLE = `---\ntitle: Budget\ntype: note\nstatus: stub\n---\nTravel is 4,000.\n`;

export interface Shared {
  root: string;
  origin: string;
  seats: Record<string, Seat>;
  cleanup(): Promise<void>;
}

/** A bare origin with one article, and a clone of it for each name. */
export async function sharedVault(names: string[]): Promise<Shared> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gnomon-test-")));
  const origin = join(root, "origin.git");
  await execFileP("git", ["init", "-q", "--bare", "-b", "main", origin]);

  const seedPath = join(root, "seed");
  await execFileP("git", ["init", "-q", "-b", "main", seedPath]);
  const seed = await seat("seed", seedPath);
  await seed.vault.ensureLayout();
  await seed.write("articles/budget.md", ARTICLE);
  await git(seedPath, "add", "-A");
  await git(seedPath, "commit", "-q", "-m", "seed");
  await git(seedPath, "remote", "add", "origin", origin);
  await git(seedPath, "push", "-q", "origin", "main");

  const seats: Record<string, Seat> = {};
  for (const name of names) {
    const path = join(root, name);
    await execFileP("git", ["clone", "-q", origin, path]);
    seats[name] = await seat(name, path);
  }
  return { root, origin, seats, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** A vault with no remote at all. */
export async function loneVault(name = "solo"): Promise<{ seat: Seat; cleanup(): Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gnomon-test-")));
  await execFileP("git", ["init", "-q", "-b", "main", root]);
  const s = await seat(name, root);
  await s.vault.ensureLayout();
  await s.write("articles/budget.md", ARTICLE);
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "seed");
  return { seat: s, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Post a talk entry and sync it, as the `post_to_talk` tool does. */
export async function post(s: Seat, slug: string, heading: string, text: string, push = true) {
  await s.vault.postToTalk(slug, heading, `**~${s.name}** · 2026-12-12\n${text}`);
  return s.git.commitAndSync({ message: `talk: ${s.name} on ${slug}`, files: [`talk/${slug}.md`], push });
}
