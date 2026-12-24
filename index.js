// ============================================
// Телеграм-бот для Cloudflare Workers (JavaScript)
// ============================================
// KV-хранилища (привязки в wrangler.toml):
//   pravaNACommands -> права на команды + иммунитет + админ-уровень чата
//                      + кэш username -> id пользователей (для команд по @username)
//   nakazaniaSrok   -> сроки наказаний (мут, бан) и счётчики варнов
//   Bugs            -> баг-репорты (команда /багрепорт)
//
// Cron Trigger: каждую минуту проверяет истёкшие наказания,
// снимает их и отправляет уведомление с тегом пользователя.
// ============================================

// Токен бота от @BotFather (в продакшене задаётся секретом Cloudflare BOT_TOKEN).
const BOT_TOKEN = 'ВАШ_ТОКЕН_БОТА';

// Путь вебхука.
const WEBHOOK_PATH = '/telegram-webhook';

// ============================================
// БОГИ (дада я)
// ============================================
const ADMIN_LEVELS = {
  '5470857541': 10, //! Мой акк
};

// ============================================
// КОНСТАНТЫ ВРЕМЕНИ И ПРАВ И ПРОЧА ХУЙНЯ
// ============================================





// Telegram считает ограничение бессрочным, если оно меньше 30 секунд
// или больше 366 дней. Для сроков больше 366 дней ставим бессрочное
// наказание и снимаем его сами через cron по сроку из KV.
const MIN_TG_DURATION = 30;
const MAX_TG_DURATION = 366 * 24 * 60 * 60;
const MAX_DURATION = 100 * 365 * 24 * 60 * 60;

const MUTED_PERMISSIONS = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_change_info: false,
  can_invite_users: false,
  can_pin_messages: false,
  can_manage_topics: false,
};

const FULL_PERMISSIONS = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_change_info: true,
  can_invite_users: true,
  can_pin_messages: true,
  can_manage_topics: true,
};

// Команды, которые можно выдавать через /датьправо.
const PERMISSION_COMMANDS = [
  'бан', 'кик', 'мут', 'варн',
  'разбан', 'размут', 'снятьварн', 'снятьварны',
];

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
// ОБЩИЕ ХЕЛПЕРЫ
// ============================================
function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function kvGet(namespace, key) {
  if (!namespace) return null;
  return namespace.get(key);
}

async function kvPut(namespace, key, value, options) {
  if (!namespace) return false;
  if (options) await namespace.put(key, value, options);
  else await namespace.put(key, value);
  return true;
}

async function kvDelete(namespace, key) {
  if (!namespace) return false;
  await namespace.delete(key);
  return true;
}

// Список ключей с постраничной загрузкой (KV отдаёт максимум 1000 ключей за раз).
async function kvListKeys(namespace, prefix) {
  if (!namespace) return [];
  const result = [];
  let cursor;
  do {
    const options = { prefix: prefix || '' };
    if (cursor) options.cursor = cursor;
    const list = await namespace.list(options);
    const keys = list.keys || [];
    for (const item of keys) result.push(item.name);
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);
  return result;
}

// ============================================
// ПРАВА НА КОМАНДЫ + ИММУНИТЕТ + АДМИНКА ЧАТА (pravaNACommands)
// ============================================
// Ключ: "{chatId}:{userId}"
// Значение: JSON { commands: [...], immune: bool, adminLevel: number|null }

async function getUserData(env, chatId, userId) {
  const prava = env && env.pravaNACommands;
  const value = await kvGet(prava, chatId + ':' + userId);
  if (!value) return { commands: [], immune: false, adminLevel: null };
  try {
    const data = JSON.parse(value);
    return {
      commands: Array.isArray(data.commands) ? data.commands : [],
      immune: data.immune === true,
      adminLevel: data.adminLevel !== undefined && data.adminLevel !== null ? data.adminLevel : null,
    };
  } catch (e) {
    return { commands: [], immune: false, adminLevel: null };
  }
}

async function saveUserData(env, chatId, userId, data) {
  const prava = env && env.pravaNACommands;
  return kvPut(prava, chatId + ':' + userId, JSON.stringify(data));
}

async function hasPermission(env, chatId, userId, command) {
  const data = await getUserData(env, chatId, userId);
  return data.commands.indexOf(command) !== -1;
}

async function addPermissions(env, chatId, userId, commands) {
  const data = await getUserData(env, chatId, userId);
  for (const command of commands) {
    if (data.commands.indexOf(command) === -1) data.commands.push(command);
  }
  return saveUserData(env, chatId, userId, data);
}

async function removePermissions(env, chatId, userId, commands) {
  const data = await getUserData(env, chatId, userId);
  if (!commands) {
    data.commands = [];
  } else {
    data.commands = data.commands.filter(function(c) { return commands.indexOf(c) === -1; });
  }
  return saveUserData(env, chatId, userId, data);
}

function isGlobalAdmin(userId) {
  return ADMIN_LEVELS[String(userId)] !== undefined;
}

