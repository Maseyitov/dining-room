// Разбор свободного текста заказа. Главное правило: ничего не угадывать.
// Всё, что не удалось однозначно сопоставить с меню, попадает в problems.

export interface MenuDish {
  id: number
  name: string
  aliases: string[]
  portionGrams: number | null
  available: boolean
}

export interface ParsedItem {
  dishId: number
  quantity: number
  comment: string
}

export type Intent = 'order' | 'cancel' | 'change' | 'question' | 'menu' | 'none'

export interface ParseResult {
  intent: Intent
  items: ParsedItem[]
  problems: string[]
  /** Блюда, упомянутые в тексте, даже если сам заказ непонятен. */
  mentioned: number[]
}

export interface ParseContext {
  menu: MenuDish[]
  /** Имена отправителя: ФИО из базы и имя в Telegram. */
  senderNames?: string[]
  /** ФИО остальных сотрудников. */
  otherNames?: string[]
}

export const MAX_QUANTITY = 20
const MAX_TEXT = 1000

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean))

const NUMBER_WORDS: Record<string, number> = {
  один: 1, одна: 1, одно: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5,
  шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, двое: 2, трое: 3, пару: 2, пара: 2,
}
const GREETINGS = words(`привет приветик салам саламатсызбы ассалам алейкум здравствуйте здрасте добрый доброе день утро вечер
  всем ребята спасибо рахмат`)
const FILLERS = words(`мне можно пожалуйста пожалуста плиз пж пжл пжлст хочу хотел хотела буду закажите закажи заказать заказ
  заказываю возьмите возьми дайте дай надо нужно для меня я бы тоже на обед ужин завтрак сегодня по а будьте добры`)
const SMALLTALK = words(`ок окей ok да нет хорошо понял поняла ага угу приятного аппетита кто где когда как что почему
  ахах хаха лол круто класс супер норм благодарю пока доброй ночи все всё`)
const SEPARATOR_WORDS = words('и плюс еще также')
const GRAMS = words('г гр грамм грамма граммов')
const PIECES = words('шт штук штуки штука порция порции порций порцию')
const VOLUME = words('л мл литр литра литров')

const LATIN_LOOKALIKES: Record<string, string> = {
  a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у',
}
const TRANSLIT: [RegExp, string][] = [
  [/shch/g, 'щ'], [/sh/g, 'ш'], [/ch/g, 'ч'], [/zh/g, 'ж'], [/kh/g, 'х'], [/ts/g, 'ц'],
  [/ya/g, 'я'], [/yu/g, 'ю'], [/yo/g, 'е'], [/ay/g, 'ай'], [/a/g, 'а'], [/b/g, 'б'], [/c/g, 'к'], [/d/g, 'д'],
  [/e/g, 'е'], [/f/g, 'ф'], [/g/g, 'г'], [/h/g, 'х'], [/i/g, 'и'], [/j/g, 'ж'], [/k/g, 'к'], [/l/g, 'л'],
  [/m/g, 'м'], [/n/g, 'н'], [/o/g, 'о'], [/p/g, 'п'], [/q/g, 'к'], [/r/g, 'р'], [/s/g, 'с'], [/t/g, 'т'],
  [/u/g, 'у'], [/v/g, 'в'], [/w/g, 'в'], [/x/g, 'х'], [/y/g, 'ы'], [/z/g, 'з'],
]

function toCyrillic(word: string): string {
  if (!/[a-z]/.test(word)) return word
  // «плoв» с латинской o: заменяем похожие буквы
  if (/[а-я]/.test(word)) return word.replace(/[a-z]/g, (c) => LATIN_LOOKALIKES[c] ?? c)
  return TRANSLIT.reduce((w, [from, to]) => w.replace(from, to), word)
}

function clean(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/ё/g, 'е').replace(/ң/g, 'н').replace(/ө/g, 'о').replace(/ү/g, 'у')
    .replace(/(\d)[.,](?=\d)/g, '$1.')
}

