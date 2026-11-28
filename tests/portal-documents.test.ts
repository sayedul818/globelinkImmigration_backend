import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { SUGGESTED_DOCUMENTS, buildDocumentChecklist } from '../src/portal/documents.js';
import { isPrivateFileIn } from '../src/lib/private-files.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

describe('portal document checklist', () => {
  it('suggests common documents when staff have not set a checklist', () => {
    const result = buildDocumentChecklist([], []);
    expect(result.usingSuggestions).toBe(true);
    expect(result.items).toHaveLength(SUGGESTED_DOCUMENTS.length);
    expect(result.items.every((item) => item.status === 'NEEDED')).toBe(true);
  });

  it('combines staff ticks with student uploads', () => {
    const result = buildDocumentChecklist(
      [
        { name: 'Passport', required: true, received: true },
        { name: 'IELTS result', required: true, received: false },
        { name: 'Bank statement', required: true, received: false },
        { name: 'Sponsor letter', required: true, received: false },
        { name: 'Not needed', required: false, received: false },
      ],
      [
        { _id: 'a', checklistItem: 'IELTS result', originalName: 'ielts.pdf', status: 'UPLOADED' },
        { _id: 'b', checklistItem: 'bank statement', originalName: 'bank.pdf', status: 'REJECTED', reviewNote: 'Older than 3 months' },
        { _id: 'c', checklistItem: 'Extra certificate', originalName: 'extra.pdf', status: 'VERIFIED' },
      ],
    );
    const status = Object.fromEntries(result.items.map((item) => [item.name, item.status]));
    expect(result.usingSuggestions).toBe(false);
    expect(status).toEqual({
      Passport: 'VERIFIED',
      'IELTS result': 'IN_REVIEW',
      'Bank statement': 'REJECTED',
      'Sponsor letter': 'NEEDED',
      'Extra certificate': 'VERIFIED',
    });
    expect(result.items.find((item) => item.name === 'Bank statement')?.upload?.reviewNote).toBe('Older than 3 months');
  });

  it('only accepts files from the private portal folder', () => {
    expect(isPrivateFileIn('globelink/portal/documents', 'globelink/portal/documents/x1.pdf', ['pdf', 'jpe?g'])).toBe(true);
    expect(isPrivateFileIn('globelink/portal/documents', 'globelink/portal/documents/x1.jpeg', ['pdf', 'jpe?g'])).toBe(true);
    expect(isPrivateFileIn('globelink/portal/documents', 'globelink/careers/cv/x1.pdf', ['pdf'])).toBe(false);
    expect(isPrivateFileIn('globelink/portal/documents', 'globelink/portal/documents/x1.exe', ['pdf'])).toBe(false);
  });
});

describe('portal document access', () => {
  it('requires sign-in to upload', async () => {
    expect((await request(createApp()).post('/api/v1/portal/documents/upload-signature')).status).toBe(401);
  });

  it('keeps document review for staff who manage students', async () => {
    const app = createApp();
    const id = '507f1f77bcf86cd799439012';
    expect((await request(app).patch(`/api/v1/portal/staff/documents/${id}`).set('Authorization', `Bearer ${tokenFor('CUSTOMER')}`).send({ status: 'VERIFIED' })).status).toBe(403);
    expect((await request(app).get(`/api/v1/portal/staff/students/${id}/documents`).set('Authorization', `Bearer ${tokenFor('ACCOUNTANT')}`)).status).toBe(403);
  });
});
