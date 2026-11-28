import { parseEmail } from './parser';
import { extractCleanEmailText, summarizeEmailText } from './text';
import { sendTgNotification } from '../telegram/notify';
import { analyzeEmailWithAI, type EmailAiAnalysis } from '../ai/extract';
import * as settingsModule from '../settings';
import type { BarkRule, Env, ForwardRule, TgRule, WildcardMode } from '../types';
import {
  createDownstream,
  downstreamErrorDetails,
  settleDownstream,
} from './downstream';
import { safeRecordAuditLog } from '../audit';
import { buildBarkEmailBody, sendBarkPush } from '../bark/notify';
import {
  type OutboundEmailProvider,
  resolveOutboundEmailProvider,
  sendForwardedEmail,
} from './outbound';

function domainOf(address: string): string {
  const idx = address.lastIndexOf('@');
  return idx > 0 && idx < address.length - 1 ? address.slice(idx + 1).trim().toLowerCase() : '';
}

export function basePrefixOf(prefix: string): string {
  const plusIdx = prefix.indexOf('+');
  return plusIdx > 0 ? prefix.slice(0, plusIdx) : prefix;
}

function deduplicateRules<T extends { prefix: string }>(
  rules: T[],
  keyFn: (rule: T) => string,
  wildcardMode: WildcardMode,
  anySpecificMatched: boolean,
): T[] {
  // Specific prefix rules take priority over wildcard `*` rules so one message
  // never fires twice to the exact same destination.
  const ordered = [...rules].sort((a, b) => Number(a.prefix === '*') - Number(b.prefix === '*'));
  const seenTargets = new Set<string>();
  const result: T[] = [];

  for (const rule of ordered) {
    if (rule.prefix === '*' && wildcardMode === 'fallback' && anySpecificMatched) {
      continue;
    }
    const targetKey = keyFn(rule);
    if (seenTargets.has(targetKey)) continue;
    seenTargets.add(targetKey);
    result.push(rule);
  }
  return result;
}

