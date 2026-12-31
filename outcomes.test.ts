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
const step = (action: string, state: 'working' | 'done' | 'refused' = 'done', at = '1') => ({ at, from: 'BLUE', tool: 'mcp__blue__edit_machine', state, input: 'action: ' + action })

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
  for (const trouble of [undefined, 'signin', 'limit'] as const) follow.seen({ run: 'r', state: 'finished', trouble, steps: [] })
  assert.deepEqual(oks(), [])
  // A green test is a success once; an undo after it overrules it.
  follow.fixed(project, true)
  follow.fixed(project, true)
  assert.deepEqual(oks(), [true])
  follow.undoing(project, [])
  for (let i = 0; i < 2; i++) follow.seen({ run: 'r', state: 'finished', steps: [step('undo')] })
  assert.deepEqual(oks(), [false])
  begin()
  follow.seen({ run: 'r', state: 'finished', trouble: 'other', steps: [] })
  follow.seen({ run: 'r', state: 'finished', trouble: 'other', steps: [] })
  assert.deepEqual(oks(), [false, false])
  begin()
  follow.seen({ run: 'r', state: 'finished', steps: [] })
  follow.fixed(project, false)
  follow.fixed(project, true)
  assert.deepEqual(oks(), [false, false, false])
  // Another conversation: what happens there is not about this task.
  begin()
  follow.seen({ run: 'else', state: 'finished', trouble: 'other', steps: [] })
  follow.undoing(project, [])
  follow.seen({ run: 'else', state: 'finished', steps: [step('undo')] })
  assert.equal(oks().length, 3)
})

test('an undo counts when it is done, also in a conversation of its own', (t) => {
  const { project, env } = place(t), follow = followTask(env)
  const oks = () => readOutcomes(project, env).map((o) => o.ok)
  const begin = () => { follow.started(project, 'r1', 'small', { model: 'sonnet', effort: 'medium' }); follow.seen({ run: 'r1', state: 'finished', steps: [] }) }
  begin()
  follow.fixed(project, true)
  follow.undoing(project, [])
  follow.seen({ run: 'r2', state: 'running', steps: [step('undo', 'working')] })
  assert.deepEqual(oks(), [true])
  // Refused: the success stands. A second try that is carried out overrules it.
  follow.seen({ run: 'r2', state: 'finished', trouble: 'other', steps: [step('undo', 'refused')] })
  assert.deepEqual(oks(), [true])
  follow.undoing(project, [step('undo', 'refused')])
  // A look on the way still shows the conversation before.
  follow.seen({ run: 'r2', state: 'finished', steps: [step('undo', 'refused')] })
  follow.seen({ run: 'r3', state: 'finished', steps: [step('checkpoint'), step('restore', 'done', '2')] })
  assert.deepEqual(oks(), [false])
  // An old undo is not this one, and one that did not go out is none.
  begin()
  follow.undoing(project, [step('undo')])
  follow.seen({ run: 'r1', state: 'finished', steps: [step('undo')] })
  assert.equal(oks().length, 1)
  begin()
  follow.undoing(project, [])()
  follow.seen({ run: 'r2', state: 'finished', steps: [step('undo')] })
  assert.equal(oks().length, 1)
})

test('a result from another worktree is not about this task', (t) => {
  const { root, project, env } = place(t), follow = followTask(env), tree = join(root, 'tree'), sub = join(project, 'src')
  mkdirSync(tree)
  mkdirSync(sub)
  writeFileSync(join(tree, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'w')}\n`)
  follow.started(project, 'r', 'small', { model: 'sonnet', effort: 'medium' })
  follow.seen({ run: 'r', state: 'finished', steps: [] })
  follow.fixed(tree, false)
  assert.equal(readOutcomes(project, env).length, 0)
  follow.fixed(sub, false)
  assert.equal(readOutcomes(tree, env).length, 1)
})
