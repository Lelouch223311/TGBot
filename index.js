// ============================================
// Телеграм-бот для Cloudflare Workers (JavaScript)
// ============================================
// Бот с уровнем админки, командами модерации,
// системой разрешений, иммунитетом и уведомлениями.
//
// Как работает:
// 1. Telegram присылает вебхук (POST) на адрес воркера.
// 2. Бот проверяет отправителя и его права.
// 3. Админы из кода (ADMIN_LEVELS) имеют права во ВСЕХ чатах.
// 4. Админы конкретного чата (KV) — только в своём чате.
// 5. Обычные пользователи могут получать права на команды
//    через систему разрешений (даватьправо / забратьправо).
//
// Требования:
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
// KV ХЕЛПЕРЫ
// ============================================
// Ключи:
//   chatAdmin:{chatId}:{userId}  -> строка уровня (1-10)
//   perm:{chatId}:{userId}       -> JSON массив разрешённых команд
//   immune:{chatId}:{userId}     -> "1" (полный иммунитет)
//   mute:expire:{chatId}:{userId}-> unix timestamp окончания мута
//   ban:expire:{chatId}:{userId} -> unix timestamp окончания бана

async function kvGet(env, key) {
  if (!env || !env.tempAdminsKV) return null;
  return env.tempAdminsKV.get(key);
}

async function kvPut(env, key, value) {
  if (!env || !env.tempAdminsKV) return false;
  await env.tempAdminsKV.put(key, value);
  return true;
}

async function kvDelete(env, key) {
  if (!env || !env.tempAdminsKV) return false;
  await env.tempAdminsKV.delete(key);
  return true;
}

async function kvListKeys(env, prefix) {
  if (!env || !env.tempAdminsKV) return [];
  const list = await env.tempAdminsKV.list({ prefix });
  return list.keys.map(k => k.name);
}

// ============================================
// АДМИНЫ И ПРАВА
// ============================================

function isGlobalAdmin(userId) {
  const level = ADMIN_LEVELS[String(userId)];
  return level !== undefined;
}

function getGlobalAdminLevel(userId) {
  return ADMIN_LEVELS[String(userId)];
}

async function getChatAdminLevel(env, chatId, userId) {
  if (isGlobalAdmin(userId)) return 999; // глобальный админ — выше всех
  const value = await kvGet(env, `chatAdmin:${chatId}:${userId}`);
  return value !== null ? parseInt(value, 10) : undefined;
}

async function setChatAdminLevel(env, chatId, userId, level) {
  return kvPut(env, `chatAdmin:${chatId}:${userId}`, String(level));
}

async function deleteChatAdmin(env, chatId, userId) {
  return kvDelete(env, `chatAdmin:${chatId}:${userId}`);
}

// ============================================
// СИСТЕМА РАЗРЕШЕНИЙ НА КОМАНДЫ
// ============================================

