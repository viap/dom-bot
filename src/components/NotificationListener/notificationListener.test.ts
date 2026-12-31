import assert from "node:assert/strict"
import { afterEach, describe, it, mock } from "node:test"
import NotificationListener from "./notificationListener"

const broadcastMessage = `Здравствуйте! 👋

Хотим напомнить, пожалуйста, отмечайте в боте информацию о проведённых встречах с клиентами.

После каждой сессии нужно зайти в раздел «Мо клиенты» и отметить встречу у соответствующего клиента.

Например:
«Мои клиенты» → «Список клиентов» → Выбрать соответствующего клиента → «Добавить сессию»

Эти данные помогают нам корректно вести статистику работы центра и лучше понимать общую динамику обращений и встреч.

Полная инструкция по внесению информации доступна по ссылке:
https://docs.google.com/presentation/d/1bpbpc5ipIrwF0QZY2E4XWddTmAkz6Cg2Lb4x8UjQK00/edit?usp=drive_link

Спасибо за вашу помощь и внимательность! 💛`

type ListenerInternals = {
  bot: unknown
  sessions: unknown
  socket: unknown
  isStarted: boolean
  isConnected: boolean
  pollingDelay: number
  pollingTimeout?: NodeJS.Timeout
  didWarnAboutMissingAckTimeout: boolean
  lifecycleGeneration: number
  connectGeneration: number
  isPolling: boolean
  getPollingDelay: (paramDelay?: number) => number
  emitWithAck: <T>(message: string, data?: unknown) => Promise<T> | undefined
  getActiveNotifications: () => Promise<Array<unknown>>
  makeEffect: (notification: unknown) => Promise<void>
  scheduleNextPoll: (
    lifecycleGeneration: number,
    connectGeneration: number
  ) => void
  onConnect: () => Promise<void>
  onDisconnect: () => Promise<void>
}

type FakeSocket = {
  io: {
    on: (event: string, handler: (...args: Array<unknown>) => void) => void
    off: (event: string, handler: (...args: Array<unknown>) => void) => void
    emitLocal: (event: string, ...args: Array<unknown>) => void
  }
  on: (event: string, handler: (...args: Array<unknown>) => void) => void
  off: (event: string, handler: (...args: Array<unknown>) => void) => void
  emitLocal: (event: string, ...args: Array<unknown>) => void
  disconnect: () => void
  disconnected: boolean
}

const listener = NotificationListener as unknown as ListenerInternals
const originalGetActiveNotifications = listener.getActiveNotifications
const originalMakeEffect = listener.makeEffect
const originalEnv = {
  API_WEBSOCKET_URL: process.env.API_WEBSOCKET_URL,
  POLING_DELAY: process.env.POLING_DELAY,
}
const ignoredDelayEnv = "POLL" + "ING_DELAY"

afterEach(() => {
  mock.timers.reset()
  NotificationListener.stop()
  listener.getActiveNotifications = originalGetActiveNotifications
  listener.makeEffect = originalMakeEffect
  listener.didWarnAboutMissingAckTimeout = false
  restoreEnv("API_WEBSOCKET_URL", originalEnv.API_WEBSOCKET_URL)
  restoreEnv("POLING_DELAY", originalEnv.POLING_DELAY)
  delete process.env[ignoredDelayEnv]
})

