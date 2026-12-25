import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.ts'

export const createDb = (connectionString: string) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
export type Db = PrismaClient
export type Tx = Parameters<Parameters<Db['$transaction']>[0]>[0]
