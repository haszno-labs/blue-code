import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { followTask, readOutcomes, recordOutcome } from './outcomes'

function place(t: { after(f: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'blue-outcomes-')), project = join(root, 'project'), env = { XDG_STATE_HOME: join(root, 'state') }
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(project, '.git', 'worktrees', 'w'), { recursive: true })
  const dir = join(env.XDG_STATE_HOME, 'blue-code', 'outcomes')
  return { root, project, env, file: () => join(dir, readdirSync(dir)[0]!) }
}
const task = { kind: 'small' as const, model: 'sonnet' as const, effort: 'medium' as const, ok: true }

test('only the five facts are stored, per project, at most 200 and for 90 days', (t) => {
  const { root, project, env, file } = place(t), DAY = 86_400_000
  recordOutcome(project, { ...task, text: 'secret task' } as typeof task, env, 100 * DAY)
  assert.deepEqual(JSON.parse(readFileSync(file(), 'utf8')), [{ ...task, day: 100 }])
  assert.equal(readOutcomes(project, env, 190 * DAY).length, 1)
  assert.equal(readOutcomes(project, env, 191 * DAY).length, 0)
  for (let i = 0; i < 205; i++) recordOutcome(project, task, env, 100 * DAY)
  assert.equal(JSON.parse(readFileSync(file(), 'utf8')).length, 200)
  // A subfolder and a worktree are the same project, another folder is not.
  const sub = join(project, 'src'), tree = join(root, 'tree'), other = join(root, 'other')
  for (const dir of [sub, tree, other]) mkdirSync(dir)
  writeFileSync(join(tree, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'w')}\n`)
  assert.deepEqual([sub, tree, other].map((d) => readOutcomes(d, env, 100 * DAY).length), [200, 200, 0])
  assert.equal(recordOutcome(project, { ...task, model: 'own' }, env), undefined)
})

test('a damaged file means no data, and the next fact starts anew', (t) => {
  const { project, env, file } = place(t)
  recordOutcome(project, task, env)
  for (const words of ['{', '{}', '[null]', '[{"kind":"x"}]']) {
    writeFileSync(file(), words)
    assert.deepEqual(readOutcomes(project, env), [])
  }
  recordOutcome(project, task, env)
  assert.equal(readOutcomes(project, env).length, 1)
  assert.deepEqual(readOutcomes(join(project, 'missing'), env), [])
})

test('an outcome counts only from facts', (t) => {
  const { project, env } = place(t), follow = followTask(env)
  const oks = () => readOutcomes(project, env).map((o) => o.ok)
  const begin = (run = 'r') => follow.started(project, run, 'small', { model: 'sonnet', effort: 'medium' })
  // Done, as the model says, or signed out, or out of plan: nothing.
  begin()
  follow.fixed(project, true)
  for (const trouble of [undefined, 'signin', 'limit'] as const) follow.seen({ run: 'r', state: 'finished', trouble })
  assert.deepEqual(oks(), [])
  // A green test is a success once; an undo after it overrules it.
  follow.fixed(project, true)
  follow.fixed(project, true)
  assert.deepEqual(oks(), [true])
  follow.undone(project)
  follow.undone(project)
  assert.deepEqual(oks(), [false])
  begin()
  follow.seen({ run: 'r', state: 'finished', trouble: 'other' })
  follow.seen({ run: 'r', state: 'finished', trouble: 'other' })
  assert.deepEqual(oks(), [false, false])
  begin()
  follow.seen({ run: 'r', state: 'finished' })
  follow.fixed(project, false)
  follow.fixed(project, true)
  assert.deepEqual(oks(), [false, false, false])
  // Another conversation: what happens there is not about this task.
  begin()
  follow.seen({ run: 'else', state: 'finished', trouble: 'other' })
  follow.undone(project)
  assert.equal(oks().length, 3)
})
