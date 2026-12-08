import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { dashboardSections } from '../src/dashboard/routes.js';

describe('workspace dashboard', () => {
  it('needs a signed-in user', async () => {
    expect((await request(createApp()).get('/api/v1/dashboard/overview')).status).toBe(401);
  });

  it('shows each department only its own sections', () => {
    expect(dashboardSections('CEO')).toEqual(['marketing', 'hr', 'counselling', 'creative', 'finance', 'ielts']);
    expect(dashboardSections('SUPER_ADMIN')).toHaveLength(6);
    expect(dashboardSections('MARKETING_INTERN')).toEqual(['marketing']);
    expect(dashboardSections('HR_EXECUTIVE')).toEqual(['hr']);
    expect(dashboardSections('VISA_OFFICER')).toEqual(['counselling']);
    expect(dashboardSections('ACCOUNTANT')).toEqual(['finance']);
    expect(dashboardSections('CREATIVE_STAFF')).toEqual(['creative']);
    expect(dashboardSections('IELTS_INSTRUCTOR')).toEqual(['ielts']);
    expect(dashboardSections('CUSTOMER')).toEqual([]);
  });
});