async function getUserPermissions(env, chatId, userId) {
  const value = await kvGet(env, `perm:${chatId}:${userId}`);
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function setUserPermission(env, chatId, userId, command, grant = true) {
  const current = await getUserPermissions(env, chatId, userId) || [];
  if (grant) {
    if (!current.includes(command)) current.push(command);
  } else {
    const idx = current.indexOf(command);
    if (idx !== -1) current.splice(idx, 1);
  }
  return kvPut(env, `perm:${chatId}:${userId}`, JSON.stringify(current));
}

async function clearUserPermissions(env, chatId, userId) {
  return kvDelete(env, `perm:${chatId}:${userId}`);
}

// Минимальные уровни админки для команд
const COMMAND_MIN_LEVEL = {
  бан: 10,
  кик: 9,
  мут: 8,
  варн: 8,
  разбан: 10,
  размут: 8,
  снятьварн: 8,
  снятьварны: 8,
};

// Может ли пользователь использовать команду?
async function canUseCommand(userId, chatId, cmd, env) {
  // 1. Глобальные админы из кода — всё
  if (isGlobalAdmin(userId)) return true;

  // 2. Админ чата с достаточным уровнем
  const level = await getChatAdminLevel(env, chatId, userId);
  if (level !== undefined) {
    const required = COMMAND_MIN_LEVEL[cmd];
    if (required !== undefined && level >= required) return true;
  }

  // 3. Явное разрешение на команду
  const perms = await getUserPermissions(env, chatId, userId);
  if (perms && perms.includes(cmd)) return true;

  return false;
}

// ============================================
// СИСТЕМА ИММУНИТЕТА
// ============================================

async function hasImmunity(env, chatId, userId) {
  if (isGlobalAdmin(userId)) return true;
  const value = await kvGet(env, `immune:${chatId}:${userId}`);
  return value !== null;
}

async function grantImmunity(env, chatId, userId) {
  return kvPut(env, `immune:${chatId}:${userId}`, '1');
}

async function revokeImmunity(env, chatId, userId) {
  return kvDelete(env, `immune:${chatId}:${userId}`);
}

// ============================================
// ПРЕДУПРЕЖДЕНИЯ ПО ЧАТАМ (в памяти)
// ============================================
// Ключ: "chatId:userId", значение: количество варнов
const chatWarns = new Map();

// ============================================
// ДЛИТЕЛЬНОСТЬ
// ============================================

// Парсит строку вида "10 минут", "2 часа", "7 дней", "1 месяцев", "1 лет" и возвращает секунды
function parseDuration(text) {
  if (!text) return null;
  const lower = text.toLowerCase();

  const patterns = [
    [/(\d+)\s*(секунд|секунды|секунду|сек|с)\b/i, 1],
    [/(\d+)\s*(минут|минуты|минуту|мин|м)\b/i, 60],
    [/(\d+)\s*(час|часа|часов|ч)\b/i, 3600],
    [/(\d+)\s*(день|дня|дней|д)\b/i, 86400],
    [/(\d+)\s*(месяц|месяца|месяцев)\b/i, 86400 * 30],
    [/(\d+)\s*(год|года|лет|г)\b/i, 86400 * 365],
  ];

  for (const [regex, multiplier] of patterns) {
    const match = lower.match(regex);
    if (match) return parseInt(match[1], 10) * multiplier;
  }
  return null;
}

// Форматирует секунды в человекопонятный вид
function formatDuration(seconds) {
  if (!seconds) return 'навсегда';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts = [];
  if (days > 0) parts.push(`${days} дн.`);
  if (hours > 0) parts.push(`${hours} ч.`);
  if (minutes > 0) parts.push(`${minutes} мин.`);
  if (secs > 0 && days === 0) parts.push(`${secs} сек.`);

  return parts.join(' ') || 'навсегда';
}

// ============================================
// ПРОВЕРКА ЦЕЛИ (защита глобальных админов и иммунитета)
// ============================================

// Возвращает объект с ошибкой, если цель защищена, иначе null
async function checkTargetProtection(senderId, targetId, chatId, env, allowGlobalAdminSender = false) {
  // Нельзя наказывать глобальных админов из кода (кроме как другим глобальным админом)
  if (isGlobalAdmin(targetId)) {
    if (!allowGlobalAdminSender || !isGlobalAdmin(senderId)) {
      return {
        blocked: true,
        text: `🛡️ <b>Нельзя применять команды к глобальному администратору из кода.</b>\nЦелевой пользователь защищён на уровне кода.`,
      };
    }
  }

  // Нельзя наказывать пользователя с иммунитетом (кроме как глобальным админом из кода)
  if (!(await isGlobalAdmin(senderId)) && await hasImmunity(env, chatId, targetId)) {
    return {
      blocked: true,
      text: `🛡️ <b>У пользователя установлен иммунитет.</b>\nКоманда не может быть применена без участия глобального администратора из кода.`,
    };
  }

  return null;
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
// УВЕДОМЛЕНИЯ ОБ ОКОНЧАНИИ НАКАЗАНИЙ
// ============================================

// Сохраняет время истечения наказания в KV
async function savePunishmentExpiry(env, chatId, userId, type, untilDate) {
  const key = `${type}:expire:${chatId}:${userId}`;
  await kvPut(env, key, String(untilDate));
}

// Удаляет запись об истечении
async function removePunishmentExpiry(env, chatId, userId, type) {
  const key = `${type}:expire:${chatId}:${userId}`;
  await kvDelete(env, key);
}

// Проверяет истёкшие наказания для чата и шлет уведомления
async function notifyExpiredPunishments(chatId, env) {
  if (!env || !env.tempAdminsKV) return;

  const now = Math.floor(Date.now() / 1000);
  const prefixes = [`mute:expire:${chatId}:`, `ban:expire:${chatId}:`];

  for (const prefix of prefixes) {
    const keys = await kvListKeys(env, prefix);
    for (const key of keys) {
      const value = await kvGet(env, key);
      const untilDate = value ? parseInt(value, 10) : 0;
      if (untilDate > 0 && now >= untilDate) {
        // Извлекаем userId из ключа: mute:expire:{chatId}:{userId}
        const parts = key.split(':');
        const targetUserId = parts[parts.length - 1];
        const type = parts[0]; // mute или ban

        await sendMessage(
          chatId,
          type === 'mute'
            ? `⏰ <b>Мут истёк</b>\nПользователь <code>${targetUserId}</code> снова может писать в чате.`
            : `⏰ <b>Временный бан истёк</b>\nПользователь <code>${targetUserId}</code> может снова зайти в чат.`
        );

        await kvDelete(env, key);
      }
    }
  }
}

// ============================================
// РАЗБОР СООБЩЕНИЙ И КОМАНД
// ============================================

function parseCommand(text) {
  if (!text) return null;
  const cleaned = text.trim();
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

function resolveTarget(message) {
  if (message.reply_to_message && message.reply_to_message.from) {
    return message.reply_to_message.from;
  }

  const text = message.text || '';
  const idMatch = text.match(/\b(\d{5,})\b/);
  if (idMatch) {
    return { id: parseInt(idMatch[1], 10), username: null };
  }

  const usernameMatch = text.match(/@([\w_]+)/);
  if (usernameMatch) {
    return { id: null, username: usernameMatch[1] };
  }

  return null;
}

function extractReason(lines) {
  if (lines.length > 1) {
    return lines.slice(1).join('\n').trim();
  }
  return 'Причина не указана';
}

function extractLevel(text) {
  const match = text.match(/\b([1-9]|10)\b/);
  if (match) return parseInt(match[1], 10);
  return null;
}

// ============================================
// КОМАНДЫ МОДЕРАЦИИ
// ============================================

// Бан: бан @id 10 минут / бан @id 2 дня / бан @id 1 год
// Вторая строка — причина
async function handleBan(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'бан', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/бан</b> доступна с 10 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.\nПример: <code>/бан @id 7 дней</code>\nНарушение правил',
      message.message_id
    );
  }

  // Защита цели
  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  const durationSeconds = parseDuration(parsed.firstLine);
  let untilDate = null;
  let timeText = ' навсегда';
  if (durationSeconds) {
    untilDate = Math.floor(Date.now() / 1000) + durationSeconds;
    timeText = ` на ${formatDuration(durationSeconds)}`;
    await savePunishmentExpiry(env, chatId, target.id, 'ban', untilDate);
  } else {
    await removePunishmentExpiry(env, chatId, target.id, 'ban');
  }

  const result = await telegramApi('banChatMember', {
    chat_id: chatId,
    user_id: target.id,
    ...(untilDate ? { until_date: untilDate } : {}),
  });

  if (!result.ok) {
    return sendMessage(
      chatId,
      `❌ <b>Ошибка при бане:</b> ${result.description || 'неизвестная ошибка'}`,
      message.message_id
    );
  }

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🔨 <b>Пользователь забанен${timeText}</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Кик: кик @id (вторая строка — причина)
async function handleKick(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'кик', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/кик</b> доступна с 9 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.',
      message.message_id
    );
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  let result = await telegramApi('banChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(
      chatId,
      `❌ <b>Ошибка при кике:</b> ${result.description || 'неизвестная ошибка'}`,
      message.message_id
    );
  }

  await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `👢 <b>Пользователь кикнут</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Мут: мут @id 10 минут / мут @id 2 часа
// Вторая строка — причина
async function handleMute(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'мут', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/мут</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.\nПример: <code>/мут @id 10 минут</code>\nНарушение правил',
      message.message_id
    );
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  const durationSeconds = parseDuration(parsed.firstLine);
  let untilDate = null;
  let timeText = ' навсегда';
  if (durationSeconds) {
    untilDate = Math.floor(Date.now() / 1000) + durationSeconds;
    timeText = ` на ${formatDuration(durationSeconds)}`;
    await savePunishmentExpiry(env, chatId, target.id, 'mute', untilDate);
  } else {
    await removePunishmentExpiry(env, chatId, target.id, 'mute');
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
    return sendMessage(
      chatId,
      `❌ <b>Ошибка при муте:</b> ${result.description || 'неизвестная ошибка'}`,
      message.message_id
    );
  }

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🔇 <b>Пользователь замьючен${timeText}</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Варн: варн @id (без времени, как просили)
// Вторая строка — причина
async function handleWarn(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'варн', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/варн</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.',
      message.message_id
    );
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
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
    return sendMessage(
      chatId,
      `❌ <b>Ошибка при выдаче варна:</b> ${result.description || 'неизвестная ошибка'}`,
      message.message_id
    );
  }

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `⚠️ <b>Предупреждение ${currentWarns}/3 выдано</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${reason}\n` +
    `🔇 <b>Мут на ${muteMinutes} минут${currentWarns >= 3 ? ' (5 дней)' : ''}</b>`,
    message.message_id
  );
}

// ============================================
// СНЯТИЕ НАКАЗАНИЙ И ВАРНОВ
// ============================================

// Разбан: разбан @id
async function handleUnban(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'разбан', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/разбан</b> доступна с 10 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  const result = await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(
      chatId,
      `❌ <b>Ошибка при разбане:</b> ${result.description || 'неизвестная ошибка'}`,
      message.message_id
    );
  }

  await removePunishmentExpiry(env, chatId, target.id, 'ban');

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `✅ <b>Бан снят</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Размут: размут @id
async function handleUnmute(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'размут', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/размут</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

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
    return sendMessage(
      chatId,
      `❌ <b>Ошибка при размуте:</b> ${result.description || 'неизвестная ошибка'}`,
      message.message_id
    );
  }

  await removePunishmentExpiry(env, chatId, target.id, 'mute');

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🔊 <b>Мут снят</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Снять варн: снятьварн @id (убрать 1 варн)
async function handleUnwarn(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'снятьварн', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/снятьварн</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  const warnKey = `${chatId}:${target.id}`;
  const currentWarns = chatWarns.get(warnKey) || 0;
  const newWarns = Math.max(0, currentWarns - 1);
  chatWarns.set(warnKey, newWarns);

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `✅ <b>Варн снят</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📊 <b>Осталось варнов:</b> ${newWarns}/3\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// Снять варны: снятьварны @id (убрать ВСЕ варны)
async function handleUnwarnAll(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'снятьварны', env))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nКоманда <b>/снятьварны</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  const warnKey = `${chatId}:${target.id}`;
  chatWarns.delete(warnKey);

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🗑️ <b>Все варны сняты</b>\n` +
    `👤 <b>Цель:</b> ${mention}\n` +
    `📊 <b>Варнов осталось:</b> 0/3\n` +
    `📝 <b>Причина:</b> ${reason}`,
    message.message_id
  );
}