function getGlobalAdminLevel(userId) {
  return ADMIN_LEVELS[String(userId)];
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
// ПРОВЕРКА ДОСТУПА К КОМАНДЕ
// ============================================
async function canUseCommand(userId, chatId, cmd, env) {
  if (isGlobalAdmin(userId)) return true;

  const level = await getChatAdminLevel(env, chatId, userId);
  const required = COMMAND_MIN_LEVEL[cmd];
  if (level !== undefined && required !== undefined && level >= required) return true;

  return hasPermission(env, chatId, userId, cmd);
}

// ============================================
// ЗАЩИТА ЦЕЛИ (глобальные админы, иммунитет, иерархия админов чата)
// ============================================
// Код-админы (ADMIN_LEVELS) могут применять команды к любой цели.
// Для остальных:
//   - нельзя трогать глобальных админов из кода;
//   - нельзя трогать пользователей с иммунитетом;
//   - нельзя наказывать админов чата с уровнем выше или равным своему.
async function checkTargetProtection(senderId, targetId, chatId, env, isPunishment) {
  if (targetId === null || targetId === undefined) return null;
  if (isGlobalAdmin(senderId)) return null;

  if (isGlobalAdmin(targetId)) {
    return '🛡️ <b>Нельзя применять команды к глобальному администратору из кода.</b>\n' + userLink(targetId) + ' защищён на уровне кода.';
  }

  if (await hasImmunity(env, chatId, targetId)) {
    return '🛡️ <b>' + userLink(targetId) + ' имеет иммунитет.</b>\nКоманда не может быть применена. Иммунитет снимает только администратор из кода.';
  }

  if (isPunishment) {
    const targetLevel = await getChatAdminLevel(env, chatId, targetId);
    if (targetLevel !== undefined) {
      const senderLevel = await getChatAdminLevel(env, chatId, senderId);
      const effectiveSenderLevel = senderLevel === undefined ? 0 : senderLevel;
      if (targetLevel >= effectiveSenderLevel) {
        return '🛡️ <b>Нельзя наказать администратора чата с равным или более высоким уровнем.</b>\n' + userLink(targetId) + ' — администратор чата.';
      }
    }
  }

  return null;
}
// ============================================
// РАЗРЕШЕНИЕ ЦЕЛЕВОГО ПОЛЬЗОВАТЕЛЯ
// ============================================
// Поддерживает:
// 1. Ответ на сообщение
// 2. @username или @числовойID
// 3. Числовой ID
// Telegram Bot API не умеет искать пользователя по @username напрямую,
// поэтому бот запоминает всех, кто писал в чатах (кэш в pravaNACommands),
// ищет среди администраторов чата и пробует getChat для публичных чатов.

function getUserCacheKV(env) {
  return env ? env.pravaNACommands : null;
}

// Сохраняем соответствие username -> id (username в Telegram уникален).
async function cacheKnownUser(env, user) {
  if (!user || !user.id || !user.username) return;
  const kv = getUserCacheKV(env);
  if (!kv) return;
  const key = 'uname:' + String(user.username).toLowerCase();
  try {
    const existing = await kvGet(kv, key);
    if (existing) {
      try {
        const parsed = JSON.parse(existing);
        if (parsed && parsed.id === user.id && String(parsed.username || '').toLowerCase() === String(user.username).toLowerCase()) {
          return;
        }
      } catch (e) {
        // повреждённая запись — перезапишем
      }
    }
    await kvPut(kv, key, JSON.stringify({
      id: user.id,
      username: user.username,
      first_name: user.first_name || null,
    }), { expirationTtl: 30 * 24 * 60 * 60 });
  } catch (e) {
    // кэш не критичен — игнорируем ошибку
  }
}

async function findCachedUserByUsername(env, username, chatId) {
  const kv = getUserCacheKV(env);
  if (!kv) return null;
  const lower = String(username).toLowerCase();
  const key = 'uname:' + lower;
  let raw;
  try {
    raw = await kvGet(kv, key);
  } catch (e) {
    return null;
  }
  if (!raw) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  if (!data || !data.id) return null;

  // Проверяем, что username всё ещё принадлежит этому ID (пользователь мог сменить username).
  if (chatId) {
    try {
      const res = await telegramApi('getChatMember', { chat_id: chatId, user_id: data.id });
      if (res && res.ok && res.result && res.result.user) {
        const actual = res.result.user;
        if (actual.username && actual.username.toLowerCase() === lower) {
          return { id: data.id, username: actual.username, first_name: actual.first_name || data.first_name || null };
        }
        // username изменился — старую привязку удаляем
        await kvDelete(kv, key);
        await cacheKnownUser(env, actual);
        return null;
      }
    } catch (e) {
      // не удалось проверить — используем кэш как есть
    }
  }
  return { id: data.id, username: data.username || username, first_name: data.first_name || null };
}

async function findChatAdminByUsername(chatId, username) {
  if (!chatId) return null;
  try {
    const res = await telegramApi('getChatAdministrators', { chat_id: chatId });
    if (res && res.ok && Array.isArray(res.result)) {
      const lower = String(username).toLowerCase();
      for (const member of res.result) {
        const user = member && member.user;
        if (user && user.username && user.username.toLowerCase() === lower) {
          return { id: user.id, username: user.username, first_name: user.first_name || null };
        }
      }
    }
  } catch (e) {
    // игнорируем
  }
  return null;
}

// Если известен только числовой ID — запрашиваем данные пользователя в чате,
// чтобы в логах и уведомлениях показывался @username вместо цифрового ID.
async function enrichTargetUser(target, chatId, env) {
  if (!target || !target.id) return target;
  if (env) await cacheKnownUser(env, target);
  if (target.username || !chatId) return target;
  try {
    const res = await telegramApi('getChatMember', { chat_id: chatId, user_id: target.id });
    if (res && res.ok && res.result && res.result.user) {
      const user = res.result.user;
      if (env) await cacheKnownUser(env, user);
      return {
        id: target.id,
        username: user.username || target.username || null,
        first_name: user.first_name || target.first_name || null,
      };
    }
  } catch (e) {
    // не удалось получить данные — оставляем цель как есть
  }
  return target;
}

async function resolveTarget(message, env) {
  const chatId = message.chat && message.chat.id;

  // Ищем цель только в первой строке (причина во второй строке не учитывается).
  const firstLine = String(message.text || '').split('\n')[0];

  // 1. Сначала ищем @username или @числовойID в первой строке.
  const usernameMatch = firstLine.match(/@([A-Za-z0-9_]+)/);
  let unresolvedUsername = null;
  if (usernameMatch) {
    const username = usernameMatch[1];
    const numeric = username.match(/^(\d{5,})$/);
    if (numeric) {
      return enrichTargetUser({ id: parseInt(numeric[1], 10), username: null, first_name: null }, chatId, env);
    }

    // 1.1. Пользователь уже писал в чатах бота — берём из кэша.
    const cached = await findCachedUserByUsername(env, username, chatId);
    if (cached) return cached;

    // 1.2. Может быть администратором этого чата.
    const admin = await findChatAdminByUsername(chatId, username);
    if (admin) {
      await cacheKnownUser(env, admin);
      return admin;
    }

    // 1.3. Публичные чаты/каналы (для обычных пользователей Telegram обычно возвращает ошибку).
    try {
      const chatResult = await telegramApi('getChat', { chat_id: '@' + username });
      if (chatResult.ok && chatResult.result && chatResult.result.id) {
        return {
          id: chatResult.result.id,
          username: chatResult.result.username || username,
          first_name: chatResult.result.first_name || null,
        };
      }
    } catch (e) {
      // игнорируем ошибку — пробуем другие способы
    }

    unresolvedUsername = username;
  }

  // 2. Если @username не найден (или его нет) — пробуем числовой ID из первой строки.
  const idMatch = firstLine.match(/\b(\d{5,})\b/);
  if (idMatch) {
    return enrichTargetUser({ id: parseInt(idMatch[1], 10), username: null, first_name: null }, chatId, env);
  }

  // 3. Если ID нет — берём автора сообщения, на которое ответили.
  if (message.reply_to_message && message.reply_to_message.from) {
    return enrichTargetUser(message.reply_to_message.from, chatId, env);
  }

  // 4. Если был указан @username, но найти его не удалось — вернём его для понятной ошибки.
  if (unresolvedUsername) {
    return { id: null, username: unresolvedUsername, first_name: null };
  }

  return null;
}

function userMention(target) {
  if (!target) return 'неизвестный пользователь';
  const id = target.id;
  const displayName = target.username ? '@' + target.username : (target.first_name || null);
  if (id) {
    return '<a href="tg://user?id=' + id + '">' + escapeHtml(displayName || String(id)) + '</a>';
  }
  if (target.username) return '@' + escapeHtml(target.username);
  return escapeHtml('неизвестный пользователь');
}

// Кликабельное слово «Пользователь» со ссылкой на профиль.
function userLink(target) {
  const id = target && typeof target === 'object' ? target.id : target;
  if (!id) return 'Пользователь';
  return '<a href="tg://user?id=' + id + '">Пользователь</a>';
}

function extractReason(lines) {
  if (lines && lines.length > 1) {
    const reason = lines.slice(1).join('\n').trim();
    if (reason) return reason;
  }
  return 'Причина не указана';
}

function extractLevel(text) {
  const match = String(text || '').match(/\b([1-9]|10)\b/);
  return match ? parseInt(match[1], 10) : null;
}

// ============================================
// ДЛИТЕЛЬНОСТЬ
// ============================================
// Поддерживает: секунды, минуты, часы, дни, недели, месяцы, годы
// и сокращения (с, сек, м, мин, ч, д, дн, нед, мес, мц, г, лет).
// Ищем только в первой строке (причина во второй строке не учитывается).
const DURATION_UNIT_SOURCE =
  'секунд[а-яё]*|минут[а-яё]*|недел[а-яё]*|месяц[а-яё]*|день|час[а-яё]*|год[а-яё]*|' +
  'сек|мин|нед|дн[а-яё]*|мес|мц|лет|с|м|ч|д|г';

const DURATION_REGEX = new RegExp(
  '(\\d+)\\s*(' + DURATION_UNIT_SOURCE + ')\\.?(?![а-яёa-z])',
  'gi'
);

function durationUnitToSeconds(unit) {
  if (unit === 'с' || unit.startsWith('сек')) return 1;
  if (unit === 'м' || unit.startsWith('мин')) return 60;
  if (unit === 'ч' || unit.startsWith('час')) return 3600;
  if (unit === 'д' || unit === 'день' || unit.startsWith('дн')) return 86400;
  if (unit === 'нед' || unit.startsWith('недел')) return 7 * 86400;
  if (unit === 'мц' || unit.startsWith('мес')) return 30 * 86400;
  if (unit === 'г' || unit === 'лет' || unit.startsWith('год')) return 365 * 86400;
  return 0;
}

function parseDuration(text) {
  if (!text) return null;
  const firstLine = String(text).split('\n')[0].replace(/^[\/\$]/, '').trim();
  const tokens = firstLine.split(/\s+/);
  if (tokens.length > 0) tokens.shift(); // убираем саму команду
  // Убираем @упоминания (в них могут быть цифры и латинские буквы)
  const sanitized = tokens.filter(function(t) { return !t.startsWith('@'); }).join(' ').toLowerCase();
  if (!sanitized) return null;

  DURATION_REGEX.lastIndex = 0;
  let total = 0;
  let match;
  while ((match = DURATION_REGEX.exec(sanitized)) !== null) {
    const amount = parseInt(match[1], 10);
    const factor = durationUnitToSeconds(match[2].toLowerCase());
    if (amount > 0 && factor > 0) total += amount * factor;
  }

  if (total <= 0) return null;
  return Math.min(total, MAX_DURATION);
}

function pluralize(n, forms) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return forms[0];
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
  return forms[2];
}

