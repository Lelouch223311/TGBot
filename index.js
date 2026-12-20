// ============================================
// Телеграм-бот для Cloudflare Workers (JavaScript)
// ============================================
// Этот бот принимает вебхуки от Telegram и обрабатывает команды модерации:
// бан, кик, мут, варн (с 8 по 10 уровень админки).
// Все комментарии на русском, чтобы было понятно, что где и как.
//
// Как работает:
// 1. Telegram отправляет POST-запрос на адрес вашего воркера (вебхук).
// 2. Воркер разбирает текст сообщения, проверяет уровень админа отправителя
//    и выполняет соответствующее действие через Telegram Bot API.
// 3. Для наказаний всегда требуется вторая строка — причина.
//
// Требования:
// - Уровень 8: мут, варн
// - Уровень 9: кик
// - Уровень 10: бан
// ============================================

// Токен бота от @BotFather.
// Если вы планируете использовать секреты Cloudflare, строку ниже можно оставить,
// а реальный токен задать командой: wrangler secret put BOT_TOKEN
const BOT_TOKEN = 'ВАШ_ТОКЕН_БОТА';

// Путь, по которому Telegram будет присылать обновления (вебхук).
// Полный адрес будет выглядеть как: https://<ваш-воркер>.workers.dev/telegram-webhook
const WEBHOOK_PATH = '/telegram-webhook';

// ============================================
// УРОВНИ АДМИНКИ (1 — 10)
// ============================================
// Запишите сюда ID пользователей Telegram и их уровень администратора.
// Как узнать ID: напишите боту @userinfobot или перешлите сообщение в @getmyid_bot.
//
// Уровни:
// 8 — может мутить и выражать предупреждения
// 9 — может кикать
// 10 — может банить
const ADMIN_LEVELS = {
  // Пример: '123456789': 10,
  // Замените на реальные ID администраторов.
  '5470857541' : 10,
};

// ============================================
// ХРАНИЛИЩЕ ПРЕДУПРЕЖДЕНИЙ (в памяти)
// ============================================
// Внимание: при перезапуске или передеплое воркера данные сбросятся.
// Для постоянного хранения привяжите KV пространство имён в wrangler.toml.
const userWarns = new Map(); // ключ: userId (строка), значение: количество варнов

// ============================================
// ПРОВЕРКА ПРАВ АДМИНА
// ============================================
// minLevel — минимальный уровень, необходимый для выполнения команды.
function isAdmin(userId, minLevel) {
  const level = ADMIN_LEVELS[String(userId)];
  return level !== undefined && level >= minLevel;
}

