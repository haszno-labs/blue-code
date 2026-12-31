import test from 'node:test'
import assert from 'node:assert/strict'
import type { Kind, Outcome } from './outcomes'
import type { Model } from './shared/brain'
import { choose, chooseBrain, kindOf, taskOf } from './routing'

const past = (kind: Kind, model: Model, good: number, bad: number): Outcome[] =>
  Array.from({ length: good + bad }, (_, i) => ({ kind, model, effort: 'medium' as const, ok: i < good, day: 1 }))

test('without data the choice is exactly the one by keywords', () => {
  const expected: [string, Model, string][] = [
    ['Biztonsági migráció', 'opus', 'high'], ['refaktoráld a kosarat', 'opus', 'high'], ['deadlock a sorban', 'opus', 'high'],
    ['Javítsd az elírást', 'haiku', 'low'], ['Fordítsd le ezt', 'haiku', 'low'], ['elírás ' + 'x'.repeat(200), 'sonnet', 'medium'],
    ['kosár', 'sonnet', 'medium'], ['fix typography scale', 'sonnet', 'medium'], ['készíts új gombot', 'sonnet', 'medium'], ['', 'sonnet', 'medium']
  ]
  for (const [task, model, effort] of expected) {
    assert.deepEqual(choose(task, []), { brain: { model, effort }, why: undefined })
    assert.deepEqual(chooseBrain(task), { model, effort })
  }
  assert.deepEqual(['elírás', 'kosár', 'új gomb', 'refactor', 'security'].map(kindOf), ['typo', 'small', 'feature', 'refactor', 'risky'])
})

test('a model that mostly failed there is left for the next stronger one, with the reason', () => {
  assert.deepEqual(choose('kosár', past('small', 'sonnet', 2, 3)), { brain: { model: 'opus', effort: 'high' }, why: 'Opus, mert a Sonnet itt 5-ből 3-szor elakadt' })
  assert.equal(choose('elírás', past('typo', 'haiku', 0, 5)).why, 'Sonnet, mert a Haiku itt 5-ből 5-ször elakadt')
  assert.equal(choose('elírás', [...past('typo', 'haiku', 0, 5), ...past('typo', 'sonnet', 2, 6)]).why, 'Opus, mert a Sonnet itt 8-ból 6-szor elakadt')
  // Too few, half only, or of another kind.
  for (const data of [past('small', 'sonnet', 0, 4), past('small', 'sonnet', 3, 3), past('feature', 'sonnet', 0, 9)]) assert.equal(choose('kosár', data).brain.model, 'sonnet')
})

test('a model that always succeeded is kept', () => {
  assert.equal(choose('kosár', past('small', 'sonnet', 9, 0)).brain.model, 'sonnet')
  assert.equal(choose('elírás', past('typo', 'haiku', 5, 0)).brain.model, 'haiku')
})

test('security, migration and concurrency never go below Opus', () => {
  const data = [...past('risky', 'opus', 0, 9), ...past('risky', 'sonnet', 9, 0), ...past('risky', 'haiku', 9, 0)]
  for (const task of ['security fix', 'biztonsági hiba', 'migration', 'migráció elírás', 'versenyhelyzet', 'concurrency bug', 'race condition', 'deadlock']) assert.equal(choose(task, data).brain.model, 'opus', task)
})

test('the choice of the owner always wins', () => {
  const own = { model: 'haiku' as const, effort: 'low' as const }
  assert.deepEqual(choose('security migration', past('risky', 'haiku', 0, 9), own), { brain: own })
})

test('the kind looked up is the kind stored, also near the limits of length', () => {
  for (const task of ['elírás ' + 'x'.repeat(140), 'x'.repeat(297)]) {
    assert.equal(taskOf('/code ' + task), task)
    assert.notEqual(kindOf('/code ' + task), kindOf(task))
  }
  assert.equal(taskOf('/plan x'), '/plan x')
})
