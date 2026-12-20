// ============================================
// Токен бота от @BotFather.
// Лучше хранить как секрет Cloudflare: wrangler secret put BOT_TOKEN
const BOT_TOKEN = 'ВАШ_ТОКЕН_БОТА';

// Путь вебхука. Полный адрес: https://<воркер>.workers.dev/telegram-webhook
const WEBHOOK_PATH = '/telegram-webhook';

// ============================================
// ЖЕСТКИЕ АДМИНИ ИЗ КОДА
// ============================================
// Запишите сюда свои Telegram ID и уровень (1-10).
// Уровни: 8 — мут/варн, 9 — кик, 10 — бан.
// Как узнать ID: @userinfobot или @getmyid_bot
// Глобальные админы не могут быть целями обычных команд.
const ADMIN_LEVELS = {
  '5470857541': 10, //! Это мой ТГ-ид — не меняйте без нужды
// ============================================
// KV ХЕЛПЕРЫ (tempAdminsKV)
// ============================================
// Хранится в tempAdminsKV — не пропадает после деплоя.
// chatAdmins:{chatId}:{userId} -> уровень (строка 1-10)

async function getChatAdminLevel(env, chatId, userId) {
  if (!env || !env.tempAdminsKV) return undefined;
  const key = `${chatId}:${userId}`;
  const value = await env.tempAdminsKV.get(key);
  if (value === null) return undefined;
  return parseInt(value, 10);
};

async function setChatAdminLevel(env, chatId, userId, level) {
  if (!env || !env.tempAdminsKV) return false;
  const key = `${chatId}:${userId}`;
  await env.tempAdminsKV.put(key, String(level));
// ============================================
// ПРОВЕРКА ПРАВ
// ============================================
function isGlobalAdmin(userId, minLevel) {
  const level = ADMIN_LEVELS[String(userId)];
  if (level === undefined) return false;
  if (minLevel === undefined) return true;
  return level >= minLevel;
}

async function canUseCommand(userId, chatId, minLevel, env) {
  if (isGlobalAdmin(userId, minLevel)) return true;
  const chatLevel = await getChatAdminLevel(env, chatId, userId);
  return chatLevel !== undefined && chatLevel >= minLevel;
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
// ============================================
// РАЗБОР СООБЩЕНИЙ И КОМАНД
// ============================================

function parseCommand(text) {
  if (!text) return null;
  const cleaned = text.trim();
  const withoutPrefix = cleaned.replace(/^[\/\\$]/, '').trim();
  const lines = withoutPrefix.split('\n');
  const firstLine = lines[0];
  const cmdMatch = firstLine.match(/^([а-яёa-z]+)/i);
  if (!cmdMatch) return null;

  return {
    cmd: cmdMatch[1].toLowerCase(),
    firstLine: firstLine,
// ============================================
// ФУНКЦИИ ВРЕМЕНИ
// ============================================

function parseTimeWithUnit(text) {
  if (!text) return null;

  const patterns = [
    /(\d+)\s*(с|сек|секунд|секунды|секунда)\b/i,
    /(\d+)\s*(м|мин|минут|минуты|минута)\b/i,
    /(\d+)\s*(ч|час|часа|часов)\b/i,
    /(\d+)\s*(д|день|дня|дней)\b/i,
    /(\d+)\s*(мес|месяц|месяца|месяцев)\b/i,
    /(\d+)\s*(г|год|года|лет)\b/i,
// ============================================
// КОМАНДЫ МОДЕРАЦИИ
// ============================================

// Бан (10 уровень)
async function handleBan(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 10, env))) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /бан доступна с 10 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, '🛡️ Глобального администратора из кода нельзя забанить.');
  }

  const seconds = parseTimeWithUnit(parsed.firstLine);
  let untilDate = null;
  let timeText = 'навсегда';
  if (seconds) {
    untilDate = Math.floor(Date.now() / 1000) + seconds;
    timeText = `на ${formatTimeRemaining(seconds)}`;
  }

  const result = await telegramApi('banChatMember', {
    chat_id: chatId,
    user_id: target.id,
    ...(untilDate ? { until_date: untilDate } : {}),
  });

  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при бане: ${result.description || 'неизвестная ошибка'}`);
  }

  await sendMessage(
    chatId,
    `🔨 <b>БАН</b>\nПользователь: ${userMention(target)}\nВремя: ${timeText}\n<b>Причина:</b> ${reason}\nВыдал: ${userMention(message.from)}`,
    message.message_id
  );
}
  ];

  const multipliers = [1, 60, 3600, 86400, 2592000, 31536000];

  for (let i = 0; i < patterns.length; i++) {
    const match = text.match(patterns[i]);
    if (match) {
      return parseInt(match[1], 10) * multipliers[i];
    }
  }

  const numMatch = text.match(/\b(\d{1,5})\b/);
  if (numMatch) return parseInt(numMatch[1], 10) * 86400;

  return null;
}

function formatTimeRemaining(seconds) {
  if (!seconds || seconds <= 0) return 'уже истекло';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts = [];
// Кик (9 уровень)
async function handleKick(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 9, env))) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /кик доступна с 9 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, '🛡️ Глобального администратора из кода нельзя кикнуть.');
  }

  let result = await telegramApi('banChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(chatId, `❌ Ошибка при кике: ${result.description || 'неизвестная ошибка'}`);
  }

  await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });

  await sendMessage(
    chatId,
    `👢 <b>КИК</b>\nПользователь: ${userMention(target)}\n<b>Причина:</b> ${reason}\nВыдал: ${userMention(message.from)}`,
    message.message_id
  );
}
  if (days > 0) parts.push(`${days} д`);
  if (hours > 0) parts.push(`${hours} ч`);
  if (minutes > 0) parts.push(`${minutes} м`);
  if (secs > 0 && days === 0) parts.push(`${secs} с`);

  return parts.length > 0 ? parts.join(' ') : '< 1 с';
}

function userMention(user) {
  const name = user.first_name || 'Пользователь';
  if (user.username) return `<a href="https://t.me/${user.username}">${name}</a>`;
  return `<a href="tg://user?id=${user.id}">${name}</a>`;
}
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
// Мут (8 уровень)
async function handleMute(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 8, env))) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /мут доступна с 8 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, '🛡️ Глобального администратора из кода нельзя замьютить.');
  }

  const seconds = parseTimeWithUnit(parsed.firstLine);
  let untilDate = null;
  let timeText = 'навсегда';
  if (seconds) {
    untilDate = Math.floor(Date.now() / 1000) + seconds;
    timeText = `на ${formatTimeRemaining(seconds)}`;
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

  await sendMessage(
    chatId,
    `🔇 <b>МУТ</b>\nПользователь: ${userMention(target)}\nВремя: ${timeText}\n<b>Причина:</b> ${reason}\nВыдал: ${userMention(message.from)}`,
    message.message_id
  );
}
  return 'Причина не указана';
}
  return telegramApi('sendMessage', {
    chat_id: chatId,
    text: text,
    parse_mode: 'HTML',
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
  });
}
}
  return true;
}

async function deleteChatAdmin(env, chatId, userId) {
  if (!env || !env.tempAdminsKV) return false;
  const key = `${chatId}:${userId}`;
  await env.tempAdminsKV.delete(key);
  return true;
}
// Варн (8 уровень)
async function handleWarn(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 8, env))) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /варн доступна с 8 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, '🛡️ Глобального администратора из кода нельзя предупредить.');
  }

  const warnKey = `${chatId}:${target.id}`;
  const currentWarns = (await getWarns(env, chatId, target.id) || 0) + 1;

  let muteSeconds = 0;
  if (currentWarns === 1) muteSeconds = 5 * 60;
  else if (currentWarns === 2) muteSeconds = 30 * 60;
  else muteSeconds = 5 * 24 * 60 * 60;

  let muteText = '';
  if (muteSeconds > 0) {
    const untilDate = Math.floor(Date.now() / 1000) + muteSeconds;
    await telegramApi('restrictChatMember', {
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
    muteText = `Мут на ${formatTimeRemaining(muteSeconds)}`;
  }

  await sendMessage(
    chatId,
    `⚠️ <b>ПРЕДУПРЕЖДЕНИЕ ${currentWarns}/3</b>\nПользователь: ${userMention(target)}${muteText}\n<b>Причина:</b> ${reason}\nВыдал: ${userMention(message.from)}`,
    message.message_id
  );
}
};
// Телеграм-бот для Cloudflare Workers (JavaScript)
// ============================================
// Разбан (10 уровень)
async function handleUnban(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 10, env))) {
    return sendMessage(chatId, '❌ Недостаточно прав. Команда /разбан доступна с 10 уровня админки.');
  }

  const parsed = parseCommand(message.text);
  const reason = extractReason(parsed.lines);
  const target = resolveTarget(message);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение или напишите числовой ID.');
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, '🛡️ Глобального администратора из кода нельзя забанить.');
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
    `✅ <b>РАЗБАН</b>\nПользователь: ${userMention(target)}\n<b>Причина:</b> ${reason}\nСнял: ${userMention(message.from)}`,
    message.message_id
  );
}