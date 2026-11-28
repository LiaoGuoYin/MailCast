import { Hono } from 'hono';
import { countActiveAdminSessions } from '../auth/session';
import { isUniqueConstraintError } from '../d1';
import {
  getAiConfig,
  getPublicAiConfig,
  getPublicEmailDeliveryConfig,
  getEmailSenderAddress,
  getEmailSenderConfig,
  getRoutingAndRetentionSettings,
  normalizeDomainName,
  normalizeRetentionDays,
  normalizeWildcardMode,
  putSetting,
  recordLastTestSentAt,
  selectedSenderAddress,
  setEmailSenderSettings,
  setRoutingAndRetentionSettings,
} from '../settings';
import { getTelegramBot, listTelegramBots, normalizeTelegramBotId } from '../telegram/bots';
import {
  getTelegramBotIdentity,
  TelegramApiError,
  telegramTokenHint,
} from '../telegram/notify';
import type { AiProvider, EmailProvider, Env } from '../types';
import { requestIp, safeRecordAuditLog } from '../audit';
import { validateEmailAddress } from '../email/forward';
import { errorDescription } from '../email/errors';
import { resolveOutboundEmailProvider } from '../email/outbound';

export const settingsRoutes = new Hono<{ Bindings: Env }>();

const PROVIDERS: AiProvider[] = ['none', 'workers-ai', 'openai'];
const EMAIL_PROVIDERS: EmailProvider[] = ['resend', 'cloudflare'];
const MAX_BOT_NAME_LENGTH = 50;

export function mailDomainFromAddress(value: string | undefined): string {
  const address = value?.trim() ?? '';
  const separator = address.lastIndexOf('@');
  return separator > 0 && separator < address.length - 1
    ? address.slice(separator + 1).toLowerCase()
    : '';
}

function telegramBotErrorPayload(error: unknown) {
  if (error instanceof TelegramApiError) {
    return {
      error: 'Telegram Bot Token 验证失败',
      telegram: {
        error_code: error.errorCode,
        http_status: error.httpStatus,
        description: error.description,
      },
    };
  }
  return { error: 'Telegram Bot Token 验证失败，请稍后重试' };
}

function validateBotName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) return '请填写 Bot 名称';
  if (name.length > MAX_BOT_NAME_LENGTH) return `Bot 名称最多 ${MAX_BOT_NAME_LENGTH} 个字符`;
  return null;
}

