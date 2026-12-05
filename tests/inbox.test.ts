import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { wordSearch } from '../src/crm/shared.js';
import { templateSchema } from '../src/inbox/routes.js';
import { MAX_REPLY_LENGTH, replyWindow } from '../src/meta/messaging.js';
import { INBOX_SCOPES, META_SCOPES } from '../src/meta/service.js';
import mongoose from 'mongoose';

// The app registers the model; importing the model file again here can load it twice under parallel runs.
const Lead = mongoose.model('Lead');

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });
const CONVERSATION = '507f1f77bcf86cd799439033';
const HOUR = 3600_000;

describe('Meta messaging window', () => {
  const now = Date.UTC(2026, 11, 4, 12);

  it('allows a normal reply within 24 hours of the customer’s last message', () => {
    const window = replyWindow(new Date(now - 23 * HOUR), now);
    expect(window.mode).toBe('STANDARD');
    expect(window.closesAt?.getTime()).toBe(now + HOUR);
  });

  it('needs the human agent tag from 24 hours to 7 days', () => {
    expect(replyWindow(new Date(now - 24 * HOUR), now).mode).toBe('HUMAN_AGENT');
    expect(replyWindow(new Date(now - 6.9 * 24 * HOUR), now).mode).toBe('HUMAN_AGENT');
  });

  it('blocks replies after 7 days, or before the customer has written', () => {
    expect(replyWindow(new Date(now - 7 * 24 * HOUR), now).mode).toBe('CLOSED');
    expect(replyWindow(undefined, now).mode).toBe('CLOSED');
  });

  it('keeps Instagram replies shorter than Messenger replies', () => {
    expect(MAX_REPLY_LENGTH.INSTAGRAM).toBe(1000);
    expect(MAX_REPLY_LENGTH.MESSENGER).toBe(2000);
  });

  it('asks Meta for the messaging permissions when connecting', () => {
    for (const scope of INBOX_SCOPES) expect(META_SCOPES).toContain(scope);
  });
});

describe('Reply templates', () => {
  it('needs a name and a reply that fits Instagram', () => {
    expect(templateSchema.safeParse({ title: 'Office hours', body: 'We are open 10 am to 7 pm, Saturday to Thursday.' }).success).toBe(true);
    expect(templateSchema.safeParse({ title: '', body: 'Hello' }).success).toBe(false);
    expect(templateSchema.safeParse({ title: 'Long', body: 'x'.repeat(1001) }).success).toBe(false);
    expect(templateSchema.safeParse({ title: 'A', body: 'B', usageCount: 9 }).success).toBe(false);
  });
});

describe('Lead search', () => {
  it('matches each word on its own, so a full name finds first and last name', () => {
    const filter = wordSearch('  Nadia   Islam ', ['firstName', 'lastName']) as { $and: { $or: Record<string, RegExp>[] }[] };
    expect(filter.$and).toHaveLength(2);
    expect(filter.$and[1]!.$or[1]!['lastName']!.test('islam')).toBe(true);
    expect(filter.$and[0]!.$or[0]!['firstName']!.test('Nadia')).toBe(true);
  });
});

describe('Leads started from a chat', () => {
  it('may have no phone or email yet when they come from a conversation', () => {
    const lead = new Lead({ firstName: 'Nadia', source: 'Instagram DM', social: { platform: 'INSTAGRAM', participantId: 'IGSID1' } });
    expect(lead.validateSync()).toBeUndefined();
    const manual = new Lead({ firstName: 'Nadia', source: 'Walk-in' });
    expect(manual.validateSync()?.errors['email']).toBeDefined();
  });
});

describe('Inbox access', () => {
  it('needs a sign-in', async () => {
    const response = await request(createApp()).get('/api/v1/inbox/conversations');
    expect(response.status).toBe(401);
  });

  it('is closed to roles that do not work on leads', async () => {
    for (const role of ['HR_MANAGER', 'MARKETING_INTERN', 'ACCOUNTANT']) {
      const response = await request(createApp()).get('/api/v1/inbox/summary').set(as(role));
      expect(response.status).toBe(403);
    }
  });

  it('lets only managers edit templates or sync', async () => {
    const template = await request(createApp()).post('/api/v1/inbox/templates').set(as('EDUCATION_COUNSELLOR')).send({ title: 'Hi', body: 'Hello' });
    expect(template.status).toBe(403);
    const sync = await request(createApp()).post('/api/v1/inbox/sync').set(as('MARKETING_EXECUTIVE'));
    expect(sync.status).toBe(403);
  });

  it('refuses an empty reply before touching the database', async () => {
    const response = await request(createApp()).post(`/api/v1/inbox/conversations/${CONVERSATION}/messages`).set(as('EDUCATION_COUNSELLOR')).send({ text: '   ' });
    expect(response.status).toBe(400);
  });

  it('refuses a change with nothing to change', async () => {
    const response = await request(createApp()).patch(`/api/v1/inbox/conversations/${CONVERSATION}`).set(as('MARKETING_MANAGER')).send({});
    expect(response.status).toBe(400);
  });

  it('refuses a new lead without a first name', async () => {
    const response = await request(createApp()).post(`/api/v1/inbox/conversations/${CONVERSATION}/lead`).set(as('EDUCATION_COUNSELLOR')).send({ create: { firstName: '' } });
    expect(response.status).toBe(400);
  });
});
