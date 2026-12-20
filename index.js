// ============================================
// Телеграм-бот для Cloudflare Workers (JavaScript)
// ============================================
// Бот с 10 уровнями админки, командами модерации и выдачей прав.
// Все комментарии на русском.
//
// Как работает:
// 1. Telegram присылает вебхук (POST) на адрес воркера.
// 2. Бот проверяет,是谁 отправил команду, и его уровень админки.
// 3. Админы из кода (ADMIN_LEVELS) имеют права во ВСЕХ чатах.
// 4. Админы конкретного чата (выданные через /выдатьадмин) имеют права
//    ТОЛЬКО в том чате, где была введена команда.
//
// Требования к наказаниям:
// - Вторая строка сообщения — всегда причина.
// - Команды работают с префиксом /, $ или без префикса.
// - Цель можно указать через @id, числовой ID или ответом на сообщение.
//
// ============================================

// Токен бота от @BotFather.
// Лучше хранить как секрет Cloudflare: wrangler secret put BOT_TOKEN
const BOT_TOKEN = 'ВАШ_ТОКЕН_БОТА';

// Путь вебхука. Полный адрес: https://<воркер>.workers.dev/telegram-webhook
const WEBHOOK_PATH = '/telegram-webhook';

// ============================================
// ЖЁСТКО ЗАДАННЫЕ АДМИНЫ (из кода)
// ============================================
// Запишите сюда свои Telegram ID и уровень (1-10).
// Уровни: 8 — мут/варн, 9 — кик, 10 — бан.
// Как узнать ID: @userinfobot или @getmyid_bot
const ADMIN_LEVELS = {
  '5470857541': 10, //! Это мой ТГ-ид 5470857541
};

// ============================================
// АДМИНЫ ТОЛЬКО ДЛЯ КОНКРЕТНОГО ЧАТА (хранятся в KV)
// ============================================
// Выдаются командой /выдатьадмин. Действуют только в том чате,
// где была введена команда.
// Хранятся в tempAdminsKV — не пропадают после деплоя.
// Ключ в KV: "chatId:userId", значение: строка с уровнем (1-10)

// ============================================
// ПРЕДУПРЕЖДЕНИЯ ПО ЧАТАМ
// ============================================
// Ключ: "chatId:userId", значение: количество варнов (1, 2, 3...)
const chatWarns = new Map();

// ============================================
// KV ХЕЛПЕРЫ ДЛЯ ЧАТОВЫХ АДМИНОВ
// ============================================
// Ключ в KV: "chatId:userId", значение: строка с уровнем (1-10)
// Хранится в tempAdminsKV — не пропадает после деплоя.
async function getChatAdminLevel(env, chatId, userId) {
  if (!env || !env.TEMP_ADMINS_KV) return undefined;
  const key = `${chatId}:${userId}`;
  const value = await env.TEMP_ADMINS_KV.get(key);
  if (value === null) return undefined;
  return parseInt(value, 10);
}

async function setChatAdminLevel(env, chatId, userId, level) {
  if (!env || !env.TEMP_ADMINS_KV) return false;
  const key = `${chatId}:${userId}`;
  await env.TEMP_ADMINS_KV.put(key, String(level));
  return true;
}

async function deleteChatAdmin(env, chatId, userId) {
  if (!env || !env.TEMP_ADMINS_KV) return false;
  const key = `${chatId}:${userId}`;
  await env.TEMP_ADMINS_KV.delete(key);
  return true;
}

// ============================================
// ПРОВЕРКА ПРАВ АДМИНА
// ============================================
// isGlobalAdmin — проверяет только жёстко заданных админов из кода.
// Если minLevel не передан — просто проверяет, что пользователь есть в ADMIN_LEVELS.
function isGlobalAdmin(userId, minLevel) {
  const level = ADMIN_LEVELS[String(userId)];
  if (level === undefined) return false;
  if (minLevel === undefined) return true;
  return level >= minLevel;
}

