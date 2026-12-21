// ============================================
// Телеграм-бот для Cloudflare Workers (JavaScript)
// ============================================
// KV-хранилища (две отдельные привязки):
//   pravaNACommands   -> права на команды + иммунитет + админ-уровень чата
//   nakazaniaSrок     -> время истечения мута/бана
//
// Cron Trigger: каждые 60 минут проверяет истёкшие наказания.
// ============================================

// Токен бота от @BotFather.
const BOT_TOKEN = 'ВАШ_ТОКЕН_БОТА';

// Путь вебхука.
const WEBHOOK_PATH = '/telegram-webhook';

// ============================================
// ЖЁСТКО ЗАДАННЫЕ АДМИНЫ (из кода)
// ============================================
const ADMIN_LEVELS = {
  '5470857541': 10, //! Ваш ТГ-ID
};

// ============================================
// KV ХЕЛПЕРЫ (две отдельные привязки)
// ============================================

async function kvGet(namespace, key) {
  if (!namespace) return null;
  return namespace.get(key);
}

async function kvPut(namespace, key, value) {
  if (!namespace) return false;
  await namespace.put(key, value);
  return true;
}

async function kvDelete(namespace, key) {
  if (!namespace) return false;
  await namespace.delete(key);
  return true;
}

async function kvListKeys(namespace, prefix) {
  if (!namespace) return [];
  const list = await namespace.list({ prefix });
  return list.keys.map(function(k) { return k.name; });
}

// ============================================
// ПРАВА НА КОМАНДЫ + ИММУНИТЕТ (pravaNACommands)
// ============================================
// Ключ: "{chatId}:{userId}"
// Значение: JSON { commands: [...], immune: bool, adminLevel: number|null }

async function getUserData(env, chatId, userId) {
  const prava = env.pravaNACommands;
  const value = await kvGet(prava, chatId + ':' + userId);
  if (!value) return { commands: [], immune: false, adminLevel: null };
  try {
    const data = JSON.parse(value);
    return {
      commands: data.commands || [],
      immune: data.immune === true,
      adminLevel: data.adminLevel !== undefined ? data.adminLevel : null,
    };
  } catch (e) {
    return { commands: [], immune: false, adminLevel: null };
  }
}

async function saveUserData(env, chatId, userId, data) {
  const prava = env.pravaNACommands;
  return kvPut(prava, chatId + ':' + userId, JSON.stringify(data));
}

async function hasPermission(env, chatId, userId, command) {
  const data = await getUserData(env, chatId, userId);
  return data.commands.indexOf(command) !== -1;
}

async function setPermission(env, chatId, userId, command, grant) {
  if (grant === undefined) grant = true;
  const data = await getUserData(env, chatId, userId);
  if (grant) {
    if (data.commands.indexOf(command) === -1) data.commands.push(command);
  } else {
    const idx = data.commands.indexOf(command);
    if (idx !== -1) data.commands.splice(idx, 1);
  }
  return saveUserData(env, chatId, userId, data);
}

async function hasImmunity(env, chatId, userId) {
  if (isGlobalAdmin(userId)) return true;
  const data = await getUserData(env, chatId, userId);
  return data.immune === true;
}

async function setImmunity(env, chatId, userId, value) {
  const data = await getUserData(env, chatId, userId);
  data.immune = value === true;
  return saveUserData(env, chatId, userId, data);
}

async function clearUserPermissions(env, chatId, userId) {
  const prava = env.pravaNACommands;
  return kvDelete(prava, chatId + ':' + userId);
}

// ============================================
// АДМИН-УРОВЕНЬ ЧАТА (хранится внутри pravaNACommands)
// ============================================

function isGlobalAdmin(userId) {
  return ADMIN_LEVELS[String(userId)] !== undefined;
}

function getGlobalAdminLevel(userId) {
  return ADMIN_LEVELS[String(userId)];
}

async function getChatAdminLevel(env, chatId, userId) {
  if (isGlobalAdmin(userId)) return 999;
  const data = await getUserData(env, chatId, userId);
  return data.adminLevel !== null ? data.adminLevel : undefined;
}

async function setChatAdminLevel(env, chatId, userId, level) {
  const data = await getUserData(env, chatId, userId);
  data.adminLevel = level;
  return saveUserData(env, chatId, userId, data);
}

async function deleteChatAdmin(env, chatId, userId) {
  const data = await getUserData(env, chatId, userId);
  data.adminLevel = null;
  return saveUserData(env, chatId, userId, data);
}

