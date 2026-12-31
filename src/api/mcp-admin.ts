import { Hono } from 'hono';
import { requestIp, safeRecordAuditLog } from '../audit';
import {
  createAgentToken,
  getAgentTokenById,
  listAgentTokens,
  normalizeAgentTokenId,
  parseCreateAgentTokenInput,
  reissueAgentToken,
  revealAgentToken,
  revokeAgentToken,
  revokeAllAgentTokens,
} from '../auth/agent-token';
import { getTokenVault } from '../auth/token-vault';
import {
  getEmailSenderConfig,
  getMcpSettings,
  selectedSenderAddress,
  setMcpSettings,
} from '../settings';
import {
  getInstanceAgentDaySendCount,
  listKnownPrefixes,
} from '../services/mail-query';
import { latestReceivingAddress, mailDomainFromAddress } from './settings';
import type { Env } from '../types';

export const mcpAdminRoutes = new Hono<{ Bindings: Env }>();

mcpAdminRoutes.get('/', async (c) => {
  const vault = await getTokenVault(c.env);
  const [settings, tokens, knownPrefixes, senderConfig, latestToAddr, instanceDayUsed] =
    await Promise.all([
      getMcpSettings(c.env.DB),
      listAgentTokens(c.env.DB, vault.vault?.keyId ?? null),
      listKnownPrefixes(c.env.DB),
      getEmailSenderConfig(c.env.DB, c.env.EMAIL_FROM_ADDRESS),
      latestReceivingAddress(c.env.DB),
      getInstanceAgentDaySendCount(c.env.DB),
    ]);

  const receiveDomain = mailDomainFromAddress(latestToAddr);
  const sendDomain = mailDomainFromAddress(selectedSenderAddress(senderConfig)) || receiveDomain;

  return c.json({
    settings,
    tokens,
    known_prefixes: knownPrefixes,
    domains: {
      send_domain: sendDomain,
      receive_domain: receiveDomain,
    },
    endpoint_path: '/mcp',
    // Lets the console explain why copy is unavailable without exposing the key.
    token_vault: vault.status,
    usage: {
      instance_day_used: instanceDayUsed,
    },
  });
});

mcpAdminRoutes.put('/', async (c) => {
  const body = await c.req.json<{ enabled?: unknown; daily_send_limit?: unknown }>().catch(() => null);
  if (!body || typeof body !== 'object') {
    return c.json({ error: '无效的请求格式' }, 400);
  }
  if (typeof body.enabled !== 'boolean') {
    return c.json({ error: 'enabled 必须是布尔值' }, 400);
  }
  const limitNum = typeof body.daily_send_limit === 'number'
    ? body.daily_send_limit
    : typeof body.daily_send_limit === 'string' && /^\d+$/.test(body.daily_send_limit.trim())
      ? Number(body.daily_send_limit.trim())
      : Number.NaN;
  if (!Number.isSafeInteger(limitNum) || limitNum < 0 || limitNum > 10_000) {
    return c.json({ error: '实例每日 Agent 发信上限需为 0–10000 的整数' }, 400);
  }

  await setMcpSettings(c.env.DB, {
    enabled: body.enabled,
    daily_send_limit: limitNum,
  });

  await safeRecordAuditLog(c.env.DB, {
    category: 'settings',
    action: 'settings.mcp.update',
    status: 'success',
    actor: 'admin',
    targetType: 'mcp_settings',
    summary: `Agent MCP 接入已${body.enabled ? '启用' : '停用'}（实例每日发信上限 ${limitNum} 封）`,
    details: { enabled: body.enabled, daily_send_limit: limitNum },
    ipAddress: requestIp(c.req.raw),
  });

  return c.json({
    success: true,
    settings: { enabled: body.enabled, daily_send_limit: limitNum },
  });
});

