/* eslint-disable @typescript-eslint/no-explicit-any -- поддельные ответы Telegram API */
import { readFileSync } from 'node:fs'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createBot } from '../src/bot.ts'
import { AdminGateway } from '../src/canteen.ts'
import { createDb } from '../src/db.ts'
import { createJobs } from '../src/jobs.ts'
import { importMenu, readMenu } from '../src/menu.ts'

// Нужна отдельная тестовая база: таблицы очищаются перед каждым тестом.
const url = process.env.TEST_DATABASE_URL ?? ''
const GROUP = -100
const ADMIN = 1
const DANIEL = { id: 10, is_bot: false, first_name: 'Даниель' }
const TIMUR = { id: 11, is_bot: false, first_name: 'Тимур' }
const menu = readMenu(JSON.parse(readFileSync(new URL('../menu.json', import.meta.url), 'utf8')))

describe.skipIf(!url)('бот', () => {
  if (url && !/test/.test(new URL(url).pathname)) throw new Error('В имени тестовой базы должно быть слово test')
  const db = createDb(url)
  let calls: { method: string; payload: any }[]
  let blocked: Set<number>
  let app: ReturnType<typeof createBot>
  let tick: () => Promise<void>
  let next = 1

  beforeEach(async () => {
    await db.$executeRaw`TRUNCATE "Employee", "Dish", "Order", "OrderItem", "OrderHistory", "IncomingMessage", "Setting" RESTART IDENTITY CASCADE`
    await importMenu(db, menu)
    await db.employee.create({ data: { telegramId: DANIEL.id, fullName: 'Даниель Иванов', status: 'ACTIVE' } })
    calls = []
    blocked = new Set()
    app = createBot({ botToken: 'x', databaseUrl: url, groupChatId: GROUP, adminIds: [ADMIN] }, db, {
      botInfo: { id: 99, is_bot: true, first_name: 'Bot', username: 'test_bot' } as any,
    })
    app.bot.api.config.use(async (_prev, method, payload: any) => {
      if (method === 'sendMessage' && blocked.has(payload.chat_id)) throw new Error('bot was blocked by the user')
      calls.push({ method, payload })
      return { ok: true, result: method === 'sendMessage' ? { message_id: 1000 + calls.length } : true } as any
    })
    tick = createJobs(app, new AdminGateway(app.bot.api, [ADMIN]))
  })
  afterAll(() => db.$disconnect())

  const chatOf = (id: number) => (id < 0 ? { id, type: 'supergroup', title: 'Еда' } : { id, type: 'private', first_name: 'x' })
  const update = async (u: object) => {
    const full = { update_id: next++, ...u } as any
    try { await app.bot.handleUpdate(full) } catch (e: any) { await (app.bot as any).errorHandler(e) }
    return full
  }
  const entities = (text: string) => (text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] : undefined)
  const say = (text: string, from: object = DANIEL, chat = GROUP, extra: object = {}) =>
    update({ message: { message_id: next++, date: 1, chat: chatOf(chat), from, text, entities: entities(text), ...extra } })
  const sent = () => calls.filter((c) => c.method === 'sendMessage')
  const last = () => sent().at(-1)!.payload
  const button = (label: string, from = sent()) => {
    for (const c of [...from].reverse()) {
      const b = c.payload.reply_markup?.inline_keyboard?.flat().find((x: any) => x.text.includes(label))
      if (b) return b.callback_data as string
    }
    throw new Error(`Нет кнопки ${label}`)
  }
  const press = (data: string, from: object = DANIEL, chat = GROUP) =>
    update({ callback_query: { id: String(next++), from, chat_instance: '1', data, message: { message_id: 5, date: 1, chat: chatOf(chat) } } })
  const alert = () => calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload.text
  const order = (id: number) => db.order.findUniqueOrThrow({ where: { id }, include: { items: true, history: true } })
  const age = (id: number, minutes: number) => db.order.update({ where: { id }, data: { updatedAt: new Date(Date.now() - minutes * 60_000) } })

  it('принимает заказ, считает сумму и один раз передаёт его ответственному', async () => {
    await say('1 плов, 2 чая')
    expect(last().text).toContain('Итого: 305 сом') // 250 + 40 + контейнер 15
    await tick()
    expect(sent().filter((c) => c.payload.chat_id === ADMIN)).toHaveLength(0)
    await press(button('Подтвердить'))
    await tick(); await tick()
    const toAdmin = sent().filter((c) => c.payload.chat_id === ADMIN)
    expect(toAdmin).toHaveLength(1)
    expect(toAdmin[0]!.payload.text).toContain('НОВЫЙ ЗАКАЗ №1')
    expect((await order(1)).status).toBe('CONFIRMED')
  })

  it('собирает заказ из нескольких сообщений, старая кнопка не срабатывает', async () => {
    await say('плов')
    const old = button('Подтвердить')
    await say('и чай')
    await press(old)
    expect(alert()).toContain('устарела')
    await press(button('Подтвердить'))
    expect(await order(1)).toMatchObject({ status: 'CONFIRMED', foodTotal: 270 })
    expect(await db.order.count()).toBe(1)
  })

  it('не дублирует заказ при повторной доставке и двойном нажатии', async () => {
    const u = await say('плов')
    await app.bot.handleUpdate(u)
    expect((await order(1)).items).toHaveLength(1)
    expect(sent()).toHaveLength(1)
    const ok = button('Подтвердить')
    await press(ok); await press(ok)
    expect((await order(1)).history.filter((h) => h.event === 'confirmed')).toHaveLength(1)
  })

  it('повторно показывает карточку, если она не дошла', async () => {
    blocked.add(GROUP)
    const u = await say('плов')
    blocked.clear()
    await app.bot.handleUpdate(u)
    expect(last().text).toContain('Проверьте заказ №1')
    expect((await order(1)).items).toHaveLength(1)
  })

  it('предупреждает о таком же недавнем заказе', async () => {
    await say('плов'); await press(button('Подтвердить'))
    await say('плов')
    expect(last().text).toContain('уже есть такой же заказ №1')
  })

  it('правка сообщения меняет черновик, но не подтверждённый заказ', async () => {
    const u = await say('плов')
    const edit = (text: string) => update({ edited_message: { ...u.message, edit_date: 2, text } })
    await edit('2 лагмана')
    expect((await order(1)).items.map((i) => [i.name, i.quantity])).toEqual([['Лагман', 2]])
    await press(button('Подтвердить'))
    await edit('5 пловов')
    expect(last().text).toContain('уже подтверждён')
    expect((await order(1)).foodTotal).toBe(460)
  })

  it('замена: старый заказ действует до подтверждения нового и не считается дважды', async () => {
    await say('плов'); await press(button('Подтвердить')); await tick()
    await press(button('Изменить', calls.filter((c) => c.method === 'editMessageText')))
    expect((await order(1)).status).toBe('CONFIRMED')
    await say('лагман')
    await press(button('Подтвердить')); await tick()
    expect((await order(1)).status).toBe('REPLACED')
    expect(last().text).toContain('ВМЕСТО №1')
    await say('/my')
    expect(last().text).toContain('За месяц: 1 заказ(ов) на 245 сом')
  })

  it('об отмене отправленного заказа сообщает, об отмене неотправленного нет', async () => {
    await say('плов'); await press(button('Подтвердить')); await tick()
    await press('no:1'); await tick(); await tick()
    expect(sent().filter((c) => c.payload.text.startsWith('ОТМЕНА ЗАКАЗА №1'))).toHaveLength(1)
    await say('чай'); await press(button('Подтвердить')); await press('no:2'); await tick()
    expect(sent().filter((c) => c.payload.text.includes('ЗАКАЗА №2'))).toHaveLength(0)
  })

  it('принятый столовой заказ нельзя отменить или заменить', async () => {
    await say('плов'); await press(button('Подтвердить'))
    await press('ch:1'); await say('чай')
    await db.order.update({ where: { id: 1 }, data: { status: 'ACCEPTED' } })
    await press('no:1')
    expect(alert()).toContain('нельзя отменить')
    await press(button('Подтвердить'))
    expect(alert()).toContain('нельзя изменить')
    expect((await order(2)).status).toBe('DRAFT')
  })

  it('чужие кнопки не работают', async () => {
    await say('плов')
    await press(button('Подтвердить'), TIMUR)
    expect(alert()).toBe('Это не ваш заказ')
    expect((await order(1)).status).toBe('DRAFT')
    await press('eok:1', TIMUR)
    expect(alert()).toBe('Только для ответственного')
  })

  it('новая цена требует повторного подтверждения и не меняет старые заказы', async () => {
    await say('плов'); await press(button('Подтвердить'))
    await say('плов')
    await db.dish.update({ where: { name: 'Плов' }, data: { price: 300 } })
    await press(button('Подтвердить'))
    expect(alert()).toContain('Меню изменилось')
    await press(button('Подтвердить'))
    expect((await order(2)).foodTotal).toBe(300)
    expect((await order(1)).foodTotal).toBe(250)
  })

  it('блюдо закончилось до подтверждения', async () => {
    await say('плов')
    await db.dish.update({ where: { name: 'Плов' }, data: { available: false } })
    await press(button('Подтвердить'))
    expect(last().text).toContain('больше нет в наличии')
    expect((await order(1)).status).toBe('DRAFT')
  })

  it('заказ незарегистрированного ждёт проверки', async () => {
    await say('плов', TIMUR); await press(button('Подтвердить'), TIMUR); await tick()
    expect((await order(1)).status).toBe('REVIEW')
    expect(last()).toMatchObject({ chat_id: ADMIN })
    await press(button('Добавить'), { id: ADMIN, is_bot: false, first_name: 'A' }, ADMIN); await tick()
    expect((await order(1)).status).toBe('CONFIRMED')
    expect(last().text).toContain('НОВЫЙ ЗАКАЗ №1')
  })

  it('отклонённый сотрудник не может заказывать', async () => {
    await say('плов', TIMUR); await press(button('Подтвердить'), TIMUR)
    await press(button('Отклонить'), { id: ADMIN, is_bot: false, first_name: 'A' }, ADMIN)
    expect((await order(1)).status).toBe('CANCELLED')
    await say('чай', TIMUR)
    expect(last().text).toContain('отклонена')
  })

  it('регистрация: /start, затем ФИО', async () => {
    await say('/start', TIMUR, TIMUR.id)
    await say('123', TIMUR, TIMUR.id)
    expect(last().text).toContain('буквами')
    await say('Асанов Тимур', TIMUR, TIMUR.id)
    expect(last()).toMatchObject({ chat_id: ADMIN })
    expect(last().text).toContain('Асанов Тимур')
  })

  it('не мешает общению в группе и не пускает чужие группы', async () => {
    await say('всем привет'); await say('ребята кто идёт на совещание', TIMUR); await say('плов', DANIEL, -999)
    expect(sent()).toHaveLength(0)
    expect(await db.employee.count()).toBe(1)
  })

  it('частично понятный заказ: предупреждает о непонятном', async () => {
    await say('плов и манты')
    expect(last().text).toMatch(/1 × Плов[\s\S]*НЕ добавил[\s\S]*манты/)
  })

  it('пересланные, анонимные и голосовые сообщения', async () => {
    await say('плов', DANIEL, GROUP, { forward_origin: { type: 'hidden_user' } })
    expect(last().text).toContain('Пересланные')
    await say('плов', { id: 1087968824, is_bot: true, first_name: 'Group' }, GROUP, { sender_chat: { id: GROUP } })
    expect(last().text).toContain('анонимность')
    await update({ message: { message_id: next++, date: 1, chat: chatOf(GROUP), from: DANIEL, voice: { file_id: 'x' } } })
    expect(last().text).toContain('текстом')
    expect(await db.order.count()).toBe(0)
  })

  it('напоминает о черновике один раз и закрывает его через час', async () => {
    await say('плов')
    blocked.add(DANIEL.id) // не нажал /start: пишем в группу
    await age(1, 6); await tick(); await tick()
    expect(sent().filter((c) => c.payload.text.includes('не подтверждён и не отправлен'))).toHaveLength(1)
    expect(last().chat_id).toBe(GROUP)
    await age(1, 61); await tick()
    expect((await order(1)).status).toBe('EXPIRED')
  })

  it('повторяет отправку, пока ответственный не получит заказ', async () => {
    await say('плов'); await press(button('Подтвердить'))
    blocked.add(ADMIN); await tick()
    expect((await order(1)).sentAt).toBeNull()
    blocked.clear(); await tick()
    expect((await order(1)).sentAt).not.toBeNull()
  })

  it('списки ответственного недоступны остальным', async () => {
    await say('/today', DANIEL, DANIEL.id)
    expect(last().text).toContain('Такой команды нет')
  })
})

describe('проверка menu.json', () => {
  it.each([
    [{ containerPrice: 15, dishes: [] }, 'нет блюд'],
    [{ containerPrice: 15, dishes: [{ name: 'Плов', price: '250' }] }, 'целое число'],
    [{ containerPrice: 15, dishes: [{ name: 'Плов', price: 1 }, { name: 'плов', price: 2 }] }, 'дважды'],
    [{ containerPrice: 15, dishes: [{ name: 'Чай', price: 1 }, { name: 'Напиток', price: 2, aliases: ['чай'] }] }, 'подходит'],
  ])('%#', (raw, message) => expect(() => readMenu(raw)).toThrow(message))
})