// ============================================
// ВЫДАЧА / ЗАБРАНИЕ АДМИНКИ В ЧАТЕ
// ============================================

async function handleGrantAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      `❌ Только администраторы из кода (ADMIN_LEVELS) могут выдавать права.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const level = extractLevel(parsed.firstLine);
  if (!level || level < 1 || level > 10) {
    return sendMessage(chatId, '❌ Укажите уровень админки от 1 до 10 (например: <code>/выдатьадмин @id 8</code>).', message.message_id);
  }

  const saved = await setChatAdminLevel(env, chatId, target.id, level);
  if (!saved) {
    return sendMessage(
      chatId,
      `❌ Не удалось сохранить права (KV не привязан). Привяжите <code>tempAdminsKV</code> к воркеру.`,
      message.message_id
    );
  }

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `✅ <b>Админ права выданы</b>\n` +
    `👤 <b>Пользователь:</b> ${mention}\n` +
    `🎖️ <b>Уровень:</b> ${level}\n` +
    `📝 <b>Причина:</b> ${extractReason(parsed.lines)}`,
    message.message_id
  );
}

async function handleRevokeAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      `❌ Только администраторы из кода (ADMIN_LEVELS) могут забирать права.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const hadAdmin = await getChatAdminLevel(env, chatId, target.id) !== undefined;
  const deleted = await deleteChatAdmin(env, chatId, target.id);

  if (!deleted) {
    return sendMessage(
      chatId,
      `❌ Не удалось удалить права (KV не привязан).`,
      message.message_id
    );
  }

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  if (hadAdmin) {
    await sendMessage(
      chatId,
      `✅ <b>Админ права удалены</b>\n` +
      `👤 <b>Пользователь:</b> ${mention}\n` +
      `📝 <b>Причина:</b> ${extractReason(parsed.lines)}`,
      message.message_id
    );
  } else {
    await sendMessage(chatId, `ℹ️ У пользователя не было админ-прав в этом чате.`);
  }
}