// ============================================
// МИНИМАЛЬНЫЕ УРОВНИ АДМИНКИ ДЛЯ КОМАНД
// ============================================
const COMMAND_MIN_LEVEL = {
  бан: 10,
  кик: 9,
  мут: 8,
  варн: 8,
  разбан: 10,
  размут: 8,
  снятьварн: 8,
  снятьварны: 8,
  моиправа: 3,
  чужоправа: 3,
};

// ============================================
// ПРОВЕРКА ДОСТУПА К КОМАНДЕ
// ============================================
async function canUseCommand(userId, chatId, cmd, env) {
  if (isGlobalAdmin(userId)) return true;

  const level = await getChatAdminLevel(env, chatId, userId);
  if (level !== undefined) {
    const required = COMMAND_MIN_LEVEL[cmd];
    if (required !== undefined && level >= required) return true;
  }

  if (await hasPermission(env, chatId, userId, cmd)) return true;

  return false;
}

// ============================================
// ЗАЩИТА ЦЕЛИ (глобальные админы и иммунитет)
// ============================================
async function checkTargetProtection(senderId, targetId, chatId, env) {
  if (targetId === null) return null;

  if (isGlobalAdmin(targetId) && !isGlobalAdmin(senderId)) {
    return {
      blocked: true,
      text: '🛡️ <b>Нельзя применять команды к глобальному администратору из кода.</b>\nЦелевой пользователь защищён на уровне кода.',
    };
  }

  if (!isGlobalAdmin(senderId) && await hasImmunity(env, chatId, targetId)) {
    return {
      blocked: true,
      text: '🛡️ <b>У пользователя установлен иммунитет.</b>\nКоманда не может быть применена без глобального администратора из кода.',
    };
  }

  return null;
}

// ============================================
// РАЗРЕШЕНИЕ ЦЕЛЕВОГО ПОЛЬЗОВАТЕЛЯ
// ============================================
// Поддерживает:
// 1. Ответ на сообщение
// 2. @username (текстовый формат, например @frontnederVTG)
// 3. Числовой ID (например 5470857541 или @5470857541)

async function resolveTarget(message, env) {
  // 1. Ответ на сообщение
  if (message.reply_to_message && message.reply_to_message.from) {
    return message.reply_to_message.from;
  }

  var text = message.text || '';

  // 2. @username (текстовый формат)
  var usernameMatch = text.match(/@([\w_]+)/);
  if (usernameMatch) {
    var username = usernameMatch[1];

    // Проверяем, не числовой ли это ID с @
    var idFromUsername = username.match(/^(\d{5,})$/);
    if (idFromUsername) {
      return { id: parseInt(idFromUsername[1], 10), username: null };
    }

    // Пытаемся разрешить @username в numeric ID через getChat
    try {
      var chatResult = await telegramApi('getChat', { chat_id: '@' + username });
      if (chatResult.ok && chatResult.result && chatResult.result.id) {
        return { id: chatResult.result.id, username: username };
      }
    } catch (e) {
      // игнорируем ошибку, вернём username без id
    }

    return { id: null, username: username };
  }

  // 3. Числовой ID без @
  var idMatch = text.match(/\b(\d{5,})\b/);
  if (idMatch) {
    return { id: parseInt(idMatch[1], 10), username: null };
  }

  return null;
}

function userMention(target) {
  if (target && target.username) return '@' + target.username;
  return '<code>' + target.id + '</code>';
}

function extractReason(lines) {
  if (lines.length > 1) {
    return lines.slice(1).join('\n').trim();
  }
  return 'Причина не указана';
}

function extractLevel(text) {
  var match = text.match(/\b([1-9]|10)\b/);
  if (match) return parseInt(match[1], 10);
  return null;
}

// ============================================
// ГЛОБАЛЬНЫЕ ВАРНЫ (в памяти)
// ============================================
var chatWarns = new Map();

