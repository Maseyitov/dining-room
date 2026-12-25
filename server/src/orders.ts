import type { Db, Tx } from './db.ts'
import type { Employee, Prisma } from './generated/prisma/client.ts'
import type { ParsedItem } from './parser.ts'

export const DRAFT_TTL_MS = 60 * 60_000
export const REMIND_AFTER_MS = 5 * 60_000

const withItems = {
  employee: true,
  items: { include: { dish: true }, orderBy: { id: 'asc' } },
} satisfies Prisma.OrderInclude
export type FullOrder = Prisma.OrderGetPayload<{ include: typeof withItems }>

const log = (tx: Tx, orderId: number, event: string, details?: Prisma.InputJsonValue) =>
  tx.orderHistory.create({ data: { orderId, event, details } })

const snapshot = (order: FullOrder): Prisma.InputJsonValue => ({
  items: order.items.map((i) => ({ name: i.name, price: i.price, quantity: i.quantity, containers: i.containers, containerPrice: i.containerPrice, comment: i.comment })),
  foodTotal: order.foodTotal,
  containerTotal: order.containerTotal,
})

async function containerPrice(tx: Tx): Promise<number> {
  return (await tx.setting.findUnique({ where: { key: 'containerPrice' } }))?.value ?? 0
}

/** Пересчитывает суммы и увеличивает версию: кнопки старых карточек перестают действовать. */
async function recalculate(tx: Tx, orderId: number): Promise<FullOrder> {
  const items = await tx.orderItem.findMany({ where: { orderId } })
  return tx.order.update({
    where: { id: orderId },
    data: {
      foodTotal: items.reduce((s, i) => s + i.price * i.quantity, 0),
      containerTotal: items.reduce((s, i) => s + i.containers * i.containerPrice, 0),
      version: { increment: 1 },
      remindedAt: null,
    },
    include: withItems,
  })
}

async function addItems(tx: Tx, orderId: number, messageId: number, items: ParsedItem[]) {
  const dishes = new Map((await tx.dish.findMany({ where: { id: { in: items.map((i) => i.dishId) } } })).map((d) => [d.id, d]))
  const price = await containerPrice(tx)
  await tx.orderItem.createMany({
    data: items.map((i) => {
      const dish = dishes.get(i.dishId)!
      return {
        orderId, dishId: dish.id, name: dish.name, price: dish.price, quantity: i.quantity,
        containers: dish.containers * i.quantity, containerPrice: price, comment: i.comment, sourceMessageId: messageId,
      }
    }),
  })
}

export class Orders {
  constructor(private db: Db) {}

  get(id: number): Promise<FullOrder | null> {
    return this.db.order.findUnique({ where: { id }, include: withItems })
  }

  async findByMessage(chatId: number, messageId: number): Promise<FullOrder | null> {
    const seen = await this.db.incomingMessage.findUnique({ where: { chatId_messageId: { chatId, messageId } } })
    return seen && this.get(seen.orderId)
  }

  private openDraft(tx: Tx, employeeId: number, chatId: number) {
    return tx.order.findFirst({
      where: { employeeId, chatId, status: 'DRAFT', updatedAt: { gt: new Date(Date.now() - DRAFT_TTL_MS) } },
      orderBy: { id: 'desc' },
    })
  }

  /** Добавляет блюда в открытый черновик: заказ можно писать несколькими сообщениями. */
  addMessage(input: { employeeId: number; chatId: number; messageId: number; text: string; items: ParsedItem[] }): Promise<FullOrder> {
    const { employeeId, chatId, messageId, text, items } = input
    return this.db.$transaction(async (tx) => {
      const draft = (await this.openDraft(tx, employeeId, chatId)) ?? (await tx.order.create({ data: { employeeId, chatId } }))
      await tx.incomingMessage.create({ data: { chatId, messageId, orderId: draft.id, text } })
      await addItems(tx, draft.id, messageId, items)
      const order = await recalculate(tx, draft.id)
      await log(tx, order.id, 'message', { text, ...(snapshot(order) as object) })
      return order
    })
  }