function formatDuration(seconds) {
  if (!seconds) return 'навсегда';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts = [];
  if (days > 0) parts.push(days + ' ' + pluralize(days, ['день', 'дня', 'дней']));
  if (hours > 0) parts.push(hours + ' ' + pluralize(hours, ['час', 'часа', 'часов']));
  if (minutes > 0) parts.push(minutes + ' ' + pluralize(minutes, ['минута', 'минуты', 'минут']));
  if (secs > 0 && days === 0) parts.push(secs + ' ' + pluralize(secs, ['секунда', 'секунды', 'секунд']));

  return parts.join(' ') || 'навсегда';
}

// Готовит срок для Telegram API.
// Возвращает { seconds, until, untilForApi } или null.
function prepareDuration(durationSeconds) {
  if (!durationSeconds) return null;
  const seconds = Math.min(Math.max(durationSeconds, MIN_TG_DURATION), MAX_DURATION);
  const now = Math.floor(Date.now() / 1000);
  const until = now + seconds;
  // Для сроков больше 366 дней Telegram считает ограничение бессрочным,
  // поэтому передаём until_date только в допустимых пределах, а снимаем по KV.
  const untilForApi = seconds <= MAX_TG_DURATION ? until : null;
  return { seconds: seconds, until: until, untilForApi: untilForApi };
}

// ============================================
// КОМАНДЫ (синонимы и разбор)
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
  выдатьадмин: 'выдатьадмин', дадатьадмин: 'выдатьадмин', grantadmin: 'выдатьадмин', addadmin: 'выдатьадмин',
  забратьадмин: 'забратьадмин', revokeadmin: 'забратьадмин', removeadmin: 'забратьадмин',
  датьправо: 'датьправо', grantperm: 'датьправо', addperm: 'датьправо',
  забратьправо: 'забратьправо', revokeperm: 'забратьправо', removeperm: 'забратьправо',
  моиправа: 'моиправа', myperms: 'моиправа', просмотретьправа: 'моиправа',
  чужоправа: 'чужоправа', userperms: 'чужоправа',
  иммунитет: 'иммунитет', immunity: 'иммунитет',
  снятьиммунитет: 'снятьиммунитет', removeimmunity: 'снятьиммунитет',
  помощь: 'помощь', help: 'помощь',
  багрепорт: 'багрепорт', bugreport: 'багрепорт', баг: 'багрепорт', reportbug: 'багрепорт',
  багрепорты: 'багрепорты', bugreports: 'багрепорты', баги: 'багрепорты'
};

function normalizeCmd(raw) {
  const key = String(raw || '').toLowerCase().replace(/_/g, '');
  return CMD_ALIASES[key] || key;
}

// Превращает текст в структуру команды.
// Поддерживает префиксы: /, $, или без префикса.
function parseCommand(text) {
  if (!text) return null;
  const cleaned = text.trim();
  const withoutPrefix = cleaned.replace(/^[\/\$]/, '').trim();
  const lines = withoutPrefix.split('\n');
  const firstLine = lines[0];
  const cmdMatch = firstLine.match(/^([а-яёa-z_]+)/i);
  if (!cmdMatch) return null;

  return {
    cmd: normalizeCmd(cmdMatch[1]),
    rawCmd: cmdMatch[1].toLowerCase(),
    firstLine: firstLine,
    lines: lines,
  };
}

// Достаёт из первой строки все команды, которые можно выдавать/забирать.
function extractPermissionCommands(firstLine) {
  const tokens = String(firstLine || '').toLowerCase().replace(/^[\/\$]/, '').split(/[\s,]+/);
  const found = [];
  for (const token of tokens) {
    const normalized = normalizeCmd(token);
    if (PERMISSION_COMMANDS.indexOf(normalized) !== -1 && found.indexOf(normalized) === -1) {
      found.push(normalized);
    }
  }
  return found;
}

// ============================================
// TELEGRAM API
// ============================================
function applyEnv(env) {
  if (env && env.BOT_TOKEN) {
    globalThis.BOT_TOKEN = env.BOT_TOKEN;
  } else if (!globalThis.BOT_TOKEN) {
    globalThis.BOT_TOKEN = BOT_TOKEN;
  }
}

async function telegramApi(method, body) {
  if (body === undefined) body = {};
  const url = 'https://api.telegram.org/bot' + (globalThis.BOT_TOKEN || BOT_TOKEN) + '/' + method;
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
  if (replyToMessageId) body.reply_to_message_id = replyToMessageId;
  return telegramApi('sendMessage', body);
}
// ============================================
// СРОКИ НАКАЗАНИЙ И ВАРНЫ (nakazaniaSrok)
// ============================================
// Ключи:
//   mute:{chatId}:{userId} -> JSON { issuedAt, until, name, username, reason, by, byId }
//   ban:{chatId}:{userId}  -> JSON { issuedAt, until, name, username, reason, by, byId }
//   (issuedAt — дата выдачи наказания в формате ДД/ММ/ГГГГ,
//    by — @username модератора, byId — его цифровой ID)
//   warn:{chatId}:{userId} -> строка с количеством варнов
function getPunishmentKV(env) {
  return env ? env.nakazaniaSrok : null;
}

