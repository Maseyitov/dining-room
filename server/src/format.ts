import type { Dish } from './generated/prisma/client.ts'
import type { FullOrder } from './orders.ts'

// Бишкек, UTC+6 без перехода на летнее время
const TZ_OFFSET_MS = 6 * 60 * 60_000

export function dayRange(now = new Date()): { from: Date; to: Date } {
  const local = new Date(now.getTime() + TZ_OFFSET_MS)
  const start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - TZ_OFFSET_MS
  return { from: new Date(start), to: new Date(start + 24 * 60 * 60_000) }
}

export function monthRange(now = new Date()): { from: Date; to: Date } {
  const local = new Date(now.getTime() + TZ_OFFSET_MS)
  const at = (shift: number) => new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + shift, 1) - TZ_OFFSET_MS)
  return { from: at(0), to: at(1) }
}

export const totalOf = (o: Pick<FullOrder, 'foodTotal' | 'containerTotal'>) => o.foodTotal + o.containerTotal

/** Одинаковые блюда из разных сообщений показываем одной строкой. */
function itemLines(order: FullOrder, withPrices: boolean): string[] {
  const groups = new Map<string, { label: string; quantity: number; price: number }>()
  for (const i of order.items) {
    const label = i.comment ? `${i.name} (${i.comment})` : i.name
    const key = `${label}|${i.price}`
    const group = groups.get(key) ?? { label, quantity: 0, price: i.price }
    group.quantity += i.quantity
    groups.set(key, group)
  }
  const lines = [...groups.values()].map((g) => `• ${g.quantity} × ${g.label}${withPrices ? ` — ${g.quantity * g.price} сом` : ''}`)
  const boxes = order.items.filter((i) => i.containerPrice > 0).reduce((s, i) => s + i.containers, 0)
  if (boxes) lines.push(`• Контейнеры: ${boxes} шт.${withPrices ? ` — ${order.containerTotal} сом` : ''}`)
  return lines
}

const TITLES: Record<FullOrder['status'], string> = {
  DRAFT: '📝 Проверьте заказ',
  REVIEW: '⏳ Ждёт проверки ответственного: заказ',
  CONFIRMED: '✅ Подтверждён заказ',
  ACCEPTED: '👨‍🍳 Столовая приняла заказ',
  READY: '🍽 Готов заказ',
  CANCELLED: '❌ Отменён заказ',
  REPLACED: '🔁 Заменён заказ',
  EXPIRED: '⌛️ Не подтверждён вовремя заказ',
}

export function orderCard(order: FullOrder, notes: string[] = []): string {
  const replaces = order.replacesId ? ` (вместо №${order.replacesId})` : ''
  const lines = [`${TITLES[order.status]} №${order.id}${replaces}`, `Сотрудник: ${order.employee.fullName}`, '']
  lines.push(...itemLines(order, true), '', `Итого: ${totalOf(order)} сом`)
  if (notes.length) lines.push('', ...notes)
  if (order.status === 'DRAFT') lines.push('', 'Без подтверждения заказ не отправится.')
  return lines.join('\n')
}

export const problemsText = (problems: string[]) => ['⚠️ Не понял и в заказ НЕ добавил:', ...problems.slice(0, 10).map((p) => `• ${p}`)].join('\n')

/** Сообщение для столовой. */
export function canteenOrder(order: FullOrder): string {
  const title = order.replacesId ? `ИЗМЕНЁН ЗАКАЗ. ВМЕСТО №${order.replacesId} — НОВЫЙ №${order.id}` : `НОВЫЙ ЗАКАЗ №${order.id}`
  return [title, '', `Сотрудник: ${order.employee.fullName}`, '', 'Заказ:', ...itemLines(order, false), '', `Общая стоимость: ${totalOf(order)} сом.`].join('\n')
}

export const canteenCancel = (order: FullOrder) =>
  [`ОТМЕНА ЗАКАЗА №${order.id}`, '', `Сотрудник: ${order.employee.fullName}`, ...itemLines(order, false)].join('\n')

export function menuText(dishes: Dish[], containerPrice: number): string {
  const available = dishes.filter((d) => d.available)
  if (!available.length) return 'Меню пока не загружено. Обратитесь к ответственному.'
  return ['🍴 Меню', '', ...available.map((d) => `• ${d.name}${d.portionGrams ? ` (${d.portionGrams} г)` : ''} — ${d.price} сом`), '', `Контейнер — ${containerPrice} сом`].join('\n')
}

/** Telegram не принимает сообщения длиннее 4096 символов. */
export function splitText(text: string, limit = 4000): string[] {
  const chunks: string[] = []
  let current = ''
  for (const line of text.split('\n')) {
    if (current && current.length + line.length + 1 > limit) { chunks.push(current); current = '' }
    current = current ? `${current}\n${line}` : line.slice(0, limit)
  }
  return current ? [...chunks, current] : chunks
}