// ============================================
// ЗАПРОСЫ К TELEGRAM BOT API
// ============================================
async function telegramApi(method, body = {}) {
  const url = `https://api.telegram.org/bot${globalThis.BOT_TOKEN}/${method}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function sendMessage(chatId, text, replyToMessageId = null) {
  return telegramApi('sendMessage', {
    chat_id: chatId,
    text: text,
    parse_mode: 'HTML',
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
  });
}
// ============================================
// РАЗБОР СООБЩЕНИЙ И КОМАНД
// ============================================

// Превращает текст в структуру команды.
// Поддерживает префиксы: /, $, или без префикса.
// Пример: "/бан @id 7\nНарушение правил" ->
//   { cmd: 'бан', firstLine: 'бан @id 7', lines: ['бан @id 7', 'Нарушение правил'] }
function parseCommand(text) {
  if (!text) return null;
  const cleaned = text.trim();
  // Убираем один символ префикса в начале, если он есть (/ или $)
  const withoutPrefix = cleaned.replace(/^[\/\\$]/, '').trim();
  const lines = withoutPrefix.split('\n');
  const firstLine = lines[0];
  const cmdMatch = firstLine.match(/^([а-яёa-z]+)/i);
  if (!cmdMatch) return null;

  return {
    cmd: cmdMatch[1].toLowerCase(),
    firstLine: firstLine,
    lines: lines,
  };
}

// Находит целевого пользователя:
// 1. Если сообщение — ответ на чужое сообщение, берём автора того сообщения.
// 2. Иначе ищем в тексте числовой ID или @username.
//    Важно: для бан/мут/кик Telegram API требует числовой user_id,
//    поэтому @username без ответа не сработает — просим ответить на сообщение.
function resolveTarget(message) {
  if (message.reply_to_message && message.reply_to_message.from) {
    return message.reply_to_message.from;
  }

  const text = message.text || '';
  // Ищем числовой ID (5 и более цифр)
  const idMatch = text.match(/\b(\d{5,})\b/);
  if (idMatch) {
    return { id: parseInt(idMatch[1], 10), username: null };
  }

  // Ищем @username
  const usernameMatch = text.match(/@([\w_]+)/);
  if (usernameMatch) {
    return { id: null, username: usernameMatch[1] };
  }

  return null;
}

// Извлекает количество дней из первой строки (например "бан @id 7" или "бан 7д").
function extractDays(text) {
  const match = text.match(/(\d+)\s*д/gi);
  if (match) return parseInt(match[1], 10);
  const numMatch = text.match(/\b(\d{1,3})\b/);
  if (numMatch) return parseInt(numMatch[1], 10);
  return null;
}

// Извлекает количество минут из первой строки для команды мут (например "мут @id 10").
function extractMinutes(text) {
  const match = text.match(/(\d+)\s*мин/gi);
  if (match) return parseInt(match[1], 10);
  const numMatch = text.match(/\b(\d{1,4})\b/);
  if (numMatch) return parseInt(numMatch[1], 10);
  return null;
}

// Извлекает причину: вторая строка и всё, что после неё.
function extractReason(lines) {
  if (lines.length > 1) {
    return lines.slice(1).join('\n').trim();
  }
  return 'Причина не указана';
}
// ============================================
// КОМАНДЫ МОДЕРАЦИИ
// ============================================

// Команда: Бан (только 10 уровень)
// Формат:
//   бан @id [дни]
//   причина (вторая строка)
async function handleBan(message, senderId, chatId) {
  if (!isAdmin(senderId, 10)) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /бан доступна с 10 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const days = extractDays(parsed.firstLine);
  let untilDate = null;
  if (days) {
    untilDate = Math.floor(Date.now() / 1000) + days * 24 * 60 * 60;
  }

  const result = await telegramApi('banChatMember', {
    chat_id: chatId,
    user_id: target.id,
    ...(untilDate ? { until_date: untilDate } : {}),
  });

  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при бане: ${result.description || 'неизвестная ошибка'}`);
  }

  const dayText = days ? ` на ${days} дн.` : '';
  await sendMessage(
    chatId,
    `🔨 Пользователь забанен${dayText}\n<b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Команда: Кик (9 уровень и выше)
// Формат:
//   кик @id
//   причина (вторая строка)
async function handleKick(message, senderId, chatId) {
  if (!isAdmin(senderId, 9)) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /кик доступна с 9 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  // В Telegram Bot API нет отдельного метода "кик",
  // поэтому делаем бан и тут же разбан — пользователь вылетает из чата.
  let result = await telegramApi('banChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при кике: ${result.description || 'неизвестная ошибка'}`);
  }

  await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });

  await sendMessage(
    chatId,
    `👢 Пользователь кикнут.\n<b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Команда: Мут (8 уровень и выше)
// Формат:
//   мут @id [минуты]
//   причина (вторая строка)
async function handleMute(message, senderId, chatId) {
  if (!isAdmin(senderId, 8)) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /мут доступна с 8 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const minutes = extractMinutes(parsed.firstLine);
  let untilDate = null;
  if (minutes) {
    untilDate = Math.floor(Date.now() / 1000) + minutes * 60;
  }

  const result = await telegramApi('restrictChatMember', {
    chat_id: chatId,
    user_id: target.id,
    permissions: {
      can_send_messages: false,
      can_send_media_messages: false,
      can_send_polls: false,
      can_send_other_messages: false,
      can_add_web_page_previews: false,
      can_change_info: false,
      can_invite_users: false,
      can_pin_messages: false,
    },
    ...(untilDate ? { until_date: untilDate } : {}),
  });

  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при муте: ${result.description || 'неизвестная ошибка'}`);
  }

  const timeText = minutes ? ` на ${minutes} мин.` : ' навсегда';
  await sendMessage(
    chatId,
    `🔇 Пользователь замьючен${timeText}\n<b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Команда: Варн (8 уровень и выше)
// Формат:
//   варн @id
//   причина (вторая строка)
// Система предупреждений:
//   1 варн   = мут на 5 минут
//   2 варна  = мут на 30 минут
//   3 варна  = мут на 5 дней
async function handleWarn(message, senderId, chatId) {
  if (!isAdmin(senderId, 8)) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /варн доступна с 8 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const userIdStr = String(target.id);
  const currentWarns = (userWarns.get(userIdStr) || 0) + 1;
  userWarns.set(userIdStr, currentWarns);

  let muteMinutes;
  if (currentWarns === 1) muteMinutes = 5;
  else if (currentWarns === 2) muteMinutes = 30;
  else muteMinutes = 5 * 24 * 60;

  const untilDate = Math.floor(Date.now() / 1000) + muteMinutes * 60;

  const result = await telegramApi('restrictChatMember', {
    chat_id: chatId,
    user_id: target.id,
    permissions: {
      can_send_messages: false,
      can_send_media_messages: false,
      can_send_polls: false,
      can_send_other_messages: false,
      can_add_web_page_previews: false,
      can_change_info: false,
      can_invite_users: false,
      can_pin_messages: false,
    },
    until_date: untilDate,
  });

  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при выдаче варна: ${result.description || 'неизвестная ошибка'}`);
  }

  await sendMessage(
    chatId,
    `⚠️ Предупреждение ${currentWarns}/3 выдано\n<b>Причина:</b> ${reason}\nМут на ${muteMinutes} минут${currentWarns >= 3 ? ' (5 дней)' : ''}`,
    message.message_id
  );
}
// ============================================
// ОБРАБОТЧИК ВХОДЯЩИХ СООБЩЕНИЙ
// ============================================
async function processMessage(message) {
  if (!message || !message.text) return;

  const parsed = parseCommand(message.text);
  if (!parsed) return;

  const senderId = message.from && message.from.id;
  const chatId = message.chat && message.chat.id;

  switch (parsed.cmd) {
    case 'бан':
      await handleBan(message, senderId, chatId);
      break;
    case 'кик':
      await handleKick(message, senderId, chatId);
      break;
    case 'мут':
      await handleMute(message, senderId, chatId);
      break;
    case 'варн':
      await handleWarn(message, senderId, chatId);
      break;
    case 'помощь':
    case 'help':
      await sendMessage(chatId, `
<b>Бот модерации (Cloudflare Workers)</b>
Команды (нужны права админа 8–10 уровня):
/бан @id [дни] + новая строка: причина — забанить
/кик @id + новая строка: причина — кикнуть
/мут @id [минуты] + новая строка: причина — замьютить
/варн @id + новая строка: причина — предупреждение

Система варнов:
1 варн = мут 5 минут
2 варна = мут 30 минут
3 варна = мут 5 дней

Команды можно писать с префиксом /, $ или без него,
а также отвечать на сообщение пользователя, чтобы выбрать цель.
      `);
      break;
    default:
      break;
  }
}

// ============================================
// ОБРАБОТЧИК ВЕБХУКА (Cloudflare Workers)
// ============================================
export default {
  async fetch(request, env, ctx) {
    if (env && env.BOT_TOKEN) {
      globalThis.BOT_TOKEN = env.BOT_TOKEN;
    }

    const url = new URL(request.url);

    if (request.method === 'GET') {
      return new Response('Telegram бот работает. Используйте POST на /telegram-webhook для вебхука.', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    if (request.method === 'POST' && url.pathname === WEBHOOK_PATH) {
      try {
        const update = await request.json();

        if (update.message) {
          await processMessage(update.message);
        }

        return new Response('OK', { status: 200 });
      } catch (err) {
        console.error('Ошибка обработки вебхука:', err);
        return new Response('Internal Server Error', { status: 500 });
      }
    }

    return new Response('Not Found', { status: 404 });
  },
};