// ============================================
// TELEGRAM API
// ============================================
async function telegramApi(method, body) {
  if (body === undefined) body = {};
  const url = 'https://api.telegram.org/bot' + globalThis.BOT_TOKEN + '/' + method;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function sendMessage(chatId, text, replyToMessageId) {
  const body = {
    chat_id: chatId,
    text: text,
    parse_mode: 'HTML',
  };
  if (replyToMessageId) {
    body.reply_to_message_id = replyToMessageId;
  }
  return telegramApi('sendMessage', body);
}

// ============================================
// ДЛИТЕЛЬНОСТЬ (исправлен парсинг - ищет по всему тексту)
// ============================================
function parseDuration(text) {
  if (!text) return null;
  const lower = text.toLowerCase();

  // Паттерны без \b в конце, ищем по всему тексту
  const patterns = [
    [/(\d+)\s*(секунд|секунды|секунду|сек|с)\s*/i, 1],
    [/(\d+)\s*(минут|минуты|минуту|мин|м)\s*/i, 60],
    [/(\d+)\s*(час|часа|часов|ч)\s*/i, 3600],
    [/(\d+)\s*(день|дня|дней|д)\s*/i, 86400],
    [/(\d+)\s*(месяц|месяца|месяцев)\s*/i, 86400 * 30],
    [/(\d+)\s*(год|года|лет|г)\s*/i, 86400 * 365],
  ];

  for (var i = 0; i < patterns.length; i++) {
    var match = lower.match(patterns[i][0]);
    if (match) return parseInt(match[1], 10) * patterns[i][1];
  }
  return null;
}

function formatDuration(seconds) {
  if (!seconds) return 'навсегда';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts = [];
  if (days > 0) parts.push(days + ' дн.');
  if (hours > 0) parts.push(hours + ' ч.');
  if (minutes > 0) parts.push(minutes + ' мин.');
  if (secs > 0 && days === 0) parts.push(secs + ' сек.');

  return parts.join(' ') || 'навсегда';
}

// ============================================
// КОМАНДЫ (синонимы на английской раскладке)
// ============================================
const CMD_ALIASES = {
  бан: 'бан', ban: 'бан',
  кик: 'кик', kick: 'кик',
  мут: 'мут', mute: 'мут',
  варн: 'варн', warn: 'варн',
  разбан: 'разбан', unban: 'разбан',
  размут: 'размут', unmute: 'размут',
  снятьварн: 'снятьварн', unwarn: 'снятьварн',
  снятьварны: 'снятьварны', unwarns: 'снятьварны', unwarnall: 'снятьварны',
  выдачаадмин: 'выдатьадмин', grantadmin: 'выдатьадмин', addadmin: 'выдатьадмин',
  забратьадмин: 'забратьадмин', revokeadmin: 'забратьадмин', removeadmin: 'забратьадмин',
  датьправо: 'датьправо', grantperm: 'датьправо', addperm: 'датьправо',
  забратьправо: 'забратьправо', revokeperm: 'забратьправо', removeprem: 'забратьprawo',
  моиправа: 'моиправа', myperms: 'моиправа',
  чужоправа: 'чужоправа', userperms: 'чужоправа',
  иммунитет: 'иммунитет', immunity: 'иммунитет',
  снятьиммунитет: 'снятьиммунитет', removeimmunity: 'снятьиммунитет',
  помощь: 'помощь', help: 'помощь',
};

function normalizeCmd(raw) {
  return CMD_ALIASES[raw] || raw;
}

// ============================================
// РАЗБОР СООБЩЕНИЙ И КОМАНД
// ============================================
function parseCommand(text) {
  if (!text) return null;
  var cleaned = text.trim();
  var withoutPrefix = cleaned.replace(/^[\/\$]/, '').trim();
  var lines = withoutPrefix.split('\n');
  var firstLine = lines[0];
  var cmdMatch = firstLine.match(/^([а-яёa-z]+)/i);
  if (!cmdMatch) return null;

  return {
    cmd: normalizeCmd(cmdMatch[1].toLowerCase()),
    rawCmd: cmdMatch[1].toLowerCase(),
    firstLine: firstLine,
    lines: lines,
  };
}

// ============================================
// КОМАНДЫ МОДЕРАЦИИ
// ============================================

async function handleBan(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'бан', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/бан</b> доступна с 10 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || (!target.id && !target.username)) {
    return sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.\nПример: <code>/бан @frontnederVTG 7 дней</code>\nНарушение правил',
      message.message_id
    );
  }

  if (!target.id) {
    return sendMessage(
      chatId,
      '❌ Не удалось определить числовой ID пользователя <code>' + target.username + '</code>. Используйте ответ на сообщение или числовой ID.',
      message.message_id
    );
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  // Парсим длительность по ВСЕМУ тексту сообщения
  var durationSeconds = parseDuration(message.text);
  var untilDate = null;
  var timeText = ' навсегда';
  if (durationSeconds) {
    untilDate = Math.floor(Date.now() / 1000) + durationSeconds;
    timeText = ' на ' + formatDuration(durationSeconds);
    await savePunishmentExpiry(env, chatId, target.id, 'ban', untilDate);
  } else {
    await removePunishmentExpiry(env, chatId, target.id, 'ban');
  }

  var apiBody = {
    chat_id: chatId,
    user_id: target.id,
  };
  if (untilDate) {
    apiBody.until_date = untilDate;
  }

  var result = await telegramApi('banChatMember', apiBody);

  if (!result.ok) {
    return sendMessage(
      chatId,
      '❌ <b>Ошибка при бане:</b> ' + (result.description || 'неизвестная ошибка'),
      message.message_id
    );
  }

  await sendMessage(
    chatId,
    '🔨 <b>Пользователь забанен' + timeText + '</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

async function handleKick(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'кик', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/кик</b> доступна с 9 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || (!target.id && !target.username)) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  if (!target.id) {
    return sendMessage(
      chatId,
      '❌ Не удалось определить числовой ID пользователя <code>' + target.username + '</code>. Используйте ответ на сообщение или числовой ID.',
      message.message_id
    );
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  var result = await telegramApi('banChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при кике:</b> ' + (result.description || 'неизвестная ошибка'), message.message_id);
  }

  await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });

  await sendMessage(
    chatId,
    '👢 <b>Пользователь кикнут</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

async function handleMute(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'мут', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/мут</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || (!target.id && !target.username)) {
    return sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.\nПример: <code>/мут @frontnederVTG 10 минут</code>\nНарушение правил',
      message.message_id
    );
  }

  if (!target.id) {
    return sendMessage(
      chatId,
      '❌ Не удалось определить числовой ID пользователя <code>' + target.username + '</code>. Используйте ответ на сообщение или числовой ID.',
      message.message_id
    );
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  // Парсим длительность по ВСЕМУ тексту сообщения
  var durationSeconds = parseDuration(message.text);
  var untilDate = null;
  var timeText = ' навсегда';
  if (durationSeconds) {
    untilDate = Math.floor(Date.now() / 1000) + durationSeconds;
    timeText = ' на ' + formatDuration(durationSeconds);
    await savePunishmentExpiry(env, chatId, target.id, 'mute', untilDate);
  } else {
    await removePunishmentExpiry(env, chatId, target.id, 'mute');
  }

  var apiBody = {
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
  };
  if (untilDate) {
    apiBody.until_date = untilDate;
  }

  var result = await telegramApi('restrictChatMember', apiBody);

  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при муте:</b> ' + (result.description || 'неизвестная ошибка'), message.message_id);
  }

  await sendMessage(
    chatId,
    '🔇 <b>Пользователь замьючен' + timeText + '</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

async function handleWarn(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'варн', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/варн</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || (!target.id && !target.username)) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  if (!target.id) {
    return sendMessage(
      chatId,
      '❌ Не удалось определить числовой ID пользователя <code>' + target.username + '</code>. Используйте ответ на сообщение или числовой ID.',
      message.message_id
    );
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  var warnKey = chatId + ':' + target.id;
  var currentWarns = (chatWarns.get(warnKey) || 0) + 1;
  chatWarns.set(warnKey, currentWarns);

  var muteMinutes;
  if (currentWarns === 1) muteMinutes = 5;
  else if (currentWarns === 2) muteMinutes = 30;
  else muteMinutes = 5 * 24 * 60; // 5 дней

  var untilDate = Math.floor(Date.now() / 1000) + muteMinutes * 60;

  var apiBody = {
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
  };

  var result = await telegramApi('restrictChatMember', apiBody);

  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при выдаче варна:</b> ' + (result.description || 'неизвестная ошибка'), message.message_id);
  }

  await sendMessage(
    chatId,
    '⚠️ <b>Предупреждение ' + currentWarns + '/3 выдано</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + reason + '\n' +
    '🔇 <b>Мут на ' + muteMinutes + ' минут' + (currentWarns >= 3 ? ' (5 дней)' : '') + '</b>',
    message.message_id
  );
}

