import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { CodeScreen } from './shared/protocol'
import { fixArgs, fixUntilGreen, runFix, type FixParts, type FixTools } from './fix-loop'
import { fixBranch, loosened } from './project'
import { git, pushed } from './project-fixture'

const skip = process.platform === 'win32'
const red = (n: number) => ({ code: 1, log: `src/a.ts(${n},1): error TS2322: private words` })
const green = { code: 0, log: '' }

/** A runner and a BLUE that only play. */
function play(results: { code: number; log: string }[], over: Partial<FixParts> = {}, rounds = 3) {
  const calls: string[] = [], asked: string[] = [], end = new AbortController()
  const parts: FixParts = {
    test: async () => { calls.push('test'); return results.shift()! },
    repair: async (request) => { calls.push('repair'); asked.push(request) },
    changed: async () => ['src/a.ts'], warnings: async () => [],
    publish: async () => { calls.push('publish') }, say: () => {}, ...over
  }
  return { calls, asked, end, run: () => runFix(parts, { rounds, signal: end.signal, byHand: 'Commitold.' }) }
}

test('the words behind /fix --auto', () => {
  assert.deepEqual(fixArgs('--auto npm test'), { rounds: 3, command: 'npm test' })
  assert.deepEqual(fixArgs('--auto --kor 5 npm test -- --kor 9'), { rounds: 5, command: 'npm test -- --kor 9' })
  for (const bad of ['--auto', '--auto --kor 3', '--auto --kor', '--auto --kor 6 x', '--auto --kor 0 x', '--auto --kor 1.5 x', '--auto --kor npm test', 'npm test']) assert.equal(fixArgs(bad), null, bad)
})
test('green in round 2 stops, and BLUE gets places only, never the log', async () => {
  const p = play([red(1), red(2), green]), r = await p.run()
  assert.deepEqual([r.green, r.rounds, p.calls.join(' ')], [true, 2, 'test repair publish test repair publish test'])
  assert.match(p.asked[1]!, /src\/a.ts:2:1 TS2322/)
  assert.doesNotMatch(p.asked.join(), /private/)
})
test('still red after N rounds stops with a summary', async () => {
  const p = play([red(1), red(2), red(3)], {}, 2), r = await p.run()
  assert.deepEqual([r.green, r.rounds, p.calls.filter((c) => c === 'test').length], [false, 2, 3])
  assert.match(r.text, /2 kör után is piros[^]*Körök: 2\/2, feltöltött javítás: 2/)
})
test('the same failure again, or a repair that edits nothing, stops early', async () => {
  const same = play([{ code: 1, log: red(1).log + '\nduration_ms: 12.5' }, { code: 1, log: red(1).log + '\nduration_ms: 99' }]), r = await same.run()
  assert.deepEqual([r.green, r.rounds], [false, 1])
  assert.match(r.text, /Ugyanaz a hiba/)
  const none = play([red(1)], { changed: async () => [] }), n = await none.run()
  assert.deepEqual([n.green, none.calls.join(' ')], [false, 'test repair'])
  assert.match(n.text, /nem változtatott/)
})
test('75, 78 and 96 are no result: not green, and not a round', async () => {
  for (const code of [75, 78, 96]) {
    const p = play([{ code, log: red(1).log }]), r = await p.run()
    assert.deepEqual([r.green, r.rounds, p.calls.join(' ')], [false, 0, 'test'])
    assert.match(r.text, /Nincs eredmény/)
    const later = await play([red(1), { code, log: '' }]).run()
    assert.deepEqual([later.green, later.rounds], [false, 1])
  }
})
test('without the yes it stops after the first repair; a loosened test is told even when green', async () => {
  const p = play([red(1)], { publish: null }), r = await p.run()
  assert.deepEqual([r.green, p.calls.join(' ')], [false, 'test repair'])
  assert.match(r.text, /nem commitoltam. Commitold/)
  assert.match((await play([red(1), green], { warnings: async () => ['a.test.ts: kihagyott teszt'] }).run()).text, /Figyelem[^]*mielőtt elhiszed a zöldet[^]*kihagyott teszt/)
})
test('a stop ends it at once, also while the test hangs; a failed push is told', async () => {
  const p = play([], { test: () => new Promise(() => {}) }), running = p.run()
  p.end.abort('Esc-et nyomtál.')
  assert.match((await running).text, /leállt: Esc/)
  assert.match((await play([red(1)], { publish: async () => { throw new Error('Visszautasítva.') } }).run()).text, /Visszautasítva[^]*feltöltött javítás: 0/)
})
test('what makes a check easier is seen in the patch', () => {
  const patch = (file: string, body: string): string => `diff --git a/${file} b/${file}\n${body}\n`
  assert.deepEqual(loosened(patch('src/a.ts', '@@ -1 +1 @@\n-assert(a)\n+b')), [])
  assert.match(loosened(patch('src/a.test.ts', 'deleted file mode 100644\n@@ -1 +0,0 @@\n-x')).join(), /törölt tesztfájl/)
  assert.match(loosened(patch('src/a.test.ts', "@@ -1 +1 @@\n-  assert.equal(a, 1)\n+  assert.ok(a)")).join(), /átírt/)
  assert.match(loosened(patch('src/a.test.ts', "@@ -1,0 +1 @@\n+test.skip('b')")).join(), /kihagyott/)
  assert.match(loosened(patch('src/a.ts', '@@ -1,0 +1 @@\n+// @ts-ignore')).join(), /elhallgattat/)
  assert.match(loosened(patch('package.json', '@@ -1 +1 @@\n-a\n+b')).join(), /beállítása/)
})