async function storeIncomingEmail(
  message: ForwardableEmailMessage,
  env: Env,
  parsed: Awaited<ReturnType<typeof parseEmail>>,
  snippet: string,
  receivedAt: string,
): Promise<number> {
  const attachmentCount = parsed.attachment_count ?? 0;
  const attachmentsJson = parsed.attachments_json ?? '[]';
  const inlineCidJson = parsed.inline_cid_json ?? '{}';

  try {
    const stored = await env.DB.prepare(
      `INSERT INTO emails
        (from_addr, envelope_from, to_addr, to_prefix, subject, text_body, html_body, body_truncated,
         raw_body, raw_truncated, downstream_recorded, snippet, attachment_count, attachments_json, inline_cid_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    )
      .bind(
        parsed.from_addr,
        parsed.envelope_from,
        parsed.to_addr,
        parsed.to_prefix,
        parsed.subject,
        parsed.text_body,
        parsed.html_body,
        parsed.body_truncated,
        parsed.raw_body,
        parsed.raw_truncated,
        snippet,
        attachmentCount,
        attachmentsJson,
        inlineCidJson,
        receivedAt,
      )
      .run();
    return Number(stored.meta.last_row_id);
  } catch (primaryError) {
    console.error(JSON.stringify({
      message: 'primary email insert failed, attempting compact fallback insert',
      error: downstreamErrorDetails(primaryError).description,
    }));

    try {
      const compactText = parsed.text_body.slice(0, 32 * 1024);
      const fallbackStored = await env.DB.prepare(
        `INSERT INTO emails
          (from_addr, envelope_from, to_addr, to_prefix, subject, text_body, html_body, body_truncated,
           raw_body, raw_truncated, downstream_recorded, snippet, attachment_count, attachments_json, inline_cid_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, '', 1, '', 1, 0, ?, ?, ?, '{}', ?)`,
      )
        .bind(
          parsed.from_addr,
          parsed.envelope_from,
          parsed.to_addr,
          parsed.to_prefix,
          parsed.subject.slice(0, 250),
          compactText,
          snippet,
          attachmentCount,
          attachmentsJson,
          receivedAt,
        )
        .run();
      return Number(fallbackStored.meta.last_row_id);
    } catch (fallbackError) {
      console.error(JSON.stringify({
        message: 'email storage failed completely',
        error: downstreamErrorDetails(fallbackError).description,
      }));
      const emergencyTarget = env.FALLBACK_EMAIL_ADDRESS?.trim();
      if (emergencyTarget && typeof message.forward === 'function') {
        await message.forward(emergencyTarget);
        return -1;
      }
      // Re-throw so Cloudflare Email Routing issues a 4xx temporary failure and
      // the sending MTA retries later instead of permanently dropping the message.
      throw fallbackError;
    }
  }
}

export async function handleEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const parsed = await parseEmail(message);
  const receivedAt = new Date().toISOString();
  const cleanBody = extractCleanEmailText(parsed);
  const snippet = summarizeEmailText(cleanBody, 140).replace(/\s+/g, ' ').trim();

  const emailId = await storeIncomingEmail(message, env, parsed, snippet, receivedAt);
  if (emailId < 0) return;

  const basePrefix = basePrefixOf(parsed.to_prefix);
  const hasPlusTag = basePrefix !== parsed.to_prefix && basePrefix.length > 0;
  const prefixClause = hasPlusTag
    ? '(r.prefix = ? OR r.prefix = ? OR r.prefix = ?)'
    : '(r.prefix = ? OR r.prefix = ?)';
  const prefixParams = hasPlusTag
    ? [parsed.to_prefix, basePrefix, '*']
    : [parsed.to_prefix, '*'];

  const [forwardRulesRaw, tgRulesRaw, barkRulesRaw, routingSettings, senderConfig] = await Promise.all([
    env.DB.prepare(
      `SELECT r.id, r.prefix, r.destination_id, r.enabled, r.created_at,
              d.name AS destination_name, d.email_address AS target_email
       FROM forward_rules r
       JOIN email_destinations d ON d.id = r.destination_id
       WHERE ${prefixClause} AND r.enabled = 1`,
    ).bind(...prefixParams).all<ForwardRule>(),
    env.DB.prepare(
      `SELECT
         r.id, r.prefix, r.chat_id, r.bot_id, r.enabled, r.created_at,
         COALESCE(b.name, '') AS bot_name,
         COALESCE(b.token, '') AS bot_token
       FROM tg_rules r
       LEFT JOIN telegram_bots b ON b.id = r.bot_id
       WHERE ${prefixClause} AND r.enabled = 1`,
    ).bind(...prefixParams).all<TgDeliveryRule>(),
    env.DB.prepare(
      `SELECT r.id, r.prefix, r.endpoint_id, r.enabled, r.created_at,
              e.name AS endpoint_name, e.server_url, e.device_key
       FROM bark_rules r
       JOIN bark_endpoints e ON e.id = r.endpoint_id
       WHERE ${prefixClause} AND r.enabled = 1`,
    ).bind(...prefixParams).all<BarkDeliveryRule>(),
    typeof settingsModule.getRoutingAndRetentionSettings === 'function'
      ? settingsModule.getRoutingAndRetentionSettings(env.DB).catch(() => null)
      : Promise.resolve(null),
    typeof settingsModule.getEmailSenderConfig === 'function'
      ? settingsModule.getEmailSenderConfig(env.DB, env.EMAIL_FROM_ADDRESS).catch(() => null)
      : Promise.resolve(null),
  ]);

  const wildcardMode: WildcardMode = routingSettings?.wildcard_mode ?? 'always';
  const configuredReceiveDomain = routingSettings?.receiving_domain || '';
  const incomingDomain = domainOf(parsed.to_addr);

  // Verify X-MailCast-Forwarded against our own sender/receiving identity so external
  // senders cannot spoof X-MailCast-Forwarded to silence Telegram/Bark alerts.
  if (parsed.has_mailcast_forwarded_header) {
    const ownConfiguredSender = senderConfig && typeof settingsModule.selectedSenderAddress === 'function'
      ? settingsModule.selectedSenderAddress(senderConfig).trim().toLowerCase()
      : '';
    const ownSendDomain = domainOf(ownConfiguredSender);
    const fromLower = parsed.from_addr.trim().toLowerCase();
    const envelopeLower = parsed.envelope_from.trim().toLowerCase();
    const fromDomain = domainOf(fromLower);
    const envelopeDomain = domainOf(envelopeLower);
    const matchesOwnIdentity = Boolean(
      (ownConfiguredSender && (fromLower === ownConfiguredSender || envelopeLower === ownConfiguredSender))
      || (ownSendDomain && (fromDomain === ownSendDomain || envelopeDomain === ownSendDomain || envelopeDomain.endsWith(`.${ownSendDomain}`)))
      || (incomingDomain && (fromLower === `forwarder@${incomingDomain}` || fromDomain === incomingDomain))
      || (configuredReceiveDomain && (fromLower === `forwarder@${configuredReceiveDomain}` || fromDomain === configuredReceiveDomain)),
    );
    if (matchesOwnIdentity) {
      await env.DB.prepare(
        'UPDATE emails SET downstream_recorded = 1 WHERE id = ?',
      ).bind(emailId).run();
      return;
    }
  }

  const anySpecificMatched = [
    ...(forwardRulesRaw.results ?? []),
    ...(tgRulesRaw.results ?? []),
    ...(barkRulesRaw.results ?? []),
  ].some((rule) => rule.prefix !== '*');

  // Skip automatic email re-forwarding on bounces / auto-replies to prevent bounce storms.
  const eligibleForwardRules = parsed.is_auto_submitted
    ? []
    : deduplicateRules(
      forwardRulesRaw.results ?? [],
      (rule) => (rule.destination_id !== undefined
        ? `dest:${rule.destination_id}`
        : `addr:${rule.target_email.toLowerCase()}`),
      wildcardMode,
      anySpecificMatched,
    );
  const tgRules = deduplicateRules(
    tgRulesRaw.results ?? [],
    (rule) => `${rule.bot_id ?? 0}:${rule.chat_id}`,
    wildcardMode,
    anySpecificMatched,
  );
  const barkRules = deduplicateRules(
    barkRulesRaw.results ?? [],
    (rule) => String(rule.endpoint_id ?? rule.endpoint_name),
    wildcardMode,
    anySpecificMatched,
  );

  await env.DB.prepare(
    'UPDATE emails SET downstream_recorded = 1 WHERE id = ?',
  ).bind(emailId).run();

  const trackedForwards = await Promise.all(eligibleForwardRules.map(async (rule) => ({
    rule,
    downstreamId: await recordPendingDownstream(env, {
      emailId,
      channel: 'forward',
      ruleId: rule.id,
      target: rule.target_email,
    }),
  })));

  const trackedTg = await Promise.all(tgRules.map(async (rule) => ({
    rule,
    downstreamId: await recordPendingDownstream(env, {
      emailId,
      channel: 'telegram',
      ruleId: rule.id,
      target: rule.chat_id,
      telegramBotId: rule.bot_id,
      telegramBotName: rule.bot_name,
    }),
  })));

  const trackedBark = await Promise.all(barkRules.map(async (rule) => ({
    rule,
    downstreamId: await recordPendingDownstream(env, {
      emailId,
      channel: 'bark',
      ruleId: rule.id,
      target: rule.endpoint_name,
      barkEndpointId: rule.endpoint_id,
      barkEndpointName: rule.endpoint_name,
    }),
  })));

  if (trackedForwards.length > 0) {
    ctx.waitUntil(notifyForward(
      env,
      emailId,
      parsed,
      receivedAt,
      incomingDomain,
      configuredReceiveDomain,
      trackedForwards,
    ));
  }

  let sharedAnalysis: Promise<{ cleanBody: string; ai: EmailAiAnalysis }> | null = null;
  const getNotificationAnalysis = () => {
    if (!sharedAnalysis) {
      sharedAnalysis = prepareNotificationAnalysis(env, emailId, parsed.subject, cleanBody);
    }
    return sharedAnalysis;
  };

  if (trackedTg.length > 0) {
    ctx.waitUntil(notifyTelegram(env, emailId, parsed, trackedTg, getNotificationAnalysis()));
  }

  if (trackedBark.length > 0) {
    ctx.waitUntil(notifyBark(env, emailId, parsed, trackedBark, getNotificationAnalysis()));
  }
}

async function notifyForward(
  env: Env,
  emailId: number,
  parsed: Awaited<ReturnType<typeof parseEmail>>,
  receivedAt: string,
  incomingDomain: string,
  configuredReceiveDomain: string,
  trackedRules: Array<{ rule: ForwardRule; downstreamId: number | null }>,
): Promise<void> {
  let emailFromAddress = '';
  let emailProvider: OutboundEmailProvider | null = null;
  let emailSenderError: unknown | null = null;
  try {
    [emailProvider, emailFromAddress] = await Promise.all([
      resolveOutboundEmailProvider(env),
      settingsModule.getEmailSenderAddress(env.DB, env.EMAIL_FROM_ADDRESS, parsed.to_addr),
    ]);
  } catch (error) {
    emailSenderError = error;
  }

  await Promise.all(trackedRules.map(async ({ rule, downstreamId }) => {
    let deliveryError: unknown | null = null;
    try {
      if (emailSenderError) throw emailSenderError;
      if (!emailProvider) throw new Error('邮件发送服务初始化失败');

      const targetLower = rule.target_email.trim().toLowerCase();
      const targetDomain = domainOf(targetLower);
      if (
        targetLower === parsed.to_addr.trim().toLowerCase()
        || (configuredReceiveDomain && targetDomain === configuredReceiveDomain)
        || (incomingDomain && targetDomain === incomingDomain && rule.prefix === '*')
      ) {
        throw new Error(`已拦截指向本收件域名的转发目标（${rule.target_email}），防止循环转发`);
      }

      await sendForwardedEmail(
        emailProvider,
        emailFromAddress,
        {
          id: emailId,
          ...parsed,
          body_truncated: Boolean(parsed.body_truncated),
          created_at: receivedAt,
        },
        rule.target_email,
        parsed.forward_attachments,
      );
    } catch (error) {
      deliveryError = error;
      const details = downstreamErrorDetails(error);
      console.error(JSON.stringify({
        message: 'automatic email forward failed',
        email_id: emailId,
        rule_id: rule.id,
        target_domain: rule.target_email.split('@')[1] || '',
        code: details.code,
        error: details.description,
      }));
    }
    await recordDownstreamOutcome(env, emailId, downstreamId, deliveryError, {
      channel: 'forward', target: rule.target_email, ruleId: rule.id,
    });
  }));
}

async function recordPendingDownstream(
  env: Env,
  input: {
    emailId: number;
    channel: 'forward' | 'telegram' | 'bark';
    ruleId: number;
    target: string;
    telegramBotId?: number | null;
    telegramBotName?: string;
    barkEndpointId?: number | null;
    barkEndpointName?: string;
  },
): Promise<number | null> {
  try {
    return await createDownstream(env.DB, {
      ...input,
      source: 'rule',
    });
  } catch (error) {
    const details = downstreamErrorDetails(error);
    console.error(JSON.stringify({
      message: 'downstream record creation failed',
      email_id: input.emailId,
      channel: input.channel,
      rule_id: input.ruleId,
      code: details.code,
      error: details.description,
    }));
    await env.DB.prepare(
      'UPDATE emails SET downstream_recorded = 0 WHERE id = ?',
    ).bind(input.emailId).run().catch(() => undefined);
    return null;
  }
}

async function recordDownstreamOutcome(
  env: Env,
  emailId: number,
  downstreamId: number | null,
  error: unknown | null,
  destination: {
    channel: 'forward' | 'telegram' | 'bark';
    target: string;
    ruleId: number;
    botId?: number | null;
    botName?: string;
  },
): Promise<void> {
  if (downstreamId === null) return;
  try {
    // Automatic delivery is always the first attempt; manual retries go through
    // src/api/emails.ts, which settles with row.attempt_count + 1.
    await settleDownstream(env.DB, downstreamId, 1, error);
  } catch (settleError) {
    const details = downstreamErrorDetails(settleError);
    console.error(JSON.stringify({
      message: 'downstream result update failed',
      email_id: emailId,
      downstream_id: downstreamId,
      code: details.code,
      error: details.description,
    }));
  }

  const errorDetails = error === null ? null : downstreamErrorDetails(error);
  const channelName = destination.channel === 'forward'
    ? '邮件转发'
    : destination.channel === 'telegram' ? 'Telegram 推送' : 'Bark 推送';
  await safeRecordAuditLog(env.DB, {
    category: 'delivery',
    action: `delivery.${destination.channel}.automatic`,
    status: errorDetails ? 'failed' : 'success',
    actor: 'system',
    targetType: 'email_downstream',
    targetId: downstreamId,
    summary: `自动${channelName}${errorDetails ? '失败' : '成功'}：${destination.target}`,
    details: {
      email_id: emailId,
      downstream_id: downstreamId,
      rule_id: destination.ruleId,
      channel: destination.channel,
      target: destination.target,
      attempt: 1,
      bot_id: destination.botId ?? null,
      bot_name: destination.botName ?? '',
      ...(errorDetails ? { error: errorDetails.description } : {}),
    },
  });
}

async function prepareNotificationAnalysis(
  env: Env,
  emailId: number,
  subject: string,
  cleanBody: string,
): Promise<{ cleanBody: string; ai: EmailAiAnalysis }> {
  let ai: EmailAiAnalysis = { code: null, summary: null };
  try {
    const aiConfig = await settingsModule.getAiConfig(env.DB);
    if (aiConfig && aiConfig.provider !== 'none') {
      ai = await analyzeEmailWithAI(env, aiConfig, subject, cleanBody);
      if (ai.code || ai.summary) {
        await env.DB.prepare(
          'UPDATE emails SET ai_code = ?, ai_summary = ? WHERE id = ?',
        ).bind(ai.code ?? '', ai.summary ?? '', emailId).run().catch(() => undefined);
      }
    }
  } catch (error) {
    const details = downstreamErrorDetails(error);
    console.error(JSON.stringify({
      message: 'AI email analysis failed before push notification',
      email_id: emailId,
      code: details.code,
      error: details.description,
    }));
  }
  return { cleanBody, ai };
}

async function notifyBark(
  env: Env,
  emailId: number,
  parsed: Awaited<ReturnType<typeof parseEmail>>,
  trackedRules: Array<{ rule: BarkDeliveryRule; downstreamId: number | null }>,
  analysisPromise: Promise<{ cleanBody: string; ai: EmailAiAnalysis }>,
): Promise<void> {
  const { cleanBody, ai } = await analysisPromise;

  await Promise.all(trackedRules.map(async ({ rule, downstreamId }) => {
    let deliveryError: unknown | null = null;
    try {
      await sendBarkPush(rule.server_url, rule.device_key, {
        title: parsed.subject || '新邮件',
        body: buildBarkEmailBody({
          from: parsed.from_addr,
          to: parsed.to_addr,
          body: cleanBody,
          code: ai.code,
          summary: ai.summary,
        }),
      });
    } catch (error) {
      deliveryError = error;
      console.error(JSON.stringify({
        message: 'automatic Bark push failed',
        email_id: emailId,
        rule_id: rule.id,
        error: downstreamErrorDetails(error).description,
      }));
    }
    await recordDownstreamOutcome(env, emailId, downstreamId, deliveryError, {
      channel: 'bark', target: rule.endpoint_name, ruleId: rule.id,
    });
  }));
}

async function notifyTelegram(
  env: Env,
  emailId: number,
  parsed: Awaited<ReturnType<typeof parseEmail>>,
  trackedRules: Array<{ rule: TgDeliveryRule; downstreamId: number | null }>,
  analysisPromise: Promise<{ cleanBody: string; ai: EmailAiAnalysis }>,
): Promise<void> {
  const { cleanBody, ai } = await analysisPromise;

  await Promise.all(trackedRules.map(async ({ rule, downstreamId }) => {
    let deliveryError: unknown | null = null;
    try {
      if (rule.bot_id === null || !rule.bot_token.trim()) {
        throw new Error('Telegram 推送规则未绑定有效 Bot，请重新配置规则');
      }
      await sendTgNotification(rule.bot_token, rule.chat_id, {
        from: parsed.from_addr,
        to: parsed.to_addr,
        subject: parsed.subject,
        body: cleanBody,
        code: ai.code,
        summary: ai.summary,
      });
    } catch (error) {
      deliveryError = error;
      const details = downstreamErrorDetails(error);
      console.error(JSON.stringify({
        message: 'automatic Telegram push failed',
        email_id: emailId,
        rule_id: rule.id,
        code: details.code,
        error: details.description,
      }));
    }
    await recordDownstreamOutcome(env, emailId, downstreamId, deliveryError, {
      channel: 'telegram',
      target: rule.chat_id,
      ruleId: rule.id,
      botId: rule.bot_id,
      botName: rule.bot_name,
    });
  }));
}

interface TgDeliveryRule extends TgRule {
  bot_name: string;
  bot_token: string;
}

interface BarkDeliveryRule extends BarkRule {
  endpoint_name: string;
  server_url: string;
  device_key: string;
}