// @username модератора (если username нет — fallback на числовой ID).
function getModeratorUsername(message, senderId) {
  const from = message && message.from;
  if (from && from.username) return '@' + from.username;
  return senderId ? String(senderId) : null;
}

async function savePunishment(env, chatId, userId, type, until, target, reason, byUsername, byId) {
  const kv = getPunishmentKV(env);
  if (!kv) return false;
  const payload = {
    issuedAt: formatDateDDMMYYYY(Date.now()),
    until: until,
    untilDate: formatDateDDMMYYYY(until * 1000),
    name: target && target.first_name ? target.first_name : null,
    username: target && target.username ? target.username : null,
    reason: reason || null,
    by: byUsername || null,
    byId: byId || null,
  };
  return kvPut(kv, type + ':' + chatId + ':' + userId, JSON.stringify(payload));
}

async function removePunishment(env, chatId, userId, type) {
  return kvDelete(getPunishmentKV(env), type + ':' + chatId + ':' + userId);
}

function parsePunishmentValue(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.until) {
      return {
        until: parseInt(parsed.until, 10),
        issuedAt: parsed.issuedAt || null,
        untilDate: parsed.untilDate || null,
        name: parsed.name || null,
        username: parsed.username || null,
        reason: parsed.reason || null,
        by: parsed.by || null,
        byId: parsed.byId || null,
      };
    }
  } catch (e) {
    // старый формат — просто число
  }
  const numeric = parseInt(raw, 10);
  if (Number.isFinite(numeric) && numeric > 0) return { until: numeric, name: null, username: null, reason: null };
  return null;
}

async function getWarnCount(env, chatId, userId) {
  const raw = await kvGet(getPunishmentKV(env), 'warn:' + chatId + ':' + userId);
  const count = raw ? parseInt(raw, 10) : 0;
  return Number.isFinite(count) && count > 0 ? count : 0;
}

async function setWarnCount(env, chatId, userId, count) {
  const kv = getPunishmentKV(env);
  const key = 'warn:' + chatId + ':' + userId;
  if (count <= 0) return kvDelete(kv, key);
  return kvPut(kv, key, String(count));
}

// ============================================
// ОБЩАЯ ПРОВЕРКА ДОСТУПА И ЦЕЛИ
// ============================================
async function checkAccessAndTarget(message, senderId, chatId, env, cmd, usage, isPunishment) {
  if (!(await canUseCommand(senderId, chatId, cmd, env))) {
    const required = COMMAND_MIN_LEVEL[cmd];
    const levelText = required
      ? 'с ' + required + ' уровня админки или по персональному разрешению'
      : 'по персональному разрешению';
    await sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nКоманда <b>/' + escapeHtml(cmd) + '</b> доступна ' + levelText + '.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
    return null;
  }

  const parsed = parseCommand(message.text);
  if (!parsed) return null;
  const reason = extractReason(parsed.lines);
  const target = await resolveTarget(message, env);

  if (!target || (!target.id && !target.username)) {
    await sendMessage(
      chatId,
      '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.' +
        (usage ? '\nПример: ' + usage : ''),
      message.message_id
    );
    return null;
  }

  if (!target.id) {
    await sendMessage(
      chatId,
      '❌ <b>Не удалось найти ID пользователя @' + escapeHtml(target.username || '') + '.</b>\n' +
      'Telegram не позволяет ботам искать пользователя по @username напрямую.\n' +
      'Бот запоминает тех, кто пишет в чат. Попросите пользователя написать любое сообщение, ' +
      'ответьте на его сообщение или укажите числовой ID.',
      message.message_id
    );
    return null;
  }

  const protection = await checkTargetProtection(senderId, target.id, chatId, env, isPunishment);
  if (protection) {
    await sendMessage(chatId, protection, message.message_id);
    return null;
  }

  return { parsed: parsed, reason: reason, target: target };
}

// ============================================
// КОМАНДЫ МОДЕРАЦИИ
// ============================================
// ============================================
// БАГ-РЕПОРТЫ (KV-привязка Bugs)
// ============================================
// В wrangler.toml:
//   [[kv_namespaces]]
//   binding = "Bugs"
//   id = "..."
// В коде доступно как env.Bugs.
// Ключ: bug:{время в мс (13 цифр)}:{userId}:{messageId}
// Значение: JSON { id, createdAt, chatId, chatTitle, userId, username, firstName, text, reply }

function getBugsKV(env) {
  return env ? env.Bugs : null;
}

function extractCommandBody(text) {
  const cleaned = String(text || '').trim().replace(/^[\/\$]/, '').trim();
  const match = cleaned.match(/^[а-яёa-z_]+/i);
  if (!match) return '';
  return cleaned.slice(match[0].length).trim();
}