  /** Сообщение отредактировали: заменяем только блюда из него. null — заказ уже не черновик. */
  editMessage(input: { chatId: number; messageId: number; text: string; items: ParsedItem[] }): Promise<FullOrder | null> {
    const { chatId, messageId, text, items } = input
    return this.db.$transaction(async (tx) => {
      const { orderId } = await tx.incomingMessage.update({ where: { chatId_messageId: { chatId, messageId } }, data: { text } })
      const { status } = await tx.order.findUniqueOrThrow({ where: { id: orderId } })
      if (status !== 'DRAFT') return null
      await tx.orderItem.deleteMany({ where: { orderId, sourceMessageId: messageId } })
      await addItems(tx, orderId, messageId, items)
      const order = await recalculate(tx, orderId)
      await log(tx, orderId, 'message_edited', { text, ...(snapshot(order) as object) })
      return order
    })
  }

  async setCard(id: number, cardMessageId: number, cardVersion: number): Promise<void> {
    await this.db.order.update({ where: { id }, data: { cardMessageId, cardVersion } })
  }

  /**
   * changed — меню изменилось после показа карточки, нужно подтвердить заново.
   * stale — нажата кнопка старой карточки или заказ уже обработан.
   */
  confirm(id: number, version: number): Promise<{ result: 'ok' | 'changed' | 'empty' | 'stale' | 'locked'; order: FullOrder | null }> {
    return this.db.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id }, include: withItems })
      if (!order || order.status !== 'DRAFT' || order.version !== version) return { result: 'stale', order }
      if (order.items.length === 0) return { result: 'empty', order }

      const box = await containerPrice(tx)
      let changed = false
      for (const item of order.items) {
        const { dish } = item
        const containers = dish.containers * item.quantity
        if (!dish.available) await tx.orderItem.delete({ where: { id: item.id } })
        else if (dish.price !== item.price || containers !== item.containers || (containers > 0 && box !== item.containerPrice)) {
          await tx.orderItem.update({ where: { id: item.id }, data: { price: dish.price, containers, containerPrice: box } })
        } else continue
        changed = true
      }
      if (changed) {
        const updated = await recalculate(tx, id)
        await log(tx, id, 'menu_changed', snapshot(updated))
        return { result: 'changed', order: updated }
      }

      if (order.replacesId) {
        const old = await tx.order.updateMany({
          where: { id: order.replacesId, status: { in: ['CONFIRMED', 'REVIEW'] } },
          data: { status: 'REPLACED' },
        })
        if (old.count === 0) return { result: 'locked', order }
        await log(tx, order.replacesId, 'replaced', { by: id })
      }
      const status = order.employee.status === 'ACTIVE' ? 'CONFIRMED' : 'REVIEW'
      const confirmed = await tx.order.update({ where: { id }, data: { status, confirmedAt: new Date() }, include: withItems })
      await log(tx, id, status.toLowerCase(), snapshot(confirmed))
      return { result: 'ok', order: confirmed }
    })
  }

  /** Отменить можно, пока столовая не приняла заказ. */
  cancel(id: number, by: number): Promise<FullOrder | null> {
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({ where: { id, status: { in: ['DRAFT', 'REVIEW', 'CONFIRMED'] } }, data: { status: 'CANCELLED' } })
      if (count === 0) return null
      await log(tx, id, 'cancelled', { by })
      return tx.order.findUnique({ where: { id }, include: withItems })
    })
  }

  /** Пустой черновик на замену. Старый заказ действует, пока новый не подтверждён. */
  startReplacement(id: number, chatId: number): Promise<{ id: number } | null> {
    return this.db.$transaction(async (tx) => {
      const old = await tx.order.findUnique({ where: { id } })
      if (!old || (old.status !== 'CONFIRMED' && old.status !== 'REVIEW')) return null
      const open = await tx.order.findMany({ where: { employeeId: old.employeeId, chatId, status: 'DRAFT' } })
      for (const draft of open) {
        await tx.order.update({ where: { id: draft.id }, data: { status: 'CANCELLED' } })
        await log(tx, draft.id, 'cancelled', { reason: `замена заказа №${id}` })
      }
      const draft = await tx.order.create({ data: { employeeId: old.employeeId, chatId, replacesId: id } })
      await log(tx, draft.id, 'replacement_started', { replaces: id })
      return draft
    })
  }

  listEditable(employeeId: number): Promise<FullOrder[]> {
    return this.db.order.findMany({
      where: { employeeId, status: { in: ['DRAFT', 'REVIEW', 'CONFIRMED'] }, createdAt: { gt: new Date(Date.now() - 24 * 60 * 60_000) }, items: { some: {} } },
      include: withItems, orderBy: { id: 'desc' }, take: 5,
    })
  }

  /** Заказы, которые учитываются в расходах. */
  listCounted(range: { from: Date; to: Date }, employeeId?: number): Promise<FullOrder[]> {
    return this.db.order.findMany({
      where: { employeeId, status: { in: ['CONFIRMED', 'ACCEPTED', 'READY'] }, confirmedAt: { gte: range.from, lt: range.to } },
      include: withItems, orderBy: { id: 'asc' },
    })
  }

  /** Такой же заказ, оформленный только что: вероятно, случайный повтор. */
  async findDuplicate(order: FullOrder): Promise<number | null> {
    const key = (o: FullOrder) => o.items.map((i) => `${i.dishId}x${i.quantity}`).sort().join()
    const recent = await this.db.order.findMany({
      where: {
        employeeId: order.employeeId, id: { notIn: [order.id, order.replacesId ?? 0] },
        status: { in: ['REVIEW', 'CONFIRMED', 'ACCEPTED'] }, confirmedAt: { gt: new Date(Date.now() - 30 * 60_000) },
      },
      include: withItems,
    })
    return recent.find((o) => key(o) === key(order))?.id ?? null
  }

  async setEmployeeStatus(id: number, status: 'ACTIVE' | 'BLOCKED'): Promise<{ employee: Employee; orders: FullOrder[] } | null> {
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.employee.updateMany({ where: { id, status: 'PENDING' }, data: { status } })
      if (count === 0) return null
      const employee = await tx.employee.findUniqueOrThrow({ where: { id } })
      const waiting = await tx.order.findMany({ where: { employeeId: id, status: 'REVIEW' }, include: withItems })
      const next = status === 'ACTIVE' ? 'CONFIRMED' : 'CANCELLED'
      for (const o of waiting) {
        await tx.order.update({ where: { id: o.id }, data: { status: next } })
        await log(tx, o.id, next.toLowerCase(), { reason: 'проверка сотрудника' })
      }
      return { employee, orders: waiting }
    })
  }

  // --- фоновые задачи ---

  listToSend(): Promise<FullOrder[]> {
    return this.db.order.findMany({ where: { status: 'CONFIRMED', sentAt: null }, include: withItems, orderBy: { id: 'asc' } })
  }

  listCancellationsToSend(): Promise<FullOrder[]> {
    return this.db.order.findMany({ where: { status: 'CANCELLED', sentAt: { not: null }, cancelSentAt: null }, include: withItems, orderBy: { id: 'asc' } })
  }

  async markSent(id: number, field: 'sentAt' | 'cancelSentAt'): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.order.update({ where: { id }, data: { [field]: new Date() } })
      await log(tx, id, field === 'sentAt' ? 'sent' : 'cancel_sent')
    })
  }

  /** Возвращает черновики, о которых пора напомнить, и сразу помечает их. */
  async takeReminders(): Promise<FullOrder[]> {
    const drafts = await this.db.order.findMany({
      where: { status: 'DRAFT', remindedAt: null, items: { some: {} }, updatedAt: { lt: new Date(Date.now() - REMIND_AFTER_MS), gt: new Date(Date.now() - DRAFT_TTL_MS) } },
      include: withItems,
    })
    for (const d of drafts) {
      // updatedAt не меняем: срок черновика считается от последнего изменения состава
      await this.db.order.update({ where: { id: d.id }, data: { remindedAt: new Date(), updatedAt: d.updatedAt } })
    }
    return drafts
  }

  async expireDrafts(): Promise<FullOrder[]> {
    const drafts = await this.db.order.findMany({ where: { status: 'DRAFT', updatedAt: { lt: new Date(Date.now() - DRAFT_TTL_MS) } }, include: withItems })
    const expired: FullOrder[] = []
    for (const d of drafts) {
      const done = await this.db.$transaction(async (tx) => {
        const { count } = await tx.order.updateMany({ where: { id: d.id, status: 'DRAFT', version: d.version }, data: { status: 'EXPIRED' } })
        if (count) await log(tx, d.id, 'expired')
        return count > 0
      })
      if (done) expired.push({ ...d, status: 'EXPIRED' })
    }
    return expired
  }
}
