// /fix --auto: test, repair, test again, until it is green or the rounds are used up. It commits and pushes, so every doubt ends it.
import type { CodeScreen } from './shared/protocol'
import { hideSecrets } from './shared/hide'
import { cloudTest, fileHash, fixBranch, GONE, Kept, noResult, repairRequest, testCommand, type FixBranch } from './project'
import { oneLine, plain } from './text'

const ROUNDS = 3, MOST = 5
const TESTS = ' Tesztet ne törölj, ne hagyj ki és ne lazíts.'
export const FIX_USAGE = 'Így: /fix --auto parancs, vagy /fix --auto --kor 4 parancs (1–5 kör).'

/** What stands behind /fix --auto. null: it cannot be read. */
export function fixArgs(rest: string): { rounds: number; command: string } | null {
  const m = /^--auto(?:\s+--kor(?:\s+(\S+))?)?(?:\s+([^]*))?$/.exec(rest), counted = /^--auto\s+--kor(?:\s|$)/.test(rest)
  const rounds = counted ? Number(/^[1-9]$/.test(m?.[1] ?? '') ? m![1] : NaN) : ROUNDS, command = m?.[2]?.trim() ?? ''
  return command && !command.startsWith('--') && rounds <= MOST ? { rounds, command } : null
}

/** Why the loop ended, in words for the owner. */
class Over extends Error {}
const words = (e: unknown): string => e instanceof Error && !('code' in e) && e.message ? e.message : 'Nem sikerült. Ellenőrizd a git, a gh és az fcc-worker állapotát.'

/** The same failure reads the same, but for how long it took and when. */
const failure = (code: number, log: string): string => code + '\n' + plain(log).split('\n').filter((l) => !l.startsWith('[fcc-cloud]')).join('\n')
  .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, '').replace(/(duration_ms:? )[\d.]+/g, '$1').replace(/\b\d+(?:\.\d+)?\s?m?s\b/g, '').trim()

export interface FixParts {
  test(): Promise<{ code: number; log: string }>
  /** Sends the request and waits until BLUE is through with it. */
  repair(request: string): Promise<void>
  /** The changed files. Throws when one of them is not an approved edit of this loop. */
  changed(): Promise<string[]>
  warnings(files: string[]): Promise<string[]>
  /** null: the owner did not allow it. */
  publish: ((files: string[]) => Promise<void>) | null
  say(text: string): void
}
/** One round is a repair and the test after it. Never throws: whatever happened stands in the summary. */
export async function runFix(parts: FixParts, o: { rounds: number; signal: AbortSignal; byHand: string }): Promise<{ green: boolean; rounds: number; text: string }> {
  const warned = new Set<string>()
  let round = 0, pushed = 0, green = false
  /** What it waits for may take half an hour; the owner's stop does not. */
  const until = <T>(work: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const stop = (): void => reject(new Over(String(o.signal.reason)))
    if (o.signal.aborted) return stop()
    o.signal.addEventListener('abort', stop, { once: true })
    work().then(resolve, reject).finally(() => o.signal.removeEventListener('abort', stop))
  })
  const loop = async (): Promise<string> => {
    for (let last = ''; ;) {
      const { code, log } = await until(parts.test)
      if (noResult(code)) return `Nincs eredmény: a felhős teszt nem futott le (${code}). Ez se nem zöld, se nem piros.`
      if (code === 0) { green = true; return round ? `Zöld a teszt ${round} javítás után.` : 'A felhős parancs sikerült, nem kellett javítani.' }
      const now = failure(code, log)
      if (now === last) return 'Ugyanaz a hiba jött vissza, a javítás nem változtatott rajta. Megálltam.'
      if (round === o.rounds) return `${o.rounds} kör után is piros a teszt. Megálltam.`
      last = now
      const request = repairRequest(code, hideSecrets(plain(log))) + TESTS
      round++
      parts.say(`${round}. kör a ${o.rounds} közül: piros a teszt, BLUE javít. Esc: megáll.`)
      await until(() => parts.repair(request))
      const files = await until(parts.changed)
      if (!files.length) return 'BLUE nem változtatott semmin, vagy nem hagytad jóvá a szerkesztést. A teszt piros maradt, megálltam.'
      for (const w of await until(() => parts.warnings(files))) warned.add(w)
      if (!parts.publish) return `Az első javítás kész, de nem commitoltam. ${o.byHand}`
      // Not left half done: it looks at the signal itself, and tells what is already there.
      await parts.publish(files)
      pushed++
    }
  }
  let text: string
  try { text = await loop() } catch (e) { text = o.signal.aborted && !(e instanceof Kept) ? `A javító kör leállt: ${String(o.signal.reason)}` : words(e) }
  if (round) text += `\nKörök: ${round}/${o.rounds}, feltöltött javítás: ${pushed}.`
  if (warned.size) text += `\nFigyelem, a javítás a teszteken is lazíthatott, ezt nézd át${green ? ', mielőtt elhiszed a zöldet' : ''}:\n` + [...warned].map((w) => '– ' + w).join('\n')
  return { green, rounds: round, text }
}

