import type { Api } from 'grammy'

/** Канал связи со столовой. Для WhatsApp достаточно написать ещё одну реализацию. */
export interface CanteenGateway {
  send(text: string): Promise<void>
}

/** Временно: заказ получает ответственный и сам пересылает его в столовую. */
export class AdminGateway implements CanteenGateway {
  constructor(private api: Api, private adminIds: number[]) {}

  async send(text: string): Promise<void> {
    const results = await Promise.allSettled(this.adminIds.map((id) => this.api.sendMessage(id, text)))
    if (!results.some((r) => r.status === 'fulfilled')) {
      throw new Error('Ни один ответственный не получил заказ. Проверьте ADMIN_IDS и что ответственный нажал /start у бота')
    }
  }
}