// ============================================
// СНЯТИЕ НАКАЗАНИЙ
// ============================================

async function handleUnban(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'разбан', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/разбан</b> доступна с 10 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  var result = await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при разбане:</b> ' + (result.description || 'неизвестная ошибка'), message.message_id);
  }

  await removePunishmentExpiry(env, chatId, target.id, 'ban');

  await sendMessage(
    chatId,
    '✅ <b>Бан снят</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

async function handleUnmute(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'размут', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/размут</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  var result = await telegramApi('restrictChatMember', {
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
    return sendMessage(chatId, '❌ <b>Ошибка при размуте:</b> ' + (result.description || 'неизвестная ошибка'), message.message_id);
  }

  await removePunishmentExpiry(env, chatId, target.id, 'mute');

  await sendMessage(
    chatId,
    '🔊 <b>Мут снят</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

async function handleUnwarn(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'снятьварн', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/снятьварн</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  var warnKey = chatId + ':' + target.id;
  var currentWarns = chatWarns.get(warnKey) || 0;
  var newWarns = Math.max(0, currentWarns - 1);
  chatWarns.set(warnKey, newWarns);

  await sendMessage(
    chatId,
    '✅ <b>Варн снят (1 шт.)</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📊 <b>Осталось варнов:</b> ' + newWarns + '/3\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

async function handleUnwarnAll(message, senderId, chatId, env) {
  if (!(await canUseCommand(senderId, chatId, 'снятьварны', env))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/снятьварны</b> доступна с 8 уровня админки или через разрешённую команду.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var reason = extractReason(parsed.lines);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var protection = await checkTargetProtection(senderId, target.id, chatId, env);
  if (protection && protection.blocked) {
    return sendMessage(chatId, protection.text, message.message_id);
  }

  var warnKey = chatId + ':' + target.id;
  chatWarns.delete(warnKey);

  await sendMessage(
    chatId,
    '🗑️ <b>Все варны сняты</b>\n' +
    '👤 <b>Цель:</b> ' + userMention(target) + '\n' +
    '📊 <b>Варнов осталось:</b> 0/3\n' +
    '📝 <b>Причина:</b> ' + reason,
    message.message_id
  );
}

// ============================================
// АДМИН-КИ ЧАТА (только админы из кода)
// ============================================

async function handleGrantAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода (ADMIN_LEVELS) могут выдавать права.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var level = extractLevel(parsed.firstLine);
  if (!level || level < 1 || level > 10) {
    return sendMessage(chatId, '❌ Укажите уровень админки от 1 до 10 (например: <code>/выдатьадмин @id 8</code>).', message.message_id);
  }

  var saved = await setChatAdminLevel(env, chatId, target.id, level);
  if (!saved) {
    return sendMessage(chatId, '❌ Не удалось сохранить права (KV не привязан). Привяжите pravaNACommands к воркеру.', message.message_id);
  }

  await sendMessage(
    chatId,
    '✅ <b>Админ права выданы</b>\n' +
    '👤 <b>Пользователь:</b> ' + userMention(target) + '\n' +
    '🎖️ <b>Уровень:</b> ' + level + '\n' +
    '📝 <b>Причина:</b> ' + extractReason(parsed.lines),
    message.message_id
  );
}

async function handleRevokeAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода (ADMIN_LEVELS) могут забирать права.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var data = await getUserData(env, chatId, target.id);
  var hadAdmin = data.adminLevel !== null;
  await deleteChatAdmin(env, chatId, target.id);

  if (hadAdmin) {
    await sendMessage(
      chatId,
      '✅ <b>Админ права удалены</b>\n' +
      '👤 <b>Пользователь:</b> ' + userMention(target) + '\n' +
      '📝 <b>Причина:</b> ' + extractReason(parsed.lines),
      message.message_id
    );
  } else {
    await sendMessage(chatId, 'ℹ️ У пользователя не было админ-прав в этом чате.');
  }
}

// ============================================
// ПРАВА НА КОМАНДЫ (датьправо / забратьправо / моиправа / чужоправа)
// ============================================

async function handleGrantPermission(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут выдавать права на команды.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var cmdMatch = parsed.firstLine.match(/\b(бан|кик|мут|варн|разбан|размут|снятьварн|снятьварны)\b/i);
  if (!cmdMatch) {
    return sendMessage(
      chatId,
      '❌ Укажите команду для разрешения (бан, кик, мут, варн, разбан, размут, снятьварн, снятьварны).\nПример: <code>/датьправо @id бан</code>',
      message.message_id
    );
  }

  var command = cmdMatch[1].toLowerCase();
  await setPermission(env, chatId, target.id, command, true);

  await sendMessage(
    chatId,
    '🔐 <b>Право выдано</b>\n' +
    '👤 <b>Пользователь:</b> ' + userMention(target) + '\n' +
    '🛠️ <b>Команда:</b> /' + command + '\n' +
    '📝 <b>Причина:</b> ' + extractReason(parsed.lines),
    message.message_id
  );
}

async function handleRevokePermission(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут забирать права на команды.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  var cmdMatch = parsed.firstLine.match(/\b(бан|кик|мут|варн|разбан|размут|снятьварн|снятьварны)\b/i);
  if (!cmdMatch) {
    return sendMessage(
      chatId,
      '❌ Укажите команду (бан, кик, мут, варн, разбан, размут, снятьварн, снятьварны).\nПример: <code>/забратьправо @id бан</code>',
      message.message_id
    );
  }

  var command = cmdMatch[1].toLowerCase();
  await setPermission(env, chatId, target.id, command, false);

  await sendMessage(
    chatId,
    '🔓 <b>Право удалено</b>\n' +
    '👤 <b>Пользователь:</b> ' + userMention(target) + '\n' +
    '🛠️ <b>Команда:</b> /' + command + '\n' +
    '📝 <b>Причина:</b> ' + extractReason(parsed.lines),
    message.message_id
  );
}

async function handleViewPermissions(message, senderId, chatId, env) {
  var level = await getChatAdminLevel(env, chatId, senderId);
  if (!isGlobalAdmin(senderId) && (!(level !== undefined && level >= 3))) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nПросмотр прав доступен с 3 уровня админки.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);
  var viewSelf = !target || !target.id;
  var viewUserId = viewSelf ? senderId : target.id;

  var data = await getUserData(env, chatId, viewUserId);
  var adminLevel = await getChatAdminLevel(env, chatId, viewUserId);

  var mention = viewSelf ? 'Вы' : userMention({ id: viewUserId, username: target ? target.username || null : null });

  var text = '🔐 <b>Права пользователя</b>\n👤 <b>' + mention + '</b>\n';
  text += '🎖️ <b>Уровень админки:</b> ' + (adminLevel !== undefined ? adminLevel : 'нет') + '\n';
  text += '🛡️ <b>Иммунитет:</b> ' + (data.immune ? 'да' : 'нет') + '\n';
  text += '🛠️ <b>Разрешённые команды:</b>\n';

  if (data.commands && data.commands.length > 0) {
    for (var i = 0; i < data.commands.length; i++) {
      text += '• /' + data.commands[i] + '\n';
    }
  } else {
    text += '• нет\n';
  }

  text += '\n📝 <b>Причина:</b> ' + extractReason(parsed.lines);
  await sendMessage(chatId, text, message.message_id);
}

// ============================================
// ИММУНИТЕТ (только админы из кода)
// ============================================

async function handleImmunity(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут выдавать иммунитет.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, '❌ Глобальному администратору из кода иммунитет не требуется.');
  }

  await setImmunity(env, chatId, target.id, true);

  await sendMessage(
    chatId,
    '🛡️ <b>Иммунитет выдан</b>\n' +
    '👤 <b>Пользователь:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + extractReason(parsed.lines) + '\n' +
    '⚠️ Пользователь защищён от всех команд модерации, кроме команд глобальных администраторов из кода.',
    message.message_id
  );
}

async function handleRevokeImmunity(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут снимать иммунитет.\nВаш ID: <code>' + (senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  var parsed = parseCommand(message.text);
  var target = await resolveTarget(message, env);

  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  await setImmunity(env, chatId, target.id, false);

  await sendMessage(
    chatId,
    '🔓 <b>Иммунитет снят</b>\n' +
    '👤 <b>Пользователь:</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + extractReason(parsed.lines),
    message.message_id
  );
}

// ============================================
// КОМАНДА ПОМОЩЬ (фильтрация по уровню админки)
// ============================================

async function handleHelp(message, senderId, chatId, env) {
  try {
    var senderLevel = await getChatAdminLevel(env, chatId, senderId);
    var isGlobal = isGlobalAdmin(senderId);

    var lines = [];
    lines.push('┌─────────────────────────────┐');
    lines.push('│     🤖 БОТ МОДЕРАЦИИ        │');
    lines.push('│   Cloudflare Workers        │');
    lines.push('└─────────────────────────────┘');
    lines.push('');

    if (isGlobal) {
      lines.push('👑 <b>Статус:</b> Глобальный администратор (из кода)');
      lines.push('🔓 Доступны ВСЕ команды');
      lines.push('');
      lines.push('📜 <b>Команды наказания</b> (вторая строка — причина):');
      lines.push('/бан @id <b>10 сек / 10 мин / 2 часа / 7 дней / 1 месяцев / 1 лет</b>');
      lines.push('/мут @id <b>10 сек / 30 мин / 1 час / 1 день</b>');
      lines.push('/кик @id');
      lines.push('/варн @id');
      lines.push('');
      lines.push('🔓 <b>Снятие наказаний</b>:');
      lines.push('/разбан @id');
      lines.push('/размут @id');
      lines.push('/снятьварн @id (1 варн)');
      lines.push('/снятьварны @id (все варны)');
      lines.push('');
      lines.push('🔐 <b>Права на команды</b>:');
      lines.push('/датьправо @id <команда>');
      lines.push('/забратьправо @id <команда>');
      lines.push('/моиправа');
      lines.push('/чужоправа @id');
      lines.push('');
      lines.push('🛡️ <b>Иммунитет</b>:');
      lines.push('/иммунитет @id');
      lines.push('/снятьиммунитет @id');
      lines.push('');
      lines.push('👑 <b>Админ чата</b>:');
      lines.push('/выдатьадмин @id <уровень 1-10>');
      lines.push('/забратьадмин @id');
    } else if (senderLevel !== undefined && senderLevel >= 1) {
      lines.push('🎖️ <b>Статус:</b> Администратор чата, уровень ' + senderLevel);
      lines.push('');

      var shownAny = false;

      if (senderLevel >= 3) {
        lines.push('🔐 <b>Права (уровень 3+):</b>');
        lines.push('/моиправа');
        lines.push('/чужоправа @id');
        shownAny = true;
      }

      if (senderLevel >= 8) {
        if (shownAny) lines.push('');
        lines.push('🔇 <b>Мут / Варн (уровень 8+):</b>');
        lines.push('/мут @id <время>');
        lines.push('/варн @id');
        lines.push('/размут @id');
        lines.push('/снятьварн @id');
        lines.push('/снятьварны @id');
        shownAny = true;
      }

      if (senderLevel >= 9) {
        if (shownAny) lines.push('');
        lines.push('👢 <b>Кик (уровень 9+):</b>');
        lines.push('/кик @id');
        shownAny = true;
      }

      if (senderLevel >= 10) {
        if (shownAny) lines.push('');
        lines.push('🔨 <b>Бан (уровень 10+):</b>');
        lines.push('/бан @id <время>');
        lines.push('/разбан @id');
        shownAny = true;
      }

      if (!shownAny) {
        lines.push('ℹ️ У вас нет доступных модераторских команд.');
      }

      lines.push('');
      lines.push('💡 <b>Примеры использования:</b>');
      lines.push('/бан @frontnederVTG 7 дней');
      lines.push('Спам в чате');
      lines.push('/мут @frontnederVTG 10 минут');
      lines.push('Реклама');
      lines.push('/варн @frontnederVTG');
      lines.push('Нарушение правил');
    } else {
      var perms = await getUserData(env, chatId, senderId);
      var hasAnyPerms = perms.commands && perms.commands.length > 0;

      lines.push('👤 <b>Статус:</b> Участник чата');
      if (hasAnyPerms) {
        lines.push('🔐 У вас выданы права на команды:');
        for (var i = 0; i < perms.commands.length; i++) {
          lines.push('• /' + perms.commands[i]);
        }
      } else {
        lines.push('ℹ️ У вас нет админ-прав и выданных разрешений.');
      }
      lines.push('');
      lines.push('💡 Вы можете использовать только те команды, на которые у вас есть право.');
    }

    lines.push('');
    lines.push('⚠️ <b>Защита:</b> команды нельзя применять к глобальным администраторам из кода и пользователям с иммунитетом.');
    lines.push('');
    lines.push('📋 <b>Поддерживаемые форматы цели:</b>');
    lines.push('• @username (например @frontnederVTG)');
    lines.push('• Числовой ID (например 5470857541)');
    lines.push('• Ответ на сообщение пользователя');
    lines.push('');
    lines.push('Команды работают с префиксом /, $ или без него.');

    await sendMessage(chatId, lines.join('\n'), message.message_id);
  } catch (e) {
    console.error('Ошибка в handleHelp:', e);
    try {
      await sendMessage(chatId, '❌ Ошибка при формировании меню помощи. Попробуйте ещё раз.');
    } catch (e2) {
      // молча игнорируем
    }
  }
}

// ============================================
// ВРЕМЯ НАКАЗАНИЙ (nakazaniaSrок)
// ============================================
// Ключ: "mute:{chatId}:{userId}" или "ban:{chatId}:{userId}"
// Значение: строка с unix timestamp

async function savePunishmentExpiry(env, chatId, userId, type, untilDate) {
  const nakaz = env.nakazaniaSrок;
  if (!nakaz) return false;
  return kvPut(nakaz, type + ':' + chatId + ':' + userId, String(untilDate));
}

async function removePunishmentExpiry(env, chatId, userId, type) {
  const nakaz = env.nakazaniaSrок;
  if (!nakaz) return false;
  return kvDelete(nakaz, type + ':' + chatId + ':' + userId);
}

// Снятие ограничений через Telegram API при истечении наказания
async function expirePunishment(env, chatId, userId, type) {
  if (type === 'mute') {
    await telegramApi('restrictChatMember', {
      chat_id: chatId,
      user_id: userId,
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
  } else if (type === 'ban') {
    await telegramApi('unbanChatMember', { chat_id: chatId, user_id: userId });
  }
}

// Уведомление об истёкших наказаниях для конкретного чата (при сообщении)
async function notifyExpiredPunishmentsChat(chatId, env) {
  const nakaz = env.nakazaniaSrок;
  if (!nakaz) return;

  var now = Math.floor(Date.now() / 1000);
  var prefixes = ['mute:' + chatId + ':', 'ban:' + chatId + ':'];

  for (var p = 0; p < prefixes.length; p++) {
    var prefix = prefixes[p];
    var keys = await kvListKeys(nakaz, prefix);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var value = await kvGet(nakaz, key);
      var untilDate = value ? parseInt(value, 10) : 0;
      if (untilDate > 0 && now >= untilDate) {
        var parts = key.split(':');
        // mute:{chatId}:{userId}
        var type = parts[0];
        var targetUserId = parts[parts.length - 1];

        // Снимаем ограничение через Telegram API
        await expirePunishment(env, chatId, parseInt(targetUserId, 10), type);

        // Уведомляем в чате
        await sendMessage(
          chatId,
          type === 'mute'
            ? '⏰ <b>Мут истёк</b>\nПользователь <code>' + targetUserId + '</code> снова может писать в чате.'
            : '⏰ <b>Временный бан истёк</b>\nПользователь <code>' + targetUserId + '</code> может снова зайти в чат.'
        );

        await kvDelete(nakaz, key);
      }
    }
  }
}

// ============================================
// CRON TRIGGER (проверка истёкших наказаний)
// ============================================
async function runExpiredPunishmentsCheck(env) {
  const nakaz = env.nakazaniaSrок;
  if (!nakaz) return;

  var now = Math.floor(Date.now() / 1000);
  var keys = await kvListKeys(nakaz, '');

  var punishData = [];

  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var parts = key.split(':');
    if (parts.length < 3) continue;
    var type = parts[0];
    if (type !== 'mute' && type !== 'ban') continue;
    var chatId = parts[1];
    var userId = parts[2];
    punishData.push({ key: key, type: type, chatId: chatId, userId: userId });
  }

  for (var j = 0; j < punishData.length; j++) {
    var item = punishData[j];
    var value = await kvGet(nakaz, item.key);
    var untilDate = value ? parseInt(value, 10) : 0;
    if (untilDate > 0 && now >= untilDate) {
      // Снимаем ограничение через Telegram API
      await expirePunishment(env, item.chatId, parseInt(item.userId, 10), item.type);

      // Уведомляем в чате
      await sendMessage(
        item.chatId,
        item.type === 'mute'
          ? '⏰ <b>Мут истёк</b>\nПользователь <code>' + item.userId + '</code> снова может писать в чате.'
          : '⏰ <b>Временный бан истёк</b>\nПользователь <code>' + item.userId + '</code> может снова зайти в чат.'
      );

      await kvDelete(nakaz, item.key);
    }
  }
}

// ============================================
// ОБРАБОТЧИК ВХОДЯЩИХ СООБЩЕНИЙ
// ============================================
async function processMessage(message, env) {
  if (!message || !message.text) return;

  var chatId = message.chat && message.chat.id;
  if (chatId) {
    await notifyExpiredPunishmentsChat(chatId, env);
  }

  var parsed = parseCommand(message.text);
  if (!parsed) return;

  var senderId = message.from && message.from.id;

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
      await handleHelp(message, senderId, chatId, env);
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

    var url = new URL(request.url);

    if (request.method === 'GET') {
      return new Response('Telegram бот работает. Используйте POST на /telegram-webhook для вебхука.', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    if (request.method === 'POST' && url.pathname === WEBHOOK_PATH) {
      try {
        var update = await request.json();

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

  async scheduled(controller, env, ctx) {
    if (env && env.BOT_TOKEN) {
      globalThis.BOT_TOKEN = env.BOT_TOKEN;
    }
    await runExpiredPunishmentsCheck(env);
  },
};
