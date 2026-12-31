// How earlier tasks of a kind ended in a project, for the automatic choice of the model. Never the text of a task, and only facts:
// an undo, a turn that ended with an error of its own, a red or green /fix. That the model says it is done counts for nothing.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { EFFORTS, MODELS, type Brain, type Effort, type Model } from './shared/brain'
import type { CodeScreen } from './shared/protocol'

export const KINDS = ['typo', 'small', 'feature', 'refactor', 'risky'] as const
export type Kind = (typeof KINDS)[number]
export interface Outcome { kind: Kind; model: Model; effort: Effort; ok: boolean; /** Days since 1970. */ day: number }

const MOST = 200, DAYS = 90
const dayOf = (now: number): number => Math.floor(now / 86_400_000)

/** The top of the working tree: another worktree of the same repository is another one. */
function treeOf(folder: string): string {
  const from = realpathSync(folder)
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir
    if (dirname(dir) === dir) return from
  }
}
/** The same for every folder and worktree of a repository. */
function projectOf(folder: string): string {
  const dir = treeOf(folder), git = join(dir, '.git')
  const link = existsSync(git) && statSync(git).isFile() && /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/\n]+\s*$/.exec(readFileSync(git, 'utf8'))
  if (!link) return dir
  // By its real path, as treeOf gives the main folder: on macOS /tmp and /var are links.
  const main = resolve(dir, link[1]!)
  try { return realpathSync(main) } catch { return main }
}
function fileOf(folder: string, env: NodeJS.ProcessEnv): string {
  const state = env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local', 'state')
  return join(state, 'blue-code', 'outcomes', createHash('sha256').update(projectOf(folder)).digest('hex').slice(0, 32) + '.json')
}
const sound = (o: Outcome): boolean => !!o && KINDS.includes(o.kind) && MODELS.includes(o.model) && EFFORTS.includes(o.effort) && typeof o.ok === 'boolean' && Number.isSafeInteger(o.day)

/** Missing or damaged: no data. */
export function readOutcomes(folder: string, env = process.env, now = Date.now()): Outcome[] {
  try {
    const file = fileOf(folder, env)
    if (statSync(file).size > 100_000) return []
    const list = JSON.parse(readFileSync(file, 'utf8')) as Outcome[]
    return Array.isArray(list) && list.every(sound) ? list.filter((o) => o.day >= dayOf(now) - DAYS).slice(-MOST) : []
  } catch { return [] }
}

/** instead: an earlier one of the same task that a later fact has overruled. What cannot be written is lost, it never stops the work. */
export function recordOutcome(folder: string, task: { kind: Kind; model: Model; effort: Effort; ok: boolean }, env = process.env, now = Date.now(), instead?: Outcome): Outcome | undefined {
  // Built anew, so that nothing else a caller carries gets written.
  const one: Outcome = { kind: task.kind, model: task.model, effort: task.effort, ok: task.ok, day: dayOf(now) }
  if (!sound(one) || one.model === 'own') return
  try {
    const file = fileOf(folder, env), list = readOutcomes(folder, env, now)
    const old = instead ? list.map((o) => JSON.stringify(o)).lastIndexOf(JSON.stringify(instead)) : -1
    if (old >= 0) list.splice(old, 1)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    // Whole or not at all, also with two terminals at once.
    const half = `${file}.${randomBytes(6).toString('hex')}`
    writeFileSync(half, JSON.stringify([...list, one].slice(-MOST)), { mode: 0o600 })
    renameSync(half, file)
    return one
  } catch { return }
}

/** Follows the one task of this conversation until a fact tells how it ended. */
export function followTask(env = process.env) {
  let task: { folder: string; run: string; kind: Kind; brain: Brain; written?: Outcome } | null = null, busy = false
  /** An undo that was asked for. moved: it has opened a conversation of its own. */
  let undo: { before: Set<string>; moved: boolean; busy: boolean; over: boolean } | null = null
  const same = (folder: string): boolean => { try { return !!task && treeOf(folder) === treeOf(task.folder) } catch { return false } }
  const end = (ok: boolean): void => {
    if (!task) return
    task.written = recordOutcome(task.folder, { kind: task.kind, ...task.brain, ok }, env, Date.now(), task.written)
    // A failure stands; a success may still be undone.
    if (!ok) task = null
  }
  return {
    started(folder: string, run: string | null | undefined, kind: Kind, brain: Brain): void {
      task = run ? { folder, run, kind, brain } : null
      busy = true
      undo = null
    },
    seen(s: Pick<CodeScreen, 'run' | 'state' | 'trouble' | 'written'>): void {
      busy = s.state === 'running' || s.state === 'waiting'
      if (!task) return
      if (undo) {
        // The undo may open a conversation of its own, which is still about this task. Errors in it are not the task's.
        if (s.run && s.run !== task.run && !undo.moved) { task.run = s.run; undo.moved = true }
        if (s.run !== task.run) task = undo = null
        // It may still be refused: only what the app has written back counts.
        else if (s.written?.some((w) => w.back && !undo!.before.has(w.id))) {
          end(false)
          undo = null
        } else if (busy) { undo.busy = true; undo.over = false }
        // It has worked and is over, and nothing went back: refused. Two looks, for what was written may come one late.
        // After an error it stays: that one is not the task's. Another conversation is not its own any more.
        else if (undo.busy) { if (s.trouble) undo.moved = true; else if (undo.over) undo = null; else undo.over = true }
      } else if (s.run !== task.run) task = null
      // Signed out or a used-up plan says nothing about the model.
      else if (!busy && s.trouble === 'other') end(false)
    },
    /** /undo or /restore is about to be sent; written: what was there before. Returns what takes it back when it did not go out. */
    undoing(folder: string, written: CodeScreen['written']): () => void {
      const was = undo
      if (!same(folder)) return () => {}
      undo = { before: new Set(written?.map((w) => w.id)), moved: false, busy: false, over: false }
      return () => { undo = was }
    },
    /** While BLUE still works, a test says nothing about what it will have done. */
    fixed(folder: string, green: boolean): void {
      if (!busy && same(folder) && (!green || !task!.written)) end(green)
    }
  }
}