// ============================================
// СИСТЕМА РАЗРЕШЕНИЙ (права на команды)
// ============================================

// Дать право на команду: датьправо @id бан
async function handleGrantPermission(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      `❌ Только администраторы из кода могут выдавать права на команды.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const cmdMatch = parsed.firstLine.match(/\b(бан|кик|мут|варн|разбан|размут|снятьварн|снятьварны)\b/i);
  if (!cmdMatch) {
    return sendMessage(
      chatId,
      `❌ Укажите команду для разрешения (бан, кик, мут, варн, разбан, размут, снятьварн, снятьварны).\nПример: <code>/датьправо @id бан</code>`,
      message.message_id
    );
  }

  const command = cmdMatch[1].toLowerCase();
  await setUserPermission(env, chatId, target.id, command, true);

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🔐 <b>Право выдано</b>\n` +
    `👤 <b>Пользователь:</b> ${mention}\n` +
    `🛠️ <b>Команда:</b> /${command}\n` +
    `📝 <b>Причина:</b> ${extractReason(parsed.lines)}`,
    message.message_id
  );
}

// Забрать право на команду: забратьправо @id бан
async function handleRevokePermission(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      `❌ Только администраторы из кода могут забирать права на команды.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  const cmdMatch = parsed.firstLine.match(/\b(бан|кик|мут|варн|разбан|размут|снятьварн|снятьварны)\b/i);
  if (!cmdMatch) {
    return sendMessage(
      chatId,
      `❌ Укажите команду (бан, кик, мут, варн, разбан, размут, снятьварн, снятьварны).\nПример: <code>/забратьправо @id бан</code>`,
      message.message_id
    );
  }

  const command = cmdMatch[1].toLowerCase();
  await setUserPermission(env, chatId, target.id, command, false);

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🔓 <b>Право удалено</b>\n` +
    `👤 <b>Пользователь:</b> ${mention}\n` +
    `🛠️ <b>Команда:</b> /${command}\n` +
    `📝 <b>Причина:</b> ${extractReason(parsed.lines)}`,
    message.message_id
  );
}

