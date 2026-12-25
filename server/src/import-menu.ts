import 'dotenv/config'
import { readFile } from 'node:fs/promises'
import { createDb } from './db.ts'
import { importMenu, readMenu } from './menu.ts'

const path = process.argv[2] ?? 'menu.json'
const url = process.env.DATABASE_URL
if (!url) throw new Error('Не задана переменная DATABASE_URL')

const db = createDb(url)
try {
  const menu = readMenu(JSON.parse(await readFile(path, 'utf8')))
  await importMenu(db, menu)
  console.log(`Меню загружено: ${menu.dishes.length} блюд`)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await db.$disconnect()
}