/** What the terminal knows at this moment. */
export interface FixView { screen: CodeScreen | null; folder: string; away: boolean }
const said = (s: CodeScreen): string => { const m = s.messages.filter((x) => x.from === 'me' || x.from === 'passed').at(-1); return m ? m.at + m.from : '' }
/** Follows the conversation: whose turn it is, whether it is still the same one, and what BLUE was allowed to edit in it. */
export function createFixWatch(first: FixView) {
  let run = first.screen?.run ?? null, mark = first.screen ? said(first.screen) : '', key = first.screen?.turnKey
  const stopped = first.screen?.state === 'stopped'
  let phase: 'rest' | 'sent' | 'works' = 'rest', quiet: CodeScreen | null = null, before = new Set<string>()
  /** What BLUE's edits of this round made of each file. was: what the first one found; null: something else was written between two of them. */
  const files = new Map<string, { was: string; is: string } | null>()
  const take = (s: CodeScreen, folder: string): void => {
    for (const w of s.written ?? []) {
      if (before.has(w.id)) continue
      before.add(w.id)
      const was = w.was ?? GONE, is = w.is ?? GONE, old = files.get(w.file)
      if (w.folder === folder) files.set(w.file, old === undefined ? { was, is } : old?.is === was ? { was: old.was, is } : null)
    }
  }
  return {
    /** A new round: what was approved before is committed and used up, the next change needs a yes of its own. */
    sending(s: CodeScreen | null): void { phase = 'sent'; quiet = null; before = new Set(s?.written?.map((w) => w.id)); files.clear() },
    get resting(): boolean { return phase === 'rest' },
    get started(): boolean { return phase !== 'sent' },
    /** The reason to end, or null. */
    look({ screen: s, folder, away }: FixView): string | null {
      if (folder !== first.folder) return 'másik mappába léptél.'
      if (away || !s) return 'a Haszno app nem válaszol.'
      const newest = said(s)
      if (phase === 'sent') {
        // A finished conversation may go on as a new one, but only with the message sent from here.
        if (!newest || newest === mark) return null
        if (!newest.endsWith('passed')) return 'közben új üzenet ment BLUE-nak.'
        run = s.run; mark = newest; phase = 'works'
      }
      if (s.run !== run) return 'megváltozott a beszélgetés.'
      if (newest !== mark) return 'közben új üzenet ment BLUE-nak.'
      if (s.state === 'none' || (s.state === 'stopped' && !(stopped && phase === 'rest'))) return 'BLUE leállt.'
      if (phase === 'rest') return s.turnKey === key ? null : 'megváltozott a beszélgetés.'
      if (s.trouble) return 'BLUE hibával állt meg.'
      take(s, folder)
      if (s.state !== 'finished' || s.asks.length) { quiet = null; return null }
      // Two looks alike: the last steps and the marker of the turn may come one look late.
      if (quiet && quiet !== s && quiet.turnKey === s.turnKey) { phase = 'rest'; key = s.turnKey } else quiet = s
      return null
    },
    /** Approved edits of this round alone made exactly this content, out of one of `from` when that is given. */
    approved(file: string, hash: string | null, from?: string[]): boolean {
      const f = files.get(file)
      return !!f && f.is === hash && (!from || from.includes(f.was))
    },
  }
}