const START: CodeScreen = { run: 'r1', state: 'finished', turnKey: 'k1', shop: null, messages: [{ at: '1', from: 'passed', text: 'x' }], steps: [], agents: [], asks: [], context: null }
/** The whole loop over a played conversation: BLUE's edit shows as a step, like in the app. */
function talk(o: { step?: string; state?: 'done' | 'refused'; during?: (t: { screen: CodeScreen; folder: string; away: boolean }) => void; resting?: boolean; yes?: boolean } = {}) {
  const view = { screen: { ...START }, folder: '/x/p', away: false }, end = new AbortController(), questions: string[] = [], published: string[][] = []
  let tests = 0, sent = 0
  const refresh = setInterval(() => { view.screen = { ...view.screen } }, 3)
  const tools: FixTools = {
    tick: 1, wait: 400,
    branch: async () => ({ repo: 'o/r', branch: 'claude/x', changed: async () => ['src/a.ts'], warnings: async () => [], publish: async (files) => { published.push(files) } }),
    test: async () => {
      if (o.resting) { o.during!(view); await new Promise(() => {}) }
      return ++tests < 3 ? red(tests) : green
    }
  }
  const first: boolean[] = []
  const text = fixUntilGreen({
    tested: (green) => { first.push(green) }, end, view: () => ({ ...view }), say: () => {}, confirm: async (q) => { questions.push(q); return o.yes ?? true },
    ready: () => async () => {
      const n = ++sent
      view.screen = { ...view.screen, run: 'r' + (n + 1), state: 'running', turnKey: 'w' + n, messages: [{ at: 'm' + n, from: 'passed', text: '…' }] }
      if (o.during) setTimeout(() => o.during!(view), 15)
      else setTimeout(() => { view.screen = { ...view.screen, state: 'finished', turnKey: 'k' + (n + 1), steps: [{ at: 's' + n, from: 'BLUE', tool: 'mcp__blue__edit_machine', state: o.state ?? 'done', input: o.step ?? 'action: replace\nfile: src/a.ts' }] } }, 15)
      return true
    }
  }, { rounds: 3, command: 'npm test' }, tools).catch((e: Error) => e.message).finally(() => clearInterval(refresh))
  return { text, questions, published, first }
}
test('it asks once, naming repository, branch and command, and follows BLUE through two repairs', async () => {
  const t = talk()
  assert.match(await t.text, /Zöld a teszt 2 javítás után/)
  assert.deepEqual(t.first, [false])
  assert.equal(t.questions.length, 1)
  assert.match(t.questions[0]!, /o\/r[^]*claude\/x[^]*npm test/)
  assert.equal(t.published.length, 2)
  const no = talk({ yes: false })
  assert.match(await no.text, /nem commitoltam[^]*claude\/x/)
  assert.equal(no.published.length, 0)
})
test('a change that no approved edit names is never committed', async () => {
  for (const o of [{ step: 'file: src/b.ts\nimport "src/a.ts"' }, { step: 'file: other/src/a.ts' }, { state: 'refused' as const }]) {
    const t = talk(o)
    assert.match(await t.text, /nem látom, hogy BLUE jóváhagyott/)
    assert.equal(t.published.length, 0)
  }
})
test('another message, another session, another folder, a stop or a closed app ends it', async () => {
  const cases: [Parameters<typeof talk>[0] & {}, RegExp][] = [
    [{ during: (v) => { v.screen = { ...v.screen, messages: [{ at: 'z', from: 'me', text: 'más' }] } } }, /új üzenet/],
    [{ during: (v) => { v.screen = { ...v.screen, run: 'idegen' } } }, /megváltozott a beszélgetés/],
    [{ during: (v) => { v.screen = { ...v.screen, state: 'stopped' } } }, /BLUE leállt/],
    [{ during: (v) => { v.folder = '/x/q' } }, /másik mappába/],
    [{ during: (v) => { v.away = true } }, /nem válaszol/]
  ]
  for (const [o, why] of cases) for (const resting of [false, true]) {
    const t = talk({ ...o, resting })
    assert.match(await t.text, why)
    assert.equal(t.published.length, 0)
  }
  assert.match(await talk({ resting: true, during: (v) => { v.screen = { ...v.screen, turnKey: 'k9' } } }).text, /megváltozott/)
})

