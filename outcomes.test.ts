import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
const wrote = (id = '1', back = true) => ({ id, folder: '/p', file: 'a.ts', was: 'x', is: 'y', ...(back ? { back: true as const } : {}) })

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

test('a worktree that names its project through a link is the same project', { skip: process.platform === 'win32' }, (t) => {
  const { root, project, env } = place(t), link = join(root, 'link'), tree = join(root, 'tree')
  symlinkSync(root, link)
  mkdirSync(tree)
  writeFileSync(join(tree, '.git'), `gitdir: ${join(link, 'project', '.git', 'worktrees', 'w')}\n`)
  recordOutcome(project, task, env)
  assert.equal(readOutcomes(tree, env).length, 1)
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
  for (const trouble of [undefined, 'signin', 'limit'] as const) follow.seen({ run: 'r', state: 'finished', trouble, written: [] })
  assert.deepEqual(oks(), [])
  // A green test is a success once; an undo after it overrules it.
  follow.fixed(project, true)
  follow.fixed(project, true)
  assert.deepEqual(oks(), [true])
  follow.undoing(project, [])
  for (let i = 0; i < 2; i++) follow.seen({ run: 'r', state: 'finished', written: [wrote()] })
  assert.deepEqual(oks(), [false])
  begin()
  follow.seen({ run: 'r', state: 'finished', trouble: 'other', written: [] })
  follow.seen({ run: 'r', state: 'finished', trouble: 'other', written: [] })
  assert.deepEqual(oks(), [false, false])
  begin()
  follow.seen({ run: 'r', state: 'finished', written: [] })
  follow.fixed(project, false)
  follow.fixed(project, true)
  assert.deepEqual(oks(), [false, false, false])
  // Another conversation: what happens there is not about this task.
  begin()
  follow.seen({ run: 'else', state: 'finished', trouble: 'other', written: [] })
  follow.undoing(project, [])
  follow.seen({ run: 'else', state: 'finished', written: [wrote()] })
  assert.equal(oks().length, 3)
})

test('an undo counts when it is done, also in a conversation of its own', (t) => {
  const { project, env } = place(t), follow = followTask(env)
  const oks = () => readOutcomes(project, env).map((o) => o.ok)
  const begin = () => { follow.started(project, 'r1', 'small', { model: 'sonnet', effort: 'medium' }); follow.seen({ run: 'r1', state: 'finished', written: [] }) }
  begin()
  follow.fixed(project, true)
  follow.undoing(project, [])
  follow.seen({ run: 'r2', state: 'running', written: [] })
  assert.deepEqual(oks(), [true])
  // Refused: the success stands. A second try that is carried out overrules it.
  follow.seen({ run: 'r2', state: 'finished', trouble: 'other', written: [] })
  assert.deepEqual(oks(), [true])
  follow.undoing(project, [])
  // A look on the way still shows the conversation before.
  follow.seen({ run: 'r2', state: 'finished', written: [] })
  follow.seen({ run: 'r3', state: 'finished', written: [wrote('2', false), wrote('3')] })
  assert.deepEqual(oks(), [false])
  // After a refused one, what goes wrong later in the same conversation counts again.
  begin()
  follow.undoing(project, [])
  follow.seen({ run: 'r1', state: 'running', written: [] })
  for (let i = 0; i < 2; i++) follow.seen({ run: 'r1', state: 'finished', written: [] })
  follow.seen({ run: 'r1', state: 'finished', trouble: 'other', written: [] })
  assert.deepEqual(oks(), [false, false])
  // An old undo is not this one, and one that did not go out is none.
  begin()
  follow.undoing(project, [wrote()])
  follow.seen({ run: 'r1', state: 'finished', written: [wrote()] })
  assert.equal(oks().length, 2)
  begin()
  follow.undoing(project, [])()
  follow.seen({ run: 'r2', state: 'finished', written: [wrote()] })
  assert.equal(oks().length, 2)
})

test('an undo that ends in an error leaves the result, and one told a look late still counts', (t) => {
  const { project, env } = place(t), follow = followTask(env)
  const oks = () => readOutcomes(project, env).map((o) => o.ok)
  follow.started(project, 'r', 'small', { model: 'sonnet', effort: 'medium' })
  follow.seen({ run: 'r', state: 'finished', written: [] })
  follow.fixed(project, true)
  follow.undoing(project, [])
  follow.seen({ run: 'r', state: 'running', written: [] })
  for (let i = 0; i < 4; i++) follow.seen({ run: 'r', state: 'finished', trouble: 'other', written: [] })
  assert.deepEqual(oks(), [true])
  follow.undoing(project, [])
  follow.seen({ run: 'r', state: 'running', written: [] })
  follow.seen({ run: 'r', state: 'finished', written: [] })
  follow.seen({ run: 'r', state: 'finished', written: [wrote()] })
  assert.deepEqual(oks(), [false])
  // After the error another conversation begins, which is not about this task.
  follow.started(project, 'r', 'small', { model: 'sonnet', effort: 'medium' })
  follow.seen({ run: 'r', state: 'finished', written: [] })
  follow.fixed(project, true)
  follow.undoing(project, [])
  follow.seen({ run: 'r', state: 'running', written: [] })
  follow.seen({ run: 'r', state: 'finished', trouble: 'other', written: [] })
  follow.seen({ run: 'else', state: 'finished', written: [wrote('9')] })
  assert.deepEqual(oks(), [false, true])
})

test('a result from another worktree is not about this task', (t) => {
  const { root, project, env } = place(t), follow = followTask(env), tree = join(root, 'tree'), sub = join(project, 'src')
  mkdirSync(tree)
  mkdirSync(sub)
  writeFileSync(join(tree, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'w')}\n`)
  follow.started(project, 'r', 'small', { model: 'sonnet', effort: 'medium' })
  follow.seen({ run: 'r', state: 'finished', written: [] })
  follow.fixed(tree, false)
  assert.equal(readOutcomes(project, env).length, 0)
  follow.fixed(sub, false)
  assert.equal(readOutcomes(tree, env).length, 1)
})
