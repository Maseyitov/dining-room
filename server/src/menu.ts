import type { Db } from './db.ts'
import { findMenuConflicts } from './parser.ts'

export interface MenuFile {
  containerPrice: number
  dishes: { name: string; price: number; aliases: string[]; portionGrams: number | null; containers: number; available: boolean }[]
}

/** Проверяет menu.json целиком: с ошибкой в ценах меню загружать нельзя. */
export function readMenu(raw: unknown): MenuFile {
  const errors: string[] = []
  const int = (value: unknown, min: number, label: string): number => {
    if (typeof value === 'number' && Number.isInteger(value) && value >= min) return value
    errors.push(`${label}: нужно целое число от ${min}, а указано ${JSON.stringify(value)}`)
    return 0
  }
  const file = (raw ?? {}) as { containerPrice?: unknown; dishes?: unknown }
  const containerPrice = int(file.containerPrice, 0, 'containerPrice')
  if (!Array.isArray(file.dishes) || file.dishes.length === 0) throw new Error('В меню нет блюд (dishes)')

  const names = new Set<string>()
  const dishes = (file.dishes as Record<string, unknown>[]).map((d, i) => {
    const name = typeof d.name === 'string' ? d.name.trim() : ''
    if (!name) errors.push(`Блюдо №${i + 1}: нет названия`)
    if (names.has(name.toLowerCase())) errors.push(`«${name}» указано дважды`)
    names.add(name.toLowerCase())
    const aliases = d.aliases ?? []
    if (!Array.isArray(aliases) || aliases.some((a) => typeof a !== 'string')) errors.push(`«${name}»: aliases — это список строк`)
    if (d.available !== undefined && typeof d.available !== 'boolean') errors.push(`«${name}»: available — это true или false`)
    return {
      name,
      price: int(d.price, 1, `«${name}», price`),
      aliases: aliases as string[],
      portionGrams: d.portionGrams == null ? null : int(d.portionGrams, 1, `«${name}», portionGrams`),
      containers: int(d.containers ?? 0, 0, `«${name}», containers`),
      available: d.available !== false,
    }
  })
  if (errors.length === 0) errors.push(...findMenuConflicts(dishes))
  if (errors.length) throw new Error(`Ошибки в меню:\n- ${errors.join('\n- ')}`)
  return { containerPrice, dishes }
}

/** Обновляет меню. Блюда, которых нет в файле, не удаляются, а становятся недоступными. */
export async function importMenu(db: Db, menu: MenuFile): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.dish.updateMany({ where: { name: { notIn: menu.dishes.map((d) => d.name) } }, data: { available: false, aliases: [] } })
    for (const d of menu.dishes) await tx.dish.upsert({ where: { name: d.name }, create: d, update: d })
    await tx.setting.upsert({
      where: { key: 'containerPrice' },
      create: { key: 'containerPrice', value: menu.containerPrice },
      update: { value: menu.containerPrice },
    })
  })
}
