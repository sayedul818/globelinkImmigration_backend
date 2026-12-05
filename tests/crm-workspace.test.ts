import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { csvCell, leadAssessmentSchema, reassignSchema } from '../src/crm/workspace.js';
import { assessmentSuitability } from '../src/models/crm.js';
import mongoose from 'mongoose';

// The app registers the model; importing the model file again here can load it twice under parallel runs.
const Lead = mongoose.model('Lead');

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });
const LEAD = '507f1f77bcf86cd799439022';

const scores = { academicProfile: 4, englishProficiency: 3, financialCapacity: 4, travelVisaHistory: 3, documentReadiness: 3 };

describe('Lead profile assessment', () => {
  it('scores 20+ as high, 14+ as medium and the rest as low', () => {
    expect(assessmentSuitability(25)).toBe('HIGH');
    expect(assessmentSuitability(20)).toBe('HIGH');
    expect(assessmentSuitability(19)).toBe('MEDIUM');
    expect(assessmentSuitability(14)).toBe('MEDIUM');
    expect(assessmentSuitability(13)).toBe('LOW');
  });

  it('needs all five scores between 1 and 5', () => {
    expect(leadAssessmentSchema.safeParse({ scores }).success).toBe(true);
    expect(leadAssessmentSchema.safeParse({ scores: { ...scores, documentReadiness: 6 } }).success).toBe(false);
    expect(leadAssessmentSchema.safeParse({ scores: { ...scores, academicProfile: 0 } }).success).toBe(false);
    const { travelVisaHistory, ...missing } = scores;
    void travelVisaHistory;
    expect(leadAssessmentSchema.safeParse({ scores: missing }).success).toBe(false);
  });

  it('rejects fields it does not know', () => {
    expect(leadAssessmentSchema.safeParse({ scores, totalScore: 25 }).success).toBe(false);
  });

  it('is stored on the lead with its total and suitability', () => {
    const lead = new Lead({ firstName: 'A', phone: '+8801700000000', source: 'Walk-in', assessment: { scores, totalScore: 17, suitability: 'MEDIUM' } });
    expect(lead.validateSync()).toBeUndefined();
    const bad = new Lead({ firstName: 'A', phone: '+8801700000000', source: 'Walk-in', assessment: { scores, totalScore: 17, suitability: 'GREAT' } });
    expect(bad.validateSync()?.errors['assessment.suitability']).toBeDefined();
  });

  it('refuses a bad score before touching the database', async () => {
    const response = await request(createApp()).put(`/api/v1/crm/leads/${LEAD}/assessment`).set(as('EDUCATION_COUNSELLOR')).send({ scores: { ...scores, financialCapacity: 9 } });
    expect(response.status).toBe(400);
  });
});

describe('Lead export', () => {
  it('quotes commas, quotes and new lines', () => {
    expect(csvCell('Dhaka, Bangladesh')).toBe('"Dhaka, Bangladesh"');
    expect(csvCell('He said "yes"')).toBe('"He said ""yes"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(5)).toBe('5');
  });

  it('stops spreadsheet formulas but keeps phone numbers readable', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(csvCell('+880 1711-000001')).toBe('+880 1711-000001');
  });
});

describe('Counsellor management', () => {
  it('needs a different person to move leads to', () => {
    expect(reassignSchema.safeParse({ from: LEAD, to: LEAD }).success).toBe(false);
    expect(reassignSchema.safeParse({ from: LEAD, to: null }).success).toBe(true);
    expect(reassignSchema.parse({ from: LEAD, to: '507f1f77bcf86cd799439033' }).include).toBe('open');
  });
});

describe('CRM workspace access', () => {
  const app = createApp();

  it('needs a signed-in user', async () => {
    expect((await request(app).get('/api/v1/crm/board')).status).toBe(401);
    expect((await request(app).get('/api/v1/crm/reports')).status).toBe(401);
  });

  it('keeps the team page and bulk moves for people who assign leads', async () => {
    for (const role of ['EDUCATION_COUNSELLOR', 'MARKETING_EXECUTIVE', 'MARKETING_INTERN']) {
      expect((await request(app).get('/api/v1/crm/team').set(as(role))).status).toBe(403);
      expect((await request(app).post('/api/v1/crm/team/reassign').set(as(role)).send({ from: LEAD, to: null })).status).toBe(403);
    }
  });

  it('limits reports to staff with report access, and exports to report.export', async () => {
    expect((await request(app).get('/api/v1/crm/reports').set(as('MARKETING_INTERN'))).status).toBe(403);
    expect((await request(app).get('/api/v1/crm/reports').set(as('ACCOUNTANT'))).status).toBe(403);
    expect((await request(app).get('/api/v1/crm/reports/export.csv').set(as('EDUCATION_COUNSELLOR'))).status).toBe(403);
    expect((await request(app).get('/api/v1/crm/reports/export.csv').set(as('MARKETING_EXECUTIVE'))).status).toBe(403);
  });

  it('checks report dates before querying', async () => {
    const backwards = await request(app).get('/api/v1/crm/reports').query({ from: '2026-12-01', to: '2026-11-01' }).set(as('MARKETING_MANAGER'));
    expect(backwards.status).toBe(400);
    const tooLong = await request(app).get('/api/v1/crm/reports').query({ from: '2020-01-01', to: '2026-01-01' }).set(as('MARKETING_MANAGER'));
    expect(tooLong.status).toBe(400);
    const badZone = await request(app).get('/api/v1/crm/reports').query({ tz: 'Asia/Dhaka' }).set(as('MARKETING_MANAGER'));
    expect(badZone.status).toBe(400);
  });

  it('only lets staff who can create students open a student file', async () => {
    for (const role of ['MARKETING_MANAGER', 'MARKETING_EXECUTIVE']) {
      expect((await request(app).post(`/api/v1/crm/leads/${LEAD}/student`).set(as(role))).status).toBe(403);
    }
  });

  it('refuses to move leads to the same person', async () => {
    const response = await request(app).post('/api/v1/crm/team/reassign').set(as('EDUCATION_MANAGER')).send({ from: LEAD, to: LEAD });
    expect(response.status).toBe(400);
  });
});
