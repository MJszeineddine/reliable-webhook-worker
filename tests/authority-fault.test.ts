import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { buildApp } from '../src/http/app.js';
import type { WebhookJobData } from '../src/schemas/crmWebhook.js';
import { createWebhookSignature } from '../src/utils/hmac.js';
import { testConfig, toRawBody, validPayload } from './fixtures.js';

async function scenario(mode:'before-write'|'after-write'|'none') {
  const jobs = new Map<string,{id:string}>();
  let fault = mode;
  const queue = {getJob:vi.fn(async(id:string)=>jobs.get(id)),add:vi.fn(async (_name:string,_data:unknown,opts:{jobId:string})=>{if(fault==='before-write') {fault='none';throw new Error('simulated outage before write');} const job=jobs.get(opts.jobId)??{id:opts.jobId};jobs.set(opts.jobId,job);if(fault==='after-write') {fault='none';throw new Error('simulated lost acknowledgement after write');}return job;})} as unknown as Queue<WebhookJobData>;
  const app = await buildApp({config:{...testConfig,LOG_LEVEL:'silent'},redis:{} as Redis,queue});
  const raw = toRawBody(validPayload);
  const request={method:'POST' as const,url:'/webhooks/crm',headers:{'content-type':'application/json','x-crm-signature':createWebhookSignature(raw,testConfig.WEBHOOK_SECRET)},payload:raw};
  return {app,jobs,request};
}
describe('queue acknowledgement failure recovery (mock-backed handler tests)',()=>{
  it('retries a failed write instead of acknowledging a nonexistent job',async()=>{const {app,jobs,request}=await scenario('before-write');try{const first=await app.inject(request);const retry=await app.inject(request);expect(first.statusCode).toBe(500);expect(retry.statusCode).toBe(202);expect(retry.json()).toMatchObject({accepted:true,duplicate:false});expect(jobs.size).toBe(1);console.log(JSON.stringify({scenario:'before_write',first_http:first.statusCode,retry_http:retry.statusCode,queued_jobs:jobs.size}));}finally{await app.close();}});
  it('recognizes a committed job when the first acknowledgement was lost',async()=>{const {app,jobs,request}=await scenario('after-write');try{const first=await app.inject(request);const retry=await app.inject(request);expect(first.statusCode).toBe(500);expect(retry.statusCode).toBe(202);expect(retry.json()).toMatchObject({accepted:false,duplicate:true});expect(jobs.size).toBe(1);console.log(JSON.stringify({scenario:'after_write',first_http:first.statusCode,retry_http:retry.statusCode,queued_jobs:jobs.size}));}finally{await app.close();}});
  it('uses the same queue identity on concurrent retries',async()=>{const {app,jobs,request}=await scenario('none');try{const results=await Promise.all(Array.from({length:20},()=>app.inject(request)));expect(results.every(r=>r.statusCode===202)).toBe(true);expect(new Set(results.map(r=>r.json().jobId)).size).toBe(1);expect(jobs.size).toBe(1);console.log(JSON.stringify({scenario:'concurrent_mock',requests:20,queued_jobs:jobs.size}));}finally{await app.close();}});
});
