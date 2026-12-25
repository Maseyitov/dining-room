import { Bot, GrammyError, InlineKeyboard, type Context } from 'grammy'
import type { Message, User } from 'grammy/types'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import { dayRange, menuText, monthRange, orderCard, problemsText, splitText, totalOf } from './format.ts'
import type { Employee } from './generated/prisma/client.ts'
import { Orders, type FullOrder } from './orders.ts'
import { parseOrder } from './parser.ts'

const HELP = `Напишите заказ обычным текстом, например:

1 шорпо
150 г фри
2 чая

Я посчитаю сумму и покажу кнопку «Подтвердить». Без подтверждения заказ не отправится.

/menu — меню и цены
/my — мои заказы и сумма за месяц
/cancel — изменить или отменить заказ
/name Фамилия Имя — указать ФИО`

const ADMIN_HELP = `

Для ответственного:
/today — заказы за сегодня
/pending — сотрудники на проверке
/rename ID Фамилия Имя — исправить ФИО`

const tgName = (u: User) => [u.first_name, u.last_name].filter(Boolean).join(' ')

export function createBot(config: Config, db: Db, options: ConstructorParameters<typeof Bot>[1] = {}) {
  const bot = new Bot(config.botToken, options)
  const orders = new Orders(db)
  const isAdmin = (id: number | undefined) => id !== undefined && config.adminIds.includes(id)

  // --- отправка ---

  const reply = async (ctx: Context, text: string, keyboard?: InlineKeyboard) => {
    const message_id = ctx.msg?.message_id
    return ctx.reply(text, {
      reply_markup: keyboard,
      reply_parameters: message_id && ctx.chat?.type !== 'private' ? { message_id, allow_sending_without_reply: true } : undefined,
    })
  }

  const notifyAdmins = async (text: string, keyboard?: InlineKeyboard) => {
    for (const id of config.adminIds) {
      await bot.api.sendMessage(id, text, { reply_markup: keyboard }).catch((e) => console.error(`Не удалось написать ответственному ${id}:`, e))
    }
  }

  /** Боту нельзя писать первым: если сотрудник не нажал /start, отвечаем в чат заказа. */
  const notifyEmployee = async (order: FullOrder, text: string) => {
    try {
      await bot.api.sendMessage(Number(order.employee.telegramId), text)
    } catch {
      await bot.api.sendMessage(Number(order.chatId), `${order.employee.fullName}: ${text}`).catch((e) => console.error(`Заказ №${order.id}: уведомление не доставлено`, e))
    }
  }

  const orderKeyboard = (o: FullOrder) => {
    if (o.status === 'DRAFT' && o.items.length) return new InlineKeyboard().text('✅ Подтвердить', `ok:${o.id}:${o.version}`).text('❌ Отменить', `no:${o.id}`)
    if (o.status === 'CONFIRMED' || o.status === 'REVIEW') return new InlineKeyboard().text('✏️ Изменить', `ch:${o.id}`).text('❌ Отменить', `no:${o.id}`)
    return undefined
  }

  const sendCard = async (ctx: Context, order: FullOrder, notes: string[] = []) => {
    const duplicate = await orders.findDuplicate(order)
    if (duplicate) notes = [...notes, `❗️ У вас уже есть такой же заказ №${duplicate}. Подтверждайте, только если нужен ещё один.`]
    const card = await reply(ctx, orderCard(order, notes), orderKeyboard(order))
    if (order.cardMessageId) {
      // На старой карточке остались бы кнопки с прежним составом
      await bot.api.editMessageReplyMarkup(Number(order.chatId), order.cardMessageId).catch(() => {})
    }
    await orders.setCard(order.id, card.message_id, order.version)
  }

  const updateCard = async (order: FullOrder, notes: string[] = []) => {
    if (!order.cardMessageId) return
    await bot.api
      .editMessageText(Number(order.chatId), order.cardMessageId, orderCard(order, notes), { reply_markup: orderKeyboard(order) })
      .catch((e) => {
        if (!(e instanceof GrammyError && e.description.includes('not modified'))) console.error(`Карточка №${order.id} не обновлена:`, e)
      })
  }

  // --- сотрудники ---

  const getEmployee = (user: User) =>
    db.employee.upsert({ where: { telegramId: user.id }, create: { telegramId: user.id, fullName: tgName(user) || `ID ${user.id}` }, update: {} })

  const askAdmins = (employee: Employee) =>
    notifyAdmins(
      `👤 Новый сотрудник на проверке: ${employee.fullName} (№${employee.id}).\nИсправить ФИО: /rename ${employee.id} Фамилия Имя`,
      new InlineKeyboard().text('✅ Добавить', `eok:${employee.id}`).text('🚫 Отклонить', `eno:${employee.id}`),
    )

  const cleanName = (text: string) => {
    const name = text.replace(/\s+/g, ' ').trim()
    return /^[\p{L}][\p{L}\s.'’-]{1,79}$/u.test(name) ? name : null
  }

  const saveName = async (ctx: Context, employee: Employee, name: string) => {
    if (employee.status === 'ACTIVE' && !isAdmin(ctx.from?.id)) {
      return reply(ctx, 'Вы уже зарегистрированы. Чтобы исправить ФИО, обратитесь к ответственному.')
    }
    const updated = await db.employee.update({ where: { id: employee.id }, data: { fullName: name, awaitingName: false } })
    await reply(ctx, updated.status === 'ACTIVE' ? `Записал: ${name}.` : `Записал: ${name}. Ответственный проверит регистрацию. Заказывать можно уже сейчас.`)
    if (updated.status === 'PENDING') await askAdmins(updated)
  }

  // --- доступ ---

  bot.command('id', (ctx) => ctx.reply(`Ваш ID: ${ctx.from?.id}\nID этого чата: ${ctx.chat.id}`))

  bot.on('message:migrate_to_chat_id', (ctx) =>
    notifyAdmins(`⚠️ У группы изменился ID. Впишите в .env GROUP_CHAT_ID=${ctx.msg.migrate_to_chat_id} и перезапустите бота.`))

  bot.use(async (ctx, next) => {
    if (!ctx.chat || !ctx.from) return
    if (ctx.chat.type !== 'private' && ctx.chat.id !== config.groupChatId) return
    if (ctx.message?.sender_chat || ctx.editedMessage?.sender_chat) {
      if (ctx.message?.text) await reply(ctx, 'Не вижу, кто пишет. Отключите анонимность и отправьте заказ от своего имени.')
      return
    }
    if (ctx.from.is_bot) return
    await next()
  })

  // --- команды ---

  bot.command('start', async (ctx) => {
    if (ctx.chat.type !== 'private') return reply(ctx, HELP)
    const employee = await getEmployee(ctx.from!)
    if (isAdmin(ctx.from?.id) && employee.status === 'PENDING') {
      await orders.setEmployeeStatus(employee.id, 'ACTIVE')
      return reply(ctx, `Здравствуйте! Вы ответственный.\n\n${HELP}${ADMIN_HELP}`)
    }
    if (employee.status === 'PENDING') {
      await db.employee.update({ where: { id: employee.id }, data: { awaitingName: true } })
      return reply(ctx, `Здравствуйте! Напишите ваши фамилию и имя.\n\n${HELP}`)
    }
    return reply(ctx, HELP + (isAdmin(ctx.from?.id) ? ADMIN_HELP : ''))
  })

  bot.command('help', (ctx) => reply(ctx, HELP + (isAdmin(ctx.from?.id) ? ADMIN_HELP : '')))

  bot.command('name', async (ctx) => {
    const name = cleanName(ctx.match)
    return name ? saveName(ctx, await getEmployee(ctx.from!), name) : reply(ctx, 'Напишите так: /name Иванов Даниель')
  })

  const sendMenu = async (ctx: Context) => {
    const [dishes, box] = await Promise.all([db.dish.findMany({ orderBy: { id: 'asc' } }), db.setting.findUnique({ where: { key: 'containerPrice' } })])
    for (const chunk of splitText(menuText(dishes, box?.value ?? 0))) await reply(ctx, chunk)
  }
  bot.command('menu', sendMenu)

  const summary = (list: FullOrder[]) => list.map((o) => `№${o.id} ${o.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')} — ${totalOf(o)} сом`)
  const sum = (list: FullOrder[]) => list.reduce((s, o) => s + totalOf(o), 0)

  bot.command('my', async (ctx) => {
    const employee = await getEmployee(ctx.from!)
    const [today, month] = await Promise.all([orders.listCounted(dayRange(), employee.id), orders.listCounted(monthRange(), employee.id)])
    const text = ['Сегодня:', ...(today.length ? summary(today) : ['заказов нет']), '', `За месяц: ${month.length} заказ(ов) на ${sum(month)} сом`]
    for (const chunk of splitText(text.join('\n'))) await reply(ctx, chunk)
  })

  const sendEditable = async (ctx: Context) => {
    const list = await orders.listEditable((await getEmployee(ctx.from!)).id)
    if (!list.length) return reply(ctx, 'Нет заказов, которые можно изменить или отменить. Если столовая уже приняла заказ, обратитесь к ответственному.')
    const keyboard = new InlineKeyboard()
    for (const o of list) {
      if (o.status !== 'DRAFT') keyboard.text(`✏️ Изменить №${o.id}`, `ch:${o.id}`)
      keyboard.text(`❌ Отменить №${o.id}`, `no:${o.id}`).row()
    }
    return reply(ctx, ['Какой заказ изменить или отменить?', '', ...summary(list)].join('\n'), keyboard)
  }
  bot.command('cancel', sendEditable)

  // Списки с ФИО и суммами отправляем ответственному только в личный чат
  const admin = bot.chatType('private').filter((ctx) => isAdmin(ctx.from.id))

  admin.command('today', async (ctx) => {
    const list = await orders.listCounted(dayRange())
    const lines = list.map((o) => `${o.employee.fullName}: ${summary([o])[0]}${o.sentAt ? '' : ' (не отправлен)'}`)
    const text = [`Сегодня: ${list.length} заказ(ов) на ${sum(list)} сом`, '', ...lines].join('\n')
    for (const chunk of splitText(text)) await reply(ctx, chunk)
  })

  admin.command('pending', async (ctx) => {
    const list = await db.employee.findMany({ where: { status: 'PENDING' }, orderBy: { id: 'asc' }, take: 20 })
    if (!list.length) return reply(ctx, 'Никого на проверке нет.')
    for (const e of list) {
      await reply(ctx, `${e.fullName} (№${e.id})`, new InlineKeyboard().text('✅ Добавить', `eok:${e.id}`).text('🚫 Отклонить', `eno:${e.id}`))
    }
  })

  admin.command('rename', async (ctx) => {
    const [, id, rest] = /^(\d{1,9})\s+(.+)$/s.exec(ctx.match) ?? []
    const name = rest && cleanName(rest)
    if (!id || !name) return reply(ctx, 'Напишите так: /rename 5 Иванов Даниель')
    const { count } = await db.employee.updateMany({ where: { id: Number(id) }, data: { fullName: name, awaitingName: false } })
    return reply(ctx, count ? `Сотрудник №${id}: ${name}` : `Сотрудника №${id} нет.`)
  })

  // --- кнопки ---

  bot.callbackQuery(/^(ok|no|ch):(\d+)(?::(\d+))?$/, async (ctx) => {
    const [, action, id, version] = ctx.match as unknown as string[]
    const order = await orders.get(Number(id))
    if (!order) return ctx.answerCallbackQuery('Заказ не найден')
    if (Number(order.employee.telegramId) !== ctx.from.id && !(action === 'no' && isAdmin(ctx.from.id))) {
      return ctx.answerCallbackQuery({ text: 'Это не ваш заказ', show_alert: true })
    }
    if (order.employee.status === 'BLOCKED') return ctx.answerCallbackQuery({ text: 'Регистрация отклонена. Обратитесь к ответственному.', show_alert: true })

    if (action === 'ok') {
      const { result, order: updated } = await orders.confirm(order.id, Number(version))
      if (result === 'ok') {
        await ctx.answerCallbackQuery('Заказ подтверждён').catch(() => {})
        await updateCard(updated!)
        if (updated!.replacesId) {
          const old = await orders.get(updated!.replacesId)
          if (old) await updateCard(old)
        }
        if (updated!.status === 'REVIEW') await askAdmins(updated!.employee)
        return
      }
      const text = {
        changed: 'Меню изменилось. Проверьте заказ и подтвердите ещё раз.',
        empty: 'В заказе нет блюд. Напишите, что заказать.',
        stale: 'Эта карточка устарела или заказ уже обработан.',
        locked: 'Прежний заказ уже нельзя изменить. Обратитесь к ответственному.',
      }[result]
      await ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => {})
      if (result === 'changed' && updated) {
        if (updated.items.length) await sendCard(ctx, updated, ['⚠️ Изменились цены или наличие блюд.'])
        else await reply(ctx, 'Выбранных блюд больше нет в наличии. Напишите другой заказ.')
      }
      return
    }

    if (action === 'no') {
      const cancelled = await orders.cancel(order.id, ctx.from.id)
      if (!cancelled) return ctx.answerCallbackQuery({ text: 'Этот заказ уже нельзя отменить.', show_alert: true })
      await ctx.answerCallbackQuery(`Заказ №${order.id} отменён`).catch(() => {})
      const notes = cancelled.replacesId ? [`Прежний заказ №${cancelled.replacesId} остаётся в силе.`] : []
      if (cancelled.cardMessageId) await updateCard(cancelled, notes)
      else await reply(ctx, [`Заказ №${order.id} отменён.`, ...notes].join(' '))
      if (cancelled.employee.telegramId !== BigInt(ctx.from.id)) await notifyEmployee(cancelled, `Ответственный отменил ваш заказ №${order.id}.`)
      return
    }

    const draft = await orders.startReplacement(order.id, ctx.chat!.id)
    if (!draft) return ctx.answerCallbackQuery({ text: 'Этот заказ уже нельзя изменить. Обратитесь к ответственному.', show_alert: true })
    await ctx.answerCallbackQuery().catch(() => {})
    return ctx.reply(`${order.employee.fullName}, напишите новый состав заказа целиком. Прежний заказ №${order.id} действует, пока вы не подтвердите новый.`)
  })

  bot.callbackQuery(/^(eok|eno):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery('Только для ответственного')
    const approve = ctx.match![1] === 'eok'
    const done = await orders.setEmployeeStatus(Number(ctx.match![2]), approve ? 'ACTIVE' : 'BLOCKED')
    await ctx.answerCallbackQuery(done ? 'Готово' : 'Уже обработано').catch(() => {})
    await ctx.editMessageReplyMarkup().catch(() => {})
    if (!done) return
    await reply(ctx, `${done.employee.fullName}: ${approve ? 'добавлен(а)' : 'отклонён(а)'}.`)
    for (const { id } of done.orders) {
      const order = await orders.get(id)
      if (!order) continue
      await updateCard(order)
      await notifyEmployee(order, approve ? `Регистрация подтверждена, заказ №${id} принят в работу.` : `Заказ №${id} отменён: ответственный отклонил регистрацию.`)
    }
    if (!done.orders.length) {
      await bot.api.sendMessage(Number(done.employee.telegramId), approve ? 'Регистрация подтверждена.' : 'Регистрация отклонена. Обратитесь к ответственному.').catch(() => {})
    }
  })

  bot.on('callback_query', (ctx) => ctx.answerCallbackQuery('Кнопка больше не работает'))

  // --- заказы текстом ---

  const parseMessage = async (user: User, employee: Employee, text: string) => {
    const [menu, others] = await Promise.all([
      db.dish.findMany(),
      db.employee.findMany({ where: { id: { not: employee.id }, status: 'ACTIVE' }, select: { fullName: true } }),
    ])
    return parseOrder(text, { menu, senderNames: [employee.fullName, tgName(user)], otherNames: others.map((o) => o.fullName) })
  }

  const handleText = async (ctx: Context, msg: Message, text: string) => {
    const user = ctx.from!
    const isPrivate = ctx.chat!.type === 'private'
    const seen = await orders.findByMessage(msg.chat.id, msg.message_id)
    if (seen) {
      // Telegram прислал то же сообщение ещё раз: блюда уже добавлены, но карточка могла не дойти
      if (seen.status === 'DRAFT' && seen.cardVersion !== seen.version) await sendCard(ctx, seen)
      return
    }

    // В группе не заводим карточки тем, кто просто общается
    const employee = await getExistingOrGuest(user)
    const parsed = await parseMessage(user, employee, text)
    if (isPrivate && employee.awaitingName && parsed.intent !== 'menu' && !parsed.mentioned.length) {
      const name = cleanName(text)
      return name ? saveName(ctx, employee, name) : reply(ctx, 'Напишите фамилию и имя буквами, например: Иванов Даниель')
    }
    if (parsed.intent === 'none') {
      if (isPrivate) await reply(ctx, 'Не понял. Напишите заказ, например: «1 плов, 2 чая». Меню: /menu')
      return
    }
    if (employee.status === 'BLOCKED') return reply(ctx, 'Регистрация отклонена. Обратитесь к ответственному.')
    if (msg.forward_origin) return reply(ctx, 'Пересланные сообщения не принимаю. Напишите заказ сами.')
    if (parsed.intent === 'menu') return sendMenu(ctx)
    if (parsed.intent === 'cancel' || parsed.intent === 'change') return sendEditable(ctx)
    if (parsed.intent === 'question') {
      const dishes = await db.dish.findMany({ where: { id: { in: parsed.mentioned } } })
      const lines = dishes.map((d) => `${d.name}: ${d.available ? `есть в меню, ${d.price} сом` : 'сейчас нет'}`)
      return reply(ctx, [...lines, '', 'Чтобы заказать, напишите название и количество.'].join('\n'))
    }
    if (!parsed.items.length) return reply(ctx, `${problemsText(parsed.problems)}\n\nМеню: /menu`)

    const { id } = await getEmployee(user)
    const order = await orders.addMessage({ employeeId: id, chatId: msg.chat.id, messageId: msg.message_id, text, items: parsed.items })
    await sendCard(ctx, order, parsed.problems.length ? [problemsText(parsed.problems)] : [])
  }

  const getExistingOrGuest = async (user: User): Promise<Employee> =>
    (await db.employee.findUnique({ where: { telegramId: user.id } })) ??
    { id: 0, telegramId: BigInt(user.id), fullName: tgName(user), phone: null, status: 'PENDING', awaitingName: false, createdAt: new Date() }

  bot.on(['message:text', 'message:caption'], async (ctx) => {
    const text = ctx.msg.text ?? ctx.msg.caption!
    if (text.startsWith('/')) {
      if (ctx.chat.type === 'private') await reply(ctx, 'Такой команды нет. Список команд: /help')
      return
    }
    await handleText(ctx, ctx.msg, text)
  })

  bot.on(['edited_message:text', 'edited_message:caption'], async (ctx) => {
    const msg = ctx.editedMessage
    const text = msg.text ?? msg.caption!
    if (text.startsWith('/')) return
    const before = await orders.findByMessage(msg.chat.id, msg.message_id)
    if (!before) return handleText(ctx, msg, text)

    const employee = await getEmployee(ctx.from!)
    const parsed = await parseMessage(ctx.from!, employee, text)
    const items = parsed.intent === 'order' ? parsed.items : []
    const order = await orders.editMessage({ chatId: msg.chat.id, messageId: msg.message_id, text, items })
    if (!order) {
      const active = before.status === 'CONFIRMED' || before.status === 'REVIEW'
      return reply(ctx, active
        ? `Заказ №${before.id} уже подтверждён, правка сообщения его не меняет. Нажмите «Изменить».`
        : `Заказ №${before.id} уже закрыт. Чтобы заказать, отправьте новое сообщение.`, orderKeyboard(before))
    }
    if (!order.items.length) {
      if (order.cardMessageId) await bot.api.editMessageReplyMarkup(msg.chat.id, order.cardMessageId).catch(() => {})
      return reply(ctx, `В заказе №${order.id} не осталось блюд. Напишите, что заказать.${parsed.problems.length ? `\n\n${problemsText(parsed.problems)}` : ''}`)
    }
    return sendCard(ctx, order, parsed.problems.length ? [problemsText(parsed.problems)] : [])
  })

  bot.on(['message:voice', 'message:video_note'], (ctx) => reply(ctx, 'Голосовые и видео не понимаю. Напишите заказ текстом.'))
  bot.on('message').chatType('private', (ctx) => reply(ctx, 'Понимаю только текст. Напишите заказ, например: «1 плов, 2 чая».'))

  bot.catch(async ({ error, ctx }) => {
    console.error(`Ошибка при обработке update ${ctx.update.update_id}:`, error)
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Произошла ошибка. Попробуйте ещё раз.', show_alert: true }).catch(() => {})
    else if (ctx.chat && (ctx.chat.type === 'private' || ctx.chat.id === config.groupChatId)) {
      await reply(ctx, '⚠️ Произошла ошибка, сообщение могло не обработаться. Отправьте его ещё раз.').catch(() => {})
    }
  })

  return { bot, orders, notifyAdmins, notifyEmployee, updateCard }
}

export type DiningBot = ReturnType<typeof createBot>
