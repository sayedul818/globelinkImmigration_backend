import { createHmac } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { decryptToken, encryptToken, verifyWebhookSignature } from '../src/meta/crypto.js';
import { guessPipeline, humanize, mapLeadFields } from '../src/meta/leads.js';

const SETTINGS = {
  META_APP_ID: '1234567890',
  META_APP_SECRET: 'test-app-secret-value',
  META_WEBHOOK_VERIFY_TOKEN: 'verify-me-please',
  CORS_ORIGINS: 'https://site.example',
};

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

function withSettings() {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const [key, value] of Object.entries(SETTINGS)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  });
  afterEach(() => {
    for (const key of Object.keys(SETTINGS)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

describe('Meta token encryption', () => {
  const config = loadConfig({ ...process.env, META_TOKEN_ENCRYPTION_KEY: 'key-one' });

  it('round-trips and never stores the plain token', () => {
    const stored = encryptToken(config, 'EAAB-secret-token');
    expect(stored).not.toContain('EAAB');
    expect(stored.startsWith('v1.')).toBe(true);
    expect(decryptToken(config, stored)).toBe('EAAB-secret-token');
    expect(encryptToken(config, 'EAAB-secret-token')).not.toBe(stored);
  });

  it('fails with another key or a changed value', () => {
    const stored = encryptToken(config, 'token');
    expect(() => decryptToken(loadConfig({ ...process.env, META_TOKEN_ENCRYPTION_KEY: 'key-two' }), stored)).toThrow();
    const parts = stored.split('.');
    parts[3] = Buffer.from('other').toString('base64url');
    expect(() => decryptToken(config, parts.join('.'))).toThrow();
  });
});

describe('Meta webhook signature', () => {
  const body = Buffer.from('{"object":"page"}');
  const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  it('accepts only the app secret signature', () => {
    expect(verifyWebhookSignature('secret', body, sign('secret'))).toBe(true);
    expect(verifyWebhookSignature('secret', body, sign('other'))).toBe(false);
    expect(verifyWebhookSignature('secret', body, undefined)).toBe(false);
    expect(verifyWebhookSignature('secret', body, 'sha256=short')).toBe(false);
    expect(verifyWebhookSignature('', body, sign(''))).toBe(false);
  });
});

describe('Meta lead mapping', () => {
  it('maps standard fields and the usual custom questions', () => {
    const mapped = mapLeadFields([
      { name: 'full_name', values: ['Saimon Sakib Khan'] },
      { name: 'email', values: ['Saimon@Example.com'] },
      { name: 'phone_number', values: ['+8801711111111'] },
      { name: 'which_country_are_you_interested_in?', values: ['Malaysia'] },
      { name: 'service_you_need', values: ['Student Visa'] },
      { name: 'last_education', values: ['HSC'] },
      { name: 'your_budget', values: ['BDT 5–8 lakh'] },
      { name: 'preferred_intake', values: ['January 2027'] },
      { name: 'anything_else?', values: ['Call after 5pm'] },
      { name: 'city', values: ['Dhaka'] },
    ]);
    expect(mapped.firstName).toBe('Saimon');
    expect(mapped.lastName).toBe('Sakib Khan');
    expect(mapped.email).toBe('saimon@example.com');
    expect(mapped.phone).toBe('+8801711111111');
    expect(mapped.inquiry.destination).toBe('Malaysia');
    expect(mapped.interestedService).toBe('Student Visa');
    expect(mapped.inquiry.currentEducation).toBe('HSC');
    expect(mapped.budget).toBe('BDT 5–8 lakh');
    expect(mapped.inquiry.intake).toBe('January 2027');
    expect(mapped.inquiry.message).toBe('Anything else?: Call after 5pm');
    expect(mapped.answers).toHaveLength(10);
  });

  it('handles separate name fields, empty answers and no name', () => {
    expect(mapLeadFields([{ name: 'first_name', values: ['Ayesha'] }, { name: 'last_name', values: ['Rahman'] }])).toMatchObject({ firstName: 'Ayesha', lastName: 'Rahman' });
    const empty = mapLeadFields([{ name: 'email', values: [''] }]);
    expect(empty.firstName).toBe('Meta lead');
    expect(empty.email).toBeUndefined();
    expect(empty.answers).toHaveLength(0);
  });

  it('labels questions and guesses the pipeline', () => {
    expect(humanize('which_country_are_you_interested_in?')).toBe('Which country are you interested in?');
    expect(guessPipeline('Tourist Visa')).toBe('TOURIST');
    expect(guessPipeline(undefined, 'Thailand tour package form')).toBe('TOURIST');
    expect(guessPipeline('Student Visa', 'Malaysia Admission')).toBe('STUDENT');
  });
});

describe('Meta webhook endpoint', () => {
  withSettings();

  it('answers Meta’s verification check only with the right token', async () => {
    const app = createApp();
    const ok = await request(app).get('/api/v1/meta/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': SETTINGS.META_WEBHOOK_VERIFY_TOKEN, 'hub.challenge': '987654' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('987654');
    const wrong = await request(app).get('/api/v1/meta/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' });
    expect(wrong.status).toBe(403);
  });

  it('rejects unsigned or wrongly signed deliveries', async () => {
    const app = createApp();
    const payload = JSON.stringify({ object: 'page', entry: [] });
    const unsigned = await request(app).post('/api/v1/meta/webhook').set('Content-Type', 'application/json').send(payload);
    expect(unsigned.status).toBe(401);
    const forged = await request(app)
      .post('/api/v1/meta/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${createHmac('sha256', 'wrong').update(payload).digest('hex')}`)
      .send(payload);
    expect(forged.status).toBe(401);
  });

  it('is switched off until the app secret is set', async () => {
    delete process.env['META_APP_SECRET'];
    const response = await request(createApp()).post('/api/v1/meta/webhook').set('Content-Type', 'application/json').send('{}');
    expect(response.status).toBe(503);
  });
});

describe('Meta settings access', () => {
  withSettings();

  it('is only for managers who run integrations', async () => {
    expect((await request(createApp()).get('/api/v1/meta/status')).status).toBe(401);
    for (const role of ['MARKETING_EXECUTIVE', 'MARKETING_INTERN', 'EDUCATION_COUNSELLOR', 'HR_MANAGER', 'CUSTOMER']) {
      const response = await request(createApp()).post('/api/v1/meta/connect').set('Authorization', `Bearer ${tokenFor(role)}`).send({});
      expect(response.status, role).toBe(403);
    }
  });

  it('builds the Facebook sign-in link with a signed state', async () => {
    const response = await request(createApp())
      .post('/api/v1/meta/connect')
      .set('Authorization', `Bearer ${tokenFor('MARKETING_MANAGER')}`)
      .send({ returnTo: 'https://evil.example/steal' });
    expect(response.status).toBe(200);
    const url = new URL(response.body.url);
    expect(url.hostname).toBe('www.facebook.com');
    expect(url.searchParams.get('client_id')).toBe(SETTINGS.META_APP_ID);
    expect(url.searchParams.get('scope')).toContain('leads_retrieval');
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/meta\/oauth\/callback$/);
    expect(url.toString()).not.toContain(SETTINGS.META_APP_SECRET);
    const state = jwt.verify(url.searchParams.get('state')!, loadConfig().JWT_ACCESS_SECRET) as { returnTo: string; sub: string };
    // Unknown sites are replaced with the website's own settings page.
    expect(state.returnTo).toBe('https://site.example/dashboard/integrations/meta');
    expect(state.sub).toBe('507f1f77bcf86cd799439011');
  });

  it('refuses to connect before the app is set up', async () => {
    delete process.env['META_APP_ID'];
    const response = await request(createApp()).post('/api/v1/meta/connect').set('Authorization', `Bearer ${tokenFor('CEO')}`).send({});
    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain('META_APP_ID');
  });

  it('sends people back with an error when the sign-in link is forged', async () => {
    const response = await request(createApp()).get('/api/v1/meta/oauth/callback').query({ code: 'x', state: 'not-a-token' });
    expect(response.status).toBe(302);
    const location = new URL(response.headers['location']!);
    expect(location.origin).toBe('https://site.example');
    expect(location.searchParams.get('meta')).toBe('error');
  });
});