test('the branch: refuses what is protected, dirty or moved, and pushes only its own files', { skip }, async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fix-'))), home = process.env.HOME
  process.env.HOME = dir
  try {
    const { at, remote } = pushed(dir), tip = (): string => git(remote, 'rev-parse', 'claude/javitas').trim()
    const answers = { main: 'main', own: false, rules: '[]' }
    const gh = { repo: () => 'o/r', get: async (args: string[]) => /\/rules\//.test(args[1]!) ? answers.rules : /\/branches\//.test(args[1]!) ? JSON.stringify({ protected: answers.own }) : JSON.stringify({ default_branch: answers.main }) }
    const none = new AbortController().signal
    git(at, 'checkout', '-q', 'main')
    await assert.rejects(fixBranch(at, gh), /Védett/)
    git(at, 'checkout', '-q', 'claude/javitas')
    for (const [over, back] of [[{ main: 'claude/javitas' }, { main: 'main' }], [{ own: true }, { own: false }], [{ rules: '[{"type":"pull_request"}]' }, { rules: '[]' }]]) {
      Object.assign(answers, over)
      await assert.rejects(fixBranch(at, gh), /Védett/)
      Object.assign(answers, back)
    }
    await assert.rejects(fixBranch(at, { ...gh, get: async () => { throw new Error() } }), /védett-e/)
    git(at, 'config', 'core.sshCommand', 'x')
    await assert.rejects(fixBranch(at, gh), /átirányíthatja/)
    git(at, 'config', '--unset', 'core.sshCommand')
    writeFileSync(path.join(at, 'új.txt'), 'x')
    await assert.rejects(fixBranch(at, gh), /el nem mentett/)
    rmSync(path.join(at, 'új.txt'))

    const b = await fixBranch(at, gh)
    assert.deepEqual(await b.changed(), [])
    writeFileSync(path.join(at, 'src', 'a.ts'), 'b\n')
    writeFileSync(path.join(at, 'src', 'új fájl.ts'), 'c\n')
    rmSync(path.join(at, 'src', 'a.test.ts'))
    const files = (await b.changed()).sort()
    assert.deepEqual(files, ['src/a.test.ts', 'src/a.ts', 'src/új fájl.ts'])
    assert.match((await b.warnings(files)).join(), /törölt tesztfájl/)
    await assert.rejects(b.publish(['src/a.ts'], none), /más is változott/)
    await assert.rejects(b.publish(files, AbortSignal.abort('Esc')))
    const before = tip()
    await b.publish(files, none)
    assert.notEqual(tip(), before)
    assert.equal(git(at, 'rev-parse', 'HEAD', '@{upstream}').trim().split('\n').join(), [tip(), tip()].join())

    // A secret stays here, and the index is as it was.
    writeFileSync(path.join(at, 'src', 'a.ts'), 'const k = "ghp_' + 'a1B2'.repeat(9) + '"\n')
    await assert.rejects(b.publish(['src/a.ts'], none), /titoknak/)
    assert.equal(git(at, 'diff', '--cached', '--name-only'), '')

    // Refused by the other side: the commit stays, nothing is forced.
    writeFileSync(path.join(at, 'src', 'a.ts'), 'd\n')
    writeFileSync(path.join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const kept = tip()
    await assert.rejects(b.publish(['src/a.ts'], none), /megmaradt[^]*visszautasította/)
    assert.equal(tip(), kept)
    rmSync(path.join(remote, 'hooks', 'pre-receive'))
    git(at, 'push', '-q')

    // Someone else pushes meanwhile: no commit either.
    const c = await fixBranch(at, gh), other = path.join(dir, 'masik')
    git(dir, 'clone', '-q', '-b', 'claude/javitas', remote, other)
    git(other, 'commit', '-q', '--allow-empty', '-m', 'más')
    git(other, 'push', '-q')
    appendFileSync(path.join(at, 'src', 'a.ts'), 'e\n')
    const head = git(at, 'rev-parse', 'HEAD')
    await assert.rejects(c.publish(['src/a.ts'], none), /más is feltöltött/)
    assert.equal(git(at, 'rev-parse', 'HEAD'), head)
  } finally { process.env.HOME = home; rmSync(dir, { recursive: true, force: true }) }
})
