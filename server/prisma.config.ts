import 'dotenv/config'
import { defineConfig } from 'prisma/config'

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Пустая строка допустима для `prisma generate`: база ему не нужна.
  datasource: { url: process.env.DATABASE_URL ?? '' },
})
