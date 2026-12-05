import { describe, expect, it } from 'vitest';
import { Lead, PIPELINE_STAGES } from '../src/models/crm.js';
import { leadCreateSchema, leadUpdateSchema, followUpSchema } from '../src/crm/routes.js';

describe('CRM models', () => {
  it('requires the core lead fields', () => {
    const lead = new Lead({ firstName: 'Sayedul' });
    const validation = lead.validateSync();

    expect(validation?.errors['email']).toBeDefined();
    expect(validation?.errors['source']).toBeDefined();
  });

  it('accepts a phone number instead of an email, and no last name', () => {
    const lead = new Lead({ firstName: 'Rahim', phone: '+8801700000000', source: 'Walk-in' });
    expect(lead.validateSync()).toBeUndefined();
    expect(lead.lastName).toBe('');
  });

  it('keeps a Meta lead even without contact details', () => {
    const lead = new Lead({ firstName: 'Meta lead', source: 'Meta Lead Ad', meta: { leadId: '123' } });
    expect(lead.validateSync()).toBeUndefined();
  });

  it('defaults new leads to NEW status in the student pipeline', () => {
    const lead = new Lead({
      firstName: 'Sayedul',
      lastName: 'Islam',
      email: 'sayedul@example.com',
      source: 'WEBSITE',
      createdBy: '507f1f77bcf86cd799439011',
    });

    expect(lead.status).toBe('NEW');
    expect(lead.pipeline).toBe('STUDENT');
  });

  it('rejects stages that do not exist', () => {
    const lead = new Lead({ firstName: 'A', email: 'a@example.com', source: 'x', status: 'MAYBE' });
    expect(lead.validateSync()?.errors['status']).toBeDefined();
  });
});

describe('CRM pipelines', () => {
  it('has separate student and tourist stages', () => {
    expect(PIPELINE_STAGES.STUDENT).toContain('UNIVERSITY_SELECTED');
    expect(PIPELINE_STAGES.TOURIST).not.toContain('UNIVERSITY_SELECTED');
    expect(PIPELINE_STAGES.TOURIST).toContain('DOCUMENTS_COLLECTION');
    for (const stages of Object.values(PIPELINE_STAGES)) {
      expect(stages[0]).toBe('NEW');
      expect(stages).toContain('CONVERTED');
      expect(stages).toContain('LOST');
    }
  });
});

describe('CRM validation', () => {
  it('needs an email or a phone to create a lead', () => {
    expect(leadCreateSchema.safeParse({ firstName: 'A', source: 'Walk-in' }).success).toBe(false);
    expect(leadCreateSchema.safeParse({ firstName: 'A', source: 'Walk-in', phone: '01700000000' }).success).toBe(true);
    expect(leadCreateSchema.safeParse({ firstName: 'A', source: 'Walk-in', email: '' , phone: '01700000000' }).success).toBe(true);
  });

  it('does not touch the last name when it is not sent', () => {
    const parsed = leadUpdateSchema.parse({ status: 'CONTACTED' });
    expect(parsed).toEqual({ status: 'CONTACTED' });
  });

  it('refuses unknown fields and stages on update', () => {
    expect(leadUpdateSchema.safeParse({ assignedTo: '507f1f77bcf86cd799439011' }).success).toBe(false);
    expect(leadUpdateSchema.safeParse({ status: 'WON' }).success).toBe(false);
  });

  it('validates follow-ups', () => {
    expect(followUpSchema.safeParse({ dueAt: '2026-12-05T10:00', channel: 'PHONE', note: 'Call back' }).success).toBe(true);
    expect(followUpSchema.safeParse({ dueAt: '2026-12-05T10:00', channel: 'PHONE', note: '   ' }).success).toBe(false);
    expect(followUpSchema.safeParse({ dueAt: 'soon', channel: 'PHONE', note: 'x' }).success).toBe(false);
  });
});