// isAdmin — проверяет глобальных админов И админов из KV (конкретного чата).
// async, так как читает из KV.
async function isAdmin(userId, chatId, minLevel, env) {
  // 1. Глобальный админ из кода (права во всех чатах, не dépendет от KV)
  if (isGlobalAdmin(userId, minLevel)) return true;

  // 2. Админ конкретного чата (из KV, выданный через /выдатьадмин)
  const chatLevel = await getChatAdminLevel(env, chatId, userId);
  return chatLevel !== undefined && chatLevel >= minLevel;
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
  const withoutPrefix = cleaned.replace(/^[\/\$]/, '').trim();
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

// Извлекает уровень админки из текста (цифра 1-10) для команды /выдатьадмин.
function extractLevel(text) {
  const match = text.match(/\b([1-9]|10)\b/);
  if (match) return parseInt(match[1], 10);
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
// КОМАНДЫ МОДЕРАЦИИ (бан, кик, мут, варн)
// ============================================

// Команда: Бан (только 10 уровень)
// Формат:
//   бан @id [дни]
//   причина (вторая строка)
async function handleBan(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 10, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /бан доступна с 10 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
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
    // Telegram API ожидает unix-время (секунды)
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
async function handleKick(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 9, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /кик доступна с 9 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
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
async function handleMute(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 8, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /мут доступна с 8 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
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
// Система предупреждений (считается отдельно для каждого чата):
//   1 варн   = мут на 5 минут
//   2 варна  = мут на 30 минут
//   3 варна  = мут на 5 дней
async function handleWarn(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 8, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /варн доступна с 8 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const warnKey = `${chatId}:${target.id}`;
  const currentWarns = (chatWarns.get(warnKey) || 0) + 1;
  chatWarns.set(warnKey, currentWarns);

  let muteMinutes;
  if (currentWarns === 1) muteMinutes = 5;
  else if (currentWarns === 2) muteMinutes = 30;
  else muteMinutes = 5 * 24 * 60; // 5 дней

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
// КОМАНДЫ СНЯТИЯ НАКАЗАНИЙ И ВЫДАЧИ АДМИНКИ
// ============================================

// Команда: Разбан (снятие бан) — 10 уровень
// Формат:
//   разбан @id
//   причина (вторая строка, опционально)
async function handleUnban(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 10, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /разбан доступна с 10 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const result = await telegramApi('unbanChatMember', {
    chat_id: chatId,
    user_id: target.id,
  });

  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при разбане: ${result.description || 'неизвестная ошибка'}`);
  }

  await sendMessage(
    chatId,
    `✅ Бан снят с пользователя\n<b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Команда: Размут (снятие мута) — 8 уровень
// Формат:
//   размут @id
//   причина (вторая строка, опционально)
async function handleUnmute(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 8, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /размут доступна с 8 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  // Возвращаем все права на отправку сообщений
  const result = await telegramApi('restrictChatMember', {
    chat_id: chatId,
    user_id: target.id,
    permissions: {
      can_send_messages: true,
      can_send_media_messages: true,
      can_send_polls: true,
      can_send_other_messages: true,
      can_add_web_page_previews: true,
      can_change_info: true,
      can_invite_users: true,
      can_pin_messages: true,
    },
  });

  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при размуте: ${result.description || 'неизвестная ошибка'}`);
  }

  await sendMessage(
    chatId,
    `🔊 Мут снят с пользователя\n<b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Команда: Снять варн — 8 уровень
// Формат:
//   снятьварн @id
//   причина (вторая строка, опционально)
async function handleUnwarn(message, senderId, chatId, env) {
  if (!(await isAdmin(senderId, chatId, 8, env))) {
    return sendMessage(chatId, `❌ Недостаточно прав. Команда /снятьварн доступна с 8 уровня админки.\nВаш ID: ${senderId || 'неизвестен'}`);
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const warnKey = `${chatId}:${target.id}`;
  const currentWarns = chatWarns.get(warnKey) || 0;
  chatWarns.set(warnKey, Math.max(0, currentWarns - 1));

  await sendMessage(
    chatId,
    `✅ Варн снят с пользователя (осталось варнов: ${Math.max(0, currentWarns - 1)})\n<b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Команда: Выдать админку в текущем чате — только админы из кода (ADMIN_LEVELS)
// Формат:
//   выдачаадмин @id 8
//   или ответ на сообщение + выдачаадмин 8
// Права выдаются ТОЛЬКО в том чате, где введена команда.
async function handleGrantAdmin(message, senderId, chatId, env) {
  // Только жёстко заданные админы из кода могут выдавать права
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(chatId, `❌ Только администраторы из кода (ADMIN_LEVELS) могут выдавать права.\nВаш ID: ${senderId || 'неизвестен'}\nADMIN_LEVELS: ${JSON.stringify(ADMIN_LEVELS)}`);
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const level = extractLevel(parsed.firstLine);
  if (!level || level < 1 || level > 10) {
    return sendMessage(chatId, '❌ Укажите уровень админки от 1 до 10 (например: выдачаадмин @id 8).');
  }

  const saved = await setChatAdminLevel(env, chatId, target.id, level);

  if (!saved) {
    return sendMessage(
      chatId,
      `❌ Не удалось сохранить админ-права в базе данных (KV не привязан к воркеру).\nОбратитесь к владельцу бота, чтобы привязать tempAdminsKV.\nВаш ID: ${target.id}, уровень: ${level}`,
      message.message_id
    );
  }

  await sendMessage(
    chatId,
    `✅ Пользователю выдан ${level} уровень админки в этом чате.\n<b>Причина:</b> ${extractReason(parsed.lines)}`,
    message.message_id
  );
}

// Команда: Забрать админку в текущем чате — только админы из кода (ADMIN_LEVELS)
// Формат:
//   забратьадмин @id
async function handleRevokeAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(chatId, `❌ Только администраторы из кода (ADMIN_LEVELS) могут забирать права.\nВаш ID: ${senderId || 'неизвестен'}\nADMIN_LEVELS: ${JSON.stringify(ADMIN_LEVELS)}`);
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  const hadAdmin = await getChatAdminLevel(env, chatId, target.id) !== undefined;
  const deleted = await deleteChatAdmin(env, chatId, target.id);

  if (!deleted) {
    return sendMessage(
      chatId,
      `❌ Не удалось удалить админ-прав из базы данных (KV не привязан к воркеру).\nОбратитесь к владельцу бота, чтобы привязать tempAdminsKV.`,
      message.message_id
    );
  }

  if (hadAdmin) {
    await sendMessage(
      chatId,
      `✅ Админ rights удалены у пользователя в этом чате.\n<b>Причина:</b> ${extractReason(parsed.lines)}`,
      message.message_id
    );
  } else {
    await sendMessage(chatId, 'ℹ️ У пользователя не было админ-прав в этом чате.');
  }
}
// ============================================
// ОБРАБОТЧИК ВХОДЯЩИХ СООБЩЕНИЙ
// ============================================
async function processMessage(message, env) {
  if (!message || !message.text) return;

  const parsed = parseCommand(message.text);
  if (!parsed) return;

  const senderId = message.from && message.from.id;
  const chatId = message.chat && message.chat.id;

  switch (parsed.cmd) {
    case 'бан':
      await handleBan(message, senderId, chatId, env);
      break;
    case 'кик':
      await handleKick(message, senderId, chatId, env);
      break;
    case 'мут':
      await handleMute(message, senderId, chatId, env);
      break;
    case 'варн':
      await handleWarn(message, senderId, chatId, env);
      break;
    case 'разбан':
      await handleUnban(message, senderId, chatId, env);
      break;
    case 'размут':
      await handleUnmute(message, senderId, chatId, env);
      break;
    case 'снятьварн':
    case 'снять_варн':
      await handleUnwarn(message, senderId, chatId, env);
      break;
    case 'выдатьадмин':
    case 'выдать_админ':
    case 'дадатьадмин': // опечатка, но на всякий случай
      await handleGrantAdmin(message, senderId, chatId, env);
      break;
    case 'забратьадмин':
    case 'забрать_админ':
      await handleRevokeAdmin(message, senderId, chatId, env);
      break;
    case 'помощь':
    case 'help':
      await sendMessage(chatId, `
<b>Бот модерации (Cloudflare Workers)</b>

Команды наказания (вторая строка — причина):
/бан @id [дни] — бан (10 уровень)
/кик @id — кик (9 уровень)
/мут @id [минуты] — мут (8 уровень)
/варн @id — предупреждение (8 уровень)

Система варнов (в каждом чате отдельно):
1 варн = мут 5 минут
2 варна = мут 30 минут
3 варна = мут 5 дней

Снятие наказаний:
/разбан @id — снять бан (10 уровень)
/размут @id — снять мут (8 уровень)
/снятьварн @id — убрать 1 варн (8 уровень)

Выдача админки (только в этом чате, только админы из кода):
/выдатьадмин @id 8 — выдать уровень (1–10)
/забратьадмин @id — забрать права

Примеры:
/бан 123456789 7
Спам в чате

/выдатьадмин 987654321 8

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
    // Если токен передан через секреты/переменные окружения Cloudflare, используем его.
    if (env && env.BOT_TOKEN) {
      globalThis.BOT_TOKEN = env.BOT_TOKEN;
    }

    const url = new URL(request.url);

    // GET-запрос — проверка, что воркер живой.
    if (request.method === 'GET') {
      return new Response('Telegram бот работает. Используйте POST на /telegram-webhook для вебхука.', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    // Обработка POST-запроса от Telegram (вебхук).
    if (request.method === 'POST' && url.pathname === WEBHOOK_PATH) {
      try {
        const update = await request.json();

        // Поддерживаем обычное сообщение.
        if (update.message) {
          await processMessage(update.message, env);
        }
        // При необходимости можно добавить обработку edited_message, channel_post и т.д.

        return new Response('OK', { status: 200 });
      } catch (err) {
        console.error('Ошибка обработки вебхука:', err);
        return new Response('Internal Server Error', { status: 500 });
      }
    }

    return new Response('Not Found', { status: 404 });
  },
};