describe("NotificationListener message delivery", () => {
  it("MSG-03/04: completes an authorized service send after trash, including plain fallback, but refuses a new claim", async (t) => {
    t.mock.method(console, "error", () => undefined)
    const internals = NotificationListener as unknown as {
      getNotificationRecipient: () => Promise<
        { userId: string; chatId: string } | undefined
      >
      sendNotificationOfReceipt: () => Promise<boolean>
    }
    let hidden = false
    let claims = 0
    const sends: unknown[] = []
    t.mock.method(
      internals,
      "getNotificationRecipient",
      async (_notice: unknown, skipped: Set<string>) =>
        skipped.size ? undefined : { userId: "synthetic-user", chatId: "123" }
    )
    t.mock.method(internals, "sendNotificationOfReceipt", async () => {
      claims++
      if (hidden) return false
      hidden = true // The receipt won; trash completes before Telegram starts.
      return true
    })
    listener.bot = {
      api: {
        sendMessage: async (
          _chat: string,
          _text: string,
          options?: unknown
        ) => {
          assert.equal(hidden, true)
          sends.push(options)
          if (sends.length === 1) throw new Error("Synthetic entity rejection")
          return { message_id: 700 }
        },
      },
    }
    const notice = () => ({
      _id: "synthetic-notice",
      type: "message",
      message: "Synthetic application",
      messageEntities: [
        {
          type: "text_link",
          offset: 0,
          length: 9,
          url: "https://example.test/application",
        },
      ],
      roles: [],
      recipients: [],
      received: [],
      eligibleUserIds: ["synthetic-user"],
    })
    const first = notice()
    await listener.makeEffect(first)
    assert.deepEqual(first.received, ["synthetic-user"])
    assert.equal(sends.length, 2)
    assert.ok(sends[0])
    assert.equal(sends[1], undefined)
    // A preloaded candidate still needs the server's current receipt decision.
    await listener.makeEffect(notice())
    assert.equal(claims, 2)
    assert.equal(sends.length, 2)
  })

  it("builds the full broadcast message with the raw URL entity", () => {
    const url =
      "https://docs.google.com/presentation/d/1bpbpc5ipIrwF0QZY2E4XWddTmAkz6Cg2Lb4x8UjQK00/edit?usp=drive_link"
    const messageOffset = broadcastMessage.indexOf(url)
    const result = (
      NotificationListener as unknown as {
        buildMessageNotification: (notification: unknown) => {
          text: string
          options: { entities?: Array<unknown> }
        }
      }
    ).buildMessageNotification({
      type: "message",
      message: broadcastMessage,
      messageEntities: [
        {
          type: "url",
          offset: messageOffset,
          length: url.length,
        },
      ],
      roles: [],
      recipients: [],
      received: [],
    })

    assert.equal(result.text, broadcastMessage)
    assert.deepEqual(result.options.entities, [
      {
        type: "url",
        offset: messageOffset,
        length: url.length,
      },
    ])
  })

  it("preserves both application notification text links without a title", () => {
    const siteAddress = "psydom.org"
    const siteUrl = "https://psydom.org/"
    const linkLabel = "Открыть заявку"
    const applicationUrl =
      "https://psydom.org/ru/admin/applications?applicationId=507f1f77bcf86cd799439031"
    const message = `Новая заявка с сайта: ${siteAddress}

Тип: Запись на мероприятие
Имя: 👩‍💻 Анна
Мероприятие: Семья 👨‍👩‍👧‍👦

${linkLabel}`
    const siteOffset = message.indexOf(siteAddress)
    const applicationOffset = message.lastIndexOf(linkLabel)
    const result = (
      NotificationListener as unknown as {
        buildMessageNotification: (notification: unknown) => {
          text: string
          options: { entities?: Array<unknown> }
        }
      }
    ).buildMessageNotification({
      type: "message",
      message,
      messageEntities: [
        {
          type: "text_link",
          offset: siteOffset,
          length: siteAddress.length,
          url: siteUrl,
        },
        {
          type: "text_link",
          offset: applicationOffset,
          length: linkLabel.length,
          url: applicationUrl,
        },
      ],
      roles: ["admin"],
      recipients: [],
      received: [],
    })

    assert.equal(result.text, message)
    assert.deepEqual(result.options.entities, [
      {
        type: "text_link",
        offset: siteOffset,
        length: siteAddress.length,
        url: siteUrl,
      },
      {
        type: "text_link",
        offset: applicationOffset,
        length: linkLabel.length,
        url: applicationUrl,
      },
    ])
    assert.equal(
      result.text.slice(siteOffset, siteOffset + siteAddress.length),
      siteAddress
    )
    assert.equal(
      result.text.slice(
        applicationOffset,
        applicationOffset + linkLabel.length
      ),
      linkLabel
    )
  })

  it("uses an LF-only title prefix before offsetting body entities", () => {
    const title = "Заголовок"
    const linkLabel = "Открыть"
    const url = "https://example.com/application"
    const message = `Текст 👩‍💻\n\n${linkLabel}`
    const bodyOffset = message.indexOf(linkLabel)
    const prefix = `${title}:\n\n`
    const result = (
      NotificationListener as unknown as {
        buildMessageNotification: (notification: unknown) => {
          text: string
          options: { entities?: Array<unknown> }
        }
      }
    ).buildMessageNotification({
      type: "message",
      title,
      message,
      messageEntities: [
        {
          type: "text_link",
          offset: bodyOffset,
          length: linkLabel.length,
          url,
        },
      ],
      roles: [],
      recipients: [],
      received: [],
    })

    const entities = result.options.entities as Array<{
      type: string
      offset: number
      length: number
      url?: string
    }>
    const linkEntity = entities[1]

    assert.equal(result.text, `${prefix}${message}`)
    assert.equal(result.text.includes("\r"), false)
    assert.deepEqual(linkEntity, {
      type: "text_link",
      offset: prefix.length + bodyOffset,
      length: linkLabel.length,
      url,
    })
    assert.equal(
      result.text.slice(
        linkEntity.offset,
        linkEntity.offset + linkEntity.length
      ),
      linkLabel
    )
    assert.ok(linkEntity.offset + linkEntity.length <= result.text.length)
  })

  it("retries rich messages as plain text when Telegram rejects entities", async () => {
    const calls: Array<{ chatId: string; text: string; options?: unknown }> = []
    const error = new Error("Bad Request: can't parse entities")
    const originalConsoleError = console.error
    console.error = () => undefined
    ;(
      NotificationListener as unknown as {
        bot: {
          api: {
            sendMessage: (
              chatId: string,
              text: string,
              options?: unknown
            ) => Promise<unknown>
          }
        }
        sendTelegramMessage: (
          chatId: string,
          message: { text: string; options: { [key: string]: unknown } }
        ) => Promise<unknown>
      }
    ).bot = {
      api: {
        sendMessage: async (chatId, text, options) => {
          calls.push({ chatId, text, options })
          if (calls.length === 1) {
            throw error
          }
          return { message_id: 1 }
        },
      },
    }

    try {
      await (
        NotificationListener as unknown as {
          sendTelegramMessage: (
            chatId: string,
            message: { text: string; options: { [key: string]: unknown } }
          ) => Promise<unknown>
        }
      ).sendTelegramMessage("123", {
        text: broadcastMessage,
        options: {
          entities: [{ type: "url", offset: 493, length: 103 }],
        },
      })
    } finally {
      console.error = originalConsoleError
    }

    assert.deepEqual(calls, [
      {
        chatId: "123",
        text: broadcastMessage,
        options: {
          entities: [{ type: "url", offset: 493, length: 103 }],
        },
      },
      {
        chatId: "123",
        text: broadcastMessage,
        options: undefined,
      },
    ])
  })

  it("claims notifications before sending them to Telegram", async () => {
    const calls: Array<string> = []
    const tokenPayload = Buffer.from(
      JSON.stringify({ userId: "user-1", roles: [] })
    ).toString("base64url")
    const token = `header.${tokenPayload}.signature`
    const notification = {
      _id: "notification-1",
      type: "message",
      message: broadcastMessage,
      messageEntities: [],
      roles: [],
      recipients: [],
      received: [],
      eligibleUserIds: ["user-1"],
    }

    ;(
      NotificationListener as unknown as {
        bot: {
          api: {
            sendMessage: (
              chatId: string,
              text: string,
              options?: unknown
            ) => Promise<unknown>
          }
        }
        sessions: {
          find: () => {
            hasNext: () => Promise<boolean>
            next: () => Promise<unknown>
            rewind: () => void
          }
        }
        socket: {
          emitWithAck: (message: string, data?: unknown) => Promise<boolean>
        }
        makeEffect: (notification: unknown) => Promise<void>
      }
    ).bot = {
      api: {
        sendMessage: async () => {
          calls.push("send")
          return { message_id: 1 }
        },
      },
    }
    ;(
      NotificationListener as unknown as {
        sessions: {
          find: () => {
            hasNext: () => Promise<boolean>
            next: () => Promise<unknown>
            rewind: () => void
          }
        }
      }
    ).sessions = {
      find: () => {
        let consumed = false
        return {
          hasNext: async () => !consumed,
          next: async () => {
            consumed = true
            return { key: "123/123", value: { token } }
          },
          rewind: () => undefined,
        }
      },
    }
    ;(
      NotificationListener as unknown as {
        socket: {
          emitWithAck: (message: string, data?: unknown) => Promise<boolean>
        }
      }
    ).socket = {
      emitWithAck: async () => {
        calls.push("receipt")
        return true
      },
    }

    await (
      NotificationListener as unknown as {
        makeEffect: (notification: unknown) => Promise<void>
      }
    ).makeEffect(notification)

    assert.deepEqual(calls, ["receipt", "send"])
    assert.deepEqual(notification.received, ["user-1"])
  })

  it("skips Telegram delivery when the notification was already claimed", async () => {
    const calls: Array<string> = []
    const tokenPayload = Buffer.from(
      JSON.stringify({ userId: "user-1", roles: [] })
    ).toString("base64url")
    const token = `header.${tokenPayload}.signature`
    const notification = {
      _id: "notification-1",
      type: "message",
      message: broadcastMessage,
      messageEntities: [],
      roles: [],
      recipients: [],
      received: [],
      eligibleUserIds: ["user-1"],
    }

    ;(
      NotificationListener as unknown as {
        bot: {
          api: {
            sendMessage: () => Promise<unknown>
          }
        }
        sessions: {
          find: () => {
            hasNext: () => Promise<boolean>
            next: () => Promise<unknown>
            rewind: () => void
          }
        }
        socket: {
          emitWithAck: (message: string, data?: unknown) => Promise<boolean>
        }
        makeEffect: (notification: unknown) => Promise<void>
      }
    ).bot = {
      api: {
        sendMessage: async () => {
          calls.push("send")
          return { message_id: 1 }
        },
      },
    }
    ;(
      NotificationListener as unknown as {
        sessions: {
          find: () => {
            hasNext: () => Promise<boolean>
            next: () => Promise<unknown>
            rewind: () => void
          }
        }
      }
    ).sessions = {
      find: () => {
        let consumed = false
        return {
          hasNext: async () => !consumed,
          next: async () => {
            consumed = true
            return { key: "123/123", value: { token } }
          },
          rewind: () => undefined,
        }
      },
    }
    ;(
      NotificationListener as unknown as {
        socket: {
          emitWithAck: (message: string, data?: unknown) => Promise<boolean>
        }
      }
    ).socket = {
      emitWithAck: async () => {
        calls.push("receipt")
        return false
      },
    }

    await (
      NotificationListener as unknown as {
        makeEffect: (notification: unknown) => Promise<void>
      }
    ).makeEffect(notification)

    assert.deepEqual(calls, ["receipt"])
    assert.deepEqual(notification.received, [])
  })

  it("warns once when ACK timeout support is missing from the socket", async () => {
    const warnings: Array<unknown> = []
    const originalConsoleWarn = console.warn
    console.warn = (...args: Array<unknown>) => {
      warnings.push(args)
    }
    listener.didWarnAboutMissingAckTimeout = false
    ;(
      NotificationListener as unknown as {
        socket: {
          emitWithAck: (message: string, data?: unknown) => Promise<boolean>
        }
      }
    ).socket = {
      emitWithAck: async () => true,
    }

    try {
      await listener.emitWithAck<boolean>("notifications/test")
      await listener.emitWithAck<boolean>("notifications/test")
    } finally {
      console.warn = originalConsoleWarn
    }

    assert.equal(warnings.length, 1)
    assert.match(
      String((warnings[0] as Array<unknown>)[0]),
      /socket timeout\(\) is not available/
    )
  })
})

