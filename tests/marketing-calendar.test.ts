import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { Consultation, FollowUp } from '../src/models/crm.js';
import { Conversation } from '../src/models/inbox.js';
import { MarketingEvent } from '../src/models/marketing.js';
import { User } from '../src/models/user.js';

const me = '507f1f77bcf86cd799439011';
const someoneElse = '507f1f77bcf86cd799439099';
const eventId = '507f1f77bcf86cd799439055';
const tokenFor = (role: string) => signAccessToken({ sub: me, email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });

function chain(value: unknown) {
  const query: Record<string, unknown> = {};
  for (const method of ['select', 'populate', 'sort', 'limit', 'lean', 'skip']) query[method] = () => query;
  query['then'] = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
  return query as never;
}

afterEach(() => vi.restoreAllMocks());

const event = (overrides: Record<string, unknown> = {}) => ({
  _id: eventId,
  createdBy: someoneElse,
  ownerId: someoneElse,
  assigneeIds: [] as string[],
  set: vi.fn(),
  save: vi.fn().mockResolvedValue(undefined),
  populate: vi.fn().mockResolvedValue(undefined),
  deleteOne: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});
const body = { title: 'Instagram reel: UK intake', type: 'SOCIAL_POST', channels: ['INSTAGRAM'], startAt: '2026-12-20T10:00:00Z' };

describe('Marketing calendar access', () => {
  it('is for the marketing team and executives', async () => {
    const app = createApp();
    expect((await request(app).get('/api/v1/marketing/team')).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'HR_MANAGER', 'IELTS_INSTRUCTOR', 'CUSTOMER']) {
      expect((await request(app).get('/api/v1/marketing/team').set(as(role))).status, role).toBe(403);
    }
    vi.spyOn(User, 'find').mockReturnValue(chain([]));
    for (const role of ['MARKETING_INTERN', 'MARKETING_EXECUTIVE', 'MARKETING_MANAGER', 'CEO']) {
      expect((await request(app).get('/api/v1/marketing/team').set(as(role))).status, role).toBe(200);
    }
  });

  it("stops an intern changing someone else's item", async () => {
    vi.spyOn(MarketingEvent, 'findById').mockResolvedValue(event() as never);
    const response = await request(createApp()).patch(`/api/v1/marketing/events/${eventId}`).set(as('MARKETING_INTERN')).send(body);
    expect(response.status).toBe(403);
  });

  it('lets an assignee update an item, and a manager any item', async () => {
    const assigned = event({ assigneeIds: [me] });
    vi.spyOn(MarketingEvent, 'findById').mockResolvedValue(assigned as never);
    vi.spyOn(User, 'countDocuments').mockResolvedValue(1 as never);
    expect((await request(createApp()).patch(`/api/v1/marketing/events/${eventId}`).set(as('MARKETING_INTERN')).send({ ...body, status: 'DONE' })).status).toBe(200);
    expect(assigned.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'DONE', completedAt: expect.any(Date) }));

    const other = event();
    vi.spyOn(MarketingEvent, 'findById').mockResolvedValue(other as never);
    expect((await request(createApp()).delete(`/api/v1/marketing/events/${eventId}`).set(as('MARKETING_MANAGER'))).status).toBe(204);
    expect(other.deleteOne).toHaveBeenCalled();
  });

  it('refuses an end before the start', async () => {
    const response = await request(createApp()).post('/api/v1/marketing/events').set(as('MARKETING_EXECUTIVE')).send({ ...body, endAt: '2026-12-19T10:00:00Z' });
    expect(response.status).toBe(400);
  });

  it('only loads up to about three months at a time', async () => {
    const response = await request(createApp()).get('/api/v1/marketing/calendar?from=2026-01-01&to=2026-12-31').set(as('MARKETING_EXECUTIVE'));
    expect(response.status).toBe(400);
  });
});

describe('Today in Marketing', () => {
  function quiet() {
    vi.spyOn(FollowUp, 'countDocuments').mockResolvedValue(0 as never);
    vi.spyOn(FollowUp, 'find').mockReturnValue(chain([]));
    vi.spyOn(MarketingEvent, 'find').mockReturnValue(chain([]));
    vi.spyOn(MarketingEvent, 'countDocuments').mockResolvedValue(0 as never);
    vi.spyOn(Consultation, 'find').mockReturnValue(chain([]));
  }

  it("shows an intern only their own follow-ups and no inbox (they can't open it)", async () => {
    quiet();
    const inbox = vi.spyOn(Conversation, 'countDocuments');
    const response = await request(createApp()).get('/api/v1/marketing/today').set(as('MARKETING_INTERN'));
    expect(response.status).toBe(200);
    expect(response.body.inbox).toBeNull();
    expect(response.body.followUps.scope).toBe('mine');
    expect(inbox).not.toHaveBeenCalled();
    expect(vi.mocked(FollowUp.countDocuments).mock.calls[0]![0]).toMatchObject({ assignedTo: expect.anything() });
  });

  it("gives managers the team's follow-ups and the unread inbox", async () => {
    quiet();
    vi.spyOn(Conversation, 'countDocuments').mockResolvedValue(3 as never);
    vi.spyOn(Conversation, 'find').mockReturnValue(chain([{ _id: 'c1', platform: 'WHATSAPP', contact: { name: 'Rahim' }, unreadCount: 2, lastMessageText: 'Is the UK intake open?', lastMessageAt: new Date() }]));
    const response = await request(createApp()).get('/api/v1/marketing/today').set(as('MARKETING_MANAGER'));
    expect(response.status).toBe(200);
    expect(response.body.followUps.scope).toBe('team');
    expect(response.body.inbox).toMatchObject({ unread: 3, items: [{ contact: 'Rahim', unreadCount: 2 }] });
    expect(vi.mocked(FollowUp.countDocuments).mock.calls[0]![0]).not.toHaveProperty('assignedTo');
  });
});
