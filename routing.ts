import type { Brain, Model } from './shared/brain'
import { MODEL_WORD } from './shared/brain'
import { fold } from './shared/fold'
import type { Kind, Outcome } from './outcomes'

// Security, migration and concurrency: never below Opus, whatever the past says.
const RISKY = /architekt|architect|migrac|migration|security|biztonsag|versenyhelyzet|deadlock|concurrency|race condition/
const REFACTOR = /refaktor|refactor/
const TYPO = /\b(?:eliras(?:t|ok|okat)?|typo|fordits(?:d|a)?|translate|foglal[dj] ossze|summari[sz]e)\b/
const FEATURE = /\b(?:uj|add|implement\w*|feature|funkcio\w*|keszits\w*|epits\w*|hozz letre|build|create)\b/

export function kindOf(task: string): Kind {
  const words = fold(task)
  if (RISKY.test(words)) return 'risky'
  if (REFACTOR.test(words)) return 'refactor'
  if (words.length < 150 && TYPO.test(words)) return 'typo'
  return words.length >= 300 || FEATURE.test(words) ? 'feature' : 'small'
}

/** The task in what the owner typed. Its kind is looked up and stored by this same text: "/code " would count into the length. */
export const taskOf = (shown: string): string => shown.replace(/^\/code\s+/, '')

export function chooseBrain(task: string): Brain {
  const kind = kindOf(task)
  if (kind === 'risky' || kind === 'refactor') return { model: 'opus', effort: 'high' }
  if (kind === 'typo') return { model: 'haiku', effort: 'low' }
  return { model: 'sonnet', effort: 'medium' }
}

/** So many finished tasks of a kind it takes before a model is judged there. */
const ENOUGH = 5
// Only upwards: what the keywords set is the least a task gets. Above Opus there is none.
const STRONGER: Partial<Record<Model, Brain>> = { haiku: { model: 'sonnet', effort: 'medium' }, sonnet: { model: 'opus', effort: 'high' } }

/** The Hungarian endings go by how the number is said: "5-ből 3-szor", "8-ból 6-szor". */
function ofTimes(all: number, times: number): string {
  const last = (n: number): number => n % 10 || n % 100 || 100
  const from = [3, 6, 8, 20, 30, 60, 80, 100].includes(last(all)) ? 'ból' : 'ből'
  const n = last(times), often = [3, 6, 8, 20, 30, 60, 100, 80].includes(n) ? 'szor' : n === 5 ? 'ször' : 'szer'
  return `${all}-${from} ${times}-${often}`
}

/** own: what the owner set by hand; it always wins. why: one line, only when the past changed the choice. */
export function choose(task: string, past: readonly Outcome[], own?: Brain): { brain: Brain; why?: string } {
  if (own) return { brain: own }
  const kind = kindOf(task)
  let brain = chooseBrain(task), why: string | undefined
  for (let up = STRONGER[brain.model]; up; up = STRONGER[brain.model]) {
    const there = past.filter((o) => o.kind === kind && o.model === brain.model), failed = there.filter((o) => !o.ok).length
    if (there.length < ENOUGH || failed * 2 <= there.length) break
    why = `${MODEL_WORD[up.model].split(' ')[0]}, mert a ${MODEL_WORD[brain.model].split(' ')[0]} itt ${ofTimes(there.length, failed)} elakadt`
    brain = up
  }
  return { brain, why }
}
