import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { CodeScreen, CodeWrite } from './shared/protocol'
import { fixArgs, fixUntilGreen, runFix, type FixParts, type FixTools } from './fix-loop'
import { fileHash, fixBranch, GONE, loosened, remoteFix } from './project'
import { git, pushed } from './project-fixture'

const skip = process.platform === 'win32'
/** For what is not about approval. */
const any = (): boolean => true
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
test('75, 78, 96 and a command that could not start are no result: not green, and not a round', async () => {
  for (const code of [75, 78, 96, 124, 126, 127, 137, 143]) {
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

const START: CodeScreen = { run: 'r1', state: 'finished', turnKey: 'k1', shop: null, messages: [{ at: '1', from: 'passed', text: 'x' }], steps: [], written: [], agents: [], asks: [], context: null }
/** The whole loop over a played conversation: the app tells what BLUE's edit has written. In /x/p there is no file: an edit leaves GONE. */
function talk(o: { file?: string; folder?: string; none?: boolean; during?: (t: { screen: CodeScreen; folder: string; away: boolean }) => void; resting?: boolean; yes?: boolean } = {}) {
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
      else setTimeout(() => { view.screen = { ...view.screen, state: 'finished', turnKey: 'k' + (n + 1), steps: [{ at: 's' + n, from: 'BLUE', tool: 'mcp__blue__edit_machine', state: 'done', input: 'action: edit\npath: src/a.ts' }], written: o.none ? [] : [...view.screen.written!, { id: 'e' + n, folder: o.folder ?? '/x/p', file: o.file ?? 'src/a.ts', was: 'x', is: null }] } }, 15)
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
test('a change the app has not written is never committed, whatever the steps say', async () => {
  // none: the owner said no, though the step that asked them is done.
  for (const o of [{ file: 'src/b.ts' }, { folder: '/x/q' }, { none: true }]) {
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
    await assert.rejects(b.publish(['src/a.ts'], none, any), /más is változott/)
    await assert.rejects(b.publish(files, AbortSignal.abort('Esc'), any))
    const before = tip()
    await b.publish(files, none, any)
    assert.notEqual(tip(), before)
    assert.equal(git(at, 'rev-parse', 'HEAD', '@{upstream}').trim().split('\n').join(), [tip(), tip()].join())

    // A secret stays here, and the index is as it was.
    writeFileSync(path.join(at, 'src', 'a.ts'), 'const k = "ghp_' + 'a1B2'.repeat(9) + '"\n')
    await assert.rejects(b.publish(['src/a.ts'], none, any), /titoknak/)
    assert.equal(git(at, 'diff', '--cached', '--name-only'), '')

    // Refused by the other side: the commit stays, nothing is forced.
    writeFileSync(path.join(at, 'src', 'a.ts'), 'd\n')
    writeFileSync(path.join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const kept = tip()
    await assert.rejects(b.publish(['src/a.ts'], none, any), /megmaradt[^]*visszautasította/)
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
    await assert.rejects(c.publish(['src/a.ts'], none, any), /más is feltöltött/)
    assert.equal(git(at, 'rev-parse', 'HEAD'), head)
  } finally { process.env.HOME = home; rmSync(dir, { recursive: true, force: true }) }
})

/** One round in a real folder with a GitHub that only plays. play: what happens while BLUE works; edit: the app writes, as after a yes, and tells it. */
async function real(play: (t: { file: string; at: string; edit(content: string | Buffer | null, name?: string, more?: Partial<CodeWrite>): void; looks(): Promise<void> }) => Promise<void>, before?: (at: string) => void) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fix-'))), home = process.env.HOME
  process.env.HOME = dir
  const { at, remote } = pushed(dir), file = path.join(at, 'src', 'a.ts'), end = new AbortController()
  if (before) { before(at); git(at, 'add', '.'); git(at, 'commit', '-qm', 'alap'); git(at, 'push', '-q') }
  const tip = (): string => git(remote, 'rev-parse', 'claude/javitas'), old = tip()
  const view = { screen: { ...START }, folder: at, away: false }, refresh = setInterval(() => { view.screen = { ...view.screen } }, 5)
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const gh = { repo: () => 'o/r', get: async (args: string[]) => /\/rules\//.test(args[1]!) ? '[]' : JSON.stringify({ default_branch: 'main', protected: false }) }
  let tests = 0, edits = 0
  try {
    const text = await fixUntilGreen({
      end, view: () => ({ ...view }), say: () => {}, confirm: async () => true,
      ready: () => async () => {
        view.screen = { ...view.screen, run: 'r2', state: 'running', turnKey: 'w', messages: [{ at: 'm', from: 'passed', text: '…' }] }
        void (async () => {
          await wait(20)
          await play({ file, at, looks: () => wait(60), edit: (content, name = 'src/a.ts', more = {}) => {
            const target = path.join(at, name), hash = (): string | null => { const h = fileHash(target); return h === GONE ? null : h }, was = hash()
            if (content === null) rmSync(target); else writeFileSync(target, content)
            view.screen = { ...view.screen, written: [...view.screen.written!, { id: 'e' + ++edits, folder: at, file: name, was, is: hash(), ...more }] }
          } })
          view.screen = { ...view.screen, state: 'finished', turnKey: 'k2' }
        })()
        return true
      }
    }, { rounds: 1, command: 'npm test' }, { branch: (f) => fixBranch(f, gh), test: async () => ++tests === 1 ? red(1) : green, tick: 1, wait: 2000 }).catch((e: Error) => e.message)
    return { text, pushed: tip() !== old, there: git(remote, 'show', 'claude/javitas:src/a.ts') }
  } finally { clearInterval(refresh); process.env.HOME = home; rmSync(dir, { recursive: true, force: true }) }
}
test('approved edits are pushed: two of one file, a new file, and one that was undone is no change', { skip }, async () => {
  const r = await real(async (t) => {
    t.edit('b\n'); await t.looks()
    t.edit('c\n'); t.edit('új\n', 'src/n.ts'); t.edit('x\n', 'src/m.ts'); await t.looks()
    t.edit(null, 'src/m.ts', { back: true })
  })
  assert.match(r.text, /Zöld a teszt/)
  assert.equal(r.there, 'c\n')
})
test('with line ends git changes on its own it still knows its own work', { skip }, async () => {
  const r = await real(async (t) => { t.edit('b\r\nc\r\n') }, (at) => {
    git(at, 'config', 'core.autocrlf', 'true')
    writeFileSync(path.join(at, 'src', 'a.ts'), 'a\r\nc\r\n')
  })
  assert.match(r.text, /Zöld a teszt/)
  assert.equal(r.there, 'b\nc\n')
})
test('what somebody else writes into the approved file is not pushed', { skip }, async () => {
  const owner = 'OWNER HALF DONE\n'
  const cases: Parameters<typeof real>[0][] = [
    // After the edit, at once.
    async (t) => { t.edit('b\n'); writeFileSync(t.file, 'b\n' + owner) },
    // Before the first edit, and between two: BLUE's own carries it along.
    async (t) => { writeFileSync(t.file, owner); t.edit(owner + 'b\n') },
    async (t) => { t.edit('b\n'); writeFileSync(t.file, 'b\n' + owner); t.edit('c\n' + owner) },
    async (t) => { t.edit('b\n'); await t.looks(); writeFileSync(t.file, 'b\n' + owner); await t.looks(); t.edit('c\n' + owner); await t.looks(); t.edit('d\n' + owner) },
    // Another file, and the same name in another folder.
    async (t) => { t.edit('b\n'); writeFileSync(path.join(t.at, 'src', 'b.ts'), owner) },
    async (t) => { t.edit('b\n', 'src/a.ts', { folder: '/x/q' }) },
    // Its own new file, where the owner had put one meanwhile.
    async (t) => { writeFileSync(path.join(t.at, 'src', 'n.ts'), owner); t.edit(owner + 'b\n', 'src/n.ts') }
  ]
  for (const [i, play] of cases.entries()) {
    const r = await real(play)
    assert.equal(r.pushed, false, `${i}: ${r.text}`)
    assert.match(r.text, /nem BLUE jóváhagyott|nem látom, hogy BLUE jóváhagyott/)
  }
})
test('line ends somebody else changed are foreign work where git changes none', { skip }, async () => {
  const r = await real(async (t) => { writeFileSync(t.file, 'a\r\nc\r\n'); t.edit('b\r\nc\r\n') }, (at) => writeFileSync(path.join(at, 'src', 'a.ts'), 'a\nc\n'))
  assert.equal(r.pushed, false)
  assert.match(r.text, /nem BLUE jóváhagyott/)
})
test('a merge that changes no file does not go out with the repair', { skip }, async () => {
  // The other branch holds a commit nobody has pushed; git status is empty, and one more commit would take it along.
  const merge = (at: string): void => {
    git(at, 'checkout', '-qb', 'private'); writeFileSync(path.join(at, 'src', 'p.ts'), 'PRIVATE\n'); git(at, 'add', '.'); git(at, 'commit', '-qm', 'private')
    git(at, 'checkout', '-q', 'claude/javitas'); git(at, 'merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'private')
    assert.equal(git(at, 'status', '--porcelain'), '')
  }
  const r = await real(async (t) => { merge(t.at); t.edit('b\n') })
  assert.equal(r.pushed, false)
  assert.match(r.text, /Félbehagyott git-művelet/)
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fix-'))), home = process.env.HOME
  process.env.HOME = dir
  try {
    const { at } = pushed(dir)
    merge(at)
    await assert.rejects(fixBranch(at, { repo: () => 'o/r', get: async (args) => /\/rules\//.test(args[1]!) ? '[]' : JSON.stringify({ default_branch: 'main', protected: false }) }), /Félbehagyott git-művelet/)
    assert.ok(git(at, 'rev-parse', 'MERGE_HEAD'))
  } finally { process.env.HOME = home; rmSync(dir, { recursive: true, force: true }) }
})
test('an app that does not tell what it wrote is asked to be updated, before any question', async () => {
  const { written: _, ...old } = START
  let asked = false
  const text = await fixUntilGreen({ end: new AbortController(), view: () => ({ screen: old, folder: '/x/p', away: false }), say: () => {}, confirm: async () => asked = true, ready: () => async () => true }, { rounds: 1, command: 'npm test' }).catch((e: Error) => e.message)
  assert.match(text, /frissítsd a Haszno appot[^]*\/fix npm test/)
  assert.equal(asked, false)
})
test('approval is used up by the commit', async () => {
  // The same change comes back in round 2, but BLUE edits another file there.
  let n = 0
  const t = talk({ get file() { return ++n === 1 ? 'src/a.ts' : 'src/b.ts' } })
  assert.match(await t.text, /nem látom, hogy BLUE jóváhagyott/)
  assert.equal(t.published.length, 1)
})
test('a secret is found whatever the attributes, the bytes or the name; what is no text stays here', { skip }, async () => {
  const token = 'ghp_' + 'a1B2'.repeat(9), attributes = (at: string): void => writeFileSync(path.join(at, '.gitattributes'), 'src/a.ts -diff\nsrc/c.ts binary\n')
  const cases: [string, string | Buffer, RegExp][] = [
    ['src/a.ts', `const k = "${token}"\n`, /titoknak/], ['src/c.ts', `const k = "${token}"\n`, /titoknak/],
    ['src/n.ts', `\0\nconst k = "${token}"\n`, /titoknak/], [`src/${token}.ts`, 'x\n', /titoknak/], [`src/${token}.ts`, '', /nevében titoknak/],
    ['src/n.ts', Buffer.from(`const k = "${token}"\n`, 'utf16le'), /titoknak|nem olvasható/], ['src/n.ts', 'a\0b\n', /nem olvasható/], ['src/n.ts', Buffer.from([0x61, 0xe1, 0x0a]), /nem olvasható/]
  ]
  for (const [name, content, why] of cases) {
    const r = await real(async (t) => { t.edit(content, name) }, attributes)
    assert.equal(r.pushed, false, name)
    assert.match(r.text, why)
    assert.ok(!r.text.includes(token))
  }
  const fine = await real(async (t) => { t.edit('b\n') }, attributes)
  assert.equal(fine.there, 'b\n')
})
test('publish looks at the staged content, its rights and the protection once more', { skip }, async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fix-'))), home = process.env.HOME
  process.env.HOME = dir
  try {
    const { at, remote } = pushed(dir), file = path.join(at, 'src', 'a.ts'), none = new AbortController().signal, tip = (): string => git(remote, 'rev-parse', 'claude/javitas')
    let shut = false
    const gh = { repo: () => 'o/r', get: async (args: string[]) => { if (/\/rules\//.test(args[1]!)) return '[]'; return JSON.stringify({ default_branch: 'main', protected: shut }) } }
    const b = await fixBranch(at, gh), old = tip(), head = git(at, 'rev-parse', 'HEAD')
    writeFileSync(file, 'b\n')
    const hash = fileHash(file), yes = (f: string, h: string): boolean => f === 'src/a.ts' && h === hash
    shut = true
    await assert.rejects(b.publish(['src/a.ts'], none, yes), /Közben védett/)
    shut = false
    writeFileSync(file, 'b\nmás\n')
    await assert.rejects(b.publish(['src/a.ts'], none, yes), /nem BLUE jóváhagyott/)
    writeFileSync(file, 'b\n')
    chmodSync(file, 0o755)
    await assert.rejects(b.publish(['src/a.ts'], none, yes), /nem BLUE jóváhagyott/)
    chmodSync(file, 0o644)
    rmSync(file)
    await assert.rejects(b.publish(['src/a.ts'], none, yes), /nem BLUE jóváhagyott/)
    assert.deepEqual([tip(), git(at, 'rev-parse', 'HEAD'), git(at, 'diff', '--cached', '--name-only')], [old, head, ''])
    // Line ends git changes on its own are no foreign work.
    git(at, 'config', 'core.autocrlf', 'true')
    writeFileSync(file, 'b\r\nc\r\n')
    const crlf = fileHash(file)
    await b.publish(['src/a.ts'], none, (_f, h) => h === crlf)
    assert.equal(git(remote, 'show', 'claude/javitas:src/a.ts'), 'b\nc\n')
  } finally { process.env.HOME = home; rmSync(dir, { recursive: true, force: true }) }
})
test('a command that could not start gives no draft either', { skip }, async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fix-'))), { HOME, PATH } = process.env
  Object.assign(process.env, { HOME: dir, PATH: path.join(dir, 'bin') + ':' + PATH })
  try {
    const { at } = pushed(dir)
    mkdirSync(path.join(dir, 'bin'))
    writeFileSync(path.join(dir, 'bin', 'fcc-worker'), '#!/bin/sh\necho "sh: vitets: not found"\nexit 127\n', { mode: 0o755 })
    await assert.rejects(remoteFix(at, 'npx vitets'), /Nincs felhős teszteredmény/)
  } finally { Object.assign(process.env, { HOME, PATH }); rmSync(dir, { recursive: true, force: true }) }
})
