import 'dotenv/config'

export interface Config {
  botToken: string
  databaseUrl: string
  groupChatId: number | null
  adminIds: number[]
}

function integer(name: string, value: string): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n === 0) throw new Error(`${name}: «${value}» — это не Telegram ID`)
  return n
}

export function loadConfig(env = process.env): Config {
  const required = (name: string) => {
    const value = env[name]?.trim()
    if (!value) throw new Error(`Не задана переменная ${name}. Заполните файл server/.env по образцу .env.example`)
    return value
  }
  const group = env.GROUP_CHAT_ID?.trim()
  return {
    botToken: required('BOT_TOKEN'),
    databaseUrl: required('DATABASE_URL'),
    groupChatId: group ? integer('GROUP_CHAT_ID', group) : null,
    adminIds: (env.ADMIN_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => integer('ADMIN_IDS', s)),
  }
}