export function normalizeOpenAiBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('请输入有效的 API Base URL');
  }
  if (url.protocol !== 'https:') {
    throw new Error('API Base URL 必须使用 HTTPS，避免明文传输 API Key');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('API Base URL 不能包含账号、查询参数或片段');
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname
    || hostname === 'localhost'
    || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
    || hostname.includes(':')
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
  ) {
    throw new Error('API Base URL 请使用公开 HTTPS 域名，不支持本机或 IP 地址');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

async function fetchStorageOverview(db: D1Database): Promise<{
  email_count: number;
  sent_count: number;
  approx_bytes: number;
}> {
  const row = await db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM emails) AS email_count,
      (SELECT COUNT(*) FROM sent_emails) AS sent_count,
      (SELECT COALESCE(SUM(length(text_body) + length(html_body) + length(raw_body)), 0) FROM emails) AS approx_bytes
  `).first<{ email_count: number; sent_count: number; approx_bytes: number }>();

  return {
    email_count: Number(row?.email_count) || 0,
    sent_count: Number(row?.sent_count) || 0,
    approx_bytes: Number(row?.approx_bytes) || 0,
  };
}

settingsRoutes.get('/', async (c) => {
  const [ai, emailSender, emailDelivery, routing, storage, activeSessions] = await Promise.all([
    getPublicAiConfig(c.env.DB),
    getEmailSenderConfig(c.env.DB, c.env.EMAIL_FROM_ADDRESS),
    getPublicEmailDeliveryConfig(c.env.DB),
    getRoutingAndRetentionSettings(c.env.DB).catch(() => ({
      receiving_domain: '',
      wildcard_mode: 'always' as const,
      retention_days: 0,
      last_test_sent_at: '',
    })),
    fetchStorageOverview(c.env.DB).catch(() => ({
      email_count: 0,
      sent_count: 0,
      approx_bytes: 0,
    })),
    countActiveAdminSessions(c.env.DB).catch(() => 0),
  ]);
  const selectedAddress = selectedSenderAddress(emailSender);
  return c.json({
    ai,
    email_sender: {
      ...emailSender,
      ...emailDelivery,
      binding_configured: Boolean(c.env.EMAIL),
    },
    routing,
    storage,
    mail_domain: routing.receiving_domain || mailDomainFromAddress(selectedAddress),
    active_sessions: activeSessions,
  });
});

settingsRoutes.put('/routing', async (c) => {
  const body = await c.req.json<{
    receiving_domain?: unknown;
    wildcard_mode?: unknown;
    retention_days?: unknown;
  }>().catch(() => null);
  if (!body || typeof body !== 'object') {
    return c.json({ error: '无效的请求格式' }, 400);
  }

  const rawDomain = typeof body.receiving_domain === 'string' ? body.receiving_domain.trim() : '';
  const receivingDomain = normalizeDomainName(rawDomain);
  if (rawDomain && !receivingDomain) {
    return c.json({ error: '请输入有效的收件域名（例如 example.com）' }, 400);
  }

  if (
    body.wildcard_mode !== undefined
    && body.wildcard_mode !== 'always'
    && body.wildcard_mode !== 'fallback'
  ) {
    return c.json({ error: '通配规则模式无效' }, 400);
  }
  const wildcardMode = normalizeWildcardMode(
    typeof body.wildcard_mode === 'string' ? body.wildcard_mode : 'always',
  );
  const retentionDays = normalizeRetentionDays(body.retention_days);

  await setRoutingAndRetentionSettings(c.env.DB, {
    receivingDomain,
    wildcardMode,
    retentionDays,
  });

  await safeRecordAuditLog(c.env.DB, {
    category: 'settings',
    action: 'settings.routing.update',
    status: 'success',
    actor: 'admin',
    targetType: 'routing_settings',
    summary: '已更新收件域名、通配策略与数据保留设置',
    details: {
      receiving_domain: receivingDomain,
      wildcard_mode: wildcardMode,
      retention_days: retentionDays,
    },
    ipAddress: requestIp(c.req.raw),
  });

  return c.json({ success: true });
});

settingsRoutes.put('/email-sender', async (c) => {
  const body = await c.req.json<{
    provider?: string;
    from_address?: string;
    resend_api_key?: string;
    clear_resend_api_key?: boolean;
  }>();
  if (!body.provider || !EMAIL_PROVIDERS.includes(body.provider as EmailProvider)) {
    return c.json({ error: '发送服务无效，请选择 Resend 或 Cloudflare Email Sending' }, 400);
  }
  if (body.clear_resend_api_key && body.resend_api_key?.trim()) {
    return c.json({ error: '不能同时填写并清除 Resend API Key' }, 400);
  }

  const fromAddress = body.from_address?.trim() ?? '';
  if (fromAddress) {
    const problem = validateEmailAddress(fromAddress);
    if (problem) return c.json({ error: problem }, 400);
  }

  await setEmailSenderSettings(c.env.DB, {
    provider: body.provider as EmailProvider,
    fromAddress,
    resendApiKey: body.resend_api_key,
    clearResendApiKey: Boolean(body.clear_resend_api_key),
  });
  await safeRecordAuditLog(c.env.DB, {
    category: 'settings',
    action: 'settings.email_sender.update',
    status: 'success',
    actor: 'admin',
    targetType: 'email_sender',
    summary: `邮件发送服务已更新为 ${body.provider}`,
    details: {
      provider: body.provider,
      from_address: fromAddress,
      source: fromAddress ? 'web' : 'fallback',
      resend_key_updated: Boolean(body.resend_api_key?.trim()),
      resend_key_cleared: Boolean(body.clear_resend_api_key),
    },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true });
});

export async function latestReceivingAddress(db: D1Database): Promise<string> {
  const row = await db
    .prepare('SELECT to_addr FROM emails ORDER BY id DESC LIMIT 1')
    .first<{ to_addr: string }>();
  return row?.to_addr ?? '';
}

// Sends through the saved configuration, exactly as a forward rule would, so a
// customer learns about a wrong key, unverified domain or exhausted quota here
// instead of from a silently failed forward later.
settingsRoutes.post('/email-sender/test', async (c) => {
  const body = await c.req.json<{ to?: string }>().catch(() => ({} as { to?: string }));
  const to = body.to?.trim() ?? '';
  const problem = validateEmailAddress(to);
  if (problem) return c.json({ error: problem }, 400);

  let provider;
  let fromAddress;
  try {
    const [resolvedProvider, latestAddr, routingSettings] = await Promise.all([
      resolveOutboundEmailProvider(c.env),
      latestReceivingAddress(c.env.DB),
      getRoutingAndRetentionSettings(c.env.DB).catch(() => null),
    ]);
    provider = resolvedProvider;
    const fallbackReceiveAddr = latestAddr || (routingSettings?.receiving_domain ? `test@${routingSettings.receiving_domain}` : '');
    fromAddress = await getEmailSenderAddress(
      c.env.DB,
      c.env.EMAIL_FROM_ADDRESS,
      fallbackReceiveAddr,
    );
  } catch (error) {
    return c.json({ error: errorDescription(error, '邮件发送尚未配置') }, 400);
  }

  const audit = {
    category: 'settings' as const,
    action: 'settings.email_sender.test',
    actor: 'admin' as const,
    targetType: 'email_sender',
    ipAddress: requestIp(c.req.raw),
  };
  try {
    await provider.send({
      from: fromAddress,
      to,
      subject: 'MailCast 测试邮件',
      text: `这是一封来自 MailCast 的测试邮件。\n\n收到这封邮件，说明邮件发送配置正确：\n发送服务：${provider.name}\n发件地址：${fromAddress}`,
      html: `<p>这是一封来自 MailCast 的测试邮件。</p><p>收到这封邮件，说明邮件发送配置正确：</p><ul><li>发送服务：${provider.name}</li><li>发件地址：${fromAddress}</li></ul>`,
    });
  } catch (error) {
    const description = errorDescription(error, '未知错误');
    await safeRecordAuditLog(c.env.DB, {
      ...audit,
      status: 'failed',
      summary: `测试邮件发送失败：${description}`,
      details: { provider: provider.name, from_address: fromAddress, to },
    });
    return c.json({ error: `发送失败：${description}`, from_address: fromAddress }, 502);
  }

  await recordLastTestSentAt(c.env.DB, new Date().toISOString()).catch(() => undefined);
  await safeRecordAuditLog(c.env.DB, {
    ...audit,
    status: 'success',
    summary: `测试邮件已发送到 ${to}`,
    details: { provider: provider.name, from_address: fromAddress, to },
  });
  return c.json({ success: true, from_address: fromAddress });
});

settingsRoutes.put('/ai', async (c) => {
  const body = await c.req.json<{
    provider?: string;
    model?: string;
    base_url?: string;
    api_key?: string;
    clear_api_key?: boolean;
  }>();

  if (!body.provider || !PROVIDERS.includes(body.provider as AiProvider)) {
    return c.json({ error: '模型来源无效，请选择不启用、Workers AI 或 OpenAI 兼容接口' }, 400);
  }
  if (body.clear_api_key && body.api_key?.trim()) {
    return c.json({ error: '不能同时填写并清除 API Key' }, 400);
  }

  let baseUrl = '';
  try {
    baseUrl = normalizeOpenAiBaseUrl(body.base_url ?? '');
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'API Base URL 无效' }, 400);
  }

  const existing = await getAiConfig(c.env.DB);
  const nextApiKey = body.clear_api_key
    ? ''
    : (body.api_key?.trim() || existing.api_key.trim());

  if (body.provider === 'openai' && !nextApiKey) {
    return c.json({ error: '启用 OpenAI 兼容接口需要填写 API Key' }, 400);
  }

  const config = {
    provider: body.provider as AiProvider,
    model: body.model?.trim() ?? '',
    base_url: baseUrl,
    api_key: nextApiKey,
  };

  await putSetting(c.env.DB, 'ai_config', JSON.stringify(config));
  await safeRecordAuditLog(c.env.DB, {
    category: 'settings', action: 'settings.ai.update', status: 'success', actor: 'admin',
    targetType: 'ai_config', summary: `AI 摘要与验证码识别配置已更新为 ${config.provider}`,
    details: {
      provider: config.provider,
      model: config.model,
      base_url: config.base_url,
      api_key_updated: Boolean(body.api_key?.trim()),
      api_key_cleared: Boolean(body.clear_api_key),
    },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true });
});

settingsRoutes.get('/telegram-bots', async (c) => {
  const data = await listTelegramBots(c.env.DB);
  return c.json({ data });
});

settingsRoutes.post('/telegram-bots', async (c) => {
  const body = await c.req.json<{ name?: string; token?: string }>();
  const name = body.name?.trim() ?? '';
  const token = body.token?.trim() ?? '';
  const nameProblem = validateBotName(name);
  if (nameProblem) return c.json({ error: nameProblem }, 400);
  if (!token) return c.json({ error: '请填写 Bot Token' }, 400);

  let identity;
  try {
    identity = await getTelegramBotIdentity(token);
  } catch (error) {
    await safeRecordAuditLog(c.env.DB, {
      category: 'bot', action: 'bot.create', status: 'failed', actor: 'admin',
      targetType: 'telegram_bot', summary: `添加 Telegram Bot “${name}”失败：Token 验证未通过`,
      details: { name }, ipAddress: requestIp(c.req.raw),
    });
    return c.json(telegramBotErrorPayload(error), 502);
  }

  const tokenHint = telegramTokenHint(token);
  const now = new Date().toISOString();
  let result: D1Result;
  try {
    result = await c.env.DB.prepare(`
      INSERT INTO telegram_bots
        (name, token, token_hint, username, telegram_user_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      name,
      token,
      tokenHint,
      identity.username,
      identity.id,
      now,
      now,
    ).run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return c.json({ error: 'Bot 名称已存在' }, 409);
    }
    throw error;
  }

  const botId = result.meta.last_row_id;
  await safeRecordAuditLog(c.env.DB, {
    category: 'bot', action: 'bot.create', status: 'success', actor: 'admin',
    targetType: 'telegram_bot', targetId: botId,
    summary: `已添加 Telegram Bot “${name}”`,
    details: { name, username: identity.username }, ipAddress: requestIp(c.req.raw),
  });

  return c.json({
    id: botId,
    name,
    token_hint: tokenHint,
    username: identity.username,
    telegram_user_id: identity.id,
  }, 201);
});

