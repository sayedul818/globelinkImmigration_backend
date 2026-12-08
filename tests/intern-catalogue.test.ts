import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { Program, University } from '../src/models/education.js';
import { Application } from '../src/models/application.js';
import { CountryGuide } from '../src/models/country-guide.js';
import { DestinationContent } from '../src/models/destination-content.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });
const universityId = '507f1f77bcf86cd799439051';

afterEach(() => vi.restoreAllMocks());

describe('Marketing interns and the university catalogue', () => {
  it('can add and edit universities, courses, scholarships and countries', async () => {
    const app = createApp();
    // An empty body is refused by the form check (400), not by permissions (403).
    for (const path of ['/universities', '/programs', '/intakes', '/scholarships', '/countries']) {
      const response = await request(app).post(`/api/v1/education${path}`).set(as('MARKETING_INTERN')).send({});
      expect(response.status, path).toBe(400);
    }
  });

  it('can manage the country guides and study destination content', async () => {
    vi.spyOn(CountryGuide, 'find').mockReturnValue({ sort: () => ({ populate: async () => [] }) } as never);
    vi.spyOn(DestinationContent, 'find').mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => [] }) }) } as never);
    const app = createApp();
    expect((await request(app).get('/api/v1/country-guides/admin').set(as('MARKETING_INTERN'))).status).toBe(200);
    expect((await request(app).get('/api/v1/destination-content/admin').set(as('MARKETING_INTERN'))).status).toBe(200);
    expect((await request(app).post('/api/v1/country-guides/admin').set(as('MARKETING_INTERN')).send({})).status).toBe(400);
  });

  it('still cannot edit the homepage, CMS pages, students or applications', async () => {
    const app = createApp();
    expect((await request(app).post('/api/v1/homepage/admin/sections').set(as('MARKETING_INTERN')).send({})).status).toBe(403);
    expect((await request(app).post('/api/v1/cms/pages').set(as('MARKETING_INTERN')).send({})).status).toBe(403);
    expect((await request(app).get('/api/v1/education/students').set(as('MARKETING_INTERN'))).status).toBe(403);
  });

  it('does not see student applications on a university', async () => {
    const university = { _id: universityId, name: 'Test University', toObject() { return { _id: universityId, name: 'Test University' }; } };
    vi.spyOn(University, 'findById').mockReturnValue({ populate: async () => university } as never);
    vi.spyOn(Program, 'find').mockReturnValue({ sort: async () => [] } as never);
    const applications = vi.spyOn(Application, 'find').mockReturnValue({ sort: () => ({ limit: async () => [{ _id: 'app_1' }] }) } as never);
    const app = createApp();

    const intern = await request(app).get(`/api/v1/education/universities/${universityId}`).set(as('MARKETING_INTERN'));
    expect(intern.status).toBe(200);
    expect(intern.body.applications).toEqual([]);
    expect(applications).not.toHaveBeenCalled();

    const manager = await request(app).get(`/api/v1/education/universities/${universityId}`).set(as('EDUCATION_MANAGER'));
    expect(manager.body.applications).toHaveLength(1);
  });

  it('is shared by counsellors and counselling interns (same role)', async () => {
    vi.spyOn(CountryGuide, 'find').mockReturnValue({ sort: () => ({ populate: async () => [] }) } as never);
    const app = createApp();
    for (const role of ['EDUCATION_COUNSELLOR', 'SENIOR_EDUCATION_COUNSELLOR']) {
      expect((await request(app).post('/api/v1/education/universities').set(as(role)).send({})).status, role).toBe(400);
      expect((await request(app).post('/api/v1/education/scholarships').set(as(role)).send({})).status, role).toBe(400);
      expect((await request(app).get('/api/v1/country-guides/admin').set(as(role))).status, role).toBe(200);
      expect((await request(app).post('/api/v1/homepage/admin/sections').set(as(role)).send({})).status, role).toBe(403);
    }
  });

  it('is not given to HR or finance interns', async () => {
    const app = createApp();
    for (const role of ['HR_INTERN', 'FINANCE_INTERN']) {
      expect((await request(app).post('/api/v1/education/universities').set(as(role)).send({})).status).toBe(403);
      expect((await request(app).get('/api/v1/country-guides/admin').set(as(role))).status).toBe(403);
    }
  });
});