describe("NotificationListener polling lifecycle", () => {
  it("does not overlap when batch fetch is slower than the polling delay", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    let resolveFetch: (notifications: Array<unknown>) => void = () => undefined
    const starts: Array<number> = []
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      return new Promise((resolve) => {
        resolveFetch = resolve
      })
    }
    listener.makeEffect = async () => undefined
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
    mock.timers.tick(5000)
    await flushPromises()
    mock.timers.tick(5000)
    await flushPromises()

    assert.deepEqual(starts, [5000])

    resolveFetch([])
    await flushPromises()
    mock.timers.tick(4999)
    await flushPromises()
    assert.deepEqual(starts, [5000])

    mock.timers.tick(1)
    await flushPromises()
    assert.deepEqual(starts, [5000, 15000])
  })

  it("does not overlap when notification processing is slower than the polling delay", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    let resolveProcessing: () => void = () => undefined
    const cycleStarts: Array<number> = []
    const processingStarts: Array<number> = []
    listener.getActiveNotifications = async () => {
      cycleStarts.push(Date.now())
      return [{ _id: "notification-1" }]
    }
    listener.makeEffect = async () => {
      processingStarts.push(Date.now())
      await new Promise<void>((resolve) => {
        resolveProcessing = resolve
      })
    }
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
    mock.timers.tick(5000)
    await flushPromises()
    mock.timers.tick(5000)
    await flushPromises()

    assert.deepEqual(cycleStarts, [5000])
    assert.deepEqual(processingStarts, [5000])

    resolveProcessing()
    await flushPromises()
    mock.timers.tick(5000)
    await flushPromises()

    assert.deepEqual(cycleStarts, [5000, 15000])
  })

  it("does not reschedule after stop during an in-flight cycle", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    let resolveFetch: (notifications: Array<unknown>) => void = () => undefined
    const starts: Array<number> = []
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      return new Promise((resolve) => {
        resolveFetch = resolve
      })
    }
    listener.makeEffect = async () => undefined
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
    mock.timers.tick(5000)
    await flushPromises()
    NotificationListener.stop()
    resolveFetch([])
    await flushPromises()
    mock.timers.tick(60000)
    await flushPromises()

    assert.deepEqual(starts, [5000])
  })

  it("does not let an old cycle revive after disconnect and reconnect", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    const resolvers: Array<(notifications: Array<unknown>) => void> = []
    const starts: Array<number> = []
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    }
    listener.makeEffect = async () => undefined
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
    mock.timers.tick(5000)
    await flushPromises()
    await listener.onDisconnect()
    await listener.onConnect()

    resolvers[0]([])
    await flushPromises()
    mock.timers.tick(4999)
    await flushPromises()
    assert.deepEqual(starts, [5000])

    mock.timers.tick(1)
    await flushPromises()
    assert.deepEqual(starts, [5000, 10000])
  })

  it("schedules a fresh cycle after reconnect without waiting for a stale fetch", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    const starts: Array<number> = []
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      return new Promise(() => undefined)
    }
    listener.makeEffect = async () => undefined
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
    mock.timers.tick(5000)
    await flushPromises()
    await listener.onDisconnect()
    await listener.onConnect()

    mock.timers.tick(4999)
    await flushPromises()
    assert.deepEqual(starts, [5000])

    mock.timers.tick(1)
    await flushPromises()
    assert.deepEqual(starts, [5000, 10000])
  })

  it("does not let stale cycle cleanup clear a newer in-flight cycle", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    const resolvers: Array<(notifications: Array<unknown>) => void> = []
    const starts: Array<number> = []
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    }
    listener.makeEffect = async () => undefined
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
    mock.timers.tick(5000)
    await flushPromises()
    await listener.onDisconnect()
    await listener.onConnect()
    mock.timers.tick(5000)
    await flushPromises()

    assert.deepEqual(starts, [5000, 10000])

    resolvers[0]([])
    await flushPromises()
    mock.timers.tick(5000)
    await flushPromises()
    assert.deepEqual(starts, [5000, 10000])

    resolvers[1]([])
    await flushPromises()
    mock.timers.tick(4999)
    await flushPromises()
    assert.deepEqual(starts, [5000, 10000])

    mock.timers.tick(1)
    await flushPromises()
    assert.deepEqual(starts, [5000, 10000, 20000])
  })

  it("continues processing later notifications when one notification throws", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    const processed: Array<string> = []
    const originalConsoleError = console.error
    console.error = () => undefined
    listener.getActiveNotifications = async () => [
      { _id: "notification-1" },
      { _id: "notification-2" },
      { _id: "notification-3" },
    ]
    listener.makeEffect = async (notification: unknown) => {
      const id = (notification as { _id: string })._id
      processed.push(id)
      if (id === "notification-1") {
        throw new Error("bad notification")
      }
    }
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    try {
      listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
      mock.timers.tick(5000)
      await flushPromises()
    } finally {
      console.error = originalConsoleError
    }

    assert.deepEqual(processed, [
      "notification-1",
      "notification-2",
      "notification-3",
    ])
  })

  it("waits before retrying after a batch ACK error", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    const starts: Array<number> = []
    const originalConsoleError = console.error
    console.error = () => undefined
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      if (starts.length === 1) {
        throw new Error("ack timeout")
      }
      return []
    }
    listener.makeEffect = async () => undefined
    const { lifecycleGeneration, connectGeneration } = preparePollingState()

    try {
      listener.scheduleNextPoll(lifecycleGeneration, connectGeneration)
      mock.timers.tick(5000)
      await flushPromises()
      mock.timers.tick(4999)
      await flushPromises()
    } finally {
      console.error = originalConsoleError
    }
    assert.deepEqual(starts, [5000])

    mock.timers.tick(1)
    await flushPromises()
    assert.deepEqual(starts, [5000, 10000])
  })

  it("creates one active loop across repeated start and connect calls", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })

    const sockets: Array<FakeSocket> = []
    const starts: Array<number> = []
    listener.getActiveNotifications = async () => {
      starts.push(Date.now())
      return []
    }
    listener.makeEffect = async () => undefined
    process.env.API_WEBSOCKET_URL = "ws://localhost:3004"

    await NotificationListener.start({} as never, {} as never, {
      pollingDelay: 5000,
      socketFactory: (() => {
        const socket = createFakeSocket()
        sockets.push(socket)
        return socket
      }) as never,
    })
    await NotificationListener.start({} as never, {} as never, {
      pollingDelay: 5000,
      socketFactory: (() => createFakeSocket()) as never,
    })

    sockets[0].emitLocal("connect")
    sockets[0].emitLocal("connect")
    mock.timers.tick(5000)
    await flushPromises()

    assert.equal(sockets.length, 1)
    assert.deepEqual(starts, [5000])
  })

  it("allows start after stop", async () => {
    const sockets: Array<FakeSocket> = []
    process.env.API_WEBSOCKET_URL = "ws://localhost:3004"

    await NotificationListener.start({} as never, {} as never, {
      pollingDelay: 5000,
      socketFactory: (() => {
        const socket = createFakeSocket()
        sockets.push(socket)
        return socket
      }) as never,
    })
    NotificationListener.stop()
    await NotificationListener.start({} as never, {} as never, {
      pollingDelay: 5000,
      socketFactory: (() => {
        const socket = createFakeSocket()
        sockets.push(socket)
        return socket
      }) as never,
    })

    assert.equal(sockets.length, 2)
    assert.equal(sockets[0].disconnected, true)
    assert.equal(sockets[1].disconnected, false)
  })

  it("keeps reconnecting without an attempt limit", async () => {
    // A limit made the bot give up during API restarts, which then needed
    // dom-api's deploy scripts to restart domBot.
    let options: { reconnection?: boolean; reconnectionAttempts?: number } = {}
    process.env.API_WEBSOCKET_URL = "ws://localhost:3004"

    await NotificationListener.start({} as never, {} as never, {
      pollingDelay: 5000,
      socketFactory: ((_url: string, socketOptions: typeof options) => {
        options = socketOptions
        return createFakeSocket()
      }) as never,
    })

    assert.notEqual(options.reconnection, false)
    assert.ok(
      options.reconnectionAttempts === undefined ||
        options.reconnectionAttempts === Infinity
    )
  })

  it("logs an error when the API rejects or drops the bot client", async () => {
    const sockets: Array<FakeSocket> = []
    const errors = mock.method(console, "error", () => undefined)
    const logs = mock.method(console, "log", () => undefined)
    process.env.API_WEBSOCKET_URL = "ws://localhost:3004"

    try {
      await NotificationListener.start({} as never, {} as never, {
        pollingDelay: 5000,
        socketFactory: (() => {
          const socket = createFakeSocket()
          sockets.push(socket)
          return socket
        }) as never,
      })

      sockets[0].emitLocal("disconnect", "transport close")
      await flushPromises()
      assert.equal(errors.mock.callCount(), 0)

      sockets[0].emitLocal("unauthorized", { message: "Unauthorized client" })
      sockets[0].emitLocal("disconnect", "io server disconnect")
      await flushPromises()
      assert.equal(errors.mock.callCount(), 2)
      assert.match(String(errors.mock.calls[0].arguments[0]), /rejected/)
      assert.match(
        String(errors.mock.calls[1].arguments[0]),
        /closed the connection/
      )
    } finally {
      errors.mock.restore()
      logs.mock.restore()
    }
  })

  it("uses POLING_DELAY as the polling delay environment variable", () => {
    process.env.POLING_DELAY = "7000"

    assert.equal(listener.getPollingDelay(), 7000)
  })

  it("ignores the alternate polling delay spelling", () => {
    process.env[ignoredDelayEnv] = "6000"

    assert.equal(listener.getPollingDelay(), 30000)
  })

  it("uses safe delay values for invalid and too-small POLING_DELAY", () => {
    delete process.env[ignoredDelayEnv]
    process.env.POLING_DELAY = "nope"
    assert.equal(listener.getPollingDelay(), 30000)

    process.env.POLING_DELAY = "100"
    assert.equal(listener.getPollingDelay(), 5000)
  })
})