settingsRoutes.put('/telegram-bots/:id', async (c) => {
  const id = normalizeTelegramBotId(c.req.param('id'));
  if (id === null) return c.json({ error: '无效的 Bot ID' }, 400);

  const existing = await getTelegramBot(c.env.DB, id);
  if (!existing) return c.json({ error: 'Telegram Bot 不存在' }, 404);

  const body = await c.req.json<{ name?: string; token?: string }>();
  const name = body.name?.trim() ?? '';
  const tokenChanged = Boolean(body.token?.trim());
  const token = body.token?.trim() || existing.token;
  const nameProblem = validateBotName(name);
  if (nameProblem) return c.json({ error: nameProblem }, 400);

  let identity;
  try {
    identity = await getTelegramBotIdentity(token);
  } catch (error) {
    await safeRecordAuditLog(c.env.DB, {
      category: 'bot', action: 'bot.update', status: 'failed', actor: 'admin',
      targetType: 'telegram_bot', targetId: id,
      summary: `更新 Telegram Bot “${existing.name}”失败：Token 验证未通过`,
      details: { previous_name: existing.name, requested_name: name, token_changed: tokenChanged },
      ipAddress: requestIp(c.req.raw),
    });
    return c.json(telegramBotErrorPayload(error), 502);
  }

  try {
    await c.env.DB.prepare(`
      UPDATE telegram_bots
      SET name = ?, token = ?, token_hint = ?, username = ?,
          telegram_user_id = ?, updated_at = ?
      WHERE id = ?
    `).bind(
      name,
      token,
      telegramTokenHint(token),
      identity.username,
      identity.id,
      new Date().toISOString(),
      id,
    ).run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return c.json({ error: 'Bot 名称已存在' }, 409);
    }
    throw error;
  }

  await safeRecordAuditLog(c.env.DB, {
    category: 'bot', action: 'bot.update', status: 'success', actor: 'admin',
    targetType: 'telegram_bot', targetId: id, summary: `已更新 Telegram Bot “${name}”`,
    details: { previous_name: existing.name, name, username: identity.username, token_changed: tokenChanged },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true });
});

