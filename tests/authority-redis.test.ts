import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/http/app.js';
import type { WebhookJobData } from '../src/schemas/crmWebhook.js';
import { createWebhookSignature } from '../src/utils/hmac.js';
import { testConfig, toRawBody, validPayload } from './fixtures.js';

// CI must exercise actual Redis/BullMQ; local environments can opt in with REDIS_URL.
const enabled = Boolean(process.env.CI || process.env.REDIS_URL);
describe.runIf(enabled)('real Redis/BullMQ acknowledgement recovery', () => {
  let redis: Redis;
  let queue: Queue<WebhookJobData>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const raw = toRawBody(validPayload);
  const request = {method:'POST' as const,url:'/webhooks/crm',headers:{'content-type':'application/json','x-crm-signature':createWebhookSignature(raw,testConfig.WEBHOOK_SECRET)},payload:raw};
  beforeEach(async () => {
    redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {maxRetriesPerRequest:null, connectTimeout:1000});
    await redis.ping();
    queue = new Queue<WebhookJobData>(`authority-test-${randomUUID()}`, {connection:redis});
    app = await buildApp({config:{...testConfig,LOG_LEVEL:'silent'},redis,queue});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    try { if(app) await app.close(); if(queue) await queue.obliterate({force:true}); } finally { if(queue) await queue.close(); if(redis) redis.disconnect(); }
  });
  it('recovers a failed enqueue before commit', async () => {
    vi.spyOn(queue,'add').mockRejectedValueOnce(new Error('injected failure before write'));
    expect((await app.inject(request)).statusCode).toBe(500);
    expect(await queue.count()).toBe(0);
    const retry = await app.inject(request);
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toMatchObject({accepted:true,duplicate:false});
    expect(await queue.count()).toBe(1);
  });
  it('recovers a lost acknowledgement after actual commit', async () => {
    const add = queue.add.bind(queue);
    vi.spyOn(queue,'add').mockImplementationOnce(async (...args)=>{await add(...args);throw new Error('injected lost acknowledgement after Redis write');});
    expect((await app.inject(request)).statusCode).toBe(500);
    expect(await queue.count()).toBe(1);
    const retry = await app.inject(request);
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toMatchObject({accepted:false,duplicate:true});
    expect(await queue.count()).toBe(1);
  });
  it('stores a single waiting job for twenty simultaneous signed requests', async () => {
    const responses = await Promise.all(Array.from({length:20},()=>app.inject(request)));
    expect(responses.every(r=>r.statusCode===202)).toBe(true);
    expect(new Set(responses.map(r=>r.json().jobId)).size).toBe(1);
    expect(await queue.getWaitingCount()).toBe(1);
    expect(await queue.count()).toBe(1);
  });
});