function preparePollingState() {
  NotificationListener.stop()
  listener.isStarted = true
  listener.isConnected = true
  listener.isPolling = false
  listener.pollingDelay = 5000
  listener.lifecycleGeneration += 1
  listener.connectGeneration += 1

  return {
    lifecycleGeneration: listener.lifecycleGeneration,
    connectGeneration: listener.connectGeneration,
  }
}

describe("NotificationListener recipient candidates", () => {
  it("reads sessions once per polling cycle", async () => {
    const tokenPayload = Buffer.from(
      JSON.stringify({ userId: "user-1", roles: ["admin"] })
    ).toString("base64url")
    let findCalls = 0
    const target = NotificationListener as unknown as {
      isPolling: boolean
      cycleCandidates?: unknown
      sessions: unknown
      getRecipientCandidates: () => Promise<Array<{ userId: string }>>
    }
    target.sessions = {
      find: () => {
        findCalls += 1
        let consumed = false
        return {
          hasNext: async () => !consumed,
          next: async () => {
            consumed = true
            return {
              key: "123/123",
              value: { token: `header.${tokenPayload}.signature` },
            }
          },
        }
      },
    }

    target.isPolling = true
    try {
      const first = await target.getRecipientCandidates()
      const second = await target.getRecipientCandidates()

      assert.equal(findCalls, 1)
      assert.equal(second, first)
      assert.equal(first[0].userId, "user-1")
    } finally {
      target.isPolling = false
      delete target.cycleCandidates
    }
  })
})