export interface FixHost {
  view(): FixView
  /** As the owner's own message, and only if nothing has changed since `ready` was made. */
  ready(): (text: string) => Promise<boolean>
  confirm(question: string): Promise<boolean>
  say(text: string): void
  /** The first result, before any repair: only that one tells how the task before the loop ended. */
  tested?(green: boolean): void
  end: AbortController
}
export interface FixTools { branch(folder: string): Promise<FixBranch>; test: typeof cloudTest; tick: number; wait: number }
const TOOLS: FixTools = { branch: (folder) => fixBranch(folder), test: cloudTest, tick: 200, wait: 60_000 }

export async function fixUntilGreen(host: FixHost, args: { rounds: number; command: string }, tools: FixTools = TOOLS): Promise<string> {
  const first = host.view(), { signal } = host.end, command = testCommand(args.command)
  if (first.screen?.state === 'running' || first.screen?.asks.length) throw new Error('Várd meg, amíg BLUE végez, és utána indítsd a javító kört.')
  if (first.screen && !first.screen.written) throw new Error('A javító körhöz frissítsd a Haszno appot: ez a változat nem mondja meg, mit írt ki BLUE. Egyetlen javításhoz elég: /fix ' + command)
  const watch = createFixWatch(first)
  let send = host.ready(), rested: (() => void) | null = null, told = false
  const timer = setInterval(() => {
    const reason = watch.look(host.view())
    if (reason) host.end.abort(reason)
    else if (watch.resting) { rested?.(); rested = null }
  }, tools.tick)
  const ended = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error(`A javító kör leállt: ${String(signal.reason)}`)), { once: true }))
  ended.catch(() => { /* it may end while nobody waits for it */ })
  try {
    const at = await Promise.race([tools.branch(first.folder), ended])
    const yes = await Promise.race([host.confirm(`Javító kör, legfeljebb ${args.rounds} javítással.\nTárhely: ${at.repo}\nÁg: ${at.branch}\nParancs: ${command}\nCommitolhatom és feltölthetem erre az ágra BLUE jóváhagyott szerkesztéseit, amíg ez a kör tart? A szerkesztéseket továbbra is egyenként hagyod jóvá. Közben más ne írjon ugyanezekbe a fájlokba: ha más is módosította őket, megállok, és nem töltök fel semmit. A projekt git-horgai (hookjai) nem futnak le.\nÍrd be: igen vagy nem. A „nem" után az első javításnál megállok.`), ended])
    const result = await runFix({
      async test() {
        const result = await tools.test(first.folder, command, signal)
        if (!told && !noResult(result.code)) { told = true; host.tested?.(result.code === 0) }
        return result
      },
      async repair(request) {
        const screen = host.view().screen
        watch.sending(screen)
        if (!await send(`Te magad kódolj, ne delegálj. ${request}`)) throw new Over('A teszt hibát adott, de a javítási kérés nem ment el: megváltozott a munkamenet, piszkozat van a sorban, vagy az app nem fogadta.')
        const late = setTimeout(() => { if (!watch.started) host.end.abort('BLUE nem kezdett hozzá a javításhoz.') }, tools.wait)
        try { await Promise.race([new Promise<void>((resolve) => { rested = resolve }), ended]) } finally { clearTimeout(late) }
        send = host.ready()
      },
      async changed() {
        const files = await at.changed(), other = files.filter((f) => !watch.approved(f, fileHash(first.folder + '/' + f)))
        if (other.length) throw new Over('Olyan változás is van a mappában, amelyről nem látom, hogy BLUE jóváhagyott szerkesztése. Nem commitoltam: ' + other.slice(0, 5).map((f) => oneLine(hideSecrets(f))).join(', '))
        return files
      },
      warnings: at.warnings,
      publish: yes ? (files) => at.publish(files, signal, watch.approved) : null,
      say: host.say
    }, { rounds: args.rounds, signal, byHand: `Nézd át: /valtozasok. Ha jó, commitold és töltsd fel erre az ágra: ${at.branch}. Utána: /fix --auto ${command}` })
    return result.text
  } finally { clearInterval(timer) }
}