/** Слова, числа, «12:30» и разделители «|». */
function tokenize(text: string): string[] {
  return clean(text)
    .replace(/(^|[^а-яa-z])(г|гр|шт|порц|мл|л)\./g, '$1$2 ')
    .replace(/(\d)\s*[xх*×](?![а-яa-z])/g, '$1 ')
    .replace(/(^|[^а-яa-z])[xх*×]\s*(?=\d)/g, '$1 ')
    .replace(/(\d)(?=[а-яa-z])/g, '$1 ')
    .replace(/([а-яa-z])(?=\d)/g, '$1 ')
    .replace(/(\d+\.\d+)|(\d{1,2}:\d{2})|[\n,;+&/|.!?•()]/g, (m, dec, time) => (dec || time ? m : ' | '))
    .split(/[^а-яa-z0-9.:|]+/)
    .map((t) => (t === '|' ? t : t.replace(/^[.:]+|[.:]+$/g, '')))
    .filter(Boolean)
    .map(toCyrillic)
}

const ENDINGS = `ами ями ого ому ими ыми ой ый ий ая яя ое ее ые ие ых их ую юю ов ев ей ам ям ах ях ом ем
  а я ы и о е у ю ь й`.split(/\s+/)

function stem(word: string): string {
  const ending = ENDINGS.find((e) => word.endsWith(e) && word.length - e.length >= 3)
  return ending ? word.slice(0, -ending.length) : word
}

/** Расстояние с учётом перестановки соседних букв. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 0; j <= b.length; j++) d[0]![j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1)
      d[i]![j] = v
    }
  }
  return d[a.length]![b.length]!
}

/** 0 — совпало, больше — опечатка, null — разные слова. Короткие слова сверяются строго. */
function wordCost(input: string, target: string): number | null {
  if (input === target) return 0
  if (/\d/.test(input + target)) return null
  const a = stem(input)
  const b = stem(target)
  if (a === b) return 0.1
  if (Math.min(a.length, b.length) < 5 || a[0] !== b[0]) return null
  const d = distance(a, b)
  return d <= (Math.min(a.length, b.length) >= 8 ? 2 : 1) ? d : null
}

interface Pattern { dish: MenuDish; tokens: string[] }

const patternsOf = (dish: MenuDish): Pattern[] =>
  [dish.name, ...dish.aliases].map((s) => ({ dish, tokens: tokenize(s) })).filter((p) => p.tokens.length > 0)

/** Самое длинное, а затем самое точное совпадение с меню начиная с позиции pos. */
function matchDish(tokens: string[], pos: number, patterns: Pattern[]): { length: number; dishes: MenuDish[] } | null {
  let best: { length: number; cost: number; dishes: MenuDish[] } | null = null
  for (const { dish, tokens: p } of patterns) {
    if (pos + p.length > tokens.length) continue
    let cost = 0
    for (let i = 0; i < p.length && cost !== Infinity; i++) cost += wordCost(tokens[pos + i]!, p[i]!) ?? Infinity
    if (cost === Infinity) continue
    if (!best || p.length > best.length || (p.length === best.length && cost < best.cost)) {
      best = { length: p.length, cost, dishes: [dish] }
    } else if (p.length === best.length && cost === best.cost && !best.dishes.includes(dish)) {
      best.dishes.push(dish)
    }
  }
  return best
}

type Part =
  | { type: 'dish'; dishes: MenuDish[] }
  | { type: 'number'; value: number; grams: boolean }
  | { type: 'word'; text: string }
  | { type: 'note'; text: string }

interface Segment { parts: Part[]; raw: string[] }