describe("NotificationListener recipient selection", () => {
  const tokenFor = (userId: string, roles: Array<string>) =>
    `header.${Buffer.from(JSON.stringify({ userId, roles })).toString(
      "base64url"
    )}.signature`

  type Internals = {
    bot: unknown
    sessions: unknown
    socket: unknown
    makeEffect: (notification: unknown) => Promise<void>
    getActiveNotifications: () => Promise<Array<unknown>>
  }
  const target = NotificationListener as unknown as Internals

  function setup(
    sessions: Array<{
      telegramUserId: string
      chatId: string
      token: string
    }>,
    ack: (data: { userId: string }) => boolean
  ) {
    const sent: Array<string> = []
    const receipts: Array<string> = []
    target.bot = {
      api: {
        sendMessage: async (chatId: string) => {
          sent.push(chatId)
          return { message_id: 1 }
        },
      },
    }
    target.sessions = {
      find: () => {
        let index = 0
        return {
          hasNext: async () => index < sessions.length,
          next: async () => {
            const session = sessions[index++]
            return {
              key: `${session.telegramUserId}/${session.chatId}`,
              value: { token: session.token },
            }
          },
        }
      },
    }
    target.socket = {
      emitWithAck: async (_message: string, data: { userId: string }) => {
        receipts.push(data.userId)
        return ack(data)
      },
    }
    return { sent, receipts }
  }

  const notification = (extra: Record<string, unknown>) => ({
    _id: "notification-1",
    type: "message",
    message: "hello",
    messageEntities: [],
    roles: ["admin"],
    recipients: [],
    received: [],
    ...extra,
  })

  it("selects the private session when a group session appears first", async () => {
    const token = tokenFor("user-1", ["admin"])
    const { sent, receipts } = setup(
      [
        { telegramUserId: "101", chatId: "-100500", token },
        { telegramUserId: "101", chatId: "101", token },
      ],
      () => true
    )

    await target.makeEffect(notification({ eligibleUserIds: ["user-1"] }))

    assert.deepEqual(receipts, ["user-1"])
    assert.deepEqual(sent, ["101"])
  })

  it("keeps the private session when a group session appears later", async () => {
    const token = tokenFor("user-1", ["admin"])
    const { sent, receipts } = setup(
      [
        { telegramUserId: "101", chatId: "101", token },
        { telegramUserId: "101", chatId: "-100500", token },
      ],
      () => true
    )

    await target.makeEffect(notification({ eligibleUserIds: ["user-1"] }))

    assert.deepEqual(receipts, ["user-1"])
    assert.deepEqual(sent, ["101"])
  })

  it("omits group-only sessions from the batch and receipt flow", async () => {
    const batchPayloads: Array<unknown> = []
    const { sent, receipts } = setup(
      [
        {
          telegramUserId: "101",
          chatId: "-100500",
          token: tokenFor("user-1", ["admin"]),
        },
      ],
      () => true
    )
    target.socket = {
      emitWithAck: async (message: string, data: unknown) => {
        if (message === "notifications/get-all-batch") {
          batchPayloads.push(data)
          return []
        }
        receipts.push((data as { userId: string }).userId)
        return true
      },
    }

    await target.getActiveNotifications()
    await target.makeEffect(notification({ eligibleUserIds: ["user-1"] }))

    assert.deepEqual(batchPayloads, [{ userIds: [] }])
    assert.deepEqual(receipts, [])
    assert.deepEqual(sent, [])
  })

  it("skips a malformed token without failing valid private candidates", async () => {
    const { sent, receipts } = setup(
      [
        { telegramUserId: "101", chatId: "101", token: "malformed" },
        {
          telegramUserId: "202",
          chatId: "202",
          token: tokenFor("user-2", ["admin"]),
        },
      ],
      () => true
    )

    await target.makeEffect(notification({ eligibleUserIds: ["user-2"] }))

    assert.deepEqual(receipts, ["user-2"])
    assert.deepEqual(sent, ["202"])
  })

  it("deduplicates multiple private candidates for one DOM user", async () => {
    const token = tokenFor("user-1", ["admin"])
    const payloads: Array<unknown> = []
    setup(
      [
        { telegramUserId: "101", chatId: "101", token },
        { telegramUserId: "202", chatId: "202", token },
      ],
      () => true
    )
    target.socket = {
      emitWithAck: async (_message: string, data: unknown) => {
        payloads.push(data)
        return []
      },
    }

    await target.getActiveNotifications()

    assert.deepEqual(payloads, [{ userIds: ["user-1"] }])
  })

  it("uses API eligibility instead of stale token roles", async () => {
    const stale = tokenFor("user-1", ["admin"])
    const current = tokenFor("user-2", ["user"])
    const { sent } = setup(
      [
        { telegramUserId: "101", chatId: "101", token: stale },
        { telegramUserId: "202", chatId: "202", token: current },
      ],
      () => true
    )

    await target.makeEffect(notification({ eligibleUserIds: ["user-2"] }))

    assert.deepEqual(sent, ["202"])
  })

  it("tries the next candidate when the API refuses a receipt", async () => {
    const first = tokenFor("user-1", ["admin"])
    const second = tokenFor("user-2", ["admin"])
    const { sent, receipts } = setup(
      [
        { telegramUserId: "101", chatId: "101", token: first },
        { telegramUserId: "202", chatId: "202", token: second },
      ],
      (data) => data.userId === "user-2"
    )

    await target.makeEffect(
      notification({ eligibleUserIds: ["user-1", "user-2"] })
    )

    assert.deepEqual(receipts, ["user-1", "user-2"])
    assert.deepEqual(sent, ["202"])
  })

  it("sends nothing when the API lists no eligible users", async () => {
    const { sent, receipts } = setup(
      [
        {
          telegramUserId: "101",
          chatId: "101",
          token: tokenFor("user-1", ["admin"]),
        },
      ],
      () => true
    )

    await target.makeEffect(notification({ eligibleUserIds: [] }))
    await target.makeEffect(notification({}))

    assert.deepEqual(receipts, [])
    assert.deepEqual(sent, [])
  })

  it("reads sessions once per polling cycle, even when receipts are refused", async () => {
    let findCalls = 0
    setup(
      [
        {
          telegramUserId: "101",
          chatId: "101",
          token: tokenFor("user-1", []),
        },
        {
          telegramUserId: "202",
          chatId: "202",
          token: tokenFor("user-2", []),
        },
      ],
      (data) => data.userId === "user-2"
    )
    const sessions = target.sessions as { find: () => unknown }
    const find = sessions.find
    target.sessions = {
      find: () => {
        findCalls += 1
        return find()
      },
    }
    const polling = NotificationListener as unknown as {
      isPolling: boolean
      cycleCandidates?: unknown
    }

    polling.isPolling = true
    try {
      await target.makeEffect(
        notification({ eligibleUserIds: ["user-1", "user-2"] })
      )
      await target.makeEffect(notification({ eligibleUserIds: ["user-1"] }))
    } finally {
      polling.isPolling = false
      delete polling.cycleCandidates
    }

    assert.equal(findCalls, 1)
  })

  it("sends its session user ids with the batch request", async () => {
    const payloads: Array<unknown> = []
    setup(
      [
        {
          telegramUserId: "101",
          chatId: "101",
          token: tokenFor("user-1", []),
        },
      ],
      () => true
    )
    target.socket = {
      emitWithAck: async (_message: string, data: unknown) => {
        payloads.push(data)
        return []
      },
    }

    await target.getActiveNotifications()

    assert.deepEqual(payloads, [{ userIds: ["user-1"] }])
  })
})

