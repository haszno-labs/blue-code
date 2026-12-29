import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLogin } from './login'
import { plain } from './text'

const noop = (): void => {}

test('the picker shows both logins and keeps the code out of the visible rows', async () => {
  const paths: string[] = []
  let received = false
  const login = createLogin(async (_method, path, body) => {
    paths.push(path)
    if (path === '/signin') return JSON.stringify({ phase: 'idle', claude: { found: true, signedIn: false }, codex: { found: true, signedIn: true } })
    if (path === '/signin/code?attempt=first') { received = body === 'sample'; return JSON.stringify({ phase: 'done' }) }
    return JSON.stringify({ phase: 'waiting', brand: 'console', attempt: 'first', url: 'https://console.anthropic.com/' })
  }, noop, noop, noop)
  const rows = (): string[] => login.view(80, 20)!.rows.map(plain)
  login.open()
  await Promise.resolve()
  assert.match(rows()[0]!, /Claude \(előfizetés\) +nincs bejelentkezve/)
  assert.match(rows()[2]!, /Codex \(ChatGPT\) +bejelentkezve/)
  login.press({ name: 'down' })
  login.press({ name: 'enter' })
  await Promise.resolve()
  login.press({ paste: 'sample' })
  const visible = rows().join('')
  login.press({ name: 'enter' })
  await Promise.resolve()
  assert.ok(visible.includes('••••••') && !visible.includes('sample'))
  assert.ok(received)
  assert.deepEqual(paths, ['/signin', '/signin?agent=console', '/signin/code?attempt=first'])
  assert.equal(login.view(80, 20), null)
  assert.equal(login.shouldPrompt(), false)
  login.clearTrouble()
  assert.equal(login.shouldPrompt(), true)
})

test('Codex ignores pasted words and Esc cancels the sign-in', async () => {
  const paths: string[] = []
  const login = createLogin(async (_method, path) => {
    paths.push(path)
    return JSON.stringify({ phase: 'waiting', brand: 'codex', attempt: 'second' })
  }, noop, noop, noop)
  login.open('codex')
  await Promise.resolve()
  login.press({ paste: 'sample' })
  login.press({ name: 'enter' })
  login.press({ name: 'esc' })
  assert.deepEqual(paths, ['/signin?agent=codex', '/signin/cancel?attempt=second'])
  assert.equal(login.view(80, 20), null)
})

test('Esc during startup cancels only the attempt returned by that request', async () => {
  const paths: string[] = []
  const login = createLogin(async (_method, path) => {
    paths.push(path)
    return JSON.stringify({ phase: 'opening', attempt: 'late' })
  }, noop, noop, noop)
  login.open('claude')
  login.press({ name: 'esc' })
  await Promise.resolve()
  assert.deepEqual(paths, ['/signin?agent=claude', '/signin/cancel?attempt=late'])
})

test('a successful poll lets a typed message through if the same trouble remains', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const paths: string[] = []
  const login = createLogin(async (_method, path) => {
    paths.push(path)
    return JSON.stringify(paths.length === 1 ? { phase: 'opening', attempt: 'mine' } : { phase: 'done' })
  }, noop, noop, noop)
  login.open('claude')
  await Promise.resolve()
  t.mock.timers.tick(700)
  await Promise.resolve()
  assert.deepEqual(paths, ['/signin?agent=claude', '/signin?quick=1&attempt=mine'])
  assert.equal(login.shouldPrompt(), false)
})

test('an older app needs an update but typed messages still go through', async () => {
  const errors: string[] = []
  const login = createLogin(async () => { throw Object.assign(new Error(), { status: 404 }) }, noop, noop, text => errors.push(text))
  login.open('claude')
  await Promise.resolve()
  assert.deepEqual(errors, ['Frissítsd a Haszno appot.'])
  login.clearTrouble()
  assert.equal(login.shouldPrompt(), false)
})