function toSegments(tokens: string[], patterns: Pattern[], ownNames: Set<string>): Segment[] {
  const segments: Segment[] = []
  let current: Segment = { parts: [], raw: [] }
  const flush = () => {
    if (current.raw.length) segments.push(current)
    current = { parts: [], raw: [] }
  }
  const take = (count: number, part?: Part) => {
    current.raw.push(...tokens.slice(i, i + count))
    if (part) current.parts.push(part)
    i += count
  }
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    const next = tokens[i + 1] ?? '|'
    const dish = matchDish(tokens, i, patterns)
    if (dish) { take(dish.length, { type: 'dish', dishes: dish.dishes }); continue }
    if (t === '|' || SEPARATOR_WORDS.has(t)) { flush(); i++; continue }

    if (/^\d{1,2}:\d{2}$/.test(t)) { take(1, { type: 'note', text: `к ${t}` }); continue }
    if (/^(к|в|на|до)$/.test(t) && /^\d{1,2}:\d{2}$/.test(next)) { take(2, { type: 'note', text: `${t} ${next}` }); continue }
    if (t === 'без' && next !== '|' && !matchDish(tokens, i + 1, patterns)) { take(2, { type: 'note', text: `без ${next}` }); continue }
    if ((t === 'не' && /^остр/.test(next)) || (t === 'с' && next === 'собой') || (t === 'на' && next === 'вынос')) {
      take(2, { type: 'note', text: `${t} ${next}` }); continue
    }
    if (/^(по)?остр(ый|ая|ое|о|ее|ую)$/.test(t) || t === 'навынос') { take(1, { type: 'note', text: t }); continue }

    const value = NUMBER_WORDS[t] ?? (/^\d+(\.\d+)?$/.test(t) ? Number(t) : null)
    if (value !== null) {
      if (GRAMS.has(next)) take(2, { type: 'number', value, grams: true })
      else if (next === 'кг') take(2, { type: 'number', value: value * 1000, grams: true })
      else if (PIECES.has(next)) take(2, { type: 'number', value, grams: false })
      else if (VOLUME.has(next)) take(2, { type: 'word', text: `${t} ${next}` })
      else take(1, { type: 'number', value, grams: false })
      continue
    }
    if (FILLERS.has(t) || GREETINGS.has(t) || PIECES.has(t) || ownNames.has(t)) { take(1); continue }
    take(1, { type: 'word', text: t })
  }
  flush()
  return segments
}

type NumberPart = Extract<Part, { type: 'number' }>

/** Сопоставляет числа и блюда. null — нельзя понять однозначно («плов 2 лепёшки»). */
function bindNumbers(parts: Part[]): { dishes: MenuDish[]; numbers: NumberPart[] }[] | null {
  const core = parts.filter((p) => p.type === 'dish' || p.type === 'number')
  const dishes = core.filter((p) => p.type === 'dish')
  const numbers = core.filter((p) => p.type === 'number')
  if (dishes.length === 1) {
    // «2 порции фри по 150 г»: количество и вес вместе
    const ok = numbers.length <= 1 || (numbers.length === 2 && numbers[0]!.grams !== numbers[1]!.grams)
    return ok ? [{ dishes: dishes[0]!.dishes, numbers }] : null
  }
  if (numbers.length === 0) return dishes.map((d) => ({ dishes: d.dishes, numbers: [] }))
  const numbersFirst = core[0]!.type === 'number' && core.at(-1)!.type === 'dish'
  const numbersLast = core[0]!.type === 'dish' && core.at(-1)!.type === 'number'
  if (!numbersFirst && !numbersLast) return null

  const ordered = numbersFirst ? core : [...core].reverse()
  const result: { dishes: MenuDish[]; numbers: NumberPart[] }[] = []
  let pending: NumberPart | null = null
  for (const p of ordered) {
    if (p.type === 'number') {
      if (pending) return null
      pending = p
    } else {
      result.push({ dishes: p.dishes, numbers: pending ? [pending] : [] })
      pending = null
    }
  }
  return numbersFirst ? result : result.reverse()
}

function quantityOf(dish: MenuDish, numbers: NumberPart[]): number | string {
  let quantity = 1
  for (const n of numbers) {
    if (!n.grams) { quantity *= n.value; continue }
    if (!dish.portionGrams) return `«${dish.name}» не продаётся на вес. Укажите количество порций.`
    const portions = n.value / dish.portionGrams
    if (!Number.isInteger(portions) || portions < 1) {
      return `«${dish.name}» продаётся порциями по ${dish.portionGrams} г, а вы указали ${n.value} г.`
    }
    quantity *= portions
  }
  if (!Number.isInteger(quantity) || quantity < 1) return `«${dish.name}»: количество должно быть целым числом от 1.`
  if (quantity > MAX_QUANTITY) return `«${dish.name}»: ${quantity} шт. — слишком много, максимум ${MAX_QUANTITY}.`
  return quantity
}