// Посмотреть права (уровень 3+): моиправа / чужоправа @id
async function handleViewPermissions(message, senderId, chatId, env) {
  const level = await getChatAdminLevel(env, chatId, senderId);
  if (!isGlobalAdmin(senderId) && (!(level !== undefined && level >= 3))) {
    return sendMessage(
      chatId,
      `❌ <b>Недостаточно прав.</b>\nПросмотр прав доступен с 3 уровня админки.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);
  const viewSelf = !target || !target.id;
  const viewUserId = viewSelf ? senderId : target.id;

  const perms = await getUserPermissions(env, chatId, viewUserId);
  const adminLevel = await getChatAdminLevel(env, chatId, viewUserId);
  const immune = await hasImmunity(env, chatId, viewUserId);

  const mention = viewSelf ? 'Вы' : (target.username ? `@${target.username}` : `<code>${viewUserId}</code>`);

  let text = `🔐 <b>Права пользователя</b>\n👤 <b>${mention}</b>\n`;
  text += `🎖️ <b>Уровень админки:</b> ${adminLevel !== undefined ? adminLevel : 'нет'}\n`;
  text += `🛡️ <b>Иммунитет:</b> ${immune ? 'да' : 'нет'}\n`;
  text += `🛠️ <b>Разрешённые команды:</b>\n`;

  if (perms && perms.length > 0) {
    for (const p of perms) {
      text += `• /${p}\n`;
    }
  } else {
    text += '• нет\n';
  }

  text += `\n📝 <b>Причина:</b> ${extractReason(parsed.lines)}`;
  await sendMessage(chatId, text, message.message_id);
}

// ============================================
// ИММУНИТЕТ
// ============================================

// Выдать иммунитет: иммунитет @id (только админы из кода)
async function handleImmunity(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      `❌ Только администраторы из кода могут выдавать иммунитет.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, `❌ Глобальному администратору из кода иммунитет не требуется (и он уже защищён).`);
  }

  await grantImmunity(env, chatId, target.id);

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🛡️ <b>Иммунитет выдан</b>\n` +
    `👤 <b>Пользователь:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${extractReason(parsed.lines)}\n` +
    `⚠️ Пользователь защищён от всех команд модерации, кроме команд глобальных администраторов из кода.`,
    message.message_id
  );
}

// Снять иммунитет: снятьиммунитет @id (только админы из кода)
async function handleRevokeImmunity(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      `❌ Только администраторы из кода могут снимать иммунитет.\nВаш ID: <code>${senderId || 'неизвестен'}</code>`,
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.', message.message_id);
  }

  await revokeImmunity(env, chatId, target.id);

  const mention = target.username ? `@${target.username}` : `<code>${target.id}</code>`;
  await sendMessage(
    chatId,
    `🔓 <b>Иммунитет снят</b>\n` +
    `👤 <b>Пользователь:</b> ${mention}\n` +
    `📝 <b>Причина:</b> ${extractReason(parsed.lines)}`,
    message.message_id
  );
}

// ============================================
// ОБРАБОТЧИК ВХОДЯЩИХ СООБЩЕНИЙ
// ============================================
async function processMessage(message, env) {
  if (!message || !message.text) return;

  // Уведомления об истёкших наказаниях для этого чата
  const chatId = message.chat && message.chat.id;
  if (chatId) {
    await notifyExpiredPunishments(chatId, env);
  }

  const parsed = parseCommand(message.text);
  if (!parsed) return;

  const senderId = message.from && message.from.id;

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
    case 'снятьварны':
    case 'снять_варны':
      await handleUnwarnAll(message, senderId, chatId, env);
      break;
    case 'выдатьадмин':
    case 'выдать_админ':
    case 'дадатьадмин':
      await handleGrantAdmin(message, senderId, chatId, env);
      break;
    case 'забратьадмин':
    case 'забрать_админ':
      await handleRevokeAdmin(message, senderId, chatId, env);
      break;
    case 'датьправо':
    case 'дать_право':
      await handleGrantPermission(message, senderId, chatId, env);
      break;
    case 'забратьправо':
    case 'забрать_право':
      await handleRevokePermission(message, senderId, chatId, env);
      break;
    case 'моиправа':
    case 'мои_права':
    case 'просмотретьправа':
      await handleViewPermissions(message, senderId, chatId, env);
      break;
    case 'чужоправа':
    case 'чужо_права':
      await handleViewPermissions(message, senderId, chatId, env);
      break;
    case 'иммунитет':
      await handleImmunity(message, senderId, chatId, env);
      break;
    case 'снятьиммунитет':
    case 'снять_иммунитет':
      await handleRevokeImmunity(message, senderId, chatId, env);
      break;
    case 'помощь':
    case 'help':
      await sendMessage(chatId, `
<b>🤖 Бот модерации (Cloudflare Workers)</b>

📜 <b>Команды наказания</b> (вторая строка — причина):
/бан @id <b>10 минут / 2 часа / 7 дней / 1 месяцев / 1 лет</b> — бан (10 уровень)
/мут @id <b>10 минут / 2 часа / 1 день</b> — мут (8 уровень)
/кик @id — кик (9 уровень)
/варн @id — предупреждение (8 уровень)

📊 <b>Система варнов</b> (в каждом чате отдельно):
1 варн = мут 5 минут
2 варна = мут 30 минут
3 варна = мут 5 дней

🔓 <b>Снятие наказаний</b>:
/разбан @id — снять бан (10 уровень)
/размут @id — снять мут (8 уровень)
/снятьварн @id — убрать 1 варн (8 уровень)
/снятьварны @id — убрать ВСЕ варны (8 уровень)

🔐 <b>Права на команды</b> (только админы из кода):
/датьправо @id <команда> — выдать право на команду
/забратьправо @id <команда> — забрать право
/моиправа — посмотреть свои права (3 уровень)
/чужоправа @id — посмотреть чужие права (3 уровень)

🛡️ <b>Иммунитет</b> (только админы из кода):
/иммунитет @id — полная защита от команд модерации
/снятьиммунитет @id — снять защиту

👑 <b>Админ чата</b> (только админы из кода):
/выдатьадмин @id <уровень 1-10> — выдать админку в чате
/забратьадмин @id — забрать админку

⚠️ <b>Защита:</b> команды нельзя применять к глобальным администраторам из кода и пользователям с иммунитетом.

Примеры:
/бан @id 7 дней\nСпам в чате
/мут @id 10 минут\nРеклама
/датьправо @id бан

Команды можно писать с префиксом /, $ или без него, а также отвечать на сообщение пользователя.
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
          await processMessage(update.message, env);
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