function truncateText(value, max) {
  const s = String(value || '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// Форматирует дату в ДД/ММ/ГГГГ (московское время, UTC+3).
function formatDateDDMMYYYY(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') {
    const ready = value.match(/^(\d{2}\/\d{2}\/\d{4})/);
    if (ready) return ready[1];
  }
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return String(value);
  const date = new Date(ms + 3 * 60 * 60 * 1000);
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  return dd + '/' + mm + '/' + date.getUTCFullYear();
}

async function handleBugreport(message, senderId, chatId, env) {
  const kv = getBugsKV(env);
  if (!kv) {
    return sendMessage(
      chatId,
      '❌ <b>Хранилище баг-репортов не подключено.</b>\n' +
      'Добавьте KV-привязку <code>Bugs</code> в wrangler.toml и задеплойте воркер.',
      message.message_id
    );
  }

  const text = extractCommandBody(message.text);
  if (!text) {
    return sendMessage(
      chatId,
      '❌ <b>Опишите баг после команды.</b>\n' +
      'Пример:\n<code>/багрепорт Не работает команда мут</code>',
      message.message_id
    );
  }

  const now = Date.now();
  const id = now + '-' + (senderId || '0');
  const key = 'bug:' + String(now).padStart(13, '0') + ':' + (senderId || '0') + ':' + (message.message_id || '0');

  const reply = message.reply_to_message;
  const replyInfo = reply ? {
    messageId: reply.message_id || null,
    fromId: reply.from ? reply.from.id || null : null,
    text: truncateText(reply.text || reply.caption || '', 1000) || null,
  } : null;

  const report = {
    id: id,
    createdAt: formatDateDDMMYYYY(now),
    chatId: chatId,
    chatTitle: message.chat && message.chat.title ? message.chat.title : null,
    messageId: message.message_id || null,
    userId: senderId || null,
    username: message.from && message.from.username ? message.from.username : null,
    firstName: message.from && message.from.first_name ? message.from.first_name : null,
    text: text,
    reply: replyInfo,
  };

  try {
    await kv.put(key, JSON.stringify(report));
  } catch (e) {
    console.error('Ошибка сохранения баг-репорта в KV Bugs:', e);
    return sendMessage(
      chatId,
      '❌ <b>Не удалось сохранить баг-репорт в KV.</b>\nПроверьте привязку <code>Bugs</code> и попробуйте ещё раз.',
      message.message_id
    );
  }

  await sendMessage(
    chatId,
    '🐞 <b>Баг-репорт успешно отправлен Лелушу!</b>\n' +
    '📝 <b>Описание:</b> ' + escapeHtml(text) + '\n' +
    '🆔 <b>Номер:</b> <code>' + escapeHtml(id) + '</code>',
    message.message_id
  );
}

// Команда: список последних баг-репортов (только код-админы).
async function handleListBugreports(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Список баг-репортов доступен только администраторам из кода.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const kv = getBugsKV(env);
  if (!kv) {
    return sendMessage(
      chatId,
      '❌ <b>Хранилище баг-репортов не подключено.</b>\nДобавьте KV-привязку <code>Bugs</code> в wrangler.toml и задеплойте воркер.',
      message.message_id
    );
  }

  const keys = await kvListKeys(kv, 'bug:');
  if (keys.length === 0) {
    return sendMessage(chatId, '🐞 Баг-репортов пока нет.', message.message_id);
  }

  keys.sort();
  const recent = keys.slice(-5).reverse();
  const lines = [];
  lines.push('🐞 <b>Последние баг-репорты</b> (всего: ' + keys.length + '):');

  for (let i = 0; i < recent.length; i++) {
    const raw = await kvGet(kv, recent[i]);
    if (!raw) continue;
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      data = { id: recent[i], text: raw };
    }
    const authorTarget = { id: data.userId || null, username: data.username || null, first_name: data.firstName || null };
    const author = data.userId
      ? userMention(authorTarget)
      : escapeHtml(data.username ? '@' + data.username : (data.firstName || 'неизвестно'));
    const date = data.createdAt
      ? formatDateDDMMYYYY(data.createdAt)
      : (data.createdAtMs ? formatDateDDMMYYYY(data.createdAtMs) : '—');

    lines.push('');
    lines.push('<b>' + (i + 1) + '. #' + escapeHtml(data.id || recent[i]) + '</b>');
    lines.push('👤 <b>Автор:</b> ' + author);
    lines.push('🗓 <b>Дата:</b> ' + escapeHtml(date));
    if (data.chatTitle) lines.push('💬 <b>Чат:</b> ' + escapeHtml(data.chatTitle));
    lines.push('📝 ' + escapeHtml(truncateText(data.text || '', 300)));
    if (data.reply && data.reply.text) lines.push('↩️ <b>Ответ на:</b> ' + escapeHtml(truncateText(data.reply.text, 150)));
  }

  const text = lines.join('\n');
  let result = await sendMessage(chatId, text, message.message_id);
  if (!result || !result.ok) result = await sendMessage(chatId, text);
  if (!result || !result.ok) {
    console.error('Ошибка отправки списка баг-репортов:', result && result.description);
  }
}
// Команда: Бан (10 уровень). Формат: бан @id <время>, вторая строка — причина.
async function handleBan(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(
    message, senderId, chatId, env, 'бан',
    '<code>/бан @id 7 дней</code>\nСпам в чате', true
  );
  if (!ctx) return;
  const { parsed, reason, target } = ctx;

  const duration = prepareDuration(parseDuration(parsed.firstLine));
  const apiBody = { chat_id: chatId, user_id: target.id };
  if (duration && duration.untilForApi) apiBody.until_date = duration.untilForApi;

  const result = await telegramApi('banChatMember', apiBody);
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при бане:</b> ' + escapeHtml(result.description || 'неизвестная ошибка'), message.message_id);
  }

  if (duration) {
    await savePunishment(env, chatId, target.id, 'ban', duration.until, target, reason, getModeratorUsername(message, senderId), senderId);
  } else {
    await removePunishment(env, chatId, target.id, 'ban');
  }

  await sendMessage(
    chatId,
    '🔨 <b>' + userLink(target) + ' забанен' + (duration ? ' на ' + formatDuration(duration.seconds) : ' навсегда') + '</b>\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

// Команда: Кик (9 уровень). Формат: кик @id, вторая строка — причина.
async function handleKick(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(message, senderId, chatId, env, 'кик', '<code>/кик @id</code>', true);
  if (!ctx) return;
  const { reason, target } = ctx;

  const result = await telegramApi('banChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при кике:</b> ' + escapeHtml(result.description || 'неизвестная ошибка'), message.message_id);
  }
  await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });
  await removePunishment(env, chatId, target.id, 'ban');

  await sendMessage(
    chatId,
    '👢 <b>' + userLink(target) + ' кикнут</b>\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

// Команда: Мут (8 уровень). Формат: мут @id <время>, вторая строка — причина.
async function handleMute(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(
    message, senderId, chatId, env, 'мут',
    '<code>/мут @id 10 минут</code>\nНарушение правил', true
  );
  if (!ctx) return;
  const { parsed, reason, target } = ctx;

  const duration = prepareDuration(parseDuration(parsed.firstLine));
  const apiBody = {
    chat_id: chatId,
    user_id: target.id,
    permissions: MUTED_PERMISSIONS,
  };
  if (duration && duration.untilForApi) apiBody.until_date = duration.untilForApi;

  const result = await telegramApi('restrictChatMember', apiBody);
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при муте:</b> ' + escapeHtml(result.description || 'неизвестная ошибка'), message.message_id);
  }

  if (duration) {
    await savePunishment(env, chatId, target.id, 'mute', duration.until, target, reason, getModeratorUsername(message, senderId), senderId);
  } else {
    await removePunishment(env, chatId, target.id, 'mute');
  }

  await sendMessage(
    chatId,
    '🔇 <b>' + userLink(target) + ' замьючен' + (duration ? ' на ' + formatDuration(duration.seconds) : ' навсегда') + '</b>\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

// Команда: Варн (8 уровень). Формат: варн @id, вторая строка — причина.
// 1 варн = мут 5 минут, 2 варна = мут 30 минут, 3 варна = мут 5 дней.
async function handleWarn(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(message, senderId, chatId, env, 'варн', '<code>/варн @id</code>', true);
  if (!ctx) return;
  const { reason, target } = ctx;

  const currentWarns = await getWarnCount(env, chatId, target.id);
  const newWarns = Math.min(currentWarns + 1, 3);

  let muteSeconds;
  if (newWarns === 1) muteSeconds = 5 * 60;
  else if (newWarns === 2) muteSeconds = 30 * 60;
  else muteSeconds = 5 * 24 * 60 * 60;

  const until = Math.floor(Date.now() / 1000) + muteSeconds;

  const result = await telegramApi('restrictChatMember', {
    chat_id: chatId,
    user_id: target.id,
    permissions: MUTED_PERMISSIONS,
    until_date: until,
  });
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при выдаче варна:</b> ' + escapeHtml(result.description || 'неизвестная ошибка'), message.message_id);
  }

  await setWarnCount(env, chatId, target.id, newWarns);
  await savePunishment(env, chatId, target.id, 'mute', until, target, 'Варн ' + newWarns + '/3: ' + reason, getModeratorUsername(message, senderId), senderId);

  await sendMessage(
    chatId,
    '⚠️ <b>' + userLink(target) + ' получил предупреждение ' + newWarns + '/3</b>\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason) + '\n' +
    '🔇 <b>Мут на ' + formatDuration(muteSeconds) + '</b>',
    message.message_id
  );
}
// ============================================
// СНЯТИЕ НАКАЗАНИЙ
// ============================================

async function handleUnban(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(message, senderId, chatId, env, 'разбан', '<code>/разбан @id</code>', false);
  if (!ctx) return;
  const { reason, target } = ctx;

  const result = await telegramApi('unbanChatMember', { chat_id: chatId, user_id: target.id });
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при разбане:</b> ' + escapeHtml(result.description || 'неизвестная ошибка'), message.message_id);
  }
  await removePunishment(env, chatId, target.id, 'ban');

  await sendMessage(
    chatId,
    '✅ <b>' + userLink(target) + ' разбанен</b>\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

async function handleUnmute(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(message, senderId, chatId, env, 'размут', '<code>/размут @id</code>', false);
  if (!ctx) return;
  const { reason, target } = ctx;

  const result = await telegramApi('restrictChatMember', {
    chat_id: chatId,
    user_id: target.id,
    permissions: FULL_PERMISSIONS,
  });
  if (!result.ok) {
    return sendMessage(chatId, '❌ <b>Ошибка при размуте:</b> ' + escapeHtml(result.description || 'неизвестная ошибка'), message.message_id);
  }
  await removePunishment(env, chatId, target.id, 'mute');

  await sendMessage(
    chatId,
    '🔊 <b>' + userLink(target) + ' размьючен</b>\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

async function handleUnwarn(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(message, senderId, chatId, env, 'снятьварн', '<code>/снятьварн @id</code>', false);
  if (!ctx) return;
  const { reason, target } = ctx;

  const currentWarns = await getWarnCount(env, chatId, target.id);
  const newWarns = Math.max(0, currentWarns - 1);
  await setWarnCount(env, chatId, target.id, newWarns);

  await sendMessage(
    chatId,
    '✅ <b>' + userLink(target) + ' — снят 1 варн</b>\n' +
    '📊 <b>Осталось варнов:</b> ' + newWarns + '/3\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

async function handleUnwarnAll(message, senderId, chatId, env) {
  const ctx = await checkAccessAndTarget(message, senderId, chatId, env, 'снятьварны', '<code>/снятьварны @id</code>', false);
  if (!ctx) return;
  const { reason, target } = ctx;

  await setWarnCount(env, chatId, target.id, 0);

  await sendMessage(
    chatId,
    '🧹 <b>' + userLink(target) + ' — все варны сняты</b>\n' +
    '📊 <b>Варнов осталось:</b> 0/3\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(reason),
    message.message_id
  );
}

// ============================================
// АДМИНКА ЧАТА (только админы из кода)
// ============================================

async function handleGrantAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода (ADMIN_LEVELS) могут выдавать права.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = await resolveTarget(message, env);
  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  const level = extractLevel(parsed.firstLine);
  if (!level || level < 1 || level > 10) {
    return sendMessage(chatId, '❌ Укажите уровень админки от 1 до 10 (например: <code>/выдатьадмин @id 8</code>).', message.message_id);
  }

  const saved = await setChatAdminLevel(env, chatId, target.id, level);
  if (!saved) {
    return sendMessage(chatId, '❌ Не удалось сохранить права (KV pravaNACommands не привязан к воркеру).', message.message_id);
  }

  await sendMessage(
    chatId,
    '👑 <b>Админ-права выданы</b>\n' +
    '👤 <b>' + userLink(target) + ':</b> ' + userMention(target) + '\n' +
    '🎖️ <b>Уровень:</b> ' + level + '\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)),
    message.message_id
  );
}

async function handleRevokeAdmin(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода (ADMIN_LEVELS) могут забирать права.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = await resolveTarget(message, env);
  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  const data = await getUserData(env, chatId, target.id);
  const hadAdmin = data.adminLevel !== null;
  await deleteChatAdmin(env, chatId, target.id);

  if (!hadAdmin) {
    return sendMessage(chatId, 'ℹ️ ' + userLink(target) + ' не имеет админ-прав в этом чате.', message.message_id);
  }

  await sendMessage(
    chatId,
    '👑 <b>Админ-права удалены</b>\n' +
    '👤 <b>' + userLink(target) + ':</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)),
    message.message_id
  );
}

// ============================================
// ПРАВА НА КОМАНДЫ (только админы из кода)
// ============================================

async function handleGrantPermission(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут выдавать права на команды.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = await resolveTarget(message, env);
  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  const commands = extractPermissionCommands(parsed.firstLine);
  if (commands.length === 0) {
    return sendMessage(
      chatId,
      '❌ Укажите команду для разрешения (' + PERMISSION_COMMANDS.join(', ') + ').\nПример: <code>/датьправо @id бан мут</code>',
      message.message_id
    );
  }

  await addPermissions(env, chatId, target.id, commands);

  await sendMessage(
    chatId,
    '🔐 <b>Права выданы</b>\n' +
    '👤 <b>' + userLink(target) + ':</b> ' + userMention(target) + '\n' +
    '🛠️ <b>Команды:</b> ' + commands.map(function(c) { return '/' + c; }).join(', ') + '\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)),
    message.message_id
  );
}

async function handleRevokePermission(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут забирать права на команды.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = await resolveTarget(message, env);
  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  const tokens = parsed.firstLine.toLowerCase().replace(/^[\/\$]/, '').split(/[\s,]+/);
  const removeAll = tokens.indexOf('все') !== -1 || tokens.indexOf('all') !== -1;
  const commands = extractPermissionCommands(parsed.firstLine);

  if (!removeAll && commands.length === 0) {
    return sendMessage(
      chatId,
      '❌ Укажите команду (' + PERMISSION_COMMANDS.join(', ') + ') или слово «все».\nПример: <code>/забратьправо @id бан</code>',
      message.message_id
    );
  }

  await removePermissions(env, chatId, target.id, removeAll ? null : commands);

  await sendMessage(
    chatId,
    '🔓 <b>Права удалены</b>\n' +
    '👤 <b>' + userLink(target) + ':</b> ' + userMention(target) + '\n' +
    '🛠️ <b>Команды:</b> ' + (removeAll ? 'все' : commands.map(function(c) { return '/' + c; }).join(', ')) + '\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)),
    message.message_id
  );
}
// ============================================
// ПРОСМОТР ПРАВ (с 3 уровня админки)
// ============================================

async function handleViewPermissions(message, senderId, chatId, env, forceSelf) {
  const senderLevel = await getChatAdminLevel(env, chatId, senderId);
  if (!(senderLevel !== undefined && senderLevel >= 3)) {
    return sendMessage(
      chatId,
      '❌ <b>Недостаточно прав.</b>\nПросмотр прав доступен с 3 уровня админки.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  let target = null;
  if (!forceSelf) {
    target = await resolveTarget(message, env);
    if (!target || !target.id) {
      return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
    }
  }

  const viewUserId = forceSelf ? senderId : target.id;
  const viewTarget = forceSelf ? message.from : target;

  const data = await getUserData(env, chatId, viewUserId);
  const targetIsGlobal = isGlobalAdmin(viewUserId);

  let adminText;
  if (targetIsGlobal) {
    adminText = '👑 глобальный администратор (уровень ' + getGlobalAdminLevel(viewUserId) + ')';
  } else {
    adminText = data.adminLevel !== null ? String(data.adminLevel) : 'нет';
  }

  let immunityText;
  if (targetIsGlobal) immunityText = 'глобальный (админ из кода)';
  else immunityText = data.immune ? 'да (в этом чате)' : 'нет';

  const lines = [];
  lines.push('🔐 <b>Права</b>');
  lines.push('👤 <b>' + userLink(viewUserId) + ':</b> ' + (viewTarget ? userMention(viewTarget) : 'Вы'));
  lines.push('🎖️ <b>Уровень админки:</b> ' + adminText);
  lines.push('🛡️ <b>Иммунитет:</b> ' + immunityText);
  lines.push('🛠️ <b>Персональные команды:</b>');
  if (data.commands && data.commands.length > 0) {
    for (const command of data.commands) lines.push('• /' + escapeHtml(command));
  } else {
    lines.push('• нет');
  }
  if (parsed.lines.length > 1) {
    lines.push('📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)));
  }

  await sendMessage(chatId, lines.join('\n'), message.message_id);
}

// ============================================
// ИММУНИТЕТ (только админы из кода)
// ============================================

async function handleImmunity(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут выдавать иммунитет.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = await resolveTarget(message, env);
  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  if (isGlobalAdmin(target.id)) {
    return sendMessage(chatId, 'ℹ️ Глобальному администратору из кода иммунитет не требуется — он уже защищён.', message.message_id);
  }

  await setImmunity(env, chatId, target.id, true);

  await sendMessage(
    chatId,
    '🛡️ <b>Иммунитет выдан</b>\n' +
    '👤 <b>' + userLink(target) + ':</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)) + '\n' +
    'ℹ️ ' + userLink(target) + ' защищён от всех команд в этом чате, кроме команд администраторов из кода.',
    message.message_id
  );
}

async function handleRevokeImmunity(message, senderId, chatId, env) {
  if (!isGlobalAdmin(senderId)) {
    return sendMessage(
      chatId,
      '❌ Только администраторы из кода могут снимать иммунитет.\nВаш ID: <code>' + escapeHtml(senderId || 'неизвестен') + '</code>',
      message.message_id
    );
  }

  const parsed = parseCommand(message.text);
  const target = await resolveTarget(message, env);
  if (!target || !target.id) {
    return sendMessage(chatId, '❌ Укажите пользователя: ответьте на его сообщение, напишите числовой ID или @username.', message.message_id);
  }

  await setImmunity(env, chatId, target.id, false);

  await sendMessage(
    chatId,
    '🔓 <b>Иммунитет снят</b>\n' +
    '👤 <b>' + userLink(target) + ':</b> ' + userMention(target) + '\n' +
    '📝 <b>Причина:</b> ' + escapeHtml(extractReason(parsed.lines)),
    message.message_id
  );
}

// ============================================
// КОМАНДА ПОМОЩЬ (с учётом уровня админки)
// ============================================

async function handleHelp(message, senderId, chatId, env) {
  try {
    const isGlobal = isGlobalAdmin(senderId);
    const senderLevel = await getChatAdminLevel(env, chatId, senderId);
    const lines = [];

    lines.push('┌─────────────────────────────┐');
    lines.push('│     🤖 БОТ МОДЕРАЦИИ        │');
    lines.push('└─────────────────────────────┘');
    lines.push('');

    if (isGlobal) {
      lines.push('👑 <b>Статус:</b> Глобальный администратор (из кода)');
      lines.push('🔓 Доступны все команды');
      lines.push('');
      lines.push('📜 <b>Наказания</b> (вторая строка — причина):');
      lines.push('/бан @id &lt;время&gt; — бан (10 уровень)');
      lines.push('/мут @id &lt;время&gt; — мут (8 уровень)');
      lines.push('/кик @id — кик (9 уровень)');
      lines.push('/варн @id — предупреждение (8 уровень)');
      lines.push('');
      lines.push('⏱ <b>Формат времени:</b> 10 сек / 5 мин / 2 часа / 7 дней / 1 месяц / 1 год');
      lines.push('Сокращения: 10с, 5м, 2ч, 7д, 1мес, 1г. Без времени — навсегда.');
      lines.push('');
      lines.push('⚠️ <b>Варны:</b> 1 — мут 5 мин, 2 — мут 30 мин, 3 — мут 5 дней.');
      lines.push('');
      lines.push('♻️ <b>Снятие наказаний:</b>');
      lines.push('/разбан @id (10 уровень)');
      lines.push('/размут @id (8 уровень)');
      lines.push('/снятьварн @id — снять один варн (8 уровень)');
      lines.push('/снятьварны @id — снять все варны (8 уровень)');
      lines.push('');
      lines.push('🔐 <b>Права на команды:</b>');
      lines.push('/датьправо @id &lt;команда...&gt;');
      lines.push('/забратьправо @id &lt;команда... | все&gt;');
      lines.push('/моиправа — свои права (с 3 уровня)');
      lines.push('/чужоправа @id — права другого (с 3 уровня)');
      lines.push('');
      lines.push('🛡️ <b>Иммунитет (в этом чате):</b>');
      lines.push('/иммунитет @id');
      lines.push('/снятьиммунитет @id');
      lines.push('');
      lines.push('👑 <b>Админ чата:</b>');
      lines.push('/выдатьадмин @id &lt;уровень 1–10&gt;');
      lines.push('/забратьадмин @id');
      lines.push('');
      lines.push('🐞 <b>Баг-репорты:</b>');
      lines.push('/багрепорт &lt;описание&gt; — отправить баг-репорт');
      lines.push('/багрепорты — последние 5 баг-репортов');
    } else if (senderLevel !== undefined && senderLevel >= 1) {
      lines.push('🎖️ <b>Статус:</b> Администратор чата, уровень ' + senderLevel);
      lines.push('');
      let shownAny = false;

      if (senderLevel >= 3) {
        lines.push('🔐 <b>Права (уровень 3+):</b>');
        lines.push('/моиправа');
        lines.push('/чужоправа @id');
        shownAny = true;
      }
      if (senderLevel >= 8) {
        if (shownAny) lines.push('');
        lines.push('🔇 <b>Мут / Варн (уровень 8+):</b>');
        lines.push('/мут @id &lt;время&gt;');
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
        lines.push('/бан @id &lt;время&gt;');
        lines.push('/разбан @id');
        shownAny = true;
      }
      if (!shownAny) lines.push('ℹ️ У вас нет доступных модераторских команд.');

      lines.push('');
      lines.push('⏱ <b>Формат времени:</b> 10 сек / 5 мин / 2 часа / 7 дней / 1 месяц / 1 год');
      lines.push('💡 <b>Пример:</b>');
      lines.push('/мут @user 10 минут');
      lines.push('Реклама');
    } else {
      const perms = await getUserData(env, chatId, senderId);
      lines.push('👤 <b>Статус:</b> Участник чата');
      if (perms.commands && perms.commands.length > 0) {
        lines.push('🔐 У вас есть персональные права на команды:');
        for (const command of perms.commands) lines.push('• /' + escapeHtml(command));
      } else {
        lines.push('ℹ️ У вас нет админ-прав и выданных разрешений.');
      }
      lines.push('');
      lines.push('💡 Вы можете использовать только те команды, на которые у вас есть право.');
    }

    // Команды код-админов показываем в общей помощи всем, у кого нет к ним доступа по уровню.
    if (!isGlobal) {
      lines.push('');
      lines.push('🐞 <b>Баг-репорт:</b>');
      lines.push('/багрепорт &lt;описание&gt; — сообщить о баге');
      lines.push('');
      lines.push('👑 <b>Только для код-администраторов:</b>');
      lines.push('/багрепорты — последние 5 баг-репортов');
      lines.push('/датьправо @id &lt;команда...&gt;');
      lines.push('/забратьправо @id &lt;команда... | все&gt;');
      lines.push('/иммунитет @id');
      lines.push('/снятьиммунитет @id');
      lines.push('/выдатьадмин @id &lt;уровень 1–10&gt;');
      lines.push('/забратьадмин @id');
      lines.push('ℹ️ Эти команды доступны только администраторам из кода (ADMIN_LEVELS).');
    }

    lines.push('');
    lines.push('🛡️ <b>Защита:</b> глобальные админы из кода защищены от всех, кроме других код-админов; пользователей с иммунитетом могут наказывать только код-админы.');
    lines.push('');
    lines.push('📋 <b>Как указать пользователя:</b> @username, числовой ID или ответ на сообщение.');
    lines.push('Команды работают с префиксом /, $ или без него.');

    const text = lines.join('\n');
    let result = await sendMessage(chatId, text, message.message_id);
    if (!result || !result.ok) {
      // Если исходное сообщение удалено — отправляем без ответа.
      result = await sendMessage(chatId, text);
    }
    if (!result || !result.ok) {
      console.error('Ошибка отправки помощи:', result && result.description);
    }
  } catch (e) {
    console.error('Ошибка в handleHelp:', e);
    try {
      await sendMessage(chatId, '❌ Ошибка при формировании меню помощи. Попробуйте ещё раз.');
    } catch (e2) {
      // игнорируем
    }
  }
}
// ============================================
// ИСТЕЧЕНИЕ НАКАЗАНИЙ (cron + уведомления)
// ============================================

async function expirePunishment(chatId, userId, type) {
  if (type === 'mute') {
    return telegramApi('restrictChatMember', {
      chat_id: chatId,
      user_id: userId,
      permissions: FULL_PERMISSIONS,
    });
  }
  if (type === 'ban') {
    return telegramApi('unbanChatMember', { chat_id: chatId, user_id: userId });
  }
  return null;
}

async function runExpiredPunishmentsCheck(env) {
  const kv = getPunishmentKV(env);
  if (!kv) return;

  const now = Math.floor(Date.now() / 1000);
  const keys = await kvListKeys(kv, '');

  for (const key of keys) {
    const parts = key.split(':');
    if (parts.length < 3) continue;
    const type = parts[0];
    if (type !== 'mute' && type !== 'ban') continue; // warn:... пропускаем

    const chatId = parts[1];
    const userId = parseInt(parts[2], 10);
    if (!Number.isFinite(userId)) continue;

    const raw = await kvGet(kv, key);
    const data = parsePunishmentValue(raw);
    if (!data || !data.until || now < data.until) continue;

    await expirePunishment(chatId, userId, type);

    const mention = userLink(userId);
    const text = type === 'mute'
      ? '⏰ <b>Мут истёк</b>\n' + mention + ' снова может писать в чате.'
      : '⏰ <b>Временный бан истёк</b>\n' + mention + ' может снова зайти в чат.';
    await sendMessage(chatId, text);

    await kvDelete(kv, key);
  }
}

// ============================================
// СОБЫТИЯ УЧАСТНИКОВ ЧАТА (кэш username -> id)
// ============================================
// Telegram присылает эти события, только если бот — администратор чата,
// а в setWebhook указан allowed_updates с "chat_member" / "chat_join_request".

async function processChatMemberUpdate(chatMember, env) {
  if (!chatMember) return;
  if (chatMember.from) await cacheKnownUser(env, chatMember.from);
  const newUser = chatMember.new_chat_member && chatMember.new_chat_member.user;
  if (newUser) await cacheKnownUser(env, newUser);
  const oldUser = chatMember.old_chat_member && chatMember.old_chat_member.user;
  if (oldUser) await cacheKnownUser(env, oldUser);
}

async function processChatJoinRequest(joinRequest, env) {
  if (!joinRequest) return;
  if (joinRequest.from) await cacheKnownUser(env, joinRequest.from);
}

// ============================================
// ОБРАБОТЧИК ВХОДЯЩИХ СООБЩЕНИЙ
// ============================================
async function processMessage(message, env) {
  if (!message) return;

  const chatId = message.chat && message.chat.id;
  if (!chatId) return;

  // Запоминаем пользователей, чтобы работал поиск по @username.
  if (message.from) await cacheKnownUser(env, message.from);
  if (message.reply_to_message && message.reply_to_message.from) {
    await cacheKnownUser(env, message.reply_to_message.from);
  }
  if (Array.isArray(message.new_chat_members)) {
    for (const member of message.new_chat_members) {
      await cacheKnownUser(env, member);
    }
  }
  if (message.left_chat_member) await cacheKnownUser(env, message.left_chat_member);

  if (!message.text) return;

  const parsed = parseCommand(message.text);
  if (!parsed) return;

  const senderId = message.from && message.from.id;

  switch (parsed.cmd) {
    case 'багрепорт':
      await handleBugreport(message, senderId, chatId, env);
      break;
    case 'багрепорты':
      await handleListBugreports(message, senderId, chatId, env);
      break;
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
      await handleUnwarn(message, senderId, chatId, env);
      break;
    case 'снятьварны':
      await handleUnwarnAll(message, senderId, chatId, env);
      break;
    case 'выдатьадмин':
      await handleGrantAdmin(message, senderId, chatId, env);
      break;
    case 'забратьадмин':
      await handleRevokeAdmin(message, senderId, chatId, env);
      break;
    case 'датьправо':
      await handleGrantPermission(message, senderId, chatId, env);
      break;
    case 'забратьправо':
      await handleRevokePermission(message, senderId, chatId, env);
      break;
    case 'моиправа':
      await handleViewPermissions(message, senderId, chatId, env, true);
      break;
    case 'чужоправа':
      await handleViewPermissions(message, senderId, chatId, env, false);
      break;
    case 'иммунитет':
      await handleImmunity(message, senderId, chatId, env);
      break;
    case 'снятьиммунитет':
      await handleRevokeImmunity(message, senderId, chatId, env);
      break;
    case 'помощь':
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
    applyEnv(env);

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
        } else if (update.chat_member) {
          await processChatMemberUpdate(update.chat_member, env);
        } else if (update.chat_join_request) {
          await processChatJoinRequest(update.chat_join_request, env);
        } else if (update.edited_message && update.edited_message.from) {
          // Редактирование сообщения не запускает команды — только запоминаем автора.
          await cacheKnownUser(env, update.edited_message.from);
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
    applyEnv(env);
    await runExpiredPunishmentsCheck(env);
  },
};





