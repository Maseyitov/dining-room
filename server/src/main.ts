import { autoRetry } from '@grammyjs/auto-retry'
import { createBot } from './bot.ts'
import { AdminGateway } from './canteen.ts'
import { loadConfig } from './config.ts'
import { createDb } from './db.ts'
import { createJobs } from './jobs.ts'

async function main() {
  const config = loadConfig()
  if (!config.groupChatId) console.warn('GROUP_CHAT_ID не задан: бот работает только в личных сообщениях')
  if (!config.adminIds.length) console.warn('ADMIN_IDS не задан: заказы некому отправлять')

  const db = createDb(config.databaseUrl)
  await db.$queryRaw`SELECT 1`
  if ((await db.dish.count()) === 0) console.warn('Меню пустое. Выполните: npm run menu:import')

  const app = createBot(config, db)
  app.bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }))
  const tick = createJobs(app, new AdminGateway(app.bot.api, config.adminIds))
  const timer = setInterval(tick, 5_000)

  const stop = () => {
    clearInterval(timer)
    void app.bot.stop()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  try {
    await app.bot.api.setMyCommands([
      { command: 'menu', description: 'Меню и цены' },
      { command: 'my', description: 'Мои заказы и сумма за месяц' },
      { command: 'cancel', description: 'Изменить или отменить заказ' },
      { command: 'help', description: 'Как заказать' },
    ])
    await app.bot.start({
      allowed_updates: ['message', 'edited_message', 'callback_query'],
      onStart: (me) => console.log(`Бот @${me.username} запущен`),
    })
  } finally {
    clearInterval(timer)
    await db.$disconnect()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