mcpAdminRoutes.post('/tokens', async (c) => {
  const body = await c.req.json<unknown>().catch(() => null);
  const parsed = parseCreateAgentTokenInput(body);
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, 400);
  }

  // Without a vault the token is still created, shown once and stored as a
  // hash only, so a missing Secret never blocks issuing tokens.
  const { vault } = await getTokenVault(c.env);
  const created = await createAgentToken(c.env.DB, parsed.data, vault);

  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.agent_token.create',
    status: 'success',
    actor: 'admin',
    targetType: 'agent_token',
    targetId: created.item.id,
    summary: `已创建 Agent Token「${created.item.name}」`,
    details: {
      name: created.item.name,
      scopes: created.item.scopes,
      prefixes: created.item.prefixes,
      allow_plus_tags: created.item.allow_plus_tags,
      recipient_policy: created.item.recipient_policy,
      send_limit_hour: created.item.send_limit_hour,
      send_limit_day: created.item.send_limit_day,
      expires_at: created.item.expires_at,
    },
    ipAddress: requestIp(c.req.raw),
  });

  return c.json(created, 201);
});

mcpAdminRoutes.post('/tokens/revoke-all', async (c) => {
  const revokedCount = await revokeAllAgentTokens(c.env.DB);
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.agent_token.revoke_all',
    status: 'success',
    actor: 'admin',
    targetType: 'agent_token',
    summary: `已吊销全部有效 Agent Token（共 ${revokedCount} 个）`,
    details: { revoked_count: revokedCount },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true, revoked_count: revokedCount });
});

mcpAdminRoutes.post('/tokens/:id/revoke', async (c) => {
  const id = normalizeAgentTokenId(c.req.param('id'));
  if (id === null) {
    return c.json({ error: '无效的 Token ID' }, 400);
  }

  const existing = await getAgentTokenById(c.env.DB, id);
  if (!existing) {
    return c.json({ error: 'Agent Token 不存在' }, 404);
  }

  await revokeAgentToken(c.env.DB, id);
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.agent_token.revoke',
    status: 'success',
    actor: 'admin',
    targetType: 'agent_token',
    targetId: id,
    summary: `已吊销 Agent Token「${existing.name}」`,
    details: { name: existing.name },
    ipAddress: requestIp(c.req.raw),
  });

  return c.json({ success: true });
});

// Returns the plaintext of a copyable static token so the console can copy
// it or fill it into a config snippet. Every reveal is audited; the audit
// entry and logs never contain the token itself.
mcpAdminRoutes.post('/tokens/:id/reveal', async (c) => {
  const id = normalizeAgentTokenId(c.req.param('id'));
  if (id === null) {
    return c.json({ error: '无效的 Token ID' }, 400);
  }
  const result = await revealAgentToken(c.env.DB, id, (await getTokenVault(c.env)).vault);
  if (!result.ok) {
    return c.json({ error: result.error }, result.status);
  }
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.agent_token.reveal',
    status: 'success',
    actor: 'admin',
    targetType: 'agent_token',
    targetId: id,
    summary: `已在控制台复制 Agent Token「${result.item.name}」`,
    details: { name: result.item.name },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ token: result.token, item: result.item });
});

// For tokens that cannot be copied (hash only, or sealed under a previous
// TOKEN_VAULT_KEY): issue a copyable token with the same policy and
// expiry. The original keeps working until the administrator revokes it.
mcpAdminRoutes.post('/tokens/:id/reissue', async (c) => {
  const id = normalizeAgentTokenId(c.req.param('id'));
  if (id === null) {
    return c.json({ error: '无效的 Token ID' }, 400);
  }
  const result = await reissueAgentToken(c.env.DB, id, (await getTokenVault(c.env)).vault);
  if (!result.ok) {
    return c.json({ error: result.error }, result.status);
  }
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.agent_token.reissue',
    status: 'success',
    actor: 'admin',
    targetType: 'agent_token',
    targetId: result.created.item.id,
    summary: `已按「${result.source.name}」的权限生成可复制的新 Agent Token（原 Token 未吊销）`,
    details: { source_id: result.source.id, name: result.created.item.name },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json(result.created, 201);
});