function createFakeSocket(): FakeSocket {
  const socketHandlers = new Map<
    string,
    Array<(...args: Array<unknown>) => void>
  >()
  const managerHandlers = new Map<
    string,
    Array<(...args: Array<unknown>) => void>
  >()

  return {
    io: createHandlerRegistry(managerHandlers),
    ...createHandlerRegistry(socketHandlers),
    disconnected: false,
    disconnect() {
      this.disconnected = true
    },
  }
}

function createHandlerRegistry(
  handlers: Map<string, Array<(...args: Array<unknown>) => void>>
) {
  return {
    on(event: string, handler: (...args: Array<unknown>) => void) {
      handlers.set(event, [...(handlers.get(event) || []), handler])
    },
    off(event: string, handler: (...args: Array<unknown>) => void) {
      handlers.set(
        event,
        (handlers.get(event) || []).filter((item) => item !== handler)
      )
    },
    emitLocal(event: string, ...args: Array<unknown>) {
      for (const handler of handlers.get(event) || []) {
        handler(...args)
      }
    },
  }
}

function restoreEnv(key: keyof typeof originalEnv, value?: string) {
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
}

it("negotiates reminders independently and preserves primary delivery when a reminder backlog is unsupported", async (t) => {
  const generations = preparePollingState()
  const target = NotificationListener as unknown as {
    onInited(payload?: { capabilities?: string[] }): Promise<void>
    runPollingCycle(lifecycle: number, connection: number): Promise<void>
    reminderPoll: { run: () => Promise<void> }
    assignmentPoll: { run: () => Promise<void> }
  }
  const order: string[] = []
  listener.getActiveNotifications = async () => [{}]
  listener.makeEffect = async () => {
    order.push("ordinary")
  }
  target.assignmentPoll = {
    run: async () => {
      order.push("assignment")
    },
  }
  target.reminderPoll = {
    run: async () => {
      order.push("200 reminder reports")
    },
  }
  t.mock.method(console, "log", () => undefined)
  await target.onInited({ capabilities: ["application-assignments-v1"] })
  await target.runPollingCycle(
    generations.lifecycleGeneration,
    generations.connectGeneration
  )
  assert.deepEqual(order, ["ordinary", "assignment"])
  order.length = 0
  await target.onInited({ capabilities: ["therapy-reminders-v1"] })
  await target.runPollingCycle(
    generations.lifecycleGeneration,
    generations.connectGeneration
  )
  assert.deepEqual(order, ["ordinary", "200 reminder reports"])
  order.length = 0
  await target.onInited({ capabilities: [] })
  await target.runPollingCycle(
    generations.lifecycleGeneration,
    generations.connectGeneration
  )
  assert.deepEqual(order, ["ordinary"])
})