const listNames = (dishes: MenuDish[]) => dishes.slice(0, 5).map((d) => `«${d.name}»`).join(', ')

function unknownWords(text: string, unknown: string[], patterns: Pattern[]): string {
  const similar = new Set<MenuDish>()
  for (const w of unknown) {
    for (const p of patterns) {
      if (w.length >= 3 && p.dish.available && p.tokens.some((t) => t.length >= 3 && wordCost(w, t) !== null)) similar.add(p.dish)
    }
  }
  return similar.size
    ? `«${text}» — уточните, возможно вы имели в виду: ${listNames([...similar])}.`
    : `«${text}» — такого нет в меню.`
}

function readSegment(segment: Segment, patterns: Pattern[], out: ParseResult): void {
  const { parts } = segment
  const raw = segment.raw.join(' ')
  const unknown = parts.flatMap((p) => (p.type === 'word' ? [p.text] : []))
  const hasDish = parts.some((p) => p.type === 'dish')
  const comment = parts.flatMap((p) => (p.type === 'note' ? [p.text] : [])).join(', ')

  if (!hasDish) {
    if (unknown.length) out.problems.push(unknownWords(raw, unknown, patterns))
    else if (comment && out.items.length) {
      // «плов, без лука»: пояснение относится к предыдущему блюду
      const last = out.items.at(-1)!
      last.comment = [last.comment, comment].filter(Boolean).join(', ')
    } else if (parts.length) out.problems.push(`«${raw}» — не указано блюдо.`)
    return
  }
  for (const p of parts) if (p.type === 'dish') out.mentioned.push(...p.dishes.map((d) => d.id))
  if (unknown.length) {
    out.problems.push(`«${raw}» — не понял: «${unknown.join(' ')}».`)
    return
  }
  const bound = bindNumbers(parts)
  if (!bound) {
    out.problems.push(`«${raw}» — непонятно, к какому блюду относится количество. Напишите каждое блюдо с новой строки.`)
    return
  }
  for (const { dishes, numbers } of bound) {
    const dish = dishes[0]!
    if (dishes.length > 1) { out.problems.push(`«${raw}» — уточните блюдо: ${listNames(dishes)}.`); continue }
    if (!dish.available) { out.problems.push(`«${dish.name}» — сейчас нет в наличии.`); continue }
    const quantity = quantityOf(dish, numbers)
    if (typeof quantity === 'string') out.problems.push(quantity)
    else out.items.push({ dishId: dish.id, quantity, comment })
  }
}

/** «1. плов / 2. лагман» — нумерация списка, а не количество. */
function stripNumbering(lines: string[]): string[] {
  const re = /^\s*(\d+)\s*[.)]\s*(?!\d)/
  const filled = lines.filter((l) => l.trim())
  const isList = filled.length > 1 && filled.every((l, i) => Number(re.exec(l)?.[1]) === i + 1)
  return isList ? lines.map((l) => l.replace(re, '')) : lines
}

const nameTokens = (names: string[]) => new Set(names.flatMap(tokenize).filter((t) => t.length > 1 && t !== '|'))

