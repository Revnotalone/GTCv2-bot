'use strict';

const { sleep } = require('./util');

class TelegramError extends Error {
  constructor(message, { method, code, description, parameters, retryAfter } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.parameters = parameters;
    this.retryAfter = retryAfter;
  }

  get isConflict() { return this.code === 409; }
  get isUnauthorized() { return this.code === 401; }
  get isRateLimited() { return this.code === 429; }
  get isBlockedByUser() {
    return this.code === 403 && /blocked|chat not found|kicked|deactivated/i.test(this.description || '');
  }
  get isNotModified() { return this.code === 400 && /message is not modified/i.test(this.description || ''); }
  get isMessageGone() {
    return this.code === 400 && /message to (edit|delete)|message can't be edited|message_id_invalid/i.test(this.description || '');
  }
}

/** Klien Bot API minimal tanpa dependency, cukup untuk kebutuhan bot ini. */
class TelegramClient {
  constructor(token, { apiRoot = 'https://api.telegram.org', timeoutMs = 35000, logger = console } = {}) {
    this.token = token;
    this.apiRoot = apiRoot.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.me = null;
  }

  async call(method, payload = {}, { timeoutMs, form } = {}) {
    const url = `${this.apiRoot}/bot${this.token}/${method}`;
    const init = { method: 'POST', signal: AbortSignal.timeout(timeoutMs || this.timeoutMs) };

    if (form) {
      init.body = form;
    } else {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(payload);
    }

    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw new TelegramError(`${method}: ${error.message}`, { method });
    }

    let body;
    try {
      body = await response.json();
    } catch {
      throw new TelegramError(`${method}: respons bukan JSON (HTTP ${response.status})`, { method, code: response.status });
    }

    if (!body.ok) {
      const retryAfter = Number(body.parameters?.retry_after || 0);
      throw new TelegramError(`${method}: ${body.description || 'gagal'}`, {
        method,
        code: body.error_code || response.status,
        description: body.description,
        parameters: body.parameters,
        retryAfter,
      });
    }
    return body.result;
  }

  /** Panggilan dengan retry untuk 429/5xx, dan deteksi 409 Conflict. */
  async callWithRetry(method, payload, options = {}) {
    const attempts = options.attempts || 3;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.call(method, payload, options);
      } catch (error) {
        if (error.isConflict) throw error;
        if (error.isRateLimited && attempt < attempts) {
          await sleep(Math.min(Number(error.retryAfter || 1), 10) * 1000);
          continue;
        }
        if ((error.code >= 500 || error.code === undefined) && attempt < attempts) {
          await sleep(500 * attempt);
          continue;
        }
        throw error;
      }
    }
  }

  getMe() {
    return this.callWithRetry('getMe');
  }

  setMyCommands(commands) {
    return this.callWithRetry('setMyCommands', { commands });
  }

  sendMessage(chatId, text, options = {}) {
    return this.callWithRetry('sendMessage', {
      chat_id: chatId,
      text,
      ...options,
      link_preview_options: options.link_preview_options || { is_disabled: true },
    });
  }

  editMessageText(chatId, messageId, text, options = {}) {
    return this.callWithRetry('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...options,
      link_preview_options: options.link_preview_options || { is_disabled: true },
    });
  }

  deleteMessage(chatId, messageId) {
    return this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
  }

  answerCallbackQuery(id, options = {}) {
    return this.call('answerCallbackQuery', { callback_query_id: id, ...options });
  }

  sendChatAction(chatId, action = 'typing') {
    return this.call('sendChatAction', { chat_id: chatId, action }).catch(() => null);
  }

  /** Kirim foto dari URL (Telegram mengunduh sendiri) atau Buffer (upload multipart). */
  async sendPhoto(chatId, photo, options = {}) {
    if (typeof photo === 'string') {
      return this.callWithRetry('sendPhoto', { chat_id: chatId, photo, ...options });
    }
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('photo', new Blob([photo.bytes], { type: photo.mime || 'image/jpeg' }), photo.filename || 'photo.jpg');
    for (const [key, value] of Object.entries(options)) {
      if (value === undefined || value === null) continue;
      form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    return this.callWithRetry('sendPhoto', {}, { form, timeoutMs: 90000 });
  }

  getUpdates({ offset, timeout = 30, limit = 100, allowedUpdates } = {}) {
    return this.call('getUpdates', {
      offset,
      timeout,
      limit,
      allowed_updates: allowedUpdates || ['message', 'callback_query'],
    }, { timeoutMs: (timeout + 15) * 1000 });
  }
}

module.exports = { TelegramClient, TelegramError };
