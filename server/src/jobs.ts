import type { DiningBot } from './bot.ts'
import type { CanteenGateway } from './canteen.ts'
import { canteenCancel, canteenOrder } from './format.ts'

const ALERT_EVERY_MS = 30 * 60_000

/** Фоновые задачи. Состояние хранится в базе, поэтому после перезапуска ничего не теряется. */
export function createJobs({ orders, notifyAdmins, notifyEmployee, updateCard }: DiningBot, canteen: CanteenGateway) {
  let running = false
  let lastAlert = 0

  const deliver = async (id: number, text: string, field: 'sentAt' | 'cancelSentAt') => {
    try {
      await canteen.send(text)
    } catch (error) {
      console.error(`Заказ №${id} не отправлен, повторю позже:`, error)
      if (Date.now() - lastAlert > ALERT_EVERY_MS) {
        lastAlert = Date.now()
        await notifyAdmins(`⚠️ Не удаётся отправить заказ №${id} в столовую. Бот продолжает попытки.`)
      }
      return
    }
    await orders.markSent(id, field)
  }

  return async function tick(): Promise<void> {
    if (running) return
    running = true
    try {
      // Отмены раньше новых заказов
      for (const o of await orders.listCancellationsToSend()) await deliver(o.id, canteenCancel(o), 'cancelSentAt')
      for (const o of await orders.listToSend()) {
        // Заказ могли отменить, пока отправлялись предыдущие
        const fresh = await orders.get(o.id)
        if (fresh?.status === 'CONFIRMED') await deliver(o.id, canteenOrder(fresh), 'sentAt')
      }
      for (const o of await orders.takeReminders()) await notifyEmployee(o, `⏰ Заказ №${o.id} не подтверждён и не отправлен. Нажмите «Подтвердить» на карточке заказа.`)
      for (const o of await orders.expireDrafts()) {
        if (!o.items.length) continue
        await updateCard(o)
        await notifyEmployee(o, `⌛️ Заказ №${o.id} не подтвердили за час, он не отправлен. Если он ещё нужен, напишите его заново.`)
      }
    } catch (error) {
      console.error('Ошибка фоновой задачи:', error)
    } finally {
      running = false
    }
  }
}