settingsRoutes.post('/telegram-bots/:id/test', async (c) => {
  const id = normalizeTelegramBotId(c.req.param('id'));
  if (id === null) return c.json({ error: '无效的 Bot ID' }, 400);

  const bot = await getTelegramBot(c.env.DB, id);
  if (!bot) return c.json({ error: 'Telegram Bot 不存在' }, 404);

  let identity;
  try {
    identity = await getTelegramBotIdentity(bot.token);
  } catch (error) {
    await safeRecordAuditLog(c.env.DB, {
      category: 'bot', action: 'bot.test', status: 'failed', actor: 'admin',
      targetType: 'telegram_bot', targetId: id, summary: `Telegram Bot “${bot.name}”验证失败`,
      details: { name: bot.name }, ipAddress: requestIp(c.req.raw),
    });
    return c.json(telegramBotErrorPayload(error), 502);
  }

  await c.env.DB.prepare(`
    UPDATE telegram_bots
    SET username = ?, telegram_user_id = ?, updated_at = ?
    WHERE id = ?
  `).bind(identity.username, identity.id, new Date().toISOString(), id).run();

  await safeRecordAuditLog(c.env.DB, {
    category: 'bot', action: 'bot.test', status: 'success', actor: 'admin',
    targetType: 'telegram_bot', targetId: id, summary: `Telegram Bot “${bot.name}”验证成功`,
    details: { name: bot.name, username: identity.username }, ipAddress: requestIp(c.req.raw),
  });

  return c.json({
    success: true,
    username: identity.username,
    telegram_user_id: identity.id,
  });
});

settingsRoutes.delete('/telegram-bots/:id', async (c) => {
  const id = normalizeTelegramBotId(c.req.param('id'));
  if (id === null) return c.json({ error: '无效的 Bot ID' }, 400);

  const bot = await getTelegramBot(c.env.DB, id);
  if (!bot) return c.json({ error: 'Telegram Bot 不存在' }, 404);

  const reference = await c.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM tg_rules WHERE bot_id = ?',
  ).bind(id).first<{ count: number }>();
  if ((reference?.count ?? 0) > 0) {
    return c.json({
      error: `仍有 ${reference?.count} 条推送规则使用此 Bot，请先修改或删除这些规则`,
    }, 409);
  }

  await c.env.DB.prepare('DELETE FROM telegram_bots WHERE id = ?').bind(id).run();
  await safeRecordAuditLog(c.env.DB, {
    category: 'bot', action: 'bot.delete', status: 'success', actor: 'admin',
    targetType: 'telegram_bot', targetId: id, summary: `已删除 Telegram Bot “${bot.name}”`,
    details: { name: bot.name, username: bot.username }, ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true });
});
