/**
 * The extension's own files: recorded conversations and their state stay readable only by the person
 * who records them, and each write lands whole or not at all.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
export type FsEntry = { name: string; kind: 'file' | 'dir' | 'other'; isLink: boolean }

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export async function readText(path: string): Promise<string> {
  return readFile(path, 'utf8')
}

/** The text of a file, or undefined when there is none. */
export async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Write `text` whole: to a private temporary file beside `path`, then renamed over it. */
export async function writePrivate(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Create `path` with `text`, failing if it already exists. */
export async function writeExclusive(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, { flag: 'wx' })
}

/** Write a file someone else owns, such as a repository's settings, keeping the default permissions. */
export async function writeShared(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

export async function list(path: string): Promise<FsEntry[]> {
  const entries = await readdir(path, { withFileTypes: true })
  return entries.map((entry) => ({
    name: entry.name,
    kind: entry.isFile() ? 'file' : entry.isDirectory() ? 'dir' : 'other',
    isLink: entry.isSymbolicLink(),
  }))
}

export async function size(path: string): Promise<number> {
  return (await stat(path)).size
}

export async function remove(path: string): Promise<void> {
  await rm(path, { force: true })
}

/** Synchronous best-effort read for parent-bridge handoff files. */
export function readIfExistsSync(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** Synchronous private write (`0o700` dir, `0o600` file) for parent-bridge handoff files. */
export function writePrivateSync(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, text, { mode: 0o600 })
}

/** Synchronous best-effort file removal. */
export function removeSync(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    /* already removed or inaccessible */
  }
}

/** Canonicalize a path via `realpathSync`, falling back to `resolve` if it does not exist yet. */
export function canonicalPathSync(target: string): string {
  const resolved = resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

/** Resolve the shared git common-dir synchronously without spawning a subprocess, or undefined outside git. */
export function gitCommonDirSync(startCwd: string): string | undefined {
  let current = canonicalPathSync(startCwd)
  for (;;) {
    const dotGit = join(current, '.git')
    if (existsSync(dotGit)) {
      try {
        const info = statSync(dotGit)
        if (info.isDirectory()) return canonicalPathSync(dotGit)
        if (info.isFile()) {
          const line = readFileSync(dotGit, 'utf8').trim()
          const match = /^gitdir:\s*(.+)$/m.exec(line)
          if (!match) return undefined
          const gitDir = canonicalPathSync(resolve(current, match[1]!.trim()))
          const commonFile = join(gitDir, 'commondir')
          if (existsSync(commonFile)) {
            const rel = readFileSync(commonFile, 'utf8').trim()
            if (rel) return canonicalPathSync(resolve(gitDir, rel))
          }
          return gitDir
        }
      } catch {
        return undefined
      }
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}
