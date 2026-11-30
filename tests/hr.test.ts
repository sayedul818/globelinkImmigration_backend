import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { canAssignRole, canManageAccount, employeeInputSchema } from '../src/hr/routes.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

describe('HR access', () => {
  it('needs a signed-in HR user for the dashboard and directory', async () => {
    expect((await request(createApp()).get('/api/v1/hr/overview')).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'ACCOUNTANT', 'CUSTOMER']) {
      const overview = await request(createApp()).get('/api/v1/hr/overview').set('Authorization', `Bearer ${tokenFor(role)}`);
      expect(overview.status).toBe(403);
      const employees = await request(createApp()).get('/api/v1/hr/employees').set('Authorization', `Bearer ${tokenFor(role)}`);
      expect(employees.status).toBe(403);
    }
  });

  it('lets CEO and managing director view but not add employees', async () => {
    for (const role of ['CEO', 'MANAGING_DIRECTOR']) {
      const response = await request(createApp())
        .post('/api/v1/hr/employees')
        .set('Authorization', `Bearer ${tokenFor(role)}`)
        .send({ firstName: 'A', lastName: 'B', email: 'a@example.com', role: 'ACCOUNTANT' });
      expect(response.status).toBe(403);
    }
  });

  it('stops an HR manager from creating top-level accounts before touching the database', async () => {
    for (const role of ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR', 'HR_MANAGER', 'CUSTOMER', 'NOT_A_ROLE']) {
      const response = await request(createApp())
        .post('/api/v1/hr/employees')
        .set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`)
        .send({ firstName: 'A', lastName: 'B', email: 'a@example.com', role });
      expect(response.status).toBe(403);
    }
  });

  it('also guards the older employee endpoint', async () => {
    const response = await request(createApp())
      .post('/api/v1/auth/employees')
      .set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`)
      .send({ firstName: 'A', lastName: 'B', email: 'a@example.com', password: 'longpassword1', role: 'SUPER_ADMIN' });
    expect(response.status).toBe(403);
  });
});

describe('HR role rules', () => {
  it('only the super admin assigns protected roles', () => {
    expect(canAssignRole('SUPER_ADMIN', 'HR_MANAGER')).toBe(true);
    expect(canAssignRole('SUPER_ADMIN', 'CEO')).toBe(true);
    expect(canAssignRole('HR_MANAGER', 'EDUCATION_COUNSELLOR')).toBe(true);
    expect(canAssignRole('HR_MANAGER', 'SUPER_ADMIN')).toBe(false);
    expect(canAssignRole('HR_MANAGER', 'HR_MANAGER')).toBe(false);
    expect(canAssignRole('SUPER_ADMIN', 'CUSTOMER')).toBe(false);
    expect(canAssignRole('SUPER_ADMIN', 'NOT_A_ROLE')).toBe(false);
  });

  it('only the super admin manages protected accounts; nobody manages portal accounts here', () => {
    expect(canManageAccount('HR_MANAGER', 'VISA_OFFICER')).toBe(true);
    expect(canManageAccount('HR_MANAGER', 'CEO')).toBe(false);
    expect(canManageAccount('SUPER_ADMIN', 'CEO')).toBe(true);
    expect(canManageAccount('SUPER_ADMIN', 'CUSTOMER')).toBe(false);
  });

  it('accepts an employee with an HR record and empty optional fields', () => {
    const parsed = employeeInputSchema.parse({
      firstName: 'Nadia',
      lastName: 'Karim',
      email: 'NADIA@EXAMPLE.COM',
      role: 'ACCOUNTANT',
      password: '',
      hrProfile: { designation: 'Accountant', joiningDate: '2026-02-20', employmentType: '', salary: '' },
    });
    expect(parsed.email).toBe('nadia@example.com');
    expect(parsed.password).toBeUndefined();
    expect(parsed.hrProfile.joiningDate?.toISOString()).toBe('2026-02-20T00:00:00.000Z');
    expect(parsed.hrProfile.employmentType).toBeUndefined();
    expect(employeeInputSchema.parse({ firstName: 'A', lastName: 'B', email: 'a@example.com', role: 'ACCOUNTANT' }).hrProfile).toBeDefined();
  });
});