export function parseOrder(text: string, ctx: ParseContext): ParseResult {
  const out: ParseResult = { intent: 'none', items: [], problems: [], mentioned: [] }
  if (text.length > MAX_TEXT) {
    out.intent = 'order'
    out.problems.push('Сообщение слишком длинное. Напишите только блюда и количество.')
    return out
  }
  const patterns = ctx.menu.flatMap(patternsOf)
  const allTokens = tokenize(text).filter((t) => t !== '|')
  if (/^\s*\+\s*1?\s*$/.test(text) || /^(и )?((мне|я) (тоже|то же)|то же самое|тоже самое|как (обычно|всегда|вчера))/.test(allTokens.join(' '))) {
    out.intent = 'order'
    out.problems.push('Напишите, пожалуйста, название блюда.')
    return out
  }
  if (allTokens.length === 0) return out
  if (allTokens.join(' ') === 'меню') return { ...out, intent: 'menu' }

  const own = nameTokens(ctx.senderNames ?? [])
  const others = nameTokens(ctx.otherNames ?? [])
  const hasDish = (tokens: string[]) => tokens.some((_, i) => matchDish(tokens, i, patterns))

  const phrase = ` ${allTokens.join(' ')} `
  const cancel = / (отмен|передума)| (не надо|не нужно|не буду|убери|уберите) /.test(phrase)
  const change = / (замени|измени|поменя|исправ)| вместо /.test(phrase)
  if (cancel || change) {
    // «не нужно» в обычной болтовне без блюда — не команда
    const explicit = / (отмен|передума|замени|измени|поменя|исправ)/.test(phrase)
    if (hasDish(allTokens) || (explicit && allTokens.length <= 5)) return { ...out, intent: cancel && !change ? 'cancel' : 'change' }
    return out
  }

  // Заголовок «Имя — блюдо» или «Имя:» действует на следующие строки.
  let skipping = false
  const accepted: string[] = []
  for (const line of stripNumbering(text.split(/\r?\n/))) {
    if (!line.trim()) continue
    const header = /^\s*([^\d:—–]{2,40}?)\s*(?:[—–:]|\s-\s|-\s)\s*(.*)$/.exec(line)
    const prefix = header ? tokenize(header[1]!).filter((t) => t !== '|') : []
    if (header && prefix.length && !hasDish(prefix) && (header[2] === '' || hasDish(tokenize(header[2]!)))) {
      const strange = prefix.filter((t) => !FILLERS.has(t) && !GREETINGS.has(t))
      if (strange.length === 0 || strange.some((t) => own.has(t))) {
        skipping = false
        accepted.push(header[2]!)
        continue
      }
      skipping = true
      const name = header[1]!.trim()
      out.problems.push(strange.some((t) => others.has(t))
        ? `«${name}» — заказ за другого сотрудника не принимаю: стоимость удержат с него. Пусть напишет сам.`
        : `«${line.trim()}» — не понял «${name}». Имя указывать не нужно, напишите только блюда.`)
      continue
    }
    if (!skipping) accepted.push(line)
  }

  const headerProblem = out.problems.length > 0
  const segments = toSegments(tokenize(accepted.join('\n')), patterns, own)
  for (const s of segments) readSegment(s, patterns, out)

  const parts = segments.flatMap((s) => s.parts)
  const hasNumber = parts.some((p) => p.type === 'number')
  if (out.mentioned.length) {
    out.intent = text.includes('?') && out.problems.length && !hasNumber ? 'question' : 'order'
    return out
  }
  if (headerProblem) return { ...out, intent: 'order' }

  // Блюд из меню нет. Отвечаем, только если сообщение похоже на заказ, чтобы не мешать общению.
  const unknown = parts.flatMap((p) => (p.type === 'word' ? [p.text] : []))
  const smalltalk = allTokens.some((t) => SMALLTALK.has(t)) || text.includes('?')
  const countedDish = segments.some((s) => s.parts[0]?.type === 'number' && s.parts[1]?.type === 'word' && s.parts.length <= 5)
  const shortDish = unknown.length > 0 && allTokens.length <= 3
  if (!smalltalk && (countedDish || shortDish)) return { ...out, intent: 'order' }
  return { ...out, problems: [] }
}

/** Одинаковые названия у разных блюд сделали бы разбор неоднозначным. */
export function findMenuConflicts(menu: Pick<MenuDish, 'name' | 'aliases'>[]): string[] {
  const seen = new Map<string, string>()
  const conflicts: string[] = []
  for (const dish of menu) {
    for (const s of [dish.name, ...dish.aliases]) {
      const key = tokenize(s).map(stem).join(' ')
      const owner = seen.get(key)
      if (owner && owner !== dish.name) conflicts.push(`«${s}» подходит и к «${owner}», и к «${dish.name}»`)
      seen.set(key, dish.name)
    }
  }
  return conflicts
}
