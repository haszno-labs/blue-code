import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
/** A repository with a branch: one file changed in a commit, one not committed, one new. */
export function project(dir: string): string {
  const at = path.join(dir, 'bolt')
  mkdirSync(path.join(at, 'src'), { recursive: true })
  git(at, 'init', '-q', '-b', 'main')
  writeFileSync(path.join(at, 'src', 'kosar.ts'), 'a\nb\n')
  writeFileSync(path.join(at, 'olvass.md'), 'x\n')
  git(at, 'add', '.')
  git(at, 'commit', '-qm', 'első')
  git(at, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(at, 'checkout', '-q', '-b', 'claude/kosar')
  writeFileSync(path.join(at, 'src', 'kosar.ts'), 'a\nc\nd\n')
  git(at, 'commit', '-qam', 'második')
  writeFileSync(path.join(at, 'olvass.md'), 'x\ny\n')
  writeFileSync(path.join(at, 'új fájl.txt'), 'egy\nkettő')
  return at
}
/** A clean work branch that is pushed to a repository beside it. */
export function pushed(dir: string): { at: string; remote: string } {
  const remote = path.join(dir, 'tavoli.git'), at = path.join(dir, 'raktar')
  mkdirSync(path.join(at, 'src'), { recursive: true })
  git(dir, 'init', '-q', '--bare', remote)
  git(at, 'init', '-q', '-b', 'main')
  git(at, 'config', 'user.name', 't')
  git(at, 'config', 'user.email', 't@example.com')
  git(at, 'config', 'commit.gpgsign', 'false')
  writeFileSync(path.join(at, 'src', 'a.ts'), 'a\n')
  writeFileSync(path.join(at, 'src', 'a.test.ts'), "test('a', () => {\n  assert.equal(a, 1)\n})\n")
  git(at, 'add', '.')
  git(at, 'commit', '-qm', 'első')
  git(at, 'remote', 'add', 'origin', remote)
  git(at, 'push', '-q', '-u', 'origin', 'main')
  git(at, 'checkout', '-q', '-b', 'claude/javitas')
  git(at, 'push', '-q', '-u', 'origin', 'claude/javitas')
  return { at, remote }
}